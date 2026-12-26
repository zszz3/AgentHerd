import type { Goal, GoalChange, GoalDraft, MailboxView } from "@agentherd/host/api";
import { CalendarClock, ChevronDown, Plus, Target } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge, Button, Field, Group, inputClass } from "../components/ui";
import { call, useApp } from "../store";
import { PlanEditor, PlanProgress } from "./GoalPlan";

const modes = { delivery: "交付后结束", ongoing: "持续关注", recurring: "定期交付" };
const states = {
  waiting: "等你核对",
  active: "跟进中",
  paused: "已暂停",
  completed: "已完成",
  cancelled: "已取消",
};
const actions = { pause: "暂停跟进", resume: "恢复跟进", cancel: "取消目标", check: "立即复查" };
const receipts = {
  queued: "等待发送",
  sending: "发送中",
  accepted: "已送到确认入口",
  uncertain: "送达情况不明",
  failed: "未送达",
  cancelled: "提醒已取消",
};

function localTomorrow() {
  const t = new Date();
  t.setDate(t.getDate() + 1);
  t.setSeconds(0, 0);
  return new Date(t.getTime() - t.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
const date = (s: string) =>
  new Date(s).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function localTime(value: string) {
  const d = new Date(value);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function GoalForm({ close, original }: { close: () => void; original: Goal | undefined }) {
  const [request, setRequest] = useState(original?.request ?? "");
  const [editing, setEditing] = useState(!!original);
  const [suggested, setSuggested] = useState<GoalDraft | undefined>(original);
  const [sourceRequests, setSourceRequests] = useState<NonNullable<GoalDraft["sourceRequests"]>>(
    original?.sourceRequests ?? [],
  );
  const [plan, setPlan] = useState<NonNullable<GoalDraft["plan"]>>(
    original?.plan ?? { steps: [], limits: { reviews: 3, tasks: 3, parallel: 1, failures: 2 } },
  );
  async function suggest() {
    setBusy(true);
    const result = await call((h) => h.suggestGoal(request.trim(), []));
    setBusy(false);
    if (result?.plan) {
      setSuggested(result);
      setSourceRequests(result.sourceRequests ?? []);
      setKind(result.kind);
      setPlan(result.plan);
      setEditing(true);
    }
  }
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<GoalDraft["kind"]>(original?.kind ?? "delivery");
  const [sources, setSources] = useState<MailboxView["sources"]>([]);
  useEffect(() => {
    void call((h) => h.mailbox()).then((m) => {
      if (m) setSources(m.sources);
    });
  }, []);
  const [tomorrow] = useState(localTomorrow);
  async function submit(form: HTMLFormElement) {
    if (!editing) {
      setEditing(true);
      return;
    }
    const f = new FormData(form);
    const val = (key: string) => String(f.get(key) ?? "").trim();
    const nextAt = new Date(val("due")).toISOString();
    const until = val("until") ? new Date(val("until")).toISOString() : undefined;
    if (until && until < nextAt) {
      useApp.getState().toast("最后一次核对不能早于下次复查");
      return;
    }
    const draft: GoalDraft = {
      title: val("title"),
      request: request.trim(),
      proof: val("proof"),
      kind,
      nextAt,
      ...(kind === "delivery" ? {} : { intervalDays: Number(val("days")) }),
      ...(until ? { until } : {}),
      links: [],
      ...(sourceRequests.length ? { sourceRequests } : {}),
      ...(plan.steps.length ? { plan } : {}),
      ...(original ? { replaces: { id: original.id, revision: original.revision } } : {}),
    };
    setBusy(true);
    const sent = await call(async (h) => {
      await h.proposeGoal(draft);
      return true;
    });
    setBusy(false);
    if (sent) {
      close();
      useApp.getState().toast("目标确认卡已发到桌宠或已绑定的聊天", "info");
    }
  }
  return (
    <Group>
      <form
        className="space-y-4 p-5"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(e.currentTarget);
        }}
      >
        <Field label="哪件事需要持续跟进？">
          <textarea
            className={inputClass}
            required
            maxLength={600}
            rows={3}
            placeholder="例如，跟进 Windows 和 macOS 安装包，等我在两台电脑上试装通过。"
            disabled={busy}
            value={request}
            onChange={(e) => setRequest(e.target.value)}
          />
        </Field>
        {editing && (
          <>
            {sourceRequests.length > 0 && (
              <div className="rounded-lg border border-line bg-canvas p-3 text-sm text-ink-muted">
                确认后自动创建并绑定 GitHub 信箱监听：
                {sourceRequests.map((source) => String(source.config?.repo)).join("、")}
              </div>
            )}
            <details className="rounded-lg border border-line p-3">
              <summary className="cursor-pointer font-medium">查看并调整执行细节</summary>
              <div className="mt-3 space-y-4">
                <Field label="目标名称">
                  <input
                    className={inputClass}
                    name="title"
                    required
                    maxLength={80}
                    defaultValue={
                      suggested?.title ??
                      request
                        .trim()
                        .split(/[。\n]/)[0]
                        ?.slice(0, 50)
                    }
                  />
                </Field>
                <Field label="需要你核对什么？">
                  <input
                    className={inputClass}
                    name="proof"
                    defaultValue={suggested?.proof}
                    required
                    maxLength={300}
                    placeholder="例如，两个最新安装包都能在干净的电脑上启动"
                  />
                </Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="跟进方式">
                    <select
                      className={inputClass}
                      value={kind}
                      onChange={(e) => setKind(e.target.value as GoalDraft["kind"])}
                    >
                      {Object.entries(modes).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="下次复查">
                    <input
                      className={inputClass}
                      name="due"
                      type="datetime-local"
                      required
                      defaultValue={suggested ? localTime(suggested.nextAt) : tomorrow}
                    />
                  </Field>
                  {kind !== "delivery" && (
                    <>
                      <Field label="每隔几天复查">
                        <input
                          className={inputClass}
                          name="days"
                          type="number"
                          min="1"
                          max="365"
                          required
                          defaultValue={suggested?.intervalDays ?? 7}
                        />
                      </Field>
                      <Field label="最后一次核对（可选）">
                        <input
                          className={inputClass}
                          name="until"
                          type="datetime-local"
                          defaultValue={suggested?.until ? localTime(suggested.until) : ""}
                        />
                      </Field>
                    </>
                  )}
                </div>
                <PlanEditor
                  plan={plan}
                  set={setPlan}
                  sources={sources}
                  pendingSources={sourceRequests}
                />
                <p className="text-ink-muted text-sm">
                  {original
                    ? "替换后会重新核对步骤，保留历史成果。已有任务不会自动停止。"
                    : "确认前不会启动。发布、推送和新增权限仍需单独授权。"}
                </p>
              </div>
            </details>
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={close}>
            取消
          </Button>
          {!editing && (
            <Button disabled={!request.trim() || busy} onClick={() => void suggest()}>
              {busy ? "主管正在规划…" : "让主管规划"}
            </Button>
          )}
          <Button type="submit" variant="primary" disabled={busy || !request.trim()}>
            {editing ? "发给我确认" : "填写跟进安排"}
          </Button>
        </div>
      </form>
    </Group>
  );
}

export function needsGoalDecision(g: Goal) {
  return (
    g.status === "waiting" ||
    (g.status === "active" && g.progress?.results.some((r) => r.waitingForOwner) === true)
  );
}

function Entry({ goal: g, edit }: { goal: Goal; edit: () => void }) {
  const [busy, setBusy] = useState(false);
  const tasks = useApp((s) => s.tasks?.tasks);
  const [open, setOpen] = useState(needsGoalDecision(g));
  const live = g.status !== "completed" && g.status !== "cancelled";
  async function change(action: GoalChange) {
    setBusy(true);
    const sent = await call(async (h) => {
      await h.changeGoal(g.id, g.revision, action);
      return true;
    });
    setBusy(false);
    if (sent) useApp.getState().toast("确认请求已发出，请在桌宠或已绑定的聊天中处理", "info");
  }
  const options: GoalChange[] =
    g.status === "paused" ? ["resume", "cancel"] : ["check", "pause", "cancel"];
  return (
    <Group>
      <button
        className="flex w-full items-center gap-3 p-4 text-left hover:bg-hover"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Target size={20} className="shrink-0 text-ink-muted" />
        <span className="min-w-0 flex-1">
          <strong className="block truncate text-ink">{g.title}</strong>
          <span className="mt-1 flex items-center gap-1 text-ink-muted text-sm">
            <CalendarClock size={14} />
            {g.status === "active"
              ? `下次复查 ${date(g.nextAt)}`
              : g.delivery
                ? receipts[g.delivery]
                : date(g.updatedAt)}
          </span>
        </span>
        <Badge tone={needsGoalDecision(g) ? "amber" : live ? "blue" : "gray"}>
          {g.status === "active" && needsGoalDecision(g) ? "任务等你处理" : states[g.status]}
        </Badge>
        <ChevronDown size={15} className={open ? "rotate-180" : ""} />
      </button>
      {open && (
        <div className="space-y-3 p-4 text-ink-2 text-md">
          <p className="break-words whitespace-pre-wrap">{g.request}</p>
          <div className="rounded-lg bg-canvas p-3">
            <b>{g.status === "waiting" ? "等你核对" : "核对条件"}</b>
            <p className="mt-1 break-words">{g.proof}</p>
          </div>
          <p>
            {modes[g.kind]}
            {g.intervalDays && ` · 每 ${g.intervalDays} 天 · 第 ${g.period} 次`}
            {g.until && ` · 截至 ${date(g.until)}`}
          </p>
          <PlanProgress goal={g} />
          <Button size="sm" onClick={edit}>
            {live ? "调整计划" : "重新打开"}
          </Button>
          {g.links.map((l) => (
            <p key={l.kind + l.id} className="text-ink-muted">
              {l.kind === "task"
                ? `关联任务 · ${tasks?.find((t) => t.id === l.id)?.title ?? l.id}`
                : `信箱来源 · ${l.id}`}
            </p>
          ))}
          {g.lastEvidence && (
            <div>
              <b>上次本人核实 · {date(g.lastEvidence.at)}</b>
              {g.lastEvidence.facts.map((t) => (
                <p className="break-words" key={t}>
                  {t}
                </p>
              ))}
            </div>
          )}
          {live && (
            <div className="flex flex-wrap gap-2">
              {options.map((k) => (
                <Button
                  key={k}
                  disabled={busy}
                  variant={k === "cancel" ? "ghost" : "secondary"}
                  onClick={() => void change(k)}
                >
                  {actions[k]}
                </Button>
              ))}
            </div>
          )}
        </div>
      )}
    </Group>
  );
}

export function GoalsPage() {
  const goals = useApp((s) => s.goals);
  const [adding, setAdding] = useState<Goal | true | false>(false);
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between pb-1">
        <span className="text-ink-muted text-md">
          {goals.length
            ? `${goals.filter(needsGoalDecision).length} 项等你处理`
            : "从一句话开始，确认后才会跟进。"}
        </span>
        {!adding && (
          <Button variant="primary" onClick={() => setAdding(true)}>
            <Plus size={15} />
            新建目标
          </Button>
        )}
      </div>
      {adding && (
        <GoalForm
          key={adding === true ? "new" : adding.id}
          original={adding === true ? undefined : adding}
          close={() => setAdding(false)}
        />
      )}
      {!goals.length && !adding && (
        <div className="my-12 text-center">
          <Target className="mx-auto mb-3 text-ink-muted" size={32} />
          <h2 className="font-semibold text-ink">想让主管持续跟进什么？</h2>
          <p className="mt-2 text-ink-muted text-md">
            可以跟进一次发版，也可以每周核对一份调研报告。
          </p>
        </div>
      )}
      {goals.map((g) => (
        <Entry
          key={g.id}
          goal={g}
          edit={() => {
            setAdding(g);
            requestAnimationFrame(() =>
              document.querySelector("main form")?.scrollIntoView({ block: "start" }),
            );
          }}
        />
      ))}
    </div>
  );
}
