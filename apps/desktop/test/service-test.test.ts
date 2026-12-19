import { describe, expect, it } from "vitest";
import { shortError, testLine } from "../src/renderer/src/service-test";

const ok = (model: string) => ({ model, test: { ok: true as const, reply: "pong" } });
const bad = (model: string, message: string) => ({
  model,
  test: { ok: false as const, message },
});

describe("the 测试 line on a model service card", () => {
  it("is green when every model answers", () => {
    expect(testLine([ok("deepseek-flash")])).toMatchObject({ tone: "green", text: "可用" });
    expect(testLine([ok("a"), ok("b"), ok("c")])).toMatchObject({
      tone: "green",
      text: "3 个模型都可用",
    });
  });

  it("is amber and counts when only some models answer", () => {
    const line = testLine([ok("gpt-6-astra"), bad("claude-opus-5-5", "Request timed out.")]);
    expect(line).toMatchObject({ tone: "amber", text: "1/2 个模型可用" });
    expect(line.detail).toBe("gpt-6-astra：可用\nclaude-opus-5-5：Request timed out.");
  });

  it("is red and names the reason when no model answers", () => {
    expect(
      testLine([bad("a", "Request timed out."), bad("b", "Request timed out.")]),
    ).toMatchObject({ tone: "red", text: "不可用：超时没响应" });
    expect(testLine([bad("claude-opus-5-5", "403 API Key 所属分组已删除")])).toMatchObject({
      tone: "red",
      text: "不可用：403 API Key 所属分组已删除",
    });
    expect(testLine([bad("a", "Request timed out."), bad("b", "401 bad key")]).text).toBe(
      "不可用：原因见详情",
    );
  });

  it("puts common errors in plain words and cuts long ones", () => {
    expect(shortError("Request aborted")).toBe("超时没响应");
    expect(shortError("getaddrinfo ENOTFOUND ai-gw.example")).toBe("找不到这个地址");
    expect(shortError("connect ECONNREFUSED 127.0.0.1:3000")).toBe("连不上（连接被拒绝）");
    expect(shortError("Our servers are currently overloaded")).toBe("服务忙（overloaded）");
    const long = `400 ${"x".repeat(80)}`;
    expect(shortError(long)).toHaveLength(40);
    expect(shortError(long).endsWith("…")).toBe(true);
  });
});
