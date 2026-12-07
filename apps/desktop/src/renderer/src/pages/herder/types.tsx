// Shared types and micro-components for the redesigned 主管监控台 workspace.

import type { HerderContextTextTarget, HerderRequestView } from "@agentherd/host/api";
import type { PointerEvent as ReactPointerEvent } from "react";
import { useApp } from "../../store";

export type HerderTab = "context" | "trail" | "usage";
export type ContextLeftView = "list" | "drawn" | "records";
export type UsageDayMetric = "tokens" | "cost" | "hitRate";

export type HerderModalState =
  | { kind: "fold"; blockId: string; tab: "summary" | "originals" }
  | { kind: "tree" }
  | { kind: "map" }
  | { kind: "round"; seq: number }
  | { kind: "request"; request: HerderRequestView; index: number }
  | {
      kind: "text";
      title: string;
      subtitle?: string;
      text?: string;
      target?: HerderContextTextTarget;
      mono?: boolean;
    };

export interface TooltipState {
  x: number;
  y: number;
  title: string;
  detail?: string;
}

export function Swatch({ color }: { color: string }) {
  return (
    <span
      aria-hidden
      className="inline-block h-2.5 w-2.5 shrink-0 rounded-[3px]"
      style={{ background: color }}
    />
  );
}

/** Clamped cursor-following tooltip replacing sluggish native SVG <title> hints. */
export function FloatingTooltip({ tip }: { tip: TooltipState | undefined }) {
  if (tip === undefined) return null;
  const maxW = 290;
  const left =
    typeof window === "undefined"
      ? tip.x + 14
      : Math.min(window.innerWidth - maxW - 14, tip.x + 14);
  const top = Math.max(12, tip.y - 62);
  return (
    <div
      role="tooltip"
      className="pointer-events-none fixed z-50 max-w-[290px] rounded-lg border border-line-strong bg-surface-raised px-3 py-2 text-xs shadow-(--ah-shadow-popover)"
      style={{ left, top }}
    >
      <div className="font-semibold text-ink">{tip.title}</div>
      {tip.detail !== undefined && tip.detail !== "" && (
        <div className="mt-0.5 whitespace-pre-line text-ink-muted leading-relaxed">
          {tip.detail}
        </div>
      )}
    </div>
  );
}

export function tooltipHandlers(
  setTip: (tip: TooltipState | undefined) => void,
  title: string,
  detail?: string,
) {
  return {
    onPointerEnter: (e: ReactPointerEvent) => setTip({ x: e.clientX, y: e.clientY, title, detail }),
    onPointerMove: (e: ReactPointerEvent) => setTip({ x: e.clientX, y: e.clientY, title, detail }),
    onPointerLeave: () => setTip(undefined),
  };
}

export async function copyToClipboard(text: string, message = "已复制到剪贴板") {
  try {
    await navigator.clipboard.writeText(text);
    useApp.getState().toast(message, "info");
  } catch {
    useApp.getState().toast("复制失败，请手动选中复制", "error");
  }
}
