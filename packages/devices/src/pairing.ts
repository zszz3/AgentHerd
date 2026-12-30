// Pairing (plan 024, §Keys): the link, and what the two devices say to each other through the
// server's pairing slot until both show the same six digits.
//
// The digits have to stand against someone who has the link and runs the server. Such a person can
// answer in place of the new device, and could try keys until the digits agree. So both sides add a
// random number, and the new device commits to its own before it sees the other one:
//
//   new device → first: its keys, its name, hash(random N)
//   first → new device: its keys, its name, random F
//   new device → first: random N
//   digits = hash(everything above)
//
// Whoever sits in the middle has fixed their side before they learn what the digits depend on.

import { randomId, sha256 } from "@agentherd/sync-server/protocol";
import {
  type DeviceKeys,
  makeSealPair,
  openSealed,
  type PublicKeys,
  type StoredPair,
  seal,
} from "./crypto.ts";

export interface PairingLink {
  /** The sync server's address, with `#cert=` when it has a certificate of its own. */
  server: string;
  herd: string;
  /** The slot at the server. */
  pairing: string;
  /** 32 random bytes only this link has. */
  secret: string;
  /** One-time X25519 key of the first device. */
  key: string;
}

/** What each side tells about itself. */
export interface Introduction extends PublicKeys {
  name: string;
  system: string;
  /** Not in the digits: an older app does not know it, and it only presets the owner's switch. */
  type?: "computer" | "phone";
}

const PREFIX = "agentherd://pair?";
const FIELDS = { h: 22, p: 22, s: 43, k: 43 } as const;

export function formatLink(link: PairingLink): string {
  const query = new URLSearchParams({
    v: "1",
    h: link.herd,
    p: link.pairing,
    s: link.secret,
    k: link.key,
    a: link.server,
  });
  return `${PREFIX}${query}`;
}

/** @returns The link, or undefined when the text is not a whole one. */
export function parseLink(text: string): PairingLink | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith(PREFIX)) return undefined;
  const query = new URLSearchParams(trimmed.slice(PREFIX.length));
  if (query.get("v") !== "1") return undefined;
  const field = (name: keyof typeof FIELDS): string | undefined => {
    const value = query.get(name) ?? "";
    return value.length === FIELDS[name] && /^[A-Za-z0-9_-]+$/.test(value) ? value : undefined;
  };
  const [herd, pairing, secret, key] = [field("h"), field("p"), field("s"), field("k")];
  const server = query.get("a") ?? "";
  if (herd === undefined || pairing === undefined || secret === undefined || key === undefined)
    return undefined;
  if (!URL.canParse(server)) return undefined;
  return { server, herd, pairing, secret, key };
}

const hashOf = (...parts: string[]): Promise<string> =>
  sha256(new TextEncoder().encode(JSON.stringify(parts)));

/** What a side sends before it may show its random number. */
export const commitTo = (random: string): Promise<string> => hashOf("commit", random);

/** Six digits for the owner to compare. */
export async function sixDigits(...parts: string[]): Promise<string> {
  // The first 48 bits of the hash: the remainder is as good as even over a million.
  const bits = Buffer.from(await hashOf(...parts), "base64url").readUIntBE(0, 6);
  return String(bits % 1_000_000).padStart(6, "0");
}

function digits(
  link: PairingLink,
  first: Introduction,
  second: Introduction,
  randomFirst: string,
  randomSecond: string,
): Promise<string> {
  const about = (i: Introduction): string[] => [i.sign, i.seal, i.name, i.system];
  return sixDigits(
    "agentherd-digits/1",
    link.herd,
    link.pairing,
    link.key,
    ...about(first),
    ...about(second),
    randomFirst,
    randomSecond,
  );
}

function introduction(value: Record<string, unknown>): Introduction {
  const text = (name: string, max: number): string => {
    const v = value[name];
    if (typeof v !== "string" || v === "" || v.length > max) throw new Error(`bad ${name}`);
    return v;
  };
  const key = (name: string): string => {
    const v = text(name, 43);
    if (!/^[A-Za-z0-9_-]{43}$/.test(v)) throw new Error(`bad ${name}`);
    return v;
  };
  return {
    sign: key("sign"),
    seal: key("seal"),
    name: text("name", 60),
    system: text("system", 60),
    ...(value.type === "computer" || value.type === "phone" ? { type: value.type } : {}),
  };
}

const context = (link: PairingLink, step: string): string =>
  ["agentherd-pairing/1", link.herd, link.pairing, step].join("\n");

const parse = (text: string): Record<string, unknown> =>
  JSON.parse(text) as Record<string, unknown>;

/** The device that made the link. */
export class FirstSide {
  readonly link: PairingLink;
  readonly #once: StoredPair;
  readonly #self: Introduction;
  readonly #random = randomId(32);
  #second: { who: Introduction; commit: string } | undefined;

  private constructor(link: PairingLink, once: StoredPair, self: Introduction) {
    this.link = link;
    this.#once = once;
    this.#self = self;
  }

  static async start(server: string, herd: string, self: Introduction): Promise<FirstSide> {
    const once = await makeSealPair();
    const link = { server, herd, pairing: randomId(), secret: randomId(32), key: once.x };
    return new FirstSide(link, once, self);
  }

  /** Takes the new device's first words. @returns What to answer. Throws when they are not for this link. */
  async hear(body: string): Promise<string> {
    if (this.#second !== undefined) throw new Error("already answered");
    const said = parse(
      await openSealed(this.#once, body, context(this.link, "hello"), this.link.secret),
    );
    if (typeof said.commit !== "string") throw new Error("bad commit");
    const who = introduction(said);
    this.#second = { who, commit: said.commit };
    const answer = JSON.stringify({ ...this.#self, random: this.#random });
    return seal(who.seal, answer, context(this.link, "answer"), this.link.secret);
  }

  /** Takes its random number. @returns Who it is and the digits to compare. */
  async finish(body: string): Promise<{ who: Introduction; digits: string }> {
    if (this.#second === undefined) throw new Error("nobody answered yet");
    const { random } = parse(
      await openSealed(this.#once, body, context(this.link, "random"), this.link.secret),
    );
    const { who, commit } = this.#second;
    if (typeof random !== "string" || (await commitTo(random)) !== commit)
      throw new Error("the number is not the promised one");
    return { who, digits: await digits(this.link, this.#self, who, this.#random, random) };
  }
}

/** The new device, which was given the link. */
export class SecondSide {
  readonly link: PairingLink;
  readonly #keys: DeviceKeys;
  readonly #self: Introduction;
  readonly #random = randomId(32);

  constructor(
    link: PairingLink,
    keys: DeviceKeys,
    about: Pick<Introduction, "name" | "system" | "type">,
  ) {
    this.link = link;
    this.#keys = keys;
    this.#self = { ...keys.public, ...about };
  }

  async hello(): Promise<string> {
    const text = JSON.stringify({ ...this.#self, commit: await commitTo(this.#random) });
    return seal(this.link.key, text, context(this.link, "hello"), this.link.secret);
  }

  /** Takes the first device's answer. @returns Who it is, the digits, and what to send back. */
  async finish(body: string): Promise<{ who: Introduction; digits: string; reply: string }> {
    const said = parse(await this.#keys.open(body, context(this.link, "answer"), this.link.secret));
    if (typeof said.random !== "string") throw new Error("bad random");
    const who = introduction(said);
    return {
      who,
      digits: await digits(this.link, who, this.#self, said.random, this.#random),
      reply: await seal(
        this.link.key,
        JSON.stringify({ random: this.#random }),
        context(this.link, "random"),
        this.link.secret,
      ),
    };
  }
}
