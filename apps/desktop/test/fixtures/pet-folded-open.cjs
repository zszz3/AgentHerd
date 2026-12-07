const { join } = require("node:path");
const { app, BrowserWindow, ipcMain } = require("electron");

const out = process.argv[2];
const { PetWindow } = require(join(out, "pet-window.cjs"));
app.setPath("userData", join(out, "profile"));

// Leave the real window, preload and renderer in place. Only replace the host.
ipcMain.handle("host:connected", () => true);
ipcMain.handle("host:call", (_e, method) => {
  if (method === "pet") return { connected: true, pending: [], history: [], cards: [] };
  if (method === "status") return {};
  if (method === "tasks") return { tasks: [] };
  throw new Error(`Unexpected host call: ${method}`);
});

app.whenReady().then(async () => {
  const pet = new PetWindow({
    preload: join(out, "preload.cjs"),
    rendererDir: out,
    openApp: () => {
      throw new Error("Expected the pet, not the main window");
    },
  });
  try {
    pet.set(true);
    const [win] = BrowserWindow.getAllWindows();
    const js = async (script) => {
      try {
        return await win.webContents.executeJavaScript(script);
      } catch (error) {
        throw new Error(`Script failed (${error.message}) :: ${String(script).slice(0, 160)}`);
      }
    };
    const until = async (description, condition) => {
      const end = Date.now() + 5000;
      for (;;) {
        if (await js(condition)) return;
        if (Date.now() >= end) throw new Error(`Timed out waiting for ${description}`);
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    };
    // A plain click, for a button that listens for click and not for a pointer press.
    const click = (selector) => js(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const dot = '!!document.querySelector(".pet-dot")';
    const figure = '!!document.querySelector(".pet-figure")';
    const panel = '!!document.querySelector("[role=tablist]")';
    const conversation = `${panel} && document.querySelector(".pet-tab.on")?.textContent === "对话"`;
    const focusedInput = 'document.activeElement?.matches(".pet-input:enabled")';
    // Synthetic pointer press/release (no active pointerId, so setPointerCapture is a no-op;
    // assumes the OS cursor stays still between pointerdown and pet:drag-end).
    const press = (selector, at = 600) => {
      const where = JSON.stringify(selector);
      const missing = JSON.stringify(`no element for ${selector}`);
      return `(() => {
      const el = document.querySelector(${where});
      if (el === null) throw new Error(${missing});
      const base = { bubbles: true, button: 0, pointerId: 1, isPrimary: true };
      el.dispatchEvent(new PointerEvent("pointerdown", { ...base, screenX: ${at}, screenY: ${at} }));
      el.dispatchEvent(new PointerEvent("pointerup", { ...base, screenX: ${at}, screenY: ${at} }));
    })()`;
    };
    const state = async () => ({
      dot: await js(dot),
      figure: await js(figure),
      kept: await js('localStorage.getItem("agentherd.pet.collapsed")'),
    });

    await until("the figure", figure);
    // Start on another page so one click on the folded dot must switch back to 对话.
    pet.show("cards");
    await until(
      "the cards tab",
      `${panel} && document.querySelector(".pet-tab.on")?.textContent === "卡片"`,
    );
    // The fold button shows while the cursor is on the pet.
    await js(
      'document.querySelector(".pet-stage").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))',
    );
    await until("the fold button", 'document.querySelector(".pet-fold")');
    await click(".pet-fold");
    await until("the folded pet", dot);

    // Dragging the circle does not open the panel or unfold it (main-process movement is covered
    // by pet-grip.test.ts; synthetic pointer events here do not move the OS cursor).
    await js(`(() => {
      const el = document.querySelector(".pet-dot");
      const base = { bubbles: true, button: 0, pointerId: 2, isPrimary: true };
      el.dispatchEvent(new PointerEvent("pointerdown", { ...base, screenX: 500, screenY: 500 }));
      el.dispatchEvent(new PointerEvent("pointermove", { ...base, screenX: 540, screenY: 500 }));
      el.dispatchEvent(new PointerEvent("pointerup", { ...base, screenX: 540, screenY: 500 }));
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const afterDrag = { panel: await js(panel), dot: await js(dot) };
    if (afterDrag.panel) throw new Error("Dragging the circle opened the panel");
    if (!afterDrag.dot) throw new Error("Dragging the circle unfolded the pet");

    // One click opens the conversation from another saved tab, not the bare figure.
    await js(press(".pet-dot"));
    await until("the conversation", conversation);
    const opened = await state();
    if (opened.dot) throw new Error("The folded pet stayed folded after a click");
    await until("the focused input", focusedInput);

    // Closing via ✕ leaves the pet in its circular form.
    await click('[aria-label="收起对话"]');
    await until("the folded pet after close button", `${dot} && !${panel}`);
    const closed = await state();
    if (closed.figure) throw new Error("Closing the conversation left the whole pet standing");
    if (closed.kept !== "1") throw new Error("The folded pet was not remembered");

    // Closing by clicking the figure also folds back and does not leak closeFolds.
    await js(press(".pet-dot"));
    await until("the conversation before figure close", conversation);
    await js(press(".pet-figure"));
    await until("the folded pet after figure click", `${dot} && !${panel}`);
    const closedByFigure = await state();

    // Closing via keyboard Enter on the figure also folds back.
    await js(press(".pet-dot"));
    await until("the conversation before figure Enter", conversation);
    await js(`(() => {
      const el = document.querySelector(".pet-figure");
      el.focus();
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`);
    await until("the folded pet after figure Enter", `${dot} && !${panel}`);
    const closedByFigureKey = await state();

    // Keyboard Enter on the dot opens the conversation, and Escape folds back.
    await js(`(() => {
      const el = document.querySelector(".pet-dot");
      el.focus();
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    })()`);
    await until("the conversation via keyboard", conversation);
    await until("the focused input via keyboard", focusedInput);
    await js(
      'document.querySelector(".pet-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))',
    );
    await until("the folded pet after Escape", `${dot} && !${panel}`);
    const closedByEscape = await state();

    // Closing via the talk shortcut also folds back.
    await js(press(".pet-dot"));
    await until("the conversation before shortcut close", conversation);
    pet.show("chat", true);
    await until("the folded pet after talk shortcut", `${dot} && !${panel}`);
    const closedByShortcut = await state();

    // Opening normally (menu/notification) and closing leaves the whole figure standing.
    pet.show("chat");
    await until("the conversation via show", conversation);
    await click('[aria-label="收起对话"]');
    await until("panel closed normally", `!${panel}`);
    const normalClose = await state();

    console.log(
      `SEARCH_RESULT ${JSON.stringify({
        afterDrag,
        opened,
        closed,
        closedByFigure,
        closedByFigureKey,
        closedByEscape,
        closedByShortcut,
        normalClose,
      })}`,
    );
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
});
