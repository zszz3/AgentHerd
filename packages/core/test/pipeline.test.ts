import { ToolCallTracker, toToolCallInfo } from "@agentherd/acp-client";
import type { AppHints, Item, Rule, ToolCallInfo } from "@agentherd/protocol";
import { describe, expect, it } from "vitest";
import { BODY_MAX_LINES, itemBody, itemView } from "../src/inbox.ts";
import {
  APP_READ,
  APP_WRITE,
  AUTO_APPROVED,
  decide,
  LEAVES_MAC,
  OWNER_ASKS,
  OWNER_LETS,
  PR_TURN,
} from "../src/pipeline.ts";

const HOME = "/Users/me";

function item(toolCall?: Partial<ToolCallInfo>, over: Partial<Item> = {}): Item {
  const base: Item = {
    id: "i1",
    sessionId: "s1",
    profileId: "mock",
    cwd: "/work/proj",
    kind: "permission",
    state: "open",
    createdAt: "2026-11-04T00:00:00Z",
    title: "Run command",
    body: "",
    risk: "medium",
    ...over,
  };
  if (toolCall !== undefined)
    base.toolCall = { kind: "execute", title: "x", paths: [], ...toolCall };
  return base;
}

const allowAll: Rule = {
  id: "r-all",
  action: "allow",
  match: {},
  createdAt: "2026-11-04T00:00:00Z",
  createdBy: "owner",
};
const allowTest: Rule = { ...allowAll, id: "r-test", match: { command: "pnpm test*" } };
const denyPush: Rule = {
  ...allowAll,
  id: "r-push",
  action: "deny",
  match: { command: "git push*" },
};

describe("decide", () => {
  it.each([undefined, [{ id: "fixture", reason: "fixture", pathPrefix: "/volume" }]])(
    "asks about a known location before allow-all with extras %j",
    (extraGuards) => {
      const result = decide(item({ kind: "read", paths: ["/volume/retained/.env"] }), {
        home: HOME,
        mode: "auto",
        rules: [allowAll],
        protectedPaths: ["/volume/retained"],
        ...(extraGuards === undefined ? {} : { extraGuards }),
      });
      expect(result).toMatchObject({
        apply: false,
        decision: { action: "escalate", risk: "high" },
      });
    },
  );

  it("does not restore unrelated built-ins or match a sibling prefix", () => {
    const result = decide(item({ kind: "read", paths: ["/volume/retained-old/.env"] }), {
      home: HOME,
      mode: "auto",
      rules: [allowAll],
      protectedPaths: ["/volume/retained"],
    });
    expect(result).toMatchObject({ apply: true, decision: { action: "allow" } });
  });
  it("applies an owner's deny rule for a push from a task-copy session", () => {
    const result = decide(item({ command: "git push origin task" }), {
      mode: "assist",
      rules: [denyPush],
      home: HOME,
      inTaskCopy: true,
      allowedSteps: ["push"],
    });
    expect(result).toMatchObject({
      apply: true,
      ruleId: denyPush.id,
      decision: { action: "deny" },
    });
  });
  it("always asks before publishing from a task copy", () => {
    const ctx = {
      mode: "assist" as const,
      rules: [allowAll],
      home: HOME,
      allowedSteps: ["push"] as const,
    };
    const push = item({ command: "git push origin task" });
    expect(decide(push, { ...ctx, inTaskCopy: true })).toMatchObject({
      apply: false,
      decision: {
        action: "escalate",
        reason: "leaves the Mac: push: pushes to a remote [task copy]",
      },
    });
    expect(decide(push, { ...ctx, inTaskCopy: false }).apply).toBe(true);
  });
  it.each(["assist", "auto"] as const)("no rule → approved in %s (ADR 0029)", (mode) => {
    const r = decide(item({ command: "pnpm test" }), { mode, rules: [], home: HOME });
    expect(r.apply).toBe(true);
    expect(r.decision).toMatchObject({ action: "allow", source: "rule", reason: AUTO_APPROVED });
    expect(r.ruleId).toBeUndefined();
  });

  it("no rule → the owner in observe", () => {
    const r = decide(item({ command: "pnpm test" }), { mode: "observe", rules: [], home: HOME });
    expect(r.apply).toBe(false);
    expect(r.decision).toMatchObject({ action: "escalate", reason: "no rule matched" });
  });

  it.each(["git commit -am wip", "sudo ls", "cat ~/.ssh/id_rsa", "rm -rf node_modules"])(
    "%s is approved: it stays on the Mac",
    (command) => {
      const r = decide(item({ command }), { mode: "assist", rules: [], home: HOME });
      expect(r.apply).toBe(true);
    },
  );

  it.each(["assist", "auto", "observe"] as const)(
    "git push asks in %s, even with an allow-all rule (ADR 0056)",
    (mode) => {
      const r = decide(item({ command: "cd app && git push origin main" }), {
        mode,
        rules: [allowAll],
        home: HOME,
      });
      expect(r).toMatchObject({ apply: false, decision: { action: "escalate", risk: "high" } });
      expect(r.decision.reason).toBe(`${LEAVES_MAC}push: pushes to a remote`);
    },
  );

  it("a step the owner allowed for the task runs; another one still asks", () => {
    const ctx = { mode: "assist" as const, rules: [], home: HOME, allowedSteps: ["push" as const] };
    expect(decide(item({ command: "git push -u origin fix" }), ctx).apply).toBe(true);
    const merge = decide(item({ command: "gh pr merge 12 --squash" }), ctx);
    expect(merge).toMatchObject({
      apply: false,
      decision: { reason: `${LEAVES_MAC}merge: merges a pull request` },
    });
  });

  describe("a turn a pull request woke (ADR 0064)", () => {
    const branches: Record<string, string> = { "/work/proj": "fix-login", "/work/other": "main" };
    const ctx = {
      mode: "auto" as const,
      rules: [allowAll],
      home: HOME,
      allowedSteps: ["push", "pull-request", "comment", "merge"] as const,
      pullRequestTurn: {
        branches: ["fix-login"],
        currentBranch: (dir: string) => branches[dir],
      },
    };

    it.each([
      "git push",
      "git push origin",
      "git push origin fix-login",
      "git push -u origin HEAD",
      "git push --force-with-lease origin fix-login",
      "git push origin +fix-login",
      "git push origin HEAD:refs/heads/fix-login",
      "cd /work/proj && git push",
    ])("%s pushes to the pull request's branch and runs", (command) => {
      expect(decide(item({ command }), ctx).apply).toBe(true);
    });

    it.each([
      ["git push origin main", "push"],
      ["git push origin fix-login main", "push"],
      ["git push --all origin", "push"],
      ["git push --tags", "push"],
      ["git push origin :fix-login", "push"],
      ["cd /work/other && git push", "push"],
      ["git -C /work/other push", "push"],
      ["gh pr comment 12 --body done", "comment"],
      ["gh pr merge 12 --squash", "merge"],
      ["gh pr create --fill", "pull-request"],
    ])("%s asks again", (command, step) => {
      const r = decide(item({ command }), ctx);
      expect(r).toMatchObject({ apply: false, decision: { action: "escalate", risk: "high" } });
      expect(r.decision.reason).toMatch(
        new RegExp(`^${LEAVES_MAC}${step}: .* \\[pull request turn\\]$`),
      );
    });

    it("a push from a folder on no branch asks", () => {
      const r = decide(item({ command: "git push" }, { cwd: "/work/detached" }), ctx);
      expect(r.apply).toBe(false);
    });

    it("an app call that sends asks, even when the task allowed sending", () => {
      const r = decide(
        item({
          kind: "app",
          title: "Gmail: Send email",
          command: "GMAIL_SEND_EMAIL",
          appHints: { readOnly: false, create: true, update: false, destructive: false },
        }),
        { ...ctx, allowedSteps: ["send"] },
      );
      expect(r.apply).toBe(false);
    });

    it("work that stays on the Mac runs as before", () => {
      expect(decide(item({ command: "pnpm test" }), ctx).apply).toBe(true);
      expect(decide(item({ command: "git commit -am fix" }), ctx).apply).toBe(true);
    });
  });

  it("an app tool that sends for the owner asks", () => {
    const r = decide(
      item({
        kind: "app",
        title: "Gmail: Send email",
        command: "GMAIL_SEND_EMAIL",
        appHints: { readOnly: false, create: true, update: false, destructive: false },
      }),
      { mode: "auto", rules: [], home: HOME },
    );
    expect(r).toMatchObject({
      apply: false,
      decision: { reason: `${LEAVES_MAC}send: speaks for the owner` },
    });
  });

  describe("ZCode WebFetch permission", () => {
    // build-probe-run.json (0.95.1): a separate `other` update for the approval supplies
    // the kind; session/request_permission supplies the URL title and no command.
    const tracker = new ToolCallTracker();
    const rawInput = {
      url: "https://example.com",
      prompt:
        "What is the page title (the text inside the <title> tag)? Reply with the title only.",
    };
    tracker.merge("s1", {
      toolCallId: "f1",
      kind: "other",
      title: "工具权限 (WebFetch)",
      rawInput,
    });
    const forwarded = toToolCallInfo(
      tracker.merge("s1", { toolCallId: "f1", title: "WebFetch: https://example.com", rawInput }),
    );
    const webFetch = item(forwarded, { profileId: "zcode", title: forwarded.title });

    it("asks on default assist without an owner rule", () => {
      expect(forwarded.kind).toBe("other");
      expect(forwarded.command).toBeUndefined();
      expect(decide(webFetch, { mode: "assist", rules: [], home: HOME })).toMatchObject({
        apply: false,
        webFetchUrl: "https://example.com",
        decision: {
          action: "escalate",
          risk: "high",
          reason: `${LEAVES_MAC}fetch: requests a remote URL`,
        },
      });
    });

    it.each(["assist", "auto", "observe"] as const)(
      "asks in %s even with an allow-all rule",
      (mode) => {
        expect(decide(webFetch, { mode, rules: [allowAll], home: HOME })).toMatchObject({
          apply: false,
          decision: { action: "escalate", reason: expect.stringContaining(`${LEAVES_MAC}fetch:`) },
        });
      },
    );

    it.each([
      { kind: "fetch", title: "Fetch a page" },
      { kind: "execute", title: "WebFetch", command: "echo example" },
      { kind: "read", title: "WebFetch: Read the page title" },
      { kind: "other", title: "工具权限 (WebFetch)" },
    ] satisfies Partial<ToolCallInfo>[])("requires the owner for $kind / $title", (call) => {
      const result = decide(item({ ...call, rawInput }, { profileId: "zcode" }), {
        mode: "auto",
        rules: [allowAll],
        home: HOME,
      });
      expect(result).toMatchObject({
        apply: false,
        webFetchUrl: "https://example.com",
        decision: { action: "escalate", reason: expect.stringContaining(`${LEAVES_MAC}fetch:`) },
      });
    });

    it.each([
      { kind: "fetch", title: "Fetch a page" },
      { kind: "other", title: "WebFetch: https://example.com" },
      { kind: "execute", title: "WebFetch", command: "echo example" },
      { kind: "other", title: "WebFetch", rawInput: {} },
      { kind: "other", title: "工具权限 (WebFetch)", rawInput: { url: 42 } },
      { kind: "fetch", rawInput: { url: "  " } },
      { kind: "fetch", rawInput: { url: "ftp://example.com" } },
      { kind: "fetch", rawInput: { url: "https://" } },
    ] satisfies Partial<ToolCallInfo>[])("has no safe destination for $kind / $title", (call) => {
      expect(
        decide(item(call, { profileId: "zcode" }), {
          mode: "assist",
          rules: [allowAll],
          home: HOME,
        }),
      ).toMatchObject({
        apply: false,
        webFetchUrl: null,
        decision: { action: "escalate", reason: "WebFetch destination unavailable" },
      });
    });

    it("does not offer to approve a destination the card would redact", () => {
      const result = decide(
        item(
          { kind: "fetch", rawInput: { url: "https://example.com/private-sample" } },
          { profileId: "zcode" },
        ),
        { mode: "assist", rules: [], home: HOME, secrets: { API_TOKEN: "private-sample" } },
      );
      expect(result).toMatchObject({ apply: false, webFetchUrl: null });
    });

    it("applies a matching deny in assist", () => {
      const deny: Rule = {
        ...allowAll,
        id: "r-deny-zcode-other",
        action: "deny",
        match: { profileId: "zcode", toolKind: "other" },
      };
      const result = decide(webFetch, { mode: "assist", rules: [allowAll, deny], home: HOME });
      expect(result).toMatchObject({
        apply: true,
        ruleId: deny.id,
        decision: { action: "deny" },
      });
    });

    it("honors an enforced deny when the fetch has no safe destination", () => {
      const deny: Rule = { ...allowAll, action: "deny", match: { toolKind: "fetch" } };
      const missingUrl = item({ kind: "fetch" }, { profileId: "zcode" });
      const ctx = { rules: [deny], home: HOME };
      expect(decide(missingUrl, { ...ctx, mode: "auto" })).toMatchObject({
        apply: true,
        webFetchUrl: null,
        decision: { action: "deny" },
      });
      expect(decide(missingUrl, { ...ctx, mode: "observe" })).toMatchObject({
        apply: false,
        webFetchUrl: null,
        decision: { action: "escalate" },
      });
    });

    it("preserves guard precedence for a fetch with a destination", () => {
      const guarded = item(
        { ...forwarded, paths: ["/work/proj/reference/a.txt"] },
        { profileId: "zcode" },
      );
      const deny: Rule = { ...allowAll, action: "deny" };
      const result = decide(guarded, {
        mode: "assist",
        rules: [deny],
        home: HOME,
        extraGuards: [{ id: "reference", pathPrefix: "/work/proj/reference", reason: "reference" }],
      });
      expect(result).toMatchObject({
        apply: false,
        webFetchUrl: "https://example.com",
        decision: { action: "escalate", reason: "guard list: reference" },
      });
    });

    it("leaves other profiles and URL-bearing tools on the normal assist path", () => {
      const ctx = { mode: "assist" as const, rules: [], home: HOME };
      expect(decide({ ...webFetch, profileId: "mock" }, ctx).decision.reason).toBe(AUTO_APPROVED);
      const other = { ...forwarded, title: "Another tool" };
      expect(
        decide({ ...webFetch, title: other.title, toolCall: other }, ctx).decision.reason,
      ).toBe(AUTO_APPROVED);
    });
  });

  it("assist applies an allow rule", () => {
    const r = decide(item({ command: "pnpm test" }), {
      mode: "assist",
      rules: [allowTest],
      home: HOME,
    });
    expect(r).toMatchObject({
      apply: true,
      ruleId: "r-test",
      decision: { action: "allow", source: "rule" },
    });
  });

  it("assist applies a deny rule", () => {
    const r = decide(item({ command: "git push" }), {
      mode: "assist",
      rules: [allowAll, denyPush],
      home: HOME,
    });
    expect(r).toMatchObject({ apply: true, decision: { action: "deny" } });
  });

  it("observe never applies; it records a suggestion", () => {
    const r = decide(item({ command: "pnpm test" }), {
      mode: "observe",
      rules: [allowTest],
      home: HOME,
    });
    expect(r.apply).toBe(false);
    expect(r.decision.action).toBe("escalate");
    expect(r.suggestion).toMatchObject({ action: "allow", reason: "rule r-test" });
  });

  it.each(["assist", "auto", "observe"] as const)(
    "a mass delete beats an allow-all rule in %s",
    (mode) => {
      const r = decide(item({ command: "sudo rm -rf /" }), { mode, rules: [allowAll], home: HOME });
      expect(r.apply).toBe(false);
      expect(r.decision).toMatchObject({ action: "escalate", risk: "high" });
      expect(r.decision.reason).toMatch(/^mass delete:/);
    },
  );

  it.each([
    'cmd.exe /d /s /c "rd /s /q ."',
    'powershell.exe -NoProfile -Command "Remove-Item -Recurse -Force ..\\other"',
    'powershell -Command "Remove-Item -Recurse -Force ." -Verbose',
    "Get-ChildItem -Recurse | Remove-Item -ErrorAction SilentlyContinue",
    `powershell -EncodedCommand ${Buffer.from("Remove-Item -Recurse -Force .", "utf16le").toString("base64")}`,
    "Remove-Item -Recurse -Force ., build",
  ])("a Windows execute rawInput.command mass delete escalates in every mode: %s", (rawCmd) => {
    const mapped = toToolCallInfo({
      toolCallId: "t1",
      kind: "execute",
      title: "Run shell",
      rawInput: { command: rawCmd },
    });
    for (const mode of ["observe", "assist", "auto"] as const) {
      const winItem = item(mapped, { cwd: "C:\\work\\proj" });
      const r = decide(winItem, { mode, rules: [allowAll], home: "C:\\Users\\me" });
      expect(r.apply).toBe(false);
      expect(r.decision).toMatchObject({ action: "escalate", risk: "high" });
      expect(r.decision.reason).toMatch(/^mass delete:/);
    }
  });

  it.each([
    'cmd.exe /d /s /c "rd /s /q .\\dist"',
    'powershell.exe -NoProfile -Command "Remove-Item -Recurse -Force build"',
    'cmd /c "del src\\*.log"',
    "Remove-Item -LiteralPath 'logs,..,archive'",
  ])("a routine Windows execute rawInput.command stays allowed: %s", (rawCmd) => {
    const mapped = toToolCallInfo({
      toolCallId: "t1",
      kind: "execute",
      title: "Run shell",
      rawInput: { command: rawCmd },
    });
    const winItem = item(mapped, { cwd: "C:\\work\\proj" });
    const r = decide(winItem, { mode: "assist", rules: [], home: "C:\\Users\\me" });
    expect(r.apply).toBe(true);
    expect(r.decision).toMatchObject({ action: "allow", source: "rule", reason: AUTO_APPROVED });
  });

  it("a non-permission item escalates", () => {
    const r = decide(item(undefined, { kind: "notification" }), {
      mode: "auto",
      rules: [allowAll],
      home: HOME,
    });
    expect(r).toMatchObject({ apply: false, decision: { action: "escalate" } });
  });

  it("an exception escalates with high risk, never allows", () => {
    const rules = new Proxy([allowAll], {
      get(target, key, receiver) {
        if (key === Symbol.iterator) throw new Error("boom");
        return Reflect.get(target, key, receiver);
      },
    });
    const r = decide(item({ command: "pnpm test" }), { mode: "auto", rules, home: HOME });
    expect(r.apply).toBe(false);
    expect(r.decision).toMatchObject({ action: "escalate", risk: "high" });
    expect(r.decision.reason).toContain("boom");
  });
});

describe("item card", () => {
  it("shows the command and paths, redacted", () => {
    const view = itemView(
      item({
        command: "curl -H 'Authorization: Bearer sk-abcdefghijklmnopqrstuvwx' https://x",
        paths: ["/work/proj/a"],
      }),
      "no rule matched",
    );
    expect(view.kind).toBe("item");
    expect(view.body).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(view.body).toContain("/work/proj/a");
    expect(view.options.map((o) => o.action)).toEqual(["allow", "deny", "skip"]);
  });

  it("redacts given secret values", () => {
    const body = itemBody(item({ command: "echo hunter2-secret" }), {
      API_TOKEN: "hunter2-secret",
    });
    expect(body).not.toContain("hunter2-secret");
  });

  it(`caps the body at ${BODY_MAX_LINES} lines`, () => {
    const command = Array.from({ length: 50 }, (_, i) => `echo ${i}`).join("\n");
    const lines = itemBody(item({ command })).split("\n");
    expect(lines).toHaveLength(BODY_MAX_LINES);
    expect(lines.at(-1)).toBe("… 31 more lines");
  });

  it("adds the agent's justification as the reason", () => {
    const body = itemBody(
      item({
        command: "echo hello > out.txt",
        rawInput: { command: "echo hello > out.txt", justification: " Needs a write. " },
      }),
    );
    expect(body.split("\n")).toEqual(["echo hello > out.txt", "Reason: Needs a write."]);
    expect(itemBody(item({ command: "ls", rawInput: { justification: 3 } }))).toBe("ls");
  });
});

describe("app calls (docs/spec/09-agent-tools.md §3)", () => {
  const app = (hints?: AppHints, command = "GMAIL_SEND_EMAIL") =>
    item({
      kind: "app",
      title: "Gmail: Send email",
      command,
      ...(hints ? { appHints: hints } : {}),
    });
  const none: AppHints = { readOnly: false, create: false, update: false, destructive: false };

  it.each(["observe", "assist", "auto"] as const)("a read-only tool runs in %s", (mode) => {
    const r = decide(app({ ...none, readOnly: true }, "GMAIL_FETCH_EMAILS"), {
      mode,
      rules: [],
      home: HOME,
    });
    expect(r.apply).toBe(true);
    expect(r.decision).toMatchObject({ action: "allow", reason: APP_READ });
  });

  it("a write that deletes nothing runs in assist, asks in observe", () => {
    const write = app({ ...none, create: true }, "NOTION_CREATE_PAGE");
    expect(decide(write, { mode: "assist", rules: [], home: HOME })).toMatchObject({
      apply: true,
      decision: { action: "allow", reason: APP_WRITE },
    });
    expect(decide(write, { mode: "observe", rules: [], home: HOME })).toMatchObject({
      apply: false,
      decision: { action: "escalate" },
    });
  });

  it("a destructive tool or one without hints asks the owner", () => {
    const destructive = decide(app({ ...none, update: true, destructive: true }), {
      mode: "assist",
      rules: [],
      home: HOME,
    });
    expect(destructive).toMatchObject({
      apply: false,
      decision: { action: "escalate", risk: "high" },
    });
    expect(decide(app(), { mode: "auto", rules: [], home: HOME })).toMatchObject({
      apply: false,
      decision: { action: "escalate" },
    });
    expect(decide(app(none), { mode: "auto", rules: [], home: HOME }).apply).toBe(false);
  });

  it("the owner's rules come first", () => {
    const denyGmail: Rule = {
      ...allowAll,
      id: "r-g",
      action: "deny",
      match: { toolKind: "app", command: "GMAIL_*" },
    };
    const r = decide(app({ ...none, readOnly: true }, "GMAIL_FETCH_EMAILS"), {
      mode: "assist",
      rules: [denyGmail],
      home: HOME,
    });
    expect(r).toMatchObject({ apply: true, decision: { action: "deny" }, ruleId: "r-g" });
    const allowDelete: Rule = {
      ...allowAll,
      id: "r-d",
      match: { toolKind: "app", command: "GMAIL_DELETE_*" },
    };
    const d = decide(app({ ...none, destructive: true }, "GMAIL_DELETE_MESSAGE"), {
      mode: "assist",
      rules: [allowDelete],
      home: HOME,
    });
    expect(d).toMatchObject({ apply: true, decision: { action: "allow" }, ruleId: "r-d" });
  });
});

describe("connection actions the owner chose (ADR 0114)", () => {
  const ctx = (
    choices: Record<string, "ask" | "allow">,
    over: Partial<Parameters<typeof decide>[1]> = {},
  ): Parameters<typeof decide>[1] => ({
    mode: "assist",
    rules: [],
    home: HOME,
    actionChoices: () => choices,
    ...over,
  });
  const send = item({ command: "lark-cli im +send --chat x --text hi" });
  const read = item({ command: "lark-cli im +messages-search --query 周报" });
  const gmailSend = item({
    kind: "app",
    command: "GMAIL_SEND_EMAIL",
    appHints: { readOnly: false, create: true, update: false, destructive: false },
  });

  it("lets a send the owner set to 不问 run without a card", () => {
    const result = decide(send, ctx({ "lark:im:write": "allow" }));
    expect(result).toMatchObject({ apply: true, decision: { action: "allow" } });
    expect(result.decision.reason).toBe(`${OWNER_LETS}lark:im:write`);
    expect(decide(gmailSend, ctx({ "app:GMAIL_SEND_EMAIL": "allow" }))).toMatchObject({
      apply: true,
      decision: { action: "allow" },
    });
  });

  it("asks before a read the owner set to 问我, in every mode", () => {
    for (const mode of ["assist", "auto"] as const) {
      const result = decide(read, ctx({ "lark:im:read": "ask" }, { mode }));
      expect(result.apply).toBe(false);
      expect(result.decision.reason).toBe(`${OWNER_ASKS}lark:im:read`);
    }
    expect(decide(read, ctx({}))).toMatchObject({ apply: true, decision: { action: "allow" } });
  });

  it("keeps asking for a send set to 不问 in observe mode and on a pull request turn", () => {
    expect(decide(send, ctx({ "lark:im:write": "allow" }, { mode: "observe" })).apply).toBe(false);
    const prTurn = decide(
      send,
      ctx(
        { "lark:im:write": "allow" },
        { pullRequestTurn: { branches: ["fix"], currentBranch: () => "fix" } },
      ),
    );
    expect(prTurn.apply).toBe(false);
    expect(prTurn.decision.reason).toContain(PR_TURN);
  });

  it("lets nothing run that the owner did not name: a push in the same command asks", () => {
    const both = item({ command: "lark-cli im +send --text hi && git push" });
    const result = decide(both, ctx({ "lark:im:write": "allow" }));
    expect(result.apply).toBe(false);
    expect(result.decision.reason.startsWith(LEAVES_MAC)).toBe(true);
  });

  it("lets a send the owner named for this task pass even when set to 问我", () => {
    const result = decide(send, ctx({ "lark:im:write": "ask" }, { allowedSteps: ["send"] }));
    expect(result).toMatchObject({ apply: true, decision: { action: "allow" } });
  });

  it("asks about lark-cli it cannot read when any 飞书 action is set to 问我", () => {
    const wrapped = item({ command: `bash -c "lark-cli im +messages-search --query x"` });
    expect(decide(wrapped, ctx({ "lark:im:read": "ask" })).apply).toBe(false);
    expect(decide(wrapped, ctx({})).apply).toBe(true);
  });

  it("keeps an owner's deny rule and the guard list above 不问", () => {
    const denyLark: Rule = {
      ...allowAll,
      id: "r-lark",
      action: "deny",
      match: { command: "lark-cli*" },
    };
    expect(decide(send, ctx({ "lark:im:write": "allow" }, { rules: [denyLark] }))).toMatchObject({
      apply: true,
      decision: { action: "deny" },
    });
    const wipe = item({ command: "rm -rf ~ && lark-cli im +send --text hi" });
    expect(decide(wipe, ctx({ "lark:im:write": "allow" })).apply).toBe(false);
  });

  it("asks when the owner's choices cannot be read", () => {
    const result = decide(read, {
      mode: "assist",
      rules: [],
      home: HOME,
      actionChoices: () => {
        throw new Error("disk");
      },
    });
    expect(result).toMatchObject({ apply: false, decision: { action: "escalate" } });
  });
});
