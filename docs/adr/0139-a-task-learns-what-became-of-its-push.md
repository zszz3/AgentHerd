# ADR 0139: A task learns what became of its push, and the owner gets no card that does nothing

- Status: Accepted (by the maintainer, 2026-12-24)
- Date: 2026-12-24
- Amends: [ADR 0111](0111-a-task-push-publishes-a-clean-branch.md) (which pushes ask the owner, and
  what the task hears)
- Related: [ADR 0063](0063-messages-reach-a-working-pi-task.md),
  [ADR 0136](0136-the-herder-checks-a-result-before-telling-it.md),
  [#317](https://github.com/zszz3/AgentHerd/issues/317),
  [#318](https://github.com/zszz3/AgentHerd/issues/318)

## Context

ADR 0111 has AgentHerd push a clean branch for a task and always refuse the task's own command.
Trying it with a real Pi (2026-12-24) showed two faults:

- Pi pushes with `git add … && git commit … && git push -u origin fix-x`. AgentHerd publishes only
  for a plain `git push <remote> <branch>`. The owner got a card that said so and still had
  「批准」; pressing it did nothing. Pi learned only that the owner had not allowed it, and tried
  another form with another card.
- With a plain push the owner pressed 「批准」 and the branch went out. Pi's command was refused as
  always, so Pi reported a refused push, and the Herder told the owner that it had failed.

An ACP permission answer names an option and nothing more, so AgentHerd could not say why.

## Decision

1. **A refusal can carry a note.** The answer to `session/request_permission` has
   `_meta.agentherd.note`. An agent offers to read it with
   `agentCapabilities._meta.agentherd.permissionNote: true`. pi-acp hands it to its gate, and Pi's
   model reads it as the result of the call. Other agents get the answer as before.
2. **The task hears what AgentHerd did.** After 「批准」: pushed (remote, branch, files, the commit
   on the remote), held (the reason the owner reads) or failed. When the owner refuses, the task
   hears that and no more, as before.
3. **A push that can never go out asks nobody.** That is a push in another form, from outside the
   copy, or to main, master or the branch the owner has checked out. The command is refused at
   once and the note says what to do. The branch is looked at before the form: a task that was told
   only how to write a push to main merged its commits into the owner's main to get there, the
   copy's snapshot with the owner's uncommitted files included. The note says to leave the owner's
   repository alone; the changes reach their folder by themselves. What AgentHerd can only find out while it publishes, such as
   overlapping files or a branch that exists, still comes after the card.
4. **An agent that reads no notes hears it after its turn**, as its next prompt, before the owner
   gets a report. It counts as one of the two times a result may go back (ADR 0136). When that is
   used up, or the task runs on the owner's own account and goes on only from their message
   (ADR 0112), the card comes as before.
5. **The Herder reads AgentHerd's records, not only the agent's words.** A result or notice carries
   the pushes AgentHerd made since the owner's last words to the task, and whether the task tried a
   push that is the owner's to make; without the second, the Herder had most of those tried again.
   A push refused under 3 is not recorded as the owner's no.

6. **The note on every prompt says to run the step.** It said that pushes and other steps that
   leave the computer wait for the owner's OK. In 3 of 6 runs Pi took that as "stop and ask in the
   reply", so no card ever came. It now says: when the task asks for such a step, run it, AgentHerd
   asks the owner then; do none that the task does not ask for.

What ADR 0111 protects stays. The task's own command never runs, only its own changes are
published, every publish needs the owner's approval, and an owner deny rule wins.

## Alternatives

- **Read the push out of a longer command and publish it.** The other parts of the command would
  have to run too, before the push, and AgentHerd would have to split a shell line and run half of
  it. One more step for the agent is simpler and safer.
- **Allow the task's command after the publish.** ADR 0111 explains why not: it could send the
  owner's uncommitted files or other refs.
- **Send the note as a message during the turn (ADR 0063).** The agent would read "refused" first
  and the reason later, or not at all when the turn ends.

## Consequences

- An owner who asks for a push to main is told that they have to push it themselves, instead of
  getting a card that cannot do it.
- A shell command that only mentions `git push`, for example to write a document, is refused without
  a card. The note says to use the file tool.
- An agent can ignore the note and repeat the same command; the watchdog reports that.
