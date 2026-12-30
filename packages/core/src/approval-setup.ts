// How this computer learns the key a phone signs sensitive approvals with (ADR 0138). The phone's
// device key cannot vouch for it, so the owner compares six digits. The phone fixes its key and a
// hash of its random number first, then this computer gives its number, then the phone shows its
// own: nobody in between can try keys until the digits agree.

import { randomBytes } from "node:crypto";
import type { Timer } from "./clock.ts";
import type { HerdContext } from "./herd-context.ts";
import type { SendToDevice } from "./shared-tasks.ts";

/** What a phone says in `can` when it can sign approvals. */
export const APPROVALS_ABILITY = "approvals/1";

const SETUP_MS = 5 * 60_000;
const KEY_MAX = 200;

/** From `@agentherd/devices`, which core does not import. */
export interface SetupHelp {
  /** This computer; undefined when it is in no herd. */
  self(): { herd: string; id: string } | undefined;
  /** What a side sends before it may show its random number. */
  commitTo(random: string): Promise<string>;
  digits(k: {
    herd: string;
    computer: string;
    phone: string;
    key: string;
    computerRandom: string;
    phoneRandom: string;
  }): Promise<string>;
  /** The view changed. */
  changed(): void;
}

export interface ApprovalSetupView {
  device: string;
  /** Six digits to compare; not set while the phone has not answered. */
  digits?: string;
  until: number;
}

interface Setup extends ApprovalSetupView {
  id: string;
  random: string;
  timer: Timer;
  said?: { key: string; commit: string };
}

const isWord = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max && /^[A-Za-z0-9_-]+$/.test(value);

export class ApprovalSetup {
  private readonly ctx: HerdContext;
  private link: { send: SendToDevice; help: SetupHelp } | undefined;
  private setup: Setup | undefined;

  constructor(ctx: HerdContext) {
    this.ctx = ctx;
  }

  start(send: SendToDevice, help: SetupHelp): void {
    this.link = { send, help };
  }

  stop(): void {
    this.end();
    this.link = undefined;
  }

  view(): ApprovalSetupView | undefined {
    if (this.setup === undefined) return undefined;
    const { device, digits, until } = this.setup;
    return { device, until, ...(digits === undefined ? {} : { digits }) };
  }

  /** The owner turns signing on for a phone (local API only). */
  begin(device: string): void {
    const { link } = this;
    if (link === undefined || !this.mayHave(device)) throw new Error("not allowed");
    this.end();
    const id = randomBytes(16).toString("base64url");
    this.setup = {
      device,
      id,
      random: randomBytes(32).toString("base64url"),
      until: this.ctx.clock.now().getTime() + SETUP_MS,
      timer: this.ctx.clock.after(SETUP_MS, () => this.cancel()),
    };
    link.send(device, "approval.key-wanted", { setup: id });
    link.help.changed();
  }

  /** The owner compared the digits at this computer (local API only). */
  confirm(same: boolean): void {
    const { setup } = this;
    if (setup?.digits === undefined || setup.said === undefined)
      throw new Error("nothing to confirm");
    const saved = same && this.mayHave(setup.device);
    if (saved) {
      const { store, clock } = this.ctx;
      const { key } = setup.said;
      store.transaction(() => {
        store.approvalKeys.set(setup.device, key, clock.now().toISOString());
        store.audit("devices.approval-on", { device: setup.device });
      });
    }
    this.finish(saved);
  }

  cancel(): void {
    if (this.setup !== undefined) this.finish(false);
  }

  /** Runs in the transaction that notes the message, so the work comes after it. */
  message(m: { from: string; kind: string; body: Record<string, unknown> }): void {
    if (m.kind !== "approval.key" && m.kind !== "approval.key-reveal") return;
    void Promise.resolve()
      .then(() => this.hear(m))
      .catch((error: Error) =>
        this.ctx.store.audit("devices.approval-error", { device: m.from, message: error.message }),
      );
  }

  private async hear(m: {
    from: string;
    kind: string;
    body: Record<string, unknown>;
  }): Promise<void> {
    const { link, setup } = this;
    if (link === undefined || setup?.device !== m.from || setup.id !== m.body.setup) return;
    if (m.kind === "approval.key") {
      const { key, commit } = m.body;
      // Only the first counts: a second key would come after our number is known.
      if (setup.said !== undefined || !isWord(key, KEY_MAX) || !isWord(commit, 43)) return;
      setup.said = { key, commit };
      link.send(m.from, "approval.key-random", { setup: setup.id, random: setup.random });
      return;
    }
    const { random } = m.body;
    const self = link.help.self();
    if (setup.said === undefined || setup.digits !== undefined || self === undefined) return;
    if (!isWord(random, 43)) return;
    const { key, commit } = setup.said;
    const promised = (await link.help.commitTo(random)) === commit;
    const digits = await link.help.digits({
      herd: self.herd,
      computer: self.id,
      phone: m.from,
      key,
      computerRandom: setup.random,
      phoneRandom: random,
    });
    if (this.setup !== setup || setup.digits !== undefined) return;
    if (!promised) {
      this.ctx.store.audit("devices.approval-setup-refused", { device: m.from });
      this.cancel();
      return;
    }
    setup.digits = digits;
    link.help.changed();
  }

  private mayHave(device: string): boolean {
    const { devices, sharedTasks } = this.ctx.store;
    const { tasks, can } = sharedTasks.rights(device);
    return tasks && can.includes(APPROVALS_ABILITY) && devices.known().some((d) => d.id === device);
  }

  private finish(saved: boolean): void {
    const ended = this.end();
    if (ended === undefined) return;
    this.link?.send(ended.device, "approval.key-done", { setup: ended.id, saved });
    this.link?.help.changed();
  }

  private end(): Setup | undefined {
    const { setup } = this;
    setup?.timer.cancel();
    this.setup = undefined;
    return setup;
  }
}
