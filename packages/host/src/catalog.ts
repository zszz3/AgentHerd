// The agents AgentHerd starts, each at the version the maintainers adapted AgentHerd to. Pi and
// Codex (for GPT models) ship inside the app (ADR 0067): scripts/fetch-agents.ts fetches exactly
// that version when the app is built. Claude Code (hard coding work, ADR 0069) may not be
// redistributed: the app uses the owner's own `claude`, or downloads it from Anthropic's npm
// package when the owner asks. Every fetch checks the publisher's digest (GitHub asset digest, npm
// integrity). Moving to a newer version is a code change, tested before release.

import { fileURLToPath } from "node:url";
import {
  type AgentProfile,
  ZCODE_BRIDGE_MIN_VERSION,
  ZCODE_PROFILE,
  ZCODE_REQUIRED_MODE,
} from "@agentherd/protocol";
import type { ArchiveRelease, Digest, NpmRelease, Release } from "./runtimes.ts";
import { nodeEnv } from "./runtimes.ts";

export type FetchJson = (url: string) => Promise<unknown>;
export type FetchText = (url: string) => Promise<string>;

export interface Fetchers {
  json: FetchJson;
  text: FetchText;
}

export interface AgentDef {
  id: string;
  name: string;
  /** Env variable naming an explicit CLI path. */
  envVar: string;
  /** Command names to look for on PATH. */
  systemNames: string[];
  /** Arguments that start the ACP server. */
  acpArgs: string[];
  /** Env the agent runs with so that writes and commands ask the owner. */
  env: Record<string, string>;
  /** The version AgentHerd is adapted to and ships (ADR 0066, 0067). */
  version?: string;
  /** The release of `version` for a target (`darwin-arm64`, …); undefined when there is no build. */
  release?: (target: string, fetch: Fetchers) => Promise<Release | undefined>;
  /**
   * Not in the app: downloaded on the owner's computer when they ask (ADR 0069), because its
   * license does not allow shipping it.
   */
  onRequest?: boolean;
  /** npm releases need npm itself, downloaded as the `npm` runtime. */
  npm?: boolean;
  /**
   * Files inside the install folder the agent cannot run without, e.g. a platform build npm
   * fetches as an optional dependency and skips without an error when its download fails.
   */
  requires?: (target: string) => readonly string[];
  /** Where the owner's own CLI is often installed, relative to their home, when not on PATH. */
  homeBins?: readonly string[];
  /** Signs in and picks models itself (AgentProfile.ownModels, ADR 0104). */
  ownModels?: boolean;
  /**
   * The permission mode AgentHerd establishes and verifies before the first prompt of a new or
   * restored session (ZCode, ADR 0112). The task does not start without that confirmation.
   */
  mode?: string;
  /** The approval mode a new or loaded session must report before work can start (ADR 0140). */
  initialMode?: string;
  minBridgeVersion?: string;
}

/**
 * Antigravity keeps the settings it runs with for AgentHerd in its own folder (`--cli_dir_name`),
 * apart from the owner's: there edits, commands, web and MCP tools ask first (ADR 0104).
 */
export const ANTIGRAVITY_DIR_NAME = "agentherd";

const GITHUB = "https://api.github.com/repos";
const NPM = "https://registry.npmjs.org";

interface GithubAsset {
  name: string;
  browser_download_url: string;
  size: number;
  digest?: string | null;
}

interface GithubRelease {
  tag_name: string;
  assets: GithubAsset[];
}

/** An asset of the GitHub release tagged `tag`; the version is the tag without a leading "v". */
export async function githubAsset(
  fetch: Fetchers,
  repo: string,
  tag: string,
  name: string,
): Promise<{ version: string; url: string; digest: Digest; bytes: number } | undefined> {
  const release = (await fetch.json(`${GITHUB}/${repo}/releases/tags/${tag}`)) as GithubRelease;
  const asset = release.assets.find((a) => a.name === name);
  if (asset === undefined) return undefined;
  const [algorithm, value] = (asset.digest ?? "").split(":");
  if (algorithm !== "sha256" || value === undefined || value === "") {
    throw new Error(`${repo} ${name} has no SHA-256 digest`);
  }
  return {
    version: release.tag_name.replace(/^v/, ""),
    url: asset.browser_download_url,
    digest: { algorithm: "sha256", encoding: "hex", value },
    bytes: asset.size,
  };
}

/** A version of an npm package ("latest" by default) with its tarball and integrity. */
export async function npmVersion(
  fetch: Fetchers,
  name: string,
  version = "latest",
): Promise<{ version: string; tarball: string; digest: Digest }> {
  const meta = (await fetch.json(`${NPM}/${name}/${version}`)) as {
    version: string;
    dist: { tarball: string; integrity?: string };
  };
  const integrity = meta.dist.integrity ?? "";
  if (!integrity.startsWith("sha512-")) throw new Error(`${name} has no sha512 integrity`);
  return {
    version: meta.version,
    tarball: meta.dist.tarball,
    digest: { algorithm: "sha512", encoding: "base64", value: integrity.slice("sha512-".length) },
  };
}

function split(target: string): { os: string; arch: string } {
  const [os = "", arch = ""] = target.split("-");
  return { os, arch };
}

/** The Pi version AgentHerd's bridge is adapted to (ADR 0066). */
export const PI_VERSION = "1.5.0";
/** codex-acp, Codex's ACP adapter (ADR 0031, 0066). */
export const CODEX_ACP_VERSION = "2.5.0";
/** claude-agent-acp, Claude Code's ACP adapter (ADR 0066, 0069). */
export const CLAUDE_ACP_VERSION = "0.107.2";

async function piRelease(target: string, fetch: Fetchers) {
  const tag = `v${PI_VERSION}`;
  const { os, arch } = split(target);
  if (!["darwin", "linux", "win32"].includes(os) || !["arm64", "x64"].includes(arch)) {
    return undefined;
  }
  if (os === "win32") {
    // The Windows build is a zip with pi.exe at its top level.
    const asset = await githubAsset(fetch, "earendil-works/pi", tag, `pi-windows-${arch}.zip`);
    return asset === undefined ? undefined : archive("pi", asset, "zip", "pi.exe", "exec");
  }
  const asset = await githubAsset(fetch, "earendil-works/pi", tag, `pi-${os}-${arch}.tar.gz`);
  if (asset === undefined) return undefined;
  return archive("pi", asset, "tar.gz", "pi/pi", "exec");
}

const CODEX_TRIPLES: Record<string, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "linux-x64": "x86_64-unknown-linux-musl",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "win32-x64": "x86_64-pc-windows-msvc",
};

/**
 * The Codex CLI inside a codex-acp install: an optional dependency per platform, which npm skips
 * without an error when its download fails (checked for 2.5.0, CLI 0.165.0).
 */
export function codexNativeBinary(target: string): readonly string[] {
  const triple = CODEX_TRIPLES[target];
  if (triple === undefined) return [];
  const exe = target.startsWith("win32-") ? "codex.exe" : "codex";
  return [`node_modules/@openai/codex-${target}/vendor/${triple}/bin/${exe}`];
}

function npmAgent(id: string, pkg: string, pinned: string, bin: string) {
  return async (_target: string, fetch: Fetchers): Promise<NpmRelease> => {
    const { version } = await npmVersion(fetch, pkg, pinned);
    return {
      kind: "npm",
      id,
      version,
      package: pkg,
      executable: `node_modules/${pkg}/${bin}`,
    };
  };
}

/**
 * Claude Code's native CLI, an optional dependency of the Agent SDK per platform
 * (`@anthropic-ai/claude-agent-sdk-darwin-arm64/claude`); not needed with the owner's own CLI.
 */
export function claudeNativeBinary(target: string): readonly string[] {
  const exe = target.startsWith("win32-") ? "claude.exe" : "claude";
  return [`node_modules/@anthropic-ai/claude-agent-sdk-${target}/${exe}`];
}

/** npm itself, used to install npm-published agents. */
export async function npmRuntime(fetch: Fetchers): Promise<ArchiveRelease> {
  const npm = await npmVersion(fetch, "npm");
  return {
    kind: "archive",
    id: "npm",
    version: npm.version,
    url: npm.tarball,
    digest: npm.digest,
    bytes: 0,
    format: "tar.gz",
    executable: "package/bin/npm-cli.js",
    check: "node",
  };
}

function archive(
  id: string,
  asset: { version: string; url: string; digest: Digest; bytes: number },
  format: ArchiveRelease["format"],
  executable: string,
  check: ArchiveRelease["check"],
): ArchiveRelease {
  return { kind: "archive", id, ...asset, format, executable, check };
}

export const AGENTS: AgentDef[] = [
  {
    id: "pi",
    name: "Pi",
    envVar: "AGENTHERD_PI",
    systemNames: ["pi"],
    acpArgs: [],
    env: {},
    version: PI_VERSION,
    release: piRelease,
  },
  {
    id: "codex",
    name: "Codex",
    envVar: "AGENTHERD_CODEX",
    systemNames: ["codex-acp"],
    acpArgs: [],
    // read-only: Codex asks before editing files or using the network. No ChatGPT browser login:
    // AgentHerd hands Codex the owner's GPT model and key (ADR 0031).
    env: { INITIAL_AGENT_MODE: "read-only", NO_BROWSER: "1" },
    version: CODEX_ACP_VERSION,
    release: npmAgent(
      "codex",
      "@agentclientprotocol/codex-acp",
      CODEX_ACP_VERSION,
      "dist/index.js",
    ),
    requires: codexNativeBinary,
    npm: true,
  },
  {
    id: "claude",
    name: "Claude Code",
    envVar: "AGENTHERD_CLAUDE",
    systemNames: ["claude-agent-acp"],
    acpArgs: [],
    // Asking before edits and commands comes from the settings in its CLAUDE_CONFIG_DIR
    // (claude-home.ts); no Claude login: the owner's Anthropic-style service supplies the key.
    env: { NO_BROWSER: "1" },
    version: CLAUDE_ACP_VERSION,
    release: npmAgent(
      "claude",
      "@agentclientprotocol/claude-agent-acp",
      CLAUDE_ACP_VERSION,
      "dist/index.js",
    ),
    requires: claudeNativeBinary,
    onRequest: true,
    npm: true,
  },
  {
    id: "antigravity",
    name: "Antigravity",
    envVar: "AGENTHERD_ANTIGRAVITY",
    // The owner's own Antigravity CLI (ADR 0104): it speaks ACP itself (`agy acp`), signs in with
    // the owner's Google account and runs the models of that account. Not shipped or downloaded.
    systemNames: ["agy"],
    acpArgs: ["acp", "--cli_dir_name", ANTIGRAVITY_DIR_NAME],
    env: {},
    homeBins: [".local/bin/agy"],
    ownModels: true,
  },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    envVar: "AGENTHERD_DSH",
    // The CLI of the owner's own DeepSeek Harness desktop app (ADR 0106), found in the app before
    // PATH (Agents.find): a `dsh` there may be the separate npm launcher at another version.
    // `dsh acp` serves ACP with the models and sign-in the owner set up in DSH. Not shipped or
    // downloaded.
    systemNames: ["dsh"],
    acpArgs: ["acp"],
    // read-only: every write, and every command that needs more than reading, asks over ACP.
    env: { DSH_PERMISSION_MODE: "read-only" },
    ownModels: true,
  },
  {
    id: ZCODE_PROFILE,
    name: "ZCode",
    envVar: "AGENTHERD_ZCODE",
    // The owner's own zcode-acp bridge (npm zcode-acp-server, ADR 0112): it speaks ACP over
    // stdio with the explicit `server` argument and drives the owner's own ZCode backend and
    // account. Not shipped or downloaded. Backend discovery is the bridge's own — an explicit
    // ZCODE_BIN or ZCODE_NODE passes through (agentEnv), an unset one stays unset. Before the
    // first prompt AgentHerd verifies the session's `build` mode (AgentProfile.mode): live
    // qualification (openspec/changes/support-zcode-acp) showed `build` is the mode where
    // writes and commands ask through ACP, while `guarded`/`edit` run them without asking.
    // Older bridges can answer a mode from a fallback default instead of the running session.
    systemNames: ["zcode-acp"],
    acpArgs: ["server"],
    env: {},
    ownModels: true,
    mode: ZCODE_REQUIRED_MODE,
    minBridgeVersion: ZCODE_BRIDGE_MIN_VERSION,
  },
  {
    id: "qwen",
    name: "Qwen Code",
    envVar: "AGENTHERD_QWEN",
    // The owner's own Qwen Code (npm @qwen-code/qwen-code, ADR 0125): `qwen --acp` serves ACP with
    // the model set up in Qwen Code itself. Not shipped or downloaded.
    systemNames: ["qwen"],
    // default: every edit, and every command that does more than read, asks over ACP. Without the
    // argument Qwen Code starts in its own `auto` mode, where a shell write inside the workspace
    // runs with no request (openspec/changes/support-qwen-code-acp).
    acpArgs: ["--acp", "--approval-mode", "default"],
    env: {},
    ownModels: true,
    initialMode: "default",
  },
  {
    id: "omp",
    name: "Oh My Pi",
    envVar: "AGENTHERD_OMP",
    systemNames: ["omp"],
    // OMP 19.4.8 sends shell writes through ACP but denies the write tool locally (ADR 0126).
    acpArgs: [
      "--mode",
      "acp",
      "--approval-mode",
      "always-ask",
      "--config",
      fileURLToPath(new URL("./omp-mcp.yml", import.meta.url)),
      "--only-mcp",
      "agentherd",
      "--no-tools",
      "--tools",
      "read,glob,grep,bash",
    ],
    // The default 250 ms can expire before the stdio relay finishes MCP negotiation.
    env: { OMP_MCP_STARTUP_TIMEOUT_MS: "5000" },
    ownModels: true,
  },
];

export function agentDef(id: string): AgentDef | undefined {
  return AGENTS.find((a) => a.id === id);
}

/** Scripts run with AgentHerd's own Node (Electron's in the app); binaries run directly. */
export function isScript(path: string): boolean {
  return /\.(c|m)?js$/i.test(path);
}

/**
 * A profile that starts `def` from `bin`. Pi goes through AgentHerd's ACP bridge (ADR 0022),
 * which `piCommand` supplies.
 */
export function agentProfile(
  def: AgentDef,
  bin: string,
  extraEnv: Record<string, string> = {},
): AgentProfile {
  const script = isScript(bin);
  return {
    id: def.id,
    name: def.name,
    command: script ? [process.execPath, bin, ...def.acpArgs] : [bin, ...def.acpArgs],
    env: { ...(script ? nodeEnv() : {}), ...def.env, ...extraEnv },
    exporter: null,
    ...(def.ownModels === true ? { ownModels: true } : {}),
    ...(def.mode !== undefined ? { mode: def.mode } : {}),
    ...(def.initialMode !== undefined ? { initialMode: def.initialMode } : {}),
    ...(def.minBridgeVersion === undefined ? {} : { minBridgeVersion: def.minBridgeVersion }),
  };
}

/** Default fetchers: GitHub and npm JSON, plain text for feeds. */
export const httpFetchers: Fetchers = {
  json: async (url) => {
    const response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "AgentHerd" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return response.json();
  },
  text: async (url) => {
    const response = await fetch(url, { headers: { "user-agent": "AgentHerd" } });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return response.text();
  },
};
