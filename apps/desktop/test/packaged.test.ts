import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runsPackaged } from "../src/main/packaged";

it("bundles main and its worker without a workspace node_modules in Resources/app", () => {
  const check = `
    import assert from 'node:assert/strict';
    import { isBuiltin } from 'node:module';
    import { resolveConfig } from 'electron-vite';
    import { build } from 'vite';
    const { config } = await resolveConfig({}, 'build', 'production');
    config.main.build.write = false;
    config.main.logLevel = 'error';
    const { output } = await build(config.main);
    const bundled = new Set(output.map(file => file.fileName));
    assert(bundled.has('index.js') && bundled.has('data-directory-worker.js'));
    for (const chunk of output) {
      if (chunk.type !== 'chunk') continue;
      for (const id of chunk.imports) {
        assert(isBuiltin(id) || id === 'electron' || bundled.has(id), chunk.fileName + ' needs ' + id);
      }
    }
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", check], {
    cwd: join(import.meta.dirname, ".."),
    windowsHide: true,
    timeout: 30_000,
  });
}, 35_000);

describe("telling the packaged app from development (ADR 0067)", () => {
  const mac = "/Applications/AgentHerd.app/Contents/Resources";

  it("is packaged when the app's code is in Resources/app", () => {
    expect(runsPackaged(true, `${mac}/app`, mac)).toBe(true);
    expect(runsPackaged(true, `${mac}/app.asar`, mac)).toBe(true);
  });

  it("is development when a dev bundle renamed to AgentHerd runs the repo's code", () => {
    const dev =
      "/repo/node_modules/.pnpm/electron@44.7.0/node_modules/electron/dist/AgentHerd.app/Contents/Resources";
    expect(runsPackaged(true, "/repo/apps/desktop", dev)).toBe(false);
  });

  it("is development whenever Electron says so", () => {
    expect(runsPackaged(false, `${mac}/app`, mac)).toBe(false);
  });

  it("does not count Resources itself or a folder next to it", () => {
    expect(runsPackaged(true, mac, mac)).toBe(false);
    expect(runsPackaged(true, `${mac}-old/app`, mac)).toBe(false);
  });
});
