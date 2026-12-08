import { describe, expect, it, vi } from "vitest";
import type { ReportBody, SummaryAnswer } from "../src/report.ts";
import {
  formatDuration,
  replyHint,
  reportBody,
  reportView,
  summaryPrompt,
  withFiles,
} from "../src/report.ts";
import type { Task } from "../src/tasks.ts";

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t1",
    title: "T",
    project: "P",
    agent: "A",
    stage: "done",
    lastReport: "",
    startedAt: "2026-11-04T00:00:00.000Z",
    updatedAt: "2026-11-04T00:00:00.000Z",
    automaticDecisions: [],
    ...over,
  };
}

describe("reportBody", () => {
  it("returns a short reply verbatim without asking for a summary", async () => {
    const askSummary = vi.fn();
    const result = await reportBody("All done", askSummary);
    expect(result).toEqual({ body: "All done", summarized: false });
    expect(askSummary).not.toHaveBeenCalled();
  });

  it("uses the placeholder for an empty reply", async () => {
    const askSummary = vi.fn();
    expect(await reportBody("", askSummary)).toEqual({ body: "(no reply)", summarized: false });
    expect(await reportBody("   \n", askSummary)).toEqual({
      body: "(no reply)",
      summarized: false,
    });
    expect(askSummary).not.toHaveBeenCalled();
  });

  const long = Array.from({ length: 150 }, (_, i) => `word${i}`).join(" ");

  it("uses a good summary for a long reply, keeping the trimmed full reply", async () => {
    const reply = `  ${long}  `;
    const result = await reportBody(
      reply,
      async (): Promise<SummaryAnswer> => ({
        text: "a concise summary",
        toolCalls: 0,
      }),
    );
    expect(result).toEqual({
      body: "a concise summary",
      summarized: true,
      fullReply: reply.trim(),
    });
  });

  it("puts the agent's own herd_report summary first and keeps the reply (ADR 0049)", async () => {
    const askSummary = vi.fn();
    expect(
      await reportBody(long, askSummary, { summary: "Fixed the bug; please merge PR #3." }),
    ).toEqual({
      body: "Fixed the bug; please merge PR #3.",
      summarized: true,
      fullReply: long,
    });
    expect(await reportBody("Done.", askSummary, { summary: "Done." })).toEqual({
      body: "Done.",
      summarized: false,
    });
    expect(askSummary).not.toHaveBeenCalled();
  });

  it("skips an own summary that is too long", async () => {
    const result = await reportBody("Short reply.", vi.fn(), { summary: long });
    expect(result).toEqual({ body: "Short reply.", summarized: false });
  });

  it("counts Chinese in words, not characters", async () => {
    const zh = "把设置页的保存按钮改好了，测试都通过。".repeat(6);
    expect(zh.length).toBeGreaterThan(100);
    const askSummary = vi.fn();
    expect(await reportBody(zh, askSummary)).toEqual({ body: zh, summarized: false });
    expect(askSummary).not.toHaveBeenCalled();
  });

  for (const [why, answer] of [
    ["called tools", { text: "a summary", toolCalls: 1 }],
    ["is empty", { text: "   ", toolCalls: 0 }],
    ["is too long", { text: long, toolCalls: 0 }],
  ] as const) {
    it(`cuts the reply to the limit when the summary ${why}`, async () => {
      const result = await reportBody(long, async (): Promise<SummaryAnswer> => answer);
      expect(result.summarized).toBe(true);
      expect(result.fullReply).toBe(long);
      expect(result.body.endsWith("…")).toBe(true);
      expect(result.body.startsWith("word0 word1")).toBe(true);
      expect(result.body).toContain("word99");
      expect(result.body).not.toContain("word100");
    });
  }

  it("cuts the reply when askSummary throws", async () => {
    const result = await reportBody(long, async () => {
      throw new Error("boom");
    });
    expect(result).toMatchObject({ summarized: true, fullReply: long });
    expect(result.body).not.toContain("word100");
  });

  it("cuts text without word breaks too", async () => {
    const blob = "x".repeat(2000);
    const result = await reportBody(blob, async () => ({ text: "", toolCalls: 0 }));
    expect(result.body.length).toBeLessThan(900);
    expect(result.fullReply).toBe(blob);
  });
});

describe("summaryPrompt", () => {
  it("names AgentHerd, the limit, and forbids tools", () => {
    const prompt = summaryPrompt(250);
    expect(prompt).toContain("[AgentHerd]");
    expect(prompt).toContain("250");
    expect(prompt).toContain("Do not call tools.");
  });
});

describe("replyHint", () => {
  it("names the character limit", () => {
    const hint = replyHint(300);
    expect(hint).toContain("[AgentHerd]");
    expect(hint).toContain("300");
  });
});

describe("formatDuration", () => {
  it("formats seconds, minutes, and hours", () => {
    expect(formatDuration(40_000)).toBe("40s");
    expect(formatDuration(12 * 60_000)).toBe("12m");
    expect(formatDuration(65 * 60_000)).toBe("1h 5m");
    expect(formatDuration(0)).toBe("0s");
  });
});

describe("reportView", () => {
  const now = new Date("2026-11-04T00:00:40.000Z");
  const body: ReportBody = { body: "b", summarized: false };

  it("builds a Done title with project, agent, and duration", () => {
    const view = reportView(task(), body, now);
    expect(view.title).toBe("T");
    expect(view.subtitle).toBe("Done · P · A · 40s");
  });

  it("builds a Failed title for a failed stage", () => {
    const view = reportView(task({ stage: "failed" }), body, now);
    expect(view.subtitle).toBe("Failed · P · A · 40s");
  });

  it("copies the automatic decisions", () => {
    const t = task({ automaticDecisions: ["Allowed by rule r1: npm test"] });
    const view = reportView(t, body, now);
    expect(view.automaticDecisions).toEqual(["Allowed by rule r1: npm test"]);
    expect(view.automaticDecisions).not.toBe(t.automaticDecisions);
  });

  it("includes fullReply only when given", () => {
    expect("fullReply" in reportView(task(), body, now)).toBe(false);
    const withFull = reportView(task(), { body: "b", summarized: true, fullReply: "full" }, now);
    expect(withFull.fullReply).toBe("full");
  });
});

describe("withFiles (ADR 0108)", () => {
  const doc = { path: "/d/a/index.md", title: "A", desc: "在 App 的「文档」页也能看" };

  it("adds the files as one herd-ui fence of file items after the body", () => {
    expect(withFiles("写好了", [doc, { path: "/d/b.md", title: "B" }])).toBe(
      `写好了\n\n\`\`\`herd-ui\n${JSON.stringify({
        items: [
          { type: "file", ...doc },
          { type: "file", path: "/d/b.md", title: "B" },
        ],
      })}\n\`\`\``,
    );
    expect(withFiles("写好了", [])).toBe("写好了");
  });

  it("leaves out a file the body already shows as a file item", () => {
    const body = `写好了\n\n\`\`\`herd-ui\n{"items":[{"type":"file","path":"/d/a/index.md","title":"A"}]}\n\`\`\`\n\n要不要同步到飞书？`;
    expect(withFiles(body, [doc])).toBe(body);
    // A path only named in the words still gets its item.
    expect(withFiles("在 /d/a/index.md", [doc])).toContain('"type":"file"');
  });
});
