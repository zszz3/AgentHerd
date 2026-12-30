// Sensitive approvals signed on the phone (ADR 0138): the text that is signed, the digits that make
// the computer trust the phone's approval key, and the check of a signature. Pure functions. The
// phone builds the same texts in Kotlin; test/approval-examples.json holds examples for both.

import { fromBase64url, sha256 } from "@agentherd/sync-server/protocol";
import { sixDigits } from "./pairing.ts";

/** One approval the computer offers to one phone, once. */
export interface ApprovalRequest {
  herd: string;
  /** Device ids. */
  computer: string;
  phone: string;
  item: string;
  /** Random, made by the computer for this one try. */
  request: string;
  /** The end of its time on the computer's clock, in ms. */
  until: number;
}

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

/**
 * What the phone signs to allow a request.
 * @param text All the owner sees on the card.
 * @throws Error when an id could be read as two.
 */
export async function approvalText(r: ApprovalRequest, text: string): Promise<string> {
  const fields = [r.herd, r.computer, r.phone, r.item, r.request, String(r.until)];
  if (fields.some((f) => !/^[A-Za-z0-9_-]+$/.test(f))) throw new Error("bad approval request");
  return ["agentherd-approval/1", fields.join(" "), "allow", await sha256(utf8(text))].join("\n");
}

/**
 * The digits both sides show before the computer saves the phone's approval key. The phone sends
 * the key with `commitTo(phoneRandom)` first, then gets `computerRandom`, then sends its number.
 */
export function approvalKeyDigits(k: {
  herd: string;
  computer: string;
  phone: string;
  /** The key as `checkApproval` takes it. */
  key: string;
  computerRandom: string;
  phoneRandom: string;
}): Promise<string> {
  return sixDigits(
    "agentherd-approval-digits/1",
    k.herd,
    k.computer,
    k.phone,
    k.key,
    k.computerRandom,
    k.phoneRandom,
  );
}

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;

/** Android signs in DER; WebCrypto takes the two numbers with 32 bytes each. */
function rawSignature(der: Uint8Array): Uint8Array<ArrayBuffer> | undefined {
  const raw = new Uint8Array(64);
  if (der[0] !== 0x30 || der[1] !== der.length - 2) return undefined;
  let at = 2;
  for (const end of [32, 64]) {
    const length = der[at + 1] ?? 0;
    const number = der.subarray(at + 2, at + 2 + length);
    if (der[at] !== 0x02 || length === 0 || number.length !== length) return undefined;
    const digits = number[0] === 0 ? number.subarray(1) : number;
    if (digits.length > 32) return undefined;
    raw.set(digits, end - digits.length);
    at += 2 + length;
  }
  return at === der.length ? raw : undefined;
}

/**
 * Whether the phone's approval key signed exactly this request with exactly this text.
 * @param key P-256 public key as SubjectPublicKeyInfo, base64url.
 * @param signature ECDSA with SHA-256 in DER, base64url.
 */
export async function checkApproval(
  key: string,
  signature: string,
  request: ApprovalRequest,
  text: string,
): Promise<boolean> {
  try {
    const raw = rawSignature(fromBase64url(signature));
    if (raw === undefined) return false;
    const publicKey = await crypto.subtle.importKey("spki", fromBase64url(key), P256, false, [
      "verify",
    ]);
    const signed = utf8(await approvalText(request, text));
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, raw, signed);
  } catch {
    return false;
  }
}

/** Not to be seen, or changes how the rest is read: only a plain or wide space and a new line pass. */
const HIDDEN = /[^\P{C}\n]|[\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]|[^\P{Zs} \u3000]/gu;

/** The text for the card, with characters the owner could not see written as codes. */
export function visibleText(text: string): string {
  return text.replace(HIDDEN, (c) => {
    const code = (c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
    return `[U+${code}]`;
  });
}
