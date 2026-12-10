# 0115. Outside actions are recorded, and a restart says which ones are unsure

- Status: Accepted
- Date: 2026-12-08
- Changes: [0040](0040-ask-before-continuing-cut-off-tasks.md) (the question after a restart
  names the outside actions whose result is unsure, and a continued task is told to check them
  first)
- Related: [0007](0007-tiered-decisions-fail-open-to-human.md),
  [0019](0019-relay-verbatim-board-and-reports.md),
  [0056](0056-leaving-the-mac-asks-and-questions-close.md),
  [0111](0111-a-task-push-publishes-a-clean-branch.md),
  [0114](0114-the-owner-sets-each-connection-action.md)

## Context

AgentHerd knows when a step that leaves the Mac was allowed, but not whether it happened.

- The outbox sends a message to the owner and deletes its row after the channel took it. A crash
  between the two sends the same message again after the next start.
- A task can send an e-mail through an app tool, push a branch or post a 飞书 message. When
  AgentHerd or the agent stops in the middle, nobody knows whether it went out. After a restart
  the Herder asks whether to continue (ADR 0040), and the task carries on from what it remembers.
  It can do the same send twice, or skip one that never went out.
- The owner sees what was approved (自动放行记录), not what was done.

## Decision

1. **Messages to the owner carry a key.** Each outbox row's id goes to the channel as the
   message's key (`Channel.send(view, { key })`). The channel sends one message per key and
   returns the first message on a repeat. Feishu passes it as the `uuid` of
   `im/v1/messages` (create and reply), which Feishu keeps for one hour; the reply and its fallback
   send, and the plain-card retry, use keys of their own so one attempt cannot swallow another. A
   channel that cannot keep keys ignores them.
2. **Outside actions are recorded in `herd.db` (table `actions`)** before they run and settled
   after:
   - an app tool that is not read-only, called by a task through AgentHerd's gateway (Composio,
     小红书, 知乎, 企业微信, 钉钉, plugins);
   - a command the agent runs whose step leaves the Mac (`outboundCheck`) or that makes or changes
     a 飞书 file (`lark-cli` new file or change), as the agent reports it (ACP `tool_call`, then
     its status). A push from a task copy is not recorded here: AgentHerd publishes it;
   - a task branch AgentHerd publishes (ADR 0111).
   Each record has the task, a short title (secrets redacted, at most 300 characters) and a state:
   `started`, `done`, `failed` or `unsure`.
3. **A record whose result nobody saw becomes `unsure`.** That is a `started` record when
   AgentHerd starts again, a command still running when its agent exits, and an app call that
   timed out or lost its connection. An app call that returned an error is `failed`.
4. **The restart question names them.** Under each task in the 「要不要接着做」 question (ADR 0040)
   go the actions whose result is unsure. When the task gets its next prompt, AgentHerd adds a
   labeled part that lists them and says: check whether each one happened before doing it again;
   do not do again what already happened. The note goes once per record.
5. **The owner sees them per task.** The task page lists the task's outside actions with their
   state. The report card adds one line only when an action of that task is unsure and was not
   named to the owner yet.
6. **Fail toward the human (ADR 0007).** Recording never blocks or allows anything. When the
   record cannot be written, the action still runs and the failure is audited; the record is
   bookkeeping, not a permission.

## Alternatives

- **Record every tool call.** Reads do not repeat any harm, and the list would bury the few
  actions that matter.
- **Ask a fresh card for each unsure action.** The owner chose to see them in the restart
  question, the one place where they decide whether the task goes on.
- **Retry unsure actions by themselves.** A retry is exactly the duplicate this avoids; only
  the task can check its own effect (sent mail, the remote branch, the chat).
- **Keep a channel-side list of sent keys.** Feishu already keeps them; a local list cannot help
  when the crash comes after Feishu took the message and before the list was written.

## Consequences

- A crash no longer sends a message to the owner twice within an hour of the first try.
- A continued task knows what it may have done already.
- `packages/protocol` changes: `Channel.send` takes optional `SendOptions`. Every channel
  (`channel-feishu`, `channel-fake`, the pet's wrapper) passes or keeps the key.
- `herd.db` schema 20 adds the `actions` table.
- What an agent does outside ACP (a script that sends, a tool it runs without reporting) is not
  recorded.
- Tests: `packages/core/test/outbox.test.ts`, `packages/core/test/actions.test.ts`,
  `packages/core/test/e2e/actions.e2e.test.ts`, `packages/channel-feishu/test`, and the task page
  test in `apps/desktop/test`.
