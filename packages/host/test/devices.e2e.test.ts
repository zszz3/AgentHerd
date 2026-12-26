// E2E-DEVICES (docs/spec/07-testing-and-acceptance.md): whole hosts, each with its own home, and a
// real sync server between them.

import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeChannel } from "@agentherd/channel-fake";
import { createSelfSigned, fingerprintOf } from "@agentherd/sync-server/cert";
import { type NodeServer, startServer } from "@agentherd/sync-server/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DevicesView, HostEvent } from "../src/api.ts";
import { secretFile } from "../src/config.ts";
import { Host } from "../src/host.ts";
import { computerName } from "../src/this-computer.ts";

const PASSWORD = "the server password";

let server: NodeServer;
let address: string;
const hosts: Host[] = [];

beforeEach(async () => {
  const { cert, key } = createSelfSigned();
  server = await startServer({
    data: mkdtempSync(join(tmpdir(), "ah-sync-")),
    matches: async (password) => password === PASSWORD,
    host: "127.0.0.1",
    tls: { cert, key },
  });
  address = `https://127.0.0.1:${server.port}/#cert=${fingerprintOf(cert)}`;
});
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop();
  await server.close();
});

async function makeHost(
  name: string,
  home = mkdtempSync(join(tmpdir(), "ah-")),
): Promise<{ host: Host; home: string; views: DevicesView[] }> {
  const host = new Host({
    home,
    userHome: home,
    secrets: secretFile(home),
    // Nothing here may leave through the proxy of the computer that runs the tests.
    env: { HTTPS_PROXY: "", HTTP_PROXY: "", https_proxy: "", http_proxy: "" },
    profiles: () => [],
    createChannel: () => new FakeChannel(),
    devicesRetryMs: 20,
  });
  hosts.push(host);
  const views: DevicesView[] = [];
  host.onEvent((e: HostEvent) => {
    if (e.topic === "devices") views.push(e.data);
  });
  host.nameDevice(name);
  await host.start();
  return { host, home, views };
}

async function stop(host: Host): Promise<void> {
  hosts.splice(hosts.indexOf(host), 1);
  await host.stop();
}

const names = (h: Host): string[] => h.devices().devices.map((d) => d.name);
const soon = (check: () => unknown) => expect.poll(check, { timeout: 8_000, interval: 10 });

async function pair(a: Host, b: Host): Promise<void> {
  const { pairing } = await a.startPairing(PASSWORD);
  await b.joinPairing(pairing?.link ?? "");
  await soon(() => a.devices().pairing?.step).toBe("compare");
  await soon(() => b.devices().pairing?.step).toBe("compare");
  expect(a.devices().pairing?.digits).toMatch(/^\d{6}$/);
  expect(a.devices().pairing?.digits).toBe(b.devices().pairing?.digits);
  await a.confirmPairing(true);
  await soon(() => b.devices().state).toBe("online");
  await soon(() => [a, b].every((h) => h.devices().devices.some((d) => d.online))).toBe(true);
}

describe("E2E-DEVICES-PAIR", () => {
  it("two computers pair, see each other come and go, and one can be removed", async () => {
    const a = await makeHost("公司 Mac");
    let b = await makeHost("家里 iMac");
    expect(a.host.devices()).toMatchObject({ ready: true, state: "off", devices: [] });
    await expect(a.host.setSyncServer(address, "guess")).rejects.toThrow("wrong-password");
    await a.host.setSyncServer(address, PASSWORD);
    await soon(() => a.host.devices().state).toBe("online");

    await pair(a.host, b.host);
    expect(names(a.host)).toEqual(["家里 iMac"]);
    expect(names(b.host)).toEqual(["公司 Mac"]);
    // The app is told of every step.
    expect(a.views.map((v) => v.pairing?.step)).toEqual(
      expect.arrayContaining(["link", "compare", "joining"]),
    );
    expect(a.views.at(-1)).toEqual(a.host.devices());

    // Off: a sees it go; what was said meanwhile is there after a restart.
    await stop(b.host);
    await soon(() => a.host.devices().devices[0]?.online).toBe(false);
    a.host.nameDevice("书房 Mac");
    b = await makeHost("家里 iMac", b.home);
    await soon(() => names(b.host)).toEqual(["书房 Mac"]);
    await soon(() => a.host.devices().devices[0]?.online).toBe(true);

    // Removed: cut off, and it says so.
    const id = a.host.devices().devices[0]?.id ?? "";
    await a.host.removeDevice(id, PASSWORD);
    expect(names(a.host)).toEqual([]);
    await soon(() => b.host.devices().problem).toBe("removed");
    // It can start over.
    await b.host.leaveDevices();
    expect(b.host.devices()).toMatchObject({ state: "off", devices: [] });
    await pair(a.host, b.host);
  });

  it("a new device sees tasks only when the owner says so, and the switch outlives a restart", async () => {
    let a = await makeHost("A");
    const b = await makeHost("B");
    await a.host.setSyncServer(address, PASSWORD);
    await soon(() => a.host.devices().state).toBe("online");
    const { pairing } = await a.host.startPairing(PASSWORD);
    await b.host.joinPairing(pairing?.link ?? "");
    await soon(() => a.host.devices().pairing?.step).toBe("compare");
    expect(a.host.devices().pairing?.type).toBe("computer");
    await a.host.confirmPairing(true, true);
    await soon(() => a.host.devices().devices[0]?.tasks).toBe(true);
    await soon(() => b.host.devices().devices[0]?.type).toBe("computer");
    // Each computer has its own switch.
    expect(b.host.devices().devices[0]?.tasks).toBe(false);

    await stop(a.host);
    a = await makeHost("A", a.home);
    const id = a.host.devices().devices[0]?.id ?? "";
    expect(a.host.devices().devices[0]?.tasks).toBe(true);
    expect(a.host.allowDeviceTasks(id, false).devices[0]?.tasks).toBe(false);
    expect(() => a.host.allowDeviceTasks("nobody", true)).toThrow("unknown device");
  });

  it("keeps keys in secrets.json only, and connects again after 重新连接", async () => {
    const a = await makeHost("A");
    const b = await makeHost("B");
    await a.host.setSyncServer(address, PASSWORD);
    await soon(() => a.host.devices().state).toBe("online");
    await pair(a.host, b.host);
    await a.host.reconnect();
    await soon(() => a.host.devices().devices[0]?.online).toBe(true);
    await soon(() => b.host.devices().devices[0]?.online).toBe(true);

    const { home } = a;
    await stop(a.host);
    const secret = JSON.parse(secretFile(home).get("devices") ?? "") as {
      keys: { sign: { d: string }; seal: { d: string } };
      herdKeys: { key: string }[];
    };
    const hidden = [
      secret.keys.sign.d,
      secret.keys.seal.d,
      ...secret.herdKeys.map((k) => k.key),
      PASSWORD,
    ];
    for (const file of ["herd.db", "config.json"]) {
      const bytes = readFileSync(join(home, file));
      for (const text of hidden) expect(bytes.includes(text), file).toBe(false);
    }
  });

  it("refuses before AgentHerd runs, and says so in the view", async () => {
    const home = mkdtempSync(join(tmpdir(), "ah-"));
    const host = new Host({
      home,
      userHome: home,
      secrets: secretFile(home),
      profiles: () => [],
      createChannel: () => new FakeChannel(),
    });
    expect(host.devices()).toMatchObject({ ready: false, state: "off" });
    await expect(host.startPairing(PASSWORD)).rejects.toThrow("not running");
  });
});

describe("computerName", () => {
  it("is the name in the system settings, else the host name", () => {
    expect(computerName("darwin", () => "豫的 MacBook\n", "mac.local")).toBe("豫的 MacBook");
    const fails = (): string => {
      throw new Error("not set");
    };
    expect(computerName("darwin", fails, "mac.local")).toBe("mac");
    expect(computerName("win32", fails, "PC-1")).toBe("PC-1");
  });
});
