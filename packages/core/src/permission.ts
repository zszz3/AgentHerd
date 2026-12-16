// Permission requests from an agent: rules decide, or the owner gets an inbox item.

import { randomUUID } from "node:crypto";
import type { PermissionRequest } from "@agentherd/acp-client";
import type { AgentProfile, Item } from "@agentherd/protocol";
import { matchRules, mentionsGitPush, pushPlans, redact, taskPushPlan } from "@agentherd/rules";
import { readActionChoices } from "./action-choices.ts";
import { turnPermits } from "./github-watch.ts";
import { type HerdContext, saveTask } from "./herd-context.ts";
import type { OutsideActionEnd } from "./outside-actions.ts";
import { decide, OWNER_LETS } from "./pipeline.ts";
import { insideTaskCopy, type PublishResult, type PublishTarget } from "./workspace.ts";

/** Show a destination without URL credentials, query parameters or local absolute paths. */
function destinationLabel(url: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    const parsed = new URL(url);
    if (parsed.hostname) return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    url = parsed.pathname;
  }
  if (!/^[a-z]:[\\/]/i.test(url)) {
    const ssh = /^(?:[^@/\\]+@)?([^:/\\]+):([^?#]+)$/.exec(url);
    if (ssh) return `${ssh[1]}:${ssh[2]}`;
  }
  return url.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

export async function onPermission(
  ctx: HerdContext,
  sessionId: string,
  profile: AgentProfile,
  cwd: string,
  request: PermissionRequest,
): Promise<void> {
  const { opts, store, clock } = ctx;
  const following = ctx.following.get(sessionId);
  const workspace = following?.workspace;
  const command = request.toolCall.command;
  const pathContext = { cwd, home: opts.userHome };
  const plans =
    command === undefined || workspace?.kind !== "copy" || request.toolCall.kind === "app"
      ? []
      : pushPlans(command, pathContext);
  const copyPush =
    workspace?.kind === "copy" &&
    request.toolCall.kind !== "app" &&
    command !== undefined &&
    (Boolean(plans?.length) || mentionsGitPush(command));
  const item: Item = {
    id: randomUUID(),
    sessionId,
    profileId: profile.id,
    cwd,
    kind: "permission",
    state: "open",
    createdAt: clock.now().toISOString(),
    toolCall: request.toolCall,
    title: request.toolCall.title,
    body: request.toolCall.command ?? request.toolCall.paths.join("\n"),
    risk: "medium",
  };
  const result = decide(item, {
    mode: ctx.mode(),
    rules: store.listRules(),
    home: opts.userHome,
    protectedPaths: opts.protectedPaths,
    protectedLocationFiles: opts.protectedLocationFiles,
    ...(opts.extraGuards === undefined ? {} : { extraGuards: opts.extraGuards }),
    ...(opts.secrets === undefined ? {} : { secrets: opts.secrets }),
    ...turnPermits(ctx, sessionId),
    actionChoices: () => readActionChoices(store),
    inTaskCopy: copyPush,
  });
  const { webFetchUrl } = result;
  if (webFetchUrl !== undefined) {
    // Rules and guards saw the original call. Display the validated URL first, without the
    // unverified title or raw input. Keep command and path context for a guard hit.
    item.title = "WebFetch";
    item.body =
      webFetchUrl === null
        ? ""
        : [webFetchUrl, request.toolCall.command, ...request.toolCall.paths]
            .filter((line) => line !== undefined)
            .join("\n");
    item.toolCall = { kind: request.toolCall.kind, title: item.title, paths: [] };
  }
  item.risk = result.decision.risk;
  store.insertItem(item);
  if (result.suggestion !== undefined) {
    const { action, reason, confidence } = result.suggestion;
    store.audit("item.suggestion", { itemId: item.id, action, reason, confidence });
  }

  const now = () => clock.now().toISOString();
  if (webFetchUrl !== undefined && (webFetchUrl === null || copyPush) && !result.apply) {
    // A request cannot authorize both a fetch and a separate task-branch publication.
    request.respond({ kind: "cancelled" });
    store.updateItem(item.id, { state: "expired", decidedAt: now() });
    store.audit("permission.cancelled", {
      itemId: item.id,
      reason: copyPush
        ? "conflicting WebFetch and task push metadata"
        : "WebFetch destination unavailable",
      decisionReason: result.decision.reason,
    });
    return;
  }
  if (result.apply && (!copyPush || result.decision.action === "deny")) {
    const action = result.decision.action;
    const answered = (action === "allow" || action === "deny") && request.respond({ kind: action });
    if (answered) {
      store.insertDecision(result.decision, {
        ...(result.ruleId === undefined ? {} : { ruleId: result.ruleId }),
        createdAt: now(),
      });
      store.updateItem(item.id, { state: "decided", decidedAt: now() });
      store.audit("item.decided", { itemId: item.id, source: "rule", action });
      // Requests approved only because they are not a mass delete are in the audit log; the
      // report lists decisions made by the owner's rules and actions the owner let run (ADR 0114).
      const f = ctx.following.get(sessionId);
      if (f !== undefined && result.ruleId !== undefined) {
        f.task.automaticDecisions.push(
          ctx.texts.byRule(action === "allow", result.ruleId, item.body || item.title),
        );
      } else if (f !== undefined && result.decision.reason.startsWith(OWNER_LETS)) {
        f.task.automaticDecisions.push(ctx.texts.appWrite(item.body || item.title));
      }
    } else {
      store.updateItem(item.id, { state: "expired", decidedAt: now() });
    }
    return;
  }

  let target: PublishTarget | undefined;
  let detail: string | undefined;
  let withoutTarget: PublishResult = { kind: "held", reason: "unsupported-form" };
  if (copyPush && workspace !== undefined && command !== undefined) {
    try {
      const plan = taskPushPlan(command, pathContext);
      if (plans?.some(({ dir }) => dir !== null && !insideTaskCopy(dir, workspace))) {
        withoutTarget = { kind: "held", reason: "outside-copy" };
      } else if (plan?.dir != null) {
        const resolved = await ctx.workspaces.publishTarget(
          workspace,
          plan.dir,
          plan.remote,
          plan.branches[0],
        );
        if (resolved === "outside-copy") {
          withoutTarget = { kind: "held", reason: "outside-copy" };
        } else if (resolved !== undefined) {
          detail = ctx.texts.taskPublishTarget(
            resolved.remote,
            resolved.branch,
            destinationLabel(resolved.pushUrl),
          );
          target = resolved;
        }
      }
    } catch {
      withoutTarget = { kind: "failed", message: "git" };
    }
    if (request.answered || following?.ended) {
      request.respond({ kind: "deny" });
      store.updateItem(item.id, { state: "expired", decidedAt: now() });
      return;
    }
    if (detail === undefined) {
      detail =
        withoutTarget.kind === "held"
          ? ctx.texts.taskPublishHeld(withoutTarget.reason)
          : ctx.texts.taskPublishFailed("git");
    }
  }

  ctx.registry.set(sessionId, "waiting-approval");
  const respond = (answer: "allow" | "deny") => {
    const ok = request.respond({ kind: answer });
    if (ok) ctx.registry.set(sessionId, "working");
    return ok;
  };
  await ctx.inbox.add(
    item,
    {
      answer: (answer) => {
        if (!copyPush || following === undefined || workspace === undefined) return respond(answer);
        if (answer !== "allow" || request.answered) return respond("deny");
        return (async () => {
          const taskId = following.task.id;
          const auditTarget =
            target === undefined ? {} : { remote: target.remote, branch: target.branch };
          // The push leaves the Mac: recorded before, settled after (ADR 0115).
          const recorded =
            target === undefined
              ? undefined
              : recordAction(ctx, taskId, `git push ${target.remote} ${target.branch}`);
          let published: PublishResult;
          try {
            published =
              target === undefined
                ? withoutTarget
                : await ctx.workspaces.publish(workspace, {
                    ...target,
                    taskId,
                    taskTitle: redact(following.task.title, opts.secrets),
                    beforePush: () => {
                      if (request.answered || following.ended) return "cancelled";
                      if (
                        ctx.mode() !== "observe" &&
                        matchRules(store.listRules(), item, opts.userHome)?.action === "deny"
                      )
                        return "denied-by-rule";
                    },
                  });
          } catch (error) {
            recorded?.("unsure");
            throw error;
          }
          recorded?.(published.kind === "pushed" ? "done" : "failed");
          if (
            published.kind !== "pushed" &&
            (published.kind === "cancelled" || request.answered || following.ended)
          ) {
            respond("deny");
            return { answered: false };
          }
          const answered = respond("deny");
          if (published.kind === "pushed") {
            saveTask(ctx, following);
            store.audit("publish.pushed", {
              taskId,
              ...auditTarget,
              commit: published.commit,
              paths: published.files,
            });
            return {
              answered: true,
              final: redact(
                ctx.texts.taskPublished(published.remote, published.branch, published.files.length),
                opts.secrets,
              ),
            };
          }
          if (published.kind === "held") {
            store.audit("publish.held", {
              taskId,
              ...auditTarget,
              reason: published.reason,
              paths: published.paths,
            });
            return {
              answered,
              final: redact(
                ctx.texts.taskPublishHeld(published.reason, published.paths),
                opts.secrets,
              ),
            };
          }
          store.audit("publish.failed", { taskId, ...auditTarget, reason: published.message });
          return { answered, final: ctx.texts.taskPublishFailed(published.message) };
        })();
      },
    },
    result.decision.reason,
    following?.task.title,
    false,
    detail,
  );
}

/** Records a publish before it runs; the returned function settles it. Never throws. */
function recordAction(
  ctx: HerdContext,
  taskId: string,
  title: string,
): ((end: OutsideActionEnd) => void) | undefined {
  const now = () => ctx.clock.now().toISOString();
  try {
    const id = ctx.store.actions.start({ taskId, kind: "publish", title, at: now() });
    return (end) => {
      try {
        ctx.store.actions.settle(id, end, now());
      } catch (error) {
        ctx.store.audit("actions.error", { taskId, message: (error as Error).message });
      }
    };
  } catch (error) {
    ctx.store.audit("actions.error", { taskId, message: (error as Error).message });
    return undefined;
  }
}
