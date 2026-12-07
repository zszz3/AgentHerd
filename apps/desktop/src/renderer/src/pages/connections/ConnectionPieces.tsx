// Small reusable visual pieces shared by 我的连接, 发现与扩展, and the slide-over inspector drawer.

import { Check, Copy, Puzzle, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Badge } from "../../components/ui";
import type { CapabilitySpec, ConnectionTone } from "../../connections";
import { useApp } from "../../store";

export function DrawerShell({
  header,
  body,
  footer,
  onClose,
}: {
  header: ReactNode;
  body: ReactNode;
  footer: ReactNode;
  onClose: () => void;
}) {
  return (
    <>
      <div className="flex shrink-0 items-start justify-between gap-3 border-line border-b px-5 py-4">
        <div className="min-w-0 flex-1">{header}</div>
        <button
          type="button"
          aria-label="关闭"
          onClick={onClose}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
        >
          <X size={15} />
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">{body}</div>
      <div className="flex shrink-0 items-center justify-between gap-2 border-line border-t px-5 py-3">
        {footer}
      </div>
    </>
  );
}

export function badgeTone(tone: ConnectionTone): "gray" | "green" | "amber" | "red" | "blue" {
  return tone === "purple" ? "blue" : tone;
}

const TILE_TONE_CLASS: Record<ConnectionTone, string> = {
  gray: "bg-control-hover text-ink-2",
  green: "bg-success-soft text-success-text",
  amber: "bg-warning-soft text-warning-text",
  red: "bg-danger-soft text-danger-text",
  blue: "bg-accent-soft text-accent-text",
  purple: "bg-accent-soft text-accent-text",
};

export function ConnectionTile({
  tile,
  logo,
  tone = "gray",
  size = "md",
  isPlugin = false,
}: {
  tile: string;
  logo?: string;
  tone?: ConnectionTone;
  size?: "md" | "lg";
  isPlugin?: boolean;
}) {
  const [broken, setBroken] = useState(false);
  const dim = size === "lg" ? "h-10 w-10 rounded-[10px] text-[15px]" : "h-8 w-8 rounded-lg text-sm";

  if (logo !== undefined && logo !== "" && !broken) {
    return (
      <img
        src={logo}
        alt=""
        onError={() => setBroken(true)}
        className={`${dim} shrink-0 border border-line bg-white object-contain p-1.5`}
      />
    );
  }
  return (
    <span
      className={`flex ${dim} shrink-0 items-center justify-center font-semibold ${TILE_TONE_CLASS[tone]}`}
    >
      {isPlugin ? <Puzzle size={size === "lg" ? 17 : 15} strokeWidth={1.8} /> : tile}
    </span>
  );
}

export function copyPromptText(text: string, label = "已复制话术，可直接发给主管"): void {
  void navigator.clipboard
    ?.writeText(text)
    .then(() => useApp.getState().toast(label, "info"))
    .catch(() => useApp.getState().toast("复制失败", "error"));
}

export function CopyablePrompt({ text, label = "复制话术" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center justify-between gap-2.5 rounded-lg border border-line bg-inset px-3 py-2 text-ink-2 text-xs">
      <span className="selectable min-w-0 flex-1 leading-relaxed">「{text}」</span>
      <button
        type="button"
        onClick={() => {
          copyPromptText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        }}
        className="inline-flex shrink-0 items-center gap-1 text-accent-text hover:underline"
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
        {copied ? "已复制" : label}
      </button>
    </div>
  );
}

export function CapabilitiesCard({ spec }: { spec: CapabilitySpec }) {
  return (
    <div className="space-y-3 rounded-card border border-line bg-surface p-4">
      <div className="font-semibold text-ink-2 text-xs">能力与审批边界</div>
      <div className="flex items-start gap-2.5">
        <span className="w-12 shrink-0 pt-0.5 text-ink-muted text-xs">直接做</span>
        <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
          {spec.reads.map((r) => (
            <Badge key={r}>{r}</Badge>
          ))}
        </div>
      </div>
      {spec.writes.length > 0 && (
        <div className="flex items-start gap-2.5">
          <span className="w-12 shrink-0 pt-0.5 text-ink-muted text-xs">先问你</span>
          <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
            {spec.writes.map((w) => (
              <Badge key={w} tone="amber">
                {w}
              </Badge>
            ))}
          </div>
        </div>
      )}
      {spec.example !== "" && <CopyablePrompt text={spec.example} />}
    </div>
  );
}
