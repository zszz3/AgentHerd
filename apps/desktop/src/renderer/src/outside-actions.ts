// What the task page says about a task's outside actions (ADR 0115).

import type { OutsideActionView } from "@agentherd/host/api";
import type { Tone } from "./components/ui";

export const OUTSIDE_STATE: Record<OutsideActionView["state"], { text: string; tone: Tone }> = {
  started: { text: "进行中", tone: "blue" },
  done: { text: "已完成", tone: "green" },
  failed: { text: "没做成", tone: "gray" },
  unsure: { text: "不确定", tone: "amber" },
};

export const OUTSIDE_KIND: Record<OutsideActionView["kind"], string> = {
  app: "应用",
  command: "命令",
  publish: "推送",
};

/** The line beside the card's title: how many, and how many nobody saw end. */
export function outsideSummary(actions: readonly OutsideActionView[]): string {
  const unsure = actions.filter((a) => a.state === "unsure").length;
  return unsure === 0 ? `${actions.length} 项` : `${actions.length} 项，${unsure} 项不确定`;
}

/** Unsure ones first, then the newest. */
export function sortedOutside(actions: readonly OutsideActionView[]): OutsideActionView[] {
  return [...actions].sort((a, b) => {
    const ua = a.state === "unsure" ? 0 : 1;
    const ub = b.state === "unsure" ? 0 : 1;
    if (ua !== ub) return ua - ub;
    return b.startedAt.localeCompare(a.startedAt);
  });
}

export const UNSURE_HINT =
  "不确定：开始了，但 AgentHerd 或 Agent 中途停了、或者调用超时，没看到结果。任务接着做时，会先让 Agent 核对做没做过，再决定要不要重做。";
