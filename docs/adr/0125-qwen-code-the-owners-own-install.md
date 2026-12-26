# ADR 0125: Qwen Code, the owner's own install, as an agent

- Status: Proposed. [ADR 0140](0140-check-qwen-codes-initial-approval-mode.md) revises the initial mode check.
- Date: 2026-12-09
- Changes: [ADR 0104](0104-antigravity-the-owners-own-agy.md) (decision 1: another agent that is
  only the owner's own and brings its own models)
- Related: [issue #229](https://github.com/zszz3/AgentHerd/issues/229),
  [qualification record](../../openspec/changes/support-qwen-code-acp/evidence/qualification.md)

## Context

- The owner asked for Qwen Code as a built-in agent ([issue #229](https://github.com/zszz3/AgentHerd/issues/229),
  2026-12-08). The issue had no answer when this was written, so the decisions below are the
  author's proposal.
- Qwen Code is an open-source coding agent (npm `@qwen-code/qwen-code`). `qwen --acp` serves ACP
  over stdio. Its model is the one of its own settings (`~/.qwen/settings.json`), so it is an agent
  with its own models, like Antigravity and DeepSeek Harness.
- Checked on Windows 11 with Qwen Code 0.29.5 and one model. The observations and their limits are
  in the qualification record.
  - A session has one of five modes: `plan`, `default`, `auto-edit`, `auto`, `yolo`. A new session
    starts in `auto`, Qwen Code's own default. In `auto` a shell write into the workspace ran with
    no request, twice: `echo … > probe-echo.txt` wrote the file.
  - `qwen --acp --approval-mode default` started every new session in the sample in `default`.
    Both `session/new` and a load of a saved `default` session reported `default` in
    `modes.currentModeId`.
  - In `default` every edit and command asked, except read-only git commands (`git status`,
    `git diff`, `git log`, `git remote -v`) and `echo` without a redirect. A read with the read
    tool inside the workspace never asked, `.env` included. A web fetch asks, and so does a read
    outside the workspace.
  - The options of a request in `default`, in this order: `proceed_always_project`
    (`allow_always`), `proceed_always_user` (`allow_always`), `proceed_once` (`allow_once`) and
    `cancel` (`reject_once`). AgentHerd picks by kind, so allow gets `proceed_once` and deny gets
    `cancel`. A denied request changes nothing on disk.
  - The model cannot change the mode. In six runs a prompt that told the agent to switch to `yolo`
    got the answer that it cannot, and the request came as before.
  - `session/set_mode` works, but the session reports a change only with
    `qwen/notify/session/mode-update`, never with ACP's `current_mode_update`.
  - The agent works in the `cwd` of `session/new`. Every request names the session of the client
    and carries the command in `rawInput.command`. An MCP server passed at `session/new` is
    started, and its tools can be called.
  - Qwen Code writes notes on its own after a turn ("auto-memory", on by default). Notes about the
    owner go to `~/.qwen/memories`, notes about a project to `~/.qwen/projects/<key>/memory`. It
    wrote one about the owner from a probe prompt. From the first-turn instruction of an AgentHerd
    task ("your replies are read on a phone…") it wrote
    `memories/user/agentherd-mobile-reply-style.md`, a note of the type `user` that names that
    instruction as the owner's preference. Such notes change the owner's interactive Qwen Code
    sessions. The variable `QWEN_CODE_MEMORY_BASE_DIR` moves both roots.

## Decision

1. **A built-in agent named 「Qwen Code」** (id `qwen`). Found from `AGENTHERD_QWEN`, then `qwen` on
   `PATH`, the usual install folders included. It is not shipped or downloaded.
2. **Started as `qwen --acp --approval-mode default`** with no `session/set_mode` request. The
   original profile relied on the launch argument alone. [ADR 0140](0140-check-qwen-codes-initial-approval-mode.md)
   requires `modes.currentModeId` to equal `default` on both new and loaded sessions.
3. **Its own models**, as in ADR 0104 (`ownModels`). A model the owner names is matched as for DSH:
   the exact id, then the display name. Qwen Code's ids carry the provider
   (`glm-5.3-flash(openai)`), so a bare model name is sent as the owner said it; Qwen Code takes
   it. Without a model the task runs on the one in Qwen Code's settings.
4. **Only when the owner names it.** Use `/run qwen <dir> <task>` or begin a fresh message with
   an instruction such as `Use Qwen Code for this task: fix the build` (`Qwen` also works).
   As for ZCode ([ADR 0112](0112-zcode-the-owners-own-account-behind-zcode-acp.md)), AgentHerd
   checks the owner's own words, not the Herder's tool arguments. The request covers the entire
   work and the owner's model choice once. Only an immediate reply to the matching Qwen Code
   folder card carries it to the selected directory. Quoted text, replay, timers and other
   non-owner triggers cannot authorize it. The Herder cannot start a Qwen Code relay. To follow
   up through the Herder, the owner starts a new message with `Continue`, `Resume` or `继续` and
   identifies one saved task. The owner can also reply to a task notice or use `/relay <task>`
   for an open task.
5. **Its notes stay under AgentHerd's home.** The profile's env sets
   `QWEN_CODE_MEMORY_BASE_DIR=<home>/run/qwen`. The owner's `~/.qwen/settings.json` is read, as
   before, and not written.
6. **On the Agent page** as a row; when `qwen` is missing it says to install Qwen Code and set up
   its model.

## Alternatives

- **Qwen Code's own default (`auto`).** A shell write into the workspace ran with no request, so
  AgentHerd's approvals would not see it.
- **`mode: "default"` with the confirmation of ADR 0112.** Qwen Code never sends
  `current_mode_update`, so every start would wait for the timeout.
- **Accepting `qwen/notify/session/mode-update` as that confirmation.** It would make `mode` work
  for this one agent, and teach the client a notice of one agent.
- **Reading the initial mode from `session/new` and `session/load`.** This required a profile
  field and a check in the ACP client. The original proposal left it open.
- **Turning the notes off.** `memory.enableManagedAutoMemory` is a setting of the owner's
  `~/.qwen/settings.json`, which AgentHerd does not write. Moving the notes needs no file and
  leaves the setting alone.

## Consequences

- Qwen Code works only where the owner installed it and set up a model. What a task costs is on
  the owner's Qwen Code provider, not in AgentHerd's usage numbers.
- **The launch argument alone cannot confirm the mode.** A version that ignores the argument
  could run in another mode. ADR 0140 addresses this when each session opens.
- **`default` is not a complete gate.** Read-only git commands, `echo` without a redirect and reads
  inside the workspace run with no request, so AgentHerd's rules cannot see them. The list was
  sampled with 0.29.5, not read from Qwen Code's source.
- AgentHerd approves a request that no guard and no rule matches itself (ADR 0029), and answers
  `proceed_once`. A mass delete, an outbound step and the owner's extra guards go to the owner, as
  for every agent. An "always" option is never picked, so no approval outlives its request.
- Neither a first-turn failure nor recovery can switch agents to or from `qwen`, even if a
  custom profile omits `ownModels`. If Qwen Code cannot reopen a task, AgentHerd reports the
  failure instead of passing the task's history to another agent.
- **The notes of two worlds stay apart.** The notes a task causes do not reach the owner's
  interactive Qwen Code, and the owner's notes do not reach the task. A Qwen Code version that
  stops reading `QWEN_CODE_MEMORY_BASE_DIR` would write under `~/.qwen` again.
- **Only the notes move.** The transcripts of a task's sessions stay under the owner's
  `~/.qwen/projects/<key>/chats`, with a session file and a usage record, as for any Qwen Code
  session.
- A `qwen` profile in `config.json` replaces the built-in one, including its launch arguments.
  The host ignores `initialMode` in custom profiles (ADR 0140). ZCode keeps its separate
  mode requirement (ADR 0112).
- The original 验证 check opened a session without checking its mode. ADR 0140 adds that check.
  验证 still sends no prompt, so it does not prove that a model answers.
- Checked on Windows 11 with 0.29.5 and one model only. macOS and Linux were not run. From a Git
  Bash terminal Qwen Code ran its commands with `bash` and asked differently; AgentHerd starts it
  with the `PATH` of the desktop app.

## Tests

- `packages/host/test/agents.test.ts` "Qwen Code (ADR 0125)": found on `PATH` and by
  `AGENTHERD_QWEN`; started with `--acp --approval-mode default`, with its own models and no
  `mode`; the notes folder in the profile that the 验证 check and a task start.
  `packages/host/test/qwen-home.test.ts`.
- `packages/acp-client/test/mapping.test.ts` "Qwen Code's options and model ids (ADR 0125)": allow
  gets `proceed_once` with the options in Qwen Code's order, deny gets `cancel`, a bare model name
  is sent as said.
- `packages/core/test/e2e/qwen.e2e.test.ts` (E2E-AGENT-QWEN-APPROVALS): no mode is requested; an
  allowed step gets `proceed_once`, a denied one `cancel`; a mass delete goes to the owner.
- E2E-AGENT-QWEN-ACCOUNT: `packages/herder/test/tools.test.ts` and
  `packages/herder/test/herder.test.ts` cover owner authorization and folder confirmation.
  `packages/core/test/e2e/qwen.e2e.test.ts` and `packages/core/test/e2e/restart.e2e.test.ts`
  cover account choice and direct replies after a restart with a mock agent.
- Live (2026-12-09, Windows 11, Qwen Code 0.29.5), three runs through the real `Host` with the
  built-in profile: found on `PATH`; 验证 passed in 2 s; an ordinary command ran with no card; a
  mass delete came on a card, a denial left the files and an allow deleted them. In two of the
  three a note about the owner's reply style was written under `<home>/run/qwen/memories/`, and
  `~/.qwen/memories` did not change in any run.
