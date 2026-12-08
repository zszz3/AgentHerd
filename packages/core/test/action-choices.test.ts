import { describe, expect, it } from "vitest";
import { ACTION_CHOICES_KEY, readActionChoices, writeActionChoice } from "../src/action-choices.ts";
import { standardChoice } from "../src/app-calls.ts";

const memory = (start?: unknown) => {
  const state = new Map<string, unknown>();
  if (start !== undefined) state.set(ACTION_CHOICES_KEY, start);
  return {
    state,
    getState: <T>(key: string) => state.get(key) as T | undefined,
    setState: (key: string, value: unknown) => {
      state.set(key, value);
    },
  };
};

describe("the owner's action choices (ADR 0114)", () => {
  it("keeps only the choices that differ from the standard, and forgets one on null", () => {
    const store = memory();
    expect(readActionChoices(store)).toEqual({});
    writeActionChoice(store, "lark:im:write", "allow");
    writeActionChoice(store, "app:GMAIL_FETCH_EMAILS", "ask");
    expect(readActionChoices(store)).toEqual({
      "lark:im:write": "allow",
      "app:GMAIL_FETCH_EMAILS": "ask",
    });
    writeActionChoice(store, "lark:im:write", null);
    expect(readActionChoices(store)).toEqual({ "app:GMAIL_FETCH_EMAILS": "ask" });
  });

  it("refuses a key that names no connection action", () => {
    expect(() => writeActionChoice(memory(), "git push", "allow")).toThrow(/not an action key/);
  });

  it("throws on a broken record, so the pipeline asks; a new choice keeps the valid ones", () => {
    const store = memory({ "lark:im:read": "ask", "lark:im:write": "yes" });
    expect(() => readActionChoices(store)).toThrow(/unknown/);
    expect(() => readActionChoices(memory(["ask"]))).toThrow(/not an object/);
    writeActionChoice(store, "lark:docs:write", "ask");
    expect(readActionChoices(store)).toEqual({ "lark:im:read": "ask", "lark:docs:write": "ask" });
  });

  it("names the standard an app tool has when the owner has not chosen", () => {
    const hints = (readOnly: boolean) => ({
      readOnly,
      create: !readOnly,
      update: false,
      destructive: false,
    });
    expect(
      standardChoice({ slug: "GMAIL_FETCH_EMAILS", toolkit: "gmail", hints: hints(true) }),
    ).toBe("allow");
    expect(
      standardChoice({ slug: "GMAIL_SEND_EMAIL", toolkit: "gmail", hints: hints(false) }),
    ).toBe("ask");
    expect(
      standardChoice({ slug: "WECOM_DOC_CREATE", toolkit: "builtin:wecom", hints: hints(false) }),
    ).toBe("ask");
  });
});
