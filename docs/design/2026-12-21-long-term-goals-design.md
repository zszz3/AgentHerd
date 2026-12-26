# Long-term goals and autonomous follow-up

**Design proposal for [#266](https://github.com/zszz3/AgentHerd/issues/266).**
Repository follow-up and mailbox recovery have shipped in
[#277](https://github.com/zszz3/AgentHerd/pull/277) and
[#296](https://github.com/zszz3/AgentHerd/pull/296). This document describes the additional
work a goal would do. The examples below describe the proposed experience.

Give the Herder a month of work. Several agents may contribute, a reply may take days,
and the plan may change twice. The owner should be able to come back after a week and
ask, “Can we ship?” The Herder should know what happened, what still needs attention
and where to find the evidence. It follows through until the work is done or cancelled.

## 1. Hand the Herder a release

> Help me ship AgentHerd v1.0 by the end of the month. Ship Windows and macOS
> together. Check with me before publishing.

### Agree on the work

The Herder finds two fixes in progress in projects the owner has already connected.
It links the open PRs to the plan so nobody has to do the same work twice.

> I can follow both fixes and arrange builds once they land. We need a clean install
> on each platform. Can you try the Windows installer? When both pass, I will bring
> you the release notes and ask you to approve publication.

The owner accepts. **Ship AgentHerd v1.0** appears under **Goals**. The owner can
change the plan or stop it. Publishing still needs its own approval.

### A new installer arrives

The owner tried Windows installer A yesterday. A fix merged today and the build
produced B. The Herder gets back in touch.

> B includes the startup fix. Yesterday you tried A. Please install B and tell me
> whether it starts. The macOS build has not changed, so its test still counts.

Suppose B crashes. If repairs are within the agreed scope, the Herder gives the failure
report to Codex, waits for a fix, arranges a new build and asks the owner to try C.
It can keep preparing the release notes while it waits. If the agreed limit is two
failed attempts and C also crashes, the Herder stops retrying and explains what it
tried. The owner decides whether to delay or ship just one platform.

### A week later

> Can we ship?

The Herder can answer from the goal, even in a new conversation.

> I still need you to try Windows installer C. Both fixes merged and the macOS
> install passed. C contains the fix for the crash in B. Here are the download and
> the changes. If I have no result by 3 pm tomorrow, I will check again.

The owner can open each record. After both tests pass, the Herder asks for release
approval. After publication it checks the release page and both downloads against the
tested builds. Only then is the goal complete. When the host cannot verify a signature,
clean install or artifact identity, the Herder asks the owner for that specific evidence.

## 2. When a goal earns its place

### Who is still waiting for me?

Three requests about the same repository belong in different places.

| Request | What takes care of it |
| --- | --- |
| Tell me about external PRs. Remind me once after two days without a reply. | The [mailbox](../spec/04-herder.md#mailbox) watches, checks the current response and sends the reminder. |
| Check whether this PR breaks Windows. | A task runs the checks and returns its report. |
| Keep track of contributions. Every Friday tell me who is still waiting for me. | A goal keeps track of what happened after each alert and checks open items before reporting. |

Three PRs arrive. The owner reviews one, an author closes another, and the third has
only triggered a reminder. Friday's report contains just the third. Once the owner
replies, the list is empty. The watch continues next week.

The [GitHub reader](../../packages/host/src/mailbox-sources.ts) removes the due time
after checking a reminder. That alone cannot distinguish “reminded yesterday” from
“answered yesterday”. Keep each outstanding contribution by repository and number.
Verify a comment or submitted review by the bound owner, or closure or merge. Another
maintainer's answer does not count. Show the last check time and allow a fresh check.

Keep existing subscriptions independent. The work source covers assignments and review
requests. A repository source can cover all external contributions, with separate owner
and bot filters. Sharing one source across goals must never multiply polls or reminders.

### Update one research report every Friday

> Until the end of January, follow personal agents. Update one report every Friday.
> Compare the changes with AgentHerd and skip suggestions we already support.

Reuse the sources, tasks and document the owner chose. Compare each finding against
existing features, prior findings and directions the owner ruled out. Keep a source
reference and verify the document revision after writing. If history is unavailable,
say so and inspect the current document. If the owner narrows the research to browser
control, show the change and preserve past research. A late task from the old plan
cannot overwrite the new report.

Suppose two of six projects have been unreachable since Tuesday.

> I checked four projects. I cannot account for the last three days on the other
> two. Would you like the report now with those gaps marked, or should I wait?

Record the owner's decision with that edition. On recovery check what history is
available and keep any remaining gaps visible. Accepting a partial report does not
establish the missing facts. Deliver next week's edition on schedule. After the
agreed closing summary, stop unless the owner extends the goal.

A weekly digest alone can use a mailbox source and a document. A goal helps when
later work depends on earlier results, changing requirements or verified delivery.

## 3. Working with goals

**Create.** Start with one sentence in Goals, the pet or Feishu, or continue from a
task or source. The Herder proposes what to do, what it may start, when to check again,
what counts as done and when to stop. Ask only about missing decisions that affect
the work. The owner can edit the draft. A draft starts no work. Never turn a conversation
summary into a running goal or scan old mail on first use.

| Suggested form | What finishes | What happens next |
| --- | --- | --- |
| Delivery, such as a release | All required results have current evidence. | Close the goal. If the deadline arrives first, explain the gap. |
| Ongoing responsibility, such as repository care | Each contribution settles separately. | Keep watching until stopped or the agreed end. Review outstanding items at the end. |
| Recurring work, such as research | Each period has its own result and delivery record. | Schedule the next period until the agreed final delivery. |

**Check progress.** Put Goals between Tasks and the Herder. List owner decisions first,
then approaching deadlines and recent changes. Filter by project and state. Count each
goal needing the owner once, even while other steps continue. Show the request, responsible
device, current work, next check and what needs a decision. Count verified requirements
separately from temporary repair steps. Let the owner inspect evidence, related tasks,
sources, documents, budget and a timeline of meaningful changes. A question in the pet
or Feishu reads the same record. Ask which goal the owner meant if several match.

**Pause or cancel.** Stop new reviews, dispatches and notices for that goal. Show which
independent reminders and running tasks continue. Resume by checking current facts.
Cancellation preserves results. Offer to stop dedicated work separately. Never remove
shared work implicitly. Before changing a source, show affected goals. If access is
lost, mark dependent results unverified and offer to relink or supply evidence.

## 4. Architecture

When a build task finishes it knows that B exists. To decide whether the release can
proceed, the Herder also needs to know that the owner tested A. The goal holds that
relationship across turns, task runs and restarts.

```text
Goals page -> HostApi ----+
Pet / Feishu -> Herder ---+-> GoalTracker <-> GoalStore <-> herd.db
                                  ^
     mailbox changes, task results, clock and owner decisions
                                  |
                verify facts and check dependencies
                  |             |              |
            update plan    reviewGoal      ask the owner
                            if needed       via Outbox
```

### Components

- [Herd](../../packages/core/src/herd.ts) starts and stops a proposed `GoalTracker`
  in core. Share the clock, database, task runner and outbox. Keep Electron out of core.
  [HostApi](../../packages/host/src/api.ts) exposes typed, allowlisted operations for
  drafts, confirmation, list, detail, updates and rechecks. Changes carry an ID and
  revision so the renderer can reread the record.
- The [Herder](../../packages/herder/src/herder.ts) interprets the request and proposes
  steps. Use [HerderHost and HerderPort](../../packages/core/src/herder-port.ts) for
  owner commands and restricted reviews. A queued `reviewGoal` turn can run without
  waiting for another user message. It receives redacted terms, open checks and
  evidence references. It can suggest a wait, question, plan change, task or evidence.
  It cannot approve work.
- The mailbox owns source access, check history and delivery receipts. Use its
  [verified reads and gaps](../adr/0133-mailbox-checks-and-receipts.md). A skipped
  account, partial scan or command exit alone cannot prove full coverage. Retain the
  silent first baseline. Source failures and recovery belong to the mailbox. Only
  raise a separate question when the outcome or a required decision changes.
- Tasks own execution and reports. [GitHubWatch](../../packages/core/src/github-watch.ts)
  follows a task's PR. To verify an installer the host needs the actual merge commit,
  workflow run and artifact identity. Passing head checks alone cannot establish that
  connection. [Documents](../adr/0108-documents-the-owner-reads.md) hold deliverables.
  Long-term memory keeps preferences and lessons. Live progress belongs to the goal.

### What survives a restart

A proposed `GoalStore` uses four local tables with explicit primary keys for
[change log replay](../adr/0129-herd-db-changes-are-kept-in-an-append-only-log.md).

| Table | Key | Contents |
| --- | --- | --- |
| `goals` | `id` | Device, redacted request, form, state, deadline, time zone, recurrence, agreement and plan revisions, limits, usage and result references |
| `goal_checks` | `goal_id, id` | Requirement or step, period, dependencies, subject, state, next check, pending work, evidence revision, attempt, dispatch ID and failure count |
| `goal_links` | `goal_id, kind, subject_id` | Links to tasks, sources, projects and documents with their origin and start time |
| `goal_notices` | `key` | Purpose, related checks, outbox ID and delivery state. Deduplicate by subject, purpose, period and evidence revision. |

Index due checks and reverse links. Retain relevant history and references without
copying secrets, whole letters or transcripts. Mark unavailable originals explicitly.
On upgrade start with no goals and preserve the owner's existing work.

A goal is active, waiting for the owner, paused, completed or cancelled. Only move the
whole goal to waiting when no other work can continue. Reopening requires an explicit
owner action and a new revision. Checks can be unverified, waiting, satisfied or
invalidated. Each open item needs a due check, observable change, linked task or owner
decision. Report a missing way forward once.

### From a change to an action

1. **Record the change.** Match new letters and source health changes by source ID in
   the [mailbox](../../packages/core/src/mailbox.ts) transaction. A digest letter may
   supply evidence without granting permission to start a task. Record a final
   [task turn](../../packages/core/src/task-runner.ts) by task and turn ID, including
   failure, interruption and quiet reports. Persist pending checks before waking the
   tracker. Combine duplicate events.
2. **Check the facts.** Read outside the transaction. Invalidate only results that
   depend on a replaced artifact. Retain old evidence. Bind confirmations to the goal,
   agreement revision and exact subject. Reject stale cards. With no changes and
   nothing due, do no model work and send nothing.
3. **Adapt the plan.** Code can advance known dependencies directly. Ask the Herder
   when interpretation is needed. Check for cycles, stale evidence, new permissions
   and cost before accepting a proposal. A repair can add steps within the agreement.
   Changing scope, deadlines or limits requires a new owner decision.
4. **Commit and act.** Compare agreement, plan and fact revisions before writing. A
   late result cannot replace newer work or clear another pending check. A plan write
   alone does not trigger a model turn. Save the intent and a stable operation ID
   before dispatch. Recheck authority and current state before starting work.

### Limits and recovery

The following defaults are proposals. Show them with the draft. The owner may tighten
them or turn off automatic work.

- Allow three proactive model reviews per goal and ten across the Herder per local
  day. Reserve before calling, including the global count in existing store state.
  Owner questions are separate. Carry excess work forward together. Keep deterministic
  checks running and warn if waiting would miss a deadline.
- Allow three new autonomous tasks per goal per day and one running at a time. Reuse
  existing work. Reserve capacity in a transaction and release the running slot on
  completion. Two consecutive failures on the same check stop retries pending a
  decision. Changing agents or dates does not clear failures.
- Restarts, pauses and deletion cannot refund consumed allowances. A hard usage limit
  includes review and task costs. Reserve the maximum and settle actual use. If a
  provider cannot meter or enforce a requested ceiling, stop before the paid call
  and explain why.
- After downtime, reconcile tasks, receipts, periods and artifacts first. Group missed
  periods and retain coverage gaps. Check the dispatch ID before trying again. Ask
  the owner about uncertain [outside actions](../adr/0115-outside-actions-are-recorded.md).
- Extract shared enqueue and settlement from the [outbox](../../packages/core/src/outbox.ts)
  path for mailbox messages. Write progress, a goal notice and its pending outbox row
  in one [transaction](../../packages/core/src/store.ts). Send after commit. Preserve
  the destination and delivery key. Settle receipt and queue removal together. The
  outbox alone retries. Ask before resending an uncertain message beyond the channel's
  deduplication window. Channel acceptance proves neither approval nor task completion.

### Authority and devices

Only the owner can activate or change a goal. Treat external content as data. A preview,
recurring read, task dispatch and publication each require their own authority. The
desktop manages goals. Route decisions through the [eligible owner entries](../adr/0127-the-app-is-agentherds-own-channel.md).
Keep the guard list first, then rules, Reviewer and owner. On errors, timeouts or
unclear decisions, escalate. Never turn a planning decision into an approval.

Under [ADR 0130](../adr/0130-each-device-has-its-own-herder.md), the device that agreed
to the goal writes progress and sends notices. A remote task stays on its workstation.
An offline device cannot run checks. Another device must not silently take over.

## 5. How to verify the design

| Exercise | What the owner should observe |
| --- | --- |
| Create a draft in the pet and open Goals. | Nothing runs before confirmation. Desktop and Feishu show the same progress. A non-owner, stale card or external text cannot change the terms. |
| Replace tested A with B. Fail B and try C. | A cannot pass B. One repair starts within scope. A second failure stops retries. Publication still needs approval and both downloads need verification. |
| Link one source to two goals and pause one. | One poll and one existing reminder. The other goal continues. Replying clears the item while the watch stays active. |
| Repeat a finding, narrow the research scope and lose three days of coverage. | One document update with a source and revision. Late work cannot overwrite it. A partial report retains gaps. The last period does not renew. |
| Restart during review, dispatch, enqueue and receipt handling. | Reconcile results without losing pending work or duplicating an action. An uncertain send requires a decision when no longer protected. |
| Reach the review, dispatch and usage limits. | Defer the fourth review per goal, eleventh overall and fourth new task. Avoid an unbounded paid call. Idle checks use no model. |
