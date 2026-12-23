// E2E for the Herder's mailbox (ADR 0099): code looks at each source on its own clock; the first
// look only remembers what is there; only letters a source has not brought before go to the
// Herder, together; what the Herder files is kept; the ones it kept for the digest come back once
// a day; a source failing again and again is told to the owner once. Since ADR 0100 timers, GitHub
// work, mail and 小红书/知乎 notices are sources too: a timer hands its words to the Herder at its
// time; a source can offer each letter to the owner or start work itself.

import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FakeChannel } from "@agentherd/channel-fake";
import type { AskView, TextView } from "@agentherd/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compareWithLog } from "../../src/change-log.ts";
import { FakeClock } from "../../src/clock.ts";
import { Herd } from "../../src/herd.ts";
import type { HerderHost } from "../../src/herder-port.ts";
import type { CheckResult, Letter, LetterDelivery, MailboxSource } from "../../src/mailbox.ts";
import type { Schedule } from "../../src/schedules.ts";
import { Store } from "../../src/store.ts";
import { LATEST_SCHEMA_VERSION } from "../../src/store-schema.ts";

const dir = mkdtempSync(join(tmpdir(), "agentherd-mailbox-"));
let herds: Herd[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
});

/** A source that answers what the test put in it. */
class FakeSource {
  letters: Letter[] = [];
  reminders: Letter[] = [];
  fail: string | undefined;
  skip = false;
  looks: { source: MailboxSource; state: unknown }[] = [];

  check = async (source: MailboxSource, state: unknown): Promise<CheckResult> => {
    this.looks.push({ source, state });
    if (this.fail !== undefined) throw new Error(this.fail);
    if (this.skip) return { letters: [], skipped: true };
    const reminders = this.reminders;
    this.reminders = [];
    return { letters: this.letters, state: { looks: this.looks.length }, reminders };
  };
}

/** A local time as a "once" timer writes it. */
function localStamp(date: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}`;
}

async function setup(opts: { herder?: boolean; path?: string; locale?: "zh-CN" | "en" } = {}) {
  const channel = new FakeChannel("owner");
  const clock = new FakeClock("2026-11-04T00:00:00.000Z");
  const store = Store.open(opts.path ?? ":memory:");
  const source = new FakeSource();
  const deliveries: LetterDelivery[] = [];
  const scheduled: Schedule[] = [];
  const work: { text: string; auto: boolean; trial: boolean | undefined }[] = [];
  let host: HerderHost | undefined;
  const herd = new Herd({
    home: dir,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    locale: opts.locale ?? "en",
    profiles: [],
    store,
    clock,
    boardDebounceMs: 10,
    mailbox: { check: source.check, digestHour: 0 },
    ...(opts.herder === false
      ? {}
      : {
          herder: (h: HerderHost) => {
            host = h;
            return {
              ownerMessage() {},
              ownerAnswer() {},
              event() {},
              letters: (d: LetterDelivery) => deliveries.push(d),
              scheduled: (s: Schedule) => scheduled.push(s),
              intake: (text: string, auto: boolean, trial?: boolean) =>
                work.push({ text, auto, trial }),
              stop: async () => {},
            };
          },
        }),
  });
  herds.push(herd);
  await herd.start();
  return { herd, channel, clock, store, source, deliveries, scheduled, work, host: () => host };
}

const issue = (n: number, title: string): Letter => ({
  id: `issue:${n}`,
  title: `#${n} ${title}`,
  body: "someone wrote this",
  link: `https://github.com/openai/codex/issues/${n}`,
});

const titles = (d: LetterDelivery | undefined) =>
  d?.groups.flatMap((g) => g.letters.map((l) => l.title)) ?? [];

describe("E2E-MAILBOX-RELIABILITY (#282)", () => {
  it.each([
    [{ reader: "files", cwd: "/work/docs", match: ".PDF" }, "文件名以「.PDF」结尾"],
    [{ reader: "files", cwd: "/work/docs", match: "" }, "所有新增文件"],
    [{ reader: "disk", cwd: "/work/docs", belowGB: 45 }, "低于 45 GB"],
    [{ command: "node probe.js --check", cwd: "/work/docs" }, "node probe.js --check"],
  ] as const)("describes the actual read and location for %o", async (config, description) => {
    const { herd, channel } = await setup({ locale: "zh-CN" });
    const box = herd.mailbox;
    if (!box) throw new Error("no mailbox");
    const preview = box.tryOut({ kind: "script", name: "测试", config });
    await new Promise((r) => setImmediate(r));
    const card = channel.messages.at(-1)?.view;
    if (card?.kind !== "ask") throw new Error("approval missing");
    expect(card.text).toContain(description);
    expect(card.text).toContain("/work/docs");
    expect(card.text).not.toMatch(/"cwd"|"reader"|"match"|"belowGB"/);
    if ("command" in config) expect(card.text).toContain("当前用户权限");
    await channel.tap(card.askId, "approve");
    await preview;
  });
  it("keeps the Herder's reply pending until approval and the first read, including resume", async () => {
    const { herd, channel, host, source } = await setup();
    const port = host();
    if (!port?.addMailboxSource || !port.changeMailboxSource) throw new Error("missing tools");
    const done = vi.fn();
    const added = Promise.resolve(
      port.addMailboxSource({
        name: "registration",
        kind: "script",
        by: "herder",
        config: { reader: "page", url: "https://example.org", match: "registration" },
      }),
    ).then(done);
    await new Promise((r) => setImmediate(r));
    const first = channel.messages.at(-1)?.view;
    if (first?.kind !== "ask") throw new Error("missing permission card");
    expect(done).not.toHaveBeenCalled();
    expect(first.text).toContain("not monitoring");
    expect(herd.mailbox?.list()[0]?.health?.needsApproval).toBe(true);
    expect(source.looks).toHaveLength(0);
    await channel.tap(first.askId, "deny");
    await added;
    expect(channel.messages.at(-1)?.view).toMatchObject({
      final: expect.stringContaining("Not approved"),
    });
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ paused: true, started: false }));
    const id = herd.mailbox?.list()[0]?.id;
    if (!id) throw new Error("missing source");
    const resumed = Promise.resolve(port.changeMailboxSource(id, { paused: false })).then(done);
    await new Promise((r) => setImmediate(r));
    expect(done).toHaveBeenCalledTimes(1);
    const second = channel.messages.at(-1)?.view;
    if (second?.kind !== "ask") throw new Error("missing new approval");
    await channel.tap(second.askId, "approve");
    await resumed;
    expect(channel.messages.at(-1)?.view).toMatchObject({ final: "Approved" });
    expect(done).toHaveBeenLastCalledWith(
      expect.objectContaining({
        started: true,
        paused: false,
        health: expect.objectContaining({ verifiedAt: expect.any(String) }),
      }),
    );
    expect(source.looks).toHaveLength(1);
  });

  it("closes a timed out approval and ignores late taps without starting the source", async () => {
    const { herd, channel, clock, host, source } = await setup();
    const adding = host()?.addMailboxSource?.({
      name: "registration",
      kind: "script",
      by: "herder",
      config: { reader: "page", url: "https://example.org", match: "registration" },
    });
    await new Promise((r) => setImmediate(r));
    const card = channel.messages.at(-1)?.view;
    if (card?.kind !== "ask") throw new Error("missing permission card");
    await clock.advance(120_000);
    expect(await adding).toMatchObject({ paused: true, started: false });
    expect(channel.messages.at(-1)?.view).toMatchObject({
      final: expect.stringContaining("closed"),
    });
    await channel.tap(card.askId, "approve");
    await herd.checkMailbox();
    expect(source.looks).toHaveLength(0);
    expect(herd.mailbox?.list()[0]?.paused).toBe(true);
  });

  it.each([24, 25, "preview"] as const)(
    "upgrades %s without inferring receipts or running legacy commands",
    async (previous) => {
      const home = mkdtempSync(join(tmpdir(), "mailbox-upgrade-"));
      const path = join(home, "herd.db");
      const db = Store.open(path);
      const at = new Date().toISOString();
      db.mailbox.addSource({
        kind: "script",
        id: "old",
        name: "old",
        config: { command: "echo []" },
        act: "sort",
        note: "",
        createdAt: at,
        paused: false,
        everyMinutes: 60,
        trials: 0,
        by: "owner",
        started: true,
        fails: 0,
        letters: 0,
      });
      const [old] = db.mailbox.addLetters("old", [issue(1, "already sent")], at);
      if (!old) throw new Error("missing");
      db.mailbox.file(old.id, "now", "old", at);
      db.mailbox.markSent([old.id], at);
      db.close();
      const raw = new DatabaseSync(path);
      if (previous !== 25) raw.exec("DROP INDEX items_open_created");
      if (previous !== "preview")
        raw.exec("DROP TABLE mailbox_actions; DROP TABLE mailbox_deliveries");
      raw.prepare("UPDATE schema_version SET version=?").run(previous === 24 ? 24 : 25);
      raw.close();
      const t = await setup({ path });
      await t.herd.checkMailbox();
      expect(t.herd.mailbox?.list()[0]).toMatchObject({
        paused: true,
        health: { needsApproval: true },
      });
      expect(t.source.looks).toHaveLength(0);
      expect(t.deliveries).toHaveLength(0);
      expect(t.herd.mailbox?.letters()[0]?.delivery).toBeUndefined();
      await t.herd.stop();
      herds = herds.filter((h) => h !== t.herd);
      t.store.close();
      const upgraded = new DatabaseSync(path, { readOnly: true });
      expect(upgraded.prepare("SELECT version FROM schema_version").get()?.version).toBe(
        LATEST_SCHEMA_VERSION,
      );
      expect(upgraded.prepare("PRAGMA index_list(items)").all()).toContainEqual(
        expect.objectContaining({ name: "items_open_created", partial: 1 }),
      );
      upgraded.close();
      expect(compareWithLog(home).differences).toEqual([]);
    },
  );

  it("stops an approved local command when the script file changes", async () => {
    const { herd, source, channel } = await setup();
    const box = herd.mailbox;
    if (!box) throw new Error("no mailbox");
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "mailbox-script-")));
    const path = join(cwd, process.platform === "win32" ? "Probe.JS" : "probe.js");
    writeFileSync(path, "console.log('[]')");
    const s = box.add({ kind: "script", name: "files", config: { command: "node probe.js", cwd } });
    await new Promise((r) => setImmediate(r));
    const card = channel.messages.at(-1)?.view;
    if (card?.kind !== "ask") throw new Error("approval missing");
    await box.answer(card.askId, "approve");
    await herd.checkMailbox();
    expect(source.looks).toHaveLength(1);
    writeFileSync(path, "console.log('changed')");
    await box.runNow(s.id);
    expect(source.looks).toHaveLength(1);
    expect(box.list()[0]?.paused).toBe(true);
    expect(box.list()[0]?.lastError).toMatch(/Script file changed/);
  });

  it("never starts a script through a linked parent directory", async () => {
    const { herd, source, channel } = await setup();
    const box = herd.mailbox;
    if (!box) throw new Error("no mailbox");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "mailbox-script-link-")));
    const target = mkdtempSync(join(root, "target-"));
    writeFileSync(join(target, "probe.js"), "console.log('[]')");
    const cwd = join(root, "alias");
    symlinkSync(target, cwd, process.platform === "win32" ? "junction" : "dir");
    box.add({ kind: "script", name: "files", config: { command: "node probe.js", cwd } });
    await new Promise((r) => setImmediate(r));
    const card = channel.messages.at(-1)?.view;
    if (card?.kind !== "ask") throw new Error("approval missing");
    await box.answer(card.askId, "approve");
    await herd.checkMailbox();
    expect(source.looks).toHaveLength(0);
    expect(box.list()[0]?.paused).toBe(true);
    expect(box.list()[0]?.lastError).toMatch(/could not be verified/);
  });

  it("restores the authorized page baseline only when the owner chose rollback", async () => {
    const { herd, source, channel, store } = await setup();
    const box = herd.mailbox;
    if (!box) throw new Error("no mailbox");
    const config = { reader: "page", url: "https://example.org/", match: "registration" };
    const s = box.add({ kind: "script", name: "page", config });
    await new Promise((r) => setImmediate(r));
    const firstCard = channel.messages.at(-1)?.view;
    if (firstCard?.kind !== "ask") throw new Error("approval missing");
    expect(firstCard.text).toContain("containing “registration”");
    expect(firstCard.text).not.toMatch(/"reader"|"match"/);
    await box.answer(firstCard.askId, "approve");
    await herd.checkMailbox();
    const memory = store.mailbox.memory(s.id);
    expect(memory.state).toBeDefined();
    source.fail = "Expected one short line";
    box.set(s.id, { config: { ...config, match: "time" } });
    await new Promise((r) => setImmediate(r));
    const card = channel.messages.at(-1)?.view as AskView;
    expect(card.options.map((o) => o.action)).toContain("approve-rollback");
    expect(card.text).toContain("containing “time”");
    expect(card.text).toContain("“registration”");
    await box.answer(card.askId, "approve-rollback");
    await herd.checkMailbox();
    expect(box.list()[0]?.config).toEqual(config);
    expect(store.mailbox.memory(s.id)).toEqual(memory);
    expect(box.list()[0]?.health?.runs[0]?.result).toBe("failed");
    source.fail = undefined;
    await box.runNow(s.id);
    expect(box.list()[0]?.health?.recoveredAt).toBeDefined();
  });

  it("persists the whole burst before advancing the cursor, including across restart", async () => {
    const home = mkdtempSync(join(tmpdir(), "mailbox-restart-"));
    const path = join(home, "herd.db");
    const t = await setup({ herder: false, path });
    const box = t.herd.mailbox;
    if (!box) throw new Error("no mailbox");
    const s = box.add({ kind: "github", name: "repo", config: { repo: "example/project" } });
    await t.herd.checkMailbox();
    t.source.letters = Array.from({ length: 35 }, (_, i) => issue(i, "burst"));
    const save = vi.spyOn(t.store.mailbox, "ranOk").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await box.runNow(s.id);
    expect(box.letters()).toHaveLength(0);
    expect(t.store.mailbox.memory(s.id).seen).toEqual([]);
    save.mockRestore();
    expect(await box.runNow(s.id)).toBe(35);
    await t.herd.stop();
    herds = herds.filter((h) => h !== t.herd);
    t.store.close();
    expect(compareWithLog(home).differences).toEqual([]);
    const restarted = await setup({ path });
    restarted.source.letters = t.source.letters;
    await restarted.herd.checkMailbox();
    await restarted.herd.mailbox?.runNow(s.id);
    expect(restarted.herd.mailbox?.letters()).toHaveLength(35);
    expect(new Set(restarted.deliveries.flatMap((d) => titles(d))).size).toBe(35);
    expect(restarted.deliveries.flatMap((d) => titles(d))).toHaveLength(35);
    await restarted.herd.stop();
    herds = herds.filter((h) => h !== restarted.herd);
    restarted.store.close();
    expect(compareWithLog(home).differences).toEqual([]);
  });

  it("keeps unfiled work pending and sends one safe alert if a reply fails after filing", async () => {
    const { herd, source, deliveries, host, channel } = await setup();
    const box = herd.mailbox;
    if (!box) throw new Error("no mailbox");
    const s = box.add({ kind: "hn", name: "disk" });
    await herd.checkMailbox();
    source.letters = [issue(1, "low disk"), issue(2, "other")];
    await box.runNow(s.id);
    const turn = deliveries[0];
    const id = turn?.groups[0]?.letters[0]?.id;
    if (!turn || !id) throw new Error("missing letter");
    host()?.fileLetters?.([{ id, fate: "now", why: "low" }]);
    expect(box.letters()[1]?.delivery).toBeUndefined();
    await host()?.finishLetters?.(turn);
    await host()?.finishLetters?.(turn, "late duplicate");
    expect(channel.messages.map((m) => m.view)).toEqual([
      { kind: "text", text: expect.stringContaining("low disk") },
    ]);
    expect(channel.messages[0]?.view).toMatchObject({ text: expect.stringContaining("summary") });
    expect(box.letters()[1]?.delivery?.status).toBe("accepted");
    expect(box.letters()[0]?.sentAt).toBeUndefined();
    await herd.checkMailbox();
    expect(titles(deliveries[1])).toEqual(["#2 other"]);
  });

  it("sends an explicit alert without the model and records the actual retry result", async () => {
    const { herd, clock, source, channel, store } = await setup({ herder: false });
    const box = herd.mailbox;
    if (!box) throw new Error("no mailbox");
    const s = box.add({ kind: "hn", name: "important", act: "notify" });
    await herd.checkMailbox();
    vi.spyOn(channel, "send").mockRejectedValueOnce(new Error("offline"));
    source.letters = [issue(8, "urgent")];
    await box.runNow(s.id);
    expect(box.letters()[0]?.delivery).toMatchObject({ status: "retry", attempts: 1 });
    expect(store.outbox()).toHaveLength(1);
    await clock.advance(2000);
    expect(store.outbox()).toHaveLength(0);
    expect(box.letters()[0]?.delivery).toMatchObject({ channel: "fake", status: "accepted" });
    expect(channel.messages).toHaveLength(1);
    await box.runNow(s.id);
    expect(channel.messages).toHaveLength(1);
  });

  it("rejects an expired script permission and never presents an empty command result as verified", async () => {
    const { herd, source, channel } = await setup();
    const box = herd.mailbox;
    if (!box) throw new Error("no mailbox");
    const s = box.add({ kind: "script", name: "probe", config: { command: "echo []" } });
    await new Promise((r) => setImmediate(r));
    const first = channel.messages.at(-1)?.view as AskView;
    expect(first.kind).toBe("ask");
    expect(source.looks).toHaveLength(0);
    box.set(s.id, { paused: true });
    await box.answer(first.askId, "approve");
    await herd.checkMailbox();
    expect(source.looks).toHaveLength(0);
    box.set(s.id, { paused: false });
    await new Promise((r) => setImmediate(r));
    const second = channel.messages.at(-1)?.view as AskView;
    expect(second.askId).not.toBe(first.askId);
    await box.answer(second.askId, "approve");
    await herd.checkMailbox();
    expect(source.looks).toHaveLength(1);
    expect(box.list()[0]?.health?.runs[0]?.result).toBe("unverified");
    expect(box.list()[0]?.health?.verifiedAt).toBeUndefined();
    box.set(s.id, { config: { command: "echo changed" } });
    await new Promise((r) => setImmediate(r));
    const changed = channel.messages.at(-1)?.view as AskView;
    expect(changed.text).toContain("echo changed");
    await box.answer(changed.askId, "deny");
    await herd.checkMailbox();
    expect(box.list()[0]?.paused).toBe(true);
    expect(box.list()[0]?.health?.revisions[0]?.config.command).toBe("echo []");
    expect(source.looks).toHaveLength(1);
  });

  it("checks delayed reminders again and cancels obsolete ones without a second task", async () => {
    const { herd, clock, source, channel, store, work } = await setup();
    const box = herd.mailbox;
    if (!box) throw new Error("no mailbox");
    const s = box.add({ kind: "work", name: "reviews", config: { remind: true } });
    await herd.checkMailbox();
    vi.spyOn(channel, "send").mockRejectedValueOnce(new Error("offline"));
    source.reminders = [issue(4, "already answered")];
    await box.runNow(s.id);
    expect(store.outbox()).toHaveLength(1);
    await clock.advance(2000);
    expect(channel.messages).toEqual([]);
    expect(store.outbox()).toEqual([]);
    expect(work).toEqual([]);
  });
});

describe("E2E-MAILBOX (ADR 0099)", () => {
  it("remembers what is there on the first look and delivers only new letters, together", async () => {
    const { herd, clock, source, deliveries } = await setup();
    const mailbox = herd.mailbox;
    if (mailbox === undefined) throw new Error("no mailbox");
    source.letters = [issue(1, "old one"), issue(2, "old two")];
    const added = mailbox.add({
      kind: "github",
      name: "codex",
      note: "Tell me about crashes on macOS.",
      config: { repo: "openai/codex" },
    });
    expect(added.everyMinutes).toBe(10);
    await herd.checkMailbox();
    expect(source.looks).toHaveLength(1);
    expect(deliveries).toEqual([]);
    expect(mailbox.list()[0]?.started).toBe(true);

    // Not due yet: no look.
    source.letters = [issue(3, "crash on start"), ...source.letters];
    await clock.advance(5 * 60_000);
    await herd.checkMailbox();
    expect(source.looks).toHaveLength(1);

    await clock.advance(5 * 60_000);
    await herd.checkMailbox();
    expect(source.looks).toHaveLength(2);
    expect(source.looks[1]?.state).toEqual({ looks: 1 });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.kind).toBe("new");
    expect(deliveries[0]?.groups[0]).toMatchObject({
      name: "codex",
      kind: "github",
      note: "Tell me about crashes on macOS.",
    });
    expect(titles(deliveries[0])).toEqual(["#3 crash on start"]);

    // The same letters again: nothing new.
    await clock.advance(10 * 60_000);
    await herd.checkMailbox();
    expect(deliveries).toHaveLength(1);
    expect(mailbox.letters()).toHaveLength(1);
  });

  it("keeps what the Herder made of each letter and brings the digest ones back once a day", async () => {
    const { herd, clock, source, deliveries, host } = await setup();
    const mailbox = herd.mailbox;
    if (mailbox === undefined) throw new Error("no mailbox");
    mailbox.add({ kind: "rss", name: "blog", config: { url: "https://example.com/feed" } });
    await herd.checkMailbox();
    source.letters = [issue(7, "a post"), issue(8, "another")];
    await clock.advance(60 * 60_000);
    await herd.checkMailbox();
    const [a, b] = deliveries[0]?.groups[0]?.letters ?? [];
    if (a === undefined || b === undefined) throw new Error("no letters");
    expect(
      host()?.fileLetters?.([
        { id: a.id, fate: "digest", why: "worth a look in the morning" },
        { id: b.id, fate: "noted", why: "nothing new" },
        { id: 999, fate: "now", why: "?" },
      ]),
    ).toEqual([999]);
    expect(() => host()?.fileLetters?.([{ id: a.id, fate: "later" as never, why: "" }])).toThrow(
      /fate must be one of/,
    );
    expect(mailbox.letters().map((l) => [l.title, l.fate, l.why])).toEqual([
      ["#8 another", "noted", "nothing new"],
      ["#7 a post", "digest", "worth a look in the morning"],
    ]);

    if (deliveries[0]) await host()?.finishLetters?.(deliveries[0]);
    // The digest went out (empty) on the first tick today; tomorrow the kept one comes back.
    const tomorrow = clock.now();
    tomorrow.setHours(24, 0, 0, 0);
    await clock.advance(tomorrow.getTime() - clock.now().getTime());
    await herd.checkMailbox();
    const digest = deliveries.find((d) => d.kind === "digest");
    expect(titles(digest)).toEqual(["#7 a post"]);
    if (!digest) throw new Error("digest missing");
    expect(mailbox.letters().find((l) => l.id === a.id)?.digestedAt).toBeUndefined();
    await host()?.finishLetters?.(digest, "daily summary");
    expect(mailbox.letters().find((l) => l.id === a.id)?.digestedAt).toBeDefined();
    await clock.advance(60 * 60_000);
    await herd.checkMailbox();
    expect(deliveries.filter((d) => d.kind === "digest")).toHaveLength(1);
  });

  it("tells the owner once when a source keeps failing, and a paused one is not looked at", async () => {
    const { herd, channel, clock, source } = await setup();
    const mailbox = herd.mailbox;
    if (mailbox === undefined) throw new Error("no mailbox");
    const s = mailbox.add({ kind: "hn", name: "agents on HN", config: { words: "agent" } });
    source.fail = "Hacker News did not answer";
    await herd.checkMailbox();
    for (let i = 0; i < 4; i++) {
      await clock.advance(60 * 60_000);
      await herd.checkMailbox();
    }
    const said = channel.messages
      .filter((m) => m.view.kind === "text")
      .map((m) => (m.view as TextView).text)
      .filter((t) => t.includes("agents on HN"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("failed 3 looks in a row: Hacker News did not answer");
    // Backoff delays the fifth look. An explicit check still works.
    expect(mailbox.list()[0]?.health?.retryAt).toBeDefined();
    await mailbox.runNow(s.id);
    expect(mailbox.list()[0]).toMatchObject({ fails: 5, lastError: "Hacker News did not answer" });

    mailbox.set(s.id, { paused: true });
    const looks = source.looks.length;
    await clock.advance(2 * 60 * 60_000);
    await herd.checkMailbox();
    expect(source.looks).toHaveLength(looks);
  });

  it("a try keeps nothing; changing the source starts it over; limits hold", async () => {
    const { herd, source, deliveries, channel } = await setup();
    const mailbox = herd.mailbox;
    if (mailbox === undefined) throw new Error("no mailbox");
    source.letters = [issue(1, "one"), { id: "", title: "no id" } as Letter];
    const preview = mailbox.tryOut({ kind: "script", name: "mine", config: { command: "x" } });
    expect(source.looks).toHaveLength(0);
    const card = channel.messages.at(-1)?.view as AskView;
    await mailbox.answer(card.askId, "approve", "channel");
    const tried = await preview;
    expect(tried.map((l) => l.title)).toEqual(["#1 one"]);
    expect(mailbox.letters()).toHaveLength(0);

    const gh = mailbox.add({ kind: "github", name: "repo", config: { repo: "a/b" } });
    await herd.checkMailbox();
    expect(mailbox.list().find((s) => s.id === gh.id)?.started).toBe(true);
    mailbox.set(gh.id, { config: { repo: "a/c" } });
    await herd.checkMailbox();
    // A new first look: what a/c has now is only remembered.
    expect(deliveries).toHaveLength(0);
    expect(() => mailbox.add({ kind: "github", name: "x", everyMinutes: 1 })).toThrow(
      /every 5 minutes at most/,
    );
    expect(() => mailbox.add({ kind: "fax" as never, name: "x" })).toThrow(/kind must be/);
    expect(() => mailbox.add({ kind: "github", name: "x", act: "maybe" as never })).toThrow(
      /act must be one of sort, offer, trial, auto/,
    );
  });

  it("letters wait while there is no Herder", async () => {
    const { herd, clock, source, store } = await setup({ herder: false });
    const mailbox = herd.mailbox;
    if (mailbox === undefined) throw new Error("no mailbox");
    mailbox.add({ kind: "github", name: "codex", config: { repo: "openai/codex" } });
    await herd.checkMailbox();
    source.letters = [issue(5, "new")];
    await clock.advance(10 * 60_000);
    await herd.checkMailbox();
    expect(store.mailbox.unsent(10).map((l) => l.title)).toEqual(["#5 new"]);
  });
});

describe("E2E-MAILBOX-ALL (ADR 0100)", () => {
  it("a timer hands its words to the Herder at its time; a one-time timer goes away after it ran", async () => {
    const { herd, clock, source, scheduled, store } = await setup();
    const mailbox = herd.mailbox;
    if (mailbox === undefined) throw new Error("no mailbox");
    const every = mailbox.add({
      kind: "timer",
      name: "看看 issue",
      note: "看看 PI-Desktop 有没有新 issue，有就告诉我",
      config: { when: { kind: "every", hours: 2 } },
    });
    expect(every.started).toBe(true);
    expect(mailbox.nextAt(every)).toBe("2026-11-04T02:00:00.000Z");
    await herd.checkMailbox();
    expect(scheduled).toEqual([]);
    await clock.advance(2 * 60 * 60_000);
    await herd.checkMailbox();
    expect(scheduled.map((s) => [s.id, s.about, s.prompt])).toEqual([
      [every.id, "看看 issue", "看看 PI-Desktop 有没有新 issue，有就告诉我"],
    ]);
    expect(mailbox.nextAt(mailbox.list()[0] as MailboxSource)).toBe("2026-11-04T04:00:00.000Z");
    // Each run is a letter filed "now", so the page shows when the timer ran.
    expect(mailbox.letters().map((l) => [l.title, l.fate])).toEqual([["看看 issue", "now"]]);
    expect(source.looks).toHaveLength(0);

    // Missed runs while AgentHerd was off run once.
    mailbox.stop();
    await clock.advance(7 * 60 * 60_000);
    mailbox.start();
    await herd.checkMailbox();
    expect(scheduled).toHaveLength(2);

    // Run now keeps the next time.
    const next = mailbox.nextAt(mailbox.list()[0] as MailboxSource);
    await mailbox.runNow(every.id);
    expect(scheduled).toHaveLength(3);
    expect(mailbox.nextAt(mailbox.list()[0] as MailboxSource)).toBe(next);

    const at = new Date(clock.now().getTime() + 30 * 60_000);
    const once = mailbox.add({
      kind: "timer",
      name: "提醒开会",
      note: "提醒我三点开会",
      config: { when: { kind: "once", at: localStamp(at) } },
    });
    await clock.advance(31 * 60_000);
    await herd.checkMailbox();
    expect(scheduled.at(-1)?.prompt).toBe("提醒我三点开会");
    expect(mailbox.list().some((s) => s.id === once.id)).toBe(false);
    expect(store.auditRows("mailbox.done")).toHaveLength(1);

    expect(() => mailbox.add({ kind: "timer", name: "x", note: "y" })).toThrow(
      /a timer needs when/,
    );
    expect(() =>
      mailbox.add({ kind: "timer", name: "x", config: { when: { kind: "every", hours: 3 } } }),
    ).toThrow(/a timer needs words for the Herder/);
    expect(() =>
      mailbox.add({
        kind: "timer",
        name: "x",
        note: "y",
        config: { when: { kind: "once", at: "2020-01-01 09:00" } },
      }),
    ).toThrow(/already past/);
    const paused = mailbox.set(every.id, { paused: true });
    expect(mailbox.nextAt(paused)).toBeUndefined();
  });

  it("offers each new letter to the owner; 开任务 hands it to the Herder, 忽略 closes it", async () => {
    const { herd, channel, clock, source, work, deliveries } = await setup();
    const mailbox = herd.mailbox;
    if (mailbox === undefined) throw new Error("no mailbox");
    mailbox.add({
      kind: "work",
      name: "派给我的 issue",
      config: { what: ["assigned"] },
      act: "offer",
    });
    await herd.checkMailbox();
    source.letters = [issue(11, "fix login"), issue(12, "fix logout")];
    await clock.advance(5 * 60_000);
    await herd.checkMailbox();
    // Offered letters do not go to the Herder for sorting.
    expect(deliveries).toEqual([]);
    const asks = channel.messages.filter((m) => m.view.kind === "ask");
    expect(asks).toHaveLength(2);
    const [first, second] = asks.map((m) => m.view as AskView);
    if (first === undefined || second === undefined) throw new Error("two offers expected");
    const ask = first;
    expect(ask.text).toContain("#11 fix login");
    expect(ask.askId.startsWith("mailbox:")).toBe(true);
    expect(mailbox.letters().map((l) => l.fate)).toEqual(["now", "now"]);

    await channel.tap(ask.askId, "start", "owner");
    await channel.tap(second.askId, "ignore", "owner");
    expect(work).toEqual([
      {
        text: expect.stringContaining(
          "派给我的 issue: #11 fix login https://github.com/openai/codex/issues/11",
        ),
        auto: false,
        trial: undefined,
      },
    ]);
    expect(mailbox.letters().map((l) => l.answer)).toEqual(["ignore", "start"]);
    // A second tap does nothing.
    await channel.tap(ask.askId, "start", "owner");
    expect(work).toHaveLength(1);
  });

  it("on a trial run the Herder only says what it would start; after it, work starts by itself", async () => {
    const { herd, channel, clock, source, work } = await setup();
    const mailbox = herd.mailbox;
    if (mailbox === undefined) throw new Error("no mailbox");
    const s = mailbox.add({
      kind: "work",
      name: "要我审的 PR",
      config: { what: ["reviews"] },
      act: "trial",
    });
    await herd.checkMailbox();
    source.letters = [issue(21, "review me")];
    await clock.advance(5 * 60_000);
    await herd.checkMailbox();
    expect(work).toEqual([
      { text: expect.stringContaining("#21 review me"), auto: true, trial: true },
    ]);
    expect(channel.messages.filter((m) => m.view.kind === "ask")).toHaveLength(1);
    expect(mailbox.list()[0]?.trials).toBe(1);

    mailbox.set(s.id, { act: "auto" });
    source.letters = [issue(22, "review me too"), ...source.letters];
    await clock.advance(5 * 60_000);
    await herd.checkMailbox();
    expect(work.at(-1)).toEqual({
      text: expect.stringContaining("#22"),
      auto: true,
      trial: undefined,
    });
    const said = channel.messages
      .filter((m) => m.view.kind === "text")
      .map((m) => (m.view as TextView).text);
    expect(said.some((t) => t.includes("要我审的 PR") && t.includes("#22 review me too"))).toBe(
      true,
    );
  });

  it("tells what still waits in one message, without a Herder turn, and nothing when nothing is due (#266)", async () => {
    const { herd, channel, clock, source, work, deliveries, scheduled } = await setup();
    const mailbox = herd.mailbox;
    if (mailbox === undefined) throw new Error("no mailbox");
    mailbox.add({
      kind: "work",
      name: "要我审的 PR",
      config: { what: ["reviews"], remind: true },
      act: "offer",
    });
    await herd.checkMailbox();
    const before = channel.messages.length;
    source.reminders = [issue(31, "still open"), issue(32, "open too")];
    await clock.advance(5 * 60_000);
    await herd.checkMailbox();
    const told = channel.messages.slice(before).map((m) => m.view as TextView);
    expect(told).toHaveLength(1);
    expect(told[0]?.text).toContain("#31 still open");
    expect(told[0]?.text).toContain("#32 open too");

    await clock.advance(5 * 60_000);
    await herd.checkMailbox();
    expect(channel.messages).toHaveLength(before + 1);
    expect([work, deliveries, scheduled]).toEqual([[], [], []]);
  });

  it("E2E-MAILBOX-REPO-FOLLOW-UP: a repository reminder uses its own delay and no model", async () => {
    const { herd, channel, clock, source, work, deliveries, scheduled } = await setup();
    herd.mailbox?.add({
      kind: "github",
      name: "repo",
      config: { repo: "acme/app", what: ["issues", "prs"], remind: true, remindHours: 12 },
    });
    await herd.checkMailbox();
    const before = channel.messages.length;
    source.reminders = [issue(1, "unassigned")];
    await clock.advance(10 * 60_000);
    await herd.checkMailbox();
    const told = channel.messages.slice(before).map((m) => (m.view as TextView).text);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("12");
    expect(told[0]).toContain("unassigned");
    await clock.advance(10 * 60_000);
    await herd.checkMailbox();
    expect(channel.messages).toHaveLength(before + 1);
    expect([work, deliveries, scheduled]).toEqual([[], [], []]);
  });

  it("an account that is not signed in is not a look; 小红书 looks move a few minutes either way", async () => {
    const { herd, clock, source } = await setup();
    const mailbox = herd.mailbox;
    if (mailbox === undefined) throw new Error("no mailbox");
    source.skip = true;
    const s = mailbox.add({ kind: "social", name: "小红书", config: { platform: "xiaohongshu" } });
    expect(s.everyMinutes).toBe(20);
    await herd.checkMailbox();
    expect(mailbox.list()[0]?.started).toBe(false);
    expect(mailbox.list()[0]?.fails).toBe(0);

    source.skip = false;
    const gaps: number[] = [];
    let last = clock.now().getTime();
    for (let i = 0; i < 6; i++) {
      const looks = source.looks.length;
      while (source.looks.length === looks) {
        await clock.advance(60_000);
        await herd.checkMailbox();
      }
      gaps.push((clock.now().getTime() - last) / 60_000);
      last = clock.now().getTime();
    }
    expect(gaps.slice(1).every((g) => g >= 15 && g <= 26)).toBe(true);
    expect(mailbox.list()[0]?.started).toBe(true);
  });
});
