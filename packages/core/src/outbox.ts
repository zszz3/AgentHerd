// Messages for the owner are stored before they are sent and kept until the channel took them
// (docs/spec/04-herder.md "Delivery"). A failed send is retried with a growing delay, and what a
// crash or stop left unsent goes out after the next start.

import { randomBytes, randomUUID } from "node:crypto";
import type { Channel, MessageRef, View } from "@agentherd/protocol";
import type { Clock, Timer } from "./clock.ts";
import type { DeliveryRecord, MailboxMessage } from "./mailbox-progress.ts";
import type { OutboxRow, Store } from "./store.ts";

/** First retry delay; it doubles up to OUTBOX_MAX_DELAY_MS. */
export const OUTBOX_FIRST_DELAY_MS = 2_000;
export const OUTBOX_MAX_DELAY_MS = 60_000;
/** A message the channel did not take for this long is dropped (and audited). */
export const OUTBOX_GIVE_UP_MS = 24 * 60 * 60 * 1000;

export function retryDelay(attempts: number): number {
  return Math.min(OUTBOX_FIRST_DELAY_MS * 2 ** Math.max(0, attempts - 1), OUTBOX_MAX_DELAY_MS);
}

export class Outbox {
  private timer: Timer | undefined;
  private timerAt = Number.POSITIVE_INFINITY;
  private readonly sending = new Set<string>();
  private running = false;

  private readonly channel: Channel;
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly sendLocal: ((view: View, id: string) => Promise<MessageRef>) | undefined;
  private readonly sent: ((view: View, ref: MessageRef) => void) | undefined;

  /** @param sent told each time the channel took a message, now or on a later try. */
  constructor(
    channel: Channel,
    store: Store,
    clock: Clock,
    sent?: (view: View, ref: MessageRef) => void,
    sendLocal?: (view: View, id: string) => Promise<MessageRef>,
  ) {
    this.sendLocal = sendLocal;
    this.channel = channel;
    this.store = store;
    this.clock = clock;
    this.sent = sent;
  }

  /** Sends what an earlier run left unsent and retries from now on. */
  start(): void {
    this.running = true;
    void this.flush(true);
  }

  stop(): void {
    this.running = false;
    this.timer?.cancel();
    this.timer = undefined;
    this.timerAt = Number.POSITIVE_INFINITY;
  }

  /**
   * Stores the view, then sends it. Returns the channel's reference once it took the message;
   * `undefined` when it did not (yet): the message is retried later and never thrown.
   */
  async send(view: View, taskId?: string): Promise<MessageRef | undefined> {
    const now = this.clock.now().toISOString();
    const row: OutboxRow = {
      id: randomUUID(),
      ...(this.channel.id === "app" && { localId: randomBytes(8).toString("hex") }),
      view,
      ...(taskId === undefined ? {} : { taskId }),
      attempts: 0,
      nextAt: now,
      createdAt: now,
    };
    try {
      this.store.addOutbox(row);
    } catch (error) {
      // herd.db is not writable: still try to send once.
      this.store.audit("send.error", { kind: view.kind, message: (error as Error).message });
    }
    return this.attempt(row);
  }

  /** Record the message in the caller's transaction. Only send after it commits. */
  enqueueMailbox(view: View, message: MailboxMessage): OutboxRow {
    const row = this.enqueue(view);
    this.store.mailbox.progress.attach({
      ...message,
      id: row.id,
      channel: this.channel.id,
      status: "queued",
      at: row.createdAt,
    });
    return row;
  }

  /** Called in the same transaction as the work which requires a notice. */
  enqueue(view: View, id = String(randomUUID())): OutboxRow {
    const now = this.clock.now().toISOString();
    const row: OutboxRow = {
      id,
      ...(this.channel.id === "app" ? { localId: randomBytes(8).toString("hex") } : {}),
      view,
      createdAt: now,
      nextAt: now,
      attempts: 0,
    };
    this.store.addOutbox(row);
    return row;
  }

  async sendMailbox(row: OutboxRow): Promise<MessageRef | undefined> {
    return this.attempt(row);
  }

  goalDestination?: () => string;
  goalsChanged?: () => void;

  recheckReminder?: (message: NonNullable<MailboxMessage["reminder"]>) => Promise<View | undefined>;
  mailboxChanged?: () => void;

  private settle(
    row: OutboxRow,
    delivery: DeliveryRecord | undefined,
    status: "accepted" | "failed" | "uncertain" | "cancelled",
    ref?: MessageRef,
  ): void {
    if (!delivery) {
      if (row.id.startsWith("goal:")) {
        this.store.transaction(() => {
          this.store.goals.sent(row.id, status, ref);
          this.remove(row);
        });
        return;
      }
      this.remove(row);
      return;
    }
    const at = this.clock.now().toISOString();
    this.store.transaction(() => {
      this.store.mailbox.progress.settle({
        ...delivery,
        status,
        at,
        ...(ref ? { ref } : {}),
        ...(status === "uncertain" || status === "failed" ? { saved: row.view } : {}),
      });
      this.remove(row);
    });
  }

  /** Messages still waiting for the channel. */
  pending(): number {
    return this.rows().length;
  }

  private rows(): OutboxRow[] {
    const rows = this.store.outbox();
    if (!this.sendLocal && this.channel.id !== "app") return rows;
    return [...this.store.appOutbox(), ...rows].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
  }

  private remove(row: OutboxRow): void {
    this.store.deleteOutbox(row.id, row.localId !== undefined);
  }

  /**
   * Drops the unsent messages `match` picks, so they never go out: they are no longer true.
   * One the channel is taking right now cannot be stopped. Returns how many were dropped.
   */
  drop(match: (view: View) => boolean): number {
    let dropped = 0;
    for (const row of this.rows()) {
      if (this.sending.has(row.id) || !match(row.view)) continue;
      this.settle(row, this.store.mailbox.progress.get(row.id), "cancelled");
      dropped++;
    }
    return dropped;
  }

  private async attempt(row: OutboxRow): Promise<MessageRef | undefined> {
    if (row.localId && !this.sendLocal && this.channel.id !== "app") return undefined;
    if (this.sending.has(row.id)) return undefined;
    const delivery = this.store.mailbox.progress.get(row.id);
    this.sending.add(row.id);
    let accepted = false;
    try {
      if (row.id.startsWith("goal:")) {
        const notice = this.store.goals.notice(row.id);
        if (!notice?.current) {
          this.settle(row, undefined, "cancelled");
          return undefined;
        }
        const protectedRetry =
          this.channel.id === "feishu" &&
          this.clock.now().getTime() - Date.parse(row.createdAt) < 3600000;
        if (
          this.goalDestination?.() !== notice.channel ||
          (notice.status === "sending" && !protectedRetry)
        ) {
          this.settle(row, undefined, "uncertain");
          return undefined;
        }
        this.store.goals.sent(row.id, "sending");
      }
      if (delivery) {
        const now = this.clock.now();
        if (delivery.channel !== (row.localId ? "app" : this.channel.id)) {
          this.settle(row, delivery, "uncertain");
          return undefined;
        }
        if (
          delivery.status === "sending" &&
          !(delivery.channel === "feishu" && now.getTime() - Date.parse(row.createdAt) < 3600000)
        ) {
          this.settle(row, delivery, "uncertain");
          return undefined;
        }
        if (
          delivery.reminder &&
          (row.attempts > 0 ||
            delivery.status === "sending" ||
            now.getTime() - Date.parse(row.createdAt) > 60000)
        ) {
          if (!this.recheckReminder) throw new Error("mailbox unavailable");
          const view = await this.recheckReminder(delivery.reminder);
          if (!view) {
            this.settle(row, delivery, "cancelled");
            return undefined;
          }
          row = { ...row, view };
        }
        this.store.mailbox.progress.save({ ...delivery, status: "sending", at: now.toISOString() });
      }
      // The row's id is the message's key: a crash after the channel took it, or a send that
      // failed after it arrived, does not send it twice (ADR 0115).
      const ref =
        row.localId !== undefined && this.sendLocal
          ? await this.sendLocal(row.view, row.localId)
          : await this.channel.send(row.view, { key: row.id });
      accepted = true;
      this.settle(row, delivery, "accepted", ref);
      if (row.localId === undefined && row.taskId !== undefined && typeof ref?.id === "string") {
        this.store.linkMessage(ref.id, row.taskId);
      }
      if (row.attempts > 0) {
        this.store.audit("send.retried", { kind: row.view.kind, attempts: row.attempts });
      }
      if (ref !== undefined) {
        try {
          this.sent?.(row.view, ref);
        } catch {
          // Only bookkeeping: the message went out.
        }
      }
      return ref;
    } catch (error) {
      if (accepted) {
        this.store.audit("send.error", {
          kind: row.view.kind,
          message: "channel accepted message, bookkeeping failed",
        });
        return undefined;
      }
      this.failed(row, this.store.redactMailbox((error as Error).message), delivery);
      return undefined;
    } finally {
      this.sending.delete(row.id);
      if (delivery) this.mailboxChanged?.();
      if (row.id.startsWith("goal:")) this.goalsChanged?.();
    }
  }

  private failed(row: OutboxRow, message: string, delivery?: DeliveryRecord): void {
    const now = this.clock.now().getTime();
    const attempts = row.attempts + 1;
    this.store.audit("send.error", { kind: row.view.kind, attempts, message });
    if (now - Date.parse(row.createdAt) >= OUTBOX_GIVE_UP_MS) {
      this.settle(row, delivery, "failed");
      this.store.audit("send.dropped", { kind: row.view.kind, attempts, message });
      return;
    }
    const nextAt = now + retryDelay(attempts);
    try {
      const retry = () =>
        this.store.addOutbox({
          ...row,
          attempts,
          nextAt: new Date(nextAt).toISOString(),
          error: message,
        });
      if (delivery)
        this.store.transaction(() => {
          retry();
          this.store.mailbox.progress.save({
            ...delivery,
            status: "retry",
            at: new Date(now).toISOString(),
            attempts,
            nextAt: new Date(nextAt).toISOString(),
          });
        });
      else if (row.id.startsWith("goal:")) {
        this.store.transaction(() => {
          retry();
          this.store.goals.sent(row.id, "queued");
        });
      } else retry();
    } catch {
      return;
    }
    this.schedule(nextAt);
  }

  private schedule(at: number): void {
    if (!this.running || at >= this.timerAt) return;
    this.timer?.cancel();
    this.timerAt = at;
    const delay = Math.max(0, at - this.clock.now().getTime());
    this.timer = this.clock.after(delay, () => {
      this.timer = undefined;
      this.timerAt = Number.POSITIVE_INFINITY;
      void this.flush();
    });
  }

  /** Sends every due message (with `all`, every message) in order; schedules the next retry. */
  private async flush(all = false): Promise<void> {
    if (!this.running) return;
    let rows: OutboxRow[];
    try {
      rows = this.rows();
    } catch {
      return;
    }
    const now = this.clock.now().getTime();
    let next = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      if (!this.running) return;
      const at = Date.parse(row.nextAt);
      if (!all && at > now) {
        next = Math.min(next, at);
        continue;
      }
      await this.attempt(row);
    }
    if (next !== Number.POSITIVE_INFINITY) this.schedule(next);
  }
}
