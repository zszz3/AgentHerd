# ADR 0141: The Host uses a credential for one operation

- Status: Proposed
- Date: 2026-12-26
- Related: [Issue #315](https://github.com/zszz3/AgentHerd/issues/315),
  [Local credential requests](../design/2026-12-26-local-credential-requests.md),
  [ADR 0114](0114-the-owner-sets-each-connection-action.md),
  [ADR 0127](0127-the-app-is-agentherds-own-channel.md),
  [ADR 0130](0130-each-device-has-its-own-herder.md)

## Context

A task needs a token to check one workflow run. A reply in chat can reach a model or a saved
transcript. Giving the token to the task also lets it use the token for another run.
The owner wants to see and authorize a single use.

## Decision

Only the owner can set or change a project's service address and repository on the
computer running the task. A task can request a fixed operation through the tool catalog.
The owner enters the credential in the pet's private window. Only a built-in Host
connector can send it to the configured service. The agent gets a small, typed result.

Keep permission for the operation separate from consent to use the credential. One click
can cover both only where the pet may already approve the operation. Bind consent to the
current task, session, turn, destination, operation and exact arguments. Spend it at
dispatch. A change of destination or an expired call invalidates pending consent.

## Alternatives

- Give a shell, MCP server or CI plugin a file, environment variable, argument or input
  stream. The recipient could read and reuse the value.
- Let the agent redeem a reference later. That adds a second call and requires the Host
  to keep the credential while it waits. The Host can finish the original call itself.

## Consequences

Each supported operation needs a reviewed destination, input schema and safe result.
Without the private window the call cannot run. Saving credentials, task allowlists and
reuse are deferred. This proposal leaves the [frozen baseline](../spec/00-baseline.md)
and existing approvals unchanged.
