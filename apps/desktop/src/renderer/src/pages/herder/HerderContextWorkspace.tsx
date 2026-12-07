// Tab 1 (上下文): 7-part clickable legend, collapsible dual-track ribbon map, draggable split
// pane with tree/drawn/records views on the left and the unified inspector on the right.

import type { HerderContextPart, HerderContextView } from "@agentherd/host/api";
import { ChevronDown, ChevronRight, Layers, Maximize2, Search } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Badge, EmptyState, Group } from "../../components/ui";
import {
  type ContextNode,
  clockOf,
  contextRecords,
  contextTree,
  drawnTree,
  FOLD_COLOR,
  filterTreeNodes,
  fitHerderSplit,
  formatTokens,
  HERDER_SPLIT_DEFAULT,
  HERDER_SPLIT_STORAGE_KEY,
  type MapBox,
  mapLayout,
  nodeSelectionKey,
  PART_COLORS,
  PART_HINTS,
  PART_LABELS,
  partsInOrder,
} from "../../herder-context";
import { HerderInspector } from "./HerderInspector";
import {
  type ContextLeftView,
  type HerderModalState,
  Swatch,
  type TooltipState,
  tooltipHandlers,
} from "./types";

const RAW_COLOR = PART_COLORS.herder;
const MAP_W = 860;
const TOP_Y = 24;
const BOX_H = 24;
const BOTTOM_Y = 92;

function boxColor(b: MapBox): string {
  if (b.kind === "part" && b.part !== undefined) return PART_COLORS[b.part];
  return b.kind === "fold" ? FOLD_COLOR : RAW_COLOR;
}

function mapKeyToSelection(b: MapBox): string {
  if (b.kind === "part" && b.part !== undefined) return `part:${b.part}`;
  if (b.kind === "fold" && b.blockId !== undefined) return `fold:${b.blockId}`;
  return `raw:${b.startSeq ?? 0}`;
}

function mapBoxTip(b: MapBox, view: HerderContextView): { title: string; detail: string } {
  if (b.kind === "part" && b.part !== undefined) {
    return {
      title: `${PART_LABELS[b.part]} · ≈${formatTokens(b.tokens)}`,
      detail: PART_HINTS[b.part],
    };
  }
  if (b.kind === "fold") {
    const f = view.folds.find((x) => x.blockId === b.blockId);
    if (f !== undefined) {
      return {
        title: `${f.blockId} · ${f.topic ?? "折叠段"}`,
        detail: `${f.messages} 条 · ≈${formatTokens(f.tokensBefore)} → ≈${formatTokens(f.tokensAfter)}`,
      };
    }
  }
  return {
    title: `原文 #${b.startSeq ?? 0}–#${b.endSeq ?? 0}`,
    detail: `≈${formatTokens(b.tokens)} · 原样送给模型`,
  };
}

/** Shared dual-track context ribbon map (rendered both inline and inside the zoom modal). */
export function ContextMapSvg({
  view,
  selected,
  onSelect,
  setTip,
}: {
  view: HerderContextView;
  selected: string | undefined;
  onSelect: (key: string) => void;
  setTip: (tip: TooltipState | undefined) => void;
}) {
  const layout = useMemo(() => mapLayout(view), [view]);
  if (layout.top.length === 0) return null;
  const px = (share: number) => share * MAP_W;

  const ribbons = layout.top.flatMap((t) => {
    const b = layout.bottom.find((x) => x.key === t.key);
    if (b === undefined) return [];
    const selKey = mapKeyToSelection(t);
    const active = selected === selKey;
    const fill =
      t.kind === "fold"
        ? active
          ? "rgba(232,163,61,.34)"
          : "rgba(232,163,61,.18)"
        : active
          ? "rgba(59,130,246,.28)"
          : "rgba(59,130,246,.14)";
    const x1 = px(t.x);
    const x2 = px(t.x + t.w);
    const bx1 = px(b.x);
    const bx2 = px(b.x + b.w);
    const d = `M${x1},${TOP_Y + BOX_H} C${x1},${TOP_Y + BOX_H + 20} ${bx1},${BOTTOM_Y - 20} ${bx1},${BOTTOM_Y} L${bx2},${BOTTOM_Y} C${bx2},${BOTTOM_Y - 20} ${x2},${TOP_Y + BOX_H + 20} ${x2},${TOP_Y + BOX_H} Z`;
    const tip = mapBoxTip(t, view);
    return [
      // biome-ignore lint/a11y/noStaticElementInteractions: SVG ribbon segment; tree below provides keyboard access
      <path
        key={t.key}
        d={d}
        fill={fill}
        className="cursor-pointer transition-opacity"
        onClick={() => onSelect(selKey)}
        {...tooltipHandlers(setTip, tip.title, tip.detail)}
      />,
    ];
  });

  const drawRow = (
    row: MapBox[],
    y: number,
    label: (b: MapBox) => string,
    shortLabel: (b: MapBox) => string,
  ) =>
    row.map((b) => {
      const selKey = mapKeyToSelection(b);
      const active = selected === selKey;
      const tip = mapBoxTip(b, view);
      const w = Math.max(2, px(b.w) - 1.5);
      const full = label(b);
      const short = shortLabel(b);
      const textWidth = (s: string) =>
        [...s].reduce((n, ch) => n + (ch.charCodeAt(0) > 255 ? 11.5 : 6.5), 0) + 12;
      const text = textWidth(full) <= w ? full : textWidth(short) <= w ? short : "";
      return (
        // biome-ignore lint/a11y/noStaticElementInteractions: SVG chart segment; tree below provides keyboard access
        <g
          key={`${y}:${b.key}`}
          className="cursor-pointer"
          onClick={() => onSelect(selKey)}
          {...tooltipHandlers(setTip, tip.title, tip.detail)}
        >
          <rect
            x={px(b.x)}
            y={y}
            width={w}
            height={BOX_H}
            rx={4}
            fill={boxColor(b)}
            opacity={active ? 1 : 0.88}
            stroke={active ? "var(--color-ink)" : "none"}
            strokeWidth={active ? 2 : 0}
          />
          {text !== "" && (
            <text x={px(b.x) + 6} y={y + 16} className="fill-white font-semibold text-[11px]">
              {text}
            </text>
          )}
        </g>
      );
    });

  const windowX = layout.windowAt === undefined ? undefined : px(layout.windowAt);

  return (
    <div className="rounded-lg border border-line bg-surface px-3.5 py-2">
      <svg
        viewBox={`-2 0 ${MAP_W + 76} ${BOTTOM_Y + BOX_H + 22}`}
        className="block w-full select-none"
        role="img"
        aria-label="上下文双轨比例尺地图"
      >
        <text x={0} y={TOP_Y - 9} className="fill-(--color-ink) font-semibold text-[11.5px]">
          库内全部对话（同比例尺 · {view.facts.messages} 条 · ≈{formatTokens(layout.topTokens)}）
        </text>
        {ribbons}
        {drawRow(
          layout.top,
          TOP_Y,
          (b) =>
            b.kind === "fold"
              ? `${b.blockId} · ${formatTokens(b.tokens)}`
              : `原文 · ${formatTokens(b.tokens)}`,
          (b) => (b.kind === "fold" ? (b.blockId ?? "") : "原文"),
        )}
        {drawRow(
          layout.bottom,
          BOTTOM_Y,
          (b) =>
            b.kind === "part" && b.part !== undefined
              ? PART_LABELS[b.part]
              : b.kind === "fold"
                ? `${b.blockId ?? "摘要"}`
                : `原文 · ${formatTokens(b.tokens)}`,
          (b) =>
            b.kind === "part" && b.part !== undefined
              ? (HEAD_SHORT[b.part] ?? "")
              : b.kind === "fold"
                ? (b.blockId ?? "")
                : "原文",
        )}
        {windowX !== undefined && windowX <= MAP_W + 64 && (
          <>
            <line
              x1={windowX}
              x2={windowX}
              y1={BOTTOM_Y - 6}
              y2={BOTTOM_Y + BOX_H + 6}
              stroke="var(--color-danger)"
              strokeWidth={1.5}
              strokeDasharray="3 3"
            />
            <text
              x={Math.min(MAP_W - 24, windowX + 5)}
              y={BOTTOM_Y + BOX_H + 16}
              className="fill-(--color-danger-text) text-[11px]"
            >
              窗口 {formatTokens(view.now?.window ?? 0)}
            </text>
          </>
        )}
        <text
          x={0}
          y={BOTTOM_Y + BOX_H + 16}
          className="fill-(--color-ink) font-semibold text-[11.5px]"
        >
          下一次送给模型的投影（≈{formatTokens(layout.bottomTokens)}）
        </text>
      </svg>
    </div>
  );
}

const NODE_W = 214;
const NODE_H = 50;
const COL_W = 258;
const ROW_H = 60;
const HEAD_SHORT: Partial<Record<HerderContextPart, string>> = {
  system: "提示词",
  tools: "工具",
  memory: "记忆",
};

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Shared horizontal nested fold tree SVG (rendered both inline and in the zoom modal). */
export function DrawnTreeSvg({
  tree,
  view,
  selected,
  onSelect,
  setTip,
}: {
  tree: ContextNode[];
  view: HerderContextView;
  selected: string | undefined;
  onSelect: (key: string) => void;
  setTip: (tip: TooltipState | undefined) => void;
}) {
  const drawn = useMemo(() => drawnTree(tree), [tree]);
  const at = new Map(drawn.nodes.map((n) => [n.id, n]));
  const xOf = (depth: number) => depth * COL_W + 8;
  const yOf = (row: number) => row * ROW_H + 8;
  const width = xOf(drawn.depth) + NODE_W + 12;
  const height = drawn.rows * ROW_H + 12;
  const head = tree.filter((n) => n.kind === "part");

  return (
    <div className="p-3">
      <svg
        width={width}
        height={height}
        className="block select-none"
        role="img"
        aria-label="嵌套折叠树"
      >
        {drawn.links.map((l) => {
          const a = at.get(l.from);
          const b = at.get(l.to);
          if (a === undefined || b === undefined) return null;
          const x1 = xOf(a.depth) + NODE_W;
          const y1 = yOf(a.row) + NODE_H / 2;
          const x2 = xOf(b.depth);
          const y2 = yOf(b.row) + NODE_H / 2;
          const mid = (x1 + x2) / 2;
          return (
            <path
              key={`${l.from}>${l.to}`}
              d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`}
              fill="none"
              stroke="var(--color-line-strong)"
              strokeWidth={1.5}
            />
          );
        })}
        {drawn.nodes.map((d) => {
          const x = xOf(d.depth);
          const y = yOf(d.row);
          const n = d.node;
          let title: string;
          let line: string;
          let color: string;
          let selKey: string | undefined;
          if (d.id === "request") {
            title = "下一次请求";
            line =
              view.now === undefined
                ? "暂不可算"
                : `≈${formatTokens(view.now.tokens)} / ${formatTokens(view.now.window)}`;
            color = "var(--color-ink)";
          } else if (d.id === "head") {
            title = "固定上下文";
            line = head
              .map((h) => `${HEAD_SHORT[h.part ?? "system"] ?? h.title} ${formatTokens(h.tokens)}`)
              .join(" · ");
            color = PART_COLORS.system;
            selKey = head[0] === undefined ? undefined : nodeSelectionKey(head[0]);
          } else if (n?.kind === "fold" && n.fold !== undefined) {
            title = n.title;
            line =
              n.fold.state === "merged"
                ? `${n.fold.messages} 条 · 已并入 ${n.fold.parent ?? "外层"}`
                : `${n.fold.messages} 条 · ${formatTokens(n.fold.tokensBefore)} → ${formatTokens(n.fold.tokensAfter)}`;
            color = FOLD_COLOR;
            selKey = nodeSelectionKey(n);
          } else {
            title = n?.title ?? "";
            line = `${n?.meta ?? ""} · ${formatTokens(n?.tokens ?? 0)}`;
            color = RAW_COLOR;
            selKey = n === undefined ? undefined : nodeSelectionKey(n);
          }
          const active = selKey !== undefined && selKey === selected;
          const merged = n?.fold?.state === "merged";
          return (
            // biome-ignore lint/a11y/noStaticElementInteractions: SVG node; list view offers keyboard access
            <g
              key={d.id}
              className={selKey === undefined ? "" : "cursor-pointer"}
              onClick={selKey === undefined ? undefined : () => onSelect(selKey)}
              {...tooltipHandlers(
                setTip,
                title,
                `${line}${n?.time === undefined ? "" : `\n${n.time}`}`,
              )}
            >
              <rect
                x={x}
                y={y}
                width={NODE_W}
                height={NODE_H}
                rx={10}
                fill="var(--color-surface-raised)"
                stroke={active ? "var(--color-ink)" : color}
                strokeWidth={active ? 2.4 : 1.4}
                strokeDasharray={merged ? "5 4" : undefined}
                opacity={merged ? 0.78 : 1}
              />
              <rect x={x} y={y} width={5} height={NODE_H} rx={3} fill={color} />
              <text x={x + 15} y={y + 20} className="fill-(--color-ink) font-semibold text-[12px]">
                {clipText(title, 22)}
              </text>
              <text x={x + 15} y={y + 38} className="fill-(--color-ink-muted) text-[11px]">
                {clipText(line, 30)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function readStoredSplit(): number {
  try {
    const raw = window.localStorage.getItem(HERDER_SPLIT_STORAGE_KEY);
    if (raw !== null) return fitHerderSplit(Number(raw));
  } catch {
    // ignore storage errors
  }
  return HERDER_SPLIT_DEFAULT;
}

export function HerderContextWorkspace({
  view,
  error,
  leftView,
  onLeftView,
  selected,
  onSelect,
  highlightPart,
  onPickPart,
  onOpenModal,
  setTip,
}: {
  view: HerderContextView | undefined;
  error: string | undefined;
  leftView: ContextLeftView;
  onLeftView: (v: ContextLeftView) => void;
  selected: string | undefined;
  onSelect: (key: string) => void;
  highlightPart: HerderContextPart | undefined;
  onPickPart: (part: HerderContextPart) => void;
  onOpenModal: (modal: HerderModalState) => void;
  setTip: (tip: TooltipState | undefined) => void;
}) {
  const [mapCollapsed, setMapCollapsed] = useState(false);
  const [treeFilter, setTreeFilter] = useState<"all" | "fold" | "raw">("all");
  const [treeSearch, setTreeSearch] = useState("");
  const [splitPct, setSplitPct] = useState<number>(readStoredSplit);
  const [dragging, setDragging] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);
  const listBoxRef = useRef<HTMLDivElement>(null);

  const tree = useMemo(() => (view === undefined ? [] : contextTree(view)), [view]);
  const records = useMemo(
    () => (view === undefined ? [] : contextRecords(view.folds, view.events)),
    [view],
  );
  const filteredTree = useMemo(
    () => filterTreeNodes(tree, treeFilter, treeSearch),
    [tree, treeFilter, treeSearch],
  );

  const [openIds, setOpenIds] = useState<Set<string>>(() => new Set());
  const initializedRef = useRef(false);

  // Auto-open the newest raw segment and top active fold once tree loads.
  useEffect(() => {
    if (initializedRef.current || tree.length === 0) return;
    initializedRef.current = true;
    const init = new Set<string>();
    const lastRaw = [...tree].reverse().find((n) => n.kind === "raw");
    if (lastRaw !== undefined) init.add(lastRaw.id);
    const firstFold = tree.find((n) => n.kind === "fold");
    if (firstFold !== undefined) init.add(firstFold.id);
    setOpenIds(init);
  }, [tree]);

  // When selection jumps from map / activity / usage, expand its parent & scroll into view.
  useEffect(() => {
    if (selected === undefined) return;
    setOpenIds((prev) => {
      const next = new Set(prev);
      for (const n of tree) {
        const key = nodeSelectionKey(n);
        if (key === selected && n.children.length > 0) next.add(n.id);
        for (const c of n.children) {
          if (nodeSelectionKey(c) === selected) next.add(n.id);
          for (const g of c.children) {
            if (nodeSelectionKey(g) === selected) {
              next.add(n.id);
              next.add(c.id);
            }
          }
        }
      }
      return next;
    });
    const el = listBoxRef.current?.querySelector(`[data-sel="${CSS.escape(selected)}"]`);
    if (el instanceof HTMLElement && listBoxRef.current !== null) {
      el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [selected, tree]);

  const commitSplit = (next: number) => {
    const fitted = fitHerderSplit(next);
    setSplitPct(fitted);
    try {
      window.localStorage.setItem(HERDER_SPLIT_STORAGE_KEY, String(fitted));
    } catch {
      // ignore storage errors
    }
  };

  const onResizerDown = (e: ReactPointerEvent<HTMLHRElement>) => {
    if (e.button !== 0 || splitRef.current === null) return;
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    setDragging(true);
    const rect = splitRef.current.getBoundingClientRect();
    let latest = splitPct;
    const onMove = (ev: PointerEvent) => {
      latest = fitHerderSplit(((ev.clientX - rect.left) / rect.width) * 100);
      setSplitPct(latest);
    };
    const onUp = () => {
      setDragging(false);
      commitSplit(latest);
      target.blur();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const onResizerKey = (e: KeyboardEvent<HTMLHRElement>) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      commitSplit(splitPct - 3);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      commitSplit(splitPct + 3);
    } else if (e.key === "Home") {
      e.preventDefault();
      commitSplit(HERDER_SPLIT_DEFAULT);
    }
  };

  if (view === undefined) {
    return error === undefined ? (
      <div className="flex flex-1 items-center justify-center text-ink-muted text-sm">
        正在读取上下文…
      </div>
    ) : (
      <div className="p-6">
        <Group>
          <EmptyState icon={<Layers size={18} />} title="读不到上下文" text={error} />
        </Group>
      </div>
    );
  }

  if (view.facts.messages === 0) {
    return (
      <div className="p-6">
        <Group>
          <EmptyState
            icon={<Layers size={18} />}
            title="主管还没说过话"
            text="跟主管说句话，这里会显示它每次请求带了哪些内容、哪些旧对话折成了摘要。"
          />
        </Group>
      </div>
    );
  }

  const toggleExpandAll = () => {
    const expandable = tree.filter((n) => n.children.length > 0).map((n) => n.id);
    const allOpen = expandable.length > 0 && expandable.every((id) => openIds.has(id));
    setOpenIds(allOpen ? new Set() : new Set(expandable));
  };

  const toggleNode = (n: ContextNode) => {
    const key = nodeSelectionKey(n);
    onSelect(key);
    if (n.children.length > 0) {
      setOpenIds((prev) => {
        const next = new Set(prev);
        if (next.has(n.id)) next.delete(n.id);
        else next.add(n.id);
        return next;
      });
    }
  };

  const renderTreeRow = (n: ContextNode, depth: number): ReactNode => {
    const key = nodeSelectionKey(n);
    const isOpen = openIds.has(n.id);
    const isSelected = selected === key;
    const hasChildren = n.children.length > 0;
    const rowBg = isSelected
      ? "bg-accent-soft shadow-[inset_2px_0_0_var(--ah-accent)]"
      : n.kind === "fold" && depth === 0
        ? "bg-[rgba(232,163,61,.09)] hover:bg-hover"
        : n.kind === "raw"
          ? "bg-[rgba(59,130,246,.07)] hover:bg-hover"
          : "hover:bg-hover";

    return (
      <div key={n.id}>
        <button
          type="button"
          data-sel={key}
          onClick={() => toggleNode(n)}
          className={`flex w-full items-center gap-2 border-line border-b py-2 pr-3 text-left text-sm transition-colors ${rowBg} ${
            isSelected || depth === 0 ? "font-medium" : ""
          }`}
          style={{ paddingLeft: 12 + depth * 20 }}
        >
          <span className="flex w-3.5 shrink-0 items-center justify-center text-ink-muted">
            {hasChildren ? (
              isOpen ? (
                <ChevronDown size={13} />
              ) : (
                <ChevronRight size={13} />
              )
            ) : (
              <span className="text-ink-dim">·</span>
            )}
          </span>

          {n.kind === "part" && n.part !== undefined ? (
            <>
              <Swatch color={PART_COLORS[n.part]} />
              <span className="shrink-0 rounded bg-control-hover px-1.5 py-0.2 text-ink-muted text-xs">
                固定
              </span>
            </>
          ) : n.kind === "fold" ? (
            n.fold?.state === "merged" ? (
              <span className="shrink-0 rounded border border-warning/60 border-dashed px-1.5 py-0.2 text-warning-text text-xs">
                已并入
              </span>
            ) : (
              <span className="shrink-0 rounded bg-warning-soft px-1.5 py-0.2 font-medium text-warning-text text-xs">
                {n.fold !== undefined && n.fold.level > 1 ? `折叠 L${n.fold.level}` : "折叠"}
              </span>
            )
          ) : n.kind === "raw" ? (
            <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.2 font-medium text-accent-text text-xs">
              原文
            </span>
          ) : (
            <span className="shrink-0 rounded bg-control-hover px-1.5 py-0.2 text-ink-muted text-xs">
              一轮
            </span>
          )}

          <span className="min-w-0 flex-1 truncate text-ink">{n.title}</span>

          {n.fold?.pending === true && <Badge tone="amber">下次折叠</Badge>}
          {n.time !== undefined && depth > 0 && (
            <span className="hidden shrink-0 font-mono text-ink-dim text-xs tabular-nums xl:inline">
              {n.time.slice(-5)}
            </span>
          )}
          <span className="shrink-0 text-right font-mono text-ink-muted text-xs tabular-nums">
            {n.before === undefined ? (
              formatTokens(n.tokens)
            ) : (
              <>
                {formatTokens(n.before)} →{" "}
                <strong className="text-ink">{formatTokens(n.tokens)}</strong>
              </>
            )}
          </span>
        </button>
        {isOpen && n.children.map((c) => renderTreeRow(c, depth + 1))}
      </div>
    );
  };

  return (
    <div className="flex flex-col">
      {/* Upper strip: 7-part legend + collapsible dual-track map */}
      <div className="shrink-0 border-line border-b bg-canvas px-5 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            {view.now !== undefined &&
              partsInOrder(view.now).map((p) => {
                const active = selected === `part:${p}` || highlightPart === p;
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => onPickPart(p)}
                    className={`inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 transition-colors ${
                      active
                        ? "bg-accent-soft font-medium text-accent-text"
                        : "text-ink-muted hover:bg-hover hover:text-ink"
                    }`}
                    {...tooltipHandlers(setTip, PART_LABELS[p], PART_HINTS[p])}
                  >
                    <Swatch color={PART_COLORS[p]} />
                    <span className="text-ink">{PART_LABELS[p]}</span>
                    <span className="font-mono tabular-nums">
                      {formatTokens(view.now?.parts[p] ?? 0)}
                    </span>
                  </button>
                );
              })}
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onOpenModal({ kind: "map" })}
              className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-ink-muted text-xs hover:bg-hover hover:text-ink"
            >
              <span>查看大图</span>
              <Maximize2 size={11} />
            </button>
            <button
              type="button"
              onClick={() => setMapCollapsed((c) => !c)}
              className="rounded-md border border-line bg-surface px-2 py-0.5 text-ink-muted text-xs hover:bg-hover hover:text-ink"
            >
              {mapCollapsed ? "展开地图 ▾" : "收起地图 ▴"}
            </button>
          </div>
        </div>

        {!mapCollapsed && (
          <div className="mt-2">
            <ContextMapSvg view={view} selected={selected} onSelect={onSelect} setTip={setTip} />
          </div>
        )}
      </div>

      {/* Lower draggable split workspace (fills full viewport height once scrolled down) */}
      <div
        ref={splitRef}
        className={`flex h-[max(560px,calc(100vh-68px))] overflow-hidden ${dragging ? "select-none" : ""}`}
      >
        {/* Left pane: Tree list / Drawn tree / Fold records */}
        <div
          style={{ width: `${splitPct}%` }}
          className="flex min-w-[260px] shrink-0 flex-col overflow-hidden bg-surface/40"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-line border-b bg-surface px-3.5 py-2">
            <div className="inline-flex rounded-lg border border-line bg-canvas p-0.5 text-xs">
              {(
                [
                  { id: "list", label: "结构列表" },
                  { id: "drawn", label: "嵌套树图" },
                  { id: "records", label: `折叠日志 (${records.length})` },
                ] as const
              ).map((v) => (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => onLeftView(v.id)}
                  className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                    leftView === v.id ? "bg-invert text-on-invert" : "text-ink-muted hover:text-ink"
                  }`}
                >
                  {v.label}
                </button>
              ))}
            </div>

            {leftView === "list" ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <div className="relative">
                  <Search
                    size={12}
                    className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-ink-dim"
                  />
                  <input
                    type="text"
                    value={treeSearch}
                    onChange={(e) => setTreeSearch(e.target.value)}
                    placeholder="筛选节点…"
                    className="h-6 w-28 rounded-md border border-line bg-canvas pr-2 pl-6 text-ink text-xs placeholder:text-ink-placeholder focus:border-line-focus focus:outline-none"
                  />
                </div>
                <div className="inline-flex rounded-md border border-line bg-canvas p-0.5 text-xs">
                  {(
                    [
                      { id: "all", label: "全部" },
                      { id: "fold", label: "折叠" },
                      { id: "raw", label: "原文" },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setTreeFilter(f.id)}
                      className={`rounded px-1.5 py-0.5 ${
                        treeFilter === f.id
                          ? "bg-accent-soft font-medium text-accent-text"
                          : "text-ink-muted hover:text-ink"
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={toggleExpandAll}
                  className="rounded-md border border-line bg-canvas px-2 py-0.5 text-ink-muted text-xs hover:bg-hover hover:text-ink"
                >
                  {openIds.size > 0 ? "全部收起" : "全部展开"}
                </button>
              </div>
            ) : leftView === "drawn" ? (
              <button
                type="button"
                onClick={() => onOpenModal({ kind: "tree" })}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-canvas px-2.5 py-1 font-medium text-accent-text text-xs hover:bg-hover"
              >
                <span>查看大图</span>
                <Maximize2 size={11} />
              </button>
            ) : (
              <span className="text-ink-dim text-xs">按时间倒序 · 点击定位</span>
            )}
          </div>

          <div ref={listBoxRef} className="min-h-0 flex-1 overflow-auto">
            {leftView === "list" ? (
              filteredTree.length === 0 ? (
                <div className="p-8 text-center text-ink-muted text-sm">没有匹配的上下文节点</div>
              ) : (
                <div className="flex flex-col">{filteredTree.map((n) => renderTreeRow(n, 0))}</div>
              )
            ) : leftView === "drawn" ? (
              <DrawnTreeSvg
                tree={tree}
                view={view}
                selected={selected}
                onSelect={onSelect}
                setTip={setTip}
              />
            ) : records.length === 0 ? (
              <div className="p-8 text-center text-ink-muted text-sm">
                还没有折叠或上下文事件记录
              </div>
            ) : (
              <div className="divide-y divide-line">
                {records.map((r) => {
                  const selKey = r.blockId === undefined ? undefined : `fold:${r.blockId}`;
                  const active = selKey !== undefined && selected === selKey;
                  return (
                    <button
                      key={`${r.at}:${r.title}`}
                      type="button"
                      disabled={selKey === undefined}
                      onClick={() => selKey !== undefined && onSelect(selKey)}
                      className={`flex w-full items-start gap-3 px-4 py-2.5 text-left text-sm transition-colors ${
                        active
                          ? "bg-accent-soft shadow-[inset_2px_0_0_var(--ah-accent)]"
                          : selKey === undefined
                            ? "cursor-default"
                            : "hover:bg-hover"
                      }`}
                    >
                      <span className="w-24 shrink-0 font-mono text-ink-dim text-xs tabular-nums">
                        {clockOf(r.at)}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-ink">{r.title}</div>
                        <div className="mt-0.5 text-ink-muted text-xs">{r.text}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Draggable Splitter (explicit h-full overrides Tailwind Preflight hr{height:0}) */}
        <hr
          aria-orientation="vertical"
          aria-label="调整左右分栏宽度"
          aria-valuenow={Math.round(splitPct)}
          aria-valuemin={30}
          aria-valuemax={72}
          tabIndex={0}
          onPointerDown={onResizerDown}
          onDoubleClick={() => commitSplit(HERDER_SPLIT_DEFAULT)}
          onKeyDown={onResizerKey}
          title="拖拽调整左右比例 · 双击重置"
          className={`relative m-0 h-full w-[9px] shrink-0 cursor-col-resize border-0 bg-transparent focus:outline-none after:pointer-events-none after:absolute after:inset-y-0 after:block after:transition-all after:content-[''] ${
            dragging
              ? "after:left-[3.5px] after:w-[2px] after:bg-accent"
              : "after:left-[4px] after:w-px after:bg-line hover:after:left-[3.5px] hover:after:w-[2px] hover:after:bg-accent focus-visible:after:left-[3.5px] focus-visible:after:w-[2px] focus-visible:after:bg-accent"
          }`}
        />

        {/* Right pane: Unified Inspector */}
        <div className="flex min-w-[260px] flex-1 flex-col overflow-hidden bg-canvas">
          <HerderInspector
            view={view}
            selected={selected}
            onSelect={onSelect}
            onOpenModal={onOpenModal}
          />
        </div>
      </div>
    </div>
  );
}
