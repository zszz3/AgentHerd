import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  BrowserWindow,
  MessageChannelMain,
  type MessagePortMain,
  type UtilityProcess,
} from "electron";
import type { ReviewDocument } from "../../../../packages/host/src/github-run-desktop.ts";

// No script in the page. Only the isolated preload can talk to Main.
const page =
  "data:text/html;charset=utf-8," +
  encodeURIComponent(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<title>AgentHerd · GitHub Actions</title>
<style>
* {box-sizing:border-box}
body {margin:28px;background:#fafaf7;color:#22332e;font:15px/1.55 system-ui,sans-serif}
header,footer {display:flex;align-items:center;justify-content:space-between;gap:12px}
header {font-weight:650;color:#277052} #clock {font-variant-numeric:tabular-nums;color:#91450d}
h1 {font-size:22px;margin:18px 0 10px} p {margin:6px 0;overflow-wrap:anywhere}
small {display:block;color:#51635e;font-size:13px} code {display:block;background:#edf2eb;padding:12px;border-radius:9px;overflow-wrap:anywhere;margin:14px 0}
input:not([type=checkbox]),select {width:100%;border:1px solid #afbbb3;background:white;border-radius:7px;font-size:16px;padding:9px;margin:6px 0 10px}
label {display:block;margin-top:14px}
footer {justify-content:flex-end;margin-top:22px}
button {font:inherit;cursor:pointer;background:white;color:inherit;border:1px solid #bdc8c1;border-radius:8px;padding:8px 14px}
#confirm {background:#1c6348;color:white;border-color:#1c6348}
:disabled {opacity:.5;cursor:default}
:focus-visible {outline:3px solid #57aa9a;outline-offset:2px}
</style></head><body>
<header>AgentHerd · GitHub Actions <span id="clock"></span></header>
<main></main><footer><button id="cancel">取消</button><button disabled id="confirm"></button></footer>
</body></html>`);

export class DesktopRuns {
  private port: MessagePortMain | undefined;
  private pending: string | undefined;
  private readonly windows = new Map<string, BrowserWindow>();
  changed?: () => void;

  state() {
    return !this.port ? "off" : this.pending ? "waiting" : "ready";
  }

  attach(child: UtilityProcess) {
    this.detach();
    const { port1, port2 } = new MessageChannelMain();
    this.port = port1;
    const gone = () => {
      if (this.port === port1) this.detach();
    };
    child.once("exit", gone);
    port1.on("close", gone);
    port1.on("message", ({ data }) => {
      if (this.port !== port1) return;
      if (data.kind === "available") {
        this.pending = data.id;
        this.changed?.();
      } else if (data.kind === "retire") {
        if (this.pending === data.id) this.pending = undefined;
        this.windows.get(data.id)?.destroy();
        this.changed?.();
      } else if (data.kind === "document") {
        const doc: ReviewDocument = data.document;
        if ("preview" in doc && doc.id !== this.pending) return;
        this.present(port1, doc);
      }
    });
    port1.start();
    child.postMessage({ type: "github-run:attach" }, [port2]);
    this.changed?.();
  }

  detach() {
    const old = this.port;
    this.port = undefined;
    this.pending = undefined;
    for (const win of this.windows.values()) win.destroy();
    this.windows.clear();
    old?.close();
    this.changed?.();
  }

  open(kind: "open" | "settings") {
    if (kind === "open" && !this.pending) return;
    this.port?.postMessage({ kind, id: this.pending });
  }

  private present(port: MessagePortMain, doc: ReviewDocument) {
    const { id, generation, nonce } = doc;
    const existing = this.windows.get(id);
    if (existing) {
      existing.focus();
      return;
    }
    const reviewing = "preview" in doc;
    const win = new BrowserWindow({
      width: 560,
      height: reviewing ? 590 : 640,
      minWidth: 500,
      minHeight: 500,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(import.meta.dirname, "../preload/github-run.cjs"),
        partition: `github-run-${randomUUID()}`,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        devTools: false,
        webviewTag: false,
        spellcheck: false,
      },
    });
    this.windows.set(id, win);
    const wc = win.webContents;
    wc.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    let sent = false;
    let loaded = false;
    const invalidate = () => {
      if (this.windows.get(id) !== win) return;
      this.windows.delete(id);
      if (!sent && this.port === port) port.postMessage({ id, generation, nonce, kind: "cancel" });
      if (!win.isDestroyed()) win.destroy();
    };
    win.once("closed", invalidate);
    win.once("close", invalidate);
    win.once("hide", invalidate);
    win.once("minimize", invalidate);
    wc.once("render-process-gone", invalidate);
    wc.once("destroyed", invalidate);
    wc.once("did-fail-load", invalidate);
    wc.on("will-navigate", (e) => {
      e.preventDefault();
      invalidate();
    });
    wc.on("did-start-navigation", () => {
      if (loaded) invalidate();
    });
    wc.once("did-finish-load", () => {
      if (wc.getURL() !== page || this.windows.get(id) !== win || this.port !== port)
        return invalidate();
      loaded = true;
      const frame = wc.mainFrame;
      wc.ipc.on("github-run:decision", (event, answer) => {
        if (
          sent ||
          this.port !== port ||
          this.windows.get(id) !== win ||
          !win.isVisible() ||
          win.isMinimized() ||
          wc.isLoadingMainFrame() ||
          event.sender !== wc ||
          event.senderFrame !== frame ||
          wc.mainFrame !== frame ||
          frame.url !== page
        )
          return invalidate();
        const ticket = { id, generation, nonce };
        if (
          reviewing &&
          answer?.kind === "submit" &&
          typeof answer.value === "string" &&
          this.pending === id
        ) {
          sent = true;
          port.postMessage({ ...ticket, kind: "submit", value: answer.value });
        } else if (!reviewing && answer?.kind === "save") {
          sent = true;
          port.postMessage({
            ...ticket,
            kind: "save",
            project: answer.project,
            repository: answer.repository,
            channelOnly: answer.channelOnly,
          });
        }
        invalidate();
      });
      win.show();
      frame.send(
        "github-run:display",
        reviewing ? { preview: doc.preview } : { projects: doc.projects, support: doc.support },
      );
    });
    void win.loadURL(page).catch(invalidate);
  }
}

export const desktopRuns = new DesktopRuns();
