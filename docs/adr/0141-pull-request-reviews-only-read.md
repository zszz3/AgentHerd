# ADR 0141. Automatic pull request reviews can only read

- Status: Accepted
- Related: [#336](https://github.com/zszz3/AgentHerd/issues/336), [ADR 0022](0022-pi-through-a-bundled-acp-bridge.md), [ADR 0099](0099-a-mailbox-for-the-herder.md), [ADR 0135](0135-goals-keep-owner-verification-separate-from-delivery.md)

## Context

The owner wants each new external pull request reviewed without starting a task by hand. Its
title, text and code come from strangers and can try to steer the agent. The approval pipeline
approves ordinary commands, so an instruction to "only read" is not a limit.

## Decision

- A `contributions` step may name a `reviewer`. The owner sees it on the goal's confirmation card.
  Only the owner's own words set it in a one-sentence goal, never the model's plan.
- AgentHerd reads the pull request itself with GitHub GET requests: the description, the diff and
  the changed files at one commit. It puts them in a new scratch folder under names it chooses, so
  a path from the pull request never decides where a file goes. Nothing is cloned.
- Only Pi reviews. Its gate asks before everything except reads inside the task's folder. In a
  review every such question is refused, also in later turns and after a restart. The task gets no
  `agentherd` tools and never moves to another agent. Codex runs commands in its own read-only
  sandbox without asking, so it cannot give the same guarantee.
- Code decides what to review. The owner's and bots' pull requests are skipped. A title with
  another Conventional Commits type than `feat`, and no feature label, is reviewed. Anything else
  asks the owner first.
- Each pull request is reviewed once. The start is saved before the agent runs, so a crash cannot
  start a second review. The goal's daily task limit applies, counted apart from its other tasks.
  The rest wait for the next day.
- The result goes to the owner only, with the link and the commit. A failure or a missing verdict
  is told as such and never as a pass.

## Consequences

The reviewer sees the diff and the changed files, not the rest of the repository, and runs no
tests. A diff over 600,000 characters is not reviewed and the owner is told. A misled reviewer can
still write a wrong opinion, so the result is advice and approves nothing.

## Verification

See E2E-PULL-REVIEWS in [delivery](../spec/07-delivery.md).
