# ADR 0135. Goals keep owner verification separate from delivery

- Status: Proposed
- Related: [#266](https://github.com/zszz3/AgentHerd/issues/266), [ADR 0127](0127-the-app-is-agentherds-own-channel.md), [ADR 0133](0133-mailbox-checks-and-receipts.md)

## Context

A task can finish building an installer without anyone installing it. A channel can
accept a reminder before the owner sees it. A second build can arrive before the owner
responds to the first. The mailbox and task records alone cannot establish which result
the owner verified.

## Decision

Keep goals in the local Herd. Only a confirmed owner request creates a running goal.
The desktop and Herder can request a change. Neither has a method to approve one.
Use the existing owner-only action path and a separate target for each request. An
unconfirmed proposal expires and cannot survive a restart.

Schema 27 adds four keyed tables to herd.db. The goal stores redacted terms and a
revision. A check records a period, planned time, actual next check and the owner's
evidence. Links refer to existing local tasks or mailbox sources. Each notice binds a
review to a revision, the facts displayed and the destination. Store that notice with
the outbox row. Settle channel acceptance and remove the row in one transaction.
Keep the change log and backup rules of ADR 0129.

Check the current revision and evidence before recording an owner answer. When either
changes, never attach an earlier answer to the new result. Use the device clock for
scheduled checks. A deferral changes the next check without moving the weekly cadence.
Existing mailbox sources keep their own polling and permissions. A goal can read
the saved observations, check whether GitHub contributions still need an answer,
verify PR and workflow results or check a named document.

An agreed plan contains numbered conditions and their dependencies. A separate model
turn without tools can choose a ready task or propose an amended instruction. Only
the former can start without another owner confirmation. Core validates each decision
against the active revision and reserves the review, task identity and capacity
before use. Use the same task runner, access checks and owner-only channel as ordinary
work. Persist the intended task ID before launch so a crash cannot cause a second
dispatch. If the previous outcome is unknown, ask the owner.

A report step may append a dated entry to one existing document explicitly named in
the plan. It records the verified facts for its dependencies. Use a stable marker
per goal, period, step and input set. Read back the marker and document revision.
External text remains data. Do not execute it as a new instruction.

## Consequences

The owner can verify work after a restart. Uncertain delivery remains visible and the
owner can request a new check. The check relies on local observations and the owner's
judgment. It grants no permission to publish, expand a task or read a new source. A machine
that is off cannot run checks. Starting an independent CLI job must not start another
goal scheduler.

## Verification

See E2E-GOALS in [delivery](../spec/07-delivery.md) for migration, replay, owner actions,
replaced evidence, offline periods, queued messages and cancellation.
