// The owner's devices in the browser preview (see dev-bridge.ts). `?devices=` picks the start:
//   none (default)  not connected to any other device
//   alone           connected to a sync server, no other device yet
//   two, many       one other device, or five of them
//   offline         the sync server cannot be reached
//   removed         another device removed this one
// The other computer "pastes" the link after 3 s, and says yes after another 3 s. The password
// "bad" is refused; so is a link that does not start with agentherd://.

import type { DevicesView, HostEvent, PairingView, RemoteHost } from "@agentherd/host/api";

type Device = DevicesView["devices"][number];

const device = (
  id: string,
  name: string,
  system: string,
  seen: number,
  online: boolean,
): Device => ({
  id,
  name,
  system,
  version: "0.0.0",
  seen,
  online,
  type: system === "Android" ? "phone" : "computer",
  tasks: false,
  canSign: system === "Android",
  signs: false,
});

type Methods = Pick<
  RemoteHost,
  | "devices"
  | "setSyncServer"
  | "startPairing"
  | "confirmPairing"
  | "allowDeviceTasks"
  | "startApprovalSetup"
  | "confirmApprovalSetup"
  | "cancelApprovalSetup"
  | "removeApprovalKey"
  | "cancelPairing"
  | "joinPairing"
  | "removeDevice"
  | "leaveDevices"
  | "nameDevice"
>;

export function fakeDevices(
  start: string | null,
  emit: (event: HostEvent) => void,
  delay: <T>(value: T, ms?: number) => Promise<T>,
): Methods {
  const now = Date.now();
  const all = [
    device("imac", "家里 iMac", "macOS", now, true),
    device("win", "Windows 台式机", "Windows", now - 26 * 3_600_000, false),
    device("phone", "我的手机", "Android", now, true),
    device("nuc", "机房 NUC", "Linux", now, true),
    device("air", "旧 MacBook Air", "macOS", 0, false),
  ];
  const base: DevicesView = {
    ready: true,
    state: "online",
    server: "sync.example:8787",
    self: { id: "self", name: "公司 MacBook" },
    devices: [],
  };
  const starts: Record<string, DevicesView> = {
    alone: base,
    two: { ...base, devices: all.slice(0, 1) },
    many: { ...base, devices: all },
    offline: {
      ...base,
      state: "offline",
      problem: "unreachable",
      devices: all.slice(0, 2).map((d) => ({ ...d, online: false })),
    },
    removed: { ...base, state: "offline", problem: "removed", devices: all.slice(0, 1) },
  };
  let view: DevicesView = starts[start ?? ""] ?? {
    ready: true,
    state: "off",
    self: { name: "公司 MacBook" },
    devices: [],
  };
  let timers: ReturnType<typeof setTimeout>[] = [];

  const set = (next: DevicesView): Promise<DevicesView> => {
    view = next;
    emit({ topic: "devices", data: structuredClone(view) });
    return delay(structuredClone(view));
  };
  const later = (ms: number, run: () => void): void => {
    timers.push(setTimeout(run, ms));
  };
  const unpaired = (): DevicesView => {
    for (const t of timers) clearTimeout(t);
    timers = [];
    const { pairing: _, ...rest } = view;
    return rest;
  };
  const pairing = (next: PairingView) => set({ ...view, pairing: next });

  return {
    devices: () => delay(structuredClone(view)),
    setSyncServer: (address, password) => {
      if (!address.trim().startsWith("https://")) return Promise.reject(new Error("bad-address"));
      if (password === "bad") return Promise.reject(new Error("wrong-password"));
      return set({ ...base, self: view.self });
    },
    startPairing: (password) => {
      if (password === "bad") return Promise.reject(new Error("wrong-password"));
      view = unpaired();
      later(3_000, () => {
        const next = all.find((d) => !view.devices.some((k) => k.id === d.id));
        void pairing({
          role: "first",
          step: "compare",
          digits: "482913",
          name: next?.name ?? "新设备",
          ...(next?.type === undefined ? {} : { type: next.type }),
        });
      });
      return pairing({
        role: "first",
        step: "link",
        link: "agentherd://pair?v=1&server=https%3A%2F%2Fsync.example%3A8787&herd=h1&secret=preview",
        until: Date.now() + 600_000,
      });
    },
    confirmPairing: (same, tasks = false) => {
      if (!same || view.pairing === undefined) return set(unpaired());
      later(1_000, () => {
        const next = all.find((d) => !view.devices.some((k) => k.id === d.id));
        void set({
          ...unpaired(),
          devices: [...view.devices, ...(next ? [{ ...next, tasks }] : [])],
        });
      });
      return pairing({ ...view.pairing, step: "joining" });
    },
    allowDeviceTasks: (id, on) =>
      set({ ...view, devices: view.devices.map((d) => (d.id === id ? { ...d, tasks: on } : d)) }),
    startApprovalSetup: (id) => {
      const approvalSetup = { device: id, until: Date.now() + 300_000 };
      later(1_500, () => {
        if (view.approvalSetup !== undefined)
          void set({ ...view, approvalSetup: { ...approvalSetup, digits: "730158" } });
      });
      return set({ ...view, approvalSetup });
    },
    confirmApprovalSetup: (same) => {
      const { approvalSetup, ...rest } = view;
      return set({
        ...rest,
        devices: view.devices.map((d) =>
          d.id === approvalSetup?.device ? { ...d, signs: same } : d,
        ),
      });
    },
    cancelApprovalSetup: () => {
      const { approvalSetup: _, ...rest } = view;
      return set(rest);
    },
    removeApprovalKey: (id) =>
      set({
        ...view,
        devices: view.devices.map((d) => (d.id === id ? { ...d, signs: false } : d)),
      }),
    cancelPairing: () => set(unpaired()),
    joinPairing: (link) => {
      if (!link.trim().startsWith("agentherd://")) return Promise.reject(new Error("bad-link"));
      later(1_000, () => {
        void pairing({ role: "second", step: "compare", digits: "482913", name: "家里 iMac" });
      });
      later(4_000, () => {
        void set({ ...base, self: view.self, devices: all.slice(0, 1) });
      });
      return pairing({ role: "second", step: "link" });
    },
    removeDevice: (id, password) =>
      password === "bad"
        ? Promise.reject(new Error("wrong-password"))
        : set({ ...view, devices: view.devices.filter((d) => d.id !== id) }),
    leaveDevices: () => {
      unpaired();
      return set({ ready: true, state: "off", self: { name: view.self.name }, devices: [] });
    },
    nameDevice: (name) =>
      set({ ...view, self: { ...view.self, name: name.trim() || "公司 MacBook" } }),
  };
}
