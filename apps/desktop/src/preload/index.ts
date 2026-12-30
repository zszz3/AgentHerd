// The renderer's only door: `window.agentherd` (src/shared/bridge.ts).

import type { HostEvent, HostMethod, RemoteHost } from "@agentherd/host/api";
import { HOST_METHODS } from "@agentherd/host/api";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { Bridge, PetPose, PetRoamStep, PetRoom } from "../shared/bridge.ts";
import type { PetArm, ShortcutState } from "../shared/pet-shortcuts.ts";
import type { Theme } from "../shared/theme.ts";

const host = Object.fromEntries(
  HOST_METHODS.map((method: HostMethod) => [
    method,
    (...params: unknown[]) => ipcRenderer.invoke("host:call", method, params),
  ]),
) as unknown as RemoteHost;

let documentTicket: string | undefined;
const controlListeners = new Set<() => void>();
ipcRenderer.on("mijia-desktop:document", (_event, value: unknown) => {
  const next = typeof value === "string" ? value : undefined;
  if (next === documentTicket) return;
  documentTicket = next;
  for (const listener of controlListeners) listener();
});
const control = (method: string, args: unknown[] = []) =>
  ipcRenderer.invoke("mijia-desktop:call", documentTicket, method, args);

const bridge: Bridge = {
  host,
  onEvent(listener) {
    const handler = (_e: unknown, event: HostEvent) => listener(event);
    ipcRenderer.on("host:event", handler);
    return () => ipcRenderer.removeListener("host:event", handler);
  },
  pet: {
    githubRun: (kind) => ipcRenderer.send("pet:github-run", kind),
    onRunState: (listener) => {
      const handler = (_e: unknown, state: "off" | "ready" | "waiting") => listener(state);
      ipcRenderer.on("pet:run-state", handler);
      ipcRenderer.send("pet:github-run", "state");
      return () => ipcRenderer.removeListener("pet:run-state", handler);
    },
    dragStart: () => ipcRenderer.send("pet:drag-start"),
    dragMove: () => ipcRenderer.send("pet:drag-move"),
    dragEnd: () => ipcRenderer.invoke("pet:drag-end") as Promise<boolean>,
    roamStep: (dx) => ipcRenderer.invoke("pet:roam-step", dx) as Promise<PetRoamStep>,
    roamEnd: () => ipcRenderer.send("pet:roam-end"),
    resize: (width, height, regions, gripHits) =>
      ipcRenderer.send("pet:resize", width, height, regions, gripHits),
    interacting: (active) => ipcRenderer.send("pet:interacting", active),
    onMouseLeave(listener) {
      const handler = () => listener();
      ipcRenderer.on("pet:mouse-leave", handler);
      return () => ipcRenderer.removeListener("pet:mouse-leave", handler);
    },
    focus: () => ipcRenderer.send("pet:focus"),
    openApp: (taskId) => ipcRenderer.send("pet:open-app", taskId),
    openFile: (path) => ipcRenderer.invoke("pet:open-file", path),
    readImage: (path) => ipcRenderer.invoke("pet:read-image", path),
    pathOf: (file) => webUtils.getPathForFile(file),
    onShow(listener) {
      const handler = (_e: unknown, tab: "chat" | "tasks" | "cards", toggle = false) =>
        listener(tab, toggle);
      ipcRenderer.on("pet:show", handler);
      return () => ipcRenderer.removeListener("pet:show", handler);
    },
    onRoom(listener) {
      const handler = (_e: unknown, room: PetRoom) => listener(room);
      ipcRenderer.on("pet:room", handler);
      return () => ipcRenderer.removeListener("pet:room", handler);
    },
    onArm(listener) {
      const handler = (_e: unknown, arm: PetArm) => listener(arm);
      ipcRenderer.on("pet:arm", handler);
      return () => ipcRenderer.removeListener("pet:arm", handler);
    },
    disarm: () => ipcRenderer.send("pet:disarm"),
    peek: (state) => ipcRenderer.send("pet:peek", state),
    onPose(listener) {
      const handler = (_e: unknown, pose: PetPose) => listener(pose);
      ipcRenderer.on("pet:pose", handler);
      return () => ipcRenderer.removeListener("pet:pose", handler);
    },
    float: (on) => ipcRenderer.send("pet:float", on),
  },
  onConnection(listener) {
    const handler = (_e: unknown, connected: boolean) => listener(connected);
    ipcRenderer.on("host:connection", handler);
    void ipcRenderer.invoke("host:connected").then((c: boolean) => listener(c));
    return () => ipcRenderer.removeListener("host:connection", handler);
  },
  mijiaControl: {
    available: () => control("available"),
    inventory: () => control("inventory"),
    capabilities: (homeId, deviceId) => control("capabilities", [homeId, deviceId]),
    prepare: (input) => control("prepare", [input]),
    confirm: (id) =>
      navigator.userActivation.isActive
        ? control("confirm", [id])
        : Promise.resolve({ state: "not-sent", reason: "blocked" }),
    cancel: (id) => control("cancel", [id]),
  },
  onMijiaControlChange(listener) {
    controlListeners.add(listener);
    return () => controlListeners.delete(listener);
  },
  shortcuts: {
    state: () => ipcRenderer.invoke("app:shortcuts") as Promise<ShortcutState>,
    onState(listener) {
      const handler = (_e: unknown, state: ShortcutState) => listener(state);
      ipcRenderer.on("app:shortcuts", handler);
      return () => ipcRenderer.removeListener("app:shortcuts", handler);
    },
    pause: (paused) => ipcRenderer.send("app:pause-shortcuts", paused),
  },
  theme: {
    get: () => ipcRenderer.invoke("app:theme") as Promise<Theme>,
    set: (theme) => ipcRenderer.invoke("app:set-theme", theme) as Promise<void>,
  },
  docs: {
    readImage: (path) => ipcRenderer.invoke("docs:read-image", path) as Promise<string | undefined>,
    readHtml: (path) => ipcRenderer.invoke("docs:read-html", path) as Promise<string | undefined>,
    reveal: (path) => ipcRenderer.send("docs:reveal", path),
    open: (path) => ipcRenderer.send("docs:open", path),
    onOpen(listener) {
      const handler = (_e: unknown, id: string) => listener(id);
      ipcRenderer.on("app:open-doc", handler);
      return () => ipcRenderer.removeListener("app:open-doc", handler);
    },
  },
  dataFolder: {
    view: () => ipcRenderer.invoke("data-folder:view"),
    choose: () => ipcRenderer.invoke("data-folder:choose"),
    move: () => ipcRenderer.invoke("data-folder:move"),
  },
  onOpenTask(listener) {
    const handler = (_e: unknown, taskId: string) => listener(taskId);
    ipcRenderer.on("app:open-task", handler);
    return () => ipcRenderer.removeListener("app:open-task", handler);
  },
};

contextBridge.exposeInMainWorld("agentherd", bridge);
