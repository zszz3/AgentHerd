import { createHash } from "node:crypto";
import type { GoalResult, GoalStep } from "./goal-plan.ts";
import type { Goal } from "./goal-store.ts";
import type { HerdContext } from "./herd-context.ts";

export interface Observation {
  state: GoalResult["state"];
  text: string;
  version: string;
  failed?: boolean;
}
function observed(state: GoalResult["state"], text: string, data: unknown): Observation {
  return { state, text, version: createHash("sha256").update(JSON.stringify(data)).digest("hex") };
}

/** A PR head check does not prove that the actual merge commit produced an artifact. */
async function github(ctx: HerdContext, step: GoalStep, subject: string): Promise<Observation> {
  const run = ctx.opts.github?.run;
  if (!run) throw new Error("GitHub unavailable");
  const [, owner, repo, , number] = new URL(subject).pathname.split("/");
  const path = `repos/${owner}/${repo}`;
  const head = JSON.parse(await run(["api", `${path}/pulls/${number}`])) as {
    merged?: boolean;
    merge_commit_sha?: string;
    state?: string;
  };
  const sha = head.merge_commit_sha;
  if (head.merged !== true || !sha || !/^[a-f\d]{40}$/i.test(sha))
    return observed(
      head.state === "open" ? "pending" : "blocked",
      `${subject} · ${head.state ?? "unknown"}`,
      [subject, head.state],
    );
  if (step.kind === "merge") return observed("verified", `${subject} · ${sha}`, [subject, sha]);
  const builds = JSON.parse(
    await run(["api", `${path}/actions/runs?head_sha=${sha}&per_page=30`]),
  ) as {
    workflow_runs: {
      id: number;
      head_sha: string;
      conclusion: string | null;
      name: string;
      event: string;
    }[];
  };
  const latest = builds.workflow_runs.find(
    (r) =>
      r.head_sha === sha && (step.workflow ? r.name === step.workflow : r.event !== "workflow_run"),
  );
  if (latest?.conclusion !== "success")
    return observed(
      latest?.conclusion ? "blocked" : "pending",
      `${sha} · ${latest?.conclusion ?? "waiting"}`,
      [sha, latest?.id, latest?.conclusion],
    );
  if (!Number.isSafeInteger(latest.id)) throw new Error("Missing workflow run");
  const output = JSON.parse(await run(["api", `${path}/actions/runs/${latest.id}/artifacts`])) as {
    artifacts: { id: number; expired: boolean; name: string }[];
  };
  const files = output.artifacts.filter(
    (a) =>
      a.expired === false &&
      Number.isSafeInteger(a.id) &&
      a.name &&
      (!step.artifact || step.artifact === a.name),
  );
  const url = `https://github.com/${owner}/${repo}/actions/runs/${latest.id}`;
  return observed(
    files.length ? "verified" : "blocked",
    `${sha} · ${url} · ${
      !files.length
        ? ctx.opts.locale === "en"
          ? "Workflow passed, no matching artifact"
          : "工作流已通过，未找到可用的匹配产物"
        : files
            .map((f) => `${f.name} #${f.id}`)
            .join(", ")
            .slice(0, 350)
    }`,
    [sha, latest.id, files.map((f) => f.id)],
  );
}

export async function observe(
  ctx: HerdContext,
  goal: Goal,
  step: GoalStep,
  result: GoalResult,
): Promise<Observation> {
  const id = step.subject ?? result.taskId;
  if (!id) throw new Error("No goal subject");
  const en = ctx.opts.locale === "en";
  if (step.kind === "merge" || step.kind === "build") return github(ctx, step, id);
  if (step.kind === "document" || step.kind === "report") {
    const d = ctx.opts.goalDocument?.(id, result.marker);
    if (!d) throw new Error("Document unavailable");
    result.observed = d.revision;
    const updated =
      step.kind === "report"
        ? d.includesReport === true
        : d.revision !== result.initial && !!result.initial;
    return observed(
      d.problems ? "blocked" : updated ? "verified" : "pending",
      `${d.title} · ${en ? "revision" : "内容版本"} ${d.revision.slice(0, 10)} · ${d.problems} ${en ? "issues" : "处待核对"}`,
      d,
    );
  }
  if (step.kind === "source" || step.kind === "contributions") {
    const source = ctx
      .mailbox()
      ?.list()
      .find((s) => s.id === id);
    if (!source) throw new Error("Source unavailable");
    const h = source.health;
    const run = h?.runs[0];
    const letters = ctx.store.mailbox.letters(2000, id);
    const last = letters[0];
    const fresh = letters.filter((l) => l.id > (result.baseline ?? 0));
    result.through = last?.id ?? result.baseline ?? 0;
    const gap = h?.gapSince;
    // On restart the goal clock can wake before the mailbox's first scheduled read.
    // Its normal change event will wake us again. Do not poll or claim a gap here.
    if (
      !source.paused &&
      !h?.needsApproval &&
      !gap &&
      ((!source.started && !run) || (h?.overdue && run?.result === "verified"))
    ) {
      return observed(
        "running",
        `${source.name} · ${en ? "Waiting for mailbox refresh" : "等待信箱刷新"}`,
        [id, h?.revision, "refresh"],
      );
    }
    const verified =
      !!run &&
      run.result === "verified" &&
      !source.paused &&
      !h?.overdue &&
      !h?.needsApproval &&
      !gap;
    const status = source.paused ? "paused" : h?.overdue ? "overdue" : (run?.result ?? "unknown");
    let summary = fresh
      .slice(0, 8)
      .map((l) => `#${l.id} ${l.title.slice(0, 90)}`)
      .join(" / ");
    if (step.kind === "contributions" && verified) {
      const urls = [
        ...new Set([
          ...(result.items ?? []),
          ...fresh.flatMap((l) =>
            l.link && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/\d+$/.test(l.link)
              ? [l.link]
              : [],
          ),
        ]),
      ];
      if (!ctx.opts.contributionStatus || urls.length > 100)
        throw new Error("Cannot verify the full contribution list");
      const status = await ctx.opts.contributionStatus(urls, result.account);
      result.account = status.login;
      result.items = status.open;
      summary = `${(en ? "Waiting for you: " : "仍在等你　") + status.open.length} ${status.open.slice(0, 10).join(" ")}`;
    }
    const info = [
      source.name,
      status,
      gap ? (en ? "gap since " : "记录缺口始于 ") + gap : "",
      summary,
    ]
      .filter(Boolean)
      .join(" · ");
    return observed(verified ? "verified" : "blocked", info, [
      id,
      status,
      h?.revision,
      gap,
      last?.id,
      result.items,
    ]);
  }
  const row = ctx.store.task(id);
  if (!row) throw new Error("Task not found");
  const t = row.task;
  // A task reaches "done" before the board's summary catches up. Only the
  // completed turn's final agent entry can stand as evidence for a work step.
  const busy = ctx.following.get(id)?.busy === true;
  result.waitingForOwner = t.stage === "needs-owner";
  const entry = ctx.store.transcript(id).findLast((x) => x.role !== "note");
  const reply = entry?.role === "agent" && entry.text.trim() ? entry : undefined;
  const failed = !busy && (row.failed || t.stage === "failed");
  const state = busy
    ? "running"
    : failed || t.stage === "needs-owner" || t.stage === "stuck"
      ? "blocked"
      : t.stage === "done"
        ? reply
          ? "verified"
          : "blocked"
        : "running";
  const proof =
    state === "verified" && reply
      ? reply.text
      : state === "blocked" && !failed && t.stage === "done"
        ? en
          ? "No final agent reply for this turn"
          : "本轮缺少 Agent 最终回复"
        : t.lastReport;
  const at = state === "verified" && reply ? reply.at : t.updatedAt;
  result.observed = t.updatedAt;
  const observation = observed(
    state,
    [
      step.kind === "work" ? "" : t.title,
      en
        ? t.stage
        : {
            done: "已交付",
            failed: "失败",
            queued: "排队中",
            working: "执行中",
            stuck: "受阻",
            "needs-owner": "等待本人",
          }[t.stage],
      new Date(at).toLocaleString(en ? "en" : "zh-CN"),
      proof.slice(0, 450),
    ]
      .filter(Boolean)
      .join(" · "),
    [goal.id, id, state, at, reply?.id, proof],
  );
  return { ...observation, failed };
}
