// Projects with ids of their own (design "A Herder on every device", D16). A project is the same
// one in every folder that holds it; its folders are kept per device. The remote address is kept
// only as a hash: it can name a private server.

import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type HerdDb, herdDb } from "./change-log.ts";
import { type GitRun, runGit } from "./workspace.ts";

/** Schema 27. */
export const PROJECT_TABLES_SQL = `CREATE TABLE IF NOT EXISTS projects(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  remote TEXT,
  first_commit TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_folders(
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  last_used TEXT NOT NULL
);`;

export interface Project {
  id: string;
  name: string;
  /** Hash of the normalized git remote address. */
  remote?: string;
  /** The first commit of its history. */
  firstCommit?: string;
}

export interface ProjectFolder {
  id: string;
  projectId: string;
  /** The real path, so one folder has one entry. */
  path: string;
  lastUsed: string;
}

/** What a folder shows of the project it holds. */
export type FolderIdentity = Omit<Project, "id">;

/**
 * One form for the ssh and https addresses of a repository, without user name and password.
 * Undefined for a local path: it means nothing on another device.
 */
export function remoteAddress(remote: string): string | undefined {
  // `git@host:owner/name`; a single letter before the colon is a Windows drive.
  const scp = /^(?:[^/@]+@)?([^/:@]{2,}):(?!\/\/)(.+)$/.exec(remote);
  let url: URL;
  try {
    url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
  } catch {
    return undefined;
  }
  if (!/^(?:https?|ssh|git|git\+ssh|ssh\+git):$/.test(url.protocol) || url.hostname === "") {
    return undefined;
  }
  const port = url.port === "" || url.port === "22" ? "" : `:${url.port}`;
  const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return path === "" ? undefined : `${url.hostname}${port}/${path}`.toLowerCase();
}

/** The address of `origin`, or of the only remote. */
async function remoteOf(cwd: string, git: GitRun): Promise<string | undefined> {
  const names = (await git(["remote"], { cwd })).split(/\r?\n/).filter(Boolean);
  const name = names.includes("origin") ? "origin" : names.length === 1 ? names[0] : undefined;
  if (name === undefined) return undefined;
  const address = remoteAddress((await git(["remote", "get-url", "--", name], { cwd })).trim());
  return address === undefined ? undefined : createHash("sha256").update(address).digest("hex");
}

/** Undefined without a commit, and in a shallow clone, whose oldest commit is not the first. */
async function firstCommitOf(cwd: string, git: GitRun): Promise<string | undefined> {
  if ((await git(["rev-parse", "--is-shallow-repository"], { cwd })).trim() !== "false") {
    return undefined;
  }
  try {
    const out = await git(["rev-list", "--first-parent", "--max-parents=0", "HEAD"], { cwd });
    return out.trim().split(/\s+/)[0] || undefined;
  } catch {
    return undefined;
  }
}

/** Reads what a folder holds. `known`: its project so far, to read a long history only once. */
export async function identifyFolder(
  dir: string,
  known?: Project,
  git: GitRun = runGit,
): Promise<FolderIdentity> {
  let top: string;
  try {
    top = (await git(["rev-parse", "--show-toplevel"], { cwd: dir })).trim();
  } catch {
    return { name: basename(dir) };
  }
  const remote = await remoteOf(dir, git);
  const firstCommit =
    known?.firstCommit !== undefined && remote !== undefined && known.remote === remote
      ? known.firstCommit
      : await firstCommitOf(dir, git);
  return {
    name: basename(top),
    ...(remote === undefined ? {} : { remote }),
    ...(firstCommit === undefined ? {} : { firstCommit }),
  };
}

export class ProjectStore {
  private readonly db: HerdDb;

  private readonly replaced: (() => void) | undefined;
  constructor(db: DatabaseSync | HerdDb, replaced?: () => void) {
    this.replaced = replaced;
    this.db = herdDb(db);
  }

  /** In the order they were first used. */
  projects(): Project[] {
    return this.db
      .prepare("SELECT id, name, remote, first_commit FROM projects ORDER BY rowid")
      .all()
      .map((r) => ({
        id: String(r.id),
        name: String(r.name),
        ...(typeof r.remote === "string" ? { remote: r.remote } : {}),
        ...(typeof r.first_commit === "string" ? { firstCommit: r.first_commit } : {}),
      }));
  }

  /** Last used first. */
  folders(): ProjectFolder[] {
    return this.db
      .prepare(
        "SELECT id, project_id, path, last_used FROM project_folders ORDER BY last_used DESC, rowid",
      )
      .all()
      .map((r) => ({
        id: String(r.id),
        projectId: String(r.project_id),
        path: String(r.path),
        lastUsed: String(r.last_used),
      }));
  }

  /** Finds or makes the project of a folder a task works in, and notes when it was used. */
  async use(dir: string, at: string, git: GitRun = runGit): Promise<ProjectFolder> {
    const path = realpathSync.native(dir);
    const seen = await identifyFolder(path, this.projectAt(path), git);
    let folder: ProjectFolder | undefined;
    this.db.transaction(() => {
      folder = this.save(path, seen, at);
    });
    return folder as ProjectFolder;
  }

  private projectAt(path: string): Project | undefined {
    const folder = this.folders().find((f) => f.path === path);
    return folder && this.projects().find((p) => p.id === folder.projectId);
  }

  private save(path: string, seen: FolderIdentity, at: string): ProjectFolder {
    const all = this.projects();
    const old = this.folders().find((f) => f.path === path);
    const current = all.find((p) => p.id === old?.projectId);
    const project =
      current !== undefined && !replaced(current, seen)
        ? current
        : (matching(all, seen) ?? this.add(seen, at));
    this.learn(all, project, seen);
    const folder: ProjectFolder = {
      id: old?.id ?? randomUUID(),
      projectId: project.id,
      path,
      lastUsed: old !== undefined && old.lastUsed > at ? old.lastUsed : at,
    };
    // Another project in the same place is another folder to whoever holds the old id.
    if (old !== undefined && old.projectId !== project.id) {
      this.db.prepare("DELETE FROM project_folders WHERE id = ?").run(old.id);
      this.replaced?.();
      folder.id = randomUUID();
    }
    this.db
      .prepare(
        "INSERT INTO project_folders(id, project_id, path, last_used) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET last_used = excluded.last_used",
      )
      .run(folder.id, folder.projectId, folder.path, folder.lastUsed);
    return folder;
  }

  private add(seen: FolderIdentity, at: string): Project {
    const project = { id: randomUUID(), ...seen };
    this.db
      .prepare(
        "INSERT INTO projects(id, name, remote, first_commit, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(project.id, seen.name, seen.remote ?? null, seen.firstCommit ?? null, at);
    return project;
  }

  /** Keeps an address or first commit the project got later; an address belongs to one project. */
  private learn(all: Project[], project: Project, seen: FolderIdentity): void {
    const taken = all.some((p) => p.id !== project.id && p.remote === seen.remote);
    const remote = seen.remote !== undefined && !taken ? seen.remote : project.remote;
    const firstCommit = project.firstCommit ?? seen.firstCommit;
    if (remote === project.remote && firstCommit === project.firstCommit) return;
    this.db
      .prepare("UPDATE projects SET remote = ?, first_commit = ? WHERE id = ?")
      .run(remote ?? null, firstCommit ?? null, project.id);
  }
}

/** Another repository took the folder's place: neither its address nor its history fits. */
function replaced(current: Project, seen: FolderIdentity): boolean {
  if (seen.remote !== undefined && seen.remote === current.remote) return false;
  return (
    seen.firstCommit !== undefined &&
    current.firstCommit !== undefined &&
    seen.firstCommit !== current.firstCommit
  );
}

/**
 * The project with the same address; or with the same first commit when one side has no address,
 * as forks share a first commit. The name alone never joins two.
 */
function matching(all: Project[], seen: FolderIdentity): Project | undefined {
  if (seen.remote !== undefined) {
    const same = all.find((p) => p.remote === seen.remote);
    if (same !== undefined) return same;
  }
  if (seen.firstCommit === undefined) return undefined;
  const related = all.filter((p) => p.firstCommit === seen.firstCommit);
  const local = related.find((p) => p.remote === undefined);
  if (local !== undefined || seen.remote !== undefined) return local;
  // Without an address, two forks fit equally well: neither is picked.
  return related.length === 1 ? related[0] : undefined;
}
