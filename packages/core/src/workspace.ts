// Where a task's agent works (ADR 0043). A task in a git project gets a copy of its own: a git
// worktree of the owner's repository holding the owner's files as they are (also uncommitted and
// untracked ones). Each turn starts with the owner's newer changes copied in and ends with the
// task's changes copied back into the project folder as uncommitted edits. The owner never sees
// the copy, its folder or any branch: its commits live under refs/agentherd/, not refs/heads/.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { MessageRef } from "@agentherd/protocol";
import { isInside } from "@agentherd/rules";

/**
 * - `copy`: a git worktree of the project, synced every turn.
 * - `inplace`: the agent works in the folder itself (not a git project, or a one-off CLI run).
 * - `scratch`: no project; an empty folder of the task's own.
 */
export type WorkspaceKind = "copy" | "inplace" | "scratch";

/** The files still offered by one conflict message, from that turn's snapshot. */
interface ConflictChoice {
  id: string;
  from: string;
  files: string[];
  ref?: MessageRef;
  /** Only a message from before choices had ids may select this draft by task id alone. */
  legacy?: true;
}

export interface TaskWorkspace {
  kind: WorkspaceKind;
  /** Where the agent runs. */
  cwd: string;
  /** The owner's folder the task was started in (`copy` and `inplace`). */
  project?: string;
  /** `copy`: top of the owner's repository. */
  top?: string;
  /** `copy`: the worktree. */
  root?: string;
  /** `copy`: the commit both sides agreed on at the last sync. */
  base?: string;
  start?: string;
  startHead?: string;
  baseline?: string;
  published?: { remote: string; branch: string; commit: string; base: string };
  /** `copy`: dependency folders linked from the project, relative to the top, `/`-separated. */
  links?: string[];
  /** All unresolved files, including earlier turns, for the publish check. */
  conflicts?: string[];
  /** Single-snapshot format for older tasks. Set only when one draft remains. */
  conflictFrom?: string;
  conflictChoices?: ConflictChoice[];
  /** `copy`: files others changed or deleted since the agent last looked, not told to it yet. */
  moved?: string[];
}

/** Identify the owner's checkout without storing its path or relying on the task copy's name. */
export function worktreeId(top: string | undefined): string | null {
  if (!top || !isAbsolute(top)) return null;
  try {
    const dir = realpathSync.native(top);
    const root = statSync(dir, { bigint: true });
    const git = statSync(join(dir, ".git"), { bigint: true });
    if (!root.ino || !git.ino || !(git.isFile() || git.isDirectory())) return null;
    // A linked checkout has a .git file. A replacement at the same path can
    // have a different directory or Git entry even if both share a remote.
    return createHash("sha256")
      .update(`worktree-v1\0${dir}\0${root.dev}:${root.ino}\0${git.dev}:${git.ino}`)
      .digest("hex");
  } catch {
    // Missing metadata must not interrupt a sync or expose a path in an error.
    return null;
  }
}

export function insideTaskCopy(dir: string, ws: TaskWorkspace): boolean {
  if (ws.kind !== "copy" || ws.root === undefined) return false;
  try {
    return isInside(realpathSync.native(dir), realpathSync.native(ws.root));
  } catch {
    return false;
  }
}

/** A retry at docs/guide replaces a draft for docs or docs/guide, but leaves docs.txt alone. */
function stillPendingAfter(changes: readonly Change[]) {
  const files = new Set(changes.map((change) => change.path));
  const folders = new Set<string>();
  function* parents(path: string) {
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
      yield path.slice(0, i);
    }
  }
  for (const file of files) {
    for (const parent of parents(file)) folders.add(parent);
  }
  return (path: string) => {
    if (files.has(path) || folders.has(path)) return false;
    for (const parent of parents(path)) if (files.has(parent)) return false;
    return true;
  };
}

function noteMoved(ws: TaskWorkspace, changes: readonly Change[]): void {
  if (changes.length === 0) return;
  ws.moved = [...new Set([...(ws.moved ?? []), ...changes.map((c) => c.path)])].sort();
}

/** What the end of a turn copied back. */
export interface SyncResult {
  applied: string[];
  conflicts: string[];
}

export type GitRun = (
  args: string[],
  options: { cwd: string; env?: Record<string, string>; input?: string; allowExitOne?: boolean },
) => Promise<string>;

/** Dependency folders a copy links to instead of installing them again. */
export const LINKED_DIRS = new Set(["node_modules", ".venv", "venv"]);
/** Ignored files copied into a copy: local settings an agent needs to run things. */
const COPIED_FILE = /^\.env(\..+)?$/;

const IDENTITY = {
  GIT_AUTHOR_NAME: "AgentHerd",
  GIT_AUTHOR_EMAIL: "agentherd@localhost",
  GIT_COMMITTER_NAME: "AgentHerd",
  GIT_COMMITTER_EMAIL: "agentherd@localhost",
};

export const runGit: GitRun = (args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(
      "git",
      ["-c", "core.quotepath=false", "-c", "core.longpaths=true", ...args],
      {
        cwd: options.cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 || (code === 1 && options.allowExitOne))
        resolve(Buffer.concat(out).toString("utf8"));
      else {
        const message = Buffer.concat(err).toString("utf8").trim();
        reject(new Error(`git ${args[0]} failed: ${message || `exit ${code}`}`));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });

/** A path that differs between two commits: deleted, or written. */
interface Change {
  path: string;
  deleted: boolean;
}

export type PublishHold =
  | "unresolved-conflict"
  | "owner-wip-at-start"
  | "owner-committed-change"
  | "owner-working-change"
  | "mixed-ownership"
  | "remote-moved"
  | "destination-changed"
  | "denied-by-rule"
  | "owner-head-moved"
  | "branch-exists"
  | "owner-branch"
  | "unsupported-form"
  | "outside-copy"
  | "path-conflict"
  | "non-regular-file"
  | "nothing-to-publish";

export interface PublishTarget {
  dir: string;
  remote: string;
  branch: string;
  /** May contain credentials. Do not store it or put it on a card. */
  pushUrl: string;
}

export type PublishResult =
  | {
      kind: "pushed";
      remote: string;
      branch: string;
      commit: string;
      files: string[];
      baseline: string;
    }
  | { kind: "cancelled" }
  | { kind: "held"; reason: PublishHold; paths?: string[] }
  | { kind: "failed"; message: "identity" | "git" };

interface TreeEntry {
  mode: string;
  type: string;
  object: string;
}

function sameEntry(a: TreeEntry | undefined, b: TreeEntry | undefined): boolean {
  return a?.mode === b?.mode && a?.object === b?.object;
}

function ancestors(path: string): string[] {
  const parts = path.split("/");
  parts.pop();
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

export class WorkspacePathError extends Error {
  constructor() {
    super("Could not verify the files and folders in the conflict notice");
  }
}

/** A choice for one file must not remove a new folder, even through Git checkout. */
function canTakeTaskFiles(top: string, paths: string[], present: ReadonlySet<string>): boolean {
  const removed = new Set(paths.filter((path) => !present.has(path)));
  const folders = new Set([...removed].flatMap(ancestors));

  // A folder can give way to a file only if the choice deletes all its contents, including
  // files Git ignores. A folder with no listed children is never covered, even if empty.
  function canReplaceFolder(dir: string): boolean {
    if (!folders.has(dir)) return false;
    return readdirSync(join(top, dir), { withFileTypes: true }).every((entry) => {
      const child = `${dir}/${entry.name}`;
      return entry.isDirectory() ? canReplaceFolder(child) : entry.isFile() && removed.has(child);
    });
  }

  for (const path of paths) {
    // Check from the top down. Never follow a directory link into another folder.
    for (const part of [...ancestors(path), path]) {
      const stat = lstatSync(join(top, part), { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isFile()) {
        // To create a folder in place of a file, the same choice must delete that file.
        if (part !== path && !removed.has(part)) return false;
        break;
      }
      if (!stat.isDirectory()) return false;
      if (part === path && (!present.has(path) || !canReplaceFolder(path))) return false;
    }
  }
  return true;
}

/** Check for committed files that would occupy the same path as a task file or directory. */
function pathConflict(
  committed: ReadonlyMap<string, TreeEntry>,
  changes: Change[],
): string[] | undefined {
  const removed = new Set(changes.filter(({ deleted }) => deleted).map(({ path }) => path));
  const writes = new Set(changes.filter(({ deleted }) => !deleted).map(({ path }) => path));
  for (const path of writes) {
    const blocked = ancestors(path).find((parent) => committed.has(parent) && !removed.has(parent));
    if (blocked !== undefined) return [path, blocked];
  }
  for (const path of committed.keys()) {
    if (removed.has(path)) continue;
    const blocked = ancestors(path).find((parent) => writes.has(parent));
    if (blocked !== undefined) return [blocked, path];
  }
}

export class Workspaces {
  private readonly home: string;
  private readonly git: GitRun;
  /** One sync at a time per repository. */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(home: string, git: GitRun = runGit) {
    this.home = home;
    this.git = git;
  }

  /**
   * The workspace of a new task, or of an ended one started again (`previous`). `dir` undefined:
   * a scratch folder. A folder outside git, or `inplace`, runs in the folder itself. A copy an
   * earlier run left is used again, with its changes not yet copied back.
   */
  async create(
    taskId: string,
    dir: string | undefined,
    options: { inplace?: boolean; previous?: TaskWorkspace } = {},
  ): Promise<TaskWorkspace> {
    const { previous } = options;
    if (previous?.kind === "scratch" || (dir === undefined && previous === undefined)) {
      const cwd = previous?.cwd ?? join(this.home, "tasks", taskId.slice(0, 8));
      mkdirSync(cwd, { recursive: true });
      return { kind: "scratch", cwd };
    }
    const project = dir ?? previous?.project;
    if (project === undefined) throw new Error("no project folder");
    if (options.inplace === true || previous?.kind === "inplace") {
      return { kind: "inplace", cwd: project, project };
    }
    let top: string;
    let rel: string;
    try {
      top = join((await this.git(["rev-parse", "--show-toplevel"], { cwd: project })).trim());
      // A repository without a commit has nothing to start a worktree from.
      await this.git(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: project });
      // Git may report a physical path even when the project uses a symlink or short name.
      rel = relative(realpathSync.native(top), realpathSync.native(project));
    } catch {
      return { kind: "inplace", cwd: project, project };
    }
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
      return { kind: "inplace", cwd: project, project };
    }
    const root = this.rootFor(top, taskId);
    const cwd = join(root, rel);
    return this.locked(top, async () => {
      if (previous) await this.pinLegacyDraft(top, previous);
      if (existsSync(join(root, ".git")) && previous?.base !== undefined) {
        const links = await this.linkDeps(top, root);
        const start = previous.start ?? previous.base;
        const startHead = previous.startHead ?? (await this.rev(top, `${start}^`));
        const baseline = previous.baseline ?? start;
        await this.git(["update-ref", baselineRef(taskId), baseline], { cwd: top });
        return {
          ...previous,
          kind: "copy",
          cwd,
          project,
          top,
          root,
          links,
          start,
          startHead,
          baseline,
        };
      }
      const base = await this.snapshot(top);
      mkdirSync(dirname(root), { recursive: true });
      if (existsSync(root)) await this.dropCopy(top, root, previous?.links ?? []);
      await this.git(["worktree", "add", "--detach", "--force", root, base], { cwd: top });
      await this.git(["update-ref", refOf(taskId), base], { cwd: top });
      const links = await this.linkDeps(top, root);
      const start = previous?.start ?? base;
      const startHead = previous?.startHead ?? (await this.rev(top, `${start}^`));
      const ws: TaskWorkspace = {
        ...previous,
        kind: "copy",
        cwd,
        project,
        top,
        root,
        base,
        links,
        start,
        startHead,
        baseline: previous?.baseline ?? start,
      };
      if (previous?.start !== undefined && previous.base !== undefined) {
        const changes = await this.changes(top, previous.base, base);
        await this.extendBaseline(ws, top, taskId, base, changes);
        noteMoved(ws, changes);
      }
      await this.git(["update-ref", baselineRef(taskId), ws.baseline ?? start], { cwd: top });
      return ws;
    });
  }

  /** The copy's folder: the same every time, so an agent can load its session again. */
  rootFor(top: string, taskId: string): string {
    const hash = createHash("sha1").update(top.toLowerCase()).digest("hex").slice(0, 6);
    return join(this.home, "worktrees", `${safe(basename(top))}-${hash}`, taskId.slice(0, 8));
  }

  /**
   * Files others changed since the agent last looked, to tell it once before it goes on (#316):
   * an agent that remembers an old version writes it back over the newer one.
   */
  takeMoved(ws: TaskWorkspace): string[] {
    const moved = ws.moved ?? [];
    delete ws.moved;
    return moved;
  }

  /** Before a turn: what the owner changed since the last sync goes into the copy. */
  async beforeTurn(ws: TaskWorkspace, taskId: string): Promise<void> {
    const { top, root } = ws;
    if (ws.kind !== "copy" || top === undefined || root === undefined) return;
    await this.locked(top, async () => {
      const project = await this.snapshot(top);
      const copy = await this.commitCopy(root, ws.links ?? []);
      const base = ws.base ?? copy;
      const ours = new Set((await this.changes(top, base, copy)).map((c) => c.path));
      const theirs = await this.changes(top, base, project);
      // A file the task changed and has not handed back yet keeps the task's version.
      const apply = theirs.filter((c) => !ours.has(c.path));
      await this.extendBaseline(ws, top, taskId, project, apply);
      await this.write(root, project, apply);
      noteMoved(ws, apply);
      if (ours.size === 0) ws.base = project;
    });
  }

  /**
   * After a turn: the task's changes go into the project folder. A file the owner changed too
   * keeps the owner's version and is listed in `conflicts`. The copy then matches the project.
   */
  async afterTurn(ws: TaskWorkspace, taskId: string, choiceId = randomUUID()): Promise<SyncResult> {
    const { top, root } = ws;
    if (ws.kind !== "copy" || top === undefined || root === undefined) {
      return { applied: [], conflicts: [] };
    }
    return this.locked(top, async () => {
      const copy = await this.commitCopy(root, ws.links ?? []);
      await this.pinLegacyDraft(top, ws);
      await this.git(["update-ref", refOf(taskId), copy], { cwd: top });
      const project = await this.snapshot(top);
      const base = ws.base ?? project;
      const ours = await this.changes(top, base, copy);
      const ownerChanges = await this.changes(top, base, project);
      const theirs = new Set(ownerChanges.map((c) => c.path));
      const apply: Change[] = [];
      const conflicts: string[] = [];
      for (const c of ours) {
        if (!theirs.has(c.path) || (await this.same(top, project, copy, c.path))) apply.push(c);
        else conflicts.push(c.path);
      }
      await this.write(top, copy, apply);
      const after = apply.length === 0 ? project : await this.snapshot(top);
      const copiedBack = await this.changes(top, copy, after);
      const injected = new Map(ownerChanges.map((change) => [change.path, change]));
      for (const change of copiedBack) injected.set(change.path, change);
      await this.extendBaseline(ws, top, taskId, after, [...injected.values()]);
      await this.write(root, after, copiedBack);
      noteMoved(ws, copiedBack);
      ws.base = after;
      if (ours.length && (ws.conflictChoices || conflicts.length)) {
        if (conflicts.length) {
          await this.git(["update-ref", conflictRef(choiceId), copy], { cwd: top });
        }
        // A retry supersedes the older draft for just those files, even if it conflicts again.
        const stillPending = stillPendingAfter(ours);
        const choices: ConflictChoice[] = [];
        for (const choice of ws.conflictChoices ?? []) {
          const files = choice.files.filter(stillPending);
          if (files.length === choice.files.length) choices.push(choice);
          else if (files.length) choices.push({ ...choice, files });
        }
        if (conflicts.length) choices.push({ id: choiceId, from: copy, files: conflicts });
        await this.replaceConflictChoices(top, ws, choices);
      }
      return { applied: apply.map((c) => c.path), conflicts };
    });
  }

  /** Resolve only configured remotes and branches in the task's own Git worktree. */
  async publishTarget(
    ws: TaskWorkspace,
    dir: string,
    remote: string | undefined,
    branch: string | undefined,
  ): Promise<PublishTarget | "outside-copy" | undefined> {
    if (ws.root === undefined || ws.top === undefined || !insideTaskCopy(dir, ws))
      return "outside-copy";
    const root = (await this.git(["rev-parse", "--show-toplevel"], { cwd: dir })).trim();
    if (relative(realpathSync.native(ws.root), realpathSync.native(root)) !== "")
      return "outside-copy";
    if (remote === undefined || branch === undefined) return undefined;
    const pushUrl = await this.pushUrl(dir, remote);
    if (pushUrl !== undefined) return { dir, remote, branch, pushUrl };
  }

  /** A branch no task may push to: a default branch, or the one the owner has checked out. */
  async isOwnerBranch(ws: TaskWorkspace, branch: string): Promise<boolean> {
    if (branch === "main" || branch === "master") return true;
    return ws.top !== undefined && branch === (await this.currentBranch(ws.top));
  }

  async publish(
    ws: TaskWorkspace,
    options: PublishTarget & {
      taskId: string;
      taskTitle: string;
      beforePush?: () => "cancelled" | "denied-by-rule" | undefined;
    },
  ): Promise<PublishResult> {
    const { top, root, start, startHead, base } = ws;
    const baseline = ws.baseline ?? start;
    if (
      ws.kind !== "copy" ||
      top === undefined ||
      root === undefined ||
      start === undefined ||
      startHead === undefined ||
      baseline === undefined ||
      base === undefined
    ) {
      return { kind: "held", reason: "unsupported-form" };
    }
    const { dir, taskId, taskTitle, remote, branch, pushUrl: url, beforePush } = options;
    const held = (reason: PublishHold, paths?: string[]): PublishResult =>
      paths === undefined ? { kind: "held", reason } : { kind: "held", reason, paths };
    const stopped = (): PublishResult | undefined => {
      const reason = beforePush?.();
      if (reason === "cancelled") return { kind: "cancelled" };
      if (reason !== undefined) return held(reason);
    };
    const sameDestination = async (): Promise<boolean> => {
      const target = await this.publishTarget(ws, dir, remote, branch);
      return typeof target === "object" && target.pushUrl === url;
    };
    try {
      return await this.locked(top, async (): Promise<PublishResult> => {
        const stoppedBeforePlanning = stopped();
        if (stoppedBeforePlanning !== undefined) return stoppedBeforePlanning;
        if (ws.conflicts?.length) return held("unresolved-conflict", ws.conflicts);
        const ref = `refs/heads/${branch}`;
        if (
          branch === "HEAD" ||
          branch === "@" ||
          branch.startsWith("refs/") ||
          branch.startsWith("-")
        )
          return held("unsupported-form");
        const validRef = await this.git(["check-ref-format", "--normalize", ref], {
          cwd: top,
          allowExitOne: true,
        });
        if (validRef.trim() !== ref) return held("unsupported-form");
        if (await this.isOwnerBranch(ws, branch)) return held("owner-branch");
        const previous =
          ws.published?.remote === remote && ws.published.branch === branch
            ? ws.published
            : undefined;

        const links = ws.links ?? [];
        const copy = await this.commitCopy(root, links);
        const changes = (await this.changes(top, baseline, copy)).filter(
          ({ path }) => !links.some((link) => path === link || path.startsWith(`${link}/`)),
        );
        if (changes.length === 0 && previous === undefined) return held("nothing-to-publish");
        const ownerNow = await this.snapshot(top);
        const committed = await this.rev(top, `${ownerNow}^`);
        const common = await this.git(["merge-base", start, committed], {
          cwd: top,
          allowExitOne: true,
        });
        if (common.trim() === start) return held("owner-head-moved");
        const [initial, initialHead, ownerBaseline, currentHead, working, synced, task] =
          await Promise.all([
            this.tree(top, start),
            this.tree(top, startHead),
            this.tree(top, baseline),
            this.tree(top, committed),
            this.tree(top, ownerNow),
            this.tree(top, base),
            this.tree(top, copy),
          ]);
        const ignored = await this.git(["check-ignore", "--no-index", "--stdin", "-z"], {
          cwd: top,
          allowExitOne: true,
          // Prefix paths to keep an initial colon from being interpreted as pathspec magic.
          input: changes.map(({ path }) => `./${path}\0`).join(""),
        });
        const ignoredPaths = new Set(ignored.split("\0").map((path) => path.slice(2)));
        const staged = await this.stagedPaths(top, committed);
        const apply: Change[] = [];
        const ownershipHold = (path: string): PublishResult | undefined => {
          if (!sameEntry(initial.get(path), initialHead.get(path)))
            return held("owner-wip-at-start", [path]);
          if (!sameEntry(ownerBaseline.get(path), currentHead.get(path)))
            return held("owner-committed-change", [path]);
          if (staged.has(path) || !sameEntry(working.get(path), synced.get(path)))
            return held("owner-working-change", [path]);
          if (!sameEntry(ownerBaseline.get(path), initial.get(path)))
            return held("mixed-ownership", [path]);
        };
        for (const change of changes) {
          const { path } = change;
          const entry = task.get(path);
          if (
            !currentHead.has(path) &&
            (ignoredPaths.has(path) || COPIED_FILE.test(basename(path)))
          )
            continue;
          if (entry !== undefined && (entry.type !== "blob" || !/^100(644|755)$/.test(entry.mode)))
            return held("non-regular-file", [path]);
          const conflict = ownershipHold(path);
          if (conflict !== undefined) return conflict;
          apply.push(change);
        }
        if (apply.length === 0 && previous === undefined) return held("nothing-to-publish");
        const blocked = pathConflict(currentHead, apply);
        if (blocked !== undefined) return held("path-conflict", blocked);

        if (!(await sameDestination())) return held("destination-changed");
        const { defaultRef, tip } = await this.remoteRefs(dir, url, ref);
        if (defaultRef === ref) return held("owner-branch");
        if (previous !== undefined) {
          if (tip !== previous.commit) return held("remote-moved");
          if (committed !== previous.base) return held("owner-head-moved");
        } else if (tip) {
          return held("branch-exists");
        }
        for (const key of ["user.name", "user.email"]) {
          const value = await this.git(["config", "--get", key], { cwd: top, allowExitOne: true });
          if (!value.trim()) return { kind: "failed", message: "identity" };
        }
        const tree = await this.applyTree(top, committed, task, apply);
        const parent = previous?.commit ?? committed;
        const publishedChanges = await this.changes(top, parent, tree);
        if (publishedChanges.length === 0) return held("nothing-to-publish");
        // Reverting a prior publish can change paths absent from the current task delta.
        const appliedPaths = new Set(apply.map(({ path }) => path));
        const affected = [...apply];
        for (const change of publishedChanges) {
          const { path } = change;
          if (appliedPaths.has(path)) continue;
          const conflict = ownershipHold(path);
          if (conflict !== undefined) return conflict;
          affected.push(change);
        }
        const message =
          `AgentHerd: ${taskTitle.replace(/[\r\n]+/g, " ")}\n\nPublished for task ${taskId}.\n` +
          "The copy's snapshot and the owner's uncommitted changes are not part of this commit.\n";
        const commit = (
          await this.git(["commit-tree", tree, "-p", parent, "-F", "-"], {
            cwd: top,
            input: message,
          })
        ).trim();
        // Check again after preparing the commit, just before it leaves the machine.
        const latest = await this.snapshot(top);
        if ((await this.rev(top, `${latest}^`)) !== committed) return held("owner-head-moved");
        const latestTree = await this.tree(top, latest);
        const latestStaged = await this.stagedPaths(top, committed);
        const overlaps = affected.filter(
          ({ path }) =>
            latestStaged.has(path) || !sameEntry(latestTree.get(path), working.get(path)),
        );
        if (overlaps.length)
          return held(
            "owner-working-change",
            overlaps.map(({ path }) => path),
          );
        if (branch === (await this.currentBranch(top))) return held("owner-branch");
        if (!(await sameDestination())) return held("destination-changed");
        const stoppedBeforePush = stopped();
        if (stoppedBeforePush !== undefined) return stoppedBeforePush;
        // Require the advertised ref to still be absent or our exact previous commit.
        // In the latter case that commit is the new commit's direct parent, so an
        // accepted update can only fast-forward.
        try {
          await this.git(
            [
              "push",
              `--force-with-lease=${ref}:${tip ?? ""}`,
              "--no-follow-tags",
              "--recurse-submodules=no",
              "--",
              url,
              `${commit}:${ref}`,
            ],
            { cwd: dir, env: { GIT_TERMINAL_PROMPT: "0" } },
          );
        } catch (error) {
          const latestRemote = await this.remoteRefs(dir, url, ref);
          // The connection can fail after the remote accepts the commit.
          if (latestRemote.tip !== commit) {
            if (latestRemote.tip !== tip)
              return held(previous === undefined ? "branch-exists" : "remote-moved");
            throw error;
          }
        }
        ws.published = { remote, branch, commit, base: committed };
        return {
          kind: "pushed",
          remote,
          branch,
          commit,
          files: publishedChanges.map(({ path }) => path),
          baseline,
        };
      });
    } catch {
      // Git errors can contain credentials and arbitrary output from the remote.
      return { kind: "failed", message: "git" };
    }
  }

  /** Keep the one pre-upgrade draft reachable before the task ref moves. */
  private async pinLegacyDraft(top: string, ws: TaskWorkspace): Promise<void> {
    if (ws.conflictChoices || !ws.conflictFrom || !ws.conflicts?.length) return;
    const id = randomUUID();
    await this.git(["update-ref", conflictRef(id), ws.conflictFrom], { cwd: top });
    ws.conflictChoices = [{ id, from: ws.conflictFrom, files: ws.conflicts, legacy: true }];
  }

  private async replaceConflictChoices(
    top: string,
    ws: TaskWorkspace,
    choices: ConflictChoice[],
  ): Promise<void> {
    const previous = ws.conflictChoices ?? [];
    if (choices.length) {
      ws.conflictChoices = choices;
      ws.conflicts = choices.flatMap((choice) => choice.files);
    } else {
      delete ws.conflictChoices;
      delete ws.conflicts;
    }
    if (choices.length === 1 && choices[0]) ws.conflictFrom = choices[0].from;
    else delete ws.conflictFrom;
    const pending = new Set(choices.map((choice) => choice.id));
    for (const { id, from } of previous) {
      if (pending.has(id)) continue;
      // Failed cleanup must never make a consumed choice usable again.
      await this.git(["update-ref", "-d", conflictRef(id), from], { cwd: top }).catch(() => {});
    }
  }

  /** An untagged channel button (null) can only take a pre-upgrade draft. */
  async takeTask(ws: TaskWorkspace, choiceId?: string | null): Promise<string[]> {
    const { top } = ws;
    if (top === undefined) return [];
    // A direct caller can name the sole choice implicitly. Queue only its id, never its files.
    if (choiceId === undefined && ws.conflictChoices) {
      if (ws.conflictChoices.length !== 1) return [];
      choiceId = ws.conflictChoices[0]?.id;
    }
    const selected = choiceId ?? null;
    return this.locked(top, async () => {
      const choices = ws.conflictChoices ?? [];
      // Reading an old draft does not move the task ref. Leave it untouched until the
      // write succeeds, including when Git can no longer read the original snapshot.
      const choice =
        selected === null && !ws.conflictChoices && ws.conflictFrom && ws.conflicts
          ? { from: ws.conflictFrom, files: ws.conflicts }
          : choices.find((c) => (selected === null ? c.legacy : c.id === selected));
      if (!choice?.files.length) return [];
      const { files, from } = choice;
      const present = new Set(await this.present(top, from, files));
      await this.write(
        top,
        from,
        files.map((path) => ({ path, deleted: !present.has(path) })),
      );
      await this.replaceConflictChoices(
        top,
        ws,
        choices.filter((c) => c !== choice),
      );
      return files;
    });
  }

  /** Removes a task's copy. Its commits stay under refs/agentherd/ for `takeTask`. */
  async remove(ws: TaskWorkspace): Promise<void> {
    const { top, root } = ws;
    if (ws.kind !== "copy" || top === undefined || root === undefined) return;
    await this.locked(top, () => this.dropCopy(top, root, ws.links ?? []));
  }

  private async dropCopy(top: string, root: string, links: string[]): Promise<void> {
    // Unlink first: removing the folder must never go through a link into the project.
    for (const link of links) unlinkDir(join(root, link));
    try {
      await this.git(["worktree", "remove", "--force", root], { cwd: top });
    } catch {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      await this.git(["worktree", "prune"], { cwd: top }).catch(() => "");
    }
    // The project's folder of copies goes with its last copy.
    try {
      rmdirSync(dirname(root));
    } catch {
      // Other tasks of the project still have copies there.
    }
  }

  private locked<T>(key: string, run: () => Promise<T>): Promise<T> {
    const k = key.toLowerCase();
    const next = (this.locks.get(k) ?? Promise.resolve()).then(run, run);
    this.locks.set(
      k,
      next.catch(() => {}),
    );
    return next;
  }

  /**
   * A commit of the owner's folder as it is: tracked and untracked files, not ignored ones. A
   * scratch index keeps the owner's staged changes as they are. Its parent is HEAD.
   */
  private async snapshot(top: string): Promise<string> {
    return this.withIndex(async (env) => {
      const real = (
        await this.git(["rev-parse", "--path-format=absolute", "--git-path", "index"], {
          cwd: top,
        })
      ).trim();
      // Starting from the real index lets git skip files whose stat did not change.
      if (existsSync(real)) copyFileSync(real, env.GIT_INDEX_FILE);
      await this.git(["add", "-A", "--", "."], { cwd: top, env });
      const tree = (await this.git(["write-tree"], { cwd: top, env })).trim();
      return this.commit(top, tree);
    });
  }

  /** A commit of the copy as it is, without its links. */
  private async commitCopy(root: string, links: string[]): Promise<string> {
    return this.withIndex(async (env) => {
      await this.git(["read-tree", "HEAD"], { cwd: root, env });
      await this.git(["add", "-A", "--", "."], { cwd: root, env });
      if (links.length > 0) {
        await this.git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...links], {
          cwd: root,
          env: { ...env, GIT_LITERAL_PATHSPECS: "1" },
        });
      }
      const tree = (await this.git(["write-tree"], { cwd: root, env })).trim();
      return this.commit(root, tree);
    });
  }

  private async withIndex<T>(run: (env: { GIT_INDEX_FILE: string }) => Promise<T>): Promise<T> {
    const tmp = mkdtempSync(join(tmpdir(), "agentherd-index-"));
    try {
      return await run({ GIT_INDEX_FILE: join(tmp, "index") });
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }

  private async commit(cwd: string, tree: string): Promise<string> {
    return this.snapshotCommit(cwd, tree, await this.rev(cwd, "HEAD"));
  }

  private async rev(cwd: string, name: string): Promise<string> {
    return (await this.git(["rev-parse", "--verify", name], { cwd })).trim();
  }

  private async currentBranch(cwd: string): Promise<string> {
    return (await this.git(["branch", "--show-current"], { cwd })).trim();
  }

  private async stagedPaths(cwd: string, head: string): Promise<Set<string>> {
    const names = await this.git(
      ["diff", "--cached", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", head],
      { cwd },
    );
    return new Set(names.split("\0").filter(Boolean));
  }

  private async pushUrl(cwd: string, remote: string): Promise<string | undefined> {
    const remotes = (await this.git(["remote"], { cwd })).trim().split(/\r?\n/);
    if (!remotes.includes(remote)) return undefined;
    const urls = (await this.git(["remote", "get-url", "--push", "--all", "--", remote], { cwd }))
      .trim()
      .split(/\r?\n/);
    if (urls.length === 1 && urls[0]) return urls[0];
  }

  private async remoteRefs(cwd: string, url: string, ref: string) {
    const output = await this.git(["ls-remote", "--symref", "--", url, "HEAD", ref], { cwd });
    const lines = output.split(/\r?\n/);
    const defaultRef = lines
      .find((line) => line.startsWith("ref: ") && line.endsWith("\tHEAD"))
      ?.slice(5)
      .split("\t")[0];
    const tip = lines.find((line) => line.endsWith(`\t${ref}`))?.split("\t")[0];
    return { defaultRef, tip };
  }

  private async snapshotCommit(cwd: string, tree: string, parent: string): Promise<string> {
    const out = await this.git(["commit-tree", tree, "-p", parent, "-m", "agentherd"], {
      cwd,
      env: IDENTITY,
    });
    return out.trim();
  }

  private async tree(cwd: string, commit: string): Promise<Map<string, TreeEntry>> {
    const out = await this.git(["ls-tree", "-r", "-z", commit], { cwd });
    const entries = new Map<string, TreeEntry>();
    for (const record of out.split("\0")) {
      if (record === "") continue;
      const tab = record.indexOf("\t");
      const [mode, type, object] = record.slice(0, tab).split(" ");
      if (tab < 0 || !mode || !type || !object) throw new Error("invalid tree entry");
      entries.set(record.slice(tab + 1), { mode, type, object });
    }
    return entries;
  }

  private async applyTree(
    cwd: string,
    base: string,
    source: Map<string, TreeEntry>,
    changes: Change[],
  ): Promise<string> {
    return this.withIndex(async (env) => {
      await this.git(["read-tree", base], { cwd, env });
      // Remove first to handle paths that replace a directory or become a directory.
      const records: string[] = [];
      const nullObject = "0".repeat(base.length);
      for (const { path, deleted } of changes) {
        if (deleted) records.push(`0 ${nullObject}\t${path}\0`);
      }
      for (const { path, deleted } of changes) {
        if (deleted) continue;
        const entry = source.get(path);
        if (entry === undefined) throw new Error("missing tree entry");
        records.push(`${entry.mode} ${entry.object}\t${path}\0`);
      }
      if (records.length > 0) {
        await this.git(["update-index", "-z", "--index-info"], {
          cwd,
          env,
          input: records.join(""),
        });
      }
      return (await this.git(["write-tree"], { cwd, env })).trim();
    });
  }

  private async extendBaseline(
    ws: TaskWorkspace,
    top: string,
    taskId: string,
    project: string,
    applied: Change[],
  ): Promise<void> {
    const base = ws.baseline ?? ws.start;
    if (base === undefined || applied.length === 0) return;
    const tree = await this.applyTree(top, base, await this.tree(top, project), applied);
    const baseline = await this.snapshotCommit(top, tree, base);
    await this.git(["update-ref", baselineRef(taskId), baseline], { cwd: top });
    ws.baseline = baseline;
  }

  /** Paths that differ between two commits. */
  private async changes(cwd: string, a: string, b: string): Promise<Change[]> {
    if (a === b) return [];
    const out = await this.git(
      ["diff", "--name-status", "-z", "--no-renames", "--ignore-submodules=none", a, b],
      { cwd },
    );
    const parts = out.split("\0");
    const list: Change[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i] ?? "";
      const path = parts[i + 1] ?? "";
      if (status === "" || path === "") continue;
      list.push({ path, deleted: status.startsWith("D") });
    }
    return list;
  }

  /** Check the whole choice under the project lock before write removes the first file. */
  private async present(cwd: string, commit: string, paths: string[]): Promise<string[]> {
    try {
      const out = await this.git(["ls-tree", "-r", "-z", "--name-only", commit, "--", ...paths], {
        cwd,
        env: { GIT_LITERAL_PATHSPECS: "1" },
      });
      const present = out.split("\0").filter(Boolean);
      if (canTakeTaskFiles(cwd, paths, new Set(present))) return present;
    } catch {
      // Git and filesystem errors can include private paths. Report only the failed check.
    }
    throw new WorkspacePathError();
  }

  private async same(cwd: string, a: string, b: string, path: string): Promise<boolean> {
    const blob = (c: string) =>
      this.git(["rev-parse", "--verify", "--quiet", `${c}:${path}`], { cwd }).then(
        (s) => s.trim(),
        () => "",
      );
    return (await blob(a)) === (await blob(b));
  }

  /** Writes `changes` from `commit` into the folder `dir`, leaving its index alone. */
  private async write(dir: string, commit: string, changes: Change[]): Promise<void> {
    for (const c of changes) {
      if (c.deleted) {
        rmSync(join(dir, c.path), {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 50,
        });
      }
    }
    const written = changes.filter((c) => !c.deleted).map((c) => c.path);
    if (written.length === 0) return;
    await this.withIndex((env) =>
      this.git(["checkout", commit, "--pathspec-from-file=-", "--pathspec-file-nul"], {
        cwd: dir,
        env: { ...env, GIT_LITERAL_PATHSPECS: "1" },
        input: `${written.join("\0")}\0`,
      }),
    );
  }

  /** Links the project's dependency folders into the copy and copies its .env files. */
  private async linkDeps(top: string, root: string): Promise<string[]> {
    let out: string;
    try {
      out = await this.git(
        ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
        { cwd: top },
      );
    } catch {
      return [];
    }
    const links: string[] = [];
    for (const raw of out.split("\0")) {
      if (raw === "") continue;
      const isDir = raw.endsWith("/");
      const rel = isDir ? raw.slice(0, -1) : raw;
      const name = basename(rel);
      const to = join(root, rel);
      try {
        if (isDir && LINKED_DIRS.has(name)) {
          if (isLink(to)) {
            links.push(rel);
            continue;
          }
          if (existsSync(to)) continue;
          mkdirSync(dirname(to), { recursive: true });
          symlinkSync(join(top, rel), to, process.platform === "win32" ? "junction" : "dir");
          links.push(rel);
        } else if (!isDir && COPIED_FILE.test(name) && !existsSync(to)) {
          mkdirSync(dirname(to), { recursive: true });
          copyFileSync(join(top, rel), to);
        }
      } catch {
        // An agent that needs a dependency that could not be linked installs it.
      }
    }
    return links;
  }
}

function refOf(taskId: string): string {
  return `refs/agentherd/tasks/${taskId}`;
}

function conflictRef(id: string): string {
  return `refs/agentherd/conflicts/${id}`;
}

function baselineRef(taskId: string): string {
  return `refs/agentherd/baselines/${taskId}`;
}

function safe(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40) || "project";
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function unlinkDir(path: string): void {
  if (!isLink(path)) return;
  try {
    unlinkSync(path);
  } catch {
    try {
      rmdirSync(path);
    } catch {
      // Already gone.
    }
  }
}
