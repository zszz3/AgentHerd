// Tab 2 (行动记录): Trace-Inspector master-detail view of every Herder turn & system incident,
// with search, trigger/problem filtering, step waterfall, full JSON viewing, and jump to context tree.

import type {
  HerderActivityStep,
  HerderActivityTurn,
  HerderActivityView,
  HerderIncident,
} from "@agentherd/host/api";
import { AlertTriangle, ChevronDown, ChevronRight, History, Maximize2, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { hhmm } from "../../components/labels";
import { Badge, EmptyState, Group } from "../../components/ui";
import type { HerderModalState } from "./types";

const TRIGGERS: Record<HerderActivityTurn["trigger"], string> = {
  owner: "你说",
  answer: "你选了",
  task: "任务结果",
  scheduled: "定时",
  intake: "新活",
  notice: "收到通知",
  other: "其他",
};

const TOOLS: Record<string, string> = {
  session_start: "开任务",
  session_prompt: "给任务发消息",
  session_list: "看任务列表",
  session_cancel: "打断任务",
  session_end: "结束任务",
  task_read: "看任务的回复",
  task_search: "找以前的任务",
  project_find: "找项目",
  ask: "问你",
  notify: "通知你",
  memory: "改记忆",
  memory_search: "查记忆",
  decisions_list: "看定了的事",
  mailbox_add: "往信箱加来源",
  mailbox_change: "改信箱来源",
  mailbox_remove: "删信箱来源",
  mailbox_list: "看信箱来源",
  mailbox_try: "试看一次来源",
  letters_file: "分拣信",
  schedule_add: "建定时任务",
  schedule_change: "改定时任务",
  schedule_remove: "删定时任务",
  mail_watch: "盯邮件",
  mail_unwatch: "不再盯邮件",
  intake_watch: "盯新活",
  intake_unwatch: "不再盯新活",
  social_watch: "改平台提醒",
  notice_level: "改消息去处",
  style_set: "换说话风格",
  feed_read: "看资讯",
  stock_quote: "查行情",
  fund_holdings: "查基金持仓",
  tool_search: "找工具",
  tool_show: "看工具说明",
  tool_call: "用工具",
  connection_open: "开连接",
  relay_start: "开始转发",
  relay_end: "结束转发",
  compress: "折叠旧对话",
  decompress: "展开旧对话",
  search_context: "翻旧对话",
  acp_status: "看对话长度",
};

const KEY_ARGS = ["text", "question", "project", "query", "task", "name", "about", "kind"];

function keyArg(step: HerderActivityStep): string {
  for (const k of KEY_ARGS) {
    const v = step.args[k];
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return "";
}

function incidentText(i: HerderIncident): { text: string; bad: boolean } {
  const d = i.data;
  const s = (k: string) => (typeof d[k] === "string" ? (d[k] as string) : "");
  switch (i.kind) {
    case "herder.error":
      return { text: `出错，这一轮没做完：${s("message")}`, bad: true };
    case "herder.retry":
      return { text: `模型出错，稍后重试：${s("message")}`, bad: false };
    case "herder.model-switched":
      return { text: `换了模型：${s("from")} → ${s("to")}（${s("why")}）`, bad: false };
    case "herder.guard":
      return { text: `被安全名单拦下：${s("reason")}`, bad: true };
    case "herder.reply.markup":
      return { text: "模型把工具调用写成了文字，没有发给你", bad: true };
    case "herder.context.overflow":
    case "herder.context.forced-fold":
    case "herder.context.compress":
      return { text: "对话太长，折叠了一部分旧对话", bad: false };
    case "herder.context.error":
    case "herder.context.full":
      return { text: `整理对话出错：${s("message")}`, bad: true };
    case "herder.pending.resumed":
      return { text: "重启后，接着处理重启前没做完的消息", bad: false };
    case "herder.pending.dropped":
      return { text: "重启前的一条消息放太久了（超过一天），没有再处理", bad: true };
    case "herder.pending.quiet":
      return { text: "重启前的消息已经处理过，这次没再说话", bad: false };
    default:
      return { text: i.kind, bad: false };
  }
}

type ActivityFilter = "all" | "owner" | "scheduled" | "task" | "problems";

type Entry =
  | { id: string; at: string; kind: "turn"; turn: HerderActivityTurn }
  | { id: string; at: string; kind: "incident"; incident: HerderIncident };

function dayLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function HerderActivityWorkspace({
  view,
  onJumpRound,
  onOpenModal,
}: {
  view: HerderActivityView | undefined;
  onJumpRound: (seq: number) => void;
  onOpenModal: (modal: HerderModalState) => void;
}) {
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [openSteps, setOpenSteps] = useState<Set<string>>(() => new Set());

  const allEntries = useMemo<Entry[]>(() => {
    if (view === undefined) return [];
    const list: Entry[] = [
      ...view.turns.map((turn, i) => ({
        id: `t:${turn.at}:${turn.seq ?? i}`,
        at: turn.at,
        kind: "turn" as const,
        turn,
      })),
      ...view.incidents.map((incident, i) => ({
        id: `i:${incident.at}:${incident.kind}:${i}`,
        at: incident.at,
        kind: "incident" as const,
        incident,
      })),
    ];
    return list.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  }, [view]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allEntries.filter((e) => {
      if (filter === "problems") {
        const isProb =
          e.kind === "incident"
            ? incidentText(e.incident).bad || e.incident.kind === "herder.retry"
            : e.turn.steps.some((s) => s.error);
        if (!isProb) return false;
      } else if (filter === "owner") {
        if (e.kind !== "turn" || (e.turn.trigger !== "owner" && e.turn.trigger !== "answer")) {
          return false;
        }
      } else if (filter !== "all") {
        if (e.kind !== "turn" || e.turn.trigger !== filter) return false;
      }
      if (q !== "") {
        const hay =
          e.kind === "turn"
            ? `${e.turn.text} ${e.turn.reply} ${e.turn.events.join(" ")} ${e.turn.steps
                .map((s) => `${s.tool} ${TOOLS[s.tool] ?? ""} ${keyArg(s)}`)
                .join(" ")}`
            : `${incidentText(e.incident).text} ${e.incident.kind}`;
        if (!hay.toLowerCase().includes(q)) return false;
      }
      return true;
    });
  }, [allEntries, filter, query]);

  const selected = useMemo(
    () => filtered.find((e) => e.id === selectedId) ?? filtered[0],
    [filtered, selectedId],
  );

  // Auto-expand error steps whenever a turn is selected.
  useEffect(() => {
    if (selected === undefined || selected.kind !== "turn") return;
    const errs = selected.turn.steps
      .map((s, idx) => (s.error ? `${selected.id}:${idx}` : undefined))
      .filter((x): x is string => x !== undefined);
    if (errs.length > 0) {
      setOpenSteps((prev) => new Set([...prev, ...errs]));
    }
  }, [selected]);

  const days = useMemo(() => {
    const out: { day: string; items: Entry[] }[] = [];
    for (const e of filtered) {
      const day = dayLabel(e.at);
      const last = out.at(-1);
      if (last?.day === day) last.items.push(e);
      else out.push({ day, items: [e] });
    }
    return out;
  }, [filtered]);

  if (view === undefined) {
    return (
      <div className="flex flex-1 items-center justify-center text-ink-muted text-sm">
        正在读取行动记录…
      </div>
    );
  }

  if (view.turns.length === 0 && view.incidents.length === 0) {
    return (
      <div className="p-6">
        <Group>
          <EmptyState
            icon={<History size={18} />}
            title="还没有记录"
            text="在飞书或桌宠里跟主管说句话，它的每一步都会记在这里。"
          />
        </Group>
      </div>
    );
  }

  const toggleAllSteps = (entryId: string, count: number) => {
    const keys = Array.from({ length: count }, (_, i) => `${entryId}:${i}`);
    const allOpen = keys.every((k) => openSteps.has(k));
    setOpenSteps((prev) => {
      const next = new Set(prev);
      for (const k of keys) {
        if (allOpen) next.delete(k);
        else next.add(k);
      }
      return next;
    });
  };

  return (
    <div className="flex flex-col">
      {/* Filter toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-line border-b bg-canvas px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search
              size={13}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-dim"
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索对话内容、工具名（如 compress / mailbox）…"
              className="h-7 w-64 rounded-lg border border-line bg-surface pr-3 pl-8 text-ink text-xs placeholder:text-ink-placeholder focus:border-line-focus focus:outline-none"
            />
          </div>
          <div className="inline-flex rounded-lg border border-line bg-surface p-0.5 text-xs">
            {(
              [
                { id: "all", label: "全部" },
                { id: "owner", label: "你说" },
                { id: "scheduled", label: "定时" },
                { id: "task", label: "任务结果" },
                { id: "problems", label: "出错 / 异常" },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilter(f.id)}
                className={`rounded-md px-2.5 py-1 transition-colors ${
                  filter === f.id
                    ? "bg-invert font-medium text-on-invert"
                    : "text-ink-muted hover:text-ink"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
        <span className="text-ink-muted text-xs tabular-nums">
          {view.total > view.turns.length
            ? `最近 ${view.turns.length} 轮，一共 ${view.total} 轮`
            : `一共 ${view.total} 轮`}
        </span>
      </div>

      {/* Master-Detail Split */}
      <div className="flex h-[max(540px,calc(100vh-116px))] overflow-hidden">
        {/* Left timeline */}
        <div className="w-[42%] min-w-[270px] shrink-0 overflow-y-auto border-line border-r bg-surface/40">
          {days.length === 0 ? (
            <div className="p-8 text-center text-ink-muted text-sm">没有符合条件的记录</div>
          ) : (
            days.map(({ day, items }) => (
              <div key={day}>
                <div className="sticky top-0 z-10 border-line border-b bg-surface px-4 py-1.5 font-medium text-ink-muted text-xs">
                  {day}
                </div>
                <div className="divide-y divide-line">
                  {items.map((e) => {
                    const active = selected?.id === e.id;
                    const cls = active
                      ? "bg-accent-soft shadow-[inset_2px_0_0_var(--ah-accent)]"
                      : "hover:bg-hover";
                    if (e.kind === "incident") {
                      const { text, bad } = incidentText(e.incident);
                      return (
                        <button
                          key={e.id}
                          type="button"
                          onClick={() => setSelectedId(e.id)}
                          className={`flex w-full items-start gap-2.5 px-4 py-2.5 text-left text-xs transition-colors ${cls}`}
                        >
                          <AlertTriangle
                            size={14}
                            className={`mt-0.5 shrink-0 ${bad ? "text-danger-text" : "text-warning-text"}`}
                          />
                          <div className="min-w-0 flex-1">
                            <div
                              className={`truncate font-medium ${bad ? "text-danger-text" : "text-ink"}`}
                            >
                              {text}
                            </div>
                            <div className="mt-0.5 text-ink-dim tabular-nums">
                              {hhmm(e.at)} · {e.incident.kind}
                            </div>
                          </div>
                        </button>
                      );
                    }
                    const t = e.turn;
                    const failed = t.steps.filter((s) => s.error).length;
                    const asked = t.steps.some((s) => s.tool === "ask");
                    const silent = t.reply === "";
                    const summary = t.text === "" ? (t.events[0] ?? "（无正文）") : t.text;
                    return (
                      <button
                        key={e.id}
                        type="button"
                        onClick={() => setSelectedId(e.id)}
                        className={`flex w-full flex-col gap-1 px-4 py-2.5 text-left text-xs transition-colors ${cls}`}
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="shrink-0 font-mono text-ink-muted tabular-nums">
                            {hhmm(t.at)}
                          </span>
                          <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.2 text-accent-text">
                            {TRIGGERS[t.trigger]}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-medium text-ink">
                            {summary}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-ink-muted">
                          {t.steps.length > 0 && <span>{t.steps.length} 步调用</span>}
                          {failed > 0 && <Badge tone="red">{failed} 步失败</Badge>}
                          {t.resumed && <Badge tone="blue">重启前的</Badge>}
                          {silent && !asked && <Badge>没说话</Badge>}
                          {t.model !== undefined && (
                            <span className="ml-auto truncate font-mono text-ink-dim">
                              {t.model}
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Right execution detail */}
        <div className="min-w-0 flex-1 overflow-y-auto bg-canvas p-5">
          {selected === undefined ? (
            <div className="p-8 text-center text-ink-muted text-sm">
              点选左侧任意一轮查看详细步骤
            </div>
          ) : selected.kind === "incident" ? (
            (() => {
              const { text, bad } = incidentText(selected.incident);
              const rawJson = JSON.stringify(selected.incident.data, null, 2);
              return (
                <div className="mx-auto flex max-w-[680px] flex-col gap-4">
                  <div
                    className={`rounded-card border bg-surface p-4 ${
                      bad ? "border-danger/50" : "border-warning/50"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <Badge tone={bad ? "red" : "amber"}>{selected.incident.kind}</Badge>
                      <span className="font-mono text-ink-muted tabular-nums">
                        {dayLabel(selected.at)} · {hhmm(selected.at)}
                      </span>
                    </div>
                    <h3 className="mt-2 font-semibold text-base text-ink">{text}</h3>
                    <pre className="selectable mt-3 overflow-auto rounded-lg border border-line bg-canvas p-3 font-mono text-ink-2 text-xs">
                      {rawJson}
                    </pre>
                  </div>
                </div>
              );
            })()
          ) : (
            (() => {
              const t = selected.turn;
              const asked = t.steps.some((s) => s.tool === "ask");
              const replyText = t.quiet
                ? "（决定不说话）"
                : t.reply !== ""
                  ? t.reply
                  : asked
                    ? "（用选项卡问了你）"
                    : "（没有回话）";
              return (
                <div className="mx-auto flex max-w-[680px] flex-col gap-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <Badge tone="blue">{TRIGGERS[t.trigger]}</Badge>
                        <span className="font-mono text-ink-muted tabular-nums">
                          {dayLabel(t.at)} {hhmm(t.at)}
                          {t.model === undefined ? "" : ` · ${t.model}`}
                        </span>
                        {t.resumed && <Badge tone="blue">重启前的</Badge>}
                      </div>
                      <h3 className="mt-1.5 font-semibold text-base text-ink">
                        {t.text === "" ? (t.events[0] ?? "（无输入文字）") : t.text}
                      </h3>
                      {t.question !== undefined && (
                        <p className="mt-1 text-ink-muted text-sm">回答的问题：{t.question}</p>
                      )}
                    </div>
                    {t.seq !== undefined && (
                      <button
                        type="button"
                        onClick={() => onJumpRound(t.seq as number)}
                        className="shrink-0 rounded-lg border border-line bg-surface px-3 py-1.5 font-medium text-accent-text text-xs hover:bg-hover"
                      >
                        在上下文树中定位这轮 →
                      </button>
                    )}
                  </div>

                  {t.events.length > 0 && (
                    <div className="rounded-lg border border-line bg-surface p-3 text-xs">
                      <div className="mb-1.5 font-semibold text-ink-muted">一起收到的通知</div>
                      <ul className="flex flex-col gap-1 text-ink-2">
                        {t.events.map((ev) => (
                          <li key={ev} className="whitespace-pre-wrap">
                            • {ev}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {t.steps.length > 0 && (
                    <div className="flex flex-col gap-2">
                      <div className="flex items-center justify-between text-ink-muted text-xs">
                        <span className="font-semibold">
                          执行步骤（{t.steps.length} 步 · 点击展开参数与返回）
                        </span>
                        <button
                          type="button"
                          onClick={() => toggleAllSteps(selected.id, t.steps.length)}
                          className="rounded border border-line bg-surface px-2 py-0.5 hover:bg-hover hover:text-ink"
                        >
                          全部展开 / 收起
                        </button>
                      </div>

                      {t.steps.map((s, idx) => {
                        const sk = `${selected.id}:${idx}`;
                        const open = openSteps.has(sk);
                        const label = TOOLS[s.tool] ?? s.tool;
                        const arg = keyArg(s);
                        const argsJson = JSON.stringify(s.args, null, 2);
                        const fullPayload = `// ${s.tool}${s.ms !== undefined ? ` (${s.ms}ms)` : ""}\n// 参数\n${argsJson}\n\n// 返回结果\n${s.result === "" ? "（没有结果）" : s.result}`;
                        return (
                          <div
                            // biome-ignore lint/suspicious/noArrayIndexKey: steps are append-only per turn
                            key={idx}
                            className={`overflow-hidden rounded-lg border bg-surface text-xs ${
                              s.error ? "border-danger/50" : "border-line"
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() =>
                                setOpenSteps((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(sk)) next.delete(sk);
                                  else next.add(sk);
                                  return next;
                                })
                              }
                              className="flex w-full items-center gap-2 px-3 py-2.5 text-left hover:bg-hover"
                            >
                              <span
                                className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-semibold ${
                                  s.error
                                    ? "bg-danger-soft text-danger-text"
                                    : "bg-success-soft text-success-text"
                                }`}
                              >
                                {s.error ? "✗" : idx + 1}
                              </span>
                              <span className="shrink-0 font-semibold text-ink">{label}</span>
                              <span className="shrink-0 rounded bg-control-hover px-1.5 py-0.2 font-mono text-ink-muted">
                                {s.tool}
                              </span>
                              {arg !== "" && (
                                <span className="min-w-0 flex-1 truncate text-ink-muted">
                                  {arg}
                                </span>
                              )}
                              {s.ms !== undefined && (
                                <span className="shrink-0 font-mono text-ink-dim tabular-nums">
                                  {s.ms}ms
                                </span>
                              )}
                              <span className="shrink-0 text-ink-muted">
                                {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                              </span>
                            </button>
                            {open && (
                              <div className="flex flex-col gap-2 border-line border-t bg-canvas p-3">
                                <div className="flex items-center justify-between text-ink-muted">
                                  <span>调用参数</span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onOpenModal({
                                        kind: "text",
                                        title: `步骤 ${idx + 1} · ${label} (${s.tool})`,
                                        subtitle: s.ms !== undefined ? `耗时 ${s.ms}ms` : undefined,
                                        text: fullPayload,
                                        mono: true,
                                      })
                                    }
                                    className="inline-flex items-center gap-1 font-medium text-accent-text hover:underline"
                                  >
                                    <span>查看完整 JSON</span>
                                    <Maximize2 size={11} />
                                  </button>
                                </div>
                                <pre className="selectable max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md border border-line bg-surface p-2.5 font-mono text-ink-2">
                                  {argsJson}
                                </pre>
                                <div>
                                  <div
                                    className={`mb-1 ${s.error ? "font-medium text-danger-text" : "text-ink-muted"}`}
                                  >
                                    {s.error ? "错误返回" : "返回结果"}
                                  </div>
                                  <pre
                                    className={`selectable max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-md border p-2.5 font-mono ${
                                      s.error
                                        ? "border-danger/40 bg-danger-soft text-danger-text"
                                        : "border-line bg-surface text-ink-2"
                                    }`}
                                  >
                                    {s.result === "" ? "（没有结果）" : s.result}
                                  </pre>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <div className="rounded-lg border border-line bg-surface p-3.5 text-sm">
                    <div className="mb-1.5 flex items-center justify-between text-ink-muted text-xs">
                      <span className="font-semibold">
                        回你的话{t.model === undefined ? "" : ` · ${t.model}`}
                      </span>
                      {t.reply !== "" && (
                        <button
                          type="button"
                          onClick={() =>
                            onOpenModal({
                              kind: "text",
                              title: `主管回复 · ${dayLabel(t.at)} ${hhmm(t.at)}`,
                              subtitle: t.model,
                              text: t.reply,
                            })
                          }
                          className="inline-flex items-center gap-1 font-medium text-accent-text hover:underline"
                        >
                          <span>查看全文</span>
                          <Maximize2 size={11} />
                        </button>
                      )}
                    </div>
                    <div
                      className={`selectable whitespace-pre-wrap leading-relaxed ${
                        t.reply === "" ? "italic text-ink-muted" : "text-ink"
                      }`}
                    >
                      {replyText}
                    </div>
                  </div>
                </div>
              );
            })()
          )}
        </div>
      </div>
    </div>
  );
}
