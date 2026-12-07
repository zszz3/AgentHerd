// Add / edit source modal for 信箱 (ADR 0099, 0100): supports all 7 external source kinds plus
// timers, live 先试一次 preview, smart diff patching (startsOver notice), and inline-confirm delete.

import type {
  Letter,
  MailboxActChoice,
  MailboxDraft,
  MailboxKind,
  MailboxSourceView,
  MailboxView,
  ScheduleWhen,
  SocialPlatform,
} from "@agentherd/host/api";
import { FlaskConical } from "lucide-react";
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { Button, Field, inputClass, Segmented } from "../../components/ui";
import {
  ACT_CHOICES,
  draftOf,
  draftProblem,
  editPatch,
  everyText,
  KIND_HINTS,
  KIND_LABELS,
  KIND_ORDER,
  PLATFORM_LABELS,
  startsOver,
  suggestedName,
} from "../../mailbox";
import { momentText } from "../../schedule-text";
import { call, useApp } from "../../store";
import { KIND_ICONS } from "./types";

const DAY_NAMES = ["一", "二", "三", "四", "五", "六", "日"];

function tomorrow(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function firstRunText(letter: Letter | undefined): string {
  const next = /next (\S+)$/.exec(letter?.body ?? "")?.[1];
  return next === undefined ? "时间没问题" : `时间没问题，第一次在 ${momentText(next)}`;
}

function initialDraft(kind: MailboxKind): MailboxDraft {
  if (kind === "github") {
    return { kind, name: "", note: "", what: ["issues", "releases"], act: "sort" };
  }
  if (kind === "work") {
    return { kind, name: "", note: "", what: ["assigned"], act: "offer" };
  }
  if (kind === "social") {
    return { kind, name: "", note: "", platform: "xiaohongshu", act: "sort" };
  }
  if (kind === "timer") {
    return { kind, name: "", note: "", when: { kind: "daily", at: "09:00" } };
  }
  return { kind, name: "", note: "", act: "sort" };
}

function WhenEditor({
  when,
  onChange,
}: {
  when: ScheduleWhen;
  onChange: (when: ScheduleWhen) => void;
}) {
  const days = when.kind === "daily" ? (when.days ?? [1, 2, 3, 4, 5, 6, 7]) : [];
  const toggleDay = (d: number) => {
    if (when.kind !== "daily") return;
    const next = days.includes(d) ? days.filter((x) => x !== d) : [...days, d].sort();
    onChange({ kind: "daily", at: when.at, ...(next.length === 7 ? {} : { days: next }) });
  };
  const [date, clock] = when.kind === "once" ? when.at.split(" ") : ["", ""];
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-line bg-inset p-3.5">
      <Segmented
        label="什么时候"
        options={[
          { value: "daily", label: "每天定时" },
          { value: "every", label: "每隔几小时" },
          { value: "once", label: "只一次" },
        ]}
        value={when.kind}
        onChange={(kind) =>
          onChange(
            kind === "every"
              ? { kind: "every", hours: 3 }
              : kind === "once"
                ? { kind: "once", at: `${tomorrow()} 09:00` }
                : { kind: "daily", at: "09:00" },
          )
        }
      />
      {when.kind === "daily" && (
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <input
            className={`${inputClass} w-28`}
            type="time"
            aria-label="几点"
            value={when.at}
            onChange={(e) => onChange({ ...when, at: e.target.value })}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            {DAY_NAMES.map((name, i) => {
              const dayNum = i + 1;
              const on = days.includes(dayNum);
              return (
                <button
                  key={name}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggleDay(dayNum)}
                  className={`rounded-md border px-2 py-1 text-xs transition-colors ${
                    on
                      ? "border-accent bg-accent-soft font-medium text-accent-text"
                      : "border-line bg-control text-ink-muted hover:text-ink"
                  }`}
                >
                  周{name}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {when.kind === "every" && (
        <Field label="每隔几小时" hint="1 到 168 小时；从加上的时候开始算">
          <input
            className={`${inputClass} w-28`}
            type="number"
            min={1}
            max={168}
            value={when.hours}
            onChange={(e) => onChange({ kind: "every", hours: Number(e.target.value) })}
          />
        </Field>
      )}
      {when.kind === "once" && (
        <div className="flex items-center gap-3">
          <input
            className={`${inputClass} w-40`}
            type="date"
            aria-label="哪天"
            value={date}
            onChange={(e) => onChange({ kind: "once", at: `${e.target.value} ${clock}` })}
          />
          <input
            className={`${inputClass} w-28`}
            type="time"
            aria-label="几点"
            value={clock}
            onChange={(e) => onChange({ kind: "once", at: `${date} ${e.target.value}` })}
          />
        </div>
      )}
    </div>
  );
}

export function SourceDialog({
  view,
  source,
  initialKind = "github",
  onClose,
  onView,
  onDeleted,
}: {
  view: MailboxView;
  source?: MailboxSourceView;
  initialKind?: MailboxKind;
  onClose: () => void;
  onView: (v: MailboxView) => void;
  onDeleted?: () => void;
}) {
  const editing = source !== undefined;
  const [draft, setDraft] = useState<MailboxDraft>(() =>
    source === undefined ? initialDraft(initialKind) : draftOf(source),
  );
  const [named, setNamed] = useState(editing);
  const [busy, setBusy] = useState<"try" | "save" | "delete" | undefined>();
  const [tried, setTried] = useState<Letter[] | undefined>();
  const [confirmDelete, setConfirmDelete] = useState(false);

  const set = (patch: Partial<MailboxDraft>) => {
    setTried(undefined);
    setDraft((d) => {
      const next = { ...d, ...patch };
      return named ? next : { ...next, name: suggestedName(next) };
    });
  };

  const switchKind = (kind: MailboxKind) => {
    setTried(undefined);
    const base = initialDraft(kind);
    setDraft((d) => {
      const next: MailboxDraft = { ...base, note: d.note };
      return named ? { ...next, name: d.name } : { ...next, name: suggestedName(next) };
    });
  };

  const problem = draftProblem(draft, view);
  const every = view.every[draft.kind];
  const patch = source === undefined ? undefined : editPatch(source, draft);
  const unchanged = patch !== undefined && Object.keys(patch).length === 0;
  const over = patch !== undefined && source !== undefined && startsOver(patch, source.kind);
  const timer = draft.kind === "timer";
  const what = draft.what ?? [];

  const toggleWhat = (w: "issues" | "prs" | "releases" | "assigned" | "reviews") =>
    set({ what: what.includes(w) ? what.filter((x) => x !== w) : [...what, w] });

  const tryIt = async () => {
    setBusy("try");
    const letters = await call((h) => h.mailboxTry(draft));
    setBusy(undefined);
    if (letters !== undefined) setTried(letters);
  };

  const save = async () => {
    setBusy("save");
    const v =
      source === undefined || patch === undefined
        ? await call((h) => h.mailboxAdd(draft))
        : await call((h) => h.mailboxSet(source.id, patch));
    setBusy(undefined);
    if (v !== undefined) {
      onView(v);
      useApp
        .getState()
        .toast(
          editing ? `已保存「${draft.name.trim()}」` : `已添加「${draft.name.trim()}」`,
          "info",
        );
      onClose();
    }
  };

  const remove = async () => {
    if (source === undefined) return;
    setBusy("delete");
    const v = await call((h) => h.mailboxRemove(source.id));
    setBusy(undefined);
    if (v !== undefined) {
      onView(v);
      onDeleted?.();
      useApp.getState().toast(`已删除「${source.name}」`, "info");
      onClose();
    }
  };

  const KindIcon = KIND_ICONS[draft.kind];
  const chosenAct: MailboxActChoice = draft.act ?? (draft.kind === "work" ? "offer" : "sort");

  return (
    <Modal
      title={editing ? `修改「${source.name}」` : "添加信箱来源"}
      description={
        editing
          ? over
            ? "监控目标变了：保存后会重新记一遍现有内容，之后新来的才交给主管"
            : "改名字、给主管的话或多久看一次，不会重看旧信"
          : timer
            ? "到点把你写的话交给主管去做"
            : "代码按时去看，首次只记下已有内容，之后只有新变化才交给主管"
      }
      onClose={onClose}
      wide
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              disabled={problem !== undefined || busy !== undefined}
              onClick={() => void tryIt()}
            >
              <FlaskConical size={13} />
              {busy === "try" ? "在看…" : timer ? "看看什么时候跑" : "先试一次"}
            </Button>
            {editing &&
              (confirmDelete ? (
                <>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy !== undefined}
                    onClick={() => void remove()}
                  >
                    确认删除
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                    取消
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== undefined}
                  onClick={() => setConfirmDelete(true)}
                  className="text-danger-text hover:text-danger-text"
                >
                  删除来源
                </Button>
              ))}
          </div>

          <div className="flex items-center gap-2">
            {(problem !== undefined || unchanged) && (
              <span className="max-w-[200px] truncate text-ink-muted text-xs">
                {problem ?? "还没改什么"}
              </span>
            )}
            <Button size="sm" variant="ghost" onClick={onClose}>
              取消
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={problem !== undefined || busy !== undefined || unchanged}
              onClick={() => void save()}
            >
              {busy === "save"
                ? editing
                  ? "保存中…"
                  : "添加中…"
                : editing
                  ? "保存修改"
                  : "添加来源"}
            </Button>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        {editing ? (
          <div className="flex items-center gap-2 rounded-lg border border-line bg-inset px-3 py-2 text-ink-muted text-xs">
            <KindIcon size={13} className="shrink-0 text-accent-text" />
            <span className="font-medium text-ink">{KIND_LABELS[draft.kind]}</span>
            <span className="truncate">· {KIND_HINTS[draft.kind]}</span>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="grid grid-cols-4 gap-1.5">
              {KIND_ORDER.map((k) => {
                const Icon = KIND_ICONS[k];
                const active = draft.kind === k;
                return (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={active}
                    className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors ${
                      active
                        ? "border-accent bg-accent-soft font-medium text-accent-text"
                        : "border-line bg-inset text-ink-2 hover:bg-control-hover hover:text-ink"
                    }`}
                    onClick={() => switchKind(k)}
                  >
                    <Icon size={13} className="shrink-0" />
                    <span className="truncate">{KIND_LABELS[k]}</span>
                  </button>
                );
              })}
            </div>
            <p className="text-ink-muted text-xs">{KIND_HINTS[draft.kind]}</p>
          </div>
        )}

        {draft.kind === "github" && (
          <>
            <Field label="仓库" hint="owner/name，或者仓库的网址">
              <input
                className={inputClass}
                placeholder="openai/codex"
                value={draft.repo ?? ""}
                onChange={(e) => set({ repo: e.target.value })}
              />
            </Field>
            <div className="flex flex-wrap items-center gap-4 text-md">
              {(
                [
                  ["issues", "新 issue"],
                  ["prs", "新 PR"],
                  ["releases", "发布"],
                ] as const
              ).map(([w, label]) => (
                <label key={w} className="flex cursor-pointer items-center gap-1.5 text-ink-2">
                  <input
                    type="checkbox"
                    checked={what.includes(w)}
                    onChange={() => toggleWhat(w)}
                  />
                  {label}
                </label>
              ))}
            </div>
          </>
        )}

        {draft.kind === "work" && (
          <>
            <div className="flex flex-wrap items-center gap-4 text-md">
              {(
                [
                  ["assigned", "派给你的 issue"],
                  ["reviews", "请你评审的 PR"],
                ] as const
              ).map(([w, label]) => (
                <label key={w} className="flex cursor-pointer items-center gap-1.5 text-ink-2">
                  <input
                    type="checkbox"
                    checked={what.includes(w)}
                    onChange={() => toggleWhat(w)}
                  />
                  {label}
                </label>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field label="只看这个仓库（可以不填）">
                <input
                  className={inputClass}
                  placeholder="openai/codex"
                  value={draft.repo ?? ""}
                  onChange={(e) => set({ repo: e.target.value })}
                />
              </Field>
              <Field label="只看这个标签（可以不填）">
                <input
                  className={inputClass}
                  placeholder="good first issue"
                  value={draft.label ?? ""}
                  onChange={(e) => set({ label: e.target.value })}
                />
              </Field>
            </div>
          </>
        )}

        {draft.kind === "mail" && (
          <Field label="Gmail 搜索条件" hint="和 Gmail 搜索框里写法一样；只看加上以后来的信">
            <input
              className={inputClass}
              placeholder="from:li@uni.edu"
              value={draft.query ?? ""}
              onChange={(e) => set({ query: e.target.value })}
            />
          </Field>
        )}

        {draft.kind === "social" && (
          <Segmented
            label="哪个平台"
            options={(["xiaohongshu", "zhihu"] as const).map((p) => ({
              value: p,
              label: PLATFORM_LABELS[p] ?? p,
            }))}
            value={draft.platform ?? "xiaohongshu"}
            onChange={(platform: SocialPlatform) => set({ platform })}
          />
        )}

        {timer && (
          <WhenEditor
            when={draft.when ?? { kind: "daily", at: "09:00" }}
            onChange={(when) => set({ when })}
          />
        )}

        {draft.kind === "rss" && (
          <Field label="订阅地址">
            <input
              className={inputClass}
              placeholder="https://example.com/feed.xml"
              value={draft.url ?? ""}
              onChange={(e) => set({ url: e.target.value })}
            />
          </Field>
        )}

        {(draft.kind === "github" || draft.kind === "rss" || draft.kind === "hn") && (
          <Field
            label={draft.kind === "hn" ? "要搜的词" : "只要带这些词的（可以不填）"}
            hint={draft.kind === "hn" ? undefined : "用逗号隔开，带其中一个就算"}
          >
            <input
              className={inputClass}
              placeholder={draft.kind === "hn" ? "agent memory" : "crash, macOS"}
              value={draft.words ?? ""}
              onChange={(e) => set({ words: e.target.value })}
            />
          </Field>
        )}

        {draft.kind === "hn" && (
          <Field label="至少多少分（可以不填）">
            <input
              className={inputClass}
              type="number"
              min={0}
              value={draft.points ?? ""}
              onChange={(e) =>
                set({ points: e.target.value === "" ? undefined : Number(e.target.value) })
              }
            />
          </Field>
        )}

        {draft.kind === "script" && (
          <>
            <Field
              label="命令"
              hint='从标准输入读 {"state": 上次留下的}，打印 {"letters":[{"id","title","body","link"}],"state":…}；没有新东西就打印空列表'
            >
              <input
                className={`${inputClass} font-mono`}
                placeholder="python3 ~/bin/check-prices.py"
                value={draft.command ?? ""}
                onChange={(e) => set({ command: e.target.value })}
              />
            </Field>
            <Field label="在哪个文件夹运行（可以不填）">
              <input
                className={inputClass}
                placeholder="~"
                value={draft.cwd ?? ""}
                onChange={(e) => set({ cwd: e.target.value === "" ? undefined : e.target.value })}
              />
            </Field>
          </>
        )}

        <Field
          label={timer ? "到点要主管做什么" : "给主管的话（判断规则）"}
          hint={
            timer
              ? "主管每次都会照这句话去做，每次都会用一次模型"
              : "你在意这里的什么，主管每封信都会拿这句话来判断"
          }
        >
          <textarea
            className={`${inputClass} ${timer ? "min-h-24" : "min-h-16"} py-2 leading-relaxed`}
            placeholder={
              timer ? "看看昨晚的任务有没有卡住的" : "macOS 上崩溃的问题马上告诉我，其他的早上汇总"
            }
            value={draft.note ?? ""}
            onChange={(e) => set({ note: e.target.value })}
          />
        </Field>

        {!timer && (
          <div className="space-y-1.5">
            <div className="font-medium text-ink text-sm">来了新信怎么处理</div>
            <div className="grid grid-cols-3 gap-2">
              {ACT_CHOICES.map((a) => {
                const active = chosenAct === a.value;
                return (
                  <button
                    key={a.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => set({ act: a.value })}
                    className={`rounded-xl border p-2.5 text-left transition-colors ${
                      active
                        ? "border-accent bg-accent-soft text-accent-text"
                        : "border-line bg-inset text-ink hover:bg-control-hover"
                    }`}
                  >
                    <div className="font-medium text-xs">{a.label}</div>
                    <div
                      className={`mt-1 text-[11px] leading-snug ${
                        active ? "opacity-90" : "text-ink-muted"
                      }`}
                    >
                      {a.hint}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <Field label="名字">
            <input
              className={inputClass}
              value={draft.name}
              onChange={(e) => {
                setNamed(true);
                setDraft((d) => ({ ...d, name: e.target.value }));
              }}
            />
          </Field>
          {!timer && (
            <Field
              label="多久看一次（分钟）"
              hint={`最快${everyText(every.min)}，默认${everyText(every.default)}`}
            >
              <input
                className={inputClass}
                type="number"
                min={every.min}
                placeholder={String(every.default)}
                value={draft.everyMinutes ?? ""}
                onChange={(e) =>
                  set({ everyMinutes: e.target.value === "" ? undefined : Number(e.target.value) })
                }
              />
            </Field>
          )}
        </div>

        {tried !== undefined && (
          <div className="rounded-xl bg-success-soft px-3.5 py-2.5 text-xs">
            {timer ? (
              <span className="text-success-text">{firstRunText(tried[0])}</span>
            ) : tried.length === 0 ? (
              <span className="text-success-text">能看到，现在没有东西。</span>
            ) : (
              <>
                <div className="mb-1 font-medium text-success-text">
                  能看到，现在有 {tried.length} 条。
                  {editing && !over
                    ? "保存不会重看，以后新来的才交给主管："
                    : "保存以后第一次只记下这些，之后来的才会交给主管："}
                </div>
                <ul className="flex flex-col gap-0.5 text-ink-2">
                  {tried.slice(0, 6).map((l) => (
                    <li key={l.id} className="truncate">
                      · {l.title}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
