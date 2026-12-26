import type { DocEntry, Goal, GoalDraft, MailboxView } from "@agentherd/host/api";
import { useEffect, useState } from "react";
import { Badge, Button, Field, inputClass } from "../components/ui";
import { call, useApp } from "../store";

type Plan = NonNullable<GoalDraft["plan"]>;
type Step = Plan["steps"][number];
const kinds = {
  owner: "本人核对",
  work: "安排 Agent 任务",
  task: "等待已有任务完成",
  source: "核对信箱来源",
  contributions: "汇总待回应贡献",
  report: "追加到已有报告",
  document: "核对文档更新",
  merge: "等待 PR 合并",
  build: "核对合并后的构建产物",
};
const phases = {
  pending: "等待中",
  ready: "可以开始",
  running: "执行中",
  blocked: "需处理",
  verified: "已核实",
};

export function PlanEditor({
  plan,
  set,
  sources,
  pendingSources = [],
}: {
  plan: Plan;
  set: (v: Plan) => void;
  sources: MailboxView["sources"];
  pendingSources?: NonNullable<GoalDraft["sourceRequests"]>;
}) {
  const tasks = useApp((s) => s.tasks?.tasks ?? undefined);
  const agents = useApp((s) => s.agents);
  const [docs, setDocs] = useState<DocEntry[]>([]);
  const needDocs = plan.steps.some((s) => s.kind === "document" || s.kind === "report");
  useEffect(() => {
    if (needDocs) void call((h) => h.docs()).then((d) => setDocs(d?.docs ?? []));
  }, [needDocs]);
  const update = (i: number, step: Step) =>
    set({ ...plan, steps: plan.steps.map((s, n) => (n === i ? step : s)) });
  // Slots have stable numbers. The editor only appends and removes the last slot.
  const [slots] = useState(() => Array.from({ length: 10 }, () => crypto.randomUUID()));
  const work = plan.steps.some((s) => s.kind === "work" || s.reviewer);
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">执行计划</h3>
        <span className="text-ink-muted text-sm">最终结果仍需你验收</span>
      </div>
      {plan.steps.map((s, i) => {
        const pick = (changes: Partial<Step>) => update(i, { ...s, ...changes });
        const choices =
          s.kind === "task"
            ? tasks?.map((t) => [t.id, t.title])
            : s.kind === "source" || s.kind === "contributions"
              ? [
                  ...sources.map((t) => [t.id, t.name] as [string, string]),
                  ...pendingSources.map(
                    (source, index) =>
                      [
                        `goal-source:${index}`,
                        `Create after confirmation: ${String(source.config?.repo ?? "GitHub")}`,
                      ] as [string, string],
                  ),
                ]
              : s.kind === "document" || s.kind === "report"
                ? docs.map((d) => [d.id, d.title])
                : undefined;
        return (
          <fieldset
            className="space-y-3 rounded-lg border border-line bg-canvas p-3"
            key={slots[i]}
          >
            <legend className="px-1 font-medium text-ink-muted text-sm">第 {i + 1} 步</legend>
            <div className="grid grid-cols-[minmax(135px,1fr)_2fr] gap-2">
              <select
                aria-label="步骤类型"
                className={inputClass}
                value={s.kind}
                onChange={(e) =>
                  update(i, {
                    kind: e.target.value as Step["kind"],
                    label: s.label,
                    after: s.after,
                  })
                }
              >
                {Object.entries(kinds).map(([k, t]) => (
                  <option key={k} value={k}>
                    {t}
                  </option>
                ))}
              </select>
              <input
                className={inputClass}
                aria-label="步骤名称"
                placeholder="要核实什么？"
                maxLength={120}
                required
                value={s.label}
                onChange={(e) => pick({ label: e.target.value })}
              />
            </div>
            {choices && (
              <select
                required
                aria-label="关联对象"
                className={inputClass}
                value={s.subject ?? ""}
                onChange={(e) => pick({ subject: e.target.value })}
              >
                <option value="">选择已有对象</option>
                {choices.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            )}
            {s.kind === "contributions" && (
              <label className="block text-sm">
                <input
                  type="checkbox"
                  checked={s.reviewer !== undefined}
                  onChange={(e) => {
                    const { reviewer: _reviewer, ...rest } = s;
                    update(i, e.target.checked ? { ...rest, reviewer: "pi" } : rest);
                  }}
                />{" "}
                由 Pi 自动审核新的外部 PR（只读，每个只审一次，新功能先问你）
              </label>
            )}
            {(s.kind === "merge" || s.kind === "build") && (
              <input
                className={inputClass}
                required
                type="url"
                aria-label="PR 链接"
                placeholder="https://github.com/owner/repo/pull/123"
                value={s.subject ?? ""}
                onChange={(e) => pick({ subject: e.target.value })}
              />
            )}
            {s.kind === "build" && (
              <div className="grid grid-cols-2 gap-2">
                <Field label="工作流名称（可选）">
                  <input
                    className={inputClass}
                    value={s.workflow ?? ""}
                    onChange={(e) => pick({ workflow: e.target.value })}
                    placeholder="例如 CI"
                  />
                </Field>
                <Field label="产物名称（可选）">
                  <input
                    className={inputClass}
                    value={s.artifact ?? ""}
                    onChange={(e) => pick({ artifact: e.target.value })}
                    placeholder="例如 windows-x64"
                  />
                </Field>
              </div>
            )}
            {s.kind === "work" && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="执行 Agent">
                    <select
                      required
                      className={inputClass}
                      value={s.agent ?? ""}
                      onChange={(e) => pick({ agent: e.target.value })}
                    >
                      <option value="">选择 Agent</option>
                      {agents
                        .filter(
                          (a) => a.state === "ready" && !["omp", "qwen", "zcode"].includes(a.id),
                        )
                        .map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                    </select>
                  </Field>
                  <Field label="工作位置">
                    <select
                      className={inputClass}
                      value={s.projectTask ?? ""}
                      onChange={(e) => {
                        const { projectTask, ...rest } = s;
                        update(i, e.target.value ? { ...rest, projectTask: e.target.value } : rest);
                      }}
                    >
                      <option value="">独立临时目录</option>
                      {tasks?.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.project} · {t.title}
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>
                <Field
                  label="允许执行的具体任务"
                  hint="主管只能派发你确认的指令，改变任务内容需要重新确认。"
                >
                  <textarea
                    required
                    rows={3}
                    className={inputClass}
                    maxLength={600}
                    value={s.instruction ?? ""}
                    onChange={(e) => pick({ instruction: e.target.value })}
                  />
                </Field>
              </>
            )}
            {i > 0 && (
              <div className="flex flex-wrap gap-3 text-sm">
                <span>等哪些步骤完成？</span>
                {plan.steps.slice(0, i).map((earlier, n) => (
                  <label key={slots[n]} title={earlier.label}>
                    <input
                      type="checkbox"
                      checked={s.after.includes(n + 1)}
                      onChange={(e) =>
                        pick({
                          after: e.target.checked
                            ? [...s.after, n + 1]
                            : s.after.filter((v) => v !== n + 1),
                        })
                      }
                    />{" "}
                    第 {n + 1} 步
                  </label>
                ))}
              </div>
            )}
          </fieldset>
        );
      })}
      <div className="flex gap-2">
        <Button
          disabled={plan.steps.length >= 10}
          onClick={() =>
            set({
              ...plan,
              steps: [
                ...plan.steps,
                { label: "", kind: "owner", after: plan.steps.length ? [plan.steps.length] : [] },
              ],
            })
          }
        >
          ＋ 添加步骤
        </Button>
        {plan.steps.length > 0 && (
          <Button variant="ghost" onClick={() => set({ ...plan, steps: plan.steps.slice(0, -1) })}>
            移除最后一步
          </Button>
        )}
      </div>
      {work && (
        <div className="space-y-2">
          <h3 className="font-semibold">自动执行上限</h3>
          <div className="grid grid-cols-2 gap-3">
            {(["reviews", "tasks", "parallel", "failures"] as const).map((key) => (
              <Field
                key={key}
                label={
                  {
                    reviews: "每天模型复查次数",
                    tasks: "每天新建任务数",
                    parallel: "同时运行任务数",
                    failures: "连续失败停止次数",
                  }[key]
                }
              >
                <input
                  className={inputClass}
                  type="number"
                  required
                  min={["reviews", "tasks"].includes(key) ? 0 : 1}
                  max={key === "failures" ? 2 : 3}
                  value={plan.limits[key]}
                  onChange={(e) =>
                    set({ ...plan, limits: { ...plan.limits, [key]: Number(e.target.value) } })
                  }
                />
              </Field>
            ))}
          </div>
          <Field
            label="每日 Token 硬上限（可选）"
            hint="Agent 不能保证合计用量时，设置硬上限会暂停付费动作。全局主动复查最多 10 次/天。"
          >
            <input
              type="number"
              min={1}
              max={100000000}
              className={inputClass}
              placeholder="仅按次数限制"
              value={plan.limits.maxTokens ?? ""}
              onChange={(e) => {
                const { maxTokens, ...limits } = plan.limits;
                set({
                  ...plan,
                  limits: e.target.value
                    ? { ...limits, maxTokens: Number(e.target.value) }
                    : limits,
                });
              }}
            />
          </Field>
        </div>
      )}
    </div>
  );
}

export function PlanProgress({ goal }: { goal: Goal }) {
  const { plan, progress: p } = goal;
  if (!p || !plan) return null;
  return (
    <div className="space-y-2">
      {goal.status !== "cancelled" && goal.status !== "paused" && (
        <p className="font-medium text-ink">{p.note}</p>
      )}
      <div className="flex justify-between">
        <b>执行计划</b>
        <span className="text-ink-muted">
          已核实 {p.results.filter((r) => r.state === "verified").length}/{plan.steps.length} 项
        </span>
      </div>
      {plan.steps.map((s, i) => {
        const r = p.results[i];
        if (!r) return null;
        const url = s.subject && (s.kind === "merge" || s.kind === "build") ? s.subject : undefined;
        return (
          <div
            key={`${s.label}:${s.kind}:${s.subject ?? ""}:${s.after.join(",")}`}
            className="rounded-md border border-line p-3"
          >
            <div className="flex items-start gap-2">
              <Badge
                tone={r.state === "verified" ? "green" : r.state === "blocked" ? "amber" : "gray"}
              >
                {r.waitingForOwner ? "等待本人" : phases[r.state]}
              </Badge>
              <span className="min-w-0 flex-1 break-words">{s.label}</span>
              <span className="text-ink-muted text-sm">{kinds[s.kind]}</span>
            </div>
            {s.after.length > 0 && (
              <p className="text-ink-muted text-sm">依赖第 {s.after.join("、")} 步</p>
            )}
            {url && (
              <a className="text-accent-text" href={url} target="_blank" rel="noreferrer">
                {url}
              </a>
            )}
            {s.instruction && (
              <p className="break-words text-ink-muted">
                {s.agent} · {s.instruction}
              </p>
            )}
            {r.evidence && <p className="mt-1 break-words text-sm">{r.evidence}</p>}
            {r.at && <p className="text-ink-muted text-sm">{new Date(r.at).toLocaleString()}</p>}
          </div>
        );
      })}
      <details>
        <summary className="cursor-pointer text-ink-muted">跟进记录和使用量</summary>
        <p>
          {p.day} · 主动复查 {p.reviews}/{plan.limits.reviews} · 新建任务 {p.tasks}/
          {plan.limits.tasks} · 复查使用 {p.tokens} tokens
        </p>
        {p.log.map((row) => (
          <p key={row.at + row.text} className="mt-1 text-sm">
            {new Date(row.at).toLocaleString()}　{row.text}
          </p>
        ))}
      </details>
    </div>
  );
}
