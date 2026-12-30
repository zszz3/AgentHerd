# Glossary

Use these terms in code, UI text, docs and commit messages. Read this page before you name a
new type, table, IPC channel or product string.

| Term | Meaning | Do not use |
| --- | --- | --- |
| **AgentHerd** | The product | Herd (alone), the bot |
| **Herder** | The one resident secretary agent: talks with the owner, starts and steers sessions, relays, keeps the board. Never approves | supervisor, manager, router, brain |
| **Approval pipeline** | Guard list → rules → Reviewer → owner, for permission requests and agent questions | Herder (for this) |
| **Reviewer** | One call to the strongest model for one item, inside the approval pipeline | judge, L2 |
| **Connection action** | One thing an agent can do through a connection: a tool (`app:<TOOL_SLUG>`) or a 飞书 area's read, new file or change (`lark:<domain>:<kind>`). The owner sets each to **问我** (ask first) or **不问** (run without a card) in its drawer (ADR 0114) | permission, scope (for this) |
| **Outside action** | A step of a task that leaves the Mac or changes something outside it (an app call that is not read-only, a send, a push, a 飞书 file made or changed), recorded in `actions`. **Unsure**: it started and nobody saw it end (ADR 0115) | side effect, external op |
| **Relay** | The owner talks directly to one task's session; the Herder steps out | transfer, attach |
| **Board** | The pinned card that lists all tasks and their stages | dashboard |
| **Stage** | A task's place on the board: `queued`, `working`, `needs-owner`, `stuck`, `done`, `failed` | status (for tasks) |
| **Report** | What an agent did, sent at task end: its final reply, or its own summary when the reply is long | summary |
| **Watchdog** | Code that raises alarms for loops, silence and crashes | |
| **Agent** | A coding agent product (Claude Code, Codex, an ACP agent) | bot, worker |
| **Session** | One conversation of one agent, identified by the agent's own session id | thread, chat |
| **ACP** | Agent Client Protocol; the only runtime protocol between AgentHerd and agents | |
| **Agent profile** | Config that says how to start one ACP agent (command, env) | adapter, driver |
| **Exporter** | Code that writes AgentHerd rules into one agent's own permission config | adapter, sync |
| **Export status** | Per rule and agent: `exact`, `narrowed` or `not exported` | |
| **Item** | An event that needs the owner, or a notification for the owner, in the inbox | ticket, task, request |
| **Inbox** | The queue of open items | |
| **Decision** | The result for one item: allow, deny, answer, escalate | verdict |
| **Escalate** | Send the item to the owner | |
| **Rule** | A deterministic match + action (L0) | policy |
| **Guard list** | Built-in matches that always escalate | blocklist |
| **Precedent** | A past decision used to decide a new item | |
| **Example request** | A short request the owner might send when a memory entry should come back, written with the entry; a turn brings the entry when it is close to one ([ADR 0117](../adr/0117-memory-comes-back-by-example-requests.md)) | trigger, keyword, query (for this) |
| **Mode** | How much AgentHerd applies by itself: `observe`, `assist`, `auto` | level |
| **Channel** | How the Herd talks with the owner through the desktop pet or a bound chat app. The main window manages tasks and settings. | IM, notifier |
| **Owner** | The one person allowed to act on items | admin, user (in code) |
| **Card** | A channel message for one item | |
| **Task** | One piece of work the Herder started for the owner, with its session(s) | job, ticket |
| **Tool catalog** | The one list of every tool AgentHerd can run, from every source, reachable through `tool_search`, `tool_show` and `tool_call` ([ADR 0110](../adr/0110-one-tool-catalog-and-three-entry-tools.md)) | router, registry, tool list |
| **Connection** | One app, account or source the owner turned on in 应用连接 (Composio toolkit, 小红书, 知乎, news, 自选股, 雪球基金, plugins, 企业微信, 钉钉, 飞书) | integration, provider, source (for one connection) |
| **Project id** | The random id of a project, the same for every folder that holds it. Which folders those are is kept per device | project path, repo id |
| **Sync server** | The server that passes messages between paired devices and keeps them, encrypted, for one that is off. The owner runs it ([ADR 0131](../adr/0131-the-owner-chooses-the-sync-server.md)) | relay, hub, cloud |
| **Paired device** | Another device of the owner that this one trusts, by its key ([ADR 0132](../adr/0132-devices-pair-by-link-and-compared-digits.md)) | peer, node |
| **Device command** | What a paired device tells this computer to do: start, prompt, stop, end, approve, cancel or find ([ADR 0137](../adr/0137-a-computer-takes-commands-only-from-devices-it-allows.md)) | remote call |
| **Approval key** | A key in the phone's secure hardware that signs one sensitive approval after the owner's fingerprint or screen lock. It is not the device key ([ADR 0138](../adr/0138-sensitive-approvals-are-signed-on-the-phones-screen.md)) | device key, fingerprint |
| **Herd key** | The key all paired devices share and the sync server never has | group key, password |
| **Camp** (营地) | The page that shows each device as a meadow, with its Herder and one animal per task. Called 牧场 until 2026-12-23; the code still says `pasture` | pasture, hive, farm |
| **Edge tuck** | The pet's resting position at the left or right edge of the desktop after the owner drops it there with an outward push | |
| **Edge grip** | The pose in which a tucked pet holds the desktop edge with both hands and shows its head on the visible side | |
| **Change log** | The append-only list of SQLite changesets (`change_log`) that keeps every write to `herd.db`; a copy rebuilt from a **base snapshot** (`log/base-<seq>.db`) and the changesets after it equals `herd.db` ([ADR 0129](../adr/0129-herd-db-changes-are-kept-in-an-append-only-log.md)) | journal, WAL, event log |
