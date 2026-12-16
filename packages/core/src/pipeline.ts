// Approval pipeline (docs/spec/04-herder.md §3, ADR 0056): mass deletes and forwarded ZCode
// WebFetch calls go to the owner. Other steps that leave the Mac ask unless the owner allowed
// them for the task. A connection action asks or runs as the owner chose for it (ADR 0114).
// Owner rules apply where permitted; anything else is approved outside observe.
// In observe mode rules only suggest decisions. Any failure escalates; no error leads to allow.

import {
  type Decision,
  type Item,
  type Mode,
  type Rule,
  type ToolCallInfo,
  ZCODE_PROFILE,
} from "@agentherd/protocol";
import {
  callActions,
  type ExtraGuard,
  guardCheck,
  massDeleteCheck,
  matchRules,
  mentionsGitPush,
  type OutboundResult,
  type OutboundStep,
  outboundCheck,
  pushPlans,
  redact,
} from "@agentherd/rules";

export interface PipelineContext {
  mode: Mode;
  rules: readonly Rule[];
  home: string;
  protectedPaths?: readonly string[] | undefined;
  protectedLocationFiles?: readonly string[] | undefined;
  inTaskCopy?: boolean;
  extraGuards?: readonly ExtraGuard[];
  /** Values the approval card redacts. */
  secrets?: Record<string, string>;
  /** Steps leaving the Mac that the owner allowed for this task (ADR 0056). */
  allowedSteps?: readonly OutboundStep[];
  /**
   * Set when a pull request woke the turn (ADR 0064): of the allowed steps, only a push to one of
   * these branches runs without asking.
   */
  pullRequestTurn?: {
    branches: readonly string[];
    /** The branch checked out in a folder, for a push that names none. */
    currentBranch: (dir: string) => string | undefined;
  };
  /**
   * What the owner chose for each connection action, by key (ADR 0114). Read inside the
   * pipeline, so a failure to read them asks the owner.
   */
  actionChoices?: () => Readonly<Record<string, ActionChoice>>;
}

/** Ask the owner before a connection action runs, or let it run (ADR 0114). */
export type ActionChoice = "ask" | "allow";

/** Reason prefix of an action the owner wants to be asked about (ADR 0114). */
export const OWNER_ASKS = "you asked to be asked: ";
/** Reason prefix of an action the owner lets run without asking (ADR 0114). */
export const OWNER_LETS = "you let it run: ";

/** Reason prefix of a step that leaves the Mac. */
export const LEAVES_MAC = "leaves the Mac: ";
/** Reason suffix of an allowed step that asks because a pull request woke the turn (ADR 0064). */
export const PR_TURN = " [pull request turn]";
export const TASK_COPY_PUSH = " [task copy]";

export interface PipelineResult {
  decision: Decision;
  /** Apply `decision` to the agent now. False normally sends the item to the owner. */
  apply: boolean;
  /** Set when the pipeline found something but did not apply it (observe mode). */
  suggestion?: Decision;
  ruleId?: string;
  /** Present for ZCode WebFetch; null means no destination is safe to show on a card. */
  webFetchUrl?: string | null;
}

/** Reason of a request approved because it is not a mass delete. */
export const AUTO_APPROVED = "auto-approved";

function escalate(item: Item, risk: Decision["risk"], reason: string): Decision {
  return {
    itemId: item.id,
    action: "escalate",
    confidence: 0,
    risk,
    source: "rule",
    reason,
    precedents: [],
  };
}

/** Reason of a read-only app call approved by its hints. */
export const APP_READ = "app read";
/** Reason of an app call that writes but deletes nothing, approved by its hints. */
export const APP_WRITE = "app write";

const allowBy = (item: Item, reason: string): PipelineResult => ({
  decision: {
    itemId: item.id,
    action: "allow",
    confidence: 1,
    risk: "low",
    source: "rule",
    reason,
    precedents: [],
  },
  apply: true,
});

/**
 * An app call no rule matched (docs/spec/09-agent-tools.md §3): read-only tools run in every
 * mode; writes that delete nothing run outside observe (the owner asked for them in the task);
 * destructive tools and tools without hints go to the owner.
 */
function appDefault(item: Item, mode: Mode): PipelineResult {
  const hints = item.toolCall?.appHints;
  if (hints === undefined) {
    return { decision: escalate(item, "medium", "app tool without hints"), apply: false };
  }
  if (hints.destructive) {
    return {
      decision: escalate(item, "high", "app tool that deletes or overwrites"),
      apply: false,
    };
  }
  if (hints.readOnly && !hints.create && !hints.update) return allowBy(item, APP_READ);
  if (!hints.create && !hints.update) {
    return { decision: escalate(item, "medium", "app tool without hints"), apply: false };
  }
  if (mode === "observe") {
    return { decision: escalate(item, "medium", "observe mode; app tool writes"), apply: false };
  }
  return allowBy(item, APP_WRITE);
}

/**
 * A turn a pull request woke may only push to that pull request's branch (ADR 0064): what the
 * owner allowed when the task started was for the work they asked for, not for whatever someone
 * writes on the pull request later.
 */
function pullRequestMayDo(item: Item, out: OutboundResult, ctx: PipelineContext): boolean {
  const pr = ctx.pullRequestTurn;
  if (pr === undefined) return true;
  const command = item.toolCall?.command;
  if (out.step !== "push" || item.toolCall?.kind === "app" || command === undefined) return false;
  const plans = pushPlans(command, { cwd: item.cwd, home: ctx.home });
  if (plans === undefined || plans.length === 0) return false;
  return plans.every((plan) => {
    if (plan.wide !== undefined || plan.dir === null) return false;
    const targets = [...plan.branches];
    if (plan.current) {
      const branch = pr.currentBranch(plan.dir);
      if (branch === undefined) return false;
      targets.push(branch);
    }
    return targets.length > 0 && targets.every((b) => pr.branches.includes(b));
  });
}

/** The ACP approval can label WebFetch `other`, even when the tool update says `fetch`. */
function isZCodeWebFetch(profileId: string, call: ToolCallInfo): boolean {
  return (
    profileId === ZCODE_PROFILE &&
    (call.kind === "fetch" ||
      call.title === "WebFetch" ||
      call.title.startsWith("WebFetch:") ||
      call.title === "工具权限 (WebFetch)")
  );
}

/** Titles can contain prompt previews, not destinations. Use only the structured URL. */
function webFetchDestination(
  call: ToolCallInfo,
  secrets: PipelineContext["secrets"],
): string | null {
  const input = call.rawInput;
  if (typeof input !== "object" || input === null || !("url" in input)) return null;
  const value = input.url;
  if (
    typeof value !== "string" ||
    !/^https?:\/\/[^/]/i.test(value) ||
    /[\p{White_Space}\p{Cc}\p{Cf}\\`]/u.test(value)
  ) {
    return null;
  }
  const url = URL.parse(value);
  if (url === null || url.username !== "" || url.password !== "") return null;
  return redact(value, secrets) === value ? value : null;
}

function decideUnsafe(
  item: Item,
  ctx: PipelineContext,
  webFetchUrl: string | null | undefined,
): PipelineResult {
  if (item.kind !== "permission") {
    return { decision: escalate(item, "medium", "not a permission request"), apply: false };
  }
  if (item.toolCall !== undefined && item.toolCall.kind !== "app") {
    const where = {
      cwd: item.cwd,
      home: ctx.home,
      protectedPaths: ctx.protectedPaths,
      protectedLocationFiles: ctx.protectedLocationFiles,
    };
    // A mass delete always goes to the owner, in every mode, whatever the rules say.
    const mass = massDeleteCheck(item.toolCall, where);
    if (mass.hit) {
      return { decision: escalate(item, "high", `mass delete: ${mass.reason}`), apply: false };
    }
    // Declared data paths and owner-configured entries always ask. The other built-ins
    // remain in the Herder path check, not this approval pipeline.
    const guard = guardCheck(item.toolCall, where, ctx.extraGuards, "configured");
    if (guard.hit) {
      return { decision: escalate(item, "high", `guard list: ${guard.reason}`), apply: false };
    }
  }
  const hit = matchRules(ctx.rules, item, ctx.home);
  const deniedByRule = hit?.action === "deny" && ctx.mode !== "observe";
  if (
    !deniedByRule &&
    ctx.inTaskCopy &&
    item.toolCall !== undefined &&
    item.toolCall.kind !== "app"
  ) {
    const command = item.toolCall.command;
    if (command !== undefined) {
      const plans = pushPlans(command, { cwd: item.cwd, home: ctx.home });
      if (plans?.length || mentionsGitPush(command)) {
        return {
          decision: escalate(
            item,
            "high",
            `${LEAVES_MAC}push: pushes to a remote${TASK_COPY_PUSH}`,
          ),
          apply: false,
        };
      }
    }
  }
  // A step that leaves the Mac asks in every mode, unless the owner allowed it for this task or
  // let that action run (ADR 0114). Only an owner's deny rule beats it; allow rules do not.
  /** Keys of the actions the owner let run, when they let every action of this call run. */
  let lets: string[] | undefined;
  if (item.toolCall !== undefined && !deniedByRule) {
    // WebFetch needs a decision for this request; only an enforced deny is stricter.
    if (webFetchUrl !== undefined) {
      return {
        decision: escalate(
          item,
          "high",
          webFetchUrl === null
            ? "WebFetch destination unavailable"
            : `${LEAVES_MAC}fetch: requests a remote URL`,
        ),
        apply: false,
      };
    }
    const choices = ctx.actionChoices?.() ?? {};
    const acts = callActions(item.toolCall);
    const allowed = ctx.allowedSteps ?? [];
    // The owner let every action of this call run (ADR 0114); never in observe mode.
    if (
      ctx.mode !== "observe" &&
      acts.actions.length > 0 &&
      !acts.uncovered &&
      acts.actions.every((a) => choices[a.key] === "allow")
    ) {
      lets = acts.actions.map((a) => a.key);
    }
    const out = outboundCheck(item.toolCall);
    if (out !== undefined && lets === undefined && !allowed.includes(out.step)) {
      return {
        decision: escalate(item, "high", `${LEAVES_MAC}${out.step}: ${out.reason}`),
        apply: false,
      };
    }
    if (out !== undefined && !pullRequestMayDo(item, out, ctx)) {
      return {
        decision: escalate(item, "high", `${LEAVES_MAC}${out.step}: ${out.reason}${PR_TURN}`),
        apply: false,
      };
    }
    // An action the owner wants to be asked about asks in every mode, unless it is a step that
    // leaves the Mac which the owner allowed for this task (ADR 0056, 0114).
    const asked = acts.actions.find(
      (a) => choices[a.key] === "ask" && !(a.step !== undefined && allowed.includes(a.step)),
    );
    if (asked !== undefined) {
      return { decision: escalate(item, "medium", `${OWNER_ASKS}${asked.key}`), apply: false };
    }
    // lark-cli in a command that cannot be read: any 飞书 action the owner wants asked about asks.
    if (
      acts.unreadLark &&
      Object.entries(choices).some(([key, choice]) => key.startsWith("lark:") && choice === "ask")
    ) {
      return { decision: escalate(item, "medium", `${OWNER_ASKS}lark-cli`), apply: false };
    }
  }
  if (lets !== undefined && hit?.action !== "deny") {
    return allowBy(item, `${OWNER_LETS}${lets.join(", ")}`);
  }
  if (hit === null) {
    if (item.toolCall?.kind === "app") return appDefault(item, ctx.mode);
    if (ctx.mode === "observe") {
      return { decision: escalate(item, "medium", "no rule matched"), apply: false };
    }
    return {
      decision: {
        itemId: item.id,
        action: "allow",
        confidence: 1,
        risk: "low",
        source: "rule",
        reason: AUTO_APPROVED,
        precedents: [],
      },
      apply: true,
    };
  }
  const ruled: Decision = {
    itemId: item.id,
    action: hit.action,
    confidence: 1,
    risk: "low",
    source: "rule",
    reason: `rule ${hit.rule.id}`,
    precedents: [],
  };
  if (ctx.mode === "observe") {
    return {
      decision: escalate(item, "low", `observe mode; rule ${hit.rule.id} would ${hit.action}`),
      apply: false,
      suggestion: ruled,
      ruleId: hit.rule.id,
    };
  }
  return { decision: ruled, apply: true, ruleId: hit.rule.id };
}

export function decide(item: Item, ctx: PipelineContext): PipelineResult {
  let webFetchUrl: string | null | undefined;
  try {
    const call = item.toolCall;
    if (item.kind === "permission" && call !== undefined && isZCodeWebFetch(item.profileId, call)) {
      webFetchUrl = null;
      webFetchUrl = webFetchDestination(call, ctx.secrets);
    }
    const result = decideUnsafe(item, ctx, webFetchUrl);
    // Defense in depth: only a rule may produce an applied decision here.
    if (result.apply && result.decision.source !== "rule") {
      return {
        decision: escalate(item, "high", "pipeline produced an unexpected decision"),
        apply: false,
        ...(webFetchUrl === undefined ? {} : { webFetchUrl }),
      };
    }
    return webFetchUrl === undefined ? result : { ...result, webFetchUrl };
  } catch (error) {
    return {
      decision: escalate(item, "high", `pipeline error: ${(error as Error).message}`),
      apply: false,
      ...(webFetchUrl === undefined ? {} : { webFetchUrl }),
    };
  }
}
