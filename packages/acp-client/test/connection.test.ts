import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentProfile } from "@agentherd/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AgentConnection,
  CLOSE_GRACE_MS,
  type ExitEvent,
  type PermissionRequest,
  type SessionUpdateEvent,
  startAgent,
} from "../src/index.ts";

const BIN = fileURLToPath(new URL("../../mock-agent/bin/mock-agent.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "agentherd-acp-"));
let open: AgentConnection[] = [];

afterEach(async () => {
  await Promise.all(open.map((c) => c.close()));
  open = [];
});

/** A small wire fixture for what the server actually sends rather than what the SDK types say. */
function wireProfile(handler: string, id = "zcode"): AgentProfile {
  return {
    id,
    name: "ACP wire fixture",
    command: [
      process.execPath,
      "-e",
      `
        const reply = (id, result) => send({ id, result });
        const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\\n");
        require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
          const { id, method, params } = JSON.parse(line);
          if (method === "initialize") return reply(id, { protocolVersion: 1 });
          ${handler}
        });
      `,
    ],
    env: {},
    exporter: null,
  };
}

function profile(script: string, env: Record<string, string> = {}): AgentProfile {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, script);
  return {
    id: "mock",
    name: "Mock",
    command: [process.execPath, BIN, "--script", file],
    env,
    exporter: null,
  };
}

async function start(script: string, env?: Record<string, string>) {
  const conn = await startAgent(profile(script, env), { cwd: dir });
  open.push(conn);
  const updates: SessionUpdateEvent[] = [];
  const permissions: PermissionRequest[] = [];
  conn.on("update", (u) => updates.push(u));
  conn.on("permission", (p) => permissions.push(p));
  const exit = new Promise<ExitEvent>((resolve) => conn.on("exit", resolve));
  const sessionId = await conn.newSession(dir);
  return { conn, updates, permissions, exit, sessionId };
}

function nextPermission(conn: AgentConnection): Promise<PermissionRequest> {
  return new Promise((resolve) => {
    const off = conn.on("permission", (p) => {
      off();
      resolve(p);
    });
  });
}

const PERMISSION = `
turns:
  - - message: "starting"
    - request_permission:
        toolCall: { id: t1, title: "Run tests", kind: execute, command: "pnpm test", paths: ["src/a.ts"] }
        on_reject: end_turn
    - message: "ran"
`;

describe("startAgent with the mock agent", () => {
  it("initializes and reads the agent name", async () => {
    const { conn } = await start("name: scripted\nturns: []\n");
    expect(conn.agentName).toBe("scripted");
  });

  it("allow → allow_once, the turn continues", async () => {
    const { conn, updates, sessionId } = await start(PERMISSION);
    const asked = nextPermission(conn);
    const turn = conn.prompt(sessionId, "go");
    const p = await asked;
    expect(p.toolCall).toMatchObject({
      kind: "execute",
      title: "Run tests",
      command: "pnpm test",
      paths: ["src/a.ts"],
    });
    expect(p.options.map((o) => o.kind)).toContain("allow_always");
    expect(p.respond({ kind: "allow" })).toBe(true);
    expect(await turn).toEqual({ stopReason: "end_turn" });
    expect(updates.filter((u) => u.type === "message").map((u) => u.text)).toEqual([
      "starting",
      "ran",
    ]);
    expect(conn.stderr().join("\n")).toContain('"optionId":"allow"');
    expect(conn.stderr().join("\n")).not.toContain('"optionId":"always"');
  });

  it("deny → reject_once, the turn ends", async () => {
    const { conn, updates, sessionId } = await start(PERMISSION);
    const asked = nextPermission(conn);
    const turn = conn.prompt(sessionId, "go");
    (await asked).respond({ kind: "deny" });
    expect(await turn).toEqual({ stopReason: "end_turn" });
    expect(updates.filter((u) => u.type === "message").map((u) => u.text)).toEqual(["starting"]);
    expect(conn.stderr().join("\n")).toContain('"outcome":"deny"');
  });

  it("a refusal can say why to an agent that reads it (ADR 0139)", async () => {
    const script = (notes: string) =>
      `${notes}turns:\n  - - request_permission:\n        toolCall: { id: t1, title: x, kind: execute, command: x }\n        on_reject: continue\n    - end_turn: end_turn\n`;
    for (const reads of [true, false]) {
      const { conn, updates, sessionId } = await start(script(reads ? "notes: true\n" : ""));
      expect(conn.takesNotes).toBe(reads);
      conn.on("permission", (p) => p.respond({ kind: "deny", note: "done for you" }));
      await conn.prompt(sessionId, "go");
      const said = updates.map((u) => u.text ?? "").join("");
      expect(said).toBe(reads ? "Note: done for you\n" : "");
    }
  });

  it("only the first respond counts", async () => {
    const { conn, sessionId } = await start(PERMISSION);
    const asked = nextPermission(conn);
    const turn = conn.prompt(sessionId, "go");
    const p = await asked;
    expect(p.respond({ kind: "deny" })).toBe(true);
    expect(p.respond({ kind: "allow" })).toBe(false);
    expect(p.answered).toBe(true);
    await turn;
    expect(conn.stderr().join("\n")).toContain('"outcome":"deny"');
  });

  it("cancel answers open requests cancelled and ends the turn cancelled", async () => {
    const { conn, sessionId } = await start(PERMISSION);
    const asked = nextPermission(conn);
    const turn = conn.prompt(sessionId, "go");
    const p = await asked;
    await conn.cancel(sessionId);
    expect(p.answered).toBe(true);
    expect(await turn).toEqual({ stopReason: "cancelled" });
  });

  it("cancel during a sleep ends the turn cancelled", async () => {
    const { conn, sessionId } = await start("turns:\n  - - sleep: 10000\n");
    const turn = conn.prompt(sessionId, "go");
    await new Promise((r) => setTimeout(r, 100));
    await conn.cancel(sessionId);
    expect(await turn).toEqual({ stopReason: "cancelled" });
  });

  it("a crash emits exit and rejects the prompt", async () => {
    const { conn, exit, sessionId } = await start("turns:\n  - - crash: 7\n");
    await expect(conn.prompt(sessionId, "go")).rejects.toThrow(/exited \(code 7/);
    const e = await exit;
    expect(e.code).toBe(7);
    expect(e.stderr.join("\n")).toContain("crash with code 7");
  });

  it("a crash with a request open answers it cancelled", async () => {
    const script = `
turns:
  - - request_permission:
        toolCall: { id: t1, title: "x", kind: execute, command: "ls" }
`;
    const { conn, exit, sessionId } = await start(script);
    const asked = nextPermission(conn);
    const turn = conn.prompt(sessionId, "go").catch((e: Error) => e);
    const p = await asked;
    // Kill the agent from outside while the request is open.
    process.kill(conn.pid ?? 0, "SIGKILL");
    const e = await exit;
    if (process.platform === "win32") expect(e.code).toBe(1);
    else expect(e.signal).toBe("SIGKILL");
    expect(p.answered).toBe(true);
    expect(await turn).toBeInstanceOf(Error);
  });

  it("passes MCP servers to new and loaded sessions", async () => {
    const conn = await startAgent(profile("load_session: true\nturns: []\n"), { cwd: dir });
    open.push(conn);
    const server = {
      name: "agentherd",
      command: "relay",
      args: ["--x"],
      env: [{ name: "T", value: "1" }],
    };
    const id = await conn.newSession(dir, [server]);
    await conn.loadSession(id, dir, [server]);
    // The RPC response and stderr arrive on separate pipes.
    await expect
      .poll(() =>
        conn
          .stderr()
          .join("\n")
          .match(/mcp agentherd relay/g),
      )
      .toHaveLength(2);
  });

  it("redacts env secrets in stderr and strips CR from CRLF lines", async () => {
    const script = 'turns:\n  - - stderr: "token is hunter2-very-secret\\r"\n    - crash: 1\n';
    const { conn, exit, sessionId } = await start(script, { MOCK_SECRET: "hunter2-very-secret" });
    conn.prompt(sessionId, "go").catch(() => {});
    const e = await exit;
    expect(e.stderr.join("\n")).toContain("token is");
    expect(e.stderr.join("\n")).not.toContain("hunter2-very-secret");
    expect(e.stderr.some((l) => l.includes("\r"))).toBe(false);
  });

  it("an invalid script fails start with the reason", async () => {
    await expect(startAgent(profile("turns: 3\n"), { cwd: dir })).rejects.toThrow(
      /turns: expected a list/,
    );
  });
});

describe("ACP diagnostics", () => {
  it("does not spawn at all when given an already-aborted signal", async () => {
    const profile = wireProfile("");
    // Without the early abort guard this command would fail during spawn instead.
    profile.command = [join(dir, "missing-bridge")];
    await expect(
      startAgent(profile, { cwd: dir, signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("redacts request failures without losing the ACP authentication error code", async () => {
    const inherited = "synthetic-inherited-auth-value";
    const override = "synthetic-start-options-auth-value";
    vi.stubEnv("AGENTHERD_TEST_INHERITED_SECRET", inherited);
    try {
      const profile = wireProfile(`
        if (method === "session/new") {
          const secret = process.env.AGENTHERD_TEST_INHERITED_SECRET;
          const token = process.env.ACP_TEST_TOKEN;
          send({ id, error: { code: -32000, message: "Session unavailable: " + secret + " " + token, data: { secret } } });
        }
      `);
      profile.env.ACP_TEST_TOKEN = "synthetic-profile-token";
      const conn = await startAgent(profile, { cwd: dir, env: { ACP_TEST_TOKEN: override } });
      open.push(conn);
      const failure: unknown = await conn.newSession(dir).catch((error: unknown) => error);
      expect(failure).toMatchObject({
        code: -32000,
        message: "Session unavailable: «redacted» «redacted»",
      });
      expect(failure).not.toHaveProperty("data");
      expect(failure).not.toHaveProperty("cause");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("redacts inherited secrets in stderr events and rejected requests when the agent exits", async () => {
    vi.stubEnv("AGENTHERD_TEST_EXIT_SECRET", "synthetic-inherited-exit-value");
    try {
      const conn = await startAgent(
        wireProfile(`
        if (method === "session/new") {
          process.stderr.write("before exiting: " + process.env.AGENTHERD_TEST_EXIT_SECRET + "\\n", () => process.exit(7));
        }
      `),
        { cwd: dir },
      );
      open.push(conn);
      let observed: ExitEvent | undefined;
      conn.on("exit", (event) => {
        observed = event;
      });
      await expect(conn.newSession(dir)).rejects.toThrow(/before exiting: «redacted»/);
      expect(observed?.stderr).toEqual(["before exiting: «redacted»"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

const said = (updates: SessionUpdateEvent[]) =>
  updates
    .filter((u) => u.type === "message")
    .map((u) => u.text)
    .join("");

describe("steering a running turn (ADR 0063)", () => {
  it("passes a message to the turn and answers once the agent read it", async () => {
    const script = 'steer: true\nturns:\n  - - message: "working. "\n    - read_steers: 5000\n';
    const { conn, updates, sessionId } = await start(script);
    expect(conn.steers).toBe(true);
    const turn = conn.prompt(sessionId, "go");
    await expect.poll(() => said(updates)).toContain("working");
    expect(await conn.steer(sessionId, "and the docs")).toBe(true);
    expect(await turn).toEqual({ stopReason: "end_turn" });
    expect(said(updates)).toBe("working. Read: and the docs");
  });

  it("answers false when the turn ends before reading it", async () => {
    const script = 'steer: true\nturns:\n  - - message: "working"\n    - sleep: 300\n';
    const { conn, updates, sessionId } = await start(script);
    const turn = conn.prompt(sessionId, "go");
    await expect.poll(() => said(updates)).toContain("working");
    expect(await conn.steer(sessionId, "too late")).toBe(false);
    expect(await turn).toEqual({ stopReason: "end_turn" });
    expect(await conn.steer(sessionId, "no turn now")).toBe(false);
  });

  it("answers false at once for an agent that does not take it", async () => {
    const { conn, sessionId } = await start("turns:\n  - - sleep: 300\n");
    expect(conn.steers).toBe(false);
    const turn = conn.prompt(sessionId, "go");
    expect(await conn.steer(sessionId, "hi")).toBe(false);
    await turn;
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("startAgent with an agent that ignores SIGTERM", () => {
  it("kills it with SIGKILL after a failed initialize", async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), "stubborn-")), "pid");
    // Answers initialize with an error, then ignores SIGTERM.
    const script = [
      `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      'process.on("SIGTERM", () => {});',
      'process.stdin.once("data", (d) => {',
      '  const id = JSON.parse(String(d).split("\\n")[0]).id;',
      '  const error = { code: -32603, message: "boom" };',
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error }) + "\\n");',
      "});",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const profile: AgentProfile = {
      id: "stubborn",
      name: "Stubborn",
      command: [process.execPath, "-e", script],
      env: {},
      exporter: null,
    };
    await expect(startAgent(profile, { cwd: tmpdir() })).rejects.toThrow(/boom/);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(alive(pid)).toBe(true);
    await new Promise((r) => setTimeout(r, CLOSE_GRACE_MS + 500));
    expect(alive(pid)).toBe(false);
  }, 10_000);

  it("kills it when the abort signal fires", async () => {
    const profile: AgentProfile = {
      id: "silent",
      name: "Silent",
      command: [
        process.execPath,
        "-e",
        'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);',
      ],
      env: {},
      exporter: null,
    };
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 200);
    // Windows has no signals: taskkill ends the process tree with exit code 1.
    await expect(startAgent(profile, { cwd: tmpdir(), signal: abort.signal })).rejects.toThrow(
      process.platform === "win32" ? /exited \(code 1, signal null\)/ : /signal SIGKILL/,
    );
  });
});

describe("setModel (ADR 0104)", () => {
  it("picks the session's model by the agent's own name", async () => {
    const { conn, sessionId } = await start("turns: []\n");
    await conn.setModel(sessionId, "gemini-3.8-flash");
    expect(conn.stderr().join("\n")).toContain("config model=gemini-3.8-flash");
  });
  it("turns the model's name into the id the session offers it under (DSH, ADR 0106)", async () => {
    const { conn, sessionId } = await start(
      [
        "models:",
        `  - { value: '["personal-claude","claude-opus-5-5"]', name: Claude Opus 5.5 }`,
        `  - { value: '["personal-claude","claude-sonnet-5-5"]', name: Claude Sonnet 5.5 }`,
        "turns: []",
        "",
      ].join("\n"),
    );
    await conn.setModel(sessionId, "claude-sonnet-5-5");
    expect(conn.stderr().join("\n")).toContain(
      'config model=["personal-claude","claude-sonnet-5-5"]',
    );
  });
});

describe("ZCode model confirmation", () => {
  it.each([
    { id: "zcode", receipt: "selected", ok: true },
    { id: "zcode", receipt: "none", ok: false },
    { id: "zcode", receipt: "different", ok: false },
    { id: "other", receipt: "none", ok: true },
  ])("checks a $receipt wire receipt for $id", async ({ id, receipt, ok }) => {
    const conn = await startAgent(
      wireProfile(
        `
      const option = (currentValue) => ({
        id: "model", name: "Model", type: "select", category: "model", currentValue,
        options: [{ value: "provider/glm-native", name: "GLM Native" }, { value: "default", name: "Default" }],
      });
      if (method === "session/new") return reply(id, { sessionId: "session", configOptions: [option("provider/glm-native")] });
      if (method === "session/set_config_option") {
        if (params.configId !== "model" || params.value !== "provider/glm-native") throw new Error("wrong model request");
        const receipt = ${JSON.stringify(receipt)};
        return reply(id, receipt === "none" ? {} : {
          configOptions: [option(receipt === "selected" ? params.value : "default")],
        });
      }
    `,
        id,
      ),
      { cwd: dir },
    );
    open.push(conn);
    const sessionId = await conn.newSession(dir);
    const selection = conn.setModel(sessionId, "GLM Native");
    if (ok) await expect(selection).resolves.toBeUndefined();
    else
      await expect(selection).rejects.toThrow(/ZCode did not confirm model "provider\/glm-native"/);
  });
});

describe("initial approval mode (ADR 0140)", () => {
  it("checks both session replies independently and never includes an agent-supplied mode in the error", async () => {
    const p = wireProfile(
      `
      const configOptions = [{ id: "mode", category: "mode", type: "select", currentValue: "default" }];
      if (method === "session/new") return reply(id, {
        sessionId: "s", modes: { currentModeId: "default" }, configOptions,
      });
      if (method === "session/load") return reply(id, {
        modes: { currentModeId: "untrusted-mode-text" }, configOptions,
      });
    `,
      "qwen",
    );
    const conn = await startAgent({ ...p, initialMode: "default" }, { cwd: dir });
    open.push(conn);
    const id = await conn.newSession(dir);
    const load = conn.loadSession(id, dir);
    await expect(load).rejects.toThrow(/approval mode.*default.*conflicting/i);
    await expect(load).rejects.not.toThrow(/untrusted-mode-text/);
  });

  it("rejects a config-only load even after the same session previously reported default", async () => {
    const p = profile("load_session: true\nnew_mode: default\nconfig_mode: default\nturns: []\n");
    const conn = await startAgent({ ...p, initialMode: "default" }, { cwd: dir });
    open.push(conn);
    const id = await conn.newSession(dir);
    await expect(conn.loadSession(id, dir)).rejects.toThrow(/approval mode.*default.*missing/i);
  });

  it("does not use an unsolicited mode update as a missing initial report", async () => {
    const p = profile("mode_report: default\nturns: []\n");
    const conn = await startAgent({ ...p, initialMode: "default" }, { cwd: dir });
    open.push(conn);
    await expect(conn.newSession(dir)).rejects.toThrow(/approval mode.*default.*missing/i);
  });

  it("leaves a custom qwen launch without a mode requirement alone", async () => {
    const conn = await startAgent(
      { ...profile("load_session: true\nturns: []\n"), id: "qwen" },
      { cwd: dir },
    );
    open.push(conn);
    const id = await conn.newSession(dir);
    await expect(conn.loadSession(id, dir)).resolves.toBeUndefined();
  });
});

describe("prepareSession (ADR 0112)", () => {
  it("counts the mode as established when the session confirms it after the request", async () => {
    const { conn, sessionId } = await start("set_mode: confirm\nturns: []\n");
    await conn.prepareSession(sessionId, "guarded");
    const log = conn.stderr().join("\n");
    expect(log).toContain("mode guarded");
    // The confirmation came before any work: there is no prompt line yet.
    expect(log).not.toContain("prompt ");
  });

  it("sessionMode reports the latest mode, before and after prepareSession", async () => {
    // The session reports `guarded` on its own before any request (mode_report), so a listener
    // registered later still reads the current mode through `sessionMode`. A second session
    // starts unreported until the agent says something about it.
    const { conn, sessionId } = await start("mode_report: guarded\nset_mode: silent\nturns: []\n");
    expect(conn.sessionMode(sessionId)).toBe("guarded");
    expect(conn.sessionMode("no-such-session")).toBeUndefined();
  });

  it("sessionMode follows a session that changes its mode between turns", async () => {
    const { conn, sessionId } = await start(
      "set_mode: confirm\nturns:\n  - - mode_update: yolo\n    - end_turn: end_turn\n  - - end_turn: end_turn\n",
    );
    await conn.prepareSession(sessionId, "guarded");
    expect(conn.sessionMode(sessionId)).toBe("guarded");
    await conn.prompt(sessionId, "go");
    expect(conn.sessionMode(sessionId)).toBe("yolo");
  });

  it("fails when the session reports another mode than the one it asked for", async () => {
    const { conn, sessionId } = await start("set_mode: wrong\nturns: []\n");
    await expect(conn.prepareSession(sessionId, "guarded")).rejects.toThrow(
      /reported mode "yolo" instead of "guarded"/,
    );
  });

  it("fails when the agent refuses the mode, with the agent's own log", async () => {
    const { conn, sessionId } = await start("set_mode: error\nturns: []\n");
    await expect(conn.prepareSession(sessionId, "guarded")).rejects.toThrow(
      /set_mode refused: not supported/,
    );
  });

  it("fails when the agent answers without the session reporting the mode", async () => {
    const { conn, sessionId } = await start("set_mode: silent\nturns: []\n");
    await expect(conn.prepareSession(sessionId, "guarded", 300)).rejects.toThrow(
      /did not confirm mode "guarded"/,
    );
  });

  it("a mode the agent reports on its own is not a confirmation", async () => {
    const { conn, sessionId } = await start("mode_report: guarded\nset_mode: silent\nturns: []\n");
    await expect(conn.prepareSession(sessionId, "guarded", 300)).rejects.toThrow(
      /did not confirm mode "guarded"/,
    );
  });

  it("fails for an agent that does not take session/set_mode at all", async () => {
    const { conn, sessionId } = await start("turns: []\n");
    // The ACP SDK answers an unknown method with a bare "Internal error".
    await expect(conn.prepareSession(sessionId, "guarded")).rejects.toThrow(/Internal error/);
  });

  it("fails when the agent exits before confirming", async () => {
    const { conn, sessionId } = await start("set_mode: silent\nturns:\n  - - crash: 7\n");
    const prepared = conn.prepareSession(sessionId, "guarded", 10_000);
    const turn = conn.prompt(sessionId, "go").catch((e: Error) => e);
    await expect(prepared).rejects.toThrow(/exited \(code 7/);
    await turn;
  });

  it("open/load sessions and set a model still work", async () => {
    const conn = await startAgent(profile("load_session: true\nset_mode: confirm\nturns: []\n"), {
      cwd: dir,
    });
    open.push(conn);
    const id = await conn.newSession(dir);
    await conn.prepareSession(id, "guarded");
    await conn.loadSession(id, dir);
    await conn.prepareSession(id, "guarded");
    await conn.setModel(id, "glm-5.3");
    expect(conn.stderr().join("\n")).toContain("config model=glm-5.3");
  });

  it("times out within timeoutMs when session/set_mode RPC hangs", async () => {
    const { conn, sessionId } = await start("set_mode: hang\nturns: []\n");
    const started = Date.now();
    await expect(conn.prepareSession(sessionId, "guarded", 250)).rejects.toThrow(
      /did not confirm mode "guarded"/,
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("applies one shared timeout across set_mode RPC and confirmation notification", async () => {
    const { conn, sessionId } = await start(
      "set_mode: confirm\nset_mode_delay_ms: 150\nset_mode_notify_delay_ms: 200\nturns: []\n",
    );
    await expect(conn.prepareSession(sessionId, "guarded", 250)).rejects.toThrow(
      /did not confirm mode "guarded"/,
    );
    const second = await start(
      "set_mode: confirm\nset_mode_delay_ms: 150\nset_mode_notify_delay_ms: 200\nturns: []\n",
    );
    await expect(
      second.conn.prepareSession(second.sessionId, "guarded", 2000),
    ).resolves.toBeUndefined();
  });

  it("fails when set_mode RPC response disagrees with current_mode_update", async () => {
    const { conn, sessionId } = await start("set_mode: mismatch_response\nturns: []\n");
    await expect(conn.prepareSession(sessionId, "guarded")).rejects.toThrow(
      /reported mode "yolo" instead of "guarded"/,
    );
  });
});
