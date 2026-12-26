// Approval and publish scenarios each run a mock ACP process with a fake owner channel.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel, type SentMessage } from "@agentherd/channel-fake";
import type { AgentProfile, ItemView } from "@agentherd/protocol";
import type { ExtraGuard } from "@agentherd/rules";
import { afterEach, expect } from "vitest";
import { compareWithLog } from "../../src/change-log.ts";
import type { FakeClock } from "../../src/clock.ts";
import { Herd } from "../../src/herd.ts";
import type { HerderEvent, VoiceRequest } from "../../src/herder-port.ts";
import { Store } from "../../src/store.ts";

const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
export const dir = mkdtempSync(join(tmpdir(), "agentherd-e2e-"));
let herds: Herd[] = [];
let homes: { home: string; store: Store }[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
  // Every write of the run is in the change log: a copy rebuilt from it equals herd.db (plan 020).
  for (const { home, store } of homes) {
    store.close();
    expect(compareWithLog(home).differences).toEqual([]);
  }
  homes = [];
});

function profile(script: string, id = "mock"): AgentProfile {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, script);
  return {
    id,
    name: "Mock",
    command: [process.execPath, BIN, "--script", file],
    env: {},
    exporter: null,
  };
}

export async function setup(
  script: string,
  opts: {
    remindMinutes?: number;
    clock?: FakeClock;
    events?: HerderEvent[];
    extraGuards?: ExtraGuard[];
    profileId?: string;
    /** The Herder speaks for tasks; what it was asked is kept here. */
    voiced?: VoiceRequest[];
  } = {},
) {
  const channel = new FakeChannel("owner");
  const home = mkdtempSync(join(tmpdir(), "agentherd-e2e-home-"));
  const store = Store.open(join(home, "herd.db"));
  homes.push({ home, store });
  const herd = new Herd({
    home: dir,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    locale: "en",
    profiles: [profile(script, opts.profileId)],
    store,
    ...(opts.extraGuards === undefined ? {} : { extraGuards: opts.extraGuards }),
    ...(opts.clock === undefined ? {} : { clock: opts.clock }),
    ...(opts.remindMinutes === undefined ? {} : { remindMinutes: opts.remindMinutes }),
    ...(opts.events === undefined && opts.voiced === undefined
      ? {}
      : {
          herder: () => ({
            ownerMessage: () => {},
            ownerAnswer: () => {},
            event: (e: HerderEvent) => opts.events?.push(e),
            ...(opts.voiced === undefined
              ? {}
              : {
                  voice: async (request: VoiceRequest) => {
                    opts.voiced?.push(request);
                    return "told";
                  },
                }),
            stop: async () => {},
          }),
        }),
  });
  herds.push(herd);
  await herd.start();
  return { channel, store, herd };
}

export const isOpenItem = (m: SentMessage) =>
  m.view.kind === "item" && (m.view as ItemView).final === undefined;

// Only a mass delete reaches the owner (ADR 0029); a plain command is approved by AgentHerd.
export const ONE_PERMISSION = (expect: string, command = "rm -rf ./*") => `
turns:
  - - tool_call: { id: t1, title: "Run ${command}", kind: execute, command: "${command}", status: pending }
    - request_permission:
        toolCall: { id: t1, title: "Run ${command}", kind: execute, command: "${command}" }
        expect: ${expect}
    - message: "done"
    - end_turn: end_turn
`;
