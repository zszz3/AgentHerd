// E2E-SIGNED-* (issue #321, ADR 0138): office writes the owner allows with a signature on the phone.

import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { FakeClock, Herd, Store } from "@agentherd/core";
import { approvalText, checkApproval, visibleText } from "@agentherd/devices";
import { afterEach, expect, it } from "vitest";

const BIN = fileURLToPath(new URL("../../mock-agent/bin/mock-agent.ts", import.meta.url));
const TOOL = "WECOM_MESSAGE_SEND";
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

interface Request {
  request: string;
  item: string;
  text: string;
  until: number;
}

async function setup(parameters: unknown = { to: "张三", content: "周报好了" }) {
  const home = mkdtempSync(join(tmpdir(), "agentherd-signed-"));
  const script = join(home, "agent.yaml");
  writeFileSync(script, 'turns:\n  - - message: "Done."\n    - end_turn: end_turn\n');
  const store = Store.open(":memory:");
  const clock = new FakeClock();
  const channel = new FakeChannel("owner");
  const account = { same: true };
  const ran: string[] = [];
  let token = "";
  const herd = new Herd({
    home,
    userHome: home,
    channel,
    binding: { channelId: channel.id, ownerId: "owner", data: {} },
    mode: "assist",
    profiles: [
      {
        id: "mock",
        name: "Mock",
        command: [process.execPath, BIN, "--script", script],
        env: {},
        exporter: null,
      },
    ],
    store,
    clock,
    apps: () => ({
      list: async () => [],
      describe: async () =>
        new Map([[TOOL, { title: "企业微信：发消息", toolkit: "builtin:wecom" }]]),
      preflight: () => ({
        approvalArguments: { fields: ["to", "content"] },
        signable: { parameters, account: "企业微信 · 当前登录", current: () => account.same },
        execute: async () => {
          ran.push(JSON.stringify(parameters));
          return { content: [{ type: "text", text: "sent" }] };
        },
      }),
      call: async () => {
        throw new Error("not through call");
      },
    }),
    mcpServer: (given) => {
      token = given;
      return { name: "agentherd", command: "unused", args: [], env: [] };
    },
  });
  cleanups.push(async () => {
    await herd.stop();
    rmSync(home, { recursive: true, force: true });
  });
  await herd.start();
  for (const id of ["phone", "other"])
    store.devices.putKnown({
      id,
      name: id,
      system: "Android",
      version: "1",
      sign: "s",
      seal: "s",
      seen: 0,
    });
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const key = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  const trust = () => {
    herd.sharedTasks.allow("phone", true);
    store.approvalKeys.set("phone", key, "2026-12-30T00:00:00.000Z");
  };
  trust();
  const sent: { to: string; kind: string; body: Record<string, unknown> }[] = [];
  herd.signedApprovals.start(
    (to, kind, body) => {
      sent.push({ to, kind, body });
      return true;
    },
    {
      self: () => ({ herd: "herd", id: "computer", name: "我的电脑" }),
      visible: visibleText,
      check: checkApproval,
      changed: () => {},
    },
  );
  const { turn } = await herd.startTask("mock", home, "整理周报");
  await turn;
  const result = herd.mcp(token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: TOOL, arguments: {} },
  });
  const card = await channel.waitFor((m) => m.view.kind === "item" && m.view.final === undefined);
  const item = card.view.kind === "item" ? card.view.itemId : "";

  const say = (kind: string, body: Record<string, unknown>, from = "phone") =>
    herd.signedApprovals.message({ from, kind, at: clock.now().getTime(), body });
  const answer = async (kind: string, run: () => void) => {
    const before = sent.length;
    run();
    await expect.poll(() => sent.length).toBe(before + 1);
    expect(sent[before]?.kind).toBe(kind);
    return sent[before]?.body ?? {};
  };
  const open = async () =>
    (await answer("approval.request", () => say("approval.open", { item }))) as unknown as Request;
  const signature = async (r: Request, change: Partial<Request> = {}, by = pair.privateKey) => {
    const { text, ...rest } = { ...r, ...change };
    const ids = { herd: "herd", computer: "computer", phone: "phone" };
    return sign("sha256", Buffer.from(await approvalText({ ...ids, ...rest }, text)), by).toString(
      "base64url",
    );
  };
  const give = async (r: Request, s: string, from = "phone") =>
    (
      await answer("approval.done", () =>
        say("approval.signed", { request: r.request, signature: s }, from),
      )
    ).result;
  return {
    herd,
    store,
    clock,
    channel,
    account,
    ran,
    item,
    result,
    say,
    answer,
    open,
    signature,
    give,
    trust,
  };
}

it("E2E-SIGNED-ALLOW: one signed yes runs the write once, with the parameters shown", async () => {
  const t = await setup();
  const told: Record<string, unknown>[] = [];
  t.store.sharedTasks.noteAbilities("phone", { type: "phone", can: ["tasks/1"] });
  t.herd.sharedTasks.start((_to, kind, body) => {
    if (kind === "task.state") told.push(body);
    return true;
  });
  t.clock.advance(100);
  expect(told.at(-1)).toMatchObject({ waits: [{ itemId: t.item, where: "channel", sign: true }] });
  const r = await t.open();
  for (const part of ["我的电脑", "企业微信：发消息", "企业微信 · 当前登录", "张三", "周报好了"])
    expect(r.text).toContain(part);
  const s = await t.signature(r);
  expect(await t.give(r, s)).toBe("done");
  expect((await t.result)?.result).toEqual({ content: [{ type: "text", text: "sent" }] });
  expect(await t.give(r, s)).toBe("late");
  expect(t.ran).toHaveLength(1);
  expect(t.store.decisionsFor(t.item)).toMatchObject([{ action: "allow", source: "human" }]);
  expect(t.store.auditRows("devices.approval-signed")).toHaveLength(1);
});

it("E2E-SIGNED-REFUSE: what does not fit runs nothing, and three bad signatures end it", async () => {
  const t = await setup();
  const late = await t.open();
  await t.clock.advance(5 * 60_000);
  expect(await t.give(late, await t.signature(late))).toBe("late");

  const moved = await t.open();
  t.account.same = false;
  expect(await t.give(moved, await t.signature(moved))).toBe("changed");
  t.account.same = true;

  const foreign = await t.open();
  expect(await t.give(foreign, await t.signature(foreign), "other")).toBe("late");

  const text = await t.open();
  expect(await t.give(text, await t.signature(text, { text: "发给李四" }))).toBe("bad-signature");
  const item = await t.open();
  expect(await t.give(item, await t.signature(item, { item: "another" }))).toBe("bad-signature");
  const key = await t.open();
  const wrong = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  expect(await t.give(key, await t.signature(key, {}, wrong))).toBe("bad-signature");
  expect(t.store.approvalKeys.get("phone")).toBeUndefined();
  expect(await t.answer("approval.done", () => t.say("approval.open", { item: t.item }))).toEqual({
    item: t.item,
    result: "off",
  });
  expect(t.ran).toEqual([]);
  expect(t.store.decisionsFor(t.item)).toEqual([]);
});

it("E2E-SIGNED-RULE: a deny rule added while the card is open wins", async () => {
  const t = await setup();
  const r = await t.open();
  t.store.insertRule({
    id: "no-wecom",
    action: "deny",
    match: { command: TOOL },
    createdBy: "owner",
    createdAt: "2026-12-30T00:00:00.000Z",
  });
  expect(await t.give(r, await t.signature(r))).toBe("denied");
  expect(t.ran).toEqual([]);
});

it("E2E-SIGNED-REVOKE: a signature made before the switch went off does nothing", async () => {
  const t = await setup();
  const off = await t.open();
  t.herd.sharedTasks.allow("phone", false);
  expect(await t.give(off, await t.signature(off))).toBe("off");
  t.trust();
  const gone = await t.open();
  t.store.devices.dropKnown("phone");
  expect(await t.give(gone, await t.signature(gone))).toBe("off");
  expect(t.ran).toEqual([]);
});

it("E2E-SIGNED-SOURCE: an open request lets no other answer allow the item", async () => {
  const t = await setup();
  await t.open();
  await t.herd.handle({ kind: "action", from: "owner", target: t.item, action: "allow" });
  await t.herd.handle({
    kind: "message",
    from: "owner",
    text: "都批",
    ref: { channelId: "fake", id: "in1" },
  });
  expect(t.store.decisionsFor(t.item)).toEqual([]);
  expect(t.ran).toEqual([]);
});

it("does not offer a text that is too long or has something to blank", async () => {
  for (const content of ["x".repeat(8_001), `ghp_${"a1B2".repeat(9)}`]) {
    const t = await setup({ to: "张三", content });
    expect(
      (await t.answer("approval.done", () => t.say("approval.open", { item: t.item }))).result,
    ).toBe("elsewhere");
  }
});
