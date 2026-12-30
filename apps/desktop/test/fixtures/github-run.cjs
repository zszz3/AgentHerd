// Real Electron Main, MessageChannel and private preload. The other end only counts decisions.
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow } = require("electron");

const home = process.argv[2];
app.setPath("userData", join(home, "profile"));
app.on("window-all-closed", () => {});
app.on("browser-window-created", (_, win) => {
  win.setIgnoreMouseEvents(true);
  win.setFocusable(false);
});

async function until(check) {
  for (const start = Date.now(); Date.now() - start < 12_000; ) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("Private window did not reach the expected state");
}

async function exercise() {
  await app.whenReady();
  const { DesktopRuns } = await import(pathToFileURL(join(home, "main/github-runs.mjs")).href);
  const runs = new DesktopRuns();
  const ticket = { id: randomUUID(), generation: 1, nonce: randomUUID() };
  let host;
  const url = "https://api.github.com/repos/example/paint/actions/runs/33";
  let submissions = 0;
  let cancelled = false;
  const child = new EventEmitter();
  child.postMessage = (_message, [port]) => {
    host = port;
    port.on("message", ({ data }) => {
      if (data.kind === "settings") {
        const document = {
          id: randomUUID(),
          generation: 2,
          nonce: randomUUID(),
          projects: [],
          support: "cliMismatch",
        };
        port.postMessage({ kind: "document", document });
      }
      if (data.kind === "submit") submissions++;
      if (data.kind === "cancel" && data.id === ticket.id && data.nonce === ticket.nonce)
        cancelled = true;
      if (data.kind === "open" && data.id === ticket.id) {
        const preview = {
          reference: "R-A87F410C6B",
          task: "Build",
          project: "Paint",
          combined: true,
          url,
          expiresAt: Date.now() + 4000,
        };
        port.postMessage({ kind: "document", document: { ...ticket, preview } });
      }
    });
    port.start();
    port.postMessage({ kind: "available", id: ticket.id });
  };
  runs.attach(child);
  await until(() => runs.state() === "waiting");
  const visible = () => BrowserWindow.getAllWindows().find((w) => w.isVisible());
  runs.open("settings");
  const settings = await until(visible);
  await until(() =>
    settings.webContents.executeJavaScript("!!document.querySelector('#repository')"),
  );
  const guidance = await settings.webContents.executeJavaScript(`(() => {
    const text = document.body.innerText;
    return ["不受支持", "指纹不匹配", "Windows x64", "0.165.0", "codex-acp 2.5.0",
            "CODEX_PATH", "新建任务", "不使用系统代理"].every(part => text.includes(part))
      && !document.querySelector("#credential");
  })()`);
  settings.close();
  await until(() => settings.isDestroyed());
  runs.open("open");
  const win = await until(visible);
  const js = (text) => win.webContents.executeJavaScript(text);
  await until(() => js("!!document.querySelector('#credential')"));
  const info = await js(`(() => {
    const field = document.querySelector("#credential");
    const confirm = document.querySelector("#confirm");
    field.value = Array.from(crypto.getRandomValues(new Uint8Array(16))).join("");
    field.dispatchEvent(new Event("input"));
    if (confirm.disabled) throw new Error("Missing input");
    confirm.click();
    return {
      reference: document.querySelector("h1").textContent.includes("R-A87F410C6B"),
      masked: field.type === "password",
      isolated: typeof require === "undefined" && typeof window.agentherd === "undefined",
      exact: document.querySelector("code").textContent === "GET ${url}",
      direct: document.body.innerText.includes("不使用系统代理"),
    };
  })()`);
  const cleared = await until(() =>
    js(
      'document.querySelector("#credential").value === "" && document.querySelector("#confirm").disabled',
    ),
  );
  win.close();
  await until(() => cancelled);
  host.postMessage({ kind: "retire", id: ticket.id });
  await until(() => runs.state() === "ready");
  // Retire a fresh review from the Host while the owner still has the window open.
  Object.assign(ticket, { id: randomUUID(), generation: 3, nonce: randomUUID() });
  host.postMessage({ kind: "available", id: ticket.id });
  await until(() => runs.state() === "waiting");
  runs.open("open");
  const review = await until(visible);
  await until(() =>
    review.webContents.executeJavaScript("!!document.querySelector('#credential')"),
  );
  host.postMessage({ kind: "retire", id: ticket.id });
  const retired = await until(() => review.isDestroyed() && runs.state() === "ready");
  runs.detach();
  console.log(
    `SEARCH_RESULT ${JSON.stringify({ ...info, guidance, cleared, cancelled, retired, submissions })}`,
  );
  app.quit();
}

exercise().catch(() => app.exit(1));
