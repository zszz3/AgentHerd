#!/usr/bin/env node
// The AgentHerd host process: `node packages/host/bin/host.ts`. The desktop app starts the same
// thing in an Electron utility process.

import { recoverHome } from "../src/data-folder.ts";
import { GitHubRunDesktop, type RunPort } from "../src/github-run-desktop.ts";
import { agentherdHome, runHost } from "../src/index.ts";

type ParentPort = import("../src/mijia-desktop-bridge.ts").DesktopParentPort;
const parentPort = (process as { parentPort?: ParentPort }).parentPort;
const runDesktop = parentPort ? new GitHubRunDesktop() : undefined;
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
  if (data?.type === "github-run:attach") {
    const port = (message as { ports?: RunPort[] }).ports?.[0];
    if (port) runDesktop?.attach(port);
  }
});

const home = agentherdHome();
recoverHome(home);
const running = await runHost({ home, ...(runDesktop && { runDesktop }) });
let stopping = false;
const stopDesktop =
  parentPort && !stopWhenReady ? running.host.attachDesktopMijia(parentPort) : undefined;
requestStop = () => {
  if (stopping) return;
  stopDesktop?.();
  stopping = true;
  void running.stop().then(() => process.exit(0));
};
if (stopWhenReady) requestStop();
