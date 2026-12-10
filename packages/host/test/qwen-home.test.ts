import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { QWEN_MEMORY_ENV, withQwenMemory } from "../src/qwen-home.ts";

describe("Qwen Code notes (ADR 0117)", () => {
  it("points QWEN_CODE_MEMORY_BASE_DIR at a folder of AgentHerd's, and changes nothing else", () => {
    const env = withQwenMemory("/home/me/.agentherd", { PATH: "x", OTHER: "1" });
    expect(env[QWEN_MEMORY_ENV]).toBe(join("/home/me/.agentherd", "run", "qwen"));
    expect(env.PATH).toBe("x");
    expect(env.OTHER).toBe("1");
    expect(Object.keys(env)).toEqual(["PATH", "OTHER", QWEN_MEMORY_ENV]);
    // The env it was given is not changed.
    const own = { PATH: "x" };
    withQwenMemory("/home/me/.agentherd", own);
    expect(own).toEqual({ PATH: "x" });
  });
});
