# ADR 0111: A task push publishes a clean branch

- Status: Accepted
- Date: 2026-11-29
- Amended by: [ADR 0139](0139-a-task-learns-what-became-of-its-push.md) (which pushes ask, and what the task hears)
- Amends: [ADR 0043](0043-tasks-work-on-hidden-copies.md), [ADR 0056](0056-leaving-the-mac-asks-and-questions-close.md), and [ADR 0064](0064-permission-follows-the-work-and-intake-starts-on-trial.md).

## Context

A task copy starts from a Git snapshot that can contain the owner's staged, unstaged, and
untracked files. A normal push can send that snapshot as an ancestor, even when the task
commits only its own files. The copy can also contain ignored local settings such as `.env`.

## Decision

A Git push request from a task-copy session asks the owner even if `allowedSteps` includes
`push`. Existing owner deny rules still apply. Changing directories in a command does not
change the session's approval policy. AgentHerd handles standalone pushes from inside the copy
that explicitly name one branch and one configured remote. The card shows the destination
resolved from the command's directory in the task copy. AgentHerd checks it from the same
directory before pushing. If the destination cannot be confirmed, has changed, or the turn
is cancelled before the push starts, AgentHerd does not push. An owner deny rule still blocks
publication when a guard sends the request to the owner. AgentHerd compares the copy with its
owner-only baseline. It uses a temporary index based on the owner's committed tree to build a
commit of the task's changes. The commit uses the owner's configured Git identity and names the
task in its message. Ignored local files stay out of the publish.

AgentHerd holds the publish when file ownership overlaps or is unclear, when a committed
file and a task file require the same path as a file and a directory, when the target is
protected, or when an existing branch cannot be verified as the last branch AgentHerd
published for the task. It lists the reason and relevant paths on the card. The push uses
an exact lease to require an absent branch or the previous published commit as the direct
parent. This can only create or fast-forward a branch and cannot rewrite unrelated history.
A repeat publish compares against the previous published tree, including when the task has
reverted all its changes.

The original request always receives a denial. The success card names the branch and file
count. The decision log records the owner's answer, and the publish audit records the
outcome. The owner can still see the task's edits in the project as before.

## Consequences

The snapshot stays in the local repository. The task's branch and the owner's index are
untouched by the publish. The copy shares local refs with other worktrees, so rewriting a
ref before allowing the original command would still leave a race. The original command's
Git configuration could also send other refs. AgentHerd sends one explicit refspec and
leaves the task's original command blocked.

This policy applies to Git push requests received through ACP. The task copy does not
isolate filesystem access.
