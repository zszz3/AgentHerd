// The paths in both workspace events are Git paths from the top of the owner's checkout.
// A task id survives a reopen. Only the event can identify the checkout it changed.
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { redact } from "@agentherd/rules";
import type { HerdDb } from "./change-log.ts";
import { headTail } from "./cut-text.ts";
import { worktreeId } from "./workspace.ts";

const PAGE_SIZE = 20;
const LABEL_CHARS = 200;

export interface FileHistoryEntry {
  at: string;
  outcome: "synced" | "kept-project" | "took-task";
  taskId: string;
  title: string;
  agent: string;
  /** A way back to this task, not evidence that a report covers this particular sync. */
  latestReport?: { ref: string; at: string };
}

export interface FileHistory {
  entries: FileHistoryEntry[];
  nextOffset?: number;
}

/** Find the nearest checkout without opening the file or running Git. */
function findCheckout(project: string): { top: string; prefix: string } | undefined {
  try {
    if (!isAbsolute(project) || !statSync(project).isDirectory()) return undefined;
    const dir = realpathSync.native(project);
    let top = dir;
    while (!statSync(join(top, ".git"), { throwIfNoEntry: false })) {
      const parent = dirname(top);
      if (parent === top) return undefined;
      top = parent;
    }
    return { top, prefix: relative(top, dir).split(sep).join("/") };
  } catch {
    // A filesystem error can include a private physical path.
    return undefined;
  }
}

function gitPath(project: string, path: string): { top: string; file: string } {
  const file = sep === "\\" ? path.replaceAll("\\", "/") : path;
  if (
    !file.trim() ||
    /^(?:[A-Za-z]:|~\/)|[\\\0\r\n]/.test(file) ||
    file.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("Give one exact file path relative to the project folder.");
  }
  const folder = findCheckout(project);
  if (!folder) throw new Error("Choose an accessible Git project folder.");
  return { top: folder.top, file: folder.prefix ? `${folder.prefix}/${file}` : file };
}

export function readFileHistory(
  db: HerdDb,
  project: string,
  path: string,
  offset = 0,
  secrets?: Record<string, string>,
): FileHistory {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid history offset.");
  const { top, file } = gitPath(project, path);
  const clean = (value: string) => redact(value, secrets);
  if (file.includes("«redacted»") || clean(file) !== file) {
    throw new Error("Cannot match a redacted file path.");
  }
  const id = worktreeId(top);
  if (!id) return { entries: [] };
  // Older rows lack a checkout id. Neither a session's short copy name nor the
  // current task folder can prove which checkout a past operation changed.
  // json_extract takes the first duplicate key, whereas JSON.parse takes the last.
  // Check all relevant fields before paging, including ones that do not match the path.
  const rows = db
    .prepare(
      `WITH events AS (
         SELECT id, at, kind, CASE WHEN json_valid(data_json) THEN data_json END AS data
         FROM audit WHERE kind IN ('workspace.synced', 'workspace.took-task')
           AND at GLOB '????-??-??T??:??:??*'
       ), valid AS (
         SELECT e.id, e.data, t.id AS task_id, t.title, t.agent,
                strftime('%Y-%m-%dT%H:%M:%fZ', e.at) AS time
         FROM events e JOIN tasks t ON t.id = json_extract(e.data, '$.taskId')
         WHERE json_extract(e.data, '$.worktreeId') = ? AND time IS NOT NULL
           AND json_type(e.data, '$.taskId') = 'text' AND t.id <> ''
           AND NOT EXISTS (
             SELECT 1 FROM json_each(e.data) k
             WHERE k.key IN ('taskId', 'worktreeId', 'applied', 'conflicts', 'files')
             GROUP BY k.key
             HAVING count(*) > 1 OR CASE
               WHEN k.key IN ('taskId', 'worktreeId') THEN k.type <> 'text'
               WHEN k.type <> 'array' THEN 1
               WHEN k.key = 'files' AND e.kind <> 'workspace.took-task' THEN 1
               WHEN k.key IN ('applied', 'conflicts') AND e.kind <> 'workspace.synced' THEN 1
               ELSE EXISTS (SELECT 1 FROM json_each(k.value) WHERE type <> 'text')
             END
           )
       ), matches AS (
         SELECT e.id, e.time, e.task_id, e.title, e.agent, field.key AS field
         FROM valid e JOIN json_each(e.data) field
         WHERE field.key IN ('applied', 'conflicts', 'files')
           AND EXISTS (SELECT 1 FROM json_each(e.data, field.fullkey) WHERE type = 'text' AND value = ?)
         GROUP BY e.id HAVING count(*) = 1
         ORDER BY e.time DESC, e.id DESC LIMIT ? OFFSET ?
       )
       SELECT m.*, r.ref, strftime('%Y-%m-%dT%H:%M:%fZ', r.at) AS report_at FROM matches m
       LEFT JOIN owner_cards r ON r.rowid = (
         SELECT rowid FROM owner_cards WHERE kind = 'report' AND task_id = m.task_id
           AND at GLOB '????-??-??T??:??:??*' AND julianday(at) IS NOT NULL
           AND length(ref) BETWEEN 1 AND 256
           AND CASE WHEN json_valid(view_json) THEN json_extract(view_json, '$.taskId') = m.task_id END
         ORDER BY at DESC, rowid DESC LIMIT 1
       )
       ORDER BY m.time DESC, m.id DESC`,
    )
    .all(id, file, PAGE_SIZE + 1, offset);
  const entries = rows.slice(0, PAGE_SIZE).map(
    (row): FileHistoryEntry => ({
      at: String(row.time),
      outcome:
        row.field === "files" ? "took-task" : row.field === "applied" ? "synced" : "kept-project",
      taskId: clean(String(row.task_id)),
      title: headTail(clean(String(row.title)), LABEL_CHARS),
      agent: headTail(clean(String(row.agent)), LABEL_CHARS),
      ...(typeof row.ref === "string" && clean(row.ref) === row.ref
        ? { latestReport: { ref: row.ref, at: String(row.report_at) } }
        : {}),
    }),
  );
  return rows.length > PAGE_SIZE ? { entries, nextOffset: offset + PAGE_SIZE } : { entries };
}
