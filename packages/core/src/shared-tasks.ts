// Tells the owner's other devices about the tasks here (design "Tasks from the phone" §1, §2, §5).
// Only a device whose switch the owner turned on, and that understands these messages, is told
// anything. A state is the whole of what is shared about a task and replaces the one before.

import { realpathSync } from "node:fs";
import type { Stage } from "@agentherd/protocol";
import { redact } from "@agentherd/rules";
import type { Timer } from "./clock.ts";
import type { OutMessage } from "./device-store.ts";
import type { Following, HerdContext } from "./herd-context.ts";
import type { WaitingItem } from "./inbox.ts";

/** What a device says in `can` when it understands the messages below. */
export const TASKS_ABILITY = "tasks/1";

/** Changes that come together are looked at once. */
const LOOK_MS = 50;
/** Changes that need nobody go out at most this often per task. */
const QUIET_MS = 2_000;
const ENDED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const TASKS_MAX = 50;
const FOLDERS_MAX = 200;
const REPORT_MAX = 4_000;
const WORDS_MAX = 8_000;
const WAIT_TEXT_MAX = 8_000;

export interface SharedWait extends Omit<WaitingItem, "sessionId" | "where"> {
  /** Where it must be allowed instead; `computer` when the text is too long to show whole. */
  where?: "channel" | "computer";
}

/** Body of `task.state`. */
export interface SharedTask {
  task: string;
  /** A device ignores a state with a smaller number than the one it has. */
  rev: number;
  /** Prompts the task got so far. */
  turn: number;
  title: string;
  /** The owner's words that started it and the device they came from; not set for one from here. */
  words?: string;
  from?: string;
  project: string;
  /** The id of its folder in `task.projects`. */
  folder?: string;
  agent: string;
  stage: Stage;
  report: string;
  startedAt: string;
  at: string;
  ended?: { at: string; why: string };
  waits: SharedWait[];
}

/** Body of `task.projects`. */
export interface SharedProjects {
  projects: {
    id: string;
    name: string;
    remote?: string;
    firstCommit?: string;
    /** Last used first; the label is the end of the path. */
    folders: { id: string; label: string }[];
  }[];
}

/** Body of `task.list`: the device drops every task that is not on it. */
export interface SharedList {
  /** The owner's switch for this device. */
  allowed: boolean;
  tasks: string[];
}

/** Sends to one device; `Devices.send` in `@agentherd/devices`. */
export type SendToDevice = (
  to: string,
  kind: string,
  body: Record<string, unknown>,
  replaces?: (old: OutMessage) => boolean,
) => boolean;

interface Told {
  state: SharedTask;
  text: string;
  /** Stage, end and approvals: a change here goes out at once. */
  urgent: string;
  sentAt: number;
}

export class SharedTasks {
  private readonly ctx: HerdContext;
  private send: SendToDevice | undefined;
  private timer: { at: number; timer: Timer } | undefined;
  private readonly told = new Map<string, Told>();
  private toldProjects = "";
  /** Devices that get everything at the next look. */
  private readonly asked = new Set<string>();

  constructor(ctx: HerdContext) {
    this.ctx = ctx;
  }

  start(send: SendToDevice): void {
    const { devices, sharedTasks } = this.ctx.store;
    this.send = send;
    sharedTasks.keepOnly(devices.known().map((d) => d.id));
    for (const id of this.targets()) this.asked.add(id);
    this.changed();
  }

  stop(): void {
    this.send = undefined;
    this.timer?.timer.cancel();
    this.timer = undefined;
    this.asked.clear();
  }

  /** Something about a task, an approval or a project may have changed. */
  changed(): void {
    this.lookIn(LOOK_MS);
  }

  /** The owner's switch for a device (local API only). */
  allow(device: string, on: boolean): void {
    const { store } = this.ctx;
    if (!store.devices.known().some((d) => d.id === device)) throw new Error("unknown device");
    if (store.sharedTasks.rights(device).tasks === on) return;
    // One write, no transaction of its own: pairing turns it on inside the one that adds the device.
    if (on) store.sharedTasks.allowTasks(device, true);
    else
      store.transaction(() => {
        store.sharedTasks.allowTasks(device, false);
        // What still waits here must not reach it any more.
        for (const m of store.devices.out())
          if (m.to === device && m.kind.startsWith("task.")) store.devices.dropOut(m.id);
      });
    store.audit("devices.tasks-allowed", { device, on });
    this.ask(device);
  }

  /** What a device said it can do. */
  abilities(device: string, said: { type?: "computer" | "phone"; can?: string[] }): void {
    const { sharedTasks } = this.ctx.store;
    const before = sharedTasks.rights(device);
    sharedTasks.noteAbilities(device, said);
    if (before.tasks && !before.can.includes(TASKS_ABILITY)) this.ask(device);
  }

  /** A message from a device. Runs in the transaction that notes it, so the work comes later. */
  message(m: { from: string; kind: string }): void {
    if (m.kind === "task.wanted") this.ask(m.from);
  }

  private ask(device: string): void {
    this.asked.add(device);
    this.changed();
  }

  private targets(): string[] {
    const { devices, sharedTasks } = this.ctx.store;
    return devices
      .known()
      .map((d) => d.id)
      .filter((id) => {
        const { tasks, can } = sharedTasks.rights(id);
        return tasks && can.includes(TASKS_ABILITY);
      });
  }

  private lookIn(ms: number): void {
    if (this.send === undefined) return;
    const { clock } = this.ctx;
    const at = clock.now().getTime() + ms;
    if (this.timer !== undefined) {
      if (this.timer.at <= at) return;
      this.timer.timer.cancel();
    }
    this.timer = {
      at,
      timer: clock.after(ms, () => {
        this.timer = undefined;
        // Tasks here go on whatever happens to the other devices.
        try {
          this.look();
        } catch (error) {
          this.ctx.store.audit("devices.tasks-error", { message: (error as Error).message });
        }
      }),
    };
  }

  private look(): void {
    const { send } = this;
    if (send === undefined) return;
    const asked = [...this.asked];
    this.asked.clear();
    const targets = this.targets();
    for (const id of asked)
      if (
        !targets.includes(id) &&
        this.ctx.store.sharedTasks.rights(id).can.includes(TASKS_ABILITY)
      )
        this.sendList(send, id, { allowed: false, tasks: [] });
    if (targets.length === 0) {
      this.told.clear();
      this.toldProjects = "";
      return;
    }

    const now = this.ctx.clock.now().getTime();
    const shared = this.shared(now);
    const waits = this.ctx.inbox.waiting();
    const folders = this.ctx.store.projects.folders();
    let again: number | undefined;
    const fresh = new Set<string>();
    for (const f of shared) {
      const { id } = f.task;
      const before = this.told.get(id);
      const state = this.stateOf(f, waits, folders);
      const text = JSON.stringify(state);
      if (before?.text === text) continue;
      const urgent = JSON.stringify([state.stage, state.ended, state.waits.map((w) => w.shown)]);
      if (before?.urgent === urgent && now - before.sentAt < QUIET_MS) {
        again = Math.min(again ?? QUIET_MS, before.sentAt + QUIET_MS - now);
        continue;
      }
      const rev = this.ctx.store.sharedTasks.nextRev(id, now);
      this.told.set(id, { state: { ...state, rev }, text, urgent, sentAt: now });
      fresh.add(id);
    }
    const ids = shared.map((f) => f.task.id);
    for (const id of this.told.keys()) if (!ids.includes(id)) this.told.delete(id);

    const projects = this.projects(folders);
    const projectsText = JSON.stringify(projects);
    const projectsChanged = projectsText !== this.toldProjects;
    this.toldProjects = projectsText;
    for (const to of targets) {
      const all = asked.includes(to);
      if (all || projectsChanged) send(to, "task.projects", { ...projects }, () => true);
      for (const [id, { state }] of this.told)
        if (all || fresh.has(id))
          send(to, "task.state", { ...state }, (old) => old.body.task === id);
      if (all) this.sendList(send, to, { allowed: true, tasks: ids });
    }
    if (again !== undefined) this.lookIn(again);
  }

  private sendList(send: SendToDevice, to: string, list: SharedList): void {
    send(to, "task.list", { ...list }, () => true);
  }

  /** Open tasks and those that ended in the last days, the newest `TASKS_MAX`. */
  private shared(now: number): Following[] {
    return [...this.ctx.following.values()]
      .filter((f) => !f.ended || Date.parse(f.endedAt ?? f.task.updatedAt) >= now - ENDED_KEEP_MS)
      .sort(
        (a, b) =>
          Number(a.ended) - Number(b.ended) || b.task.updatedAt.localeCompare(a.task.updatedAt),
      )
      .slice(0, TASKS_MAX);
  }

  private stateOf(
    f: Following,
    waits: readonly WaitingItem[],
    folders: readonly { id: string; path: string }[],
  ): Omit<SharedTask, "rev"> {
    const { task } = f;
    const clean = (text: string, max = REPORT_MAX): string => {
      const safe = redact(text, this.ctx.opts.secrets);
      return safe.length <= max ? safe : `${safe.slice(0, max - 1)}…`;
    };
    const path = f.workspace?.project === undefined ? undefined : realPath(f.workspace.project);
    const folder = folders.find((p) => p.path === path)?.id;
    const origin = this.ctx.store.deviceCommands.origin(task.id);
    return {
      task: task.id,
      turn: this.ctx.store.sharedTasks.turns(task.id),
      title: clean(task.title),
      ...(origin === undefined
        ? {}
        : { words: clean(origin.words, WORDS_MAX), from: origin.device }),
      project: clean(task.project),
      ...(folder === undefined ? {} : { folder }),
      agent: task.agent,
      stage: task.stage,
      report: clean(task.lastReport),
      startedAt: task.startedAt,
      at: task.updatedAt,
      ...(f.ended
        ? { ended: { at: f.endedAt ?? task.updatedAt, why: clean(f.endedWhy ?? "") } }
        : {}),
      waits: waits
        .filter((w) => w.sessionId === task.id)
        .map(({ sessionId: _, ...w }) =>
          w.text.length <= WAIT_TEXT_MAX
            ? w
            : { ...w, text: clean(w.text, WAIT_TEXT_MAX), where: w.where ?? "computer" },
        ),
    };
  }

  private projects(
    folders: readonly { id: string; projectId: string; path: string }[],
  ): SharedProjects {
    const recent = folders.slice(0, FOLDERS_MAX);
    return {
      projects: this.ctx.store.projects
        .projects()
        .map((p) => ({
          ...p,
          folders: recent
            .filter((f) => f.projectId === p.id)
            .map((f) => ({ id: f.id, label: f.path.split(/[\\/]/).slice(-2).join("/") })),
        }))
        .filter((p) => p.folders.length > 0),
    };
  }
}

/** Projects are kept by real path; a folder that is gone has none. */
function realPath(dir: string): string | undefined {
  try {
    return realpathSync.native(dir);
  } catch {
    return undefined;
  }
}
