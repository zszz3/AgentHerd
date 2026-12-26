// Whole devices over a real sync server: pairing, messages, removing one, and going away and coming
// back (plan 024, steps 2 to 5).

import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type NodeServer, startServer } from "@agentherd/sync-server/node";
import { randomId } from "@agentherd/sync-server/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { currentKey, type HerdKey, loadKeys, makeHerdKey, makeKeys } from "../src/crypto.ts";
import {
  type Abilities,
  type DeviceMessage,
  type DeviceSecrets,
  type DeviceStorage,
  Devices,
  type DevicesView,
  memoryStorage,
} from "../src/devices.ts";

const PASSWORD = "the server password";

let server: NodeServer;
let data: string;
let machines: Machine[] = [];

beforeEach(async () => {
  data = mkdtempSync(join(tmpdir(), "agentherd-herd-"));
  server = await startServer({ data, matches: async (p) => p === PASSWORD, host: "127.0.0.1" });
});
afterEach(async () => {
  await Promise.all(machines.map((m) => m.devices.stop()));
  machines = [];
  await server.close();
});

const address = (): string => `http://127.0.0.1:${server.port}/`;

async function until(what: string, check: () => boolean): Promise<void> {
  const end = Date.now() + 8_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`never: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A computer: what it keeps outlives a restart of AgentHerd. */
class Machine {
  readonly storage: DeviceStorage = memoryStorage();
  readonly secret = new Map<string, string>();
  readonly audits: { kind: string; data: Record<string, unknown> }[] = [];
  readonly messages: DeviceMessage[] = [];
  /** What the others said they are and can do, by device id. */
  readonly heard = new Map<string, Abilities>();
  abilities: Abilities = {};
  name: string;
  states: DevicesView["state"][] = [];
  devices: Devices;

  constructor(name: string) {
    this.name = name;
    this.devices = this.#make();
    machines.push(this);
  }

  #make(): Devices {
    const secrets: DeviceSecrets = {
      get: (a) => this.secret.get(a),
      set: (a, v) => void this.secret.set(a, v),
      delete: (a) => void this.secret.delete(a),
    };
    return new Devices({
      storage: this.storage,
      secrets,
      about: () => ({ name: this.name, system: "macOS", version: "1.0.0", ...this.abilities }),
      message: (m) => void this.messages.push(m),
      abilities: (id, abilities) => void this.heard.set(id, abilities),
      changed: () => {
        const { state } = this.devices.view();
        if (this.states.at(-1) !== state) this.states.push(state);
      },
      audit: (kind, d) => void this.audits.push({ kind, data: d }),
      retryMs: 20,
    });
  }

  async restart(): Promise<void> {
    this.devices = this.#make();
    await this.devices.start();
  }

  view(): DevicesView {
    return this.devices.view();
  }

  names(): string[] {
    return this.view()
      .devices.map((d) => d.name)
      .sort();
  }

  online(): Promise<void> {
    return until(`${this.name} online`, () => this.view().state === "online");
  }

  keyIds(): string[] {
    const stored = JSON.parse(this.secret.get("devices") ?? "{}") as {
      herdKeys?: { id: string }[];
    };
    return (stored.herdKeys ?? []).map((k) => k.id);
  }

  idOf(name: string): string {
    return this.view().devices.find((d) => d.name === name)?.id ?? "";
  }

  /** The herd key it encrypts with. */
  currentKey(): string | undefined {
    const stored = JSON.parse(this.secret.get("devices") ?? "{}") as { herdKeys?: HerdKey[] };
    return currentKey(stored.herdKeys ?? [])?.id;
  }

  settled(): boolean {
    return this.storage.out().length === 0;
  }
}

async function first(name = "公司 Mac"): Promise<Machine> {
  const m = new Machine(name);
  await m.devices.start();
  await m.devices.setServer(address(), PASSWORD);
  await m.online();
  return m;
}

async function pair(a: Machine, name: string): Promise<Machine> {
  const b = new Machine(name);
  await b.devices.start();
  await a.devices.startPairing(PASSWORD);
  await b.devices.joinPairing(a.view().pairing?.link ?? "");
  await until("digits on both", () => [a, b].every((m) => m.view().pairing?.step === "compare"));
  expect(a.view().pairing).toMatchObject({ name, digits: b.view().pairing?.digits });
  expect(b.view().pairing?.name).toBe(a.name);
  await a.devices.confirmPairing(true);
  await b.online();
  await until(`${name} has the keys`, () => b.keyIds().length === a.keyIds().length);
  await until("everything is said", () => machines.every((m) => m.settled()));
  return b;
}

describe("pairing two computers", () => {
  it("shows the same digits, and after a yes each sees the other online", async () => {
    const a = await first();
    const b = await pair(a, "家里 iMac");
    await until("both online", () => [a, b].every((m) => m.view().devices.every((d) => d.online)));
    expect(a.names()).toEqual(["家里 iMac"]);
    expect(b.names()).toEqual(["公司 Mac"]);
    expect(a.view().pairing).toBeUndefined();
    expect(b.view().pairing).toBeUndefined();
    await until("versions", () => a.view().devices[0]?.version === "1.0.0");
  });

  it("a third computer is known to both, whoever let it in", async () => {
    const a = await first();
    const b = await pair(a, "B");
    const c = await pair(b, "C");
    await until("a learns", () => a.names().length === 2);
    expect(a.names()).toEqual(["B", "C"]);
    expect(b.names()).toEqual(["C", "公司 Mac"]);
    await until("c learns", () => c.names().length === 2);
    expect(c.names()).toEqual(["B", "公司 Mac"]);
    expect(new Set([...a.keyIds(), ...b.keyIds(), ...c.keyIds()]).size).toBe(1);
  });

  it("each knows what the others can do, also one that came later", async () => {
    const a = await first();
    a.abilities = { type: "computer", can: ["tasks/1"] };
    a.devices.aboutChanged();
    const b = await pair(a, "B");
    const c = await pair(b, "C");
    for (const m of [b, c])
      await until(`${m.name} heard a`, () => m.heard.get(m.idOf(a.name))?.can?.[0] === "tasks/1");
  });

  it("a no lets nobody in", async () => {
    const a = await first();
    const b = new Machine("B");
    await b.devices.start();
    await a.devices.startPairing(PASSWORD);
    await b.devices.joinPairing(a.view().pairing?.link ?? "");
    await until("digits", () => a.view().pairing?.step === "compare");
    await a.devices.confirmPairing(false);
    await until("b hears it", () => b.view().pairing?.step === "failed");
    expect(b.view()).toMatchObject({ state: "off", pairing: { problem: "over" } });
    expect(a.names()).toEqual([]);
    expect(b.secret.size).toBe(0);
  });

  it("a new device that cancels or goes away ends it on both, and is not added", async () => {
    const a = await first();
    for (const go of ["cancelPairing", "stop"] as const) {
      const b = new Machine("B");
      await b.devices.start();
      await a.devices.startPairing(PASSWORD);
      await b.devices.joinPairing(a.view().pairing?.link ?? "");
      await until("digits", () => a.view().pairing?.step === "compare");
      await b.devices[go]();
      await until("a hears it", () => a.view().pairing?.step === "failed");
      expect(a.view().pairing?.problem).toBe("other-left");
      await expect(a.devices.confirmPairing(true)).rejects.toThrow("over");
      expect(a.names()).toEqual([]);
    }
    // The next link works.
    await pair(a, "C");
    expect(a.names()).toEqual(["C"]);
  });

  it("a link works once, and a wrong or cancelled one says so", async () => {
    const a = await first();
    await a.devices.startPairing(PASSWORD);
    const link = a.view().pairing?.link ?? "";
    const [b, c] = [new Machine("B"), new Machine("C")];
    for (const m of [b, c]) await m.devices.start();
    await b.devices.joinPairing(link);
    await until("digits", () => b.view().pairing?.step === "compare");
    await c.devices.joinPairing(link);
    await until("c is refused", () => c.view().pairing?.step === "failed");
    expect(c.view().pairing?.problem).toBe("over");
    await a.devices.cancelPairing();
    await until("b hears it", () => b.view().pairing?.step === "failed");
    await expect(c.devices.joinPairing("agentherd://pair?v=1")).rejects.toThrow("bad-link");
    await expect(a.devices.joinPairing(link)).rejects.toThrow("already-linked");
  });
});

describe("the server", () => {
  it("refuses a wrong password and a bad address, and leaves nothing behind", async () => {
    const m = new Machine("A");
    await m.devices.start();
    await expect(m.devices.setServer(address(), "guess")).rejects.toThrow("wrong-password");
    await expect(m.devices.setServer("sync.example", PASSWORD)).rejects.toThrow("bad-address");
    await expect(m.devices.setServer("http://127.0.0.1:1/", PASSWORD)).rejects.toThrow(
      "unreachable",
    );
    expect(m.view().state).toBe("off");
    expect(m.secret.size).toBe(0);
  });

  it("learns no name and no key", async () => {
    const a = await first();
    const b = await pair(a, "家里 iMac");
    a.name = "改过的名字";
    a.devices.aboutChanged();
    await until("b hears the new name", () => b.names()[0] === "改过的名字");
    const secrets = [a, b].flatMap((m) => {
      const s = JSON.parse(m.secret.get("devices") ?? "{}") as {
        keys: { sign: { d: string }; seal: { d: string } };
        herdKeys: { key: string }[];
      };
      return [s.keys.sign.d, s.keys.seal.d, ...s.herdKeys.map((k) => k.key)];
    });
    for (const file of readdirSync(data)) {
      const bytes = readFileSync(join(data, file));
      for (const text of ["公司", "iMac", "改过", "macOS", PASSWORD, ...secrets])
        expect(bytes.includes(text), `${text} in ${file}`).toBe(false);
    }
  });
});

describe("a computer that was off", () => {
  it("is shown offline, and gets what was said meanwhile once", async () => {
    const a = await first();
    const b = await pair(a, "B");
    await b.devices.stop();
    await until("a sees it go", () => a.view().devices[0]?.online === false);
    expect(a.view().devices[0]?.seen).toBeGreaterThan(0);
    a.name = "新名字";
    a.devices.aboutChanged();
    await until("the server has it", () => a.settled());
    await b.restart();
    await until("b hears it", () => b.names()[0] === "新名字");
    await until("a sees it", () => a.view().devices[0]?.online === true);
  });

  it("says what it had to say when the server is back", async () => {
    const a = await first();
    const b = await pair(a, "B");
    const { port } = server;
    await server.close();
    await until("both notice", () => [a, b].every((m) => m.view().state !== "online"));
    a.name = "离线时改的";
    a.devices.aboutChanged();
    server = await startServer({
      data,
      matches: async (p) => p === PASSWORD,
      host: "127.0.0.1",
      port,
    });
    await until("b hears it", () => b.names()[0] === "离线时改的");
  });

  it("a repeated message changes nothing twice", async () => {
    const a = await first();
    const b = await pair(a, "B");
    // The receipt was lost: b starts again from an older number.
    const link = b.storage.link();
    if (link === undefined) throw new Error("no link");
    await b.devices.stop();
    a.name = "一次";
    a.devices.aboutChanged();
    await until("stored", () => a.settled());
    await b.restart();
    await until("heard", () => b.names()[0] === "一次");
    const received = b.storage.link()?.received ?? 0;
    expect(received).toBeGreaterThan(link.received);
    await b.devices.stop();
    await b.restart();
    await b.online();
    expect(b.storage.link()?.received).toBeGreaterThanOrEqual(received);
    expect(b.names()).toEqual(["一次"]);
  });
});

describe("messages for one device", () => {
  it("reach only that device, once, and tell who sent them", async () => {
    const a = await first();
    const b = await pair(a, "B");
    const c = await pair(a, "C");
    await until("all known", () => [a, b, c].every((m) => m.names().length === 2));
    expect(a.devices.send(a.idOf("B"), "task.state", { rev: 1 })).toBe(true);
    await until("b has it", () => b.messages.length === 1);
    expect(b.messages[0]).toMatchObject({
      from: a.view().self.id,
      kind: "task.state",
      body: { rev: 1 },
    });
    await b.devices.stop();
    await b.restart();
    // Whatever would come again comes before this one.
    a.devices.send(a.idOf("B"), "task.state", { rev: 2 });
    await until("the next one", () => b.messages.length > 1);
    expect(b.messages.map((m) => m.body.rev)).toEqual([1, 2]);
    expect(c.messages).toEqual([]);
  });

  it("a newer one takes the place of one that still waits here", async () => {
    const a = await first();
    const b = await pair(a, "B");
    const to = a.idOf("B");
    await a.devices.stop();
    a.devices.send(to, "task.state", { task: "x", rev: 1 });
    a.devices.send(to, "task.state", { task: "y", rev: 1 });
    a.devices.send(to, "task.state", { task: "x", rev: 2 }, (old) => old.body.task === "x");
    await a.restart();
    await until("both tasks", () => b.messages.length === 2);
    await until("nothing waits", () => a.settled());
    expect(b.messages.map((m) => m.body)).toEqual([
      { task: "y", rev: 1 },
      { task: "x", rev: 2 },
    ]);
  });

  it("are refused for an unknown device and for the kinds of the devices themselves", async () => {
    const a = await first();
    await pair(a, "B");
    expect(a.devices.send("nobody", "task.state", {})).toBe(false);
    expect(() => a.devices.send(a.idOf("B"), "key", {})).toThrow("devices themselves");
    expect(a.settled()).toBe(true);
  });

  it("are not taken when they were sent to every device", async () => {
    const a = await first();
    const b = await pair(a, "B");
    b.storage.putOut({ id: randomId(), kind: "task.command", body: { to: "all" } });
    b.devices.send(b.idOf("公司 Mac"), "task.command", { to: "one" });
    await until("the second one", () => a.messages.length > 0);
    expect(a.messages.map((m) => m.body)).toEqual([{ to: "one" }]);
  });

  it("a device says what it can do, and an older app that it can do nothing", async () => {
    const a = await first();
    const b = await pair(a, "B");
    await until("a heard b", () => a.heard.has(a.idOf("B")));
    expect(a.heard.get(a.idOf("B"))).toEqual({ can: [] });
    b.abilities = { type: "phone", can: ["tasks/1"] };
    b.devices.aboutChanged();
    await until("a heard more", () => a.heard.get(a.idOf("B"))?.type === "phone");
    expect(a.heard.get(a.idOf("B"))).toEqual({ type: "phone", can: ["tasks/1"] });
  });
});

describe("removing a computer", () => {
  it("cuts off only that one: the others stay connected and get the next key by themselves", async () => {
    const a = await first();
    const b = await pair(a, "B");
    const c = await pair(a, "C");
    await until("all known", () => [a, b, c].every((m) => m.names().length === 2));
    const old = a.keyIds();
    a.states = [];
    c.states = [];
    const gone = a.view().devices.find((d) => d.name === "B")?.id ?? "";
    await a.devices.remove(gone, PASSWORD);
    await until("b is told", () => b.view().problem === "removed");
    await until("c has the new key", () => c.keyIds().length === old.length + 1);
    expect(c.names()).toEqual(["公司 Mac"]);
    expect(a.names()).toEqual(["C"]);
    // Nobody else was disconnected for a moment.
    expect(a.states.filter((s) => s !== "online")).toEqual([]);
    expect(c.states.filter((s) => s !== "online")).toEqual([]);

    a.name = "只给留下的看";
    a.devices.aboutChanged();
    await until("c still hears a", () => c.names()[0] === "只给留下的看");
    await b.devices.stop();
    await b.restart();
    await new Promise((r) => setTimeout(r, 100));
    expect(b.view()).toMatchObject({ state: "offline", problem: "removed" });
    expect(b.keyIds()).toEqual(old);
    expect(b.names()).toContain("公司 Mac");
  });

  it("needs the server and its password, and reaches one that was off later", async () => {
    const a = await first();
    const b = await pair(a, "B");
    const c = await pair(a, "C");
    await until("all known", () => [a, b, c].every((m) => m.names().length === 2));
    await expect(a.devices.remove(a.idOf("B"), "guess")).rejects.toThrow("wrong-password");
    expect(a.names()).toEqual(["B", "C"]);
    expect(a.storage.link()?.removing).toBeUndefined();
    await c.devices.stop();
    await a.devices.remove(a.idOf("B"), PASSWORD);
    expect(a.names()).toEqual(["C"]);
    await until("b is told", () => b.view().problem === "removed");
    await until("said", () => a.settled());
    await c.restart();
    await until("c has the new key", () => c.keyIds().length === 2);
    expect(c.names()).toEqual(["公司 Mac"]);

    await server.close();
    await until("a is offline", () => a.view().state !== "online");
    await expect(a.devices.remove(a.idOf("C"), PASSWORD)).rejects.toThrow("disconnected");
    expect(a.names()).toEqual(["C"]);
  });

  it("is finished after a restart when the server did it, and dropped when it did not", async () => {
    const a = await first();
    const b = await pair(a, "B");
    const c = await pair(a, "C");
    await until("all known", () => [a, b, c].every((m) => m.names().length === 2));
    const [idB, idC] = [a.idOf("B"), a.idOf("C")];
    await a.devices.stop();
    await c.devices.remove(c.idOf("B"), PASSWORD);
    const link = a.storage.link();
    if (link === undefined) throw new Error("no link");
    a.storage.setLink({ ...link, removing: idB });
    await a.restart();
    await until("a finished it", () => a.names().join() === "C");
    await until("one key again", () => a.currentKey() === c.currentKey());
    expect(b.keyIds()).not.toContain(a.currentKey());
    expect(a.storage.link()?.removing).toBeUndefined();

    await a.devices.stop();
    a.storage.setLink({ ...(a.storage.link() ?? link), removing: idC });
    await a.restart();
    await a.online();
    expect(a.names()).toEqual(["C"]);
    expect(a.storage.link()?.removing).toBeUndefined();
  });

  it("one that leaves is gone for the others, and can pair again", async () => {
    const a = await first();
    const b = await pair(a, "B");
    const c = await pair(a, "C");
    await until("all known", () => [a, b, c].every((m) => m.names().length === 2));
    await b.devices.leave();
    expect(b.view()).toMatchObject({ state: "off", devices: [] });
    expect(b.secret.size).toBe(0);
    await until("the others forget it", () => [a, c].every((m) => m.names().length === 1));
    await until("one new key", () => [a, c].every((m) => m.keyIds().length === 2));
    expect(new Set([...a.keyIds(), ...c.keyIds()]).size).toBe(2);
    machines = machines.filter((m) => m !== b);
    await pair(a, "B 回来了");
    await until("c learns", () => c.names().includes("B 回来了"));
  });
});

describe("a stolen computer, without the password", () => {
  it("adds nobody, and cannot talk the others into removing or adding one", async () => {
    const a = await first();
    const b = await pair(a, "B");
    const c = await pair(a, "C");
    await until("all known", () => [a, b, c].every((m) => m.names().length === 2));
    await expect(b.devices.startPairing("guess")).rejects.toThrow("wrong-password");
    expect(b.view().pairing).toBeUndefined();
    await expect(b.devices.remove(b.idOf("C"), "guess")).rejects.toThrow("wrong-password");

    const made = await loadKeys(await makeKeys());
    const device = { id: made.id, ...made.public, name: "假的", system: "macOS", version: "1" };
    b.storage.putOut({ id: randomId(), kind: "joined", body: { device } });
    const removed = b.idOf("公司 Mac");
    b.storage.putOut({ id: randomId(), to: b.idOf("C"), kind: "key", body: { removed } });
    b.devices.aboutChanged();
    await until("c heard it", () => c.audits.some((x) => x.kind === "devices.removal-doubted"));
    expect(c.names()).toEqual(["B", "公司 Mac"]);
    expect(a.names()).toEqual(["B", "C"]);
  });

  it("cannot go on reading with a key it handed out before", async () => {
    const a = await first();
    const b = await pair(a, "B");
    const c = await pair(a, "C");
    await until("all known", () => [a, b, c].every((m) => m.names().length === 2));
    await b.devices.stop();
    const secret = JSON.parse(b.secret.get("devices") ?? "{}") as { herdKeys: HerdKey[] };
    const own = await makeHerdKey(999, b.view().self.id ?? "");
    secret.herdKeys.push(own);
    b.secret.set("devices", JSON.stringify(secret));
    b.storage.putOut({ id: randomId(), to: b.idOf("C"), kind: "key", body: {} });
    await b.restart();
    await until("c uses it", () => c.currentKey() === own.id);

    await a.devices.remove(a.idOf("B"), PASSWORD);
    await until("a new key", () => c.currentKey() !== own.id && a.currentKey() === c.currentKey());
    expect(b.keyIds()).not.toContain(a.currentKey());
  });

  it("two removals at the same moment end with a key neither of the removed has", async () => {
    const a = await first();
    const b = await pair(a, "B");
    const c = await pair(a, "C");
    const d = await pair(a, "D");
    const all = [a, b, c, d];
    await until("all known", () => all.every((m) => m.names().length === 3));
    await Promise.all([
      a.devices.remove(a.idOf("C"), PASSWORD),
      b.devices.remove(b.idOf("D"), PASSWORD),
    ]);
    await until("both are gone", () => [a, b].every((m) => m.names().length === 1));
    await until("one key", () => a.currentKey() === b.currentKey() && a.settled() && b.settled());
    for (const gone of [c, d]) expect(gone.keyIds()).not.toContain(a.currentKey());
  });
});
