# Merge separate edits to a text file at turn end

**Proposed** on 2026-12-30 for [#341](https://github.com/zszz3/AgentHerd/issues/341).
The [maintainer's review](https://github.com/zszz3/AgentHerd/issues/341#issuecomment-8179969379)
asks for design review first. Implementation still needs explicit approval.
[PR #351](https://github.com/zszz3/AgentHerd/pull/351) fixed
[#348](https://github.com/zszz3/AgentHerd/issues/348) and
[PR #350](https://github.com/zszz3/AgentHerd/pull/350) fixed
[#349](https://github.com/zszz3/AgentHerd/issues/349). Both fixes are on main.

## What would change?

Today, [task folders](../spec/03-agents.md#task-folders) treat different edits to
the same file as a conflict, even when the edits are far apart. The project keeps
its version. Taking the saved task draft replaces the whole file, so the owner
has to combine the edits by hand to keep both.

Suppose two tasks start with the same uncommitted `README.md`. Task A changes the
install command near the top. Task B adds a FAQ entry after several unchanged
sections. A finishes first. Here is what the proposed merge would do when B finishes.

| Section | Shared base | Project after A | Task B | Proposed result |
| --- | --- | --- | --- | --- |
| Install | `npm install` | `npm ci` | `npm install` | `npm ci` |
| FAQ | No entry | No entry | New answer | New answer |

If B also changed the command to `pnpm install`, keep A's entire file. Even the
FAQ entry stays out of the project until the owner decides what to do.

This proposal changes only the local write at the end of a turn in a
[Git task copy](../spec/03-agents.md#task-folders). Files stay uncommitted. The owner's
index and branch stay as they were. Tasks that run in place keep their current behavior.

## Which version do the two sides share?

Under the existing project sync lock, save the task draft and snapshot the project.
Use the last version each path provably shared.

| Input | Where it comes from |
| --- | --- |
| Base | The file both sides last had in common, including any uncommitted work at that point |
| Project | The file in the owner's working tree now, including writes by other tasks |
| Task | The file in the task copy at the end of this turn, before copying anything back |

The first base comes from the snapshot used to make the copy. It includes staged,
unstaged and non-ignored untracked work, as in [ADR 0043](../adr/0043-tasks-work-on-hidden-copies.md).
Neither `HEAD` nor the owner-only baseline used for publication can stand in for it.
Today, a full sync sets `ws.base` to the shared snapshot. At turn start,
`beforeTurn` can refresh `README.md` while leaving a pending edit to `setup.sh` in
the copy. In that case it leaves `ws.base` unchanged.

The proposal would persist the refreshed `README.md` entry (including its mode or
absence) as B's base for that path before the task runs. Keep the older entry
for `setup.sh`. Fold these entries back into one snapshot after both sides agree.
If the shared version cannot be established after a partial sync or restart, keep the
project file and ask. Never infer a task-only edit from a missing base.

## Which files can Git combine?

The current path diff uses `--no-renames`. Before writing anything, group a possible
move with both its source and destination on either side. For example, if A edits
`guide.md` and B moves it to `docs/guide.md`, ask about both paths together.
Do not create the destination while leaving the source in conflict. If pairing
is uncertain, hold all plausible candidates. Include affected descendants when
a file replaces a directory or vice versa.

Keep ordinary one-sided changes and identical results outside these disputed
groups on the existing path. Ask for an edit against a deletion, different
additions at the same new path, or a disputed move or file type change.
A known absent entry differs from a missing snapshot.

For different edits on both sides, try a merge only when all of these checks pass.

- All three entries are regular files at the same path, with the same Git mode. Exclude
  links, submodules, ignored files and paths reached through a changed parent directory.
- Each blob is at most 1 MiB. Read each in full and require valid UTF-8, no NUL or other
  control bytes except tabs and line endings, and consistent line endings. A binary
  attribute, custom driver, filter or uncertain encoding rules out a merge. Allow a
  known LF to CRLF conversion only if it round-trips to the exact bytes on disk.
- Run `git merge-file --object-id --stdout <project> <base> <task>` with the three
  blob IDs. Accept only a complete, bounded text result and exit status zero. Edits
  to the same line or even adjacent lines can conflict. Discard the whole output on
  conflict, timeout, unsupported Git, truncation or any other error.

The decision covers one complete file. An unresolved file can coexist with a clean
merge elsewhere. If any check fails,
keep the project file and offer the saved draft. A clean text merge makes no
claim about whether the program works.

## What happens if a write fails?

1. Keep the original task snapshot reachable before trying the merge. Prepare the
   whole result in a private temporary file on the destination filesystem, outside
   the files included in a project snapshot. Restore the owner's line endings and
   preserve file permissions. Skip the merge if replacement would lose metadata that
   must be preserved, break a hard link or require a copy across filesystems.
2. Before replacing the file, verify the project root, parent directories, file identity,
   mode and bytes against the inputs again. Check the task copy too. Recheck remaining
   writes after an attempted merge, including deletions that could remove a parent.
   If anything changed, keep the newer contents and ask. A changed directory must
   never be cleared to make room for a file.
3. Require an atomic replacement conditional on the verified destination still
   being current. The project lock covers AgentHerd writers only. An editor can
   save between a final check and an ordinary rename. A check followed by rename
   alone is insufficient. Where the filesystem cannot enforce the condition or
   exclude other writers through replacement, leave the file alone and ask.
   Never truncate the original, delete it first or write conflict output there.
   On failure before replacement, discard the temporary file and retain the draft.
   If saving the draft fails, stop sync before any write and report the error.
4. A successful replacement is the point at which that file has changed. Copy the
   result back to the task and advance the base only after checking both sides. Tell
   the task once to reread the changed file when it continues, as in
   [#316](https://github.com/zszz3/AgentHerd/issues/316).

Persist the pending path and the input and result object IDs in local workspace state
before replacement. If sync stops after replacement, compare the live file with those
versions on recovery. Finish bookkeeping for a confirmed result, or ask if the outcome
is unclear. Never replay a write or restore an old snapshot over a later edit. Report
which files were written and which still need attention. A future implementation
must demonstrate this protection on each supported platform before enabling
automatic replacement there. This proposal assumes no such support today.

## What does the owner see?

> Automatically merged your changes and the task's changes in `README.md`.
> Kept your version of `setup.sh`. You can use the task's version for the unresolved files.

Show the first line once with the turn result, even if every merge succeeded. If the
turn has no report, send a short task notice. A final sync when the task ends should
report only files newly merged in that sync. Name up to 30 paths and count the rest.
Keep this note separate from the agent's words. Only unresolved paths get the existing
「用任务的版本」 choice. No extra approval is needed for a clean local merge.

Keep the existing per-message choice from #348. A new task edit supersedes
overlapping paths in that task's older choices even if it conflicts again.
Other paths retain their original draft across restarts. Taking a choice uses
its saved version once for all remaining paths. Keep the #349 check of the
entire file and directory layout before any write. A stale choice writes
nothing and reports no success. If the draft or layout cannot be verified,
keep the choice pending.

Today `workspace.synced` records `taskId`, `applied` and `conflicts`. Add each
confirmed merge once to an optional `merged` list for that sync. The list is
a subset of `applied` and disjoint from `conflicts`. The worktree ID belongs
to the separate proposal in
[#340](https://github.com/zszz3/AgentHerd/issues/340#issuecomment-8179968800).
Use project-relative paths and the existing redaction rules. Keep file
contents, command output and absolute paths out of the notice and audit. A later owner
choice still has its own `workspace.took-task` event.

## Publication stays separate

Carry mixed ownership forward with the task, including across restart. Hold a publish
that would include a mixed file or silently revert its last published version. The
merged text cannot establish sole authorship. All existing destination checks, deny
rules and owner approval still apply under
[ADR 0111](../adr/0111-a-task-push-publishes-a-clean-branch.md) and
[ADR 0139](../adr/0139-a-task-learns-what-became-of-its-push.md).

## Checks for a future implementation

Use real temporary Git projects, a mock agent and a fake channel. Check the bytes on
both sides, the owner's index and branch, the saved draft, the notice and the audit.

| Scenario | Expected result |
| --- | --- |
| Two tasks edit separate sections of a dirty file, in either order | Both edits survive. One merge notice and one audit entry. The next turn reads the result. |
| A partial refresh, a second turn and a restart | Use the last proven shared file. Ask if it cannot be recovered. |
| One clean file and one overlapping edit in the same turn | Apply the clean result. Only the other file has a choice. The original draft survives restart. |
| A late NUL byte, large blob, filter, link, mode change, deletion or competing rename | No automatic merge of the affected paths. No markers in the project. |
| Git fails, the disk fills, replacement fails or an editor changes a pending path | Leave that file intact and retain the draft. Unrelated successful writes stay visible. |
| An editor saves between validation and replacement, or conditional replacement is unavailable | Keep the editor's file and ask. No merge success is recorded. |
| Sync stops after replacement, then the owner edits again | Report the incomplete sync and preserve the latest edit on recovery. |
| A previous button is clicked twice or a file has become a directory | No second write or false success. New directory contents survive. |
| Publish before and after a local merge | No mixed content is pushed and no earlier publish is silently undone. |
