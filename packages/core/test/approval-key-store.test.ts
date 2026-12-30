import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FakeChannel } from "@agentherd/channel-fake";
import { expect, it } from "vitest";
import { Herd } from "../src/herd.ts";
import { Store } from "../src/store.ts";

const AT = "2026-12-30T00:00:00.000Z";
const phone = {
  id: "p",
  name: "p",
  system: "Android",
  version: "1",
  sign: "s",
  seal: "s",
  seen: 0,
};

it("adds the table on upgrade from schema 31", () => {
  const path = join(mkdtempSync(join(tmpdir(), "agentherd-keys-")), "herd.db");
  Store.open(path).close();
  const raw = new DatabaseSync(path);
  raw.exec("DROP TABLE device_approval_keys; UPDATE schema_version SET version = 31");
  raw.close();
  const store = Store.open(path);
  store.approvalKeys.set("p", "key", AT);
  expect(store.approvalKeys.get("p")).toBe("key");
  store.close();
});

it("forgets the key when the device goes or may no longer give work", async () => {
  const store = Store.open(":memory:");
  const herd = new Herd({
    home: mkdtempSync(join(tmpdir(), "agentherd-home-")),
    userHome: "/Users/me",
    channel: new FakeChannel("owner"),
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    profiles: [],
    store,
  });
  const trust = () => {
    store.devices.putKnown(phone);
    herd.sharedTasks.allow("p", true);
    store.approvalKeys.set("p", "key", AT);
    store.approvalKeys.set("other", "key2", AT);
  };
  trust();
  herd.sharedTasks.allow("p", false);
  expect(store.approvalKeys.get("p")).toBeUndefined();
  trust();
  store.devices.dropKnown("p");
  expect(store.approvalKeys.get("p")).toBeUndefined();
  expect(store.approvalKeys.get("other")).toBe("key2");
  await herd.stop();
});
