// E2E-DEVICES (docs/spec/07-testing-and-acceptance.md): whole hosts, each with its own home, and a
// real sync server between them.

import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeChannel } from "@agentherd/channel-fake";
import {
  type Abilities,
  approvalKeyDigits,
  commitTo,
  type DeviceMessage,
  Devices,
  memoryStorage,
} from "@agentherd/devices";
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

  it("takes commands from an allowed phone, and answers each (E2E-TASKS-START)", async () => {
    const a = await makeHost("A");
    mkdirSync(join(a.home, "code", "shop-api", ".git"), { recursive: true });
    await a.host.setSyncServer(address, PASSWORD);
    await soon(() => a.host.devices().state).toBe("online");

    const heard: DeviceMessage[] = [];
    let said: Abilities | undefined;
    const kept = new Map<string, string>();
    const phone = new Devices({
      storage: memoryStorage(),
      secrets: {
        get: (account) => kept.get(account),
        set: (account, value) => void kept.set(account, value),
        delete: (account) => void kept.delete(account),
      },
      about: () => ({
        name: "手机",
        system: "Android",
        version: "1",
        type: "phone",
        can: ["tasks/1"],
      }),
      message: (m) => void heard.push(m),
      abilities: (_device, abilities) => {
        said = abilities;
      },
      changed: () => {},
      audit: () => {},
      retryMs: 20,
    });
    try {
      await phone.start();
      const { pairing } = await a.host.startPairing(PASSWORD);
      await phone.joinPairing(pairing?.link ?? "");
      await soon(() => a.host.devices().pairing?.step).toBe("compare");
      await a.host.confirmPairing(true, true);
      await soon(() => said).toEqual({ type: "computer", can: ["tasks/1"] });

      const computer = phone.view().devices[0]?.id ?? "";
      const give = (body: Record<string, unknown>) =>
        phone.send(computer, "task.command", { at: Date.now(), ...body });
      const answer = (id: string) =>
        heard.find((m) => m.kind === "task.answer" && m.body.id === id)?.body;
      give({ id: "f", type: "find", name: "shop-api" });
      await soon(() => answer("f")).toMatchObject({
        state: "done",
        folders: [{ label: "code/shop-api" }],
      });
      const [found] = (answer("f")?.folders ?? []) as { id: string }[];
      // This host has no agent, so the way to the choice of one is what is seen here.
      give({ id: "s", type: "start", folder: found?.id, words: "修一下 401", title: "修 401" });
      await soon(() => answer("s")).toMatchObject({ state: "refused", why: "no-agent" });

      a.host.allowDeviceTasks(a.host.devices().devices[0]?.id ?? "", false);
      give({ id: "off", type: "find", name: "shop-api" });
      await soon(() => answer("off")).toMatchObject({ state: "refused", why: "not-allowed" });
    } finally {
      await phone.stop();
    }
  }, 30_000);

  it("saves a phone's approval key only after the digits were compared (E2E-SIGNED-KEY)", async () => {
    const a = await makeHost("A");
    await a.host.setSyncServer(address, PASSWORD);
    await soon(() => a.host.devices().state).toBe("online");
    const storage = memoryStorage();
    const kept = new Map<string, string>();
    const heard: DeviceMessage[] = [];
    const phone = new Devices({
      storage,
      secrets: {
        get: (account) => kept.get(account),
        set: (account, value) => void kept.set(account, value),
        delete: (account) => void kept.delete(account),
      },
      about: () => ({
        name: "手机",
        system: "Android",
        version: "1",
        type: "phone",
        can: ["tasks/1", "approvals/1"],
      }),
      message: (m) => void heard.push(m),
      changed: () => {},
      audit: () => {},
      retryMs: 20,
    });
    try {
      await phone.start();
      const { pairing } = await a.host.startPairing(PASSWORD);
      await phone.joinPairing(pairing?.link ?? "");
      await soon(() => a.host.devices().pairing?.step).toBe("compare");
      await a.host.confirmPairing(true, true);
      await soon(() => a.host.devices().devices[0]?.canSign).toBe(true);
      await soon(() => phone.view().devices.length).toBe(1);
      const id = a.host.devices().devices[0]?.id ?? "";
      const computer = phone.view().devices[0]?.id ?? "";
      const last = (kind: string) => heard.filter((m) => m.kind === kind).at(-1)?.body;

      /** One setup up to the digits; `sent` is the key that reaches the computer. */
      const setUp = async (key: string, sent = key, shown?: string) => {
        heard.length = 0;
        a.host.startApprovalSetup(id);
        await soon(() => last("approval.key-wanted")).toBeDefined();
        const setup = last("approval.key-wanted")?.setup;
        const phoneRandom = "r".repeat(43);
        phone.send(computer, "approval.key", {
          setup,
          key: sent,
          commit: await commitTo(phoneRandom),
        });
        await soon(() => last("approval.key-random")).toBeDefined();
        // Too late to choose another key.
        phone.send(computer, "approval.key", { setup, key: "later", commit: "later" });
        phone.send(computer, "approval.key-reveal", { setup, random: shown ?? phoneRandom });
        return approvalKeyDigits({
          herd: storage.link()?.herd ?? "",
          computer,
          phone: id,
          key,
          computerRandom: String(last("approval.key-random")?.random),
          phoneRandom,
        });
      };
      const digits = () => a.host.devices().approvalSetup?.digits;
      const signs = () => a.host.devices().devices[0]?.signs;

      const honest = await setUp("key");
      await soon(digits).toBe(honest);
      expect(signs()).toBe(false);
      expect(a.host.confirmApprovalSetup(true).devices[0]?.signs).toBe(true);
      await soon(() => last("approval.key-done")?.saved).toBe(true);
      expect(a.host.removeApprovalKey(id).devices[0]?.signs).toBe(false);

      // Someone in between puts in another key: the digits differ, and a no saves nothing.
      const swapped = await setUp("key", "theirs");
      await soon(digits).toMatch(/^\d{6}$/);
      expect(digits()).not.toBe(swapped);
      expect(a.host.confirmApprovalSetup(false).devices[0]?.signs).toBe(false);

      // A number other than the promised one ends it.
      await setUp("key", "key", "x".repeat(43));
      await soon(() => a.host.devices().approvalSetup).toBeUndefined();
      expect(signs()).toBe(false);

      const again = await setUp("key");
      await soon(digits).toBe(again);
      a.host.allowDeviceTasks(id, false);
      expect(a.host.devices().approvalSetup).toBeUndefined();
      expect(() => a.host.startApprovalSetup(id)).toThrow("not allowed");
      expect(signs()).toBe(false);
    } finally {
      await phone.stop();
    }
  }, 30_000);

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
