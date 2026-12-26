import type { PermissionOption } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import {
  initialModeProblem,
  modelChoices,
  modelValue,
  ToolCallTracker,
  toAcpOutcome,
  toToolCallInfo,
} from "../src/mapping.ts";

describe("initial approval mode (ADR 0140)", () => {
  const modes = { currentModeId: "default" };
  const mode = { id: "mode", category: "mode", type: "select", currentValue: "default" };
  const model = { id: "model", type: "select", currentValue: "default" };

  it("accepts currentModeId on its own or with a matching mode option", () => {
    for (const reply of [
      { modes },
      { modes, configOptions: null },
      { modes, configOptions: [model] },
      { modes, configOptions: [{ ...mode, id: "approval" }] },
      { modes, configOptions: [{ id: "mode", currentValue: "default" }] },
      { modes, configOptions: [mode, model] },
    ]) {
      expect(initialModeProblem(reply, "default")).toBeUndefined();
    }
  });

  it("requires modes.currentModeId even when configOptions reports the expected mode", () => {
    for (const reply of [
      { configOptions: [mode] },
      { modes: null, configOptions: [mode] },
      { modes: {}, configOptions: [mode] },
      { modes: { currentModeId: null }, configOptions: [mode] },
    ]) {
      expect(initialModeProblem(reply, "default")).toBe("missing");
    }
  });

  it("never infers the current mode from choices, the model or a malformed reply", () => {
    for (const reply of [
      undefined,
      null,
      {},
      { modes: null },
      { configOptions: [model] },
      { modes: { availableModes: [{ id: "default" }] } },
      { modes: { currentModeId: "default " } },
      { modes: { currentModeId: "auto" } },
      { configOptions: [{ ...mode, currentValue: "auto" }] },
      { modes, configOptions: [mode, mode] },
      { modes, configOptions: [null] },
      { modes, configOptions: {} },
      { modes, configOptions: [{ ...mode, currentValue: false }] },
      { modes, configOptions: [{ ...mode, category: "model" }] },
      { modes, configOptions: [{ ...model, category: "mode" }] },
      { modes, configOptions: [{ ...mode, id: false }] },
      { modes: { currentModeId: "" }, configOptions: [mode] },
      { modes: { currentModeId: true }, configOptions: [mode] },
    ]) {
      expect(initialModeProblem(reply, "default")).toBeDefined();
    }
  });

  it("rejects contradictions in either direction, by option id or category", () => {
    for (const option of [{ id: "mode" }, { id: "approval", category: "mode" }]) {
      const reply = { modes, configOptions: [{ ...option, currentValue: "auto" }] };
      expect(initialModeProblem(reply, "default")).toBe("conflicting");
      expect(initialModeProblem(reply, "auto")).toBe("conflicting");
    }
  });
});

describe("modelValue (ADR 0106)", () => {
  // DSH's `model` option after `session/new`, shortened: grouped by provider, ids as JSON.
  const configOptions = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: '["personal-claude","claude-opus-5-5"]',
      options: [
        {
          group: "deepseek-official",
          name: "DeepSeek",
          options: [
            { value: '["deepseek-official","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
          ],
        },
        {
          group: "deepseek-account",
          name: "DeepSeek Account",
          options: [
            { value: '["deepseek-account","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
          ],
        },
        {
          group: "personal-claude",
          name: "个人中转站claude",
          options: [{ value: '["personal-claude","claude-opus-5-5"]', name: "Claude Opus 5.5" }],
        },
      ],
    },
    { id: "reasoning_effort", type: "select", currentValue: "medium", options: [] },
  ];
  const choices = modelChoices(configOptions);

  it("reads the model choices, flattening groups", () => {
    expect(choices.map((c) => c.name)).toEqual([
      "DeepSeek-V4.1-Flash",
      "DeepSeek-V4.1-Flash",
      "Claude Opus 5.5",
    ]);
    expect(modelChoices(undefined)).toEqual([]);
  });

  it("finds the id by itself, the model's own id, provider/model or the name", () => {
    const opus = '["personal-claude","claude-opus-5-5"]';
    expect(modelValue(choices, opus)).toBe(opus);
    expect(modelValue(choices, "claude-opus-5-5")).toBe(opus);
    expect(modelValue(choices, "personal-claude/claude-opus-5-5")).toBe(opus);
    expect(modelValue(choices, "claude opus 5.5")).toBe(opus);
    // The same model under two providers: the first the agent lists.
    expect(modelValue(choices, "deepseek-flash")).toBe('["deepseek-official","deepseek-flash"]');
    expect(modelValue(choices, "deepseek-account/deepseek-flash")).toBe(
      '["deepseek-account","deepseek-flash"]',
    );
  });

  it("passes an unknown name on, for the agent to refuse", () => {
    expect(modelValue(choices, "gpt-9")).toBe("gpt-9");
    expect(modelValue([], "gemini-3.8-flash")).toBe("gemini-3.8-flash");
  });
});

const ALLOW_ONCE: PermissionOption = { optionId: "allow", name: "Allow", kind: "allow_once" };
const ALLOW_ALWAYS: PermissionOption = {
  optionId: "always",
  name: "Always allow",
  kind: "allow_always",
};
const REJECT_ONCE: PermissionOption = { optionId: "reject", name: "Reject", kind: "reject_once" };
const REJECT_ALWAYS: PermissionOption = {
  optionId: "reject-always",
  name: "Reject always",
  kind: "reject_always",
};

describe("toAcpOutcome", () => {
  it("allow picks the allow_once option", () => {
    expect(toAcpOutcome({ kind: "allow" }, [ALLOW_ONCE, ALLOW_ALWAYS])).toEqual({
      outcome: "selected",
      optionId: "allow",
    });
  });

  it("allow never picks allow_always, even when listed first", () => {
    expect(toAcpOutcome({ kind: "allow" }, [ALLOW_ALWAYS, ALLOW_ONCE])).toEqual({
      outcome: "selected",
      optionId: "allow",
    });
  });

  it("allow with only an allow_always option is cancelled", () => {
    expect(toAcpOutcome({ kind: "allow" }, [ALLOW_ALWAYS])).toEqual({ outcome: "cancelled" });
  });

  it("deny picks reject_once over reject_always", () => {
    expect(toAcpOutcome({ kind: "deny" }, [REJECT_ONCE, REJECT_ALWAYS])).toEqual({
      outcome: "selected",
      optionId: "reject",
    });
  });

  it("deny falls back to reject_always", () => {
    expect(toAcpOutcome({ kind: "deny" }, [REJECT_ALWAYS])).toEqual({
      outcome: "selected",
      optionId: "reject-always",
    });
  });

  it("deny with no reject option is cancelled", () => {
    expect(toAcpOutcome({ kind: "deny" }, [ALLOW_ONCE])).toEqual({ outcome: "cancelled" });
  });

  it("cancelled stays cancelled", () => {
    expect(toAcpOutcome({ kind: "cancelled" }, [ALLOW_ONCE, REJECT_ONCE])).toEqual({
      outcome: "cancelled",
    });
  });
});

describe("Qwen Code's options and model ids (ADR 0125)", () => {
  // `session/request_permission` in Qwen Code's `default` mode, in its order.
  const DEFAULT_MODE: PermissionOption[] = [
    {
      optionId: "proceed_always_project",
      name: "Allow always in this project",
      kind: "allow_always",
    },
    { optionId: "proceed_always_user", name: "Allow always", kind: "allow_always" },
    { optionId: "proceed_once", name: "Allow once", kind: "allow_once" },
    { optionId: "cancel", name: "Cancel", kind: "reject_once" },
  ];
  // In `auto`: the second option would also switch the session to `default`.
  const AUTO_MODE: PermissionOption[] = [
    { optionId: "proceed_once", name: "Allow once", kind: "allow_once" },
    {
      optionId: "proceed_once_and_switch_to_default",
      name: "Switch to Default Mode and allow once",
      kind: "allow_once",
    },
    { optionId: "cancel", name: "Cancel", kind: "reject_once" },
  ];

  it("allow gets proceed_once, never an always option nor the mode switch", () => {
    for (const options of [DEFAULT_MODE, AUTO_MODE]) {
      expect(toAcpOutcome({ kind: "allow" }, options)).toEqual({
        outcome: "selected",
        optionId: "proceed_once",
      });
    }
  });

  it("deny gets cancel", () => {
    expect(toAcpOutcome({ kind: "deny" }, DEFAULT_MODE)).toEqual({
      outcome: "selected",
      optionId: "cancel",
    });
  });

  it("reads the model of the owner's Qwen Code, and sends a bare name on as said", () => {
    // The `model` option after `session/new`, shortened: the id carries the provider.
    const choices = modelChoices([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "glm-5.3-flash(openai)",
        options: [
          {
            value: "glm-5.3-flash(openai)",
            name: "GLM-5.3-Flash (BigModel Coding Plan)",
            description: "",
          },
        ],
      },
    ]);
    expect(choices).toEqual([
      { value: "glm-5.3-flash(openai)", name: "GLM-5.3-Flash (BigModel Coding Plan)" },
    ]);
    expect(modelValue(choices, "glm-5.3-flash(openai)")).toBe("glm-5.3-flash(openai)");
    expect(modelValue(choices, "glm-5.3-flash (BigModel Coding Plan)")).toBe(
      "glm-5.3-flash(openai)",
    );
    // The bare model name is not the id: it goes on as the owner said it.
    expect(modelValue(choices, "glm-5.3-flash")).toBe("glm-5.3-flash");
  });
});

describe("toToolCallInfo", () => {
  it("defaults kind to other, title to toolCallId and paths to empty", () => {
    expect(toToolCallInfo({ toolCallId: "abc" })).toEqual({
      kind: "other",
      title: "abc",
      paths: [],
    });
  });

  it("copies an explicit kind and title", () => {
    expect(toToolCallInfo({ toolCallId: "abc", kind: "execute", title: "Run" })).toEqual({
      kind: "execute",
      title: "Run",
      paths: [],
    });
  });

  it("maps locations to paths", () => {
    expect(
      toToolCallInfo({
        toolCallId: "abc",
        locations: [{ path: "/a.ts", line: 1 }, { path: "/b.ts" }],
      }),
    ).toEqual({ kind: "other", title: "abc", paths: ["/a.ts", "/b.ts"] });
  });

  it("takes the command from a string", () => {
    expect(toToolCallInfo({ toolCallId: "abc", rawInput: { command: "ls -la" } })).toMatchObject({
      command: "ls -la",
    });
  });

  it("joins a string array command with spaces", () => {
    expect(
      toToolCallInfo({ toolCallId: "abc", rawInput: { command: ["ls", "-la", "src"] } }),
    ).toMatchObject({ command: "ls -la src" });
  });

  it("ignores a non-string command", () => {
    // Antigravity's run_command names it CommandLine (ADR 0104).
    expect(
      toToolCallInfo({
        toolCallId: "abc",
        rawInput: { CommandLine: "rm -rf ./*", toolSummary: "x" },
      }),
    ).toMatchObject({ command: "rm -rf ./*" });
    expect(toToolCallInfo({ toolCallId: "abc", rawInput: { command: 42 } })).not.toHaveProperty(
      "command",
    );
    expect(
      toToolCallInfo({ toolCallId: "abc", rawInput: { command: ["ls", 42] } }),
    ).not.toHaveProperty("command");
  });

  it("copies rawInput when present", () => {
    const rawInput = { command: "ls", nested: { x: 1 } };
    expect(toToolCallInfo({ toolCallId: "abc", rawInput })).toMatchObject({
      command: "ls",
      rawInput,
    });
  });

  it("does not copy a null rawInput", () => {
    expect(toToolCallInfo({ toolCallId: "abc", rawInput: null })).not.toHaveProperty("rawInput");
  });
});

describe("ToolCallTracker", () => {
  it("fills a permission request that carries only the id from the earlier tool call", () => {
    const t = new ToolCallTracker();
    t.merge("s1", {
      toolCallId: "c1",
      title: "bash",
      kind: "execute",
      rawInput: { command: "echo hi > out.txt" },
    });
    t.merge("s1", { toolCallId: "c1", status: "in_progress", title: null });
    const info = toToolCallInfo(t.merge("s1", { toolCallId: "c1" }));
    expect(info).toMatchObject({ kind: "execute", title: "bash", command: "echo hi > out.txt" });
  });

  it("keeps sessions apart and forgets cleared sessions", () => {
    const t = new ToolCallTracker();
    t.merge("s1", { toolCallId: "c1", title: "one" });
    expect(t.merge("s2", { toolCallId: "c1" }).title).toBeUndefined();
    t.clear("s1");
    expect(t.merge("s1", { toolCallId: "c1" }).title).toBeUndefined();
  });
});

describe("ZCode permission requests (ADR 0112)", () => {
  // The shape zcode-acp 0.88.0 sends on `session/request_permission`: a tool call named
  // "<tool>: <detail>" with the full input as rawInput, the paths it touches, and options
  // in ACP kinds (observed in the qualification, openspec/changes/support-zcode-acp).
  const ZCODE_OPTIONS: PermissionOption[] = [
    { optionId: "allow_once", name: "Allow", kind: "allow_once" },
    { optionId: "reject_once", name: "Deny", kind: "reject_once" },
  ];

  function zcodeCall(): Parameters<typeof toToolCallInfo>[0] {
    return {
      toolCallId: "call-1",
      kind: "other",
      title: "execute_command: cmd /c del /f /s /q scratch",
      rawInput: { command: "cmd /c del /f /s /q scratch", target: "scratch" },
      locations: [{ path: "~/proj/scratch" }],
    };
  }

  it("gives the pipeline the action and its target", () => {
    expect(toToolCallInfo(zcodeCall())).toEqual({
      kind: "other",
      title: "execute_command: cmd /c del /f /s /q scratch",
      command: "cmd /c del /f /s /q scratch",
      paths: ["~/proj/scratch"],
      rawInput: { command: "cmd /c del /f /s /q scratch", target: "scratch" },
    });
  });

  it("a deny cannot grant permission", () => {
    expect(toAcpOutcome({ kind: "deny" }, ZCODE_OPTIONS)).toEqual({
      outcome: "selected",
      optionId: "reject_once",
    });
    expect(toAcpOutcome({ kind: "deny" }, ZCODE_OPTIONS)).not.toHaveProperty(
      "optionId",
      "allow_once",
    );
  });

  it("a permission request that repeats an earlier tool call keeps its command", () => {
    const t = new ToolCallTracker();
    t.merge("s1", zcodeCall());
    const info = toToolCallInfo(t.merge("s1", { toolCallId: "call-1" }));
    expect(info).toMatchObject({
      title: "execute_command: cmd /c del /f /s /q scratch",
      command: "cmd /c del /f /s /q scratch",
      paths: ["~/proj/scratch"],
    });
  });
});
