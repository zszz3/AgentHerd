// What the 测试 button on a model service card says: every model of the service is tried with the
// saved key or sign-in, and the card shows one line for the whole service.

import type { ModelTest } from "@agentherd/host/api";
import type { Tone } from "./components/ui";

/** One model's answer to the test. */
export interface ModelOutcome {
  model: string;
  test: ModelTest;
}

/** The line a card shows after a test, and the per-model detail in its tooltip. */
export interface TestLine {
  tone: Tone;
  text: string;
  detail: string;
}

const SHORT_MAX = 40;

/** A service's error in a few words: known ones in plain Chinese, others cut short. */
export function shortError(message: string): string {
  const text = message.trim().replace(/\s+/g, " ");
  if (/timed out|timeout|aborted/i.test(text)) return "超时没响应";
  if (/ENOTFOUND|getaddrinfo/i.test(text)) return "找不到这个地址";
  if (/ECONNREFUSED/i.test(text)) return "连不上（连接被拒绝）";
  if (/overloaded/i.test(text)) return "服务忙（overloaded）";
  if (text.length <= SHORT_MAX) return text;
  return `${text.slice(0, SHORT_MAX - 1)}…`;
}

/** The line for a finished test of every model of one service. */
export function testLine(outcomes: readonly ModelOutcome[]): TestLine {
  const detail = outcomes
    .map((o) => `${o.model}：${o.test.ok ? "可用" : o.test.message.trim()}`)
    .join("\n");
  const failed = outcomes.flatMap((o) => (o.test.ok ? [] : [o.test.message]));
  const total = outcomes.length;
  if (failed.length === 0) {
    return { tone: "green", text: total === 1 ? "可用" : `${total} 个模型都可用`, detail };
  }
  if (failed.length < total) {
    return { tone: "amber", text: `${total - failed.length}/${total} 个模型可用`, detail };
  }
  const reasons = new Set(failed.map(shortError));
  const reason = reasons.size === 1 ? [...reasons][0] : "原因见详情";
  return { tone: "red", text: `不可用：${reason}`, detail };
}
