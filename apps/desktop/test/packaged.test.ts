import { describe, expect, it } from "vitest";
import { runsPackaged } from "../src/main/packaged";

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
