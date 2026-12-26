// This device among the owner's others (ADR 0130, plan 024): the connection to the sync server, the
// list of devices it trusts, pairing, removing, and messages that are neither lost nor doubled.
//
// Who is a device is decided here and by the owner, never by the server: a message counts only when
// a device on this list signed it.

import type { HerdLink, KnownDevice, OutMessage } from "@agentherd/core";
import {
  CLOSE,
  type DeviceFrame,
  type DevicePresence,
  deviceIdOf,
  LIMITS,
  type RefusedWhy,
  randomId,
  type ServerFrame,
  signInText,
} from "@agentherd/sync-server/protocol";
import {
  currentKey,
  type DeviceKeys,
  decrypt,
  encrypt,
  type HerdKey,
  herdKeyId,
  loadKeys,
  makeHerdKey,
  makeKeys,
  type StoredKeys,
} from "./crypto.ts";
import { FirstSide, formatLink, type Introduction, parseLink, SecondSide } from "./pairing.ts";
import {
  type Connection,
  connect,
  formatAddress,
  type LocalReason,
  type ProxyRoutes,
  parseAddress,
  type ServerAddress,
} from "./transport.ts";

/** What a device is and which messages it understands; an older app says neither. */
export interface Abilities {
  type?: "computer" | "phone";
  /** Names with a version, like `tasks/1`. */
  can?: string[];
}

export interface About extends Abilities {
  /** What the owner calls this computer. */
  name: string;
  system: string;
  /** Of AgentHerd. */
  version: string;
}

export type OutKind = "about" | "joined" | "welcome" | "key" | "left" | "state-wanted";

const OWN_KINDS: Record<OutKind, true> = {
  about: true,
  joined: true,
  welcome: true,
  key: true,
  left: true,
  "state-wanted": true,
};

/** A message of a kind that is not about the devices themselves, like those about tasks. */
export interface DeviceMessage {
  id: string;
  /** The device that signed it. */
  from: string;
  kind: string;
  /** When it was sent, by the sender's clock, in ms. */
  at: number;
  /** As the sender wrote it: check its shape. */
  body: Record<string, unknown>;
}

/** Kept in herd.db: `DeviceStore` in core. */
export interface DeviceStorage {
  link(): HerdLink | undefined;
  setLink(link: HerdLink | undefined): void;
  known(): KnownDevice[];
  putKnown(device: KnownDevice): void;
  dropKnown(id: string): void;
  out(): OutMessage[];
  /** `key` and `welcome` name no key here: those are filled in when they are sent. */
  putOut(message: OutMessage): void;
  dropOut(id: string): void;
  /** @returns false when a message with this id was dealt with before. */
  noteIn(id: string, at: number): boolean;
  /** Forgets ids older than this. */
  dropInBefore(at: number): void;
  transaction(run: () => void): void;
}

export interface DeviceSecrets {
  get(account: string): string | undefined;
  set(account: string, value: string): void;
  delete(account: string): void;
}

interface Secret {
  keys: StoredKeys;
  herdKeys: HerdKey[];
}

export type DevicesProblem =
  | LocalReason
  | "removed"
  | "wrong-password"
  | "too-many-tries"
  | "other-host"
  | "used-twice"
  | "full"
  | "server-error";

export type PairingProblem =
  | "disconnected"
  | "over"
  | "opener-off"
  /** The new device cancelled or lost its connection before it was let in. */
  | "other-left"
  | "bad-answer"
  | "too-many-devices"
  | "too-late"
  | DevicesProblem;

export interface PairingView {
  /** first: this device made the link. second: it was given one. */
  role: "first" | "second";
  /**
   * link: waits for the other device. compare: both show the digits. joining: confirmed, being let
   * in. failed: over, with a problem.
   */
  step: "link" | "compare" | "joining" | "failed";
  link?: string;
  /** When the link stops working, in ms. */
  until?: number;
  digits?: string;
  /** The other device's name. */
  name?: string;
  /** What the other device is; an older app does not say. */
  type?: "computer" | "phone";
  problem?: PairingProblem;
}

export interface DevicesView {
  state: "off" | "connecting" | "online" | "offline";
  problem?: DevicesProblem;
  /** Host name of the sync server. */
  server?: string;
  self: { id?: string; name: string };
  devices: {
    id: string;
    name: string;
    system: string;
    version: string;
    online: boolean;
    seen: number;
  }[];
  pairing?: PairingView;
}

export interface DevicesOptions {
  storage: DeviceStorage;
  secrets: DeviceSecrets;
  about: () => About;
  proxy?: () => ProxyRoutes | undefined;
  /** The view changed. */
  changed: () => void;
  audit: (kind: string, data: Record<string, unknown>) => void;
  /**
   * A message for this device alone, once. Runs in the transaction that notes it: what it saves in
   * the same database is there exactly when the message counts as dealt with. It must not wait.
   */
  message?: (message: DeviceMessage) => void;
  /** What a device said it is and can do, in the same transaction. */
  abilities?: (device: string, abilities: Abilities) => void;
  now?: () => number;
  /** First wait before connecting again; doubles up to a minute (tests make it short). */
  retryMs?: number;
}

const ACCOUNT = "devices";
const RETRY_MAX_MS = 60_000;
const REACH_MS = 20_000;
const DAY_MS = 24 * 60 * 60_000;
/** The server keeps messages for 30 days; anything older is a repeat. */
const TOO_OLD_MS = 40 * DAY_MS;
const NAME_MAX = 60;

type Pairing =
  | {
      role: "first";
      side: FirstSide;
      view: PairingView;
      who?: Introduction;
      /** Id of the new device, once the owner said yes. */
      device?: string;
      admitted?: (device: string) => void;
      timer: NodeJS.Timeout;
    }
  | { role: "second"; view: PairingView; connection?: Connection };

export class DevicesError extends Error {
  readonly problem: PairingProblem | "bad-address" | "bad-link" | "already-linked" | "not-linked";
  constructor(problem: DevicesError["problem"]) {
    super(problem);
    this.problem = problem;
  }
}

export class Devices {
  readonly #o: DevicesOptions;
  readonly #now: () => number;
  readonly #retryMs: number;
  #running = false;
  #secret: Secret | undefined;
  #keys: DeviceKeys | undefined;
  #connection: Connection | undefined;
  #state: DevicesView["state"] = "off";
  #problem: DevicesProblem | undefined;
  readonly #online = new Set<string>();
  /**
   * The devices the server lets in, while connected. It adds and removes only for someone with the
   * password, so what a device says about another one counts only when the server agrees.
   */
  readonly #listed = new Set<string>();
  /** What the server was asked and has not answered, by the id it answers with. */
  readonly #asked = new Map<string, (error?: DevicesError) => void>();
  #retry: NodeJS.Timeout | undefined;
  #failures = 0;
  /** The message the server was given and has not answered yet. */
  #sending: string | undefined;
  #pause: NodeJS.Timeout | undefined;
  #pairing: Pairing | undefined;
  /** Ends the conversation of `#talk`. */
  #endTalk: (() => void) | undefined;
  /** Frames and the owner's requests are handled one after the other. */
  #tail: Promise<unknown> = Promise.resolve();

  constructor(options: DevicesOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#retryMs = options.retryMs ?? 1_000;
  }

  async start(): Promise<void> {
    this.#running = true;
    const stored = this.#o.secrets.get(ACCOUNT);
    if (stored === undefined || this.#o.storage.link() === undefined) return;
    this.#secret = JSON.parse(stored) as Secret;
    this.#keys = await loadKeys(this.#secret.keys);
    this.#o.storage.dropInBefore(this.#now() - TOO_OLD_MS - DAY_MS);
    this.#open();
  }

  async stop(): Promise<void> {
    this.#running = false;
    clearTimeout(this.#retry);
    clearTimeout(this.#pause);
    this.#endPairing();
    this.#endTalk?.();
    this.#answerAll();
    const connection = this.#connection;
    this.#connection = undefined;
    connection?.close();
    await this.#tail.catch(() => {});
  }

  view(): DevicesView {
    const { storage } = this.#o;
    const link = storage.link();
    const problem = link?.removed === true ? "removed" : this.#problem;
    return {
      state: link === undefined ? "off" : this.#state === "off" ? "offline" : this.#state,
      ...(problem === undefined ? {} : { problem }),
      ...(link === undefined ? {} : { server: parseAddress(link.server)?.host ?? link.server }),
      self: {
        ...(this.#keys === undefined ? {} : { id: this.#keys.id }),
        name: this.#about().name,
      },
      devices: storage.known().map((d) => ({
        id: d.id,
        name: d.name,
        system: d.system,
        version: d.version,
        online: this.#online.has(d.id),
        seen: d.seen,
      })),
      ...(this.#pairing === undefined ? {} : { pairing: this.#pairing.view }),
    };
  }

  /** Makes a herd on this server, with this device as its first. */
  setServer(address: string, password: string): Promise<void> {
    return this.#queue(async () => {
      if (this.#o.storage.link() !== undefined) throw new DevicesError("already-linked");
      const server = parseAddress(address);
      if (server === undefined) throw new DevicesError("bad-address");
      const stored = await makeKeys();
      const keys = await loadKeys(stored);
      const herd = randomId();
      await this.#talk(server, herd, async (frame, connection, done) => {
        if (frame.t === "challenge") {
          const text = this.#signIn("create", server, herd, frame, keys.id);
          connection.send({
            t: "create",
            device: keys.id,
            key: keys.public.sign,
            password,
            sig: await keys.sign(text),
          });
        } else if (frame.t === "ready") done();
        else if (frame.t === "refused") done(new DevicesError(problemOf(frame.why)));
      });
      this.#keep({ keys: stored, herdKeys: [await makeHerdKey(1, keys.id)] }, keys);
      this.#o.storage.setLink({ server: formatAddress(server), herd, received: 0 });
      this.#o.audit("devices.herd-made", { server: server.host });
      this.#open();
    });
  }

  /** Makes a link for one new device. The view shows it, then the digits. */
  async startPairing(password: string): Promise<void> {
    const { side, connection, asked } = await this.#queue(async () => {
      const link = this.#o.storage.link();
      if (link === undefined || this.#keys === undefined) throw new DevicesError("not-linked");
      if (this.#state !== "online") throw new DevicesError("disconnected");
      if (this.#o.storage.known().length + 1 >= LIMITS.devices)
        throw new DevicesError("too-many-devices");
      this.#endPairing();
      const { name, system, type } = this.#about();
      const side = await FirstSide.start(link.server, link.herd, {
        ...this.#keys.public,
        name,
        system,
        ...(type === undefined ? {} : { type }),
      });
      const { pairing } = side.link;
      return {
        side,
        connection: this.#connection,
        asked: this.#ask(pairing, { t: "pair-open", pairing, password }),
      };
    });
    await asked;
    await this.#queue(async () => {
      if (this.#connection !== connection) throw new DevicesError("disconnected");
      this.#endPairing();
      const until = this.#now() + LIMITS.pairMs;
      const timer = setTimeout(() => this.#failPairing("too-late"), LIMITS.pairMs);
      timer.unref();
      const view: PairingView = { role: "first", step: "link", link: formatLink(side.link), until };
      this.#pairing = { role: "first", side, view, timer };
      this.#o.changed();
    });
  }

  /**
   * The owner compared the digits on the first device.
   * @param admitted Runs in the transaction that puts the new device on the list.
   */
  confirmPairing(same: boolean, admitted?: (device: string) => void): Promise<void> {
    return this.#queue(async () => {
      const p = this.#pairing;
      if (p?.role !== "first" || p.who === undefined || p.view.step !== "compare")
        throw new DevicesError("over");
      if (!same) {
        this.#o.audit("devices.pairing-refused", { name: p.who.name });
        this.#endPairing();
        this.#o.changed();
        return;
      }
      p.view = { ...p.view, step: "joining" };
      p.device = await deviceIdOf(p.who.sign);
      if (admitted !== undefined) p.admitted = admitted;
      const { pairing } = p.side.link;
      this.#connection?.send({ t: "add", device: p.device, key: p.who.sign, pairing });
      this.#o.changed();
    });
  }

  /** Ends a pairing, or puts away what is left of a failed one. */
  cancelPairing(): Promise<void> {
    return this.#queue(async () => {
      this.#endPairing();
      this.#o.changed();
    });
  }

  /** Joins the herd of the device that made the link; done when that device let this one in. */
  joinPairing(text: string): Promise<void> {
    return this.#queue(async () => {
      if (this.#o.storage.link() !== undefined) throw new DevicesError("already-linked");
      const link = parseLink(text);
      const server = link === undefined ? undefined : parseAddress(link.server);
      if (link === undefined || server === undefined) throw new DevicesError("bad-link");
      this.#endPairing();
      const stored = await makeKeys();
      const keys = await loadKeys(stored);
      const { name, system, type } = this.#about();
      const side = new SecondSide(link, keys, {
        name,
        system,
        ...(type === undefined ? {} : { type }),
      });
      const p: Extract<Pairing, { role: "second" }> = {
        role: "second",
        view: { role: "second", step: "link" },
      };
      this.#pairing = p;
      this.#o.changed();
      let first: Introduction | undefined;

      const on = async (frame: ServerFrame): Promise<void> => {
        if (this.#pairing !== p) return;
        switch (frame.t) {
          case "challenge":
            p.connection?.send({ t: "pair", pairing: link.pairing, body: await side.hello() });
            return;
          case "pair-more": {
            if (first !== undefined) return;
            const { who, digits, reply } = await side.finish(frame.body);
            first = who;
            p.connection?.send({ t: "pair-more", pairing: link.pairing, body: reply });
            p.view = { role: "second", step: "compare", digits, name: who.name };
            this.#o.changed();
            return;
          }
          case "added":
            if (frame.device !== keys.id || first === undefined) return;
            await this.#joined(server, link.herd, { stored, keys }, first);
            return;
          case "refused":
            this.#failPairing(frame.why === "opener-off" ? "opener-off" : "over");
            return;
        }
      };
      p.connection = connect(
        server,
        link.herd,
        {
          frame: (frame) =>
            void this.#queue(() =>
              on(frame).catch(() => {
                if (this.#pairing === p) this.#failPairing("bad-answer");
              }),
            ),
          closed: ({ code, reason }) =>
            void this.#queue(async () => {
              if (this.#pairing !== p || p.view.step === "failed") return;
              this.#failPairing(reason ?? (code === CLOSE.pairingOver ? "over" : "disconnected"));
            }),
        },
        this.#connectOptions(),
      );
    });
  }

  /**
   * Removes a device. Only that one is cut off: the others get a new herd key by themselves, stay
   * connected and pair with nobody again.
   */
  async remove(id: string, password: string): Promise<void> {
    const { asked } = await this.#queue(async () => {
      const { storage } = this.#o;
      const link = storage.link();
      if (link === undefined || !storage.known().some((d) => d.id === id)) return {};
      if (this.#state !== "online") throw new DevicesError("disconnected");
      // Saved first: when the server's answer is lost, the next sign-in shows what it did.
      storage.setLink({ ...link, removing: id });
      return { asked: this.#ask(id, { t: "revoke", device: id, password }) };
    });
    await asked;
  }

  /** This device leaves; the others remove it when they hear of it. */
  leave(): Promise<void> {
    return this.#queue(async () => {
      const { storage } = this.#o;
      const keys = this.#keys;
      this.#endPairing();
      if (keys !== undefined && this.#state === "online" && this.#connection !== undefined) {
        const id = randomId();
        const body = await this.#seal({ id, kind: "left", body: {} });
        if (body !== undefined && storage.known().length > 0)
          this.#connection.send({ t: "send", id, body });
        this.#connection.send({ t: "revoke", device: keys.id });
      }
      const connection = this.#connection;
      this.#connection = undefined;
      clearTimeout(this.#retry);
      // The last words need a moment on the wire.
      setTimeout(() => connection?.close(), 500).unref();
      storage.transaction(() => {
        for (const d of storage.known()) storage.dropKnown(d.id);
        for (const m of storage.out()) storage.dropOut(m.id);
        storage.setLink(undefined);
      });
      this.#o.secrets.delete(ACCOUNT);
      this.#secret = undefined;
      this.#keys = undefined;
      this.#online.clear();
      this.#listed.clear();
      this.#answerAll();
      this.#state = "off";
      this.#problem = undefined;
      this.#o.audit("devices.left", {});
      this.#o.changed();
    });
  }

  /**
   * Sends one device a message, now or when it can; only that device can read it.
   * @param replaces Messages to it that still wait here and that this one makes useless.
   * @returns false for a device that is not on the list.
   */
  send(
    to: string,
    kind: string,
    body: Record<string, unknown>,
    replaces?: (old: OutMessage) => boolean,
  ): boolean {
    if (Object.hasOwn(OWN_KINDS, kind))
      throw new Error(`${kind} is a message of the devices themselves`);
    const { storage } = this.#o;
    if (!storage.known().some((d) => d.id === to)) return false;
    if (replaces !== undefined)
      for (const old of storage.out())
        if (old.to === to && old.kind === kind && old.id !== this.#sending && replaces(old))
          storage.dropOut(old.id);
    storage.putOut({ id: randomId(), to, kind, body });
    this.#flush();
    return true;
  }

  /** Tells the others when this device's name, system or version changed. */
  aboutChanged(): void {
    void this.#queue(async () => {
      this.#tellAbout();
      this.#flush();
      this.#o.changed();
    });
  }

  #queue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(run);
    this.#tail = result.catch(() => {});
    return result;
  }

  /** Sends a frame the server answers by name. @returns Settles with the answer. */
  #ask(id: string, frame: DeviceFrame): Promise<void> {
    this.#answer(id, new DevicesError("disconnected"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#answer(id, new DevicesError("silent")), REACH_MS);
      this.#asked.set(id, (error) => {
        clearTimeout(timer);
        this.#asked.delete(id);
        if (error === undefined) resolve();
        else reject(error);
      });
      this.#connection?.send(frame);
    });
  }

  #answer(id: string, error?: DevicesError): void {
    this.#asked.get(id)?.(error);
  }

  #answerAll(): void {
    for (const settle of [...this.#asked.values()]) settle(new DevicesError("disconnected"));
  }

  #about(): About {
    const about = this.#o.about();
    return { ...about, name: about.name.trim().slice(0, NAME_MAX) || "AgentHerd" };
  }

  #connectOptions(): { proxy?: ProxyRoutes } {
    const proxy = this.#o.proxy?.();
    return proxy === undefined ? {} : { proxy };
  }

  #keep(secret: Secret, keys: DeviceKeys): void {
    this.#o.secrets.set(ACCOUNT, JSON.stringify(secret));
    this.#secret = secret;
    this.#keys = keys;
  }

  /** @returns The text to sign. The server must see the host this device dialed. */
  #signIn(
    kind: "hello" | "create",
    server: ServerAddress,
    herd: string,
    frame: Extract<ServerFrame, { t: "challenge" }>,
    device: string,
  ): string {
    if (frame.server !== server.host) throw new DevicesError("other-host");
    return signInText(kind, herd, server.host, frame.nonce, device);
  }

  /** One short conversation on a connection of its own. */
  #talk(
    server: ServerAddress,
    herd: string,
    on: (
      frame: ServerFrame,
      connection: Connection,
      done: (error?: Error) => void,
    ) => Promise<void>,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let over = false;
      const done = (error?: Error): void => {
        if (over) return;
        over = true;
        this.#endTalk = undefined;
        clearTimeout(timer);
        connection.close();
        if (error === undefined) resolve();
        else reject(error);
      };
      const timer = setTimeout(() => done(new DevicesError("unreachable")), REACH_MS);
      const connection = connect(
        server,
        herd,
        {
          frame: (frame) => {
            on(frame, connection, done).catch((error: Error) => done(error));
          },
          closed: ({ reason }) => done(new DevicesError(reason ?? "server-error")),
        },
        this.#connectOptions(),
      );
      this.#endTalk = () => done(new DevicesError("disconnected"));
    });
  }

  // --- The connection of a member ---

  #open(): void {
    const link = this.#o.storage.link();
    const server = link === undefined ? undefined : parseAddress(link.server);
    if (!this.#running || link === undefined || link.removed === true || server === undefined)
      return;
    clearTimeout(this.#retry);
    this.#state = "connecting";
    this.#o.changed();
    const connection = connect(
      server,
      link.herd,
      {
        frame: (frame) =>
          void this.#queue(async () => {
            if (this.#connection !== connection) return;
            try {
              await this.#onFrame(connection, server, link.herd, frame);
            } catch (error) {
              this.#problem = error instanceof DevicesError ? "other-host" : "server-error";
              this.#o.audit("devices.frame-failed", { frame: frame.t });
              connection.close();
            }
          }),
        closed: (end) =>
          void this.#queue(async () => {
            if (this.#connection === connection) this.#onClosed(end);
          }),
      },
      this.#connectOptions(),
    );
    this.#connection = connection;
  }

  #onClosed({ code, reason }: { code: number; reason?: LocalReason }): void {
    this.#connection = undefined;
    this.#sending = undefined;
    this.#online.clear();
    this.#listed.clear();
    this.#answerAll();
    this.#state = "offline";
    if (reason !== undefined) this.#problem = reason;
    if (code === CLOSE.revoked) this.#wasRemoved();
    if (code === CLOSE.replaced) this.#problem = "used-twice";
    if (this.#pairing?.role === "first") this.#failPairing("disconnected");
    this.#o.changed();
    if (!this.#running || this.#o.storage.link()?.removed === true) return;
    // The same keys on two computers would throw each other out without end.
    const wait =
      code === CLOSE.replaced
        ? RETRY_MAX_MS
        : Math.min(this.#retryMs * 2 ** this.#failures, RETRY_MAX_MS);
    this.#failures++;
    this.#retry = setTimeout(() => void this.#queue(async () => this.#open()), wait);
    this.#retry.unref();
  }

  /** The keys stay: a server that lies about it must not be able to delete them. */
  #wasRemoved(): void {
    const link = this.#o.storage.link();
    if (link === undefined) return;
    this.#o.storage.setLink({ ...link, removed: true });
    this.#o.audit("devices.was-removed", {});
  }

  async #onFrame(
    connection: Connection,
    server: ServerAddress,
    herd: string,
    f: ServerFrame,
  ): Promise<void> {
    const { storage } = this.#o;
    const keys = this.#keys;
    const link = storage.link();
    if (keys === undefined || link === undefined) return;
    switch (f.t) {
      case "challenge": {
        const sig = await keys.sign(this.#signIn("hello", server, herd, f, keys.id));
        connection.send({ t: "hello", device: keys.id, sig, after: link.received });
        return;
      }
      case "ready":
        await this.#onReady(connection, link, f);
        return;
      case "here":
        this.#onPresence(f);
        this.#o.changed();
        return;
      case "message":
        await this.#onMessage(link, f);
        connection.send({ t: "ack", seq: f.seq });
        this.#flush();
        return;
      case "stored":
        storage.dropOut(f.id);
        if (this.#sending === f.id) this.#sending = undefined;
        this.#flush();
        return;
      case "revoked":
        this.#listed.delete(f.device);
        this.#online.delete(f.device);
        if (link.removing === f.device) await this.#finishRemoving(link, f.device);
        this.#o.changed();
        return;
      case "pair-opened":
        this.#answer(f.pairing);
        return;
      case "refused":
        this.#onRefused(connection, f);
        return;
      case "added":
        this.#listed.add(f.device);
        this.#onAdded(f.device);
        return;
      case "pair":
      case "pair-more":
        await this.#onPairing(connection, f);
        return;
    }
  }

  async #onReady(
    connection: Connection,
    link: HerdLink,
    f: Extract<ServerFrame, { t: "ready" }>,
  ): Promise<void> {
    const { storage } = this.#o;
    this.#state = "online";
    this.#problem = undefined;
    this.#failures = 0;
    this.#sending = undefined;
    this.#online.clear();
    this.#listed.clear();
    for (const d of f.devices) {
      this.#listed.add(d.device);
      this.#onPresence(d);
    }
    storage.transaction(() => {
      // A server restored from a copy counts from an older number.
      const received = Math.min(link.received, f.last);
      if (received !== link.received) storage.setLink({ ...link, received });
      // Away for longer than the server keeps messages: keys and devices may be among the lost.
      if (f.gap)
        for (const d of storage.known())
          storage.putOut({ id: randomId(), to: d.id, kind: "state-wanted", body: {} });
    });
    if (f.gap) connection.send({ t: "ack", seq: storage.link()?.received ?? 0 });
    const now = storage.link();
    if (now?.removing !== undefined) {
      if (this.#listed.has(now.removing)) this.#dropRemoving(now);
      else await this.#finishRemoving(now, now.removing);
    }
    this.#tellAbout();
    this.#flush();
    this.#o.changed();
  }

  #onPresence(d: DevicePresence): void {
    const known = this.#o.storage.known().find((k) => k.id === d.device);
    if (known === undefined) return;
    if (d.on) this.#online.add(d.device);
    else this.#online.delete(d.device);
    if (d.seen > known.seen) this.#o.storage.putKnown({ ...known, seen: d.seen });
  }

  #onRefused(connection: Connection, f: Extract<ServerFrame, { t: "refused" }>): void {
    const { storage } = this.#o;
    if (f.id === undefined) {
      if (f.why === "not-known") this.#wasRemoved();
      return;
    }
    if (this.#asked.has(f.id)) {
      const link = storage.link();
      if (link?.removing === f.id) this.#dropRemoving(link);
      this.#answer(f.id, new DevicesError(problemOf(f.why)));
      return;
    }
    const p = this.#pairing;
    if (p?.role === "first" && p.view.step !== "failed" && p.side.link.pairing === f.id) {
      this.#failPairing("other-left");
      return;
    }
    if (p?.role === "first" && p.view.step === "joining" && p.device === f.id) {
      this.#failPairing(f.why === "too-many-devices" ? "too-many-devices" : "over");
      return;
    }
    if (this.#sending !== f.id) return;
    this.#sending = undefined;
    const waits: Partial<Record<RefusedWhy, number>> = { "too-fast": 1_100, full: RETRY_MAX_MS };
    const wait = waits[f.why];
    if (wait === undefined) {
      // It can never be delivered: the device is gone, or the message is too big.
      this.#o.audit("devices.not-delivered", { id: f.id, why: f.why });
      storage.dropOut(f.id);
      this.#flush();
      return;
    }
    if (f.why === "full") this.#problem = "full";
    clearTimeout(this.#pause);
    this.#pause = setTimeout(
      () =>
        void this.#queue(async () => {
          this.#pause = undefined;
          if (this.#connection === connection) this.#flush();
        }),
      wait,
    );
    this.#pause.unref();
  }

  // --- Messages ---

  /** Gives the server the oldest message it has not got, one at a time, so the order holds. */
  #flush(): void {
    const connection = this.#connection;
    if (connection === undefined || this.#state !== "online") return;
    if (this.#sending !== undefined || this.#pause !== undefined) return;
    const next = this.#o.storage.out()[0];
    if (next === undefined) return;
    // A new device has no herd key until its welcome arrives; what it says to all waits for that.
    if (next.to === undefined && currentKey(this.#secret?.herdKeys ?? []) === undefined) return;
    this.#sending = next.id;
    void this.#queue(async () => {
      if (this.#connection !== connection || this.#sending !== next.id) return;
      const body = await this.#seal(next);
      if (body === undefined) {
        // For a device that was removed meanwhile.
        this.#o.storage.dropOut(next.id);
        this.#sending = undefined;
        this.#flush();
        return;
      }
      connection.send({
        t: "send",
        id: next.id,
        body,
        ...(next.to === undefined ? {} : { to: next.to }),
      });
    });
  }

  async #seal(m: OutMessage): Promise<string | undefined> {
    const link = this.#o.storage.link();
    const [keys, secret] = [this.#keys, this.#secret];
    if (link === undefined || keys === undefined || secret === undefined) return undefined;
    const header = {
      herd: link.herd,
      id: m.id,
      from: keys.id,
      ...(m.to === undefined ? {} : { to: m.to }),
    };
    const text = (body: Record<string, unknown>): string =>
      JSON.stringify({ kind: m.kind, at: this.#now(), body });
    if (m.to === undefined) {
      const herdKey = currentKey(secret.herdKeys);
      return herdKey === undefined ? undefined : encrypt(text(m.body), header, keys, { herdKey });
    }
    const receiver = this.#o.storage.known().find((d) => d.id === m.to);
    if (receiver === undefined) return undefined;
    // Herd keys go only to one device, and are read from the secrets at the last moment.
    const body =
      m.kind !== "welcome" && m.kind !== "key"
        ? m.body
        : m.kind === "welcome"
          ? {
              herdKeys: secret.herdKeys,
              devices: [
                { id: keys.id, ...keys.public, ...this.#about(), seen: 0 },
                ...this.#o.storage.known().filter((d) => d.id !== m.to),
              ],
            }
          : { ...m.body, herdKeys: secret.herdKeys };
    return encrypt(text(body), header, keys, { sealTo: receiver.seal });
  }

  /** Deals with a message and saves its number with whatever it changed. */
  async #onMessage(link: HerdLink, f: Extract<ServerFrame, { t: "message" }>): Promise<void> {
    const { storage } = this.#o;
    const [keys, secret] = [this.#keys, this.#secret];
    if (f.seq <= link.received || keys === undefined || secret === undefined) return;
    const skip = (why: string): void => {
      this.#o.audit("devices.unreadable", { from: f.from, why });
      storage.setLink({ ...link, received: f.seq });
    };
    const sender = storage.known().find((d) => d.id === f.from);
    if (sender === undefined) return skip("not-on-the-list");
    const header = { herd: link.herd, id: f.id, from: f.from };
    // The server does not say whether a message was for this device alone; the signature does.
    let read = await decrypt(f.body, header, sender.sign, keys, secret.herdKeys);
    if ("unreadable" in read && read.unreadable === "bad-signature")
      read = await decrypt(f.body, { ...header, to: keys.id }, sender.sign, keys, secret.herdKeys);
    if ("unreadable" in read) {
      skip(read.unreadable);
      // Its key is on the way or was lost: the sender gives it again.
      if (read.unreadable === "unknown-key")
        storage.putOut({ id: randomId(), to: f.from, kind: "state-wanted", body: { key: true } });
      return;
    }
    let message: { kind?: unknown; at?: unknown; body?: unknown };
    try {
      message = JSON.parse(read.text) as typeof message;
    } catch {
      return skip("not-json");
    }
    const { kind, at } = message;
    const body = (message.body ?? {}) as Record<string, unknown>;
    if (typeof at !== "number" || this.#now() - at > TOO_OLD_MS) return skip("too-old");

    // Keys are saved first: after a crash the message comes again and finds them there.
    if ((kind === "key" || kind === "welcome") && read.sealed) await this.#takeKeys(body.herdKeys);
    let gone: string | undefined;
    let removed: string | undefined;
    storage.transaction(() => {
      storage.setLink({ ...link, received: f.seq });
      if (!storage.noteIn(f.id, at)) return;
      if (kind === "about") {
        storage.putKnown({ ...sender, ...aboutOf(body, sender) });
        this.#o.abilities?.(sender.id, abilitiesOf(body));
      }
      // One that was for every device is not taken: each may be allowed something else.
      if (read.sealed && typeof kind === "string" && !Object.hasOwn(OWN_KINDS, kind))
        this.#o.message?.({ id: f.id, from: sender.id, kind, at, body });
      if (kind === "joined") this.#learn([body.device]);
      if (kind === "welcome" && read.sealed) this.#learn(body.devices);
      if (kind === "key" && read.sealed && storage.known().some((d) => d.id === body.removed)) {
        // Removing takes the password, so the server knows of it. Otherwise it is only a claim.
        if (this.#listed.has(String(body.removed)))
          this.#o.audit("devices.removal-doubted", { from: f.from, device: body.removed });
        else {
          removed = String(body.removed);
          storage.dropKnown(removed);
        }
      }
      if (kind === "left") gone = sender.id;
      if (kind === "state-wanted") {
        if (body.key === true)
          storage.putOut({ id: randomId(), to: sender.id, kind: "key", body: {} });
        else {
          storage.putOut({ id: randomId(), to: sender.id, kind: "welcome", body: {} });
          storage.putOut({ id: randomId(), to: sender.id, kind: "about", body: this.#aboutBody() });
        }
      }
    });
    if (gone !== undefined) {
      // One of those who stay makes the next key; all of them know which one.
      const stay = storage.known().filter((d) => d.id !== gone);
      const makes = stay.every((d) => keys.id < d.id);
      if (makes) await this.#changeKey(gone);
      else storage.dropKnown(gone);
    }
    if (removed !== undefined) await this.#checkNewest(removed, body.herdKeys);
    this.#o.changed();
  }

  /** Adds devices another one vouches for, when the server let them in too. */
  #learn(devices: unknown): void {
    if (!Array.isArray(devices)) return;
    const { storage } = this.#o;
    const known = new Set([this.#keys?.id, ...storage.known().map((d) => d.id)]);
    for (const value of devices as Record<string, unknown>[]) {
      const { id, sign, seal } = value;
      if (typeof id !== "string" || typeof sign !== "string" || typeof seal !== "string") continue;
      if (known.has(id) || !this.#listed.has(id)) continue;
      storage.putKnown({
        id,
        sign,
        seal,
        ...aboutOf(value, { name: id.slice(0, 6), system: "", version: "" }),
        seen: 0,
      });
      this.#o.abilities?.(id, abilitiesOf(value));
      // It has not heard what this one said to all before it came.
      storage.putOut({ id: randomId(), to: id, kind: "about", body: this.#aboutBody() });
    }
  }

  async #takeKeys(value: unknown): Promise<void> {
    const [secret, keys] = [this.#secret, this.#keys];
    if (!Array.isArray(value) || secret === undefined || keys === undefined) return;
    const herdKeys = [...secret.herdKeys];
    for (const k of value as Partial<HerdKey>[]) {
      if (typeof k.key !== "string" || typeof k.maker !== "string") continue;
      if (!isVersion(k.version) || herdKeys.some((h) => h.id === k.id)) continue;
      const id = await herdKeyId(k.key);
      if (id === k.id) herdKeys.push({ id, key: k.key, version: k.version, maker: k.maker });
    }
    if (herdKeys.length > secret.herdKeys.length) this.#keep({ ...secret, herdKeys }, keys);
  }

  /** The next herd key, for everyone but one device, which is forgotten. */
  async #changeKey(without: string): Promise<void> {
    const { storage } = this.#o;
    const [secret, keys] = [this.#secret, this.#keys];
    if (secret === undefined || keys === undefined) return;
    const version = (currentKey(secret.herdKeys)?.version ?? 0) + 1;
    const next = await makeHerdKey(version, keys.id);
    this.#keep({ ...secret, herdKeys: [...secret.herdKeys, next] }, keys);
    storage.transaction(() => {
      storage.dropKnown(without);
      this.#online.delete(without);
      for (const d of storage.known())
        storage.putOut({ id: randomId(), to: d.id, kind: "key", body: { removed: without } });
    });
  }

  /**
   * After a removal the key that came with it has to be the newest one. Another as new may be known to
   * a removed device: two were removed at the same moment, or that device handed out a key of its own
   * before. Then this device makes the next key, which none of the removed ever got.
   */
  async #checkNewest(removed: string, came: unknown): Promise<void> {
    const ids = Array.isArray(came) ? came.map((k: Partial<HerdKey>) => k.id) : [];
    const keys = this.#secret?.herdKeys ?? [];
    const newest = currentKey(keys.filter((k) => ids.includes(k.id)));
    if (newest === undefined || !keys.some((k) => k !== newest && k.version >= newest.version))
      return;
    await this.#changeKey(removed);
    this.#flush();
  }

  /** The server cut the device off: now the others get the next key. */
  async #finishRemoving(link: HerdLink, id: string): Promise<void> {
    const name = this.#o.storage.known().find((d) => d.id === id)?.name ?? "";
    await this.#changeKey(id);
    this.#dropRemoving(link);
    this.#o.audit("devices.removed", { device: id, name });
    this.#answer(id);
    this.#flush();
  }

  #dropRemoving(link: HerdLink): void {
    const { removing: _, ...rest } = link;
    this.#o.storage.setLink(rest);
  }

  #aboutBody(): Record<string, unknown> {
    return { ...this.#about() };
  }

  #tellAbout(): void {
    const { storage } = this.#o;
    const link = storage.link();
    const told = JSON.stringify(this.#aboutBody());
    if (link === undefined || link.told === told || storage.known().length === 0) return;
    storage.transaction(() => {
      storage.putOut({ id: randomId(), kind: "about", body: this.#aboutBody() });
      storage.setLink({ ...link, told });
    });
  }

  // --- Pairing ---

  #onAdded(device: string): void {
    const p = this.#pairing;
    if (p?.role !== "first" || p.who === undefined || p.view.step !== "joining") return;
    if (p.device === device) this.#letIn(device, p.who, p.admitted);
  }

  async #onPairing(
    connection: Connection,
    f: Extract<ServerFrame, { t: "pair" | "pair-more" }>,
  ): Promise<void> {
    const p = this.#pairing;
    if (p?.role !== "first" || p.view.step === "failed") return;
    const { pairing } = p.side.link;
    if (f.pairing !== pairing) return;
    try {
      if (f.t === "pair") {
        connection.send({ t: "pair-more", pairing, body: await p.side.hear(f.body) });
        return;
      }
      if (p.view.step !== "link") return;
      const { who, digits } = await p.side.finish(f.body);
      p.who = who;
      p.view = {
        role: "first",
        step: "compare",
        digits,
        name: who.name,
        ...(who.type === undefined ? {} : { type: who.type }),
      };
      this.#o.changed();
    } catch {
      this.#failPairing("bad-answer");
    }
  }

  #letIn(id: string, who: Introduction, admitted?: (device: string) => void): void {
    const { storage } = this.#o;
    const device: KnownDevice = { id, ...who, version: "", seen: 0 };
    storage.transaction(() => {
      const others = storage.known();
      storage.putKnown(device);
      this.#o.abilities?.(id, abilitiesOf({ type: who.type }));
      admitted?.(id);
      storage.putOut({ id: randomId(), to: id, kind: "welcome", body: {} });
      storage.putOut({ id: randomId(), to: id, kind: "about", body: this.#aboutBody() });
      if (others.length > 0) storage.putOut({ id: randomId(), kind: "joined", body: { device } });
    });
    this.#o.audit("devices.paired", { device: id, name: who.name });
    this.#dropPairing();
    this.#flush();
    this.#o.changed();
  }

  /** The new device was let in: it keeps everything and signs in. */
  async #joined(
    server: ServerAddress,
    herd: string,
    own: { stored: StoredKeys; keys: DeviceKeys },
    first: Introduction,
  ): Promise<void> {
    const { storage } = this.#o;
    this.#keep({ keys: own.stored, herdKeys: [] }, own.keys);
    const id = await deviceIdOf(first.sign);
    storage.transaction(() => {
      storage.putKnown({ id, ...first, version: "", seen: this.#now() });
      storage.setLink({ server: formatAddress(server), herd, received: 0 });
    });
    this.#o.audit("devices.joined", { device: id, name: first.name });
    this.#dropPairing();
    this.#open();
  }

  #failPairing(problem: PairingProblem): void {
    const p = this.#pairing;
    if (p === undefined) return;
    const { role } = p.view;
    this.#closePairing(p);
    p.view = { role, step: "failed", problem };
    this.#o.changed();
  }

  #endPairing(): void {
    if (this.#pairing !== undefined && this.#pairing.view.step !== "failed")
      this.#closePairing(this.#pairing);
    this.#pairing = undefined;
  }

  #dropPairing(): void {
    const p = this.#pairing;
    if (p?.role === "first") clearTimeout(p.timer);
    this.#pairing = undefined;
    if (p?.role === "second") p.connection?.close();
  }

  #closePairing(p: Pairing): void {
    if (p.role === "second") {
      p.connection?.close();
      return;
    }
    clearTimeout(p.timer);
    this.#connection?.send({ t: "pair-close", pairing: p.side.link.pairing });
  }
}

function problemOf(why: RefusedWhy): "wrong-password" | "too-many-tries" | "server-error" {
  return why === "wrong-password" || why === "too-many-tries" ? why : "server-error";
}

/** Also keeps room above: each change of the key adds one. */
function isVersion(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0 && Number(value) < 2 ** 40;
}

/** The owner-visible part of what a device says about itself, cut to a sane length. */
function aboutOf(value: Record<string, unknown>, before: About): Omit<About, keyof Abilities> {
  const text = (name: "name" | "system" | "version"): string => {
    const v = value[name];
    return typeof v === "string" && v !== "" ? v.slice(0, NAME_MAX) : before[name];
  };
  return { name: text("name"), system: text("system"), version: text("version") };
}

function abilitiesOf(value: Record<string, unknown>): Abilities {
  const { type, can } = value;
  return {
    ...(type === "computer" || type === "phone" ? { type } : {}),
    can: Array.isArray(can)
      ? can.filter((c): c is string => typeof c === "string" && c.length <= NAME_MAX).slice(0, 20)
      : [],
  };
}

/** Storage that forgets, for tests and for a device without a herd.db. */
export function memoryStorage(): DeviceStorage {
  let link: HerdLink | undefined;
  const known = new Map<string, KnownDevice>();
  const out: OutMessage[] = [];
  const seen = new Map<string, number>();
  return {
    link: () => link,
    setLink: (next) => {
      link = next;
    },
    known: () => [...known.values()],
    putKnown: (d) => void known.set(d.id, d),
    dropKnown: (id) => void known.delete(id),
    out: () => [...out],
    putOut: (m) => void out.push(m),
    dropOut: (id) => {
      const at = out.findIndex((m) => m.id === id);
      if (at >= 0) out.splice(at, 1);
    },
    noteIn: (id, at) => {
      if (seen.has(id)) return false;
      seen.set(id, at);
      return true;
    },
    dropInBefore: (at) => {
      for (const [id, when] of seen) if (when < at) seen.delete(id);
    },
    transaction: (run) => run(),
  };
}
