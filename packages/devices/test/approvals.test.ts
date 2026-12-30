import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type ApprovalRequest,
  approvalKeyDigits,
  approvalText,
  checkApproval,
  visibleText,
} from "../src/approvals.ts";
import { commitTo } from "../src/pairing.ts";

/** PokeBuddy's Kotlin tests use the same file. */
const examples = JSON.parse(
  readFileSync(new URL("./approval-examples.json", import.meta.url), "utf8"),
) as {
  request: ApprovalRequest;
  text: string;
  signed: string;
  key: string;
  signature: string;
  digits: { computerRandom: string; phoneRandom: string; commit: string; shown: string };
};
const { request, text, key, signature } = examples;

describe("signed approvals", () => {
  it("matches the examples shared with the phone", async () => {
    expect(await approvalText(request, text)).toBe(examples.signed);
    expect(await checkApproval(key, signature, request, text)).toBe(true);
    const { computerRandom, phoneRandom, commit, shown } = examples.digits;
    const { herd, computer, phone } = request;
    expect(await commitTo(phoneRandom)).toBe(commit);
    expect(
      await approvalKeyDigits({ herd, computer, phone, key, computerRandom, phoneRandom }),
    ).toBe(shown);
  });

  it.each(["herd", "computer", "phone", "item", "request"] as const)(
    "refuses a signature for another %s",
    async (field) => {
      const other = { ...request, [field]: `${request[field]}x` };
      expect(await checkApproval(key, signature, other, text)).toBe(false);
    },
  );

  it("refuses another time, text or key, and a damaged signature", async () => {
    const later = { ...request, until: request.until + 1 };
    expect(await checkApproval(key, signature, later, text)).toBe(false);
    expect(await checkApproval(key, signature, request, `${text} `)).toBe(false);
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const otherKey = other.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
    expect(await checkApproval(otherKey, signature, request, text)).toBe(false);
    const der = Buffer.from(signature, "base64url");
    for (const bad of [Buffer.alloc(0), der.subarray(0, -1), Buffer.concat([der, Buffer.of(0)])])
      expect(await checkApproval(key, bad.toString("base64url"), request, text)).toBe(false);
  });

  it("refuses a key of another kind", async () => {
    for (const pair of [
      generateKeyPairSync("ed25519"),
      generateKeyPairSync("ec", { namedCurve: "P-384" }),
    ]) {
      const spki = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
      expect(await checkApproval(spki, signature, request, text)).toBe(false);
    }
  });

  it("reads signatures whose numbers are shorter or longer in DER", async () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const spki = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
    const lengths = new Set<number>();
    const signed = Buffer.from(await approvalText(request, text));
    // One number in 256 has a leading zero byte.
    for (let i = 0; i < 1500; i += 1) {
      const der = sign("sha256", signed, pair.privateKey);
      if (lengths.has(der.length)) continue;
      lengths.add(der.length);
      expect(await checkApproval(spki, der.toString("base64url"), request, text)).toBe(true);
    }
    expect(lengths.size).toBeGreaterThan(2);
  });

  it("does not build a text from an id that could be read as two", async () => {
    await expect(approvalText({ ...request, item: "a b" }, text)).rejects.toThrow();
    await expect(approvalText({ ...request, request: "" }, text)).rejects.toThrow();
  });

  it("writes characters the owner could not see as codes", () => {
    expect(visibleText("发给 张三\n第二行　OK 😀")).toBe("发给 张三\n第二行　OK 😀");
    expect(visibleText("a\u202Egnp.exe\u200B\u00A0\t\r\u3164\u2028\uD800")).toBe(
      "a[U+202E]gnp.exe[U+200B][U+00A0][U+0009][U+000D][U+3164][U+2028][U+D800]",
    );
    expect(visibleText("\u{E0041}")).toBe("[U+E0041]");
  });
});
