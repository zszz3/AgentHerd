// Shared types, icon map, and helpers for the 信箱 workspace.

import type { MailboxKind } from "@agentherd/host/api";
import {
  AlarmClock,
  Briefcase,
  Flame,
  GitBranch,
  type LucideIcon,
  Mail,
  MessageCircle,
  Rss,
  SquareTerminal,
} from "lucide-react";
import { useApp } from "../../store";

export type MailboxScope =
  | { type: "all" }
  | { type: "source"; id: string }
  | { type: "timer"; id: string }
  | { type: "watches" };

export const KIND_ICONS: Record<MailboxKind, LucideIcon> = {
  github: GitBranch,
  work: Briefcase,
  mail: Mail,
  social: MessageCircle,
  rss: Rss,
  hn: Flame,
  script: SquareTerminal,
  timer: AlarmClock,
};

export const MONITOR_KINDS: readonly MailboxKind[] = [
  "github",
  "work",
  "mail",
  "social",
  "rss",
  "hn",
  "script",
];

export function copyToClipboard(text: string, label = "已复制到剪贴板"): void {
  void navigator.clipboard
    ?.writeText(text)
    .then(() => useApp.getState().toast(label, "info"))
    .catch(() => useApp.getState().toast("复制失败", "error"));
}
