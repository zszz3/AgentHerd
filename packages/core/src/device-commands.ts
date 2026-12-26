// Work the owner gives this computer from another of their devices (design "Tasks from the phone" §2-§4,
// ADR 0137). A command is saved in the transaction that notes its message and only then acted on. It
// runs at most once, is checked again right before it runs, and always gets an answer.

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { Timer } from "./clock.ts";
import type { StoredCommand } from "./device-command-store.ts";
import type { HerdContext } from "./herd-context.ts";
import { requiresOwnerRequest } from "./owner-request.ts";
import { composeTaskPrompt } from "./result-check.ts";
import type { SendToDevice } from "./shared-tasks.ts";
import type { TaskRunner } from "./task-runner.ts";

/** After connecting, commands wait until no message came for this long: a cancel may follow. */
const SETTLE_MS = 2_000;
const WAIT_MAX_MS = 24 * 60 * 60 * 1000;
/** A `find` is only for a computer that is there now. */
const FIND_MAX_MS = 60_000;
const CLOCK_AHEAD_MS = 5 * 60_000;
/** As long as message ids are kept. */
const KEEP_MS = 40 * 24 * 60 * 60 * 1000;
const ID_MAX = 100;
const NAME_MAX = 200;
const WORDS_MAX = 8_000;
const FOUND_MAX = 3;

interface Base {
  id: string;
  /** The device's clock. */
  at: number;
  until?: number;
}

export type DeviceCommand = Base &
  (
    | {
        type: "start";
        /** An id from `task.projects` or an earlier `find`, never a path. */
        folder: string;
        words: string;
        title: string;
        /** What the device's Herder adds; the agent sees that it is not the owner's. */
        context?: string;
        agent?: string;
        /** The command this one is sent again for. */
        replaces?: string;
      }
    | { type: "prompt"; task: string; words: string; replaces?: string }
    | { type: "stop" | "end"; task: string; turn: number }
    | { type: "cancel"; command: string }
    | { type: "find"; name: string }
  );

export type RefusedWhy =
  | "bad-command"
  | "not-allowed"
  | "clock"
  | "late"
  | "cancelled"
  /** The command to cancel, or the one before this one, already ran; `task` names its task. */
  | "already"
  | "no-command"
  | "no-folder"
  | "no-agent"
  | "no-task"
  /** The task has begun a newer turn than the one the owner saw. */
  | "went-on"
  /** The agent runs on the owner's own account and starts only at this computer. */
  | "only-here"
  | "failed";

/** Body of `task.answer`. */
export interface CommandAnswer {
  id: string;
  state: "done" | "refused" | "unsure";
  why?: RefusedWhy;
  task?: string;
  /** What a `find` found. */
  folders?: { id: string; label: string }[];
}

export interface CommandHelp {
  /** The agent and model for a task; throws when none can run it. */
  choose(agent: string | undefined): Promise<{ profile: string; model?: string }>;
  /** Folders of projects with that name, the best first. */
  find(name: string): string[];
}

class Refused extends Error {
  readonly why: RefusedWhy;
  readonly task: string | undefined;
  constructor(why: RefusedWhy, task?: string) {
    super(why);
    this.why = why;
    this.task = task;
  }
}

export class DeviceCommands {
  private readonly ctx: HerdContext;
  private readonly runner: TaskRunner;
  private link: { send: SendToDevice; help: CommandHelp } | undefined;
  private timer: Timer | undefined;
  private settling = false;
  private running: Promise<void> | undefined;
  /** Commands whose answer goes out at the next look. */
  private readonly unanswered = new Map<string, Pick<StoredCommand, "device" | "id">>();

  constructor(ctx: HerdContext, runner: TaskRunner) {
    this.ctx = ctx;
    this.runner = runner;
  }

  start(send: SendToDevice, help: CommandHelp): void {
    const { deviceCommands } = this.ctx.store;
    this.link = { send, help };
    deviceCommands.dropOld(this.now() - KEEP_MS);
    // The app stopped in the middle of these. None runs again.
    for (const c of deviceCommands.inState("running")) {
      const started =
        c.body.type === "start" && c.task !== undefined && this.ctx.following.has(c.task);
      deviceCommands.set(c, started ? "done" : "unsure");
      this.answerLater(c);
    }
    this.connected();
  }

  /** No command starts after this; resolves when the one that runs is through. */
  async stop(): Promise<void> {
    this.link = undefined;
    this.timer?.cancel();
    this.timer = undefined;
    await this.running;
  }

  /** The server gives what waited now, without saying where that ends. */
  connected(): void {
    this.settling = true;
    this.lookSoon();
  }

  /** A message from a device. Runs in the transaction that notes it, so it only saves. */
  message(m: { from: string; kind: string; body: Record<string, unknown> }): void {
    if (m.kind !== "task.command") return;
    const { store } = this.ctx;
    const { id } = m.body;
    if (!isText(id, ID_MAX)) {
      store.audit("devices.command-unreadable", { device: m.from });
      return;
    }
    const key = { device: m.from, id };
    this.answerLater(key);
    // The same command again gets the saved answer.
    if (store.deviceCommands.get(m.from, id) !== undefined) return;

    const command = readCommand(m.body);
    const now = this.now();
    let why: RefusedWhy | undefined;
    if (!store.sharedTasks.rights(m.from).tasks) why = "not-allowed";
    else if (command === undefined) why = "bad-command";
    else if (command.at > now + CLOCK_AHEAD_MS) why = "clock";
    store.deviceCommands.add({
      ...key,
      // What is refused here is not kept: it may be anything.
      body: why === undefined && command !== undefined ? { ...command } : {},
      state: why === undefined ? "saved" : "refused",
      ...(why === undefined ? {} : { why }),
      receivedAt: now,
    });
    store.audit("devices.command", {
      ...key,
      type: command?.type ?? null,
      ...(why === undefined ? {} : { refused: why }),
    });
    // At once, so it wins over a start that still waits.
    if (why === undefined && command?.type === "cancel") this.cancel(key, command.command);
  }

  private cancel(key: Pick<StoredCommand, "device" | "id">, target: string): void {
    const { deviceCommands } = this.ctx.store;
    const old = deviceCommands.get(key.device, target);
    if (old === undefined) deviceCommands.set(key, "refused", { why: "no-command" });
    else if (old.state === "saved") {
      deviceCommands.set(old, "refused", { why: "cancelled" });
      this.answerLater(old);
      deviceCommands.set(key, "done");
    } else if (old.state === "refused") deviceCommands.set(key, "done");
    else
      deviceCommands.set(key, "refused", {
        why: "already",
        ...(old.task === undefined ? {} : { task: old.task }),
      });
  }

  private now(): number {
    return this.ctx.clock.now().getTime();
  }

  private answerLater(c: Pick<StoredCommand, "device" | "id">): void {
    this.unanswered.set(JSON.stringify([c.device, c.id]), { device: c.device, id: c.id });
    this.lookSoon();
  }

  private lookSoon(): void {
    if (this.link === undefined) return;
    this.timer?.cancel();
    this.timer = this.ctx.clock.after(this.settling ? SETTLE_MS : 0, () => {
      this.timer = undefined;
      this.settling = false;
      this.running ??= this.runSaved().finally(() => {
        this.running = undefined;
        // One that came while the last one ended.
        if (this.unanswered.size > 0 && this.timer === undefined) this.lookSoon();
      });
    });
  }

  /** One after the other, in the order they came. */
  private async runSaved(): Promise<void> {
    const { store } = this.ctx;
    try {
      this.sendAnswers();
      while (this.link !== undefined && !this.settling) {
        const next = store.deviceCommands.inState("saved")[0];
        if (next === undefined) break;
        await this.runOne(next, this.link.help);
        this.sendAnswers();
      }
    } catch (error) {
      // Tasks here go on whatever happens to a command; it stays as it was saved.
      store.audit("devices.command-error", { message: (error as Error).message });
      this.unanswered.clear();
    }
  }

  private async runOne(c: StoredCommand, help: CommandHelp): Promise<void> {
    const { store } = this.ctx;
    try {
      await this.act(c, c.body as unknown as DeviceCommand, help);
    } catch (error) {
      // Stopping cut it off: the next start finds it as it is and says so.
      if (this.link === undefined) return;
      const refused = error instanceof Refused ? error : new Refused("failed");
      if (!(error instanceof Refused))
        store.audit("devices.command-failed", {
          device: c.device,
          id: c.id,
          message: (error as Error).message,
        });
      // A cancel that came meanwhile has answered it already.
      const state = store.deviceCommands.get(c.device, c.id)?.state;
      if (state === "saved" || state === "running")
        store.deviceCommands.set(c, "refused", {
          why: refused.why,
          ...(refused.task === undefined ? {} : { task: refused.task }),
        });
    }
    this.answerLater(c);
  }

  /** Whether it may still run, looked at right before it does. */
  private check(c: StoredCommand, command: DeviceCommand): void {
    const { store } = this.ctx;
    if (store.deviceCommands.get(c.device, c.id)?.state !== "saved") throw new Refused("cancelled");
    if (
      !store.sharedTasks.rights(c.device).tasks ||
      !store.devices.known().some((d) => d.id === c.device)
    )
      throw new Refused("not-allowed");
    const max =
      command.type === "find"
        ? FIND_MAX_MS
        : command.type === "start" || command.type === "prompt"
          ? WAIT_MAX_MS
          : Number.POSITIVE_INFINITY;
    if (this.now() > Math.min(command.until ?? Number.POSITIVE_INFINITY, command.at + max))
      throw new Refused("late");
  }

  private async act(c: StoredCommand, command: DeviceCommand, help: CommandHelp): Promise<void> {
    const { ctx, runner } = this;
    const { deviceCommands, projects, sharedTasks } = ctx.store;
    this.check(c, command);
    switch (command.type) {
      case "start": {
        this.replace(c, command.replaces);
        const folder = projects.folders().find((f) => f.id === command.folder);
        if (folder === undefined || !isFolder(folder.path)) throw new Refused("no-folder");
        const { agent } = command;
        if (agent !== undefined && requiresOwnerRequest(agent)) throw new Refused("only-here");
        const chosen = await help.choose(agent).catch((error: Error) => {
          ctx.store.audit("devices.command-failed", {
            device: c.device,
            id: c.id,
            message: error.message,
          });
          throw new Refused("no-agent");
        });
        // Trying the models took time: the owner may have thought again.
        if (this.link === undefined) return;
        this.check(c, command);
        const task = randomUUID();
        ctx.store.transaction(() => {
          deviceCommands.set(c, "running", { task });
          deviceCommands.noteOrigin(task, {
            device: c.device,
            command: c.id,
            words: command.words,
          });
        });
        // No step is allowed: what leaves the computer asks, also when the words name it.
        const { turn } = await runner.startTask(
          chosen.profile,
          folder.path,
          command.title,
          composeTaskPrompt(command.words, command.context),
          chosen.model,
          [],
          [],
          "device",
          false,
          task,
        );
        // How the turn ends is told by the task itself.
        turn.catch(() => {});
        break;
      }
      case "prompt": {
        this.replace(c, command.replaces);
        const f = ctx.following.get(command.task);
        if (f === undefined) throw new Refused("no-task");
        if (requiresOwnerRequest(f.profile.id)) throw new Refused("only-here");
        deviceCommands.set(c, "running", { task: command.task });
        // Words that do not arrive are reported to the owner by the task itself.
        runner
          .promptTask(command.task, composeTaskPrompt(command.words, undefined), [], "device")
          .catch(() => {});
        break;
      }
      case "stop":
      case "end": {
        const f = ctx.following.get(command.task);
        if (f === undefined) throw new Refused("no-task");
        if (sharedTasks.turns(command.task) !== command.turn)
          throw new Refused("went-on", command.task);
        deviceCommands.set(c, "running", { task: command.task });
        if (command.type === "end") await runner.letGo(command.task, ctx.texts.endedByOwner);
        else if (!f.ended) await runner.cancelTurn(command.task);
        break;
      }
      case "find": {
        const found: string[] = [];
        for (const path of help.find(command.name).slice(0, FOUND_MAX))
          found.push((await projects.use(path, ctx.clock.now().toISOString())).id);
        deviceCommands.setFound(c, found);
        break;
      }
      case "cancel":
        // Done when it came.
        return;
    }
    if (this.link !== undefined) deviceCommands.set(c, "done");
  }

  /** The device sends a command again after it got no answer: only one of the two may run. */
  private replace(c: StoredCommand, replaces: string | undefined): void {
    if (replaces === undefined) return;
    const { deviceCommands } = this.ctx.store;
    const old = deviceCommands.get(c.device, replaces);
    if (old === undefined || old.state === "refused") return;
    if (old.state !== "saved") throw new Refused("already", old.task);
    deviceCommands.set(old, "refused", { why: "cancelled" });
    this.answerLater(old);
  }

  private sendAnswers(): void {
    const { link } = this;
    if (link === undefined) return;
    const { deviceCommands, projects } = this.ctx.store;
    for (const [key, { device, id }] of this.unanswered) {
      const c = deviceCommands.get(device, id);
      // One that still waits is answered when it is through.
      if (c?.state === "saved" || c?.state === "running") continue;
      this.unanswered.delete(key);
      if (c === undefined) continue;
      const folders = projects.folders();
      const answer: CommandAnswer = {
        id,
        state: c.state,
        ...(c.why === undefined ? {} : { why: c.why as RefusedWhy }),
        ...(c.task === undefined ? {} : { task: c.task }),
        ...(c.found === undefined
          ? {}
          : {
              folders: c.found.flatMap((found) => {
                const f = folders.find((x) => x.id === found);
                return f === undefined
                  ? []
                  : [{ id: f.id, label: f.path.split(/[\\/]/).slice(-2).join("/") }];
              }),
            }),
      };
      link.send(device, "task.answer", { ...answer }, (old) => old.body.id === id);
    }
  }
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= max;
}

type Check = (value: unknown) => boolean;
const text =
  (max: number): Check =>
  (value) =>
    isText(value, max);
const whole: Check = (value) => Number.isSafeInteger(value) && Number(value) >= 0;

const BASE: Record<string, Check> = { id: text(ID_MAX), type: text(ID_MAX), at: whole };
const ONE_TASK: Record<string, Check> = { task: text(ID_MAX), turn: whole };

const SHAPES: Record<
  DeviceCommand["type"],
  { must: Record<string, Check>; may?: Record<string, Check> }
> = {
  start: {
    must: { folder: text(ID_MAX), words: text(WORDS_MAX), title: text(NAME_MAX) },
    may: { context: text(WORDS_MAX), agent: text(ID_MAX), replaces: text(ID_MAX) },
  },
  prompt: {
    must: { task: text(ID_MAX), words: text(WORDS_MAX) },
    may: { replaces: text(ID_MAX) },
  },
  stop: { must: ONE_TASK },
  end: { must: ONE_TASK },
  cancel: { must: { command: text(ID_MAX) } },
  find: { must: { name: text(NAME_MAX) } },
};

/** Undefined when a field is missing, unknown or wrong: a command is refused, never guessed. */
export function readCommand(body: Record<string, unknown>): DeviceCommand | undefined {
  const { type } = body;
  if (typeof type !== "string" || !Object.hasOwn(SHAPES, type)) return undefined;
  const shape = SHAPES[type as DeviceCommand["type"]];
  const must = { ...BASE, ...shape.must };
  const all: Record<string, Check> = { ...must, until: whole, ...shape.may };
  if (Object.keys(must).some((key) => !Object.hasOwn(body, key))) return undefined;
  for (const [key, value] of Object.entries(body))
    if (!Object.hasOwn(all, key) || all[key]?.(value) !== true) return undefined;
  return body as unknown as DeviceCommand;
}
