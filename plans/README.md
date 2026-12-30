# Plans

A plan is a step-by-step task that a coding agent can execute without guessing. Plans are
written after the spec they implement is stable. They are never deleted: their state changes
in the table below.

Format: copy [TEMPLATE.md](TEMPLATE.md). File name: `NNN-<outcome-in-kebab-case>.md`, where
the name says what is true when the plan is done (for example
`001-mock-approval-reaches-feishu-card.md`).

States: `TODO`, `IN PROGRESS`, `DONE`, `BLOCKED: <reason>`, `REJECTED: <reason>`,
`SUPERSEDED BY NNN`.

| Plan | Title | Milestone | Size | Depends on | State |
| --- | --- | --- | --- | --- | --- |
| [001](001-workspace-protocol-and-rules.md) | The workspace builds, and protocol types and rules are tested | M1 | M | — | DONE |
| [002](002-acp-client-drives-mock-agent.md) | The ACP client runs a scripted mock agent and answers its permission requests | M1 | M | 001 | DONE |
| [003](003-core-approval-loop-with-fake-channel.md) | A mock agent's permission request reaches the owner and the answer goes back | M1 | L | 001, 002 | DONE |
| [004](004-feishu-channel-and-cli.md) | The owner approves a mock agent's request from a real Feishu card, started from a CLI | M1 | M | 003 | DONE |
| [005](005-herder-loop-fork-and-sync.md) | Pi's agent loop lives in packages/herder-loop and one upstream sync has been done with the sync script | M2 | M | ADR 0020 | DONE |
| [006](006-dsh-session-through-acp.md) | A DSH session runs through ACP and its permission requests reach the owner (Q07) | M2 | M | 004 | DONE |
| [007](007-stages-watchdog-board-reports.md) | Tasks have stages, a watchdog, a pinned board and completion reports | M2 | L | 006 | DONE |
| [008](008-long-lived-tasks-relay-and-commands.md) | Tasks stay open, the owner starts and relays to them from chat with fixed commands | M2 | L | 007 | DONE |
| [009](009-herder-answers-and-starts-tasks.md) | The Herder answers the owner, starts tasks from chat, and never approves | M2 | L | 005, 008 | DONE (manual run pending) |
| [010](010-model-list-and-roles.md) | The owner keeps a list of model services and chooses the model of each role (ADR 0021) | M2 | M | 009 | DONE (manual run pending) |
| [011](011-desktop-app-onboarding-models-tasks.md) | The desktop app binds Feishu, configures models, and shows tasks and open items | M2 | L | 010 | WITHDRAWN |
| [012](012-pi-and-dsh-agents.md) | Pi joins next to DSH through a bundled ACP bridge with an approval gate (ADR 0022) | M2 | M | 011 | DONE (manual run pending) |
| [013](013-app-downloads-agents.md) | The desktop app downloads Pi on the Agent page; no terminal install (ADR 0023) | M2 | M | 012 | DONE (manual run pending) |
| [014](014-six-agents-latest-and-check.md) | Six agents downloaded at their latest release, and a 验证 button (ADR 0024) | M2 | L | 013 | DONE (manual run pending) |
| [015](015-herder-picks-model.md) | The Herder picks the model of each task (ADR 0025) | M2 | M | 014 | DONE (manual run pending) |
| [016](016-model-guide.md) | A model guide for the Herder, editable on the 主管 page (ADR 0026) | M2 | S | 015 | DONE (manual run pending) |
| [017](017-import-pi-desktop.md) | Import model services from PI-Desktop (ADR 0027) | M2 | S | 010 | DONE (manual run pending) |
| [018](018-model-tiers.md) | Model tiers arranged by dragging (ADR 0028) | M2 | S | 016 | DONE (manual run pending) |
| [019](019-tool-catalog-entry-tools.md) | One catalog, and the Herder and tasks reach every tool through `tool_search`, `tool_show` and `tool_call`; the Herder can open a connection (ADR 0110) | M2 | L | — | DONE |
| [020](020-every-herd-db-write-is-kept-in-a-change-log.md) | Every write to herd.db is kept in an append-only change log, and a copy rebuilt from the log equals herd.db (ADR 0129, proposed) | M3 | L | — | DONE |
| [021](021-the-herd-runs-without-feishu.md) | Chat in the pet without Feishu. Bind the bot later without interrupting tasks or sending history ([ADR 0127](../docs/adr/0127-the-app-is-agentherds-own-channel.md)) | M3 | L | — | DONE |
| [022](022-the-host-has-a-herder-part-and-a-workstation-part.md) | The host has a Herder part and a workstation part, with one plain-data interface between them (ADR 0128, proposed) | M3 | L | — | BLOCKED: [ADR 0130](../docs/adr/0130-each-device-has-its-own-herder.md) moved the line between devices; rewrite or drop |
| [023](023-one-sync-server-runs-on-node-and-on-cloudflare.md) | One sync server runs on Node and on Cloudflare, and keeps messages for devices that are off ([ADR 0131](../docs/adr/0131-the-owner-chooses-the-sync-server.md)) | M3 | M | — | IN PROGRESS: works on Node and on Cloudflare\'s local runtime; the Dockerfile, the Cloudflare installer and the real runs are open |
| [024](024-two-computers-pair-and-exchange-encrypted-messages.md) | Two computers pair and exchange encrypted messages through the owner's sync server | M3 | L | 023 | IN PROGRESS: built and tested on one computer; changing the server, the run between two computers and a second reviewer of the code are open |
| [025](025-projects-have-ids.md) | Projects have ids, and each device keeps their folders | M3 | S | — | DONE |
| [026](026-a-computer-tells-allowed-devices-about-its-tasks.md) | A computer tells the devices the owner allows about its tasks | M3 | M | 024, 025 | DONE |
| [027](027-a-computer-takes-work-from-allowed-devices.md) | A computer takes work from the devices the owner allows | M3 | M | 026 | DONE |
| [028](028-an-allowed-device-answers-approvals.md) | An allowed device answers the approvals of a computer's tasks | M3 | S | 027 | DONE |
| [029](029-a-computer-checks-approvals-signed-on-the-phone.md) | A computer checks sensitive approvals signed on the phone (ADR 0138, proposed) | M3 | M | 028 | IN PROGRESS: built; the switch stays out of releases until the security review |

M3 is "a Herder on every device": the master document is
[docs/design/2026-12-18-one-herder-many-devices-design.md](../docs/design/2026-12-18-one-herder-many-devices-design.md).
Later M3 plans are listed in its roadmap and written when their open questions are answered.

Plan 021, Step 5 (macOS, 2026-12-21): With an empty `AGENTHERD_HOME`, the desktop dev app
skipped bot setup and got a reply in the pet from a local model stub. Turning the pet off and
back on in Settings kept the conversation. The next request included the first exchange.
With the bot unbound, a stub `lark-cli` showed the setup hint for a missing app and the
account and grants for an independent login. This run used no live Feishu account.
On quit, Electron reported code 0, but macOS recorded a host abort during native cleanup.
This also occurred on 225a6d7 with a fake channel and memory jobs enabled.

Plan 021, Step 6 (macOS, 2026-12-21): All seven app scenarios passed offline. In Electron,
reopening the pet from Settings kept the conversation and let the owner approve the same
mock task. The binding and tool tests used a fake channel and a stub CLI.

Plan 021, live Feishu check (macOS, 2026-12-21): One account got policy error 21001
after bot creation. No binding was saved and the pet still answered `/help`. With another
account, the same build connected, exchanged messages and kept earlier chat and cards
local. A choice tapped on the phone closed the new card in the pet with one recorded
answer. The Herder used a local model stub.

## Historical plans

These dated plans record past work. Their checklists describe the original implementation.
Use the [agent tools spec](../docs/spec/09-agent-tools.md) for current behavior.

- [Agent MCP gateway and herd_report](2026-11-07-agent-mcp-gateway.md)
- [Composio apps for agents](2026-11-07-composio-apps.md)
- [DingTalk Workspace CLI connector](2026-11-23-dingtalk-dws.md)

Plans 023 and 024, own server (2026-12-23): the one-file build ran under systemd on the maintainer's
Aliyun server (Ubuntu 22.04, Node 22.23). Three hosts with their own homes on one Mac used it through an
SSH tunnel, because its port was not open to the internet yet: a wrong password and a wrong certificate
were refused, pairing took under 1 s without the owner's part, a new name arrived in 60 ms, a message
for a host that was off survived a restart of the server, and a removed host was cut off while the
third stayed connected. No name was in the server's files or log. Open: two real computers, the
address without a tunnel, Cloudflare.
