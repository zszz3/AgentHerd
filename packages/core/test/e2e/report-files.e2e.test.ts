// E2E-DOCS (ADR 0108): a document a task finished and names in its reply is shown on the task's
// report as a herd-ui `file` item, and the Herd says it is busy while a task could still report
// one, so the host holds the separate 「文档写好了」 line until then.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import type { AgentProfile, ReportView } from "@agentherd/protocol";
import { splitHerdUi } from "@agentherd/protocol/herd-ui";
import { afterEach, describe, expect, it } from "vitest";
import { Herd } from "../../src/herd.ts";
import type { ReportFile } from "../../src/report.ts";
import { Store } from "../../src/store.ts";

const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "agentherd-report-files-"));
const DOC = "/Users/me/.agentherd/docs/AI/构建常驻型智能体/index.md";
let herds: Herd[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
});

function profile(script: string): AgentProfile {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, script);
  return {
    id: "mock",
    name: "Mock",
    command: [process.execPath, BIN, "--script", file],
    env: {},
    exporter: null,
  };
}

async function setup(script: string, reportFiles: (text: string) => ReportFile[]) {
  const channel = new FakeChannel("owner");
  const herd = new Herd({
    home: dir,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    profiles: [profile(script)],
    store: Store.open(":memory:"),
    boardDebounceMs: 10,
    reportFiles,
  });
  herds.push(herd);
  await herd.start();
  return { channel, herd };
}

const reports = (c: FakeChannel) => c.ofKind("report").map((m) => m.view as ReportView);

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const SCRIPT = `
turns:
  - - sleep: 300
    - message: "译好了，写进了文档库：~/.agentherd/docs/AI/构建常驻型智能体/index.md"
    - end_turn: end_turn
`;

describe("E2E-DOCS: a finished document on the task's report (ADR 0108)", () => {
  it("shows the document the reply names as an 打开 item and is busy until the report is sent", async () => {
    const asked: string[] = [];
    const { channel, herd } = await setup(SCRIPT, (text) => {
      asked.push(text);
      return text.includes("构建常驻型智能体/index.md")
        ? [{ path: DOC, title: "构建常驻型智能体", desc: "在 App 的「文档」页也能看" }]
        : [];
    });
    expect(herd.busy()).toBe(false);
    await channel.say(`/run mock ${dir} 翻译文章`);
    await until(() => herd.busy());
    await until(() => reports(channel).length === 1);
    await until(() => !herd.busy());
    const body = reports(channel)[0]?.body ?? "";
    expect(body.startsWith("译好了，写进了文档库：")).toBe(true);
    const ui = splitHerdUi(body).filter((p) => p.kind === "ui");
    expect(ui).toHaveLength(1);
    expect(ui[0]?.kind === "ui" ? ui[0].spec.items : []).toEqual([
      { type: "file", path: DOC, title: "构建常驻型智能体", desc: "在 App 的「文档」页也能看" },
    ]);
    // Asked once, with the agent's reply in it.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("~/.agentherd/docs/AI/构建常驻型智能体/index.md");
  });

  it("leaves the body alone when the reply names no document", async () => {
    const { channel } = await setup(
      `
turns:
  - - message: "done, nothing to read"
    - end_turn: end_turn
`,
      () => [],
    );
    await channel.say(`/run mock ${dir} 小活`);
    await until(() => reports(channel).length === 1);
    expect(reports(channel)[0]?.body).toBe("done, nothing to read");
  });
});
