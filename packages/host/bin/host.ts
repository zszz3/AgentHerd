#!/usr/bin/env node
// The AgentHerd host process: `node packages/host/bin/host.ts`. The desktop app starts the same
// thing in an Electron utility process.

import {
  acquireLocationLease,
  type LocationLease,
  locationContext,
  type RunningHost,
  resolveLocation,
  runHost,
} from "../src/index.ts";

type ParentPort = import("../src/mijia-desktop-bridge.ts").DesktopParentPort;
const parentPort = (process as { parentPort?: ParentPort }).parentPort;
let stopWhenReady = false;
let requestStop = () => {
  stopWhenReady = true;
};
process.on("SIGINT", () => requestStop());
process.on("SIGTERM", () => requestStop());
// The desktop app asks by message: on Windows a killed process gets no signal, it just dies.
parentPort?.on("message", (message) => {
  const data = message.data as { type?: unknown } | null;
  if (data?.type === "stop") requestStop();
});

// Hold the shared lease from before resolving until the host has stopped, so a location change
// cannot start while this process may write. After a failure that may leave partial resources
// running, exit instead of releasing: the OS releases the lease with the process.
const ctx = locationContext();
let lease: LocationLease;
let running: RunningHost;
try {
  lease = acquireLocationLease(ctx.base, "shared");
  running = await runHost(resolveLocation(ctx));
} catch (error) {
  console.error(`[host] ${(error as Error).message}`);
  process.exit(1);
}
let stopping = false;
const stopDesktop =
  parentPort && !stopWhenReady ? running.host.attachDesktopMijia(parentPort) : undefined;
requestStop = () => {
  if (stopping) return;
  stopDesktop?.();
  stopping = true;
  running.stop().then(
    () => {
      lease.release();
      process.exit(0);
    },
    (error: Error) => {
      console.error(`[host] stop failed: ${error.message}`);
      process.exit(1);
    },
  );
};
if (stopWhenReady) requestStop();
