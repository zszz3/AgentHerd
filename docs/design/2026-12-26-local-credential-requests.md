# Local credential requests

**Proposed** on 2026-12-26 for [#315](https://github.com/zszz3/AgentHerd/issues/315),
following the [scope suggested in the issue](https://github.com/zszz3/AgentHerd/issues/315#issuecomment-8030718598).
See [ADR 0141](../adr/0141-the-host-uses-a-credential-for-one-operation.md).
[Implementation approved on 2026-12-28](https://github.com/zszz3/AgentHerd/issues/315#issuecomment-8143226470)
for the measured Codex pair. See the [runtime spec](../spec/09-agent-tools.md#3l-one-github-actions-run-on-githubcom).

## The first connector reads GitHub Actions runs on GitHub.com

> Ask Codex whether workflow run ID 123456789 passed.

Only the owner can set or change the service address and repository for a project in
local settings on the computer running the task. For this first connector the only
address is `https://api.github.com`. Suppose the owner maps this project to the private
repository `example/paint`. The Host uses the task's project id to look up that mapping.
The agent cannot choose or override it. A missing or ambiguous mapping stops the call.

The pet offers **Review locally**. Its private window shows the task, agent, project,
token type, expiry and the exact request.

`GET https://api.github.com/repos/example/paint/actions/runs/123456789`

The owner enters a fine-grained token in the masked field and clicks **Approve this read
and use the token once**. The token needs read access to Actions in this repository.
The owner can also deny or close the window. The Host saves no token.

Codex gets, for example, `{"status":"completed","conclusion":"failure"}`. An unfinished
run can return `{"status":"in_progress","conclusion":null}`. There is no polling or
lookup of jobs, steps or logs.

## Request protocol

1. **Task → Host.** During a live ACP turn the task calls
   `tool_call("GITHUB_ACTIONS_READ_RUN", {"run_id":123456789})` through the
   [task gateway](../spec/09-agent-tools.md). The only argument is the positive integer
   [run ID](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#github-context).
   Never substitute the workflow's run number. Reject extra fields, batches, direct calls
   and plugins. The Herder can delegate the read but cannot request or approve credential use.
2. **Host → pet.** Keep the call open. The Host binds a fresh private ID to the authenticated
   task, session, turn and call, the owner, channel binding, task home, connector revision,
   project mapping, operation and exact arguments. Keep this in memory. Render the full
   operation from the data used for dispatch. Refuse a truncated or redacted preview.
3. **Owner → Host.** Only the current private window may submit the password or token.
   Electron main checks its visible top-level document and sends the decision over a private
   port to the Host utility process it started. The Host checks the request ID, window
   generation and one-time nonce. Clear the field on submission. No private port means
   no dispatch. The agent receives no private ID or credential handle.
4. **Host → service → task.** Recheck the mapping, binding, permissions, turn, call,
   document and deadline. The built-in Host connector atomically claims the request and
   immediately calls [Get a workflow run](https://docs.github.com/en/rest/actions/workflow-runs#get-a-workflow-run)
   once. Reject replays. Validate both result fields against fixed lists, allowing a null
   conclusion. Return a fixed error code on failure.

## Who can decide

Run the guard list first. A hit can only escalate. Apply the
[approval pipeline](../spec/04-herder.md#3-approval-pipeline) to the underlying operation.
For this route an explicit deny always blocks, even when a guard asks. Errors and unclear
decisions escalate to the owner. No failure grants permission.

| Permission for the operation | What the owner must do |
| --- | --- |
| Already allowed, including by a [connection action choice](../adr/0114-the-owner-sets-each-connection-action.md) | Confirm credential use once in the private window, in every mode. |
| The pet may approve it | One private confirmation can approve the operation and consent to credential use together. |
| Only the bound channel may approve it | Require that approval before opening the window. Keep [exact approvals](../spec/05-channels.md#approval-sources) and their previews on the original bound card. |

The pet and bound Feishu chat share eligible ordinary items under the
[binding rules](../adr/0127-the-app-is-agentherds-own-channel.md). The first valid owner
answer closes all copies of that item. Deny or skip ends the whole request. If an ordinary
allow wins, discard any stale combined submission and ask locally for credential use alone.

When only the credential is missing, an eligible bound Feishu chat shows “Continue in
the pet on the computer running this task.” The notice has no input or approval button.
Never ask for a credential in chat. A [relay](../adr/0019-relay-verbatim-board-and-reports.md)
can pass text through verbatim. No rule, Reviewer, task grant, reply, shortcut or bulk
answer can consent to credential use.

## If the agent stops waiting

Start the [inbox timeout](../spec/05-channels.md) (default 60 minutes) when the Host
creates the request, including queue time. Shorten it to leave time for the read and
reply before an earlier client deadline. Opening the window or sending a reminder never
extends the wait.

The [Windows measurements](https://github.com/zszz3/AgentHerd/issues/315#issuecomment-8140506417)
found a 300-second limit for Codex 0.165.0 with codex-acp 2.5.0. The Host cuts off
confirmation at 280 seconds or earlier. A client can silently stop waiting. The Host
cannot detect that, so the item and window may remain open until the cutoff. Only enable
clients for which the Host can set a safe limit.

**Before dispatch.** Invalidate the request (`not-sent`) on a reported timeout,
cancellation, disconnect, local expiry or the end of the task or turn. Match cancellation
by socket and typed call ID. Close the pending item and private window, clear the field
and reject late submissions. Show the reason in the pet and update any Feishu notice,
for example “The tool call timed out. Nothing was sent to GitHub.” Also cancel on refusal,
a window reload or close, loss of the private port, or a change to the mapping, binding
or policy.

**After dispatch.** Cancellation cannot recall the read. Report a known result to the
owner, including an explicit rejection (`rejected`). If the service reply is lost,
report `unsure` and ask the owner to check GitHub. Drop credentials on every exit. Never
follow redirects, retry automatically or restore a pending request.

[ADR 0115](../adr/0115-outside-actions-are-recorded.md) excludes read-only app calls.
This proposal adds a local attempt record for the read with only task ID, action, decision
source, time and state. Mark it before sending and settle it afterwards. On restart report an
unsettled record as `unsure`. Recording grants no permission and never blocks the call.
Without a record, the Host cannot reconstruct the outcome.

## Threat model

- **Untrusted callers.** Use a sandboxed, isolated window with a narrow preload, no Node
  access, remote content or navigation. A CLI Host, generic local API, ordinary renderer
  or paired device cannot submit. No secret passes through MCP, a plugin, a shell, a file,
  process arguments, the environment or standard input. Keep no session cookie for later use.
- **Service echoes and errors.** Trust the named service to receive the credential. Treat
  its output as untrusted. Discard raw bodies, headers and exceptions inside the connector.
  Check for the submitted value while the call is live. Apply the
  [redaction helper](../spec/06-security.md#2-secrets) before display, logging or storage.
  Keep secrets and private window data out of prompts, transcripts, cards, notifications,
  reports, memory, logs, `herd.db`, its change log and snapshots.
- **Other devices.** [Shared task state](../spec/02-architecture.md#8-several-devices)
  can include a report and pending approvals. Exclude private requests, previews and
  consent from `task.state` and device queues. Only the task's home can use the credential.
  The private window cannot protect a compromised desktop or prove a human clicked.

## E2E scenarios

Use `mock-agent`, `channel-fake`, an owned desktop window and a fake service that counts
calls. Generate a harmless marker in memory. See [delivery](../spec/07-delivery.md#codex-desktop-acceptance).

| Exercise | Expected observation |
| --- | --- |
| Confirm the same run twice concurrently, then replay for another ID or turn | One GET for the displayed repository and run ID. Only status and conclusion return. A pending run keeps its null conclusion. |
| Send a repository or URL override, omit the local mapping or change it during review | Zero calls. The old preview cannot authorize a different target. |
| Race a Feishu refusal against local confirmation in both orders | Refusal first gives zero calls. Local confirmation first gives one. Both copies close. |
| Combine a guard hit with a deny rule. Then remove the deny and set the action to run without asking | The deny blocks. The guard still escalates in the second case. |
| Try the wrong owner, a paired device, the local API and a retired window. Try a channel-only approval from the pet | Zero calls. A valid bound-channel approval still waits for private input. |
| Allow the read in Feishu, then signal an early tool timeout, cancel or disconnect before submission | Feishu points to the task computer. The item and window close. Both entries show nothing was sent. A late submission gives zero calls. |
| Stop waiting silently with the socket open | The item and window close at the shorter cutoff. Zero calls after a late answer. |
| Expire in the queue, skip or close the window | Zero calls, including after a reminder or restart. |
| Cancel after dispatch, then return a rejection or lose the reply | One attempt. The owner sees rejected or unsure respectively. No retry, even on restart. |
| Return a redirect | No call to the second destination. |
| Echo the marker in split responses and errors. Inspect agent output, prompts, first and retried deliveries, logs, database, snapshots and device queues | No marker or raw service text in any of them. |
