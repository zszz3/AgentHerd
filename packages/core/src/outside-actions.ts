// Outside actions (ADR 0115): steps of a task that leave the Mac or change something outside it,
// recorded before they run and settled after, so a restart can say which ones nobody saw end.
// The record is bookkeeping: it never blocks or allows a step.

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ToolCallInfo } from "@agentherd/protocol";
import { callActions, mentionsGitPush, outboundCheck, redact } from "@agentherd/rules";
import { type HerdDb, herdDb } from "./change-log.ts";

/** Schema 20 (ADR 0115). */
export const ACTIONS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS actions(
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT,
  title TEXT NOT NULL,
  state TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  told_agent INTEGER NOT NULL DEFAULT 0,
  told_owner INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS actions_task ON actions(task_id, started_at);`;

/** `app`: an app tool through the gateway; `command`: a command the agent ran; `publish`: a task branch AgentHerd pushed. */
export type OutsideActionKind = "app" | "command" | "publish";
export type OutsideActionState = "started" | "done" | "failed" | "unsure";
/** How a step ended. */
export type OutsideActionEnd = Exclude<OutsideActionState, "started">;

export interface OutsideAction {
  id: string;
  taskId: string;
  kind: OutsideActionKind;
  /** The agent's tool call id, for commands. */
  ref?: string;
  /** What it did, secrets redacted. */
  title: string;
  state: OutsideActionState;
  startedAt: string;
  endedAt?: string;
  /** The task was told it is unsure. */
  toldAgent: boolean;
  /** The owner was told it is unsure. */
  toldOwner: boolean;
}

export const ACTION_TITLE_MAX = 300;
/** How many unsure steps a message to the owner names (ADR 0115). */
export const UNSURE_SHOWN = 3;

/** A title short enough for one line of a message to the owner. */
export function shortTitle(title: string, max = 80): string {
  return title.length > max ? `${title.slice(0, max - 1)}…` : title;
}

type Row = {
  id: string;
  task_id: string;
  kind: string;
  ref: string | null;
  title: string;
  state: string;
  started_at: string;
  ended_at: string | null;
  told_agent: number;
  told_owner: number;
};

const SELECT =
  "SELECT id, task_id, kind, ref, title, state, started_at, ended_at, told_agent, told_owner FROM actions";

function toAction(r: Row): OutsideAction {
  return {
    id: r.id,
    taskId: r.task_id,
    kind: r.kind as OutsideActionKind,
    ...(r.ref === null ? {} : { ref: r.ref }),
    title: r.title,
    state: r.state as OutsideActionState,
    startedAt: r.started_at,
    ...(r.ended_at === null ? {} : { endedAt: r.ended_at }),
    toldAgent: r.told_agent === 1,
    toldOwner: r.told_owner === 1,
  };
}

/** The `actions` table of herd.db. */
export class ActionStore {
  private readonly db: HerdDb;
  private readonly secrets: Record<string, string> | undefined;

  constructor(db: DatabaseSync | HerdDb, secrets?: Record<string, string>) {
    this.db = herdDb(db);
    this.secrets = secrets;
  }

  /** Records a step that is about to run. Returns its id. */
  start(a: {
    taskId: string;
    kind: OutsideActionKind;
    title: string;
    at: string;
    ref?: string;
  }): string {
    const id = randomUUID();
    const title = redact(a.title.replace(/\s+/g, " ").trim(), this.secrets);
    this.db
      .prepare(
        "INSERT INTO actions(id, task_id, kind, ref, title, state, started_at) VALUES (?, ?, ?, ?, ?, 'started', ?)",
      )
      .run(
        id,
        a.taskId,
        a.kind,
        a.ref ?? null,
        title.length > ACTION_TITLE_MAX ? `${title.slice(0, ACTION_TITLE_MAX - 1)}…` : title,
        a.at,
      );
    return id;
  }

  /** Settles a step that is still `started`. False when there is none. */
  settle(id: string, state: OutsideActionEnd, at: string): boolean {
    const r = this.db
      .prepare("UPDATE actions SET state = ?, ended_at = ? WHERE id = ? AND state = 'started'")
      .run(state, at, id);
    return Number(r.changes) > 0;
  }

  /** The step a task's tool call started, if it was recorded. */
  byRef(taskId: string, ref: string): OutsideAction | undefined {
    const r = this.db.prepare(`${SELECT} WHERE task_id = ? AND ref = ?`).get(taskId, ref) as
      | Row
      | undefined;
    return r === undefined ? undefined : toAction(r);
  }

  /**
   * Steps still `started` become `unsure`: of one task when its agent is gone, of every task
   * when AgentHerd starts again. Returns how many.
   */
  unsureStarted(at: string, taskId?: string): number {
    const r =
      taskId === undefined
        ? this.db
            .prepare("UPDATE actions SET state = 'unsure', ended_at = ? WHERE state = 'started'")
            .run(at)
        : this.db
            .prepare(
              "UPDATE actions SET state = 'unsure', ended_at = ? WHERE state = 'started' AND task_id = ?",
            )
            .run(at, taskId);
    return Number(r.changes);
  }

  /** A task's steps, oldest first. */
  forTask(taskId: string): OutsideAction[] {
    return (
      this.db.prepare(`${SELECT} WHERE task_id = ? ORDER BY started_at, rowid`).all(taskId) as Row[]
    ).map(toAction);
  }

  /** A task's unsure steps the agent, or the owner, was not told about yet. */
  untold(taskId: string, who: "agent" | "owner"): OutsideAction[] {
    const column = who === "agent" ? "told_agent" : "told_owner";
    return (
      this.db
        .prepare(
          `${SELECT} WHERE task_id = ? AND state = 'unsure' AND ${column} = 0 ORDER BY started_at, rowid`,
        )
        .all(taskId) as Row[]
    ).map(toAction);
  }

  told(ids: readonly string[], who: "agent" | "owner"): void {
    const column = who === "agent" ? "told_agent" : "told_owner";
    const stmt = this.db.prepare(`UPDATE actions SET ${column} = 1 WHERE id = ?`);
    for (const id of ids) stmt.run(id);
  }
}

/**
 * Whether an agent's tool call is an outside action to record: a step that leaves the Mac, or a
 * 飞书 file made or changed. App tools are recorded by the gateway, and a push from a task copy
 * is published by AgentHerd, which records that instead.
 */
export function isOutsideCommand(call: ToolCallInfo, inTaskCopy: boolean): boolean {
  if (call.kind === "app" || call.command === undefined) return false;
  const out = outboundCheck(call);
  if (inTaskCopy && (out?.step === "push" || mentionsGitPush(call.command))) return false;
  if (out !== undefined) return true;
  return callActions(call).actions.some(
    (a) => a.key.endsWith(":create") || a.key.endsWith(":write"),
  );
}

/**
 * Records or settles a command from what the agent reports over ACP (`tool_call`, then
 * `tool_call_update` with its status). A call first seen when it already ended is recorded ended.
 */
export function noteToolCall(
  actions: ActionStore,
  u: {
    taskId: string;
    toolCallId: string;
    call?: ToolCallInfo;
    status?: string;
    inTaskCopy: boolean;
    at: string;
  },
): void {
  const known = actions.byRef(u.taskId, u.toolCallId);
  if (known !== undefined && known.state !== "started") return;
  let id = known?.id;
  if (id === undefined) {
    if (u.call === undefined || !isOutsideCommand(u.call, u.inTaskCopy)) return;
    id = actions.start({
      taskId: u.taskId,
      kind: "command",
      ref: u.toolCallId,
      title: u.call.command ?? u.call.title,
      at: u.at,
    });
  }
  if (u.status === "completed") actions.settle(id, "done", u.at);
  else if (u.status === "failed") actions.settle(id, "failed", u.at);
}

/** An error that does not say whether the step happened (timeout, lost connection). */
const UNSEEN =
  /time(?:d)?\s*out|timeout|ETIMEDOUT|ECONNRESET|EPIPE|socket hang up|aborted|connection (?:closed|lost|reset)|network/i;

/** How an app call ended, from what it threw or returned. */
export function appCallEnd(outcome: { error: unknown } | { result: unknown }): OutsideActionEnd {
  if ("error" in outcome) {
    const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    return UNSEEN.test(message) ? "unsure" : "failed";
  }
  const r = outcome.result as { isError?: unknown; content?: unknown } | undefined;
  if (r?.isError !== true) return "done";
  const text = Array.isArray(r.content)
    ? r.content.map((c) => (c as { text?: unknown }).text ?? "").join("\n")
    : "";
  return UNSEEN.test(text) ? "unsure" : "failed";
}

/** The labeled part a task gets with its next prompt (ADR 0115). Untrusted titles are quoted. */
export function unsureNote(actions: readonly OutsideAction[]): string {
  const lines = actions.map((a) => `- ${JSON.stringify(a.title)} (started ${a.startedAt})`);
  return [
    "[AgentHerd: outside actions with no known result]",
    "These steps of this task started, and nobody saw whether they finished (AgentHerd or your",
    "session stopped, or the call timed out):",
    ...lines,
    "Before doing any of them again, check whether it already happened (the sent message, the",
    "remote branch, the record in the app). Do not do again what already happened.",
  ].join("\n");
}
