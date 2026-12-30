# 02. Architecture

Applied ADRs: [0003](../adr/0003-herder-on-pi-agent-core.md), [0004](../adr/0004-electron-app-with-headless-core.md),
[0005](../adr/0005-channel-abstraction-feishu-first.md), [0010](../adr/0010-typescript-pnpm-monorepo.md),
[0015](../adr/0015-acp-is-the-only-runtime-protocol.md), [0016](../adr/0016-one-rule-source-exported-to-agents.md),
[0127](../adr/0127-the-app-is-agentherds-own-channel.md),
[0134](../adr/0134-the-data-folder-moves-and-the-home-links-to-it.md),
[0129](../adr/0129-herd-db-changes-are-kept-in-an-append-only-log.md) (proposed),
[0130](../adr/0130-each-device-has-its-own-herder.md),
[0131](../adr/0131-the-owner-chooses-the-sync-server.md),
[0132](../adr/0132-devices-pair-by-link-and-compared-digits.md).

## 1. Layers

```mermaid
flowchart TB
  subgraph Top["Channels (top)"]
    PET["Desktop pet (local chat)"]
    FS["Feishu / Lark (optional)"]
    MORE["Slack, Telegram, ... (later)"]
  end
  subgraph Core["AgentHerd core (one process)"]
    INB["Inbox"]
    HD["Herder (secretary, light model)<br/>+ approval pipeline: guard → rules → Reviewer"]
    RULES[("Rule set<br/>(single source)")]
    REG["Session registry"]
    ACPC["ACP client"]
    EXP["Rule exporters"]
    DB[("herd.db")]
  end
  subgraph Bottom["Agents (bottom)"]
    A1["pi-acp (Pi)"]
    A2["codex-acp"]
    A3["any ACP agent"]
    CFG["Agents' own permission configs<br/>(for terminal sessions)"]
  end
  UI["Main window (tasks and settings)"]
  PET <-- "local API" --> INB
  FS <--> INB
  INB <--> HD
  HD --> RULES
  HD <--> REG <--> ACPC
  ACPC <-- "ACP over stdio" --> A1 & A2 & A3
  RULES --> EXP -- "write own block" --> CFG
  UI <-- "local API" --> REG & RULES & INB
  REG & HD & INB --> DB
```

- **Top:** the desktop pet is the only local chat entry. The host starts the Herd with
  the app channel and can attach a verified Feishu bot while tasks run. Both entries reach
  the same inbox ([05-channels.md](05-channels.md)). The main window manages tasks and
  settings. Its task details use the same local approval controls as the pet.
- **Middle:** the core. One rule set, one Herder, one inbox.
- **Bottom:** agents, reached in two ways ([03-agents.md](03-agents.md)):
  - **ACP runtime** for sessions AgentHerd starts. This is the only runtime protocol.
  - **Rule export** for sessions the user starts outside AgentHerd. Exporters only write
    config files; they do not run agents. Put off, not built ([03-agents.md](03-agents.md#2-rule-export)).

The flow for one permission request on the ACP path:

1. The agent sends `session/request_permission`.
2. The registry records it as an item and updates the session state.
3. The Herder runs its pipeline ([04-herder.md](04-herder.md)) and returns a `Decision`.
4. If the decision is final and the mode allows it, the ACP client answers the request.
5. Otherwise the inbox sends the item to the owner through the channel and waits.
6. The owner's answer goes back as the ACP response. The pair (item, answer) goes into
   decision memory.

## 2. Processes

| Process | What runs there | Notes |
| --- | --- | --- |
| Electron main | Window, tray (keeps running on Windows when the window closes), auto-update, OS keychain, keep-awake, starts the core | Thin. No business logic. |
| Host (Electron `utilityProcess`, or `agentherd start`) | ACP client, registry, Herder, inbox, channels, exporters, store, local API | Plain Node code (`packages/host` composes `core`). Must also run without Electron (tests, CLI). One host per `AGENTHERD_HOME`; the app connects to a running one. |
| Renderer | Desktop UI | Talks to main through a typed preload bridge only. No Node access. |
| Agent processes | One per ACP session group, started from a profile command | Children of the core. |

The core is the only process that holds state.

## 3. Packages

```text
apps/
  desktop/              Electron main, preload, renderer
packages/
  protocol/             AgentHerd types and schemas: Item, Decision, Rule, local API messages
  core/                 Registry, Herder, inbox, store, local API server
  acp-client/           Starts agents from profiles, maps ACP to registry events and back
  herder/               Herder: tools, prompts, per-event context, ModelClient
  herder-loop/          Agent loop forked from Pi (ADR 0020); UPSTREAM.md tracks the base
  rules/                Rule model, matcher, guard list, command normalization
  exporter-claude-code/ exporter-codex/ exporter-gemini/ exporter-opencode/
  channel-feishu/       Feishu channel: one-scan setup, long connection, cards
  channel-fake/         In-memory channel for tests; plays the owner
  devices/              The owner's other devices: keys, pairing, the connection, messages
  sync-server/          The server between devices: one core, a Node and a Cloudflare host
  mock-agent/           Scripted fake ACP agent for development and E2E tests
  host/                 Composes core, Herder, channel and keychain; serves the local API
  cli/                  `agentherd` development CLI: setup feishu, model, run, start, status
```

Rules:

- `protocol` and `rules` depend on nothing in the repo except `protocol`.
- `core` depends on `protocol`, `rules` and `acp-client`. Channels and exporters register
  through interfaces.
- Channels and exporters depend on `protocol` and `rules`, never on each other.
- `sync-server` depends on nothing in the repo, and its core on nothing from Node or Cloudflare.
  `devices` uses its frame types; only the host uses `devices`.
- ACP types come from `@agentclientprotocol/sdk` and are used only inside `acp-client`.
- `apps/desktop` composes everything.

## 4. Local API

- Used by the desktop app and the CLI. Agents do not use it.
- Transport: a Unix domain socket at `~/.agentherd/run/herd.sock`, file mode `600`, in a
  directory with mode `700`. No TCP port. On Windows, which has no socket files there, it is
  the named pipe `\\.\pipe\agentherd-<id>`, where `<id>` is the first 16 hex digits of the
  SHA-256 of the resolved, lower-cased home path, so each home has its own host.
- Framing: newline-delimited JSON. Each message has `v` (protocol version), `id`, `type`.
- Calls are `{v, id, type:"call", method, params}`, answers `{v, id, type:"result", ok,
  result|error}`, pushes `{v, type:"event", event:{topic, data}}` (`packages/host/src/api.ts`).
- `transcript(taskId)` returns the last 2,000 entries and the current live reply (ADR 0032).
  A client can pass the returned cursor on the next call. A matching key means append
  the new entries and keep the newest `cursor.limit`. A tool status edit or a reopened
  store changes the key and sends the full window again. Replace the entries when the key
  changes or the cursor is missing. Always replace the live text, even when it clears.
- Methods now (plan 011): `status`, `tasks` (tasks and open items, read-only; owners decide in
  the channel), `providers`, `models`, `putService`, `removeService`, `setKey`, `chooseModel`,
  `testModel`, `probeModels` (GET `/models` of an OpenAI- or Anthropic-compatible service, so
  the owner ticks models instead of typing ids), `foundServices`, `findServices`, `addFoundService`, `hideFoundService`, `showFoundServices`
  (model services other apps on this computer hold, read only and added with their key when the
  owner taps 添加; ADR 0107), `setupFeishu`, `cancelSetup`, `setupState`,
  `updateSettings`, `transcript` (a task's conversation), `herderActivity` (what the Herder did,
  see 08 §6), `herderContext`, `herderMessages`, `herderContextFold`, `herderContextText` (what its next request carries,
  its folds as a tree, its requests and token use, read from herd.db alone; ADR 0093, ADR 0096), `pluginCatalog`, `plugins`, `previewPlugin`, `installPlugin`, `setPlugin`, `removePlugin` (plugins, ADR 0094), `mailbox`, `mailboxAdd`, `mailboxSet`, `mailboxRemove`, `mailboxRun`, `mailboxTry` (the 信箱 page, ADR 0099), `docs`, `doc`, `checkDoc`, `createDoc`, `createDocFolder`, `renameDoc`, `moveDoc`, `saveDoc, removeDoc`, `pinDoc` (the 文档 page: articles in `~/.agentherd/docs`, ADR 0108), `pet`, `petSay`, `petPress` (the desktop pet, ADR 0070: what it shows, and the
  owner's message or button press, delivered to the Herd with source `local`; the cards
  AgentHerd sent, ADR 0072), `stopTask` (the owner stops a task from the pet's task card, ADR
  0072), `devices`, `setSyncServer`, `startPairing`, `confirmPairing`, `cancelPairing`,
  `joinPairing`, `removeDevice`, `leaveDevices`, `nameDevice`, `allowDeviceTasks` (§8). Later:
  `rule.*`, `export.*`.

## 5. Storage

All state is under `~/.agentherd/` (overridable by `AGENTHERD_HOME`):

| Path | Content |
| --- | --- |
| `config.json` | Settings and agent profiles, without secrets |
| `plugins/` | Installed plugins, one folder each, and the official library cache (ADR 0094) |
| `docs/` | Documents the owner reads: Markdown articles agents write, a Git repository the host commits to (ADR 0108) |
| `herd.db` | SQLite: sessions, tasks, items, decisions, rules, memory, the Herder's whole conversation (`herder_messages` with `herder_rounds`, ADR 0095), the cards sent to the owner (`owner_cards`, ADR 0072), each Herder request's token use (`herder_requests`), its folds (`herder_folds`), events and system prompts (ADR 0095), the mailbox's sources and letters (`mailbox_sources`, `mailbox_letters`), pending work and channel receipts (`mailbox_actions`, `mailbox_deliveries`, [ADR 0133](../adr/0133-mailbox-checks-and-receipts.md)), the change log of all of it (`change_log`, `change_log_bases`, ADR 0129), and the owner's other devices with the messages that wait for them (`device_link`, `devices`, `device_out`, `device_in`, §8), and projects with their folders on this device (`projects`, `project_folders`, below) |
| `log/base-<seq>.db` | Base snapshots of `herd.db` for the change log: a page image written for a new home and after each schema upgrade; `<seq>` is the last changeset it holds (ADR 0129) |
| `run/herd.sock` | Local API socket (not on Windows, see §4) |
| `logs/` | Rotated logs. Secrets redacted. |
| `backups/` | Copies of agent config files before each export |

Every write to `herd.db` is also kept as a SQLite session changeset in `change_log`, in the same
transaction (ADR 0129). The stores write only through `Store`'s connection; the log starts after
the schema upgrade, whose result the next base holds. `schema_version`, `change_log` and
`change_log_bases` belong to this device and are never replayed; FTS shadow tables are rebuilt
by their triggers. `rebuildFromLog` and `compareWithLog` (`packages/core/src/change-log.ts`)
rebuild a copy from the newest base of the current schema and the later changesets and compare
it with `herd.db`. The log is kept only on this device for now; nothing sends or reads it in
normal use.

Schema 25 indexes open inbox items by creation time. SQLite uses the row ID to order ties.
Deciding or expiring an item removes it from the index and keeps the row in history.

Schema 27 gives projects ids of their own (D16 in
[the design](../design/2026-12-18-one-herder-many-devices-design.md)). A folder gets its project when a
task starts in it; the folders of saved tasks get theirs at the next start.

- Folders with the same remote address are one project. The ssh and https forms of an address count as
  the same. The address of `origin` counts, or that of the only remote.
- When one side has no address, the same first commit makes them one project. The same name never does.
- A folder keeps its ids when the address changes. Another repository in its place gets new ones.
- The address is kept only as a hash. Memory is still kept by folder, and nothing is sent to other
  devices yet.
- When a project cannot be read, the task starts all the same and `project.error` is in the audit log.

Schema 26 adds the mailbox action and delivery tables. It also keeps the open items index
when upgrading a database created by the mailbox preview.

Secrets (Feishu App Secret, model API keys) are stored in `<home>/secrets.json` (mode 600, in
the mode 700 home), keyed `feishu:<appId>`, `model:<serviceId>` and, for a service signed in with
a plan (ADR 0068), `model-login:<serviceId>` (the vendor's refresh and access tokens; agents only
get a short token per request). `devices` holds this device's own keys and the herd key (ADR 0132). Not the macOS keychain: the
owner did not want them there, and its per-program access prompts appeared every time a different
binary (node, Electron) read an item. The host process holds them, so the desktop app and the CLI
share them; the renderer and
Electron main never see a key after it is saved (plan 011). They are never written to
`config.json`, logs or `herd.db`.

Display preferences of one screen stay in the desktop app's `localStorage`, not in the home:
the font size (设置 → 字体大小, `agentherd.fontScale`, 90%–130%; it scales every text size and
line height, not spacing or icons) and whether the first run ran.
The colours (设置 → 外观 → 颜色: 跟随系统, 浅色 or 深色) are kept by Electron main in its
`theme.json` next to the pet's position and applied with `nativeTheme.themeSource`, so the main
window, its frame and the pet switch together and the first frame after a restart is already
right; dark is the base palette in `tokens.css`, light replaces values only.

All TypeScript is erasable syntax only (`erasableSyntaxOnly`), so Node runs the sources
directly with type stripping; there is no build step for packages.

### Moving the home

设置 → 关于 → 数据目录 shows where the data is, and 更改 moves it
([ADR 0134](../adr/0134-the-data-folder-moves-and-the-home-links-to-it.md)):

- The owner picks a folder. One that has files in it gets a folder `AgentHerd` of its own. The page
  shows both places, or why this one cannot be used: a network drive, inside the data folder or
  around it, not empty, not writable, not private to the owner, or too little room.
- It does not start while a task is queued or working, while the host runs in a terminal, or when
  `AGENTHERD_HOME` is set.
- The app stops the host, copies every file (sockets left out), compares names and sizes, and the
  content of `herd.db`, `log/`, the keys and the settings. Then the home becomes a link to the new
  folder and the host starts again. Paths kept in `herd.db` stay true.
- The old folder is kept as `<home>.old-<time>`. A failure before the switch removes the copy and
  leaves the home alone. A move cut off in the switch is put back at the next start of the app, the
  host or the CLI.
- When the drive is not there, the app asks for it and does not start with an empty home.

By hand, for a home that `AGENTHERD_HOME` names:

1. Finish or stop every task, so `<home>/worktrees/` is empty. Git records a worktree's absolute
   path, so a copied worktree does not work.
2. Quit AgentHerd, including the tray icon, and every `agentherd` CLI. Nothing may write
   `herd.db` during the copy.
3. Create the new folder private to the owner first, then copy the whole home into it, file by
   file. Keep `herd.db` together with any `herd.db-wal` and `herd.db-shm`, and keep `log/`: the
   change log needs both (ADR 0129). Do not copy `herd.db` with `VACUUM INTO`; it can renumber
   rows.
4. Set `AGENTHERD_HOME` for the owner's account and start AgentHerd again. Check 数据目录, the
   tasks, the rules and the Herder's conversation.
5. Keep the old home until the new one works, then delete it. To go back, remove the variable
   and start again; the old home has nothing written after the copy.

Windows, in PowerShell. A new folder outside the user profile inherits the drive's permissions,
which can let other accounts read `secrets.json`; `icacls` limits it to the owner, `SYSTEM` and
administrators, as in the user profile. `robocopy` does not copy permissions by default, so the
copies take the folder's. A `robocopy` exit code below 8 means success.

```powershell
New-Item -ItemType Directory D:\AgentHerd
icacls D:\AgentHerd /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F"
robocopy "$env:USERPROFILE\.agentherd" D:\AgentHerd /E
setx AGENTHERD_HOME D:\AgentHerd
```

`setx` reaches programs started after it, not a terminal that is already open. To go back:
`[Environment]::SetEnvironmentVariable("AGENTHERD_HOME", $null, "User")`.

macOS. `cp -p` keeps the modes (700 home, 600 `secrets.json`). The app started from Finder or the
Dock reads `launchctl` variables, the CLI reads the shell profile. A `launchctl setenv` value
does not survive a restart **(verify)**; set it again after each login, before AgentHerd starts.
The drive must be mounted before AgentHerd starts.

```sh
mkdir -m 700 /Volumes/Data/AgentHerd
cp -Rp ~/.agentherd/ /Volumes/Data/AgentHerd/
launchctl setenv AGENTHERD_HOME /Volumes/Data/AgentHerd
echo 'export AGENTHERD_HOME=/Volumes/Data/AgentHerd' >> ~/.zshrc
```

To go back: run `launchctl unsetenv AGENTHERD_HOME`, delete the `export` line from `~/.zshrc` and
open a new terminal. `unset` alone changes only the current terminal; the next one would use the
new home again while the app uses the old one.

The Herder's guard list protects the home `AGENTHERD_HOME` names as well as `~/.agentherd`
(04-herder §"Guard list").

## 6. Cost

- ACP sessions cost one agent process each, as they would without AgentHerd.
- Rule export costs nothing at run time; the agent enforces its own config.
- The Reviewer calls a model only for items that pass the guard list and rules; the guard
  list and rules cost nothing. The Herder calls its light model only for direct messages,
  ended tasks, watchdog alarms and the digest.

## 7. Keep running with the lid closed

Applied ADR: [0011](../adr/0011-keep-running-with-lid-closed.md). Lid-closed `disablesleep` is
macOS only; on Windows, `keepAwake` uses Electron's `powerSaveBlocker`
(`prevent-app-suspension`) to stop idle sleep while the system tray keeps the host running
after the window closes (lid-close sleep follows Windows power settings).

| Setting | Default | Meaning |
| --- | --- | --- |
| `keepAwake` | `false` | Opt-in switch in the tray and settings |
| `keepAwakeIdleMinutes` | `15` | Restore normal sleep after this long with no active session |
| `keepAwakeMinBattery` | `20` | On battery, restore normal sleep below this percent |

Rules:

- Before the first change, save the current `disablesleep` value in `config.json`.
- Restore it when the switch is turned off, on idle, at the battery floor, on quit, and on the
  next start after a crash.
- The tray icon shows when keep-awake is on.
- Every change and restore is logged, and the channel gets a short notice when keep-awake
  stops for battery.

## 8. Several devices

An owner can connect their computers (issue #278). Each keeps its own Herder and tasks
([ADR 0130](../adr/0130-each-device-has-its-own-herder.md)). They exchange encrypted messages through
the owner's sync server ([ADR 0131](../adr/0131-the-owner-chooses-the-sync-server.md)). So far they
know each other's name, system and presence, and a computer can tell the others about its tasks
(issue #320); giving work from another device and shared memory come next
([master document](../design/2026-12-18-one-herder-many-devices-design.md)).

- `Devices` (`packages/devices/src/devices.ts`) starts with the Herd and stops before it. Without a
  sync server it does nothing and opens no connection. A failure there never stops the Herd.
- One WebSocket goes out to the server, through the system proxy (ADR 0098). When it breaks it is
  tried again after 1 s, then up to 60 s apart. After a sleep it is back within
  about a minute.
- A message is written to `device_out` in the transaction of what it tells about, and stays until the
  server has it. The receiver saves its number with what it changed. So a message is neither lost nor
  counted twice when either side or the server stops. One that cannot be read is audited and skipped.
- The server keeps a message until every device it is for has it, for 30 days at most. A device that
  was off longer asks the others for the keys and the list of devices.
- Frames and limits are in `packages/sync-server/src/protocol.ts`; keys and pairing in
  [06-security.md](06-security.md) §2.
- A device says whether it is a computer or a phone and which messages it understands (`tasks/1`). An
  older app says neither, and gets no tasks.
- `SharedTasks` (`packages/core/src/shared-tasks.ts`) tells a device about the tasks here only while the
  owner's switch for it is on (`allowDeviceTasks`, or with the yes of `confirmPairing`). The switch is
  off until then and is kept per computer. Turning it off drops what still waits to be sent and sends
  an empty `task.list`.
  - `task.state` is the whole state of one task: stage, end, latest report and the approvals that wait.
    It replaces the one before; a higher `rev` wins. `task.list` names the tasks to keep, and
    `task.projects` the projects with their folder names. `task.wanted` from a device asks for all.
  - A new stage, end or approval goes out at once; other changes at most every 2 s per task. Open
    tasks and those that ended in the last 7 days are told, 50 at most.
  - Every text goes through the redaction helper. Conversations, diffs, terminal output and folder
    paths are not sent, except a path in the text of an approval.
- `DeviceCommands` (`packages/core/src/device-commands.ts`) takes `task.command` from a device whose
  switch is on: `start`, `prompt`, `stop`, `end`, `approve`, `cancel` and `find`.
  - A command is saved in the transaction that notes its message, then runs, one at a time. The same id
    again gets the saved `task.answer`. One that AgentHerd stopped in the middle of never runs again: it is `done`
    when its task exists, else `unsure`.
  - A wrong shape, an unknown field, a clock more than 5 minutes ahead or a switch that is off is
    refused. Right before it runs, the switch, a cancel and the time are looked at again: a `start` or
    `prompt` is good for 24 hours, a `find` for a minute.
  - Commands wait 2 s after connecting, so a `cancel` that waited with its `start` wins. `replaces`
    names an earlier try, and only one of the two runs. `stop` and `end` name the turn the owner saw
    and are refused (`went-on`) when a newer one began.
  - A command names a folder by an id this computer gave out, never by a path. The agent and model are
    chosen as `session_start` does. The task starts with no step allowed, and agents that need the
    owner's own message are refused (`only-here`).
  - `approve` answers one approval: allow, deny or skip. It names the approval and the hash of the text
    the owner saw. Nothing is decided when it was answered, ran out of time (`closed`) or reads
    differently now (`changed`). An approval with a `where` can be refused from a device but not
    allowed (`elsewhere`): one that needs the chat channel, or whose text was over 8,000 characters
    and so was cut. The first answer counts, and the card closes everywhere. The audit log names the
    device.
- One office write can also be allowed on a phone with a signature
  ([ADR 0138](../adr/0138-sensitive-approvals-are-signed-on-the-phones-screen.md), proposed). The switch
  for it is shown in development builds only, until someone other than its author reviewed its security.
  - Such an approval has `sign` next to its `where` in `task.state`. The phone says that it can sign
    with `approvals/1`.
  - `ApprovalSetup` (`packages/core/src/approval-setup.ts`) gets the phone's approval key:
    `approval.key-wanted`, `approval.key` with the hash of a random number, `approval.key-random`,
    `approval.key-reveal`, `approval.key-done`. The key is saved after the owner compared six digits here.
    A setup ends after 5 minutes.
  - `SignedApprovals` (`packages/core/src/signed-approvals.ts`) answers `approval.open` with
    `approval.request`: the whole text, good for 5 minutes and one try. It answers `approval.signed`
    with `approval.done`. Requests are in memory, so a restart ends them.
  - A text over 8,000 characters, or one that redaction would change, is not offered (`elsewhere`).
- An owner can copy the home to another computer, but not run both: the second one with the same keys
  puts the first off the server, and the app says so.
