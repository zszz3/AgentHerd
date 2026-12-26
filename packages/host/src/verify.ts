// The 验证 (check) button: start an agent's ACP server in an empty folder, open a session and close
// it. This proves the CLI starts, speaks ACP and is signed in, without sending a prompt.

import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentConnection,
  AgentSpawnError,
  InitialModeError,
  startAgent,
} from "@agentherd/acp-client";
import {
  type AgentProfile,
  bridgeVersionError,
  normalizeZcodeProfile,
  ZCODE_PROFILE,
} from "@agentherd/protocol";
import { redact } from "@agentherd/rules";
import type { AgentCheck } from "./api.ts";

export const VERIFY_TIMEOUT_MS = 60_000;

const AUTH_ERRORS = [
  /\bauth(?:entication)? (?:is )?required\b|\bauthentication failed\b/i,
  /\bnot (?:authenticated|logged in|signed in)\b|\b(?:login|log[ -]in|sign[ -]in) (?:is )?(?:required|first)\b/i,
  /\b(?:please|must|need to) (?:run (?:[\w.-]+ )?(?:auth )?)?(?:login|log in|sign in)\b(?!-shell)/i,
  /\b(?:invalid|missing|expired) (?:api key|credentials?|access token)\b/i,
  /\b(?:api key|credentials?|access token) (?:is |are )?(?:invalid|missing|expired|required|not set)\b/i,
  /\b(?:http|status(?: code)?)\s*[:=]?\s*401\b|\b401\s+unauthori[sz]ed\b/i,
  /^(?:error:\s*)?unauthori[sz]ed\b[.!]?$/im,
];
// A concrete launch failure is stronger than a secondary auth error. A reader closing without
// cause is weaker: an explicit authentication error in the same diagnostic still explains it.
const BACKEND_MISSING_ERRORS = [
  /\bspawn [^\n]*(?:zcode|app-server)[^\n]*\b(?:ENOENT|EACCES)\b/i,
  /\b(?:cannot find module|no such file or directory)[^\n]*\bzcode\.cjs\b/i,
  /\b(?:zcode )?backend(?: executable| binary)? (?:was |is )?(?:not found|missing)\b/i,
  /\b(?:cannot|could not|unable to) find (?:the )?(?:(?:zcode )?backend (?:executable|binary)|zcode (?:backend|executable|binary|cli))\b/i,
  /\bZCODE_(?:BIN|NODE)[^\n]*(?:does not exist|not found)\b/i,
  /\b(?:failed|unable) to spawn (?:the )?(?:zcode )?backend\b/i,
  /\bbackend[^\n]*\bspawn[^\n]*\b(?:ENOENT|EACCES)\b/i,
];
const BACKEND_EXIT = /\b(?:backend(?::| )+reader exited|backend (?:is )?dead)\b/i;

export interface VerifyOptions {
  timeoutMs?: number;
  start?: typeof startAgent;
}

/** Removes terminal colour codes so the GUI shows plain text. */
export function stripAnsi(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching ESC is the point.
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

/** Keeps secrets and personal paths out of what the check returns and the host logs. */
function redacted(text: string, env: Record<string, string>): string {
  let detail = redact(stripAnsi(text), env);
  const paths = [
    [tmpdir(), "%TEMP%"],
    [homedir(), "%HOME%"],
    [env.HOME, "%HOME%"],
    [env.USERPROFILE, "%HOME%"],
  ] as const;
  const aliases = paths.flatMap(([path, label]) =>
    path
      ? [path, path.replaceAll("\\", "\\\\"), path.replaceAll("\\", "/")].map((form) => ({
          form,
          label,
        }))
      : [],
  );
  // On Windows the temp folder can be under the home directory.
  aliases.sort((a, b) => b.form.length - a.form.length);
  for (const { form, label } of aliases) detail = detail.replaceAll(form, label);
  return detail
    .replaceAll(/(?:sk|key|token|secret)[_-][A-Za-z0-9_-]{12,}/gi, "<token>")
    .replaceAll(/[\w.+-]+@[\w.-]+\.\w+/g, "<email>");
}

export async function verifyProfile(
  input: AgentProfile,
  opts: VerifyOptions = {},
): Promise<AgentCheck> {
  const profile = normalizeZcodeProfile(input);
  const started = Date.now();
  const dir = mkdtempSync(join(tmpdir(), "agentherd-check-"));
  let connection: AgentConnection | undefined;
  let timer: NodeJS.Timeout | undefined;
  const abort = new AbortController();
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    ...profile.env,
  };
  const sanitize = (text: string) => redacted(text, env).slice(0, 2000);
  const result = (fields: Partial<AgentCheck>): AgentCheck => ({
    id: profile.id,
    ok: false,
    needsLogin: false,
    authMethods: connection?.authMethods.map((m) => sanitize(m.name)) ?? [],
    ...(connection === undefined ? {} : { agentName: sanitize(connection.agentName) }),
    ...(typeof connection?.agentVersion === "string"
      ? { agentVersion: sanitize(connection.agentVersion) }
      : {}),
    ...fields,
    ms: Date.now() - started,
  });
  try {
    const timeoutMs = opts.timeoutMs ?? VERIFY_TIMEOUT_MS;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`));
        abort.abort();
      }, timeoutMs);
    });
    const starting = (opts.start ?? startAgent)(profile, { cwd: dir, signal: abort.signal });
    starting.catch(() => {});
    connection = await Promise.race([starting, timeout]);
    // Check before even creating a session, just as in a real task.
    const versionError = bridgeVersionError(profile, connection.agentVersion);
    if (versionError !== undefined)
      return result({ failure: "version", error: sanitize(versionError) });
    const sessionId = await Promise.race([connection.newSession(dir), timeout]);
    // A profile with a required permission mode (ZCode, ADR 0112) is only verified through the
    // same preparation a task uses: set the mode and wait for the session's own confirmation.
    // This is also where a missing backend or an unusable sign-in shows, because the bridge
    // starts the backend session on this call.
    if (profile.mode !== undefined) {
      await Promise.race([connection.prepareSession(sessionId, profile.mode), timeout]);
    }
    return result({ ok: true });
  } catch (error) {
    // The mode check has a definitive reason. Do not append agent output or infer a login error.
    if (error instanceof InitialModeError) return result({ error: sanitize(error.message) });
    const message = error instanceof Error ? error.message : String(error);
    const stderr = connection?.stderr().slice(-5).join("\n") ?? "";
    const detail = stripAnsi(
      stderr === "" || message.includes(stderr) ? message : `${message}\n${stderr}`,
    );
    if (error instanceof AgentSpawnError) {
      return result({ failure: "spawn", error: sanitize(detail) });
    }
    // Auth methods and mentions of login-shell, backend, or session/read are not evidence of
    // either failure. Use the error and stderr rather than the advertised sign-in methods.
    const zcode = profile.id === ZCODE_PROFILE;
    const missingBackend = zcode && BACKEND_MISSING_ERRORS.some((pattern) => pattern.test(detail));
    // ACP reserves request error -32000 for authentication required.
    const authRequired = error instanceof Error && "code" in error && error.code === -32000;
    const needsLogin =
      !missingBackend && (authRequired || AUTH_ERRORS.some((pattern) => pattern.test(detail)));
    const backend = missingBackend || (zcode && !needsLogin && BACKEND_EXIT.test(detail));
    return result({
      needsLogin,
      ...(backend ? { failure: "backend" } : {}),
      error: sanitize(detail),
    });
  } finally {
    clearTimeout(timer);
    await connection?.close().catch(() => {});
    // On Windows the folder stays busy until the agent's process tree has gone; a folder left
    // behind in the temp dir must not turn the check's answer into an error.
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {}
  }
}
