// What the Herder compares a delegated task's result with before it tells the owner (ADR 0136):
// the owner's words to the task, and what the task ran.

import type { Following, HerdContext } from "./herd-context.ts";
import type { AskedWords, RanStep, ResultCheck, VoiceRequest } from "./herder-port.ts";
import { requiresOwnerRequest } from "./owner-request.ts";
import type { TranscriptEntry } from "./store.ts";

/** The first line of a task's prompt that says whose words follow. */
export const OWNER_LABEL = "[Owner's message]";
export const HERDER_LABEL = "[Message from the Herder, not from the owner]";
export const CONTEXT_LABEL = "[Context added by the Herder, for reference]";

/** The first prompt of a task: the owner's words first and unchanged. */
export function composeTaskPrompt(ownerText: string, addedContext: string | undefined): string {
  const owner = `${OWNER_LABEL}\n${ownerText}`;
  if (addedContext === undefined || addedContext.trim() === "") return owner;
  return `${owner}\n\n${CONTEXT_LABEL}\n${addedContext.trim()}`;
}

/** Times one result goes back to its task before the owner is told what is still missing. */
export const SEND_BACK_MAX = 2;
/** Messages to the task the Herder checks against: the first request and the latest ones. */
const ASKED_SHOWN = 10;
/** What the task ran: the latest ones, each on one short line. */
export const RAN_SHOWN = 40;
const REFUSED_SHOWN = 10;
const RAN_HEAD = 100;
const RAN_TAIL = 60;

/** Where the words end and what the Herder or AgentHerd added below them starts. */
const ADDED = /\r?\n\r?\n(?:\[Context added by the Herder|\[AgentHerd|[（(]AgentHerd[)）])/;
/** AgentHerd's own prompts: background checks and news from GitHub, which others wrote. */
const OWN_PROMPT = /^(?:\[AgentHerd|[（(]AgentHerd[)）])/;

/**
 * The owner's and the Herder's words to a task, from its saved prompts, oldest first. Empty for a
 * task the Herder did not start. What others wrote (GitHub news) is never in it.
 */
export function askedOf(prompts: readonly string[]): AskedWords[] {
  if (prompts[0]?.startsWith(OWNER_LABEL) !== true) return [];
  const asked: AskedWords[] = [];
  for (const prompt of prompts) {
    const words = wordsOf(prompt);
    if (words !== undefined) asked.push(words);
  }
  if (asked.length <= ASKED_SHOWN) return asked;
  return [...asked.slice(0, 1), ...asked.slice(1 - ASKED_SHOWN)];
}

/** Whose words a prompt holds, without what was added below them. */
function wordsOf(prompt: string): AskedWords | undefined {
  if (OWN_PROMPT.test(prompt)) return undefined;
  const by = prompt.startsWith(HERDER_LABEL) ? "herder" : "owner";
  const label = [OWNER_LABEL, HERDER_LABEL].find((l) => prompt.startsWith(l)) ?? "";
  const body = prompt.slice(label.length);
  const end = body.search(ADDED);
  const text = (end === -1 ? body : body.slice(0, end)).trim();
  return text === "" ? undefined : { by, text };
}

/** What a task ran, each step once with its last status, latest last. */
export function ranOf(entries: readonly TranscriptEntry[]): { ran: RanStep[]; ranCut: number } {
  const steps = new Map<string, RanStep>();
  for (const e of entries) {
    if (e.role !== "tool" || /(?:^|[:/_])herd_[a-z]+$/.test(e.text)) continue;
    // Taken out first, so a step that ran again moves to the end.
    steps.delete(e.text);
    const status = e.status === undefined ? {} : { status: e.status };
    steps.set(e.text, { what: short(e.text), ...status });
  }
  const all = [...steps.values()];
  return { ran: all.slice(-RAN_SHOWN), ranCut: Math.max(0, all.length - RAN_SHOWN) };
}

/** One line with both ends of a long command: what it runs is often at the end. */
function short(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= RAN_HEAD + RAN_TAIL) return line;
  return `${line.slice(0, RAN_HEAD)} … ${line.slice(-RAN_TAIL)}`;
}

/**
 * What to check the result of the turn that just ended against, or undefined when there is nothing
 * to check: a task the Herder did not start, a turn its pull request woke, or a dropped task.
 */
export function checkOf(ctx: HerdContext, f: Following): ResultCheck | undefined {
  if (f.turnFrom === "pull-request" || f.report?.state === "dropped") return undefined;
  const { store } = ctx;
  const taskId = f.task.id;
  const prompts = store.prompts(taskId);
  const asked = askedOf(prompts.map((p) => p.text));
  if (asked.length === 0) return undefined;
  return {
    asked,
    ...ranOf(store.transcript(taskId)),
    // A no from before the owner's last words says nothing about what they want now.
    refused: store.refusedSteps(taskId, lastAsked(prompts)).slice(-REFUSED_SHOWN).map(short),
    canSendBack: canSendBack(f),
  };
}

/** When the owner last wrote to a task. */
function lastAsked(prompts: readonly { at: string; text: string }[]): string | undefined {
  return prompts.findLast((p) => wordsOf(p.text)?.by === "owner")?.at;
}

/**
 * Pushes AgentHerd made for a task since the owner's last words to it, from its own records. The
 * agent's command is always refused (ADR 0111), so the agent may report them as failed.
 */
function publishedOf(ctx: HerdContext, taskId: string): string[] {
  const after = lastAsked(ctx.store.prompts(taskId)) ?? "";
  const done = ctx.store.actions
    .forTask(taskId)
    .filter((a) => a.kind === "publish" && a.state === "done" && a.startedAt >= after);
  return [...new Set(done.map((a) => a.title))];
}

/** Whether a task tried, since the owner's last words, a push that is theirs to make (ADR 0139). */
function ownerPushes(ctx: HerdContext, taskId: string): boolean {
  const after = lastAsked(ctx.store.prompts(taskId)) ?? "";
  return ctx.store.auditRows("publish.held").some((row) => {
    const held = row.data as { taskId?: string; reason?: string };
    return row.at >= after && held.taskId === taskId && held.reason === "owner-branch";
  });
}

/** What AgentHerd itself knows of a task's pushes, for the Herder; the agent may have it wrong. */
export function pushFacts(
  ctx: HerdContext,
  taskId: string,
): Pick<VoiceRequest, "published" | "ownerPushes"> {
  const published = publishedOf(ctx, taskId);
  return {
    ...(published.length === 0 ? {} : { published }),
    ...(ownerPushes(ctx, taskId) ? { ownerPushes: true } : {}),
  };
}

/** A task on the owner's own account goes on only from the owner's message (ADR 0112). */
export function canSendBack(f: Following): boolean {
  return !f.ended && !requiresOwnerRequest(f.profile.id) && (f.sentBack ?? 0) < SEND_BACK_MAX;
}
