import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "vite";
import { expect, it } from "vitest";
import type { RunOutcome } from "../../../packages/core/src/index.ts";
import { petConversation } from "../../../packages/host/src/pet.ts";
import { feishuChat, setup } from "../../../packages/host/test/github-run-fixture.ts";
import { CardView } from "../src/renderer/src/pet/PetCards.js";
import { removeFixtureDir, runSearchFixture, SearchFixtureStillRunning } from "./search-fixture.js";

it("shows which request finished when Build A and Build B read the same run", async () => {
  const finish: ((result: RunOutcome) => void)[] = [];
  const chat = feishuChat();
  const { feed, port, request, start, urls } = await setup({
    title: "Build A",
    pet: "bound",
    chat: chat.channel,
    guard: true,
    read: () => new Promise((done) => finish.push(done)),
  });
  const second = await start("Build B");
  const rendered = () =>
    petConversation(
      [],
      feed.localRunCards(),
      () => undefined,
      (id) => feed.isOpen(id),
    ).cards.map((card) =>
      renderToStaticMarkup(
        createElement(CardView, {
          card,
          actions: { busy: false, offline: false, press() {}, openTask() {}, openFile() {} },
        }),
      ).replace(/<[^>]+>/g, " "),
    );
  const notices = () => chat.texts().filter((s) => s.includes("#33"));
  const begin = async (name: string, call: typeof request) => {
    const previous = notices().length;
    const result = call();
    const ticket = port.open();
    expect(ticket.preview.task).toBe(name);
    await expect.poll(notices).toHaveLength(previous + 1);
    const approval = rendered().at(-1);
    const boundApproval = notices().at(-1);
    await feed.press(feed.pending()[0].target, "allow");
    const consent = port.open();
    expect(consent.preview.combined).toBe(false);
    expect(consent.preview.expiresAt).toBe(ticket.preview.expiresAt);
    await expect.poll(notices).toHaveLength(previous + 2);
    const notice = notices().at(-1);
    expect(notice).toContain("Continue in the pet");
    const instruction = rendered().at(-1);
    port.submit(consent);
    const progress = rendered().at(-1);
    await expect.poll(() => notices().at(-1)).toContain("Confirmed");
    const confirmed = notices().at(-1);
    return {
      result,
      ticket,
      consent,
      views: [approval, boundApproval, instruction, notice, progress, confirmed],
    };
  };
  const a = await begin("Build A", request);
  const b = await begin("Build B", second.request);
  finish[1]("rejected");
  await b.result;
  finish[0]("unsure");
  await a.result;
  await expect.poll(() => chat.texts().some((s) => s.includes("unknown"))).toBe(true);
  expect(urls).toHaveLength(2);
  const cards = rendered();
  expect(cards).toHaveLength(2);
  expect(new Set(feed.localRunCards().map((c) => c.at)).size).toBe(1);
  const times = cards.map((s) => s.match(/\d{2}:\d{2}/)?.[0]);
  expect(times[0]).toBeDefined();
  expect(times[0]).toBe(times[1]);
  expect(a.ticket.preview.reference).not.toBe(b.ticket.preview.reference);
  for (const [build, outcome] of [
    [a, "unknown"],
    [b, "rejected"],
  ] as const) {
    const ref = build.ticket.preview.reference;
    expect(ref).toMatch(/^R-[0-9A-F]{10}$/);
    expect(build.consent.preview.reference).toBe(ref);
    for (const text of build.views) {
      expect(text).toContain("#33");
      expect(text).toContain(ref);
      expect(text).not.toMatch(/Build [AB]|example\/paint/);
    }
    for (const texts of [cards, chat.texts()]) {
      const final = texts.filter((s) => s.includes(outcome));
      expect(final).toHaveLength(1);
      expect(final[0]).toContain(ref);
      expect(final[0]).not.toContain(
        build === a ? b.ticket.preview.reference : a.ticket.preview.reference,
      );
      expect(final[0]).toContain("#33");
      expect(texts.join(" ")).not.toMatch(
        /Continue in the pet|Reading the workflow|Build [AB]|example\/paint/,
      );
    }
    const publicText = [...build.views, ...cards, ...chat.texts()].join(" ");
    for (const { id, nonce } of [build.ticket, build.consent]) {
      expect(publicText.includes(id) || publicText.includes(nonce)).toBe(false);
    }
  }
});

it("shows compatibility, rejects scripted consent and closes a retired review", async () => {
  const home = mkdtempSync(join(tmpdir(), "ah-run-window-"));
  let safeToRemove = true;
  try {
    for (const part of ["main", "preload"]) {
      const name = part === "main" ? "github-runs" : "github-run";
      await build({
        configFile: false,
        logLevel: "silent",
        build: {
          outDir: join(home, part),
          lib: {
            entry: join(import.meta.dirname, "../src", part, `${name}.ts`),
            formats: [part === "main" ? "es" : "cjs"],
            fileName: () => (part === "main" ? "github-runs.mjs" : "github-run.cjs"),
          },
          rollupOptions: { external: (id) => id === "electron" || id.startsWith("node:") },
        },
      });
    }
    const env = { ...process.env, AGENTHERD_HOME: home, HOME: home, USERPROFILE: home };
    delete env.ELECTRON_RUN_AS_NODE;
    const electron: string =
      process.env.AGENTHERD_TEST_ELECTRON ?? createRequire(import.meta.url)("electron");
    expect(
      await runSearchFixture(
        electron,
        [join(import.meta.dirname, "fixtures/github-run.cjs"), home],
        env,
        30_000,
      ),
    ).toEqual({
      reference: true,
      guidance: true,
      direct: true,
      retired: true,
      masked: true,
      exact: true,
      isolated: true,
      cleared: true,
      cancelled: true,
      submissions: 0,
    });
  } catch (error) {
    if (error instanceof SearchFixtureStillRunning) safeToRemove = false;
    throw error;
  } finally {
    if (safeToRemove) removeFixtureDir(home);
  }
}, 45_000);
