import type { DingTalkView } from "@agentherd/host/api";

/** A DingTalk status read wins only if no newer request started after it (a late read cannot undo a cancel). */
export function applyDingTalkView(current: number, started: number, next: DingTalkView) {
  return current === started ? next : undefined;
}
