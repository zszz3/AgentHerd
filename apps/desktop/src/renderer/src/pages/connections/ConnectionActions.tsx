// The two lists of a connection's actions in the 应用连接 drawers (ADR 0114): what an agent may
// do through the connection without asking, and what it asks the owner about first. The owner
// moves an action from one list to the other by clicking or dragging it.

import type { ActionChoice, ConnectionActionView, ConnectionRef } from "@agentherd/host/api";
import {
  ArrowDown,
  ArrowUp,
  CircleCheck,
  Hand,
  Info,
  Loader2,
  type LucideIcon,
  RotateCcw,
} from "lucide-react";
import { type DragEvent, useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui";
import {
  actionChoice,
  actionTip,
  CHOICE_LISTS,
  connectionKey,
  moved,
  otherChoice,
  splitActions,
  storedChoice,
  withChoice,
} from "../../connection-actions";
import { errorText, host, useApp } from "../../store";
import { CopyablePrompt } from "./ConnectionPieces";

type Loaded =
  | { phase: "loading" }
  | { phase: "failed" }
  | { phase: "ready"; actions: ConnectionActionView[] };

/** How each list looks: its icon, tint, and the arrow its actions move along. */
const LOOK: Record<
  ActionChoice,
  { icon: LucideIcon; arrow: LucideIcon; zone: string; badge: string; dot: string }
> = {
  allow: {
    icon: CircleCheck,
    arrow: ArrowDown,
    zone: "border-success/20 bg-success-soft/45",
    badge: "bg-success-soft text-success-text",
    dot: "bg-success",
  },
  ask: {
    icon: Hand,
    arrow: ArrowUp,
    zone: "border-warning/25 bg-warning-soft/45",
    badge: "bg-warning-soft text-warning-text",
    dot: "bg-warning",
  },
};

function ActionChip({
  action,
  list,
  dragged,
  flash,
  onMove,
  onDragStart,
  onDragEnd,
}: {
  action: ConnectionActionView;
  list: ActionChoice;
  dragged: boolean;
  flash: boolean;
  onMove: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
}) {
  const look = LOOK[list];
  const Arrow = look.arrow;
  const changed = moved(action);
  return (
    <button
      type="button"
      draggable
      title={actionTip(action)}
      onClick={onMove}
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", action.key);
        e.dataTransfer.effectAllowed = "move";
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      className={`group inline-flex h-7 max-w-full cursor-grab items-center gap-1.5 rounded-full border bg-surface pr-3 pl-2 text-ink text-xs shadow-[0_1px_1px_rgba(0,0,0,0.04)] transition-all hover:border-line-strong hover:shadow-sm active:cursor-grabbing ${
        flash ? "border-accent ring-2 ring-accent/25" : "border-line"
      } ${dragged ? "opacity-40" : ""}`}
    >
      <span className="relative flex size-3 shrink-0 items-center justify-center">
        <span
          className={`size-1.5 rounded-full transition-opacity group-hover:opacity-0 ${
            changed ? "bg-accent ring-2 ring-accent/25" : look.dot
          }`}
        />
        <Arrow
          size={12}
          strokeWidth={2.25}
          className="absolute text-ink-muted opacity-0 transition-opacity group-hover:opacity-100"
        />
      </span>
      <span className="truncate">{action.label}</span>
    </button>
  );
}

/**
 * What an agent can do through a connection that is on, in two lists: 直接做 (不问你) and
 * 先问你. `refresh` reloads the lists when it changes (a 飞书 sign-in that gained an area, a
 * source turned on).
 */
export function ActionsCard({
  connection,
  title = "Agent 能做什么",
  example,
  refresh,
}: {
  connection: ConnectionRef;
  title?: string;
  example?: string;
  refresh?: string;
}) {
  const key = connectionKey(connection);
  const current = useRef(connection);
  current.current = connection;
  const [loaded, setLoaded] = useState<Loaded>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [dragging, setDragging] = useState<string>();
  const [over, setOver] = useState<ActionChoice>();
  const [flash, setFlash] = useState<string>();
  const [resetting, setResetting] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloads when the connection, its refresh value or 重试 changes, not on every new ref object
  useEffect(() => {
    let live = true;
    setLoaded({ phase: "loading" });
    host()
      .connectionActions(current.current)
      .then((actions) => {
        if (live) setLoaded({ phase: "ready", actions });
      })
      .catch((error: unknown) => {
        if (!live) return;
        setLoaded({ phase: "failed" });
        useApp.getState().toast(`没读到 Agent 能做的事：${errorText(error)}`, "error");
      });
    return () => {
      live = false;
    };
  }, [key, refresh, attempt]);

  // The action that just moved lights up for a moment, so the eye finds where it went.
  useEffect(() => {
    if (flash === undefined) return;
    const timer = setTimeout(() => setFlash(undefined), 1200);
    return () => clearTimeout(timer);
  }, [flash]);

  const actions = loaded.phase === "ready" ? loaded.actions : [];

  const move = (action: ConnectionActionView, next: ActionChoice) => {
    if (next === actionChoice(action)) return;
    setLoaded((now) =>
      now.phase === "ready"
        ? { phase: "ready", actions: withChoice(now.actions, action.key, next) }
        : now,
    );
    setFlash(action.key);
    host()
      .setActionChoice(action.key, storedChoice(next, action.standard))
      .catch((error: unknown) => {
        // Put it back: the host did not keep the choice.
        setLoaded((now) =>
          now.phase === "ready"
            ? {
                phase: "ready",
                actions: withChoice(now.actions, action.key, actionChoice(action)),
              }
            : now,
        );
        useApp.getState().toast(`没挪成「${action.label}」：${errorText(error)}`, "error");
      });
  };

  const changed = actions.filter(moved);
  const reset = async () => {
    setResetting(true);
    try {
      for (const action of changed) await host().setActionChoice(action.key, null);
    } catch (error) {
      useApp.getState().toast(`没恢复成默认：${errorText(error)}`, "error");
    } finally {
      setResetting(false);
      setAttempt((n) => n + 1);
    }
  };

  const endDrag = () => {
    setDragging(undefined);
    setOver(undefined);
  };

  const drop = (e: DragEvent, choice: ActionChoice) => {
    e.preventDefault();
    const dropped = dragging ?? e.dataTransfer.getData("text/plain");
    const action = actions.find((a) => a.key === dropped);
    endDrag();
    if (action !== undefined) move(action, choice);
  };

  const lists = splitActions(actions);

  return (
    <div className="space-y-3 rounded-card border border-line bg-surface p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5">
          <div className="font-semibold text-ink text-sm">{title}</div>
          {loaded.phase === "ready" && actions.length > 0 && (
            <div className="text-[11px] text-ink-muted">点一下或拖过去，就能换到另一边</div>
          )}
        </div>
        {changed.length > 0 && (
          <button
            type="button"
            disabled={resetting}
            onClick={() => void reset()}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-ink-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
          >
            <RotateCcw size={11} />
            恢复默认
          </button>
        )}
      </div>
      {loaded.phase === "loading" ? (
        <div className="flex items-center gap-2 py-2 text-ink-muted text-xs">
          <Loader2 size={13} className="animate-spin" />
          正在读取…
        </div>
      ) : loaded.phase === "failed" ? (
        <div className="flex items-center gap-2 text-ink-muted text-xs">
          没读到 Agent 能做的事。
          <Button variant="link" size="sm" onClick={() => setAttempt((n) => n + 1)}>
            重试
          </Button>
        </div>
      ) : actions.length === 0 ? (
        <p className="text-ink-muted text-xs">连上之后，这里会列出 Agent 能做的事</p>
      ) : (
        <>
          <div className="space-y-2">
            {CHOICE_LISTS.map(({ choice, title: listTitle, note }) => {
              const look = LOOK[choice];
              const Icon = look.icon;
              const target = over === choice && dragging !== undefined;
              return (
                <section
                  key={choice}
                  aria-label={listTitle}
                  onDragOver={(e) => {
                    if (dragging === undefined) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (over !== choice) setOver(choice);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setOver(undefined);
                    }
                  }}
                  onDrop={(e) => drop(e, choice)}
                  className={`rounded-xl border p-3 transition-all ${
                    target ? "border-accent bg-accent-soft ring-2 ring-accent/20" : look.zone
                  }`}
                >
                  <div className="mb-2.5 flex items-center gap-2">
                    <span
                      className={`flex size-5 shrink-0 items-center justify-center rounded-full ${look.badge}`}
                    >
                      <Icon size={12} strokeWidth={2.25} />
                    </span>
                    <span className="font-semibold text-ink text-xs">{listTitle}</span>
                    <span className="truncate text-[11px] text-ink-muted">{note}</span>
                    <span className="ml-auto rounded-full bg-surface/80 px-1.5 text-[11px] text-ink-muted tabular-nums">
                      {lists[choice].length}
                    </span>
                  </div>
                  {lists[choice].length === 0 ? (
                    <div className="flex h-7 items-center justify-center rounded-full border border-line-strong border-dashed text-[11px] text-ink-dim">
                      拖到这里
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {lists[choice].map((a) => (
                        <ActionChip
                          key={a.key}
                          action={a}
                          list={choice}
                          dragged={dragging === a.key}
                          flash={flash === a.key}
                          onMove={() => move(a, otherChoice(choice))}
                          onDragStart={() => setDragging(a.key)}
                          onDragEnd={endDrag}
                        />
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
          <div className="flex gap-1.5 text-[11px] text-ink-muted leading-relaxed">
            <Info size={12} className="mt-0.5 shrink-0" />
            <span>
              {changed.length > 0 && (
                <>
                  <span className="mx-0.5 inline-block size-1.5 rounded-full bg-accent align-middle" />{" "}
                  是你挪过的。
                </>
              )}
              挪到「直接做」的，在观察模式下或 PR
              唤醒的那一轮仍会先问你；开任务时你允许过的，不再问。
            </span>
          </div>
        </>
      )}
      {example !== undefined && example !== "" && <CopyablePrompt text={example} />}
    </div>
  );
}
