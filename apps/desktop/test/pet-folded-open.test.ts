import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { expect, it } from "vitest";
import { removeFixtureDir, runSearchFixture, SearchFixtureStillRunning } from "./search-fixture.js";

it("opens the conversation from the folded pet in one click and folds back on close", async () => {
  const out = mkdtempSync(join(tmpdir(), "agentherd-pet-folded-open-"));
  const src = join(import.meta.dirname, "../src");
  const renderer = join(src, "renderer");
  let safeToRemove = true;
  try {
    await build({
      configFile: false,
      root: renderer,
      plugins: [react()],
      logLevel: "silent",
      base: "./",
      build: {
        outDir: out,
        emptyOutDir: true,
        rollupOptions: { input: join(renderer, "pet.html") },
      },
    });
    await build({
      configFile: false,
      logLevel: "silent",
      build: {
        outDir: out,
        emptyOutDir: false,
        lib: {
          entry: {
            preload: join(src, "preload/index.ts"),
            "pet-window": join(src, "main/pet-window.ts"),
          },
          formats: ["cjs"],
          fileName: (_format, name) => `${name}.cjs`,
        },
        rollupOptions: { external: (id) => id === "electron" || id.startsWith("node:") },
      },
    });
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const electron: string =
      process.env.AGENTHERD_TEST_ELECTRON ?? createRequire(import.meta.url)("electron");
    const result = await runSearchFixture(
      electron,
      [join(import.meta.dirname, "fixtures/pet-folded-open.cjs"), out],
      env,
      60_000,
    );
    expect(result).toEqual({
      afterDrag: { panel: false, dot: true },
      opened: { dot: false, figure: true, kept: "1" },
      closed: { dot: true, figure: false, kept: "1" },
      closedByFigure: { dot: true, figure: false, kept: "1" },
      closedByFigureKey: { dot: true, figure: false, kept: "1" },
      closedByEscape: { dot: true, figure: false, kept: "1" },
      closedByShortcut: { dot: true, figure: false, kept: "1" },
      normalClose: { dot: false, figure: true, kept: "0" },
    });
  } catch (error) {
    if (error instanceof SearchFixtureStillRunning) {
      safeToRemove = false;
      throw new Error(`${error.message}; retained fixture files at ${out}`, { cause: error });
    }
    throw error;
  } finally {
    if (safeToRemove) removeFixtureDir(out);
  }
}, 90_000);
