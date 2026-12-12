import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

it("opens a configured desktop without a Feishu binding or a connection warning", async () => {
  const location = { hash: "", search: "?sim=local" };
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", { location, localStorage: { getItem: () => null } });
  try {
    await import("../src/renderer/src/dev-bridge");
    const { loadAll, needsOnboarding, useApp } = await import("../src/renderer/src/store");
    expect(await loadAll()).toBe(true);
    const { status, firstRun } = useApp.getState();
    expect(status?.channel).toEqual({ bound: false, connected: false });
    expect(firstRun).toBe(false);
    expect((await window.agentherd.host.pet()).connected).toBe(true);
    expect(needsOnboarding(status, { services: [], roles: {} })).toBe(true);

    // Server rendering normally reads Zustand's initial, pre-connection state.
    vi.doMock("../src/renderer/src/store", () => ({
      useApp: (select: (s: ReturnType<typeof useApp.getState>) => unknown) =>
        select(useApp.getState()),
    }));
    const { SidebarStatus } = await import("../src/renderer/src/components/SidebarStatus");
    expect(renderToStaticMarkup(createElement(SidebarStatus))).toBe("");

    // A failed connection to a bound bot still needs a visible retry path.
    if (!status) throw new Error("missing host status");
    useApp.setState({
      status: { ...status, channel: { bound: true, connected: false, error: "offline" } },
    });
    expect(renderToStaticMarkup(createElement(SidebarStatus))).toContain("飞书未连接");
  } finally {
    vi.doUnmock("../src/renderer/src/store");
    vi.unstubAllGlobals();
  }
});
