# 0121. The desktop pet works before the owner connects a chat account

- Status: Accepted
- Date: 2026-12-12
- Changes: [0012](0012-channel-is-the-only-decision-surface.md),
  [0070](0070-a-desktop-pet.md), [0091](0091-the-owners-profile-card.md)
- Related: [0005](0005-channel-abstraction-feishu-first.md),
  [0115](0115-outside-actions-are-recorded.md)

## Context

Waiting for a chat binding kept the whole Herd off, including local tasks and history.
Binding by restarting the Herd would interrupt any work the owner started on the desktop.

## Decision

1. Start the Herd with a desktop channel when there is no saved binding. Its owner is
   local to this host. Only the existing local API feeds it. Preserve the source of each
   input so actions that require a chat confirmation still require one.
2. Connect the first chat account to the same running Herd. Save the binding after the
   channel starts. Switch the owner checks together and start accepting remote messages.
   The pet keeps its existing cards. Future approvals use the new channel. Each board
   and approval batch belongs to the channel on which it was created.

## Alternatives

Running another Herd for the pet would split the task list and duplicate timers.

## Consequences

The first run can skip Feishu. A model is still needed for natural language requests.
The owner can retry a failed first binding while local work continues. Existing bindings
retain their normal reconnect flow.
