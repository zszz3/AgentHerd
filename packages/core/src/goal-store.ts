import { randomUUID } from "node:crypto";
import type { MessageRef } from "@agentherd/protocol";
import type { HerdDb } from "./change-log.ts";
import { type GoalPlan, type GoalProgress, progress } from "./goal-plan.ts";
import type { MailboxSourceInput } from "./mailbox.ts";

export type GoalLink = { kind: "task" | "source"; id: string };
export interface GoalDraft {
  replaces?: { id: string; revision: number };
  plan?: GoalPlan;
  title: string;
  request: string;
  proof: string;
  kind: "delivery" | "ongoing" | "recurring";
  nextAt: string;
  intervalDays?: number;
  until?: string;
  links: GoalLink[];
  /** Sources inferred from the one-sentence request. Created only after owner confirmation. */
  sourceRequests?: MailboxSourceInput[];
}

export type GoalStatus = "active" | "waiting" | "paused" | "completed" | "cancelled";

export interface Goal extends GoalDraft {
  progress?: GoalProgress;
  id: string;
  status: GoalStatus;
  revision: number;
  updatedAt: string;
  period: number;
  plannedAt: string;
  lastEvidence?: { at: string; facts: string[] };
  delivery?: "queued" | "sending" | "accepted" | "uncertain" | "failed" | "cancelled";
}

export type GoalChange = "pause" | "resume" | "cancel" | "check";

const SELECT = `SELECT g.*, c.id AS period, c.planned_at, c.due_at, n.status AS delivery,
 (SELECT evidence_json FROM goal_checks WHERE goal_id=g.id AND evidence_json IS NOT NULL AND json_extract(evidence_json,'$.superseded') IS NULL
  ORDER BY id DESC LIMIT 1) AS evidence
 FROM goals g JOIN goal_checks c ON g.id=c.goal_id
 LEFT JOIN goal_notices n ON n.goal_id=g.id AND n.revision=g.revision
 WHERE c.id=(SELECT MAX(id) FROM goal_checks WHERE goal_id=g.id)`;

/** The tracker supplies already redacted terms and facts. Writes share the caller's transaction. */
export class GoalStore {
  private readonly db: HerdDb;
  constructor(db: HerdDb) {
    this.db = db;
  }

  create(draft: GoalDraft, at: string): string {
    const { links, nextAt, replaces, sourceRequests: _sourceRequests, ...terms } = draft;
    const id = randomUUID();
    this.db.prepare("INSERT INTO goals VALUES (?, 'active', 1, ?, ?)").run(
      id,
      at,
      JSON.stringify({
        ...terms,
        ...(draft.plan ? { progress: progress(draft.plan, new Date(at)) } : {}),
      }),
    );
    this.db.prepare("INSERT INTO goal_checks VALUES (?,1,?,?,NULL)").run(id, nextAt, nextAt);
    for (const link of links) {
      this.db.prepare("INSERT INTO goal_links VALUES (?,?,?)").run(id, link.kind, link.id);
    }
    return id;
  }

  revise(old: Goal, draft: GoalDraft, at: string) {
    const { replaces, links, nextAt, sourceRequests: _sourceRequests, ...terms } = draft;
    this.move(old, "active", at);
    const state = draft.plan ? progress(draft.plan, new Date(at), old.progress) : undefined;
    const previous = old.progress?.results ?? [];
    this.db
      .prepare("UPDATE goals SET terms_json=? WHERE id=?")
      .run(JSON.stringify({ ...terms, ...(state ? { progress: state } : {}) }), old.id);
    this.db.prepare("DELETE FROM goal_links WHERE goal_id=?").run(old.id);
    for (const link of links) this.attach(old.id, link);
    this.db
      .prepare(
        "UPDATE goal_checks SET evidence_json=? WHERE goal_id=? AND id=? AND evidence_json IS NULL",
      )
      .run(JSON.stringify({ superseded: true, at, results: previous }), old.id, old.period);
    this.db
      .prepare("INSERT INTO goal_checks VALUES (?,?,?,?,NULL)")
      .run(old.id, old.period + 1, nextAt, nextAt);
    return old.id;
  }

  /** Each automatic write compares the same revision as owner decisions. */
  save(g: Goal): void {
    const {
      id,
      status,
      revision,
      updatedAt,
      period,
      plannedAt,
      lastEvidence,
      delivery,
      links,
      nextAt,
      ...terms
    } = g;
    const result = this.db
      .prepare("UPDATE goals SET terms_json=? WHERE id=? AND revision=?")
      .run(JSON.stringify(terms), id, revision);
    if (!result.changes) throw new Error("Goal changed");
  }

  attach(id: string, link: GoalLink) {
    this.db.prepare("INSERT OR IGNORE INTO goal_links VALUES (?,?,?)").run(id, link.kind, link.id);
  }

  linked(kind: GoalLink["kind"], subject?: string): string[] {
    return this.db
      .prepare(`SELECT DISTINCT l.goal_id FROM goal_links l JOIN goals g ON g.id=l.goal_id
     WHERE g.status='active' AND l.kind=? AND (? IS NULL OR l.subject_id=?)`)
      .all(kind, subject ?? null, subject ?? null)
      .map((r) => String(r.goal_id));
  }

  private read(row: Record<string, unknown>): Goal {
    const id = String(row.id);
    const links = this.db
      .prepare(
        "SELECT kind,subject_id AS id FROM goal_links WHERE goal_id=? ORDER BY kind,subject_id",
      )
      .all(id)
      .map((l) => ({ kind: l.kind as GoalLink["kind"], id: String(l.id) }));
    return {
      ...JSON.parse(String(row.terms_json)),
      id,
      links,
      revision: Number(row.revision),
      updatedAt: String(row.updated_at),
      status: row.status,
      period: Number(row.period),
      plannedAt: String(row.planned_at),
      nextAt: String(row.due_at),
      ...(row.evidence ? { lastEvidence: JSON.parse(String(row.evidence)) } : {}),
      ...(row.delivery ? { delivery: row.delivery } : {}),
    };
  }

  list(): Goal[] {
    return this.db
      .prepare(`${SELECT} ORDER BY g.status='waiting' DESC,g.updated_at DESC`)
      .all()
      .map((r) => this.read(r));
  }

  get(id: string): Goal | undefined {
    const row = this.db.prepare(`${SELECT} AND g.id=?`).get(id);
    return row && this.read(row);
  }

  next(exclude: string[] = []): Goal | undefined {
    const skip = exclude.length ? `AND g.id NOT IN (${exclude.map(() => "?").join(",")})` : "";
    const row = this.db
      .prepare(
        `${SELECT} AND g.status='active' AND c.evidence_json IS NULL ${skip} ORDER BY c.due_at LIMIT 1`,
      )
      .get(...exclude);
    return row && this.read(row);
  }

  move(goal: Goal, status: GoalStatus, at: string): void {
    const result = this.db
      .prepare(
        "UPDATE goals SET status=?,updated_at=?,revision=revision+1 WHERE id=? AND revision=?",
      )
      .run(status, at, goal.id, goal.revision);
    if (!result.changes) throw new Error("Goal changed");
  }

  defer(goal: Goal, nextAt: string): void {
    this.db
      .prepare("UPDATE goal_checks SET due_at=? WHERE goal_id=? AND id=? AND evidence_json IS NULL")
      .run(nextAt, goal.id, goal.period);
  }

  record(goal: Goal, at: string, facts: string[], nextAt?: string): void {
    this.db
      .prepare(
        "UPDATE goal_checks SET evidence_json=? WHERE goal_id=? AND id=? AND evidence_json IS NULL",
      )
      .run(
        JSON.stringify({ at, facts, ...(goal.progress ? { results: goal.progress.results } : {}) }),
        goal.id,
        goal.period,
      );
    if (goal.plan && goal.progress) {
      if (nextAt) {
        const previous = goal.progress;
        goal.progress = progress(goal.plan, new Date(at), previous);
        goal.progress.results.forEach((r, i) => {
          const last = previous.results[i];
          if (last?.observed) r.initial = last.observed;
          if (last?.through !== undefined) r.baseline = last.through;
          if (last?.account) r.account = last.account;
          if (last?.items) r.items = last.items;
        });
      }
      this.save(goal);
    }
    if (nextAt)
      this.db
        .prepare("INSERT INTO goal_checks VALUES (?,?,?,?,NULL)")
        .run(goal.id, goal.period + 1, nextAt, nextAt);
    this.move(goal, nextAt ? "active" : "completed", at);
  }

  queue(goal: Goal, id: string, channel: string, facts: string[], at: string): void {
    this.move(goal, "waiting", at);
    this.db
      .prepare("INSERT INTO goal_notices VALUES (?,?,?,?,'queued',?,NULL)")
      .run(id, goal.id, goal.revision + 1, channel, JSON.stringify(facts));
  }

  notice(id: string) {
    const r = this.db
      .prepare(`SELECT n.*,g.status='waiting' AND n.revision=g.revision AS current
      FROM goal_notices n JOIN goals g ON g.id=n.goal_id WHERE n.id=?`)
      .get(id);
    if (!r) return;
    return {
      goalId: String(r.goal_id),
      current: Boolean(r.current),
      channel: String(r.channel),
      status: String(r.status),
      ref: r.ref_json ? (JSON.parse(String(r.ref_json)) as MessageRef) : undefined,
      facts: JSON.parse(String(r.facts_json)) as string[],
    };
  }

  noticeId(goal: Goal): string | undefined {
    const row = this.db
      .prepare("SELECT id FROM goal_notices WHERE goal_id=? AND revision=?")
      .get(goal.id, goal.revision);
    return row && String(row.id);
  }

  sent(id: string, status: NonNullable<Goal["delivery"]>, ref?: MessageRef): void {
    this.db
      .prepare("UPDATE goal_notices SET status=?,ref_json=? WHERE id=?")
      .run(status, ref ? JSON.stringify(ref) : null, id);
  }
}
