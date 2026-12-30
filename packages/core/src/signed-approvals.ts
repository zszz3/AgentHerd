// Sensitive approvals the owner signs on the phone (ADR 0138): one request for one open item, for
// five minutes and one use. Requests live in memory, so a restart ends them. Whatever does not fit
// means nothing runs.

import { randomBytes } from "node:crypto";
import { redact } from "@agentherd/rules";
import type { HerdContext } from "./herd-context.ts";
import type { SendToDevice } from "./shared-tasks.ts";

export const REQUEST_MS = 5 * 60_000;
/** An `approval.open` that waited longer at the server is not answered. */
const OPEN_MAX_MS = 60_000;
const TEXT_MAX = 8_000;
const REQUESTS_MAX = 20;
const FAILURES_MAX = 3;
const FAILURES_MS = 10 * 60_000;

export interface SignedRequest {
  herd: string;
  computer: string;
  phone: string;
  item: string;
  request: string;
  until: number;
}

/** From `@agentherd/devices`, which core does not import. */
export interface SignedHelp {
  /** This computer; undefined when it is in no herd. */
  self(): { herd: string; id: string; name: string } | undefined;
  /** Writes characters the owner could not see as codes. */
  visible(text: string): string;
  check(key: string, signature: string, request: SignedRequest, text: string): Promise<boolean>;
  /** A phone lost its key. */
  changed(): void;
}

export type SignedResult =
  | "done"
  /** Not open any more. */
  | "closed"
  /** This item cannot be allowed on the phone. */
  | "elsewhere"
  | "late"
  /** The account is not the login the card named. */
  | "changed"
  | "denied"
  | "bad-signature"
  /** The phone may not sign, or may not any more. */
  | "off"
  | "failed";

interface Open extends SignedRequest {
  text: string;
  key: string;
}

export class SignedApprovals {
  private readonly ctx: HerdContext;
  private link: { send: SendToDevice; help: SignedHelp } | undefined;
  private readonly open = new Map<string, Open>();
  private readonly failures = new Map<string, number[]>();

  constructor(ctx: HerdContext) {
    this.ctx = ctx;
  }

  start(send: SendToDevice, help: SignedHelp): void {
    this.link = { send, help };
  }

  stop(): void {
    this.link = undefined;
    this.open.clear();
  }

  /** Runs in the transaction that notes the message, so the work comes after it. */
  message(m: { from: string; kind: string; at: number; body: Record<string, unknown> }): void {
    if (m.kind !== "approval.open" && m.kind !== "approval.signed") return;
    const work = m.kind === "approval.open" ? () => this.offer(m) : () => this.signed(m);
    void Promise.resolve()
      .then(work)
      .catch((error: Error) =>
        this.ctx.store.audit("devices.approval-error", { device: m.from, message: error.message }),
      );
  }

  private now(): number {
    return this.ctx.clock.now().getTime();
  }

  /** The phone's key while it is paired and both switches are on. */
  private keyOf(phone: string): string | undefined {
    const { devices, sharedTasks, approvalKeys } = this.ctx.store;
    if (!devices.known().some((d) => d.id === phone) || !sharedTasks.rights(phone).tasks)
      return undefined;
    return approvalKeys.get(phone);
  }

  private offer(m: { from: string; at: number; body: Record<string, unknown> }): void {
    const { link } = this;
    const { item } = m.body;
    if (link === undefined || typeof item !== "string") return;
    if (Math.abs(this.now() - m.at) > OPEN_MAX_MS) return;
    const made = this.request(m.from, item, link.help);
    if (typeof made === "string") link.send(m.from, "approval.done", { item, result: made });
    else {
      const { request, text, until } = made;
      link.send(m.from, "approval.request", { request, item, text, until });
    }
  }

  /** A new request for the item, or why there is none. */
  private request(phone: string, item: string, help: SignedHelp): Open | SignedResult {
    const key = this.keyOf(phone);
    const self = help.self();
    if (key === undefined || self === undefined) return "off";
    const found = this.ctx.inbox.signable(item);
    if (found === undefined) return "elsewhere";
    const { signable, task } = found;
    if (signable.denied()) return "denied";
    const raw = [
      self.name,
      task,
      signable.title,
      signable.account,
      JSON.stringify(signable.parameters, null, 2),
    ].join("\n");
    const text = help.visible(raw);
    const { secrets } = this.ctx.opts;
    if (text.length > TEXT_MAX || redact(raw, secrets) !== raw || redact(text, secrets) !== text)
      return "elsewhere";
    for (const [id, r] of this.open)
      if (r.until <= this.now() || (r.phone === phone && r.item === item)) this.open.delete(id);
    if (this.open.size >= REQUESTS_MAX) return "failed";
    const request: Open = {
      herd: self.herd,
      computer: self.id,
      phone,
      item,
      request: randomBytes(16).toString("base64url"),
      until: this.now() + REQUEST_MS,
      text,
      key,
    };
    this.open.set(request.request, request);
    return request;
  }

  private async signed(m: { from: string; body: Record<string, unknown> }): Promise<void> {
    const { link } = this;
    const { request: id, signature } = m.body;
    if (link === undefined || typeof id !== "string" || typeof signature !== "string") return;
    const request = this.open.get(id);
    const mine = request?.phone === m.from ? request : undefined;
    // Used from here on, whatever comes of it.
    if (mine !== undefined) this.open.delete(id);
    let result: SignedResult;
    try {
      result = mine === undefined ? "late" : await this.decide(mine, signature, link.help);
    } catch (error) {
      result = "failed";
      this.ctx.store.audit("devices.approval-error", {
        device: m.from,
        message: (error as Error).message,
      });
    }
    if (result !== "done")
      this.ctx.store.audit("devices.approval-refused", {
        device: m.from,
        request: id,
        ...(mine === undefined ? {} : { itemId: mine.item }),
        result,
      });
    if (result === "bad-signature") this.failed(m.from);
    link.send(m.from, "approval.done", { request: id, result });
  }

  private async decide(r: Open, signature: string, help: SignedHelp): Promise<SignedResult> {
    if (this.keyOf(r.phone) !== r.key) return "off";
    if (this.now() >= r.until) return "late";
    if (!(await help.check(r.key, signature, r, r.text))) return "bad-signature";
    const found = this.ctx.inbox.signable(r.item);
    if (found === undefined) return "closed";
    if (!(await found.signable.current())) return "changed";
    // The checks above took time. Nothing waits between these and the saved decision.
    const self = help.self();
    if (this.link === undefined || self?.herd !== r.herd || self.id !== r.computer) return "off";
    if (this.keyOf(r.phone) !== r.key) return "off";
    if (this.now() >= r.until) return "late";
    if (found.signable.denied()) return "denied";
    const done = await this.ctx.inbox.allowSigned(r.item, { device: r.phone, request: r.request });
    return done ? "done" : "closed";
  }

  /** Too many bad signatures: the phone has to be set up again at this computer. */
  private failed(phone: string): void {
    const now = this.now();
    const recent = [...(this.failures.get(phone) ?? []).filter((t) => t > now - FAILURES_MS), now];
    this.failures.set(phone, recent);
    if (recent.length < FAILURES_MAX) return;
    this.failures.delete(phone);
    this.ctx.store.approvalKeys.drop(phone);
    this.ctx.store.audit("devices.approval-off", { device: phone, reason: "bad-signatures" });
    this.link?.help.changed();
  }
}
