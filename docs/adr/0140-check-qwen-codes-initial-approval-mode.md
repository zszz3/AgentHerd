# ADR 0140: Check Qwen Code's initial approval mode

- Status: Proposed
- Date: 2026-12-25
- Related: [Issue #329](https://github.com/zszz3/AgentHerd/issues/329),
  [ADR 0125](0125-qwen-code-the-owners-own-install.md) (decision 2),
  [Qwen Code](../spec/03-agents.md#qwen-code)

## Context

The launch flag asks Qwen Code for `default`. A saved session can carry its own mode.
In the [0.29.5 qualification](../../openspec/changes/support-qwen-code-acp/evidence/qualification.md),
a shell write in `auto` ran without a permission request. Both new and loaded sessions
reported their mode in the ACP reply.

## Decision

Keep the launch flag. Only the built-in Qwen Code profile sets the optional
`AgentProfile.initialMode` field to `default`. The host ignores `initialMode` in custom profiles.

Require `modes.currentModeId` to equal `default` exactly in every `session/new` and `session/load`
reply. If `configOptions` also reports the mode, its `currentValue` must agree. It cannot
replace a missing `modes.currentModeId`. Reject malformed or ambiguous reports and keep
agent-supplied values out of errors.

The ACP client checks the reply before returning the session to 验证 or a task. Model
selection, prompts, history replay and MCP tool calls require a successful check. If the
load RPC fails, a replacement must pass its own check. If the load succeeds but the mode
check fails, recovery stops without a replacement.

## Alternatives

- The launch flag alone cannot tell us what the session loaded.
- ZCode's `session/set_mode` path requires `current_mode_update` ([ADR 0112](0112-zcode-the-owners-own-account-behind-zcode-acp.md)).
  Qwen Code 0.29.5 reported changes only through its own notification.

## Consequences

Versions that report the mode only in `configOptions` cannot start or resume work with
this profile. The check covers session setup only. Later mode changes and operations
Qwen Code runs without asking remain outside it.

## Verification

Retested the required `modes.currentModeId` check on 2026-12-25, on Windows with Node 22.23.5
and the installed Qwen Code 0.29.5 CLI. The host check and Core used a temporary home and
project, an OpenAI-compatible model stub on loopback and a fake owner channel.

| Case | Result |
| --- | --- |
| Verify the built-in profile, then change just the launch flag to `auto` | `default` passed and `auto` failed. Neither check called the model. |
| Start a `default` task, finish a turn, stop the Herd and continue with the same database | The original session loaded and the next turn completed. |
| Save a session in `auto` with a test profile, restart with the built-in `--approval-mode default` | Recovery stopped, reported the mismatch to the owner and left no open task. No successful reopen or model request was recorded. |
| Replace the saved session id in the temporary database with an unknown id and continue | The load failed. A replacement passed the check and completed the turn. |

The CLI reported its own modes. The mock agent separately covers missing and conflicting
reports, including a `configOptions` entry that says `default` without `modes.currentModeId`.

On the same machine, a separate run used Qwen Code 0.29.5 and the configured Zhipu
`glm-5.3-flash` service. A local relay sent one synthetic user message to the provider
and handled the CLI's auxiliary request locally. It sent no project files, conversation
history or tool definitions. The provider returned HTTP 200 and the requested marker.
AgentHerd received that marker over ACP with `end_turn` and no permission requests.
A new Qwen Code process loaded the saved session without another provider request.
