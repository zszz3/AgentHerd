// Starts the host in an Electron utility process unless one already answers on the socket
// (e.g. `agentherd start` in a terminal). Node in Electron strips TypeScript types, so the host
// runs from its sources like the CLI does.

import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { hostDataPaths } from "@agentherd/host/data-home-paths";
import { isHostRunning } from "@agentherd/host/server";
import { app, type UtilityProcess, utilityProcess } from "electron";
import { desktopMijiaTransport } from "./mijia-desktop.ts";
import { runsPackaged } from "./packaged.ts";

let child: { process: UtilityProcess; detachLog(): void } | undefined;

/** The packaged app, not a development bundle renamed to AgentHerd. */
function packaged(): boolean {
  return runsPackaged(app.isPackaged, app.getAppPath(), process.resourcesPath);
}

/**
 * The host's sources: in the packaged app under Resources/host/packages (scripts/package-mac.ts,
 * laid out like the repo so the host finds pi-acp beside it), in development the repo's.
 */
function hostEntry(): string {
  if (process.env.AGENTHERD_HOST_ENTRY !== undefined) return process.env.AGENTHERD_HOST_ENTRY;
  return packaged()
    ? join(process.resourcesPath, "host", "packages", "host", "bin", "host.ts")
    : resolve(app.getAppPath(), "../../packages/host/bin/host.ts");
}

/**
 * The agents that ship with the app (ADR 0067): Resources/agents, or in development the folder
 * `pnpm --filter @agentherd/desktop fetch-agents` fills, when it exists.
 */
export function agentsDir(): string | undefined {
  if (process.env.AGENTHERD_AGENTS !== undefined) return process.env.AGENTHERD_AGENTS;
  const dir = packaged()
    ? join(process.resourcesPath, "agents")
    : resolve(app.getAppPath(), "agents");
  return existsSync(dir) ? dir : undefined;
}

function dwsPath(): string | undefined {
  const directory = packaged()
    ? join(process.resourcesPath, "dws")
    : resolve(app.getAppPath(), "dws");
  const executable = join(directory, process.platform === "win32" ? "dws.exe" : "dws");
  return existsSync(executable) ? executable : undefined;
}

export async function ensureHost(
  home: string,
  sock: string,
  quitting: () => boolean,
): Promise<void> {
  if ((await isHostRunning(sock)) || quitting()) return;
  const logFile = join(home, hostDataPaths.hostLog.relative);
  if (child === undefined) {
    const logDir = join(home, hostDataPaths.logs.relative);
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const agents = agentsDir();
    const dws = dwsPath();
    const env = { ...process.env };
    delete env.AGENTHERD_DWS;
    const p = utilityProcess.fork(hostEntry(), [], {
      serviceName: "AgentHerd host",
      stdio: "pipe",
      // The host resolves the data location itself, under its own lease.
      env: {
        ...env,
        ...(agents === undefined ? {} : { AGENTHERD_AGENTS: agents }),
        ...(dws === undefined ? {} : { AGENTHERD_DWS: dws }),
      },
    });
    desktopMijiaTransport.attach(p);
    const log = (chunk: Buffer) => {
      process.stdout.write(chunk);
      appendFileSync(logFile, chunk);
    };
    p.stdout?.on("data", log);
    p.stderr?.on("data", log);
    const detachLog = () => {
      p.stdout?.off("data", log);
      p.stderr?.off("data", log);
    };
    p.on("exit", (code) => {
      detachLog();
      console.error(`[desktop] host exited with code ${code}`);
      if (child?.process === p) child = undefined;
    });
    child = { process: p, detachLog };
  }
  for (let i = 0; i < 100; i++) {
    if (await isHostRunning(sock)) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`the host did not start within 15 s; see ${logFile}`);
}

/** How long the host gets to stop by itself before it is killed. */
export const HOST_STOP_MS = 8000;
/** How long a killed host gets to exit before quit goes on without it. */
const HOST_KILL_MS = 2000;

export function ownsHost(): boolean {
  return child !== undefined;
}

/**
 * Asks the host to stop (it ends its tasks and tells the owner), then kills it if it is still
 * running after `HOST_STOP_MS` and waits up to `HOST_KILL_MS` for it to exit. On Windows `kill()` ends the process at once, so the message
 * is the only way the host gets to clean up.
 */
export function stopOwnedHost(timeoutMs = HOST_STOP_MS): Promise<void> {
  const owned = child;
  child = undefined;
  if (owned === undefined) return Promise.resolve();
  const { process: p, detachLog } = owned;
  return new Promise((done) => {
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    // Until it has exited the host holds its shared lease, which a relaunch would see as busy.
    const kill = () => {
      detachLog();
      p.kill();
      killTimer = setTimeout(done, HOST_KILL_MS);
    };
    const timer = setTimeout(kill, timeoutMs);
    p.once("exit", () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      done();
    });
    desktopMijiaTransport.detach(p);
    try {
      p.postMessage({ type: "stop" });
    } catch {
      clearTimeout(timer);
      kill();
    }
  });
}
