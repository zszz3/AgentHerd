// Items waiting for the owner (docs/spec/05-channels.md §2, ADR 0056). One item per session is
// open at a time; newer items for the same session wait behind it. Open items of different
// sessions with the same audience share one card, so approvals can be answered together ("都批",
// "批 1、3"). Only the bound owner can answer.
// Every open item has a life: one reminder after `remindMinutes`, and after `timeoutMinutes`
// it closes as not done: the agent gets a deny and goes on without that step. "先不管" closes
// it the same way at once. Time never allows anything.

import { createHash } from "node:crypto";
import type {
  Channel,
  ChannelBinding,
  Decision,
  Inbound,
  Item,
  ItemLine,
  ItemView,
  MessageRef,
  View,
} from "@agentherd/protocol";
import { redact } from "@agentherd/rules";
import type { Clock, Timer } from "./clock.ts";
import type { ExactApprovalPreview } from "./mcp-gateway.ts";
import { TASK_COPY_PUSH } from "./pipeline.ts";
import type { Store } from "./store.ts";
import { CORE_TEXTS, type CoreTexts } from "./texts.ts";

export const BODY_MAX_LINES = 20;
export const DEFAULT_REMIND_MINUTES = 30;
/** An approval nobody answers closes as not done after this long (ADR 0056). */
export const DEFAULT_TIMEOUT_MINUTES = 60;
/** Lines on a card with several approvals: the command is cut shorter there. */
export const LINE_BODY_MAX_LINES = 6;
/** A longer text is cut for another device, and can then be allowed only at this computer. */
const WAITING_TEXT_MAX = 8_000;

export type OwnerAnswer = "allow" | "deny";
/** Assigned at the inbound boundary, not taken from the message. */
export type OwnerInputSource = "channel" | "local" | "device";
/** What the owner can do with an item: answer it, or leave it ("先不管": not done). */
export type OwnerAction = OwnerAnswer | "skip";

/** Footer actions of a card with several approvals. */
export const ALLOW_ALL = "allow-all";
export const SKIP_ALL = "skip-all";

/** The agent side of an item: answering it, once. */
export interface Answerable {
  /** Returns false when the agent no longer waits (it was cancelled or exited). */
  answer(answer: OwnerAnswer): boolean | Promise<boolean | { answered: boolean; final?: string }>;
}

/** An office call the owner may allow with a signature on the phone (ADR 0138). Never stored. */
export interface Signable {
  title: string;
  account: string;
  parameters: unknown;
  /** Whether the account is still the same login. */
  current(): boolean | Promise<boolean>;
  /** Whether a rule denies the call now. */
  denied(): boolean;
}

/** An approval the owner can see now, as another device may show it. */
export interface WaitingItem {
  itemId: string;
  sessionId: string;
  title: string;
  text: string;
  risk: Item["risk"];
  reason?: string;
  /** When it closes as not done, in ms. */
  until: number;
  /** The only place it can be allowed: the owner's chat channel, or this computer. */
  where?: "channel" | "computer";
  /** With `where`: a phone whose approval key is saved here can also allow it, signed (ADR 0138). */
  sign?: true;
  /** Hash of what is shown: an answer to an older text does not count. */
  shown: string;
}

interface Entry {
  local: boolean;
  item: Item;
  target: Answerable;
  reason: string;
  taskLabel?: string;
  detail?: string;
  channelApproval: boolean;
  signable?: Signable;
  separateCard: boolean;
  card?: Card;
  timers: Timer[];
  /** When the timeout closes it, in ms; set with the timers. */
  until?: number;
  closing: boolean;
  /** Set once the item closed: the line's final text. */
  final?: string;
}

/** A later binding must not change what the owner can do on an earlier card. */
function localChannelApproval(entry: Entry): boolean {
  return entry.local && entry.channelApproval;
}

function showLocalLimit(entry: Entry, view: ItemView | ItemLine, texts: CoreTexts): void {
  if (entry.final !== undefined || !localChannelApproval(entry)) return;
  view.options = options(texts).filter((o) => o.action !== "allow");
  view.reason = [texts.localConfirmation, view.reason].filter(Boolean).join("\n");
}

/** One message in the chat holding one or more items. */
interface Card {
  id: string;
  entries: Entry[];
  ref?: MessageRef;
  /** Card updates run one after another, so a late update never overwrites a newer one. */
  updating: Promise<void>;
}

export interface InboxOptions {
  channel: Channel;
  sendLocal?: (view: View) => Promise<MessageRef>;
  binding: ChannelBinding;
  store: Store;
  clock: Clock;
  remindMinutes?: number;
  timeoutMinutes?: number;
  secrets?: Record<string, string>;
  exactApprovalEnv?: Record<string, string>;
  /** Called when `waiting()` changed. */
  onChanged?: () => void;
  /** Called after an item is decided or expired. */
  onClosed?: (item: Item) => void;
  /** Called when an item is answered: by the owner, by 「先不管」 or by the timeout (ADR 0057). */
  onAnswered?: (item: Item, answer: OwnerAnswer, how: "owner" | "skip" | "timeout") => void;
  texts?: CoreTexts;
}

function options(texts: CoreTexts): ItemView["options"] {
  return [
    { action: "allow", label: texts.allow },
    { action: "deny", label: texts.deny },
    { action: "skip", label: texts.skip },
  ];
}

/** The agent's own reason for a tool call, e.g. DSH's `rawInput.justification`. */
function justificationOf(rawInput: unknown): string | undefined {
  if (typeof rawInput !== "object" || rawInput === null || !("justification" in rawInput))
    return undefined;
  const value = rawInput.justification;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Card body: the command and the paths, at most `max` lines, redacted. */
export function itemBody(
  item: Item,
  secrets?: Record<string, string>,
  texts: CoreTexts = CORE_TEXTS.en,
  max = BODY_MAX_LINES,
  includeAppSummary = false,
): string {
  const lines: string[] = [];
  if (item.toolCall?.command !== undefined) lines.push(...item.toolCall.command.split("\n"));
  for (const path of item.toolCall?.paths ?? []) lines.push(path);
  if (includeAppSummary && item.toolCall?.kind === "app") {
    lines.push(JSON.stringify(item.toolCall.rawInput ?? {}));
  } else if (lines.length === 0) {
    lines.push(...item.body.split("\n"));
  }
  const justification = justificationOf(item.toolCall?.rawInput);
  if (justification !== undefined) lines.push(texts.reason(justification));
  const shown =
    lines.length > max
      ? [...lines.slice(0, max - 1), `… ${lines.length - max + 1} more lines`]
      : lines;
  return redact(shown.join("\n"), secrets);
}

/** The pipeline's reasons are English keys; show them in the owner's language. */
function reasonText(reason: string, texts: CoreTexts): string {
  if (reason.endsWith(TASK_COPY_PUSH)) return texts.taskCopyPush;
  if (reason === "no rule matched") return texts.noRuleMatched;
  if (reason.startsWith("guard list: ")) return texts.guardHit(reason.slice(12));
  if (reason.startsWith("mass delete: ")) return texts.massDelete;
  const out = /^leaves the Mac: ([a-z-]+):/.exec(reason);
  if (out !== null) {
    const step = out[1] as string;
    return reason.endsWith(" [pull request turn]")
      ? texts.leavesMacPr(step)
      : texts.leavesMac(step);
  }
  return reason;
}

export function itemView(
  item: Item,
  reason: string,
  secrets?: Record<string, string>,
  texts: CoreTexts = CORE_TEXTS.en,
): ItemView {
  return {
    kind: "item",
    itemId: item.id,
    title: redact(item.title, secrets),
    body: itemBody(item, secrets, texts),
    risk: item.risk,
    options: options(texts),
    reason: redact(reasonText(reason, texts), secrets),
  };
}

function waitingItem(
  item: Item,
  view: Pick<WaitingItem, "title" | "text" | "reason" | "until" | "where">,
): WaitingItem {
  const { title, text, reason, where } = view;
  const shown = createHash("sha256")
    .update(JSON.stringify([title, text, item.risk, reason ?? "", where ?? ""]))
    .digest("hex");
  return {
    itemId: item.id,
    sessionId: item.sessionId,
    risk: item.risk,
    ...view,
    ...(text.length <= WAITING_TEXT_MAX
      ? {}
      : { text: `${text.slice(0, WAITING_TEXT_MAX - 1)}…`, where: where ?? "computer" }),
    shown,
  };
}

const RISK_ORDER = { low: 0, medium: 1, high: 2 } as const;

/**
 * Numbers in an answer like "批 1、3" or "allow 2 and 4"; undefined when the text is not an
 * answer to a card with several approvals.
 */
export function parseBatchAnswer(
  text: string,
): { action: OwnerAction | "allow-all"; ns: number[] } | undefined {
  const t = text.trim().replace(/[。.!！]+$/, "");
  if (/^(都批|全批|全部批准|都批准|批准全部|全部同意|都同意|allow all|approve all)$/i.test(t)) {
    return { action: "allow-all", ns: [] };
  }
  const m =
    /^(批准?|同意|拒绝?|不批|先不管|allow|approve|deny|skip)\s*(第)?\s*([\d\s,，、和及and]+)$/i.exec(
      t,
    );
  if (m === null) return undefined;
  const word = (m[1] as string).toLowerCase();
  const action: OwnerAction = /^(拒|不批|deny)/.test(word)
    ? "deny"
    : /^(先不管|skip)/.test(word)
      ? "skip"
      : "allow";
  const ns = [...(m[3] as string).matchAll(/\d+/g)].map((d) => Number(d[0]));
  return ns.length === 0 ? undefined : { action, ns };
}

export class Inbox {
  private readonly queues = new Map<string, Entry[]>();
  private readonly exact = new Map<
    string,
    {
      sessionId: string;
      item: Item;
      text: string;
      ref?: MessageRef;
      expiresAt: number;
      close(result: "allow" | "refused" | "closed"): void;
    }
  >();
  /** Pending local items must never join a card visible to the bot. */
  private readonly cards = new Map<boolean, Card>();
  private readonly remindMs: number;
  private readonly timeoutMs: number;

  private readonly opts: InboxOptions;
  private readonly texts: CoreTexts;

  constructor(opts: InboxOptions) {
    this.opts = opts;
    this.texts = opts.texts ?? CORE_TEXTS.en;
    this.remindMs = (opts.remindMinutes ?? DEFAULT_REMIND_MINUTES) * 60_000;
    this.timeoutMs = (opts.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000;
  }

  /** Number of items not yet decided, shown or queued. */
  get size(): number {
    let n = this.exact.size;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }

  /** The approvals on a card now, not those still queued behind one. Texts are redacted. */
  waiting(): WaitingItem[] {
    const { secrets } = this.opts;
    const list: WaitingItem[] = [];
    for (const [head] of this.queues.values()) {
      if (head === undefined || head.closing || head.card?.ref === undefined) continue;
      const { item } = head;
      const body = itemBody(item, secrets, this.texts, BODY_MAX_LINES, head.channelApproval);
      list.push(
        waitingItem(item, {
          title: redact(item.title, secrets),
          text: head.detail === undefined ? body : redact(`${head.detail}\n${body}`, secrets),
          reason: redact(reasonText(head.reason, this.texts), secrets),
          until: head.until ?? 0,
          ...(head.channelApproval ? { where: "channel" as const } : {}),
          ...(head.signable === undefined ? {} : { sign: true as const }),
        }),
      );
    }
    // Its text has nothing to redact: such a card is refused before it is made.
    for (const { item, text, ref, expiresAt } of this.exact.values())
      if (ref !== undefined)
        list.push(
          waitingItem(item, { title: item.title, text, until: expiresAt, where: "channel" }),
        );
    return list;
  }

  /**
   * The owner's answer from another device, to one item as `waiting()` gave it. What can be allowed
   * only elsewhere can still be refused from there.
   */
  async answerWaiting(
    { sessionId, itemId, shown }: Pick<WaitingItem, "sessionId" | "itemId" | "shown">,
    action: OwnerAction,
  ): Promise<"answered" | "closed" | "changed" | "elsewhere"> {
    const now = this.waiting().find((w) => w.itemId === itemId && w.sessionId === sessionId);
    if (now === undefined) return "closed";
    if (now.shown !== shown) return "changed";
    if (action === "allow" && now.where !== undefined) return "elsewhere";
    const exact = this.exact.get(itemId);
    if (exact !== undefined) {
      const late = exact.expiresAt <= this.opts.clock.now().getTime();
      exact.close(late ? "closed" : "refused");
      return late ? "closed" : "answered";
    }
    const entry = this.shown(itemId);
    if (entry === undefined) return "closed";
    return (await this.decideMany([entry], action, "device")) === 1 ? "answered" : "closed";
  }

  /** The open item a phone asks to sign for. */
  signable(itemId: string): { signable: Signable; task: string } | undefined {
    const entry = this.shown(itemId);
    if (entry?.signable === undefined || entry.closing) return undefined;
    return { signable: entry.signable, task: entry.taskLabel ?? "" };
  }

  /**
   * Allows one item after `SignedApprovals` checked the signature; nothing else may call this.
   * The decision is saved before the agent hears of it: when saving fails, nothing runs.
   * @returns false when the item is not open any more.
   */
  async allowSigned(itemId: string, audit: Record<string, unknown>): Promise<boolean> {
    const entry = this.shown(itemId);
    if (entry?.signable === undefined || entry.closing) return false;
    const { store, clock, binding } = this.opts;
    store.transaction(() => {
      store.insertDecision(
        {
          itemId,
          action: "allow",
          confidence: 1,
          risk: entry.item.risk,
          source: "human",
          reason: "owner",
          precedents: [],
        },
        { ownerId: binding.ownerId, createdAt: clock.now().toISOString() },
      );
      store.audit("devices.approval-signed", { ...audit, itemId });
    });
    entry.closing = true;
    const reached = await entry.target.answer("allow");
    if (reached !== false) this.opts.onAnswered?.(entry.item, "allow", "owner");
    await this.finish(
      entry,
      reached === false ? "expired" : "decided",
      reached === false
        ? this.texts.expired(this.texts.agentStoppedWaiting)
        : this.texts.allowedByYou,
    );
    await this.next(entry.item.sessionId);
    return reached !== false;
  }

  /** Adds an item. `taskLabel` names the task on the card. */
  async add(
    item: Item,
    target: Answerable,
    reason: string,
    taskLabel?: string,
    approval: boolean | "separate-card" = false,
    detail?: string,
    signable?: Signable,
  ): Promise<void> {
    const queue = this.queues.get(item.sessionId) ?? [];
    this.queues.set(item.sessionId, queue);
    const entry: Entry = {
      local: this.opts.binding.channelId === "app",
      item,
      target,
      reason,
      channelApproval: approval !== false,
      separateCard: approval === "separate-card",
      timers: [],
      closing: false,
    };
    if (taskLabel !== undefined) entry.taskLabel = taskLabel;
    if (detail !== undefined) entry.detail = detail;
    if (signable !== undefined) entry.signable = signable;
    queue.push(entry);
    if (queue.length === 1) await this.show(entry);
  }

  /** A single literal card, independent of normal batching and session queues. */
  approveExact(
    item: Item,
    preview: ExactApprovalPreview,
    expiresAt: number,
    signal: AbortSignal,
  ): Promise<"allow" | "refused" | "closed"> {
    const { clock, channel, store, secrets, exactApprovalEnv } = this.opts;
    const changes = (text: string) =>
      redact(text, secrets) !== text ||
      (exactApprovalEnv !== undefined && redact(text, exactApprovalEnv) !== text);
    if (
      channel.exactApproval !== true ||
      signal.aborted ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= clock.now().getTime() ||
      preview.text.length === 0 ||
      preview.source.some(changes) ||
      changes(preview.text)
    )
      return Promise.resolve("closed");
    const view: ItemView = {
      kind: "item",
      itemId: item.id,
      title: item.title,
      body: "",
      exactApproval: preview.text,
      risk: item.risk,
      options: options(this.texts).slice(0, 2),
    };
    try {
      store.insertItem(item);
    } catch {
      return Promise.resolve("closed");
    }
    return new Promise((resolve) => {
      const abort = () => entry.close("closed");
      const timer = clock.after(expiresAt - clock.now().getTime(), abort);
      const refresh = async (ref: MessageRef) => {
        try {
          await channel.update(ref, view);
        } catch {
          try {
            store.audit("channel.error", { op: "exact-update", itemId: item.id });
          } catch {
            // A failed best-effort card update must not reopen or change the decision.
          }
        }
      };
      const entry: typeof this.exact extends Map<string, infer E> ? E : never = {
        sessionId: item.sessionId,
        item,
        text: preview.text,
        expiresAt,
        close: (result) => {
          if (!this.exact.delete(item.id)) return;
          this.opts.onChanged?.();
          signal.removeEventListener("abort", abort);
          timer.cancel();
          const createdAt = clock.now().toISOString();
          const closed = result === "closed";
          try {
            store.transaction(() => {
              if (!closed)
                store.insertDecision(
                  {
                    itemId: item.id,
                    action: result === "allow" ? "allow" : "deny",
                    confidence: 1,
                    risk: item.risk,
                    source: "human",
                    reason: "owner",
                    precedents: [],
                  },
                  { ownerId: this.opts.binding.ownerId, createdAt },
                );
              store.updateItem(item.id, {
                state: closed ? "expired" : "decided",
                decidedAt: createdAt,
              });
              store.audit("app.exact-approval", {
                itemId: item.id,
                operation: item.toolCall?.command,
                result,
              });
            });
          } catch {
            result = "closed";
          }
          view.final =
            result === "closed"
              ? this.texts.expired(this.texts.agentStoppedWaiting)
              : result === "allow"
                ? this.texts.allowedByYou
                : this.texts.deniedByYou;
          view.options = [];
          resolve(result);
          if (entry.ref !== undefined) void refresh(entry.ref);
        },
      };
      this.exact.set(item.id, entry);
      signal.addEventListener("abort", abort, { once: true });
      void Promise.resolve()
        .then(() => (this.exact.has(item.id) ? channel.send({ ...view }) : undefined))
        .then((ref) => {
          if (ref === undefined) return;
          if (!this.exact.has(item.id)) {
            refresh(ref);
            return;
          }
          if (ref.channelId !== this.opts.binding.channelId || ref.id === "") {
            entry.close("closed");
            return;
          }
          entry.ref = ref;
          this.opts.onChanged?.();
        })
        .catch(() => entry.close("closed"));
    });
  }

  async handle(inbound: Inbound, source: OwnerInputSource = "local"): Promise<void> {
    const { store, binding } = this.opts;
    if (inbound.from !== binding.ownerId) {
      store.audit("inbound.dropped", {
        reason: "not-owner",
        from: inbound.from,
        kind: inbound.kind,
      });
      return;
    }
    if (inbound.kind !== "action") {
      if (!(await this.handleText(inbound.text, source))) {
        store.audit("inbound.ignored", { reason: "not-an-answer", text: inbound.text });
      }
      return;
    }
    const exact = this.exact.get(inbound.target);
    if (exact !== undefined) {
      if (exact.expiresAt <= this.opts.clock.now().getTime()) exact.close("closed");
      else if (
        source === "channel" &&
        exact.ref !== undefined &&
        exact.ref.id === inbound.cardRef?.id &&
        exact.ref.channelId === inbound.cardRef.channelId &&
        (inbound.action === "allow" || inbound.action === "deny")
      ) {
        exact.close(inbound.action === "allow" ? "allow" : "refused");
      }
      return;
    }
    const card = this.visible(source).find((c) => c.id === inbound.target);
    if (card !== undefined) {
      if (inbound.action !== ALLOW_ALL && inbound.action !== SKIP_ALL) {
        store.audit("inbound.dropped", { reason: "unknown-action", action: inbound.action });
        return;
      }
      const action: OwnerAction = inbound.action === ALLOW_ALL ? "allow" : "skip";
      await this.decideMany(
        card.entries.filter((e) => !e.closing),
        action,
        source,
      );
      return;
    }
    const entry = this.shown(inbound.target);
    if (entry === undefined || entry.closing || (entry.local && source === "channel")) {
      store.audit("inbound.dropped", { reason: "not-open", target: inbound.target });
      return;
    }
    const action = inbound.action;
    if (action !== "allow" && action !== "deny" && action !== "skip") {
      store.audit("inbound.dropped", { reason: "unknown-action", action });
      return;
    }
    await this.decideMany([entry], action, source);
  }

  /**
   * The owner's chat message, when it answers the open card: "都批", "批 1、3", "拒 2". Returns
   * false when it is not such an answer (the message then goes to the Herder).
   */
  async handleText(text: string, source: OwnerInputSource = "local"): Promise<boolean> {
    const parsed = parseBatchAnswer(text);
    if (parsed === undefined) return false;
    const [card, other] = this.visible(source);
    if (!card) return false;
    if (other) {
      await this.send(true, { kind: "text", text: this.texts.pickApprovalCard });
      return true;
    }
    const open = card.entries.filter((e) => !e.closing);
    if (parsed.action === "allow-all") {
      await this.decideMany(open, "allow", source);
      return true;
    }
    // A bare "批" with one open item, or numbers on the card.
    const picked = parsed.ns
      .map((n) => card.entries[n - 1])
      .filter((e): e is Entry => e !== undefined && !e.closing);
    if (picked.length === 0) return false;
    await this.decideMany(picked, parsed.action, source);
    return true;
  }

  /** The agent stopped waiting (exit, cancel, end of turn): its open items expire. */
  async expireSession(sessionId: string, why: string): Promise<void> {
    for (const entry of this.exact.values())
      if (entry.sessionId === sessionId) entry.close("closed");
    const queue = this.queues.get(sessionId);
    if (queue === undefined) return;
    this.queues.delete(sessionId);
    for (const entry of queue) {
      if (entry.closing) continue;
      entry.closing = true;
      await this.finish(entry, "expired", this.texts.expired(why));
    }
  }

  async stop(): Promise<void> {
    for (const entry of this.exact.values()) entry.close("closed");
    for (const sessionId of [...this.queues.keys()]) {
      await this.expireSession(sessionId, this.texts.agentherdStopped);
    }
  }

  private shown(itemId: string): Entry | undefined {
    for (const queue of this.queues.values()) {
      const head = queue[0];
      if (head !== undefined && head.item.id === itemId && head.card?.ref !== undefined) {
        return head;
      }
    }
    return undefined;
  }

  private visible(source: OwnerInputSource): Card[] {
    return [...this.cards.entries()]
      .filter(
        ([local, card]) => (!local || source === "local") && card.entries.some((e) => !e.closing),
      )
      .map(([, card]) => card);
  }

  private send(local: boolean, view: View): Promise<MessageRef> {
    if (!local || this.opts.channel.id === "app") return this.opts.channel.send(view);
    if (!this.opts.sendLocal) throw new Error("The app channel is unavailable");
    return this.opts.sendLocal(view);
  }

  /** Shows a session's next item: on the open card if there is one, else on a new card. */
  private async show(entry: Entry): Promise<void> {
    const { store } = this.opts;
    const open = this.cards.get(entry.local);
    if (!entry.separateCard && open?.entries.some((e) => !e.closing)) {
      const card = open;
      card.entries.push(entry);
      entry.card = card;
      this.arm(entry);
      if (card.ref !== undefined) store.updateItem(entry.item.id, { messageRef: card.ref });
      store.audit("item.sent", { itemId: entry.item.id, joined: card.id });
      this.opts.onChanged?.();
      await this.refresh(card);
      return;
    }
    const card: Card = {
      id: `card-${entry.item.id}`,
      entries: [entry],
      updating: Promise.resolve(),
    };
    entry.card = card;
    if (!entry.separateCard) this.cards.set(entry.local, card);
    let ref: MessageRef;
    try {
      ref = await this.send(entry.local, this.cardView(card));
    } catch (error) {
      if (!entry.separateCard) throw error;
      store.audit("channel.error", { op: "send", itemId: entry.item.id });
      if (!entry.closing) {
        entry.closing = true;
        await entry.target.answer("deny");
        await this.finish(entry, "expired", this.texts.expired("approval card could not be sent"));
        await this.next(entry.item.sessionId);
      }
      return;
    }
    card.ref = ref;
    for (const e of card.entries) store.updateItem(e.item.id, { messageRef: ref });
    store.audit("item.sent", { itemId: entry.item.id });
    for (const e of card.entries) this.arm(e);
    this.opts.onChanged?.();
    // Items that joined while the card was being sent.
    if (card.entries.length > 1) await this.refresh(card);
  }

  /** One reminder, then the timeout: not done (ADR 0056). */
  private arm(entry: Entry): void {
    if (entry.timers.length > 0) return;
    const { clock } = this.opts;
    entry.until = clock.now().getTime() + this.timeoutMs;
    if (this.remindMs < this.timeoutMs) {
      entry.timers.push(
        clock.after(this.remindMs, () => {
          if (entry.closing) return;
          const { store, secrets } = this.opts;
          const text = this.texts.stillWaiting(redact(entry.item.title, secrets));
          void this.send(entry.local, { kind: "text", text })
            .then(() => store.audit("item.reminded", { itemId: entry.item.id }))
            .catch((error: Error) =>
              store.audit("channel.error", { op: "remind", message: error.message }),
            );
        }),
      );
    }
    entry.timers.push(
      clock.after(this.timeoutMs, () => {
        if (entry.closing) return;
        void this.close(entry, "deny", this.texts.timedOut(Math.round(this.timeoutMs / 60_000)), {
          source: "timeout",
        });
      }),
    );
  }

  /** Returns how many of them an agent still waited for. */
  private async decideMany(
    entries: Entry[],
    action: OwnerAction,
    source: OwnerInputSource,
  ): Promise<number> {
    let answered = 0;
    const { binding, store } = this.opts;
    const final =
      action === "allow"
        ? this.texts.allowedByYou
        : action === "deny"
          ? this.texts.deniedByYou
          : this.texts.skippedByYou;
    for (const entry of entries) {
      if (entry.closing) continue;
      if (action === "allow" && entry.channelApproval && source !== "channel") {
        store.audit("inbound.dropped", {
          reason: "channel-approval-required",
          itemId: entry.item.id,
        });
        continue;
      }
      const reached = await this.close(entry, action === "allow" ? "allow" : "deny", final, {
        source: "human",
        ownerId: binding.ownerId,
        ...(action === "skip" ? { skipped: true } : {}),
      });
      if (reached) answered += 1;
    }
    return answered;
  }

  /**
   * Answers the agent, records the decision, updates the card and shows the session's next item.
   * Returns false when the agent no longer waited.
   */
  private async close(
    entry: Entry,
    answer: OwnerAnswer,
    final: string,
    by: { source: "human" | "timeout"; ownerId?: string; skipped?: boolean },
  ): Promise<boolean> {
    if (entry.closing) return false;
    entry.closing = true;
    const { store, clock } = this.opts;
    const result = entry.target.answer(answer);
    const outcome = typeof result === "boolean" ? result : await result;
    if (!(typeof outcome === "boolean" ? outcome : outcome.answered)) {
      await this.finish(entry, "expired", this.texts.expired(this.texts.agentStoppedWaiting));
      await this.next(entry.item.sessionId);
      return false;
    }
    const decision: Decision = {
      itemId: entry.item.id,
      action: answer,
      confidence: 1,
      risk: entry.item.risk,
      source: "human",
      reason:
        by.source === "timeout" ? "no answer in time" : by.skipped ? "owner: not now" : "owner",
      precedents: [],
    };
    store.insertDecision(decision, {
      ...(by.ownerId === undefined ? {} : { ownerId: by.ownerId }),
      createdAt: clock.now().toISOString(),
    });
    if (by.source === "timeout") store.audit("item.timed-out", { itemId: entry.item.id });
    this.opts.onAnswered?.(
      entry.item,
      answer,
      by.source === "timeout" ? "timeout" : by.skipped ? "skip" : "owner",
    );
    await this.finish(
      entry,
      "decided",
      typeof outcome === "boolean" ? final : (outcome.final ?? final),
    );
    await this.next(entry.item.sessionId);
    return true;
  }

  private async finish(entry: Entry, state: "decided" | "expired", final: string): Promise<void> {
    const { store, clock } = this.opts;
    for (const t of entry.timers) t.cancel();
    entry.timers = [];
    entry.final = final;
    store.updateItem(entry.item.id, { state, decidedAt: clock.now().toISOString() });
    store.audit(`item.${state}`, { itemId: entry.item.id, final });
    this.opts.onChanged?.();
    const card = entry.card;
    if (card !== undefined) {
      if (this.cards.get(entry.local) === card && card.entries.every((e) => e.closing)) {
        this.cards.delete(entry.local);
      }
      await this.refresh(card);
    }
    this.opts.onClosed?.({ ...entry.item, state });
  }

  /** Redraws a card after a change; updates run in order. */
  private refresh(card: Card): Promise<void> {
    const run = card.updating.then(async () => {
      if (card.ref === undefined) return;
      try {
        await this.opts.channel.update(card.ref, this.cardView(card));
      } catch (error) {
        this.opts.store.audit("channel.error", { op: "update", message: (error as Error).message });
      }
    });
    card.updating = run;
    return run;
  }

  private cardView(card: Card): ItemView {
    const { secrets } = this.opts;
    const texts = this.texts;
    const [first] = card.entries as [Entry];
    const withDetail = (entry: Entry, body: string) =>
      entry.detail === undefined ? body : redact(`${entry.detail}\n${body}`, secrets);
    if (card.entries.length === 1) {
      const view = itemView(first.item, first.reason, secrets, texts);
      if (first.channelApproval)
        view.body = itemBody(first.item, secrets, texts, BODY_MAX_LINES, true);
      view.body = withDetail(first, view.body);
      if (first.taskLabel !== undefined) view.taskLabel = first.taskLabel;
      if (first.final !== undefined) return { ...view, options: [], final: first.final };
      showLocalLimit(first, view, texts);
      return view;
    }
    const lines: ItemLine[] = card.entries.map((e, i) => {
      const line: ItemLine = {
        itemId: e.item.id,
        n: i + 1,
        title: redact(e.item.title, secrets),
        body: withDetail(
          e,
          itemBody(e.item, secrets, texts, LINE_BODY_MAX_LINES, e.channelApproval),
        ),
        risk: e.item.risk,
        reason: redact(reasonText(e.reason, texts), secrets),
        options: e.final === undefined ? options(texts).slice(0, 2) : [],
      };
      if (e.taskLabel !== undefined) line.taskLabel = e.taskLabel;
      if (e.final !== undefined) line.final = e.final;
      showLocalLimit(e, line, texts);
      return line;
    });
    const open = card.entries.filter((e) => e.final === undefined);
    const restricted = open.some(localChannelApproval);
    const risk = card.entries
      .map((e) => e.item.risk)
      .reduce((a, b) => (RISK_ORDER[b] > RISK_ORDER[a] ? b : a));
    const view: ItemView = {
      kind: "item",
      itemId: card.id,
      title: card.entries.some(localChannelApproval)
        ? texts.requestCount(card.entries.length)
        : texts.manyWaiting(card.entries.length),
      body: open.length === 0 ? "" : restricted ? texts.chooseByItem : texts.manyHint,
      risk,
      options:
        open.length === 0
          ? []
          : [
              ...(restricted ? [] : [{ action: ALLOW_ALL, label: texts.allowAll }]),
              { action: SKIP_ALL, label: texts.skipAll },
            ],
      lines,
    };
    if (open.length === 0) view.final = texts.allClosed;
    return view;
  }

  private async next(sessionId: string): Promise<void> {
    const queue = this.queues.get(sessionId);
    if (queue === undefined) return;
    queue.shift();
    const head = queue[0];
    if (head === undefined) {
      this.queues.delete(sessionId);
      return;
    }
    try {
      await this.show(head);
    } catch (error) {
      this.opts.store.audit("channel.error", { op: "send", message: (error as Error).message });
    }
  }
}
