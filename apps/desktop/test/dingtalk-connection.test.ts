import type { DingTalkView } from "@agentherd/host/api";
import { HOST_METHODS } from "@agentherd/host/api";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { applyDingTalkView } from "../src/renderer/src/components/DingTalkSection";
import { ConnectionDrawer } from "../src/renderer/src/pages/connections/ConnectionDrawer";

vi.mock("../src/renderer/src/store", () => ({
  host: vi.fn(),
  call: vi.fn(),
  errorText: vi.fn(),
  useApp: (pick: (s: object) => unknown) => pick({}),
}));

/** The 应用连接 drawer the owner sees for DingTalk. */
function drawer(view: DingTalkView, problem = ""): string {
  return renderToStaticMarkup(
    createElement(ConnectionDrawer, {
      target: { kind: "dingtalk" },
      wecom: undefined,
      wecomBusy: false,
      wecomError: "",
      onWecomRun: () => {},
      dingtalk: view,
      dingtalkBusy: false,
      dingtalkProblem: problem,
      onDingTalkRun: () => {},
      onOpenSocialModal: () => {},
      onOpenLarkModal: () => {},
      onOpenDanjuanModal: () => {},
      onManageComposioKey: () => {},
      onClose: () => {},
    }),
  );
}

it("shows a 连接 button for a disconnected DingTalk account", () => {
  const html = drawer({ state: "disconnected", capabilities: [] });
  expect(html).toContain("未连接");
  expect(html).toMatch(/<button[^>]*>(?:(?!<\/button>).)*连接<\/button>/);
  expect(html).not.toContain("断开连接");
});

it("shows the connection error but still offers 连接 after a pre-authorization failure", () => {
  const html = drawer({
    state: "disconnected",
    error: "钉钉无法写入本地授权目录。",
    capabilities: [],
  });
  expect(html).toContain('role="alert"');
  expect(html).toContain("钉钉无法写入本地授权目录。");
  expect(html).toContain("连接失败");
  expect(html).toMatch(/<button[^>]*>(?:(?!<\/button>).)*连接<\/button>/);
  expect(html).not.toContain("清除连接");
});

it("registers only the account lifecycle IPC methods for DingTalk", () => {
  expect(HOST_METHODS.filter((method) => method.toLowerCase().includes("dingtalk"))).toEqual([
    "dingtalk",
    "startDingTalkLogin",
    "cancelDingTalkLogin",
    "disconnectDingTalk",
  ]);
});

it("does not let an old browser authorization status overwrite a cancelled login", () => {
  const disconnected = { state: "disconnected", capabilities: [] } as const;
  expect(applyDingTalkView(2, 1, { state: "connected", capabilities: [] })).toBeUndefined();
  expect(applyDingTalkView(2, 2, { ...disconnected, capabilities: [] })).toMatchObject(
    disconnected,
  );
});
