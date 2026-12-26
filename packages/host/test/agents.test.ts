// Fetching agent CLIs (catalog.ts, runtimes.ts; used when the app is built), where the host finds
// them (Agents, ADR 0067) and the 验证 check, against a local HTTP server that serves fake archives.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentConnection } from "@agentherd/acp-client";
import { FakeChannel } from "@agentherd/channel-fake";
import { type AgentProfile, ZCODE_BRIDGE_MIN_VERSION } from "@agentherd/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { Agents } from "../src/agents.ts";
import { writeAntigravitySettings } from "../src/antigravity-home.ts";
import {
  AGENTS,
  type AgentDef,
  ANTIGRAVITY_DIR_NAME,
  agentProfile,
  CLAUDE_ACP_VERSION,
  CODEX_ACP_VERSION,
  claudeNativeBinary,
  codexNativeBinary,
  PI_VERSION,
} from "../src/catalog.ts";
import { writeConfig } from "../src/config.ts";
import { Host, type HostOptions } from "../src/host.ts";
import { agentEnv, DSH_MAC_BIN, dshAppBins, dshInstallDirs } from "../src/profiles.ts";
import { QWEN_MEMORY_ENV } from "../src/qwen-home.ts";
import { type ArchiveRelease, type Release, RuntimeStore, windowsTar } from "../src/runtimes.ts";
import { verifyProfile } from "../src/verify.ts";

const SCRIPT = fileURLToPath(new URL("../../mock-agent/scripts/approve.yaml", import.meta.url));
const MOCK_BIN = fileURLToPath(new URL("../../mock-agent/bin/mock-agent.ts", import.meta.url));
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** Serves `files` (path → bytes) on localhost; returns the base URL. */
async function serve(files: Record<string, Buffer>): Promise<string> {
  const server = createServer((req, res) => {
    const body = files[req.url ?? ""];
    if (body === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-length": body.length }).end(body);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const TOOL_BIN = process.platform === "win32" ? "tool/tool.cmd" : "tool/tool";

/** An archive with tool/tool (or tool/tool.cmd on Windows) printing `reported`. */
function fakeArchive(format: "tar.gz" | "zip", reported: string): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "fake-agent-"));
  mkdirSync(join(dir, "tool"));
  if (process.platform === "win32") {
    writeFileSync(join(dir, "tool", "tool.cmd"), `@echo off\r\necho ${reported}\r\n`);
  } else {
    writeFileSync(join(dir, "tool", "tool"), `#!/bin/sh\necho ${reported}\n`);
    chmodSync(join(dir, "tool", "tool"), 0o755);
  }
  const archive = join(dir, `a.${format}`);
  if (process.platform === "win32") {
    const tarArgs = format === "tar.gz" ? ["-czf"] : ["-a", "-cf"];
    execFileSync(windowsTar(), [...tarArgs, archive, "-C", dir, "tool"]);
  } else if (format === "tar.gz") {
    execFileSync("tar", ["-czf", archive, "-C", dir, "tool"]);
  } else {
    execFileSync("zip", ["-qr", archive, "tool"], { cwd: dir });
  }
  return readFileSync(archive);
}

function release(
  base: string,
  path: string,
  bytes: Buffer,
  patch: Partial<ArchiveRelease> = {},
): ArchiveRelease {
  return {
    kind: "archive",
    id: "tool",
    version: "9.9.9",
    url: `${base}${path}`,
    digest: {
      algorithm: "sha256",
      encoding: "hex",
      value: createHash("sha256").update(bytes).digest("hex"),
    },
    bytes: bytes.length,
    format: path.endsWith(".zip") ? "zip" : "tar.gz",
    executable: TOOL_BIN,
    check: "exec",
    ...patch,
  };
}

describe("RuntimeStore", () => {
  it("still finds a Pi downloaded before current.json existed", () => {
    const root = mkdtempSync(join(tmpdir(), "rt-"));
    const dir = join(root, "pi", "1.5.0");
    mkdirSync(join(dir, "pi"), { recursive: true });
    writeFileSync(join(dir, "pi", "pi"), "");
    const store = new RuntimeStore(root);
    expect(store.installed("pi")).toBeUndefined();
    writeFileSync(join(dir, ".agentherd-ready"), "");
    expect(store.installed("pi")).toEqual({
      id: "pi",
      version: "1.5.0",
      path: join(dir, "pi", "pi"),
    });
    expect(store.installed("opencode")).toBeUndefined();
  });

  it("downloads, checks and unpacks a tar.gz and a zip", async () => {
    const tgz = fakeArchive("tar.gz", "9.9.9");
    const zip = fakeArchive("zip", "tool 9.9.9");
    const base = await serve({ "/a.tar.gz": tgz, "/a.zip": zip });
    const store = new RuntimeStore(mkdtempSync(join(tmpdir(), "rt-")));
    expect(store.installed("tool")).toBeUndefined();
    const progress: number[] = [];
    const first = await store.install(release(base, "/a.tar.gz", tgz), {
      onProgress: (p) => progress.push(p.received),
    });
    expect(first.path).toBe(join(store.dir("tool", "9.9.9"), TOOL_BIN));
    expect(store.installed("tool")).toEqual(first);
    expect(progress.at(-1)).toBe(tgz.length);

    const next = await store.install(release(base, "/a.zip", zip, { version: "9.9.9" }));
    expect(next.version).toBe("9.9.9");
    const newer = fakeArchive("zip", "10.0.0");
    const base2 = await serve({ "/b.zip": newer });
    const updated = await store.install(release(base2, "/b.zip", newer, { version: "10.0.0" }));
    expect(store.installed("tool")).toEqual(updated);
    store.remove("tool");
    expect(store.installed("tool")).toBeUndefined();
  }, 15_000);

  it("refuses a download whose digest does not match", async () => {
    const tgz = fakeArchive("tar.gz", "9.9.9");
    const base = await serve({ "/a.tar.gz": tgz });
    const store = new RuntimeStore(mkdtempSync(join(tmpdir(), "rt-")));
    const bad = release(base, "/a.tar.gz", tgz, {
      digest: { algorithm: "sha256", encoding: "hex", value: "0".repeat(64) },
    });
    await expect(store.install(bad)).rejects.toThrow(/does not match its SHA256/);
    expect(store.installed("tool")).toBeUndefined();
  });

  it("refuses a build that reports another version", async () => {
    const tgz = fakeArchive("tar.gz", "1.0.0");
    const base = await serve({ "/a.tar.gz": tgz });
    const store = new RuntimeStore(mkdtempSync(join(tmpdir(), "rt-")));
    await expect(store.install(release(base, "/a.tar.gz", tgz))).rejects.toThrow(
      /reports version "1.0.0"/,
    );
  });

  it("needs npm for npm packages", async () => {
    const store = new RuntimeStore(mkdtempSync(join(tmpdir(), "rt-")));
    await expect(
      store.install({ kind: "npm", id: "x", version: "1.0.0", package: "x", executable: "i.js" }),
    ).rejects.toThrow(/npm is not available/);
  });

  it("refuses an npm install that skipped a required file (a failed optional download)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "npm-"));
    const npmCli = join(dir, "fake-npm.js");
    writeFileSync(
      npmCli,
      [
        'const { mkdirSync, writeFileSync } = require("node:fs");',
        'const { join } = require("node:path");',
        'const prefix = process.argv[process.argv.indexOf("--prefix") + 1];',
        'const pkg = join(prefix, "node_modules", "x");',
        "mkdirSync(pkg, { recursive: true });",
        'writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "1.0.0" }));',
        'writeFileSync(join(pkg, "i.js"), "");',
      ].join("\n"),
    );
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "commonjs" }));
    const store = new RuntimeStore(join(dir, "rt"));
    const release: Release = {
      kind: "npm",
      id: "x",
      version: "1.0.0",
      package: "x",
      executable: "node_modules/x/i.js",
      requires: ["node_modules/x-native/bin"],
    };
    await expect(store.install(release, { npmCli })).rejects.toThrow(
      /npm did not install node_modules\/x-native\/bin/,
    );
    const { requires: _, ...plain } = release;
    await expect(store.install(plain, { npmCli })).resolves.toMatchObject({ version: "1.0.0" });
    // Installed without the file: asking for it again reinstalls instead of keeping the copy.
    await expect(store.install(release, { npmCli })).rejects.toThrow(/npm did not install/);
  });
});

describe("catalog", () => {
  it("fetches exactly the versions AgentHerd is adapted to, never upstream's latest (ADR 0066, 0067)", async () => {
    expect(AGENTS.map((a) => [a.id, a.version])).toEqual([
      ["pi", PI_VERSION],
      ["codex", CODEX_ACP_VERSION],
      ["claude", CLAUDE_ACP_VERSION],
      // The owner's own Antigravity CLI: no version of AgentHerd's (ADR 0104).
      ["antigravity", undefined],
      // The owner's own DeepSeek Harness desktop app (ADR 0106).
      ["dsh", undefined],
      // The owner's own zcode-acp bridge (ADR 0112): no version of AgentHerd's.
      ["zcode", undefined],
      // The owner's own Qwen Code (ADR 0125): no version of AgentHerd's.
      ["qwen", undefined],
      ["omp", undefined],
    ]);
    // Claude Code is never in the app (ADR 0069).
    expect(AGENTS.filter((a) => a.onRequest === true).map((a) => a.id)).toEqual(["claude"]);
    const asked: string[] = [];
    const fetchers = {
      json: async (url: string) => {
        asked.push(url);
        if (url.includes("api.github.com")) {
          return {
            tag_name: `v${PI_VERSION}`,
            assets: [
              {
                name: "pi-darwin-arm64.tar.gz",
                browser_download_url: "https://dl/pi.tgz",
                size: 1,
                digest: "sha256:ab",
              },
            ],
          };
        }
        const version = url.split("/").at(-1);
        return { version, dist: { tarball: "t", integrity: "sha512-x" } };
      },
      text: async () => "",
    };
    const releases = await Promise.all(AGENTS.map((a) => a.release?.("darwin-arm64", fetchers)));
    expect(releases.map((r) => r?.version)).toEqual([
      PI_VERSION,
      CODEX_ACP_VERSION,
      CLAUDE_ACP_VERSION,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(asked).toEqual([
      `https://api.github.com/repos/earendil-works/pi/releases/tags/v${PI_VERSION}`,
      `https://registry.npmjs.org/@agentclientprotocol/codex-acp/${CODEX_ACP_VERSION}`,
      `https://registry.npmjs.org/@agentclientprotocol/claude-agent-acp/${CLAUDE_ACP_VERSION}`,
    ]);
    expect(asked.some((u) => u.endsWith("/latest"))).toBe(false);
  });

  it("names the Codex CLI a codex-acp install must hold", () => {
    expect(codexNativeBinary("darwin-arm64")).toEqual([
      "node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex",
    ]);
    expect(codexNativeBinary("win32-x64")[0]).toMatch(/x86_64-pc-windows-msvc\/bin\/codex\.exe$/);
    expect(codexNativeBinary("plan9-mips")).toEqual([]);
    expect(AGENTS.find((a) => a.id === "codex")?.requires).toBe(codexNativeBinary);
  });

  it("runs scripts with Node and binaries directly, with the agent's ask-first env", () => {
    const def: AgentDef = {
      id: "codex",
      name: "Codex",
      envVar: "X",
      systemNames: [],
      acpArgs: [],
      env: { INITIAL_AGENT_MODE: "read-only" },
    };
    const script = agentProfile(def, "/r/node_modules/x/dist/index.js");
    expect(script.command).toEqual([process.execPath, "/r/node_modules/x/dist/index.js"]);
    expect(script.env).toMatchObject({ INITIAL_AGENT_MODE: "read-only" });
    const bin = agentProfile({ ...def, acpArgs: ["acp"] }, "/r/opencode");
    expect(bin.command).toEqual(["/r/opencode", "acp"]);
    const upperScript = agentProfile(def, "C:\\rt\\index.JS");
    expect(upperScript.command).toEqual([process.execPath, "C:\\rt\\index.JS"]);
  });
});

/** A store holding `copies` (id → version), as RuntimeStore.installed reports them. */
function storeWith(root: string, copies: Record<string, string>): RuntimeStore {
  return {
    installed: (id: string) => {
      const version = copies[id];
      return version === undefined ? undefined : { id, version, path: `${root}/${id}` };
    },
    remove: (id: string) => {
      delete copies[id];
    },
  } as unknown as RuntimeStore;
}

describe("Agents (ADR 0067)", () => {
  it("runs Claude Code with the owner's own claude, or needs a download with the CLI (ADR 0069)", () => {
    const own = "/Users/me/.local/bin/claude";
    const target = "darwin-arm64";
    const native = join("/home/runtimes/claude", claudeNativeBinary(target)[0] ?? "");
    const make = (files: string[]) =>
      new Agents({
        downloaded: {
          ...storeWith("/home/runtimes", { claude: CLAUDE_ACP_VERSION }),
          dir: (id: string) => `/home/runtimes/${id}`,
        } as unknown as RuntimeStore,
        env: { PATH: "" },
        exists: (p) => files.includes(p),
        platform: "darwin",
        userHome: "/Users/me",
        target,
        onChange() {},
      });
    // The adapter alone, with the owner's claude: ready, and claude-agent-acp is told where it is.
    const withOwn = make([own]);
    expect(withOwn.find("claude")).toMatchObject({ source: "managed" });
    expect(withOwn.extraEnv("claude")).toEqual({ CLAUDE_CODE_EXECUTABLE: own });
    expect(withOwn.views([], {}).find((v) => v.id === "claude")).toMatchObject({
      state: "ready",
      ownCli: own,
      canInstall: false,
    });
    // The adapter alone, no claude anywhere: not runnable.
    expect(make([]).find("claude")).toBeUndefined();
    // The download with its CLI build runs without one.
    expect(make([native]).find("claude")).toMatchObject({ source: "managed" });
  });

  it("downloads Claude Code only when asked: the adapter alone next to the owner's claude, else with the CLI (ADR 0069)", async () => {
    const own = "/Users/me/.local/bin/claude";
    const claude = AGENTS.find((d) => d.id === "claude");
    if (claude === undefined) throw new Error("no claude");
    const def: AgentDef = {
      ...claude,
      release: async () => ({
        kind: "npm",
        id: "claude",
        version: CLAUDE_ACP_VERSION,
        package: "@agentclientprotocol/claude-agent-acp",
        executable: "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
      }),
    };
    const fetchers = {
      json: async () => ({ version: "12.0.0", dist: { tarball: "t", integrity: "sha512-x" } }),
      text: async () => "",
    };
    async function installWith(files: string[]) {
      const installed: Release[] = [];
      const store = {
        installed: () => undefined,
        install: async (r: Release) => {
          installed.push(r);
          return { id: r.id, version: r.version, path: r.id };
        },
      } as unknown as RuntimeStore;
      const agents = new Agents({
        downloaded: store,
        env: { PATH: "" },
        catalog: [def],
        fetchers,
        platform: "darwin",
        target: "darwin-arm64",
        userHome: "/Users/me",
        exists: (p) => files.includes(p),
        onChange() {},
      });
      agents.install("claude");
      await agents.idle();
      return installed.find((r) => r.id === "claude");
    }
    expect(await installWith([own])).toMatchObject({ omitOptional: true });
    const full = await installWith([]);
    expect(full).not.toHaveProperty("omitOptional");
    expect(full).toMatchObject({ requires: claudeNativeBinary("darwin-arm64") });
  });

  it("runs the copy in the app first, then an older app's download, then PATH", () => {
    const sep = process.platform === "win32" ? ";" : ":";
    const onPath = join("/usr/bin", process.platform === "win32" ? "codex-acp.exe" : "codex-acp");
    const agents = new Agents({
      bundled: storeWith("/app/agents", { pi: PI_VERSION }),
      downloaded: storeWith("/home/runtimes", { pi: "1.5.2", codex: "2.4.0" }),
      env: { PATH: ["/usr/bin"].join(sep) },
      exists: (p) => p === onPath,
      onChange() {},
    });
    expect(agents.find("pi")).toEqual({
      path: "/app/agents/pi",
      source: "bundled",
      version: PI_VERSION,
    });
    expect(agents.find("codex")).toMatchObject({ source: "managed", version: "2.4.0" });
    expect(
      agents.views([], {}).map((v) => [v.id, v.source, v.version, v.adapted, v.canRemove]),
    ).toEqual([
      ["pi", "bundled", PI_VERSION, PI_VERSION, false],
      ["codex", "managed", "2.4.0", CODEX_ACP_VERSION, true],
      ["claude", undefined, undefined, CLAUDE_ACP_VERSION, false],
      ["antigravity", undefined, undefined, undefined, false],
      ["dsh", undefined, undefined, undefined, false],
      ["zcode", undefined, undefined, undefined, false],
      ["qwen", undefined, undefined, undefined, false],
      ["omp", undefined, undefined, undefined, false],
    ]);
    agents.remove("codex");
    expect(agents.find("codex")).toMatchObject({ source: "system" });
    agents.remove("pi");
    expect(agents.find("pi")).toMatchObject({ source: "bundled" });
    expect(() => agents.remove("pi")).toThrow(/not downloaded/);
    const none = new Agents({ env: { PATH: "" }, exists: () => false, onChange() {} });
    expect(none.views([], {}).map((v) => v.state)).toEqual([
      "missing",
      "missing",
      "missing",
      "missing",
      "missing",
      "missing",
      "missing",
      "missing",
    ]);
    // An explicit CLI wins over the copy in the app.
    const named = new Agents({
      bundled: storeWith("/app/agents", { pi: PI_VERSION }),
      env: { PATH: "", AGENTHERD_PI: "/opt/pi" },
      onChange() {},
    });
    expect(named.find("pi")).toEqual({ path: "/opt/pi", source: "system" });
  });

  it("hands codex-acp the Codex app's CLI when the owner has the app", () => {
    const CLI = "C:\\Apps\\OpenAI.Codex\\app\\resources\\codex.exe";
    const agents = (env: NodeJS.ProcessEnv) =>
      new Agents({
        env,
        platform: "win32",
        exists: (p) => p === CLI,
        codexApps: [CLI],
        onChange() {},
      });
    expect(agents({}).extraEnv("codex")).toEqual({ CODEX_PATH: CLI });
    expect(agents({ CODEX_PATH: "C:\\mine\\codex.exe" }).extraEnv("codex")).toEqual({});
  });
});

function makeHost(
  home: string,
  catalog: AgentDef[],
  extra: { script?: string; agentsDir?: string } & Partial<HostOptions> = {},
) {
  return new Host({
    home,
    userHome: home,
    secrets: { get: () => undefined, set() {}, delete() {} },
    env: { PATH: "" },
    createChannel: () => new FakeChannel(),
    runtimes: new RuntimeStore(join(home, "runtimes")),
    catalog,
    exists: () => false,
    ...extra,
  });
}

describe("Host agents", () => {
  it("starts the agents that ship with the app and downloads nothing (ADR 0067)", async () => {
    const tgz = fakeArchive("tar.gz", PI_VERSION);
    const base = await serve({ "/a.tar.gz": tgz });
    const home = mkdtempSync(join(tmpdir(), "ah-"));
    const agentsDir = join(home, "app-agents");
    await new RuntimeStore(agentsDir).install(
      release(base, "/a.tar.gz", tgz, { id: "pi", version: PI_VERSION }),
    );
    writeConfig(home, { channel: { channelId: "fake", ownerId: "owner", data: {} } });
    const host = makeHost(home, AGENTS, { agentsDir });
    await host.start();
    try {
      expect(host.agents().map((a) => [a.id, a.state, a.source, a.version])).toEqual([
        ["pi", "ready", "bundled", PI_VERSION],
        ["codex", "missing", undefined, undefined],
        ["claude", "missing", undefined, undefined],
        ["antigravity", "missing", undefined, undefined],
        ["dsh", "missing", undefined, undefined],
        ["zcode", "missing", undefined, undefined],
        ["qwen", "missing", undefined, undefined],
        ["omp", "missing", undefined, undefined],
      ]);
      expect(host.status().profiles).toEqual(["pi"]);
      expect(() => host.removeAgent("pi")).toThrow(/not downloaded/);
      // Only Claude Code downloads, and only when asked (ADR 0069).
      expect(host.agents().map((a) => [a.id, a.canInstall])).toEqual([
        ["pi", false],
        ["codex", false],
        ["claude", true],
        ["antigravity", false],
        ["dsh", false],
        ["zcode", false],
        ["qwen", false],
        ["omp", false],
      ]);
      expect(() => host.installAgent("codex")).toThrow(/comes with the app/);
    } finally {
      await host.stop();
    }
  });

  it("checks an agent by starting it and opening a session", async () => {
    const home = mkdtempSync(join(tmpdir(), "ah-"));
    const host = makeHost(home, [], { script: SCRIPT });
    await host.start();
    try {
      const check = await host.verifyAgent("mock");
      expect(check).toMatchObject({ id: "mock", ok: true, needsLogin: false });
      expect(await host.verifyAgent("nope")).toMatchObject({ ok: false, error: "not installed" });
    } finally {
      await host.stop();
    }
  });
});

const zcodeCheckProfile: AgentProfile = {
  id: "zcode",
  name: "ZCode",
  command: ["zcode-acp", "server"],
  env: {},
  exporter: null,
  mode: "build",
};

function stubCheckConnection(agentVersion: string | undefined, stderr: string[] = []) {
  const connection = {
    agentName: "ZCode",
    agentVersion,
    authMethods: [{ id: "sign-in", name: "Sign in" }],
    newSession: vi.fn(async () => "test-session"),
    prepareSession: vi.fn(async () => {}),
    stderr: () => stderr,
    close: vi.fn(async () => {}),
  } satisfies Pick<
    AgentConnection,
    | "agentName"
    | "agentVersion"
    | "authMethods"
    | "newSession"
    | "prepareSession"
    | "stderr"
    | "close"
  >;
  // Verify uses only the methods checked by the Pick above.
  const start = async () => connection as unknown as AgentConnection;
  return { connection, start };
}

describe("verifyProfile", () => {
  it("reports a CLI that exits at once, with its stderr", async () => {
    const check = await verifyProfile({
      id: "broken",
      name: "Broken",
      command: [process.execPath, "-e", "console.error('please run login first'); process.exit(3)"],
      env: {},
      exporter: null,
    });
    expect(check.ok).toBe(false);
    expect(check.needsLogin).toBe(true);
    expect(check.error).toMatch(/login/);
  });

  it("gives up after the timeout", async () => {
    const check = await verifyProfile(
      {
        id: "slow",
        name: "Slow",
        command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        env: {},
        exporter: null,
      },
      { timeoutMs: 300 },
    );
    expect(check).toMatchObject({ ok: false, error: expect.stringMatching(/no answer within/) });
  });

  it("verifies a profile with a required mode through the same preparation (ADR 0112)", async () => {
    const scripts = mkdtempSync(join(tmpdir(), "ah-check-"));
    const scriptOf = (body: string) => {
      const file = join(scripts, `${Math.random().toString(36).slice(2)}.yaml`);
      writeFileSync(file, body);
      return file;
    };
    const check = await verifyProfile(
      {
        id: "zcode-mock",
        name: "ZCode mock",
        command: [
          process.execPath,
          MOCK_BIN,
          "--script",
          scriptOf("set_mode: confirm\nturns: []\n"),
        ],
        env: {},
        exporter: null,
        mode: "build",
      },
      { timeoutMs: 20_000 },
    );
    expect(check).toMatchObject({ id: "zcode-mock", ok: true, needsLogin: false });
    // A session that refuses the mode fails the check with the agent's own log.
    const refused = await verifyProfile(
      {
        id: "zcode-mock",
        name: "ZCode mock",
        command: [process.execPath, MOCK_BIN, "--script", scriptOf("set_mode: error\nturns: []\n")],
        env: {},
        exporter: null,
        mode: "build",
      },
      { timeoutMs: 20_000 },
    );
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/set_mode refused/);
  });

  it.each([undefined, "99.0.0broken", "0.95", "0.95.1-rc.1", "1.0.0-beta", "0.95.0"])(
    "refuses %s before opening a ZCode session and tells the owner how to upgrade",
    async (version) => {
      const { connection, start } = stubCheckConnection(version);
      const check = await verifyProfile(zcodeCheckProfile, { start });
      expect(check).toMatchObject({ ok: false, failure: "version", needsLogin: false });
      expect(check.error).toContain(ZCODE_BRIDGE_MIN_VERSION);
      expect(check.error).toContain("npm install -g zcode-acp-server");
      expect(connection.newSession).not.toHaveBeenCalled();
      expect(connection.prepareSession).not.toHaveBeenCalled();
      expect(connection.close).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { minimum: "0.93.0", version: "0.95.0", floor: "0.95.1" },
    { minimum: "0.96.0", version: "0.95.1", floor: "0.96.0" },
  ])(
    "requires the effective stable floor $floor with minimum $minimum",
    async ({ minimum, version, floor }) => {
      const { connection, start } = stubCheckConnection(version);
      const check = await verifyProfile(
        { ...zcodeCheckProfile, minBridgeVersion: minimum },
        { start },
      );
      expect(check).toMatchObject({ ok: false, failure: "version", needsLogin: false });
      expect(check.error).toContain(`${floor} or newer`);
      expect(connection.newSession).not.toHaveBeenCalled();
    },
  );

  it.each([ZCODE_BRIDGE_MIN_VERSION, "0.100.0", "v1.0.0+build.2"])(
    "prepares the session on supported ZCode version %s",
    async (version) => {
      const { connection, start } = stubCheckConnection(version);
      const profile = { ...zcodeCheckProfile, mode: "yolo", ownModels: false };
      expect(await verifyProfile(profile, { start })).toMatchObject({
        ok: true,
        needsLogin: false,
      });
      expect(connection.prepareSession).toHaveBeenCalledWith("test-session", "build");
    },
  );

  it.each([undefined, "1.1.9"])(
    "enforces a custom minimum for version %s without a mode",
    async (version) => {
      const { connection, start } = stubCheckConnection(version);
      const custom = {
        id: "custom",
        name: "Custom",
        command: ["custom-acp"],
        env: {},
        exporter: null,
        minBridgeVersion: "1.2.0",
      };
      const check = await verifyProfile(custom, { start });
      expect(check).toMatchObject({ ok: false, failure: "version" });
      expect(check.error).toContain("1.2.0 or newer");
      expect(check.error).not.toContain("zcode-acp-server");
      expect(connection.newSession).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      stderr: ["session/read: HTTP 401 Unauthorized from backend", "backend: reader exited"],
      needsLogin: true,
    },
    { stderr: ["Authentication required"], needsLogin: true },
    {
      stderr: ["account-provider: Authentication required", "Error: spawn zcode ENOENT"],
      needsLogin: false,
      failure: "backend",
    },
    { stderr: ["backend: reader exited (stdout closed)"], needsLogin: false, failure: "backend" },
    {
      stderr: [
        "login-shell probe failed (spawn /bin/zsh ENOENT) — falling back",
        "session/read failed: mode lookup returned no result from backend",
      ],
      needsLogin: false,
    },
  ])("classifies the actual stderr failure: $stderr", async ({ stderr, needsLogin, failure }) => {
    const { connection, start } = stubCheckConnection(ZCODE_BRIDGE_MIN_VERSION, stderr);
    connection.prepareSession.mockRejectedValueOnce(new Error("Internal error"));
    const check = await verifyProfile(zcodeCheckProfile, { start });
    expect(check).toMatchObject({ ok: false, needsLogin, authMethods: ["Sign in"] });
    expect(check.failure).toBe(failure);
    expect(check.error).toContain(stderr[0]);
  });

  it("reports a missing ZCode bridge as a host spawn failure, not a missing backend", async () => {
    const check = await verifyProfile({
      ...zcodeCheckProfile,
      command: [join(tmpdir(), "nonexistent-agentherd-zcode-acp"), "server"],
    });
    expect(check).toMatchObject({
      ok: false,
      needsLogin: false,
      failure: "spawn",
      error: expect.stringMatching(/spawn.*zcode-acp.*ENOENT/i),
    });
  });

  it("recognizes the ACP authentication-required code even without a useful message", async () => {
    const { connection, start } = stubCheckConnection(ZCODE_BRIDGE_MIN_VERSION);
    connection.newSession.mockRejectedValueOnce(
      Object.assign(new Error("Internal error"), { code: -32000 }),
    );
    expect(await verifyProfile(zcodeCheckProfile, { start })).toMatchObject({
      ok: false,
      needsLogin: true,
    });
  });

  it("redacts combined ACP and stderr diagnostics before returning them", async () => {
    const token = "environment-credential-value";
    const windowsHome = "C:\\Users\\CheckOwner";
    const { connection, start } = stubCheckConnection(ZCODE_BRIDGE_MIN_VERSION, [
      `stderr: ${join(homedir(), "backends", "zcode.cjs")} Bearer opaque-value`,
      `stderr: ${JSON.stringify(`${windowsHome}\\backend`)} ${windowsHome.replaceAll("\\", "/")}`,
      'stderr: {"session_token":"private-session-value"}',
    ]);
    connection.prepareSession.mockRejectedValueOnce(
      new Error(`\u001b[31mAuthentication required\u001b[0m (key: ${token}, file: ${tmpdir()})`),
    );
    const check = await verifyProfile(
      { ...zcodeCheckProfile, env: { API_KEY: token, USERPROFILE: windowsHome } },
      { start },
    );
    expect(check).toMatchObject({ ok: false, needsLogin: true });
    expect(check.error).toContain("Authentication required");
    expect(check.error).toContain("%HOME%");
    expect(check.error).toContain("%TEMP%");
    expect(check.error).toContain("«redacted»");
    expect(check.error).not.toContain("CheckOwner");
    for (const secret of [
      token,
      "opaque-value",
      "private-session-value",
      homedir(),
      tmpdir(),
      "\u001b",
    ]) {
      expect(check.error).not.toContain(secret);
    }
  });
});

describe("Antigravity (ADR 0104)", () => {
  it("runs the owner's own agy, also from ~/.local/bin, with settings that ask first", () => {
    const home = mkdtempSync(join(tmpdir(), "ah-agy-"));
    const bin = join(home, ".local", "bin", "agy");
    const agents = new Agents({
      env: { PATH: "" },
      exists: (p) => p === bin,
      userHome: home,
      onChange() {},
    });
    expect(agents.find("antigravity")).toEqual({ path: bin, source: "system" });
    const def = AGENTS.find((d) => d.id === "antigravity");
    if (def === undefined) throw new Error("no antigravity");
    const p = agentProfile(def, bin);
    expect(p.command).toEqual([bin, "acp", "--cli_dir_name", ANTIGRAVITY_DIR_NAME]);
    expect(p.ownModels).toBe(true);
    const file = writeAntigravitySettings(home);
    expect(file).toBe(join(home, ".gemini", "antigravity-cli", "agentherd", "settings.json"));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      toolPermission: "request-review",
      agentMode: "",
    });
  });
});

describe("DeepSeek Harness (ADR 0106)", () => {
  const WIN_BIN = "G:\\Program File\\DSH\\resources\\runtime\\cli\\bin\\dsh.cmd";
  // `reg query HKCU\...\Uninstall /s /f "DeepSeek Harness" /d`, shortened.
  const OUTPUT = [
    "",
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1bf39983-50d0-5fe0-9ef4-cece76f67c5e",
    "    DisplayName    REG_SZ    DeepSeek Harness 0.2.1-rc.2",
    "    DisplayIcon    REG_SZ    G:\\Program File\\DSH\\DeepSeek Harness.exe,0",
    "    InstallLocation    REG_SZ    G:\\Program File\\DSH",
    "",
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\other",
    "    DisplayName    REG_SZ    Something Else",
    "    InstallLocation    REG_SZ    C:\\Other",
    "",
  ].join("\r\n");

  it("finds the folders the uninstall entries name, by DisplayIcon or InstallLocation", () => {
    expect(dshInstallDirs(OUTPUT)).toEqual(["G:\\Program File\\DSH"]);
    const noIcon = OUTPUT.replace(/.*DisplayIcon.*\r\n/, "");
    expect(dshInstallDirs(noIcon)).toEqual(["G:\\Program File\\DSH"]);
  });

  it("points at the app's CLI on Windows (per-user, all users, WOW6432Node) and on macOS", () => {
    const asked: string[] = [];
    const bins = dshAppBins("win32", (args) => {
      asked.push(args[1] ?? "");
      if (args[1]?.startsWith("HKLM")) throw new Error("ERROR: no match");
      return OUTPUT;
    });
    expect(asked).toEqual([
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
      "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
      "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    ]);
    expect(bins).toEqual([WIN_BIN]);
    expect(dshAppBins("darwin")).toEqual([DSH_MAC_BIN]);
    expect(dshAppBins("linux")).toEqual([]);
  });

  it("runs the app's CLI before a `dsh` on PATH, read-only, with its own models", () => {
    const agents = new Agents({
      env: { PATH: "C:\\nvm4w\\nodejs" },
      exists: (p) => p === WIN_BIN || p === "C:\\nvm4w\\nodejs\\dsh.cmd",
      platform: "win32",
      dshApps: [WIN_BIN],
      onChange() {},
    });
    expect(agents.find("dsh")).toEqual({ path: WIN_BIN, source: "system" });
    const onlyPath = new Agents({
      env: { PATH: "C:\\nvm4w\\nodejs" },
      exists: (p) => p === "C:\\nvm4w\\nodejs\\dsh.cmd",
      platform: "win32",
      dshApps: [WIN_BIN],
      onChange() {},
    });
    expect(onlyPath.find("dsh")).toEqual({ path: "C:\\nvm4w\\nodejs\\dsh.cmd", source: "system" });
    const def = AGENTS.find((d) => d.id === "dsh");
    if (def === undefined) throw new Error("no dsh");
    const p = agentProfile(def, WIN_BIN);
    expect(p.name).toBe("DeepSeek Harness");
    expect(p.command).toEqual([WIN_BIN, "acp"]);
    expect(p.env).toEqual({ DSH_PERMISSION_MODE: "read-only" });
    expect(p.ownModels).toBe(true);
  });
});

describe("ZCode (ADR 0112)", () => {
  it("runs the owner's own bridge with the explicit server argument and its own account", () => {
    // npm's global shim: a `.cmd` on Windows (PATHEXT lookup), a plain executable elsewhere.
    // The win32 lookup joins with backslashes (path.win32 inside commandCandidates), so the
    // simulated folder must be built with the same joiner the lookup itself uses — otherwise
    // `exists` compares a posix-shaped path against a win32-shaped one (what CI showed).
    const win = process.platform === "win32";
    const home = mkdtempSync(join(tmpdir(), "ah-zcode-"));
    const npmBin = join(home, "AppData", "Roaming", "npm");
    const bin = join(npmBin, win ? "zcode-acp.cmd" : "zcode-acp");
    const agents = new Agents({
      env: { PATH: npmBin },
      exists: (p) => p === bin,
      userHome: home,
      onChange() {},
    });
    expect(agents.find("zcode")).toEqual({ path: bin, source: "system" });
    // The Windows shim resolution, pinned on every runner: the simulated folder is a literal
    // win32 path, so the lookup's own win32 joiner produces matching strings on any host OS.
    const winNpm = win32.join("C:", "Users", "me", "AppData", "Roaming", "npm");
    const onWin = new Agents({
      env: { PATH: winNpm },
      exists: (p) => p === win32.join(winNpm, "zcode-acp.cmd"),
      platform: "win32",
      userHome: "C:\\Users\\me",
      onChange() {},
    });
    expect(onWin.find("zcode")).toEqual({
      path: win32.join(winNpm, "zcode-acp.cmd"),
      source: "system",
    });
    const def = AGENTS.find((d) => d.id === "zcode");
    if (def === undefined) throw new Error("no zcode");
    const p = agentProfile(def, bin);
    expect(p.command).toEqual([bin, "server"]);
    expect(p.ownModels).toBe(true);
    expect(p.mode).toBe("build");
    expect(p.minBridgeVersion).toBe(ZCODE_BRIDGE_MIN_VERSION);
    // No AgentHerd model credentials: the bridge and backend use the owner's own account.
    expect(Object.keys(p.env)).toEqual([]);
  });

  it("passes an explicit backend override through and leaves an unset one to the bridge", () => {
    const exists = () => false;
    expect(
      agentEnv(
        "zcode",
        { ZCODE_BIN: "D:\\app\\resources\\glm\\zcode.cjs", ZCODE_NODE: "node.exe" },
        exists,
        "win32",
        () => [],
      ),
    ).toEqual({ ZCODE_BIN: "D:\\app\\resources\\glm\\zcode.cjs", ZCODE_NODE: "node.exe" });
    // Unset, or set empty: the bridge discovers the backend on its own.
    expect(agentEnv("zcode", {}, exists, "win32", () => [])).toEqual({});
    expect(agentEnv("zcode", { ZCODE_BIN: "" }, exists, "win32", () => [])).toEqual({});
    // No other agent receives these variables.
    expect(agentEnv("codex", { ZCODE_BIN: "x" }, exists, "win32", () => [])).toEqual({});
  });
});

it("starts Oh My Pi with read tools and approval-gated shell commands", () => {
  const dir = "C:\\tools";
  const bin = win32.join(dir, "omp.exe");
  const agents = new Agents({
    env: { PATH: dir },
    exists: (p) => p === bin,
    platform: "win32",
    onChange() {},
  });
  expect(agents.find("omp")).toEqual({ path: bin, source: "system" });
  const def = AGENTS.find((d) => d.id === "omp");
  if (def === undefined) throw new Error("no omp");
  const overlay = fileURLToPath(new URL("../src/omp-mcp.yml", import.meta.url));
  expect(agentProfile(def, bin)).toEqual({
    id: "omp",
    name: "Oh My Pi",
    command: [
      bin,
      "--mode",
      "acp",
      "--approval-mode",
      "always-ask",
      "--config",
      overlay,
      "--only-mcp",
      "agentherd",
      "--no-tools",
      "--tools",
      "read,glob,grep,bash",
    ],
    env: { OMP_MCP_STARTUP_TIMEOUT_MS: "5000" },
    exporter: null,
    ownModels: true,
  });
  expect(parse(readFileSync(overlay, "utf8"))).toEqual({
    mcp: { acpServers: [] },
    tools: {
      approval: {
        mcp__agentherd_herd_ack: "allow",
        mcp__agentherd_herd_report: "allow",
        mcp__agentherd_tool_search: "allow",
        mcp__agentherd_tool_show: "allow",
        mcp__agentherd_tool_call: "allow",
        mcp__agentherd_docs_check: "allow",
      },
    },
  });
});

describe("Qwen Code (ADR 0125)", () => {
  it("runs the owner's own qwen in its default approval mode, with its own models", () => {
    // npm's global shim: a `.cmd` on Windows (PATHEXT lookup), a plain executable elsewhere. See
    // the ZCode block for why the win32 lookup is pinned with its own joiner.
    const win = process.platform === "win32";
    const home = mkdtempSync(join(tmpdir(), "ah-qwen-"));
    const npmBin = join(home, "AppData", "Roaming", "npm");
    const bin = join(npmBin, win ? "qwen.cmd" : "qwen");
    const agents = new Agents({
      env: { PATH: npmBin },
      exists: (p) => p === bin,
      userHome: home,
      onChange() {},
    });
    expect(agents.find("qwen")).toEqual({ path: bin, source: "system" });
    const winNpm = win32.join("C:", "Users", "me", "AppData", "Roaming", "npm");
    const onWin = new Agents({
      env: { PATH: winNpm },
      exists: (p) => p === win32.join(winNpm, "qwen.cmd"),
      platform: "win32",
      userHome: "C:\\Users\\me",
      onChange() {},
    });
    expect(onWin.find("qwen")).toEqual({
      path: win32.join(winNpm, "qwen.cmd"),
      source: "system",
    });
    // An explicit path wins, as for every agent.
    const explicit = new Agents({
      env: { PATH: npmBin, AGENTHERD_QWEN: "D:\\tools\\qwen.cmd" },
      exists: (p) => p === bin,
      onChange() {},
    });
    expect(explicit.find("qwen")).toEqual({ path: "D:\\tools\\qwen.cmd", source: "system" });
    // Not installed: missing, and nothing to download.
    expect(
      new Agents({ env: { PATH: "" }, exists: () => false, onChange() {} }).find("qwen"),
    ).toBeUndefined();

    const def = AGENTS.find((d) => d.id === "qwen");
    if (def === undefined) throw new Error("no qwen");
    const p = agentProfile(def, bin);
    expect(p.name).toBe("Qwen Code");
    // `--approval-mode default` on every start: without it Qwen Code opens the session in `auto`,
    // where a shell write inside the workspace ran with no request (qualification record, 3.1).
    expect(p.command).toEqual([bin, "--acp", "--approval-mode", "default"]);
    expect(p.ownModels).toBe(true);
    expect(p.initialMode).toBe("default");
    // Qwen Code reports a mode change only with a notice of its own, never `current_mode_update`:
    // a required `mode` would time out on every start.
    expect(p.mode).toBeUndefined();
    expect(p.minBridgeVersion).toBeUndefined();
    // No AgentHerd model credentials: the model is the one set up in Qwen Code.
    expect(p.env).toEqual({});
  });

  it("keeps the notes of its tasks under AgentHerd's home, out of the owner's Qwen Code", async () => {
    const home = mkdtempSync(join(tmpdir(), "ah-qwen-"));
    const npmBin = join(home, "npm");
    const bin = join(npmBin, process.platform === "win32" ? "qwen.cmd" : "qwen");
    writeConfig(home, { channel: { channelId: "fake", ownerId: "owner", data: {} } });
    // The profile the 验证 check starts is the one a task starts.
    const started: AgentProfile[] = [];
    const host = makeHost(home, AGENTS, {
      env: { PATH: npmBin },
      exists: (p) => p === bin,
      verify: {
        start: async (profile) => {
          started.push(profile);
          throw new Error("not started in this test");
        },
      },
    });
    await host.start();
    try {
      expect(host.status().profiles).toContain("qwen");
      await host.verifyAgent("qwen");
    } finally {
      await host.stop();
    }
    const profile = started[0];
    expect(profile?.id).toBe("qwen");
    expect(profile?.command).toEqual([bin, "--acp", "--approval-mode", "default"]);
    expect(profile?.env[QWEN_MEMORY_ENV]).toBe(join(home, "run", "qwen"));
    // No model credentials. Check the initial mode without sending session/set_mode.
    expect(Object.keys(profile?.env ?? {})).toEqual([QWEN_MEMORY_ENV]);
    expect(profile?.initialMode).toBe("default");
    expect(profile?.mode).toBeUndefined();
  });
});
