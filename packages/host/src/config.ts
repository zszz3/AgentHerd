// Host configuration: `<home>/config.json` (no secrets) and `<home>/secrets.json` (App Secret and
// model keys). Both are mode 600 inside a mode 700 directory.

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelSettings, SecretStore } from "@agentherd/core";
import type { ModelTiers } from "@agentherd/herder";
import type { AgentProfile, ChannelBinding, Locale, Mode } from "@agentherd/protocol";

import type { ExtraGuard } from "@agentherd/rules";

/** One installed plugin (ADR 0094). */
export interface PluginEntry {
  id: string;
  source: string;
  name: string;
  enabled: boolean;
  herder: boolean;
  installedAt: string;
  /** Where its files came from, for the 看源码 link. */
  link?: string;
}

export interface CliConfig {
  channel?: ChannelBinding;
  mode?: Mode;
  /** Additional guard list entries from the owner's local configuration (ADR 0029). */
  extraGuards?: ExtraGuard[];
  /** Language of channel texts: "zh-CN" (default) or "en". */
  locale?: Locale;
  /** Agent profiles in addition to the built-in `mock` profile. */
  profiles?: AgentProfile[];
  /** Model services and the model of each role (ADR 0021). Keys are in secrets.json. */
  models?: ModelSettings;
  /** Keep the Mac awake while tasks run (desktop app). */
  keepAwake?: boolean;
  /** Where the owner dragged models to (ADR 0028); models not here are placed by name. */
  modelTiers?: Partial<ModelTiers>;
  /** Installed plugins (ADR 0094); files in ~/.agentherd/plugins/<id>, keys in secrets.json. */
  plugins?: PluginEntry[];
  /** Connected apps (docs/spec/09-agent-tools.md §3). The Composio key is in secrets.json. */
  apps?: { composioUserId?: string };
  /** 小红书 and 知乎 (ADR 0058). Sign-ins are in ~/.agentherd/<platform>/, not here. */
  socials?: Partial<Record<"xiaohongshu" | "zhihu", import("./socials.ts").SocialConfig>>;
  /** News sources turned off in 应用连接 (ADR 0059); all are on unless listed. */
  feedsOff?: ("github-trending" | "hacker-news" | "arxiv")[];
  /** Documents pinned on the 文档 page, in pin order (ADR 0108). */
  docsPinned?: string[];
  /** Turn off built-in Tencent WeStock live quotes in 应用连接 (ADR 0076); on unless true. */
  westockOff?: boolean;
  /** 雪球基金 (Danjuan Funds) local browser session settings (ADR 0077). */
  danjuan?: { enabled?: boolean; acceptedAt?: string };
  /** The owner's Obsidian vault, told to every new task (ADR 0059). */
  obsidianVault?: string;
  /**
   * Profile fields the owner set while AgentHerd was not running (ADR 0091), e.g. 称呼 in the
   * first-run guide; written to memory when it starts. "" clears the field.
   */
  profileWaiting?: Partial<Record<string, string>>;
  /** The desktop pet (ADR 0070); DEFAULT_PET where missing. */
  pet?: Partial<import("./api.ts").PetSettings>;
  /** The Herder's working window (ADR 0097); missing is DEFAULT_HERDER_WINDOW. */
  herderWindow?: number;
  /** Local hour (0–23) when the daily mailbox digest goes out; missing is DIGEST_HOUR (9). */
  mailboxDigestHour?: number;
  /** What the owner calls this computer on their other devices; missing is the system's name. */
  deviceName?: string;
  /** Found model services the owner put away with × (ADR 0107): marks from `foundMark`. */
  foundHidden?: string[];
}

export function agentherdHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENTHERD_HOME ?? join(homedir(), ".agentherd");
}

export function configPath(home: string): string {
  return join(home, "config.json");
}

function validGuard(entry: unknown): entry is ExtraGuard {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const guard = entry as Record<string, unknown>;
  const nonblank = (s: unknown) => typeof s === "string" && s.trim().length > 0;
  return (
    Object.keys(guard).every((k) => ["id", "reason", "command", "pathPrefix"].includes(k)) &&
    nonblank(guard.id) &&
    nonblank(guard.reason) &&
    ("command" in guard || "pathPrefix" in guard) &&
    (!("command" in guard) || nonblank(guard.command)) &&
    (!("pathPrefix" in guard) || nonblank(guard.pathPrefix))
  );
}

export function readConfig(home: string): CliConfig {
  const path = configPath(home);
  if (!existsSync(path)) return {};
  const config = JSON.parse(readFileSync(path, "utf8")) as CliConfig;
  if (
    config.extraGuards !== undefined &&
    (!Array.isArray(config.extraGuards) || !config.extraGuards.every(validGuard))
  ) {
    throw new Error(
      "Invalid extraGuards in config.json. Each entry needs id, reason and command or pathPrefix.",
    );
  }
  return config;
}

export function writeConfig(home: string, config: CliConfig): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writePrivateFile(configPath(home), config);
}

/** A failed binding must leave the previous file readable. */
function writePrivateFile(path: string, value: unknown): void {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function secretsPath(home: string): string {
  return join(home, "secrets.json");
}

function readSecrets(home: string): Record<string, string> {
  const path = secretsPath(home);
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
}

function writeSecrets(home: string, secrets: Record<string, string>): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writePrivateFile(secretsPath(home), secrets);
}

/**
 * Secrets in `<home>/secrets.json`, readable only by the user (mode 600). Accounts are
 * `feishu:<appId>`, `model:<serviceId>`, `composio` (the owner's Composio API key) and `devices`
 * (this device's own keys and the herd key, ADR 0130).
 */
export function secretFile(home: string): SecretStore {
  return {
    get(account) {
      const value = readSecrets(home)[account];
      return value === "" ? undefined : value;
    },
    set(account, value) {
      writeSecrets(home, { ...readSecrets(home), [account]: value });
    },
    delete(account) {
      const secrets = readSecrets(home);
      if (!(account in secrets)) return;
      delete secrets[account];
      writeSecrets(home, secrets);
    },
  };
}

/** The Feishu App Secret functions a FeishuChannel needs, backed by `secretFile(home)`. */
export function feishuSecrets(home: string): {
  getSecret(appId: string): Promise<string>;
  saveSecret(appId: string, secret: string): Promise<void>;
} {
  const store = secretFile(home);
  return {
    async getSecret(appId) {
      const secret = store.get(`feishu:${appId}`);
      if (secret === undefined) {
        throw new Error(`no App Secret for ${appId}; run "agentherd setup feishu"`);
      }
      return secret;
    },
    async saveSecret(appId, secret) {
      store.set(`feishu:${appId}`, secret);
    },
  };
}
