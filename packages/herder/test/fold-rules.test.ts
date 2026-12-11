// The Herder's own folding rules and the size of its system prompt (ADR 0119).

import { LANGUAGE_PRESERVATION_RULE, resolvePrompts } from "@agentherd/context-kernel";
import { describe, expect, it } from "vitest";
import { HerderContext } from "../src/context.ts";
import { herderFoldPrompts } from "../src/fold-rules.ts";
import { herdUiPrompt } from "../src/herd-ui-prompt.ts";
import { accountsPrompt, systemPrompt } from "../src/prompt.ts";
import { stylePrompt } from "../src/style.ts";

function context(): HerderContext {
  return new HerderContext(
    { contextWindow: () => 128_000, messages: () => [], audit: () => undefined },
    [],
  );
}

describe("the Herder's folding rules (ADR 0119)", () => {
  it("are the Herder's own, not the rules for coding agents", () => {
    const rules = context().systemPrompt();
    expect(rules).toContain("This conversation:");
    expect(rules).toContain("What a summary keeps:");
    expect(rules).toContain("Open objectives:");
    expect(rules).toContain("the names, folders and models of\n  the tasks it mentions");
    expect(rules).toContain("never show\n  the owner refs (mNNNNN) or block ids (bN)");
    expect(rules).toContain("search_context finds what a summary left out");
    for (const coding of ["KEEP VERBATIM", "WHEN NOT TO COMPRESS", "Compression Philosophy"]) {
      expect(rules).not.toContain(coding);
    }
    expect(rules.length).toBeLessThan(3000);
  });

  it("say once to keep the conversation's language, and keep the kernel's distill rules", () => {
    const prompts = herderFoldPrompts();
    const rules = context().systemPrompt();
    expect(rules.split(LANGUAGE_PRESERVATION_RULE).length).toBe(2);
    const kernel = resolvePrompts(undefined, { languagePreservation: true });
    expect(prompts.tier2DistillRules).toBe(kernel.tier2DistillRules);
    expect(prompts.tier3CondenseRules).toBe(kernel.tier3CondenseRules);
  });
});

describe("the Herder's system prompt", () => {
  it("stays short: new rules replace old ones or go in a tool's description", () => {
    const whole = [
      systemPrompt("zh-CN"),
      stylePrompt(),
      context().systemPrompt(),
      herdUiPrompt(),
      accountsPrompt({ socials: [], apps: [] }),
    ].join("\n\n");
    // 42,000 characters before ADR 0119, about 20,300 after it.
    expect(whole.length).toBeLessThan(22_000);
  });
});
