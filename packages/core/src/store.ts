import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Decision, Item, MessageRef, Rule, View } from "@agentherd/protocol";
import { redact } from "@agentherd/rules";
import { APPROVAL_KEY_TABLES_SQL, ApprovalKeyStore } from "./approval-key-store.ts";
import {
  CHANGE_LOG_TABLES_SQL,
  ChangeLog,
  type HerdDb,
  type HerdStatement,
  herdDb,
} from "./change-log.ts";
import { headTail } from "./cut-text.ts";
import { DEVICE_COMMAND_TABLES_SQL, DeviceCommandStore } from "./device-command-store.ts";
import { DEVICE_TABLES_SQL, DeviceStore } from "./device-store.ts";
import type {
  HerderEventRecord,
  HerderFoldRecord,
  HerderPromptRecord,
  HerderRequestRecord,
  HerderTurnRole,
} from "./herder-port.ts";
import { HERDER_REQUESTS_READ_MAX, HerderStore } from "./herder-store.ts";
import { MailboxStore, moveWatchesIntoMailbox } from "./mailbox-store.ts";
import {
  deleteDroppedProfileFields,
  ftsQuery,
  MEMORY_EXAMPLE_VECTORS_SQL,
  MEMORY_TABLES_SQL,
  MemoryStore,
} from "./memory-store.ts";
import { ACTIONS_TABLE_SQL, ActionStore } from "./outside-actions.ts";
import { PROJECT_TABLES_SQL, ProjectStore } from "./projects.ts";
import { SHARED_TASK_TABLES_SQL, SharedTaskStore } from "./shared-task-store.ts";
import {
  type AuditRow,
  type DecisionRow,
  type SessionRow,
  type StoredItem,
  toAuditRow,
  toDecisionRow,
  toRule,
  toSessionRow,
  toStoredItem,
} from "./store-rows.ts";
import {
  DECISIONS_COLUMNS,
  decisionsTableSql,
  HERDER_LOG_TABLE_SQL,
  HERDER_REQUESTS_V16_SQL,
  HERDER_TABLES_SQL,
  HERDER_TURNS_TABLE_SQL,
  INTAKE_WATCHES_TABLE_SQL,
  LATEST_SCHEMA_VERSION,
  LEGACY_HERDER_STATE_KEY,
  MAIL_WATCHES_TABLE_SQL,
  MAILBOX_PROGRESS_SQL,
  MAILBOX_TABLES_SQL,
  MAILBOX_V19_COLUMNS,
  MESSAGE_TASKS_TABLE_SQL,
  OPEN_ITEMS_INDEX_SQL,
  OUTBOX_TABLE_SQL,
  OWNER_CARDS_TABLE_SQL,
  PR_WATCHES_TABLE_SQL,
  SCHEDULES_TABLE_SQL,
  SCHEMA_SQL,
  STATE_TABLE_SQL,
  TASK_ALLOWED_STEPS_SQL,
  TASK_REFUSED_SQL,
  TASK_WORKSPACE_SQL,
  TASKS_TABLE_SQL,
  TRANSCRIPT_TABLE_SQL,
} from "./store-schema.ts";
import type { Task } from "./tasks.ts";
import type { TaskWorkspace } from "./workspace.ts";

export type { AuditRow, DecisionRow, SessionRow, StoredItem } from "./store-rows.ts";

/** One line of a task's conversation. */
export interface TranscriptEntry {
  id: number;
  at: string;
  /** prompt: what AgentHerd sent the agent; agent: its reply; tool: a tool call; note: an event. */
  role: "prompt" | "agent" | "tool" | "note";
  text: string;
  /** Tool calls only: pending, in_progress, completed or failed. */
  status?: string;
}

/** Entries kept per task; older ones are dropped. */
export const TRANSCRIPT_MAX_ENTRIES = 2000;
/** Characters kept per entry. */
export const TRANSCRIPT_MAX_CHARS = 20_000;

/** Recent owner messages kept across reconnects and restarts, in receipt order. */
export const OWNER_MESSAGES_KEEP = 2048;

export interface StoreOptions {
  secrets?: Record<string, string>;
  /**
   * Keep every write in the change log (ADR 0129). On by default; off only for a test that
   * compares a run with and without it.
   */
  changeLog?: boolean;
}

export class Store {
  /** The connection itself: the schema upgrade and closing use it, nothing else. */
  private readonly raw: DatabaseSync;
  /** The connection every read and write goes through; writes are kept in the log. */
  private readonly db: HerdDb;
  private readonly log: ChangeLog | undefined;
  private readonly secrets: Record<string, string> | undefined;
  private readonly transcriptEpoch = randomUUID();
  private readonly toolRevisions = new Map<string, number>();
  /** The Herder's long-term memory (ADR 0038). */
  readonly memory: MemoryStore;
  /** The Herder's conversation and context (ADR 0095). */
  readonly herder: HerderStore;
  /** The Herder's mailbox (ADR 0099). */
  readonly mailbox: MailboxStore;
  /** Outside actions of tasks (ADR 0115). */
  readonly actions: ActionStore;
  /** The owner's other devices (ADR 0130). */
  readonly devices: DeviceStore;
  readonly sharedTasks: SharedTaskStore;
  /** Work given from other devices. */
  readonly deviceCommands: DeviceCommandStore;
  /** The keys that sign sensitive approvals on the owner's phones (ADR 0138). */
  readonly approvalKeys: ApprovalKeyStore;
  /** Projects and their folders on this device (D16). */
  readonly projects: ProjectStore;

  private readonly stmtUpsertSession: HerdStatement;
  private readonly stmtGetSession: HerdStatement;
  private readonly stmtInsertItem: HerdStatement;
  private readonly stmtGetItem: HerdStatement;
  private readonly stmtOpenItems: HerdStatement;
  private readonly stmtInsertDecision: HerdStatement;
  private readonly stmtDecisionsFor: HerdStatement;
  private readonly stmtInsertRule: HerdStatement;
  private readonly stmtListRules: HerdStatement;
  private readonly stmtDeleteRule: HerdStatement;
  private readonly stmtInsertAudit: HerdStatement;
  private readonly stmtAuditRows: HerdStatement;
  private readonly stmtAuditRowsByKind: HerdStatement;
  private readonly stmtGetState: HerdStatement;
  private readonly stmtSetState: HerdStatement;
  private readonly stmtDeleteState: HerdStatement;

  private constructor(path: string, options?: StoreOptions) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.raw = new DatabaseSync(path);
    this.raw.exec("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") {
      // WAL before anything is written, and the schema below in one transaction: every table
      // committed on its own was a separate disk flush, seconds on a slow disk (Windows CI).
      this.raw.exec("PRAGMA journal_mode = WAL");
    }
    this.secrets = options?.secrets;
    if (path !== ":memory:") this.backUpBeforeUpgrade(path);

    let upgraded: boolean;
    this.raw.exec("BEGIN");
    try {
      upgraded = this.migrate();
      this.raw.exec("COMMIT");
    } catch (error) {
      if (this.raw.isTransaction) this.raw.exec("ROLLBACK");
      this.raw.close();
      throw error;
    }
    // The log starts after the upgrade; the base snapshot taken then holds what it changed.
    this.log =
      options?.changeLog === false
        ? undefined
        : new ChangeLog(this.raw, {
            schema: LATEST_SCHEMA_VERSION,
            upgraded,
            ...(path === ":memory:" ? {} : { home: dirname(path) }),
          });
    this.db = this.log ?? herdDb(this.raw);
    this.memory = new MemoryStore(this.db, this.secrets);
    this.herder = new HerderStore(this.db);
    this.mailbox = new MailboxStore(this.db);
    this.actions = new ActionStore(this.db, this.secrets);
    this.devices = new DeviceStore(this.db);
    this.sharedTasks = new SharedTaskStore(this.db);
    this.deviceCommands = new DeviceCommandStore(this.db);
    this.approvalKeys = new ApprovalKeyStore(this.db);
    this.projects = new ProjectStore(this.db);
    this.stmtUpsertSession = this.db.prepare(
      "INSERT OR REPLACE INTO sessions(id, profile_id, cwd, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    this.stmtGetSession = this.db.prepare(
      "SELECT id, profile_id, cwd, state, created_at, updated_at FROM sessions WHERE id = ?",
    );
    this.stmtInsertItem = this.db.prepare(
      "INSERT INTO items(id, session_id, profile_id, cwd, kind, state, tool_call_json, title, body, risk, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.stmtGetItem = this.db.prepare(
      "SELECT id, session_id, profile_id, cwd, kind, state, tool_call_json, title, body, risk, created_at, decided_at, message_ref_json FROM items WHERE id = ?",
    );
    this.stmtOpenItems = this.db.prepare(
      "SELECT id, session_id, profile_id, cwd, kind, state, tool_call_json, title, body, risk, created_at, decided_at, message_ref_json FROM items WHERE state = 'open' ORDER BY created_at, rowid",
    );
    this.stmtInsertDecision = this.db.prepare(
      "INSERT INTO decisions(item_id, action, text, source, reason, confidence, risk, rule_id, owner_id, precedents_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.stmtDecisionsFor = this.db.prepare(
      "SELECT item_id, action, text, source, reason, confidence, risk, rule_id, owner_id, precedents_json, created_at FROM decisions WHERE item_id = ? ORDER BY rowid",
    );
    this.stmtInsertRule = this.db.prepare(
      "INSERT INTO rules(id, action, match_json, created_by, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    this.stmtListRules = this.db.prepare(
      "SELECT id, action, match_json, created_by, created_at FROM rules ORDER BY rowid",
    );
    this.stmtDeleteRule = this.db.prepare("DELETE FROM rules WHERE id = ?");
    this.stmtInsertAudit = this.db.prepare(
      "INSERT INTO audit(at, kind, data_json) VALUES (?, ?, ?)",
    );
    this.stmtAuditRows = this.db.prepare("SELECT id, at, kind, data_json FROM audit ORDER BY id");
    this.stmtAuditRowsByKind = this.db.prepare(
      "SELECT id, at, kind, data_json FROM audit WHERE kind = ? ORDER BY id",
    );
    this.stmtGetState = this.db.prepare("SELECT value_json FROM state WHERE key = ?");
    this.stmtSetState = this.db.prepare(
      "INSERT OR REPLACE INTO state(key, value_json, updated_at) VALUES (?, ?, ?)",
    );
    this.stmtDeleteState = this.db.prepare("DELETE FROM state WHERE key = ?");
  }

  static open(path: string, options?: StoreOptions): Store {
    return new Store(path, options);
  }

  close(): void {
    if (this.raw.isOpen) {
      this.log?.close();
      this.raw.close();
    }
  }

  upsertSession(row: SessionRow): void {
    this.stmtUpsertSession.run(
      row.id,
      row.profileId,
      row.cwd,
      row.state,
      row.createdAt,
      row.updatedAt,
    );
  }

  getSession(id: string): SessionRow | undefined {
    const row = this.stmtGetSession.get(id);
    return row === undefined ? undefined : toSessionRow(row);
  }

  insertItem(item: Item): void {
    this.stmtInsertItem.run(
      item.id,
      item.sessionId,
      item.profileId,
      item.cwd,
      item.kind,
      item.state,
      item.toolCall === undefined ? null : redact(JSON.stringify(item.toolCall), this.secrets),
      redact(item.title, this.secrets),
      redact(item.body, this.secrets),
      item.risk,
      item.createdAt,
    );
  }

  updateItem(
    id: string,
    patch: {
      state?: Item["state"];
      decidedAt?: string;
      messageRef?: MessageRef;
      risk?: Item["risk"];
    },
  ): void {
    const sets: string[] = [];
    const args: string[] = [];
    if (patch.state !== undefined) {
      sets.push("state = ?");
      args.push(patch.state);
    }
    if (patch.decidedAt !== undefined) {
      sets.push("decided_at = ?");
      args.push(patch.decidedAt);
    }
    if (patch.messageRef !== undefined) {
      sets.push("message_ref_json = ?");
      args.push(JSON.stringify(patch.messageRef));
    }
    if (patch.risk !== undefined) {
      sets.push("risk = ?");
      args.push(patch.risk);
    }
    if (sets.length === 0) {
      return;
    }
    args.push(id);
    this.db.prepare(`UPDATE items SET ${sets.join(", ")} WHERE id = ?`).run(...args);
  }

  getItem(id: string): StoredItem | undefined {
    const row = this.stmtGetItem.get(id);
    return row === undefined ? undefined : toStoredItem(row);
  }

  openItems(): StoredItem[] {
    return this.stmtOpenItems.all().map(toStoredItem);
  }

  insertDecision(
    decision: Decision,
    extra: { ruleId?: string; ownerId?: string; createdAt: string },
  ): void {
    this.stmtInsertDecision.run(
      decision.itemId,
      decision.action,
      decision.text === undefined ? null : redact(decision.text, this.secrets),
      decision.source,
      redact(decision.reason, this.secrets),
      decision.confidence,
      decision.risk,
      extra.ruleId ?? null,
      extra.ownerId ?? null,
      JSON.stringify(decision.precedents),
      extra.createdAt,
    );
  }

  decisionsFor(itemId: string): DecisionRow[] {
    return this.stmtDecisionsFor.all(itemId).map(toDecisionRow);
  }

  /** Newest first. */
  recentSessions(limit = 20): SessionRow[] {
    return this.db
      .prepare("SELECT * FROM sessions ORDER BY updated_at DESC, rowid DESC LIMIT ?")
      .all(limit)
      .map(toSessionRow);
  }

  /** Newest first. */
  recentDecisions(limit = 20): DecisionRow[] {
    return this.db
      .prepare("SELECT * FROM decisions ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(limit)
      .map(toDecisionRow);
  }

  insertRule(rule: Rule): void {
    this.stmtInsertRule.run(
      rule.id,
      rule.action,
      JSON.stringify(rule.match),
      rule.createdBy,
      rule.createdAt,
    );
  }

  listRules(): Rule[] {
    return this.stmtListRules.all().map(toRule);
  }

  deleteRule(id: string): boolean {
    const result = this.stmtDeleteRule.run(id);
    return Number(result.changes) > 0;
  }

  audit(kind: string, data: Record<string, unknown>, at?: string): void {
    this.stmtInsertAudit.run(
      at ?? new Date().toISOString(),
      kind,
      redact(JSON.stringify(data), this.secrets),
    );
  }

  auditRows(kind?: string): AuditRow[] {
    const rows = kind === undefined ? this.stmtAuditRows.all() : this.stmtAuditRowsByKind.all(kind);
    return rows.map(toAuditRow);
  }

  /** The newest `limit` rows whose kind starts with `prefix` (e.g. "herder."), oldest first. */
  auditRowsLike(prefix: string, limit: number): AuditRow[] {
    const rows = this.db
      .prepare(
        "SELECT id, at, kind, data_json FROM audit WHERE substr(kind, 1, ?) = ? ORDER BY id DESC LIMIT ?",
      )
      .all(prefix.length, prefix, limit);
    return rows.map(toAuditRow).reverse();
  }

  /** Adds a line to a task's conversation (secrets redacted). */
  addTranscript(
    taskId: string,
    role: TranscriptEntry["role"],
    text: string,
    tool?: { id: string; status?: string },
  ): void {
    const cut = headTail(text, TRANSCRIPT_MAX_CHARS, "the rest was not kept");
    this.db
      .prepare(
        "INSERT INTO transcript(task_id, at, role, text, tool_call_id, status) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        taskId,
        new Date().toISOString(),
        role,
        redact(cut, this.secrets),
        tool?.id ?? null,
        tool?.status ?? null,
      );
  }

  /** Sets the status of a tool call already in the conversation. */
  setToolStatus(taskId: string, toolCallId: string, status: string): void {
    const result = this.db
      .prepare(
        "UPDATE transcript SET status = ? WHERE task_id = ? AND tool_call_id = ? AND status IS NOT ?",
      )
      .run(status, taskId, toolCallId, status);
    if (result.changes) this.toolRevisions.set(taskId, (this.toolRevisions.get(taskId) ?? 0) + 1);
  }

  /** Appends keep the key. In-place edits, other database writers and reopening invalidate it. */
  transcriptKey(taskId: string): string {
    const version = this.db.prepare("PRAGMA data_version").get()?.data_version;
    return `${this.transcriptEpoch}:${version}:${this.toolRevisions.get(taskId) ?? 0}:${taskId}`;
  }

  /** Every prompt a task got, oldest first, however long its conversation is. */
  prompts(taskId: string): { at: string; text: string }[] {
    return this.db
      .prepare("SELECT at, text FROM transcript WHERE task_id = ? AND role = 'prompt' ORDER BY id")
      .all(taskId)
      .map((r) => ({ at: String(r.at), text: String(r.text) }));
  }

  /**
   * Steps of a task that were last answered with a no since `after`, or not answered in time:
   * by the owner, or by a rule or the Reviewer for them.
   */
  refusedSteps(taskId: string, after = ""): string[] {
    const last = new Map<string, boolean>();
    const rows = this.db
      .prepare(
        "SELECT i.title, d.action FROM decisions d JOIN items i ON i.id = d.item_id WHERE i.session_id = ? AND d.created_at >= ? ORDER BY d.rowid",
      )
      .all(taskId, after);
    for (const r of rows) last.set(String(r.title), r.action === "deny");
    return [...last].filter(([, refused]) => refused).map(([title]) => title);
  }

  /** Up to the last {@link TRANSCRIPT_MAX_ENTRIES} lines after an entry, oldest first. */
  transcript(taskId: string, after = 0): TranscriptEntry[] {
    const rows = this.db
      .prepare(
        "SELECT id, at, role, text, status FROM transcript WHERE task_id = ? AND id > ? ORDER BY id DESC LIMIT ?",
      )
      .all(taskId, after, TRANSCRIPT_MAX_ENTRIES);
    return rows.reverse().map((r) => {
      const e: TranscriptEntry = {
        id: Number(r.id),
        at: String(r.at),
        role: r.role as TranscriptEntry["role"],
        text: String(r.text),
      };
      if (typeof r.status === "string") e.status = r.status;
      return e;
    });
  }

  /** Adds a line of the Herder's conversation with the owner (secrets redacted). */
  addHerderTurn(role: HerderTurnRole, text: string, taskId?: string): void {
    const cut = headTail(text, TRANSCRIPT_MAX_CHARS, "the rest was not kept");
    this.db
      .prepare("INSERT INTO herder_turns(at, role, text, task_id) VALUES (?, ?, ?, ?)")
      .run(new Date().toISOString(), role, redact(cut, this.secrets), taskId ?? null);
  }

  /**
   * Keeps a card sent to the owner in its latest form (ADR 0072): the first call adds it, later
   * calls with the same ref replace its view. Only the newest `OWNER_CARDS_KEEP` are kept.
   */
  putOwnerCard(ref: string, view: View, taskId?: string): void {
    const now = new Date().toISOString();
    const json = redact(JSON.stringify(view), this.secrets);
    this.db
      .prepare(
        `INSERT INTO owner_cards(ref, at, updated_at, kind, task_id, view_json) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(ref) DO UPDATE SET updated_at = excluded.updated_at, view_json = excluded.view_json,
           task_id = COALESCE(excluded.task_id, owner_cards.task_id)`,
      )
      .run(ref, now, now, view.kind, taskId ?? null, json);
    this.db
      .prepare(
        "DELETE FROM owner_cards WHERE ref NOT IN (SELECT ref FROM owner_cards ORDER BY at DESC, rowid DESC LIMIT ?)",
      )
      .run(OWNER_CARDS_KEEP);
  }

  /** The cards sent to the owner since `since` (ISO time), oldest first, at most `limit`. */
  ownerCards(limit = 100, since = ""): OwnerCard[] {
    const rows = this.db
      .prepare(
        "SELECT ref, at, updated_at, task_id, view_json FROM owner_cards WHERE at >= ? ORDER BY at DESC, rowid DESC LIMIT ?",
      )
      .all(since, limit);
    return rows.reverse().map((r) => ({
      ref: String(r.ref),
      at: String(r.at),
      updatedAt: String(r.updated_at),
      ...(r.task_id === null ? {} : { taskId: String(r.task_id) }),
      view: JSON.parse(String(r.view_json)) as View,
    }));
  }

  /** Keeps one request to the Herder's model (ADR 0093, 0095); all are kept. */
  addHerderRequest(r: HerderRequestRecord): void {
    this.herder.addRequest(r);
  }

  /** Requests since `since` (an ISO time), oldest first, at most `limit` of the newest. */
  herderRequests(since: string, limit = HERDER_REQUESTS_READ_MAX): HerderRequestRecord[] {
    return this.herder.requests(since, limit);
  }

  /** Every fold of the Herder's conversation ever kept, in the order they were made (ADR 0095). */
  herderFolds(): HerderFoldRecord[] {
    return this.herder.folds();
  }

  /** Saves the context engine's bookkeeping under `key` and the folds that changed, together. */
  saveHerderContext(key: string, state: unknown, folds: readonly HerderFoldRecord[]): void {
    this.transaction(() => {
      this.setState(key, state);
      this.herder.putFolds(folds);
    });
  }

  addHerderEvent(kind: string, data: Record<string, unknown>, round?: number): void {
    this.herder.addEvent(kind, data, round);
  }

  herderEvents(since: string, limit?: number): HerderEventRecord[] {
    return this.herder.events(since, limit);
  }

  putHerderPrompt(prompt: HerderPromptRecord): void {
    this.herder.putPrompt(prompt);
  }

  /** The last `limit` lines of the Herder's conversation, oldest first. */
  herderTurns(limit = 100): HerderTurn[] {
    const rows = this.db
      .prepare("SELECT id, at, role, text, task_id FROM herder_turns ORDER BY id DESC LIMIT ?")
      .all(limit);
    return rows.reverse().map(toHerderTurn);
  }

  /** Up to `limit` lines of the Herder's conversation after line `afterId`, oldest first. */
  herderTurnsAfter(afterId: number, limit = 100): HerderTurn[] {
    const rows = this.db
      .prepare(
        "SELECT id, at, role, text, task_id FROM herder_turns WHERE id > ? ORDER BY id LIMIT ?",
      )
      .all(afterId, limit);
    return rows.map(toHerderTurn);
  }

  /** Lines of the Herder's conversation that contain the words of `query`, newest first. */
  searchHerderTurns(query: string, limit = 10): HerderTurn[] {
    const match = ftsQuery(query);
    if (match === "") return [];
    const rows = this.db
      .prepare(
        "SELECT t.id, t.at, t.role, t.text, t.task_id FROM herder_turns_fts f JOIN herder_turns t ON t.id = f.rowid WHERE herder_turns_fts MATCH ? ORDER BY bm25(herder_turns_fts) LIMIT ?",
      )
      .all(match, limit);
    return rows.map(toHerderTurn);
  }

  /** Saves a task as it is now (secrets redacted). */
  saveTask(t: StoredTask): void {
    const r = (v: string) => redact(v, this.secrets);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO tasks(id, title, project, cwd, profile_id, agent, model, stage, last_report,
          started_at, updated_at, ended_at, ended_why, failed, agent_session_id, automatic_decisions_json,
          workspace_json, allowed_steps_json, refused)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.task.id,
        r(t.task.title),
        t.task.project,
        t.cwd,
        t.profileId,
        t.task.agent,
        t.task.model ?? null,
        t.task.stage,
        r(t.task.lastReport),
        t.task.startedAt,
        t.task.updatedAt,
        t.endedAt ?? null,
        t.endedWhy === undefined ? null : r(t.endedWhy),
        t.failed ? 1 : 0,
        t.agentSessionId ?? null,
        r(JSON.stringify(t.task.automaticDecisions)),
        t.workspace === undefined ? null : JSON.stringify(t.workspace),
        t.task.allowedSteps === undefined ? null : JSON.stringify(t.task.allowedSteps),
        t.task.refused === true ? 1 : 0,
      );
  }

  /** Reserve an incoming message before it can start work. Keep only a hash of its identity. */
  claimOwnerMessage(ownerId: string, ref: MessageRef, at = new Date()): boolean {
    const digest = createHash("sha256")
      .update(JSON.stringify([ref.channelId, ownerId, ref.id]))
      .digest("hex");
    let claimed = false;
    this.transaction(() => {
      const result = this.db
        .prepare(
          "INSERT INTO state(key, value_json, updated_at) VALUES (?, 'true', ?) ON CONFLICT(key) DO NOTHING",
        )
        .run(`inbound.message.${digest}`, at.toISOString());
      if (result.changes === 0) return;
      // The key prefix limits the scan to the receipt index range. One insert can evict one row.
      this.db
        .prepare(`DELETE FROM state WHERE rowid = (
          SELECT MIN(rowid) FROM state WHERE key GLOB 'inbound.message.*' HAVING COUNT(*) > ?
        )`)
        .run(OWNER_MESSAGES_KEEP);
      claimed = true;
    });
    return claimed;
  }

  /** Remembers that a message the owner can reply to is about a task (ADR 0043). */
  linkMessage(messageId: string, taskId: string, at = new Date()): void {
    this.db
      .prepare("INSERT OR REPLACE INTO message_tasks(message_id, task_id, at) VALUES (?, ?, ?)")
      .run(messageId, taskId, at.toISOString());
  }

  redactMailbox(text: string): string {
    return redact(text, this.secrets);
  }

  /** Keeps a message for the owner until the channel took it. */
  addOutbox(row: OutboxRow): void {
    // Older hosts and the standalone CLI must never drain private messages into a bot.
    if (row.localId !== undefined) {
      this.setState(`outbox.app.${row.id}`, row);
      return;
    }
    this.db
      .prepare(
        "INSERT OR REPLACE INTO outbox(id, view_json, task_id, attempts, next_at, created_at, error) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        row.id,
        JSON.stringify(row.view),
        row.taskId ?? null,
        row.attempts,
        row.nextAt,
        row.createdAt,
        row.error ?? null,
      );
  }

  appOutbox(): OutboxRow[] {
    return this.db
      .prepare("SELECT value_json FROM state WHERE key GLOB 'outbox.app.*' ORDER BY rowid")
      .all()
      .map((r) => JSON.parse(String(r.value_json)) as OutboxRow)
      .filter((row) => typeof row.localId === "string");
  }

  /** Messages the channel has not taken yet, oldest first. */
  outbox(): OutboxRow[] {
    return this.db
      .prepare("SELECT * FROM outbox ORDER BY created_at, rowid")
      .all()
      .map((r) => ({
        id: String(r.id),
        view: JSON.parse(String(r.view_json)) as View,
        ...(r.task_id === null ? {} : { taskId: String(r.task_id) }),
        attempts: Number(r.attempts),
        nextAt: String(r.next_at),
        createdAt: String(r.created_at),
        ...(r.error === null ? {} : { error: String(r.error) }),
      }));
  }

  /** Saves how far AgentHerd has read a pull request a task opened. */
  savePrWatch(watch: PrWatch): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO pr_watches(key, task_id, data_json, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(prKey(watch), watch.taskId, JSON.stringify(watch), new Date().toISOString());
  }

  /** Pull requests followed, oldest first. */
  prWatches(): PrWatch[] {
    return this.db
      .prepare("SELECT data_json FROM pr_watches ORDER BY rowid")
      .all()
      .map((r) => JSON.parse(String(r.data_json)) as PrWatch);
  }

  deletePrWatch(watch: Pick<PrWatch, "repo" | "number">): void {
    this.db.prepare("DELETE FROM pr_watches WHERE key = ?").run(prKey(watch));
  }

  /** The channel took the message, or it was given up. */
  deleteOutbox(id: string, local = false): void {
    if (local) this.deleteState(`outbox.app.${id}`);
    else this.db.prepare("DELETE FROM outbox WHERE id = ?").run(id);
  }

  /** The task a message is about, if AgentHerd sent it for one. */
  taskOfMessage(messageId: string): string | undefined {
    const row = this.db
      .prepare("SELECT task_id FROM message_tasks WHERE message_id = ?")
      .get(messageId);
    return row === undefined ? undefined : String(row.task_id);
  }

  /** The `limit` most recently updated tasks, newest first. */
  tasks(limit = 50): StoredTask[] {
    return this.db
      .prepare("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?")
      .all(limit)
      .map(toStoredTask);
  }

  /** One saved task. */
  task(id: string): StoredTask | undefined {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
    return row === undefined ? undefined : toStoredTask(row);
  }

  /** A board or wait reminder must not quote a report made before binding. */
  localReport(taskId: string): boolean {
    return this.getState<boolean>(`report.local.${taskId}`) === true;
  }

  markLocalReport(taskId: string, local: boolean): void {
    const key = `report.local.${taskId}`;
    if (local) this.setState(key, true);
    else if (this.localReport(taskId)) this.deleteState(key);
  }

  getState<T>(key: string): T | undefined {
    const row = this.stmtGetState.get(key);
    return row === undefined ? undefined : (JSON.parse(row.value_json as string) as T);
  }

  setState(key: string, value: unknown, at?: Date): void {
    this.stmtSetState.run(key, JSON.stringify(value), (at ?? new Date()).toISOString());
  }

  deleteState(key: string): void {
    this.stmtDeleteState.run(key);
  }

  /** The Herder's whole conversation, oldest first (ADR 0045, 0095). */
  herderLog(): unknown[] {
    return this.herder.log();
  }

  /**
   * Replaces the Herder's conversation from position `from` on: new messages are appended, and a
   * turn that was rolled back or rewritten replaces what was saved of it.
   */
  writeHerderLog(from: number, messages: unknown[]): void {
    this.transaction(() => this.herder.writeLog(from, messages));
  }

  /**
   * Copies herd.db before its schema is brought up to date (ADR 0095): an upgrade can rewrite
   * whole tables, and the copy is the way back.
   */
  private backUpBeforeUpgrade(path: string): void {
    if (!existsSync(path)) return;
    let version: number;
    try {
      const row = this.raw.prepare("SELECT version FROM schema_version LIMIT 1").get();
      if (row === undefined) return;
      version = Number(row.version);
    } catch {
      return; // A new database: nothing to keep.
    }
    if (version >= LATEST_SCHEMA_VERSION) return;
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    const copy = `${path}.v${version}-${stamp}.bak`;
    if (!existsSync(copy)) this.raw.prepare("VACUUM INTO ?").run(copy);
  }

  /** Before schema version 8 the Herder kept the tail of its conversation in `state`. */
  private moveLegacyHerderMessages(): void {
    const row = this.raw
      .prepare("SELECT value_json FROM state WHERE key = ?")
      .get(LEGACY_HERDER_STATE_KEY);
    if (row === undefined) return;
    const messages = JSON.parse(row.value_json as string) as unknown;
    if (Array.isArray(messages)) {
      const insert = this.raw.prepare("INSERT INTO herder_log(seq, message_json) VALUES (?, ?)");
      for (const [i, message] of messages.entries()) insert.run(i, JSON.stringify(message));
    }
    this.raw.prepare("DELETE FROM state WHERE key = ?").run(LEGACY_HERDER_STATE_KEY);
  }

  /**
   * Creates the schema or brings an older one up to date; runs inside one transaction. Returns
   * whether it changed anything (then the change log takes a new base snapshot).
   */
  private migrate(): boolean {
    this.raw.exec("CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL)");
    const versionRow = this.raw.prepare("SELECT version FROM schema_version LIMIT 1").get();
    if (versionRow === undefined) {
      this.raw.exec(SCHEMA_SQL);
      this.raw.prepare("INSERT INTO schema_version(version) VALUES (?)").run(LATEST_SCHEMA_VERSION);
    } else {
      const version = versionRow.version as number;
      if (version < 1 || version > LATEST_SCHEMA_VERSION) {
        throw new Error(`unsupported herd.db schema version ${version}`);
      }
      if (version < 2) {
        this.raw.exec(STATE_TABLE_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(2);
      }
      if (version < 3) {
        this.raw.exec(TRANSCRIPT_TABLE_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(3);
      }
      if (version < 4) {
        this.raw.exec(HERDER_TURNS_TABLE_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(4);
      }
      if (version < 5) {
        this.raw.exec(MEMORY_TABLES_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(5);
      }
      if (version < 6) {
        this.raw.exec(TASKS_TABLE_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(6);
      }
      if (version < 7) {
        const columns = this.raw.prepare("PRAGMA table_info(tasks)").all();
        if (!columns.some((c) => c.name === "workspace_json")) this.raw.exec(TASK_WORKSPACE_SQL);
        this.raw.exec(MESSAGE_TASKS_TABLE_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(7);
      }
      if (version < 8) {
        this.raw.exec(HERDER_LOG_TABLE_SQL);
        this.moveLegacyHerderMessages();
        this.raw.prepare("UPDATE schema_version SET version = ?").run(8);
      }
      if (version < 9) {
        this.raw.exec(OUTBOX_TABLE_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(9);
      }
      if (version < 10) {
        this.raw.exec(PR_WATCHES_TABLE_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(10);
      }
      if (version < 11) {
        this.raw.exec(MAIL_WATCHES_TABLE_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(11);
      }
      if (version < 12) {
        this.raw.exec(INTAKE_WATCHES_TABLE_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(12);
      }
      if (version < 13) {
        this.raw.exec(SCHEDULES_TABLE_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(13);
      }
      if (version < 14) {
        const columns = this.raw.prepare("PRAGMA table_info(tasks)").all();
        if (!columns.some((c) => c.name === "allowed_steps_json")) {
          this.raw.exec(TASK_ALLOWED_STEPS_SQL);
        }
        this.raw.prepare("UPDATE schema_version SET version = ?").run(14);
      }
      if (version < 15) {
        this.raw.exec(OWNER_CARDS_TABLE_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(15);
      }
      if (version < 16) {
        this.raw.exec(HERDER_REQUESTS_V16_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(16);
      }
      if (version < 17) {
        new HerderStore(this.raw).migrate(HERDER_TABLES_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(17);
      }
      if (version < 18) {
        this.raw.exec(MAILBOX_TABLES_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(18);
      }
      if (version < 19) {
        // A database made at version 18 or later already has the tables; add only what is missing.
        for (const [table, column, def] of MAILBOX_V19_COLUMNS) {
          const has = (
            this.raw.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
          ).some((c) => c.name === column);
          if (!has) this.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
        }
        moveWatchesIntoMailbox(this.raw, new Date().toISOString());
        this.raw.prepare("UPDATE schema_version SET version = ?").run(19);
      }
      if (version < 20) {
        this.raw.exec(ACTIONS_TABLE_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(20);
      }
      if (version < 21) {
        // Example requests (ADR 0117). A database whose memory tables came at step 5 has them.
        const has = (
          this.raw.prepare("PRAGMA table_info(memories)").all() as { name: string }[]
        ).some((c) => c.name === "examples");
        if (!has) this.raw.exec("ALTER TABLE memories ADD COLUMN examples TEXT");
        this.raw.exec(MEMORY_EXAMPLE_VECTORS_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(21);
      }
      if (version < 22) {
        // The profile card keeps three fields; the four it dropped are deleted (ADR 0118).
        deleteDroppedProfileFields(this.raw);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(22);
      }
      if (version < 23) {
        // The change log records only tables with a primary key (ADR 0129).
        this.addDecisionsKey();
        this.raw.exec(CHANGE_LOG_TABLES_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(23);
      }
      if (version < 24) {
        // The owner's other devices (ADR 0130).
        this.raw.exec(DEVICE_TABLES_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(24);
      }
      if (version < 25) {
        this.raw.exec(OPEN_ITEMS_INDEX_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(25);
      }
      if (version < 26) {
        // An earlier build of #296 used 25 for the mailbox tables without the inbox index.
        if (version === 25) this.raw.exec(OPEN_ITEMS_INDEX_SQL);
        this.raw.exec(MAILBOX_PROGRESS_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(26);
      }
      if (version < 27) {
        this.raw.exec(PROJECT_TABLES_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(27);
      }
      if (version < 28) {
        this.raw.exec(SHARED_TASK_TABLES_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(28);
      }
      if (version < 29) {
        this.raw.exec(DEVICE_COMMAND_TABLES_SQL);
        // Until now the switch said only that the device sees the tasks: the owner decides again.
        this.raw.exec("UPDATE device_rights SET tasks = 0");
        this.raw.prepare("UPDATE schema_version SET version = ?").run(29);
      }
      if (version < 30) {
        // The switch now also lets the device answer approvals: the owner decides again.
        this.raw.exec("UPDATE device_rights SET tasks = 0");
        this.raw.prepare("UPDATE schema_version SET version = ?").run(30);
      }
      if (version < 31) {
        const columns = this.raw.prepare("PRAGMA table_info(tasks)").all();
        if (!columns.some((c) => c.name === "refused")) this.raw.exec(TASK_REFUSED_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(31);
      }
      if (version < 32) {
        this.raw.exec(APPROVAL_KEY_TABLES_SQL);
        this.raw.prepare("UPDATE schema_version SET version = ?").run(32);
      }
    }
    return versionRow === undefined || Number(versionRow.version) < LATEST_SCHEMA_VERSION;
  }

  /** Schema 23: `decisions` gets `id INTEGER PRIMARY KEY`, the old rowid; every row is kept. */
  private addDecisionsKey(): void {
    const columns = this.raw.prepare("PRAGMA table_info(decisions)").all();
    if (columns.some((c) => Number(c.pk) > 0)) return;
    this.raw.exec(decisionsTableSql("decisions_v23"));
    this.raw.exec(
      `INSERT INTO decisions_v23(id, ${DECISIONS_COLUMNS}) SELECT rowid, ${DECISIONS_COLUMNS} FROM decisions ORDER BY rowid`,
    );
    this.raw.exec("DROP TABLE decisions");
    this.raw.exec("ALTER TABLE decisions_v23 RENAME TO decisions");
  }

  /** Commits these synchronous writes as a unit; they are one row of the change log. */
  transaction(run: () => void): void {
    this.db.transaction(run);
  }
}

/** A pull request a task opened, as far as AgentHerd has read it. */
export interface PrWatch {
  /** `owner/name` */
  repo: string;
  number: number;
  url: string;
  taskId: string;
  /** Ids of comments and reviews already handled. */
  seen: string[];
  /** Head commit whose failed checks were already handed to the task. */
  ciFailedSha?: string;
  /** Times the task was woken for this pull request. */
  wakes: number;
  createdAt: string;
  /** Last comment, review or failed check; a watch quiet for long ends. */
  activeAt: string;
  /** Set once it merged or closed; the watch then keeps going for 14 quiet days (ADR 0051). */
  closed?: "merged" | "closed";
  /** The owner handed this pull request to the task; it need not be the task's own. */
  handed?: boolean;
  /** The owner paused it in the app: kept, but not looked at (ADR 0058). */
  paused?: boolean;
  /** Automatic wake-ups since the owner last wrote to the task; at three it waits (ADR 0062). */
  wakesInRow?: number;
  /** News that waits for the owner; it goes to the task with their next message (ADR 0062). */
  held?: string[];
  /** The pull request's branch: a turn it wakes may push there, and nowhere else (ADR 0064). */
  branch?: string;
}

export function prKey(w: Pick<PrWatch, "repo" | "number">): string {
  return `${w.repo.toLowerCase()}#${w.number}`;
}

/** A message for the owner waiting in the outbox. */
export interface OutboxRow {
  id: string;
  /** Stable local message id, only for messages created in the app before binding. */
  localId?: string;
  view: View;
  /** The task it is about: the owner's reply to it goes there. */
  taskId?: string;
  attempts: number;
  /** When to try again (ISO). */
  nextAt: string;
  createdAt: string;
  /** The last send error. */
  error?: string;
}

/** A task as saved in herd.db (ADR 0039). */
export interface StoredTask {
  task: Task;
  cwd: string;
  profileId: string;
  failed: boolean;
  endedAt?: string;
  endedWhy?: string;
  /** The agent's own session id, used to load the session again when the agent supports it. */
  agentSessionId?: string;
  /** Where the task's agent works (ADR 0043). Tasks saved before schema 7 have none. */
  workspace?: TaskWorkspace;
}

function toStoredTask(r: Record<string, unknown>): StoredTask {
  const task: Task = {
    id: String(r.id),
    title: String(r.title),
    project: String(r.project),
    agent: String(r.agent),
    stage: r.stage as Task["stage"],
    lastReport: String(r.last_report),
    startedAt: String(r.started_at),
    updatedAt: String(r.updated_at),
    automaticDecisions: JSON.parse(String(r.automatic_decisions_json)) as string[],
  };
  if (typeof r.model === "string") task.model = r.model;
  if (Number(r.refused) === 1) task.refused = true;
  if (typeof r.allowed_steps_json === "string") {
    task.allowedSteps = JSON.parse(r.allowed_steps_json) as Task["allowedSteps"] & object;
  }
  const t: StoredTask = {
    task,
    cwd: String(r.cwd),
    profileId: String(r.profile_id),
    failed: r.failed === 1 || r.failed === 1n,
  };
  if (typeof r.ended_at === "string") t.endedAt = r.ended_at;
  if (typeof r.ended_why === "string") t.endedWhy = r.ended_why;
  if (typeof r.agent_session_id === "string") t.agentSessionId = r.agent_session_id;
  if (typeof r.workspace_json === "string") {
    t.workspace = JSON.parse(r.workspace_json) as TaskWorkspace;
  }
  return t;
}

/** Cards kept for the desktop pet (ADR 0072); older ones are deleted. */
export const OWNER_CARDS_KEEP = 500;

/** A card sent to the owner, in its latest form (ADR 0072). */
export interface OwnerCard {
  /** `channelId:messageId`. */
  ref: string;
  /** When it was first sent. */
  at: string;
  updatedAt: string;
  taskId?: string;
  view: View;
}

/** A line of the Herder's conversation with the owner. */
export interface HerderTurn {
  id: number;
  at: string;
  role: HerderTurnRole;
  text: string;
  taskId?: string;
}

function toHerderTurn(r: Record<string, unknown>): HerderTurn {
  const t: HerderTurn = {
    id: Number(r.id),
    at: String(r.at),
    role: r.role as HerderTurnRole,
    text: String(r.text),
  };
  if (typeof r.task_id === "string") t.taskId = r.task_id;
  return t;
}

export { ftsQuery };
