// The owner's 飞书 through the official lark-cli (ADR 0059). AgentHerd does not talk to the docs,
// calendar or base APIs itself: it finds or installs lark-cli, sets it up with AgentHerd's own
// Feishu app when it has none, signs the owner in by QR (device flow), and tells every new task
// that lark-cli is there. What a lark-cli command may do is decided in rules/outbound.ts.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { commandLine, killTree } from "@agentherd/acp-client";
import { envValue, onPath, searchPath } from "./profiles.ts";

export type LarkState = "missing" | "installing" | "no-app" | "signed-out" | "ready" | "failed";

export interface LarkView {
  state: LarkState;
  /** The owner's name in 飞书, when signed in. */
  account?: string;
  /**
   * What the sign-in reaches, when signed in: the first part of each granted scope, sorted
   * (`docs`, `im`, `task` …). It comes from the login lark-cli holds, which may be older or wider
   * than the domains AgentHerd asks for (LARK_DOMAINS).
   */
  granted?: string[];
  version?: string;
  problem?: string;
  checkedAt?: string;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Run = (
  file: string,
  args: readonly string[],
  opts?: { input?: string; timeoutMs?: number },
) => Promise<RunResult>;

/** The domains a sign-in asks for: what agents need for docs, sheets, base, calendar and tasks. */
export const LARK_DOMAINS = [
  "docs",
  "drive",
  "wiki",
  "sheets",
  "base",
  "markdown",
  "slides",
  "calendar",
  "task",
  "minutes",
  "contact",
  "im",
];
/** The `--domain` values lark-cli 1.0 accepts, so a grant asks only for a known area (ADR 0114). */
export const LARK_GRANTABLE: ReadonlySet<string> = new Set([
  "application",
  "approval",
  "apps",
  "attendance",
  "base",
  "calendar",
  "contact",
  "docs",
  "drive",
  "event",
  "im",
  "mail",
  "markdown",
  "mindnotes",
  "minutes",
  "note",
  "okr",
  "sheets",
  "slides",
  "task",
  "vc",
  "wiki",
]);
const PACKAGE = "@larksuite/cli";
const LOGIN_WAIT_MS = 10 * 60_000;

const MAX_BUFFER = 8 * 1024 * 1024;

/**
 * On Windows, the lark-cli.exe behind an npm shim. The shim runs `node scripts/run.js`, which
 * starts the exe without `windowsHide`, so every check flashed a terminal window on the owner's
 * desktop. Started directly, the exe is hidden like any other child.
 */
export function nativeLarkCli(shim: string, exists: (p: string) => boolean): string | undefined {
  if (!/\.(cmd|ps1|bat)$/i.test(shim) && win32.extname(shim) !== "") return undefined;
  const exe = win32.join(
    win32.dirname(shim),
    "node_modules",
    "@larksuite",
    "cli",
    "bin",
    "lark-cli.exe",
  );
  return exists(exe) ? exe : undefined;
}

export const runFile: Run = (file, args, opts = {}) =>
  new Promise((resolve) => {
    const line = commandLine(file, args);
    const verbatim = "windowsVerbatimArguments" in line && line.windowsVerbatimArguments === true;
    const child = spawn(line.command, line.args, {
      env: { ...process.env, ...line.env },
      windowsHide: true,
      ...(verbatim ? { windowsVerbatimArguments: true } : {}),
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let spawnError: NodeJS.ErrnoException | undefined;
    let timedOut = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString("utf8");
      let stderr = Buffer.concat(errChunks).toString("utf8");
      if (stderr === "" && spawnError !== undefined) {
        stderr = spawnError.code ? `${spawnError.code}: ${spawnError.message}` : spawnError.message;
      } else if (stderr === "" && timedOut) {
        stderr = "timed out";
      }
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGKILL");
    }, opts.timeoutMs ?? 60_000);
    timer.unref();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes < MAX_BUFFER) {
        outChunks.push(chunk);
        outBytes += chunk.length;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errBytes < MAX_BUFFER) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      }
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      spawnError = error;
      finish(1);
    });
    child.on("close", (code) => {
      finish(code ?? 1);
    });
    if (opts.input !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(opts.input);
    }
  });

/** `docs:document:readonly im:message …` → `["docs", "im"]`: the areas a sign-in reaches. */
export function scopeAreas(scope: string | undefined): string[] {
  if (scope === undefined) return [];
  const areas = scope
    .split(/\s+/)
    .map((s) => s.split(":")[0] ?? "")
    .filter((s) => s !== "");
  return [...new Set(areas)].sort();
}

/** JSON in a lark-cli answer (it prints errors as JSON on stderr). */
function json(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  try {
    return JSON.parse(text.slice(start)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export interface LarkOptions {
  changed: () => void;
  log?: (line: string) => void;
  run?: Run;
  /** Where to look for lark-cli besides PATH. */
  dirs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  /** AgentHerd's own Feishu app, to set lark-cli up when it has no app yet. */
  app?: () => Promise<{ appId: string; secret: string; brand: string } | undefined>;
  /** A QR code image (data URL) for a link. */
  qr: (url: string) => Promise<string>;
}

export class Lark {
  private readonly opts: LarkOptions;
  private readonly run: Run;
  private view: LarkView = { state: "signed-out" };
  private bin: string | undefined;
  private waiting = false;

  constructor(opts: LarkOptions) {
    this.opts = opts;
    this.run = opts.run ?? runFile;
  }

  current(): LarkView {
    return this.view;
  }

  private set(view: LarkView): void {
    this.view = { ...view, checkedAt: new Date().toISOString() };
    this.opts.changed();
  }

  /** lark-cli on PATH or in the usual install places. */
  find(): string | undefined {
    const plat = this.opts.platform ?? process.platform;
    const env = this.opts.env ?? process.env;
    const exists = this.opts.exists ?? existsSync;
    const sep = plat === "win32" ? win32.delimiter : posix.delimiter;
    const extraWin =
      plat === "win32"
        ? [
            win32.join(
              envValue(env, "APPDATA") ?? win32.join(homedir(), "AppData", "Roaming"),
              "npm",
            ),
            win32.join(
              envValue(env, "LOCALAPPDATA") ?? win32.join(homedir(), "AppData", "Local"),
              "pnpm",
            ),
          ]
        : [];
    const path = [...(this.opts.dirs ?? []), searchPath(env, plat), ...extraWin]
      .filter((d) => d !== "")
      .join(sep);
    const found = onPath(["lark-cli"], path, exists, plat, envValue(env, "PATHEXT"));
    return found === undefined || plat !== "win32"
      ? found
      : (nativeLarkCli(found, exists) ?? found);
  }

  /** Looks again: installed, set up, signed in. */
  async check(): Promise<LarkView> {
    this.bin = this.find();
    if (this.bin === undefined) {
      this.set({ state: "missing" });
      return this.view;
    }
    const version = (await this.run(this.bin, ["--version"])).stdout.match(/[\d.]+/)?.[0];
    const status = await this.run(this.bin, ["auth", "status"]);
    const answer = json(status.stdout) ?? json(status.stderr);
    const base = version === undefined ? {} : { version };
    const error = answer?.error as { subtype?: string; message?: string } | undefined;
    if (error?.subtype === "not_configured") {
      this.set({ ...base, state: "no-app" });
    } else if (error !== undefined || answer === undefined) {
      this.set({
        ...base,
        state: "failed",
        problem: error?.message ?? status.stderr.trim().slice(0, 200),
      });
    } else {
      const user = (
        answer.identities as {
          user?: { status?: string; userName?: string; tokenStatus?: string; scope?: string };
        }
      )?.user;
      // "needs_refresh": the access token ran out and lark-cli refreshes it by itself on the
      // next call, so the owner is still signed in.
      if (user?.status === "ready" || user?.status === "needs_refresh") {
        const granted = scopeAreas(user.scope);
        this.set({
          ...base,
          state: "ready",
          ...(user.userName ? { account: user.userName } : {}),
          ...(granted.length > 0 ? { granted } : {}),
        });
      } else {
        this.set({ ...base, state: "signed-out" });
      }
    }
    return this.view;
  }

  private async install(): Promise<void> {
    const plat = this.opts.platform ?? process.platform;
    const env = this.opts.env ?? process.env;
    const exists = this.opts.exists ?? existsSync;
    const sep = plat === "win32" ? win32.delimiter : posix.delimiter;
    const candidates: string[] = [];
    if (plat === "win32") {
      const programFiles = envValue(env, "ProgramFiles") ?? "C:\\Program Files";
      const path = [searchPath(env, plat), win32.join(programFiles, "nodejs")].join(sep);
      const found = onPath(["npm"], path, exists, plat, envValue(env, "PATHEXT"));
      if (found !== undefined) candidates.push(found);
      const pfNpm = win32.join(programFiles, "nodejs", "npm.cmd");
      if (!candidates.includes(pfNpm) && exists(pfNpm)) candidates.push(pfNpm);
    } else {
      candidates.push(
        "npm",
        join(homedir(), ".local", "bin", "npm"),
        "/opt/homebrew/bin/npm",
        "/usr/local/bin/npm",
      );
    }
    this.set({ state: "installing" });
    for (const n of candidates) {
      if (n !== "npm" && !exists(n)) continue;
      const r = await this.run(n, ["install", "-g", PACKAGE], { timeoutMs: 5 * 60_000 });
      if (r.code === 0) {
        this.opts.log?.(`[lark] installed ${PACKAGE}`);
        return;
      }
      if (!/ENOENT/.test(r.stderr))
        throw new Error(`npm install -g ${PACKAGE} failed: ${r.stderr.trim().slice(-200)}`);
    }
    throw new Error("npm was not found; install Node.js, then try again");
  }

  /** Installs and sets up lark-cli if needed, then starts a QR sign-in. */
  async connect(): Promise<{ image: string; url: string }> {
    let view = await this.check();
    try {
      if (view.state === "missing") {
        await this.install();
        view = await this.check();
        if (view.state === "missing") throw new Error("lark-cli was installed but cannot be found");
      }
      const bin = this.bin as string;
      if (view.state === "no-app") {
        const app = await this.opts.app?.();
        if (app === undefined) throw new Error("connect Feishu in AgentHerd first");
        const r = await this.run(
          bin,
          ["config", "init", "--app-id", app.appId, "--app-secret-stdin", "--brand", app.brand],
          { input: `${app.secret}\n` },
        );
        if (r.code !== 0)
          throw new Error(
            (json(r.stderr)?.error as { message?: string })?.message ?? r.stderr.trim(),
          );
      }
      const { url, code } = await this.startLogin(bin, LARK_DOMAINS);
      const image = await this.opts.qr(url);
      this.set({ ...this.view, state: "signed-out" });
      this.wait(bin, code);
      return { image, url };
    } catch (error) {
      this.set({ state: "failed", problem: (error as Error).message });
      throw error;
    }
  }

  /**
   * Asks the signed-in account for more domains, such as `calendar` (ADR 0114). lark-cli adds the
   * new scopes to the ones it holds, so nothing granted before is lost and nobody is signed out.
   * A failure leaves the sign-in as it was.
   */
  async grant(domains: readonly string[]): Promise<{ image: string; url: string }> {
    const unknown = domains.filter((d) => !LARK_GRANTABLE.has(d));
    if (domains.length === 0 || unknown.length > 0) {
      throw new Error(`not a 飞书 area lark-cli can grant: ${unknown.join(", ") || "none"}`);
    }
    const view = await this.check();
    if (view.state !== "ready" || this.bin === undefined) {
      throw new Error("sign in to 飞书 first");
    }
    const { url, code } = await this.startLogin(this.bin, domains);
    const image = await this.opts.qr(url);
    this.wait(this.bin, code);
    return { image, url };
  }

  /** Starts a device-code sign-in for these domains; the owner finishes it by scanning. */
  private async startLogin(
    bin: string,
    domains: readonly string[],
  ): Promise<{ url: string; code: string }> {
    const login = await this.run(bin, [
      "auth",
      "login",
      "--no-wait",
      "--json",
      "--domain",
      domains.join(","),
    ]);
    const started = json(login.stdout) ?? json(login.stderr);
    const url = started?.verification_url as string | undefined;
    const code = started?.device_code as string | undefined;
    if (url === undefined || code === undefined) {
      throw new Error(
        ((started?.error as { message?: string }) ?? {}).message ?? "lark-cli gave no sign-in link",
      );
    }
    return { url, code };
  }

  /** Finishes the sign-in in the background once the owner has scanned. */
  private wait(bin: string, code: string): void {
    if (this.waiting) return;
    this.waiting = true;
    void this.run(bin, ["auth", "login", "--device-code", code], { timeoutMs: LOGIN_WAIT_MS })
      .then((r) => {
        if (r.code !== 0)
          this.opts.log?.(`[lark] sign-in did not finish: ${r.stderr.trim().slice(0, 200)}`);
      })
      .finally(() => {
        this.waiting = false;
        void this.check();
      });
  }

  async logout(): Promise<void> {
    const bin = this.bin ?? this.find();
    if (bin !== undefined) await this.run(bin, ["auth", "logout"]);
    await this.check();
  }

  async test(): Promise<{ ok: boolean; message: string }> {
    const v = await this.check();
    if (v.state === "ready") return { ok: true, message: `连接正常，账号「${v.account ?? "?"}」` };
    if (v.state === "missing")
      return { ok: false, message: "还没装 lark-cli，点「连接」会自动安装" };
    if (v.state === "no-app" || v.state === "signed-out")
      return { ok: false, message: "还没登录，点「连接」扫码" };
    return { ok: false, message: `连不上：${v.problem ?? "未知原因"}` };
  }

  /** What every new task is told when 飞书 is signed in. */
  note(): string | undefined {
    if (this.view.state !== "ready") return undefined;
    return [
      `飞书: lark-cli is installed and signed in as the owner${this.view.account ? ` (${this.view.account})` : ""}.`,
      "Use it for 飞书 docs, wiki, sheets, base, calendar, tasks and minutes: `lark-cli <domain> --help`, guides with `lark-cli skills read lark-doc` (or lark-sheets, lark-base, lark-calendar …).",
      "Unless the owner set it otherwise, reading and creating new docs run at once; changing existing docs, sheets or events, and messages, wait for the owner's OK.",
    ].join(" ");
  }
}
