# 09. Agent tools and apps

Applied ADRs: [0019](../adr/0019-relay-verbatim-board-and-reports.md),
[0029](../adr/0029-only-mass-deletes-ask-the-owner.md),
[0056](../adr/0056-leaving-the-mac-asks-and-questions-close.md),
[0041](../adr/0041-agent-tools-through-a-local-mcp-gateway.md),
[0060](../adr/0060-pi-tools-through-the-mcp-gateway.md),
[0076](../adr/0076-westock-market-quotes-and-research-cli.md),
[0077](../adr/0077-xueqiu-danjuan-fund-holdings.md),
[0103](../adr/0103-wecom-office-tools-use-the-task-gateway.md),
[0110](../adr/0110-one-tool-catalog-and-three-entry-tools.md),
[0114](../adr/0114-the-owner-sets-each-connection-action.md),
[0123](../adr/0123-mijia-uses-an-external-read-only-worker.md),
[0124](../adr/0124-mijia-writes-require-exact-owner-confirmation.md),
[0127](../adr/0127-the-app-is-agentherds-own-channel.md),
[0141](../adr/0141-the-host-uses-a-credential-for-one-operation.md).

AgentHerd gives every task one MCP server, `agentherd`. Through it the agent reports progress
(`herd_report`) and uses any tool of any source the owner has turned on, found through one
catalog (§1b): those tools may be AgentHerd's own, or
[Composio](https://composio.dev) apps (Gmail, Slack, GitHub …) run with the owner's own Composio
key.

```mermaid
flowchart LR
  A["Agent (ACP)"] -- "stdio MCP" --> S["agentherd-mcp<br/>(relay script)"]
  S -- "local socket + task token" --> G["Gateway (host)"]
  G -- "herd_report" --> C["Core: board, stages"]
  G -- "app call" --> P["Approval pipeline"]
  P -- "allowed" --> X["Composio<br/>(x-api-key)"]
  P -- "ask" --> O["Owner (card)"]
```

## 1. Gateway

### How an agent gets it

- `session/new` and `session/load` carry
  `mcpServers: [{ name: "agentherd", command, args, env }]` (stdio). `command`/`args` run
  `packages/host/bin/agentherd-mcp.ts` with the host's Node (`process.execPath`, `ELECTRON_RUN_AS_NODE=1` in the
  app). `env` has `AGENTHERD_MCP_SOCKET` (the gateway socket) and `AGENTHERD_MCP_TOKEN`.
- A profile with `mcp: false` gets `mcpServers: []` as before. The Pi bridge (`packages/pi-acp`,
  ADR 0060) queries `tools/list` on stdio `mcpServers` when a session starts or loads and
  registers their tools in Pi via `extension/mcp.ts`.
- Oh My Pi receives this server over ACP. A launch overlay permits the gateway entry points
  under OMP’s always-ask policy. Connected actions still go through §3. The host allows
  5 seconds for MCP startup ([ADR 0126](../adr/0126-oh-my-pi.md)).
- The relay script does no MCP itself: it reads newline-delimited JSON-RPC from stdin, sends each
  message to the socket with the token, and writes the answers to stdout. When the socket closes
  it exits.

### Socket and token

- The gateway socket sits next to the host socket: `<home>/run/mcp.sock` (mode 600, directory
  700) or the named pipe `\\.\pipe\agentherd-mcp-<hash of resolved, lower-cased home>` on Windows. No TCP listener.
- The token is 32 random bytes per task, made when the task's session starts and dropped when the
  task ends. A message with an unknown token is answered with a JSON-RPC error and closes the
  connection. The token is never written to the audit log or the transcript.

### MCP subset

| Method | Answer |
| --- | --- |
| `initialize` | `protocolVersion` as asked (fallback `2025-06-18`), `capabilities: { tools: {} }`, server info `agentherd` |
| `notifications/cancelled` | Retire the pending GitHub Actions read with the same socket and typed `requestId`. Send no response to the notification. |
| `notifications/initialized`, other notifications | Ignored |
| `ping` | `{}` |
| `tools/list` | `herd_report`, `herd_ack`, `DOCS_CHECK` and the three entry tools of §1b, one page, the same on every task |
| `tools/call` | §2 / §3; errors are tool results with `isError: true`, not JSON-RPC errors |
| anything else | JSON-RPC error `-32601` |

## 1b. The catalog and the three entry tools (ADR 0110)

Every tool AgentHerd can run, from every source of §3, is one entry in one catalog: name,
toolkit, one-line description, whether it is read-only, and its schema. The gateway and the
Herder read the same catalog. Neither of them lists a source's tools directly, so a connection
the owner turns on adds nothing to a session's `tools/list` and nothing to a prompt.

| Tool | Answer |
| --- | --- |
| `tool_search(query?, toolkit?)` | Up to 40 lines: name, toolkit, one line, and whether it is read-only. Words match the name, the toolkit and the description. No query lists the connections that are on now, with one line each |
| `tool_show(name, path?)` | One tool: its description, schema and the source's notes on using it. A skill's `SKILL.md`, or one file it names under `references/`, with the file's SHA-256; a changed file is refused with a tool error instead of half-followed |
| `tool_call(name, args)` | Runs the tool through the approval pipeline of §3 and answers its result, cut at 20,000 characters (a skill at 30,000) |

The three cost nothing to call and never ask the owner.

**Read-only is the door to the Herder.** A tool is read-only when `isReadOnly`
(`packages/core/src/tool-catalog.ts`) holds: `readOnly === true` and `create`, `update` and
`destructive` all `false`. A tool whose hints are unknown is not read-only. The Herder may call
read-only tools; a task may call either kind. The Herder asking to run anything else gets a tool
error saying to start a task: it queues no approval, because it never approves (04-herder §1).

**Search covers what is on.** Only turned-on sources are in the catalog. When nothing matches and
the query names a service that is off, the answer says which one is off and that
`connection_open` turns it on, so an empty answer still tells the Herder what to do.

**The Herder opens connections, never closes them.** `connection_open(connection, why, app?)`
takes a fixed list from its own definition, so the description never changes: `资讯`, `自选股`,
`雪球`, `小红书`, `知乎`, `企业微信`, `钉钉`, `飞书`, and `Composio` with `app` naming the
toolkit. The Herder asks the owner first, on a card with its reason and that connection's risk
notice; the tool answers `asked` at once and remembers only when it asked. The owner's answer
reaches the Herder as a turn; on 打开 it calls `connection_open` again without `why`, which runs
the same work as the 应用连接 page. A call without `why` for a connection the owner was not asked
about in the last 10 minutes is refused with "ask the owner first", so no path opens one unasked. Only the owner accepts a risk notice, scans a code or pastes a key
(never in chat, 06-security §2); the QR code or sign-in link goes to the owner alone. A
connection already open answers `已经开着了`. There is no tool to close one: a running task may
be using it.

**The Herder's own tools.** §2's `herd_report` and `herd_ack` stay apart from the catalog (they
belong to one task's token). The Herder keeps its session, mailbox, memory, read, web and context
tools (04-herder §1) and gains §1b's three and `connection_open`; its `feed_read`, `stock_quote`,
`fund_holdings`, `plugin_call` and `plugin_skill` are gone, their sources now read through
`tool_call`. Its system prompt lists which connections are open and in whose name, and stops
there: the plugin tools and skills come from `tool_search` when needed, not from every request.

## 2. `herd_report`

Input as in [04-herder.md §2](04-herder.md): `state` (`progress`, `waiting`, `ready`, `blocked`,
`failed`, `dropped`), `summary` (one or two sentences for the owner, ≤ 100 words; longer is
refused with a tool error, [ADR 0049](../adr/0049-short-messages-written-by-the-agent.md)), optional `changes`, `tests`,
`risks`, `links` (strings). The gateway validates it, hands it to the core for the task the token
belongs to, and answers `"reported"`. The core treats it as the agent report source of 04-herder
§2.

`herd_ack(text)` ([ADR 0046](../adr/0046-tell-the-owner-at-the-right-time.md), ADR 0049): one line
(≤ 30 words) sent to the owner at once, labeled with the task, as a reply to the owner's message
that started the turn when there is one. Once per turn, only while a turn runs, and not in turns
AgentHerd started itself; otherwise, or when longer, the answer is a tool error. In a turn the
owner did not ask for directly (the Herder started it, or its pull request woke it) the line only
goes on the task board ([ADR 0061](../adr/0061-small-news-on-the-board.md)).

## 3. Apps through Composio

### Setup (desktop app, 应用连接 → 账号 → 更多应用)

1. The owner pastes a Composio API key (from platform.composio.dev). The host checks it with one
   API call and stores it in `secrets.json` under `composio`; the UI can replace or remove it, never
   read it.
2. The app lists toolkits with their state (`已连接` / `未连接`), from the Composio session's
   toolkit list. A search field finds more toolkits by name or slug (case-insensitive, with
   surrounding spaces ignored). Description-only matches are hidden, including connected apps
   that do not match. The current search stays in force while requests are pending or connection
   events arrive; an older search response cannot replace a newer one. Search results do not
   overwrite the default list. Clearing the field restores that list immediately, without waiting
   for the background refresh. Default and search lists show five apps at a time, connected apps
   first (counting toward the five). **显示更多** reveals another five already loaded rows without
   a network request and disappears when all are visible. Changing or clearing the search resets
   the visible count to five.
3. **连接** asks Composio for an authorization link for that toolkit and opens it in the browser;
   the app polls until the connection is active (or 5 minutes pass). **断开** deletes the connected
   account.
4. `apps.composioUserId` in `config.json` is made once (`agentherd-<16 hex>`) and used as the
   Composio `user_id` for every call.

### Composio session

The host keeps one Composio tool-router session (REST v3.1,
`POST https://backend.composio.dev/api/v3.1/tool_router/session`) for the user id, created on
first use and again after a connection changes or the key changes. Its config:

- `manage_connections.enable: false` (connecting is done in the app),
- `workbench.enable: false` (no remote code sandbox),
- toolkits: the connected ones.

The host is an MCP client of the session's hosted MCP endpoint (`mcp.url`, header `x-api-key`).
Composio's tools join the catalog (§1b) under their slugs, and `tool_call` forwards to the
`tools/call` of that endpoint after the approval step below. Without a key, or when Composio
cannot be reached, its entries are absent and `tool_search` answers that Composio is off; a call
to one gets an error result saying why.

### Approval

Before a call is forwarded the gateway finds the app tools it would run: the tool itself, or
for an execute meta tool (`COMPOSIO_MULTI_EXECUTE_TOOL`) each `tool_slug` in its arguments. Search
and schema meta tools run no app tool and are forwarded directly. For each app tool it reads the
tool's hints (Composio tool tags `readOnlyHint`, `destructiveHint`, …; cached per slug for a
day) and makes one item per call. When one call runs several app tools, the item lists them all
and is decided by the strictest of them (owner > approved):

| Field | Value |
| --- | --- |
| `kind` | `permission` |
| `toolCall.kind` | `app` |
| `toolCall.title` | `<toolkit name>: <tool name>`, e.g. `Gmail: Send Email` |
| `toolCall.command` | the tool slug, e.g. `GMAIL_SEND_EMAIL` |
| `toolCall.rawInput` | the arguments |
| `toolCall.appHints` | the hints |

The pipeline (04-herder §3) decides with these steps, after mass delete, `extraGuards` and the
leaving-the-Mac check: a slug that sends, replies, forwards, posts, publishes, comments, invites,
shares or merges, or creates a pull request or issue, asks the owner unless the task allowed that
step (ADR 0056):

| Tool | `assist` / `auto` | `observe` |
| --- | --- | --- |
| `readOnlyHint` | approved | approved |
| `destructiveHint`, or no hints known | owner | owner |
| any other (create, update) | approved, in the audit log and the report | owner |

Owner rules apply as for commands: a rule with `toolKind: "app"` and a `command` glob on the slug
(`GMAIL_SEND_*`) allows or denies. "Always do this" on an app card creates such a rule for that
slug. A denied call is answered with an error result `"The owner did not allow <title>."`; the
agent continues.

The card shows the title, the toolkit and the arguments as JSON, at most 20 lines, after
redaction (06-security §2).

### What the Herder knows

- `session_list` gains a line `Connected apps (agents use them through their agentherd tools): Gmail, GitHub`
  (nothing without a key or without connected apps). The names are the ones last read from Composio;
  the host reads them at start and after each change.
- When the owner's request needs an app, the Herder says in `addedContext` which apps the task can
  use through its agentherd tools.
- The Herder reaches read-only app tools with `tool_call` (§1b) and connects one with
  `connection_open`; anything that changes something is for a task.

### Which Composio tools agents see

Composio's tools are catalog entries like every other source's (§1b), so a task names one through
`tool_search` and runs it through `tool_call`:

- Indexed, read-only ones included: every tool of a connected toolkit, one entry each, with the
  hints read from `GET /tools/{slug}`. `COMPOSIO_MULTI_EXECUTE_TOOL` stays as one entry
  (slugs from `arguments.tools[].tool_slug`) for what a single call must run together.
- Never indexed and refused: `COMPOSIO_MANAGE_CONNECTIONS`, `COMPOSIO_REMOTE_WORKBENCH`,
  `COMPOSIO_REMOTE_BASH_TOOL`, `COMPOSIO_PROXY_EXECUTE`, `COMPOSIO_WAIT_FOR_CONNECTIONS` (connecting
  happens through `connection_open` or the app; the others run code or raw requests no hint
  describes). `COMPOSIO_SEARCH_TOOLS` and `COMPOSIO_GET_TOOL_SCHEMAS` are not needed: `tool_search`
  and `tool_show` do that work over the whole catalog, Composio included.
- A slug Composio does not describe (`GET /tools/{slug}` fails) has no hints, is not read-only, and
  a call goes to the owner.

The settings use a second session with no toolkit filter, only to list toolkits and to get
sign-in links; a session Composio no longer knows (404) is made again once.

## 3b. 小红书 and 知乎 (ADR 0058)

The host runs a pinned [xiaohongshu-mcp](https://github.com/xpzouying/xiaohongshu-mcp) release
(`v2.7.4`: `xiaohongshu-mcp-darwin-arm64`, `xiaohongshu-mcp-windows-amd64.exe`,
`xiaohongshu-mcp-linux-amd64`) on
`127.0.0.1` (random port, bearer token, cookies in `~/.agentherd/xiaohongshu/`) while 小红书 is
turned on in 应用连接 (risk notice accepted, QR sign-in). Its browser goes to 小红书 directly
(`XHS_PROXY=direct://`), not through the Mac's proxy or VPN: through an overseas exit 小红书 sends
it to RedNote (rednote.com), whose page loads too slowly for the server's 30-second sign-in check
and does not know the 小红书 cookies. Its tools reach the catalog as
`XIAOHONGSHU_<TOOL>` (`get_login_qrcode` and `delete_cookies` left out); the
approval rules above apply, and publish/comment/reply/like/favorite leave the computer (ADR 0056).
Notices for the owner come from its REST API (`notifications/unread`, `notifications/list`), not
from agents. A failed answer shows the server's error and details in words. If Windows reports
error 225 when launching the `leakless.exe` browser helper, 应用连接 explains the block and points
to Windows Security's Protection History and the
[upstream report](https://github.com/xpzouying/xiaohongshu-mcp/issues/879), without recommending
changes to security settings.

知乎 has no maintained server and its web API signs requests, so the host keeps a headless Chrome
(or Microsoft Edge on Windows)
with its own profile (`~/.agentherd/zhihu/profile`, signed in by the site's QR code) and calls the
API from inside a zhihu.com page, whose session does what the site needs. Its tools are ours,
named `ZHIHU_<TOOL>`: `SEARCH`, `HOT_LIST`, `GET_QUESTION`, `GET_ANSWER`, `GET_ARTICLE` (read from
the article page), `GET_COMMENTS`, `GET_MY_PROFILE`, `LIST_NOTIFICATIONS` read; `POST_COMMENT`,
`REPLY_COMMENT` and `VOTE_UP` write and ask. Notices come from
`/api/v4/notifications/v2/{default,vote_thank,follow}` (「等你来答」 invitations left out); reading
them does not mark them read.

## 3c. 飞书, news sources and notes (ADR 0059)

**飞书机器人** in 设置 connects the optional bot for chat, reports and approvals
([channels](05-channels.md)). Binding it grants no user access to documents or calendars.
**飞书工具** in 应用连接 shows the account signed in through the official
[lark-cli](https://www.npmjs.com/package/@larksuite/cli) and the access that account has
granted. Signing out of the tools leaves the bot connected.

An existing lark-cli app configuration works without the bot. If lark-cli has no app,
AgentHerd uses the bot's app credentials. When those are missing, 前往设置 takes the owner
to Settings to bind or check the bot. The owner then returns to 飞书工具 to sign in and
grant access. The approval choices in §3j still apply to each action.

The host finds lark-cli (`PATH` with `.cmd`/`.exe` resolution on Windows, `~/.local/bin`,
Homebrew, `%APPDATA%\npm`, `%LOCALAPPDATA%\pnpm`) or installs it with
`npm install -g @larksuite/cli` (using hidden console windows and system proxy env from
`applySystemProxy` on Windows). To sign in, the host runs
`auth login --no-wait --json --domain …` (QR in 应用连接, `--device-code` finishes in the
background). On Windows the host starts the `lark-cli.exe` behind an npm shim
(`node_modules\@larksuite\cli\bin\lark-cli.exe` next to `lark-cli.cmd`) directly: the shim's
`run.js` starts the exe without hiding its console, so each check on 应用连接 flashed a terminal
window. Without that exe the shim is used. `auth status` counts the owner signed in when the user identity is `ready`
or `needs_refresh` (the access token ran out and lark-cli refreshes it by itself on the next
call). It is not a gateway tool: every new task gets one paragraph saying lark-cli is
signed in, as whom, and where its guides are (`lark-cli skills read lark-doc`), and the agent runs
it with its shell. `outboundCheck` reads lark-cli commands: reads, `--help`, `--dry-run`, `auth`,
`config`, `schema` and `skills` stay on the computer; `+create` of a doc, sheet, slides, base or mind
note passes (the owner's own space); im, mail, calendar, vc and approval writes ask as `send`;
other writes and non-GET `lark-cli api` ask as `edit`.

The 飞书工具 drawer in 应用连接 shows the following details for this machine.

- **账号:** the signed-in user. **授权范围:** the areas the login holds, named from the first part
  of each scope in `auth status` (`LarkView.granted`; `docs`/`docx` → 云文档, `im` → 消息 …). The
  login may be one lark-cli held before AgentHerd, so it can be wider than `LARK_DOMAINS` or miss
  some. Each area tasks are told to use (云文档, 知识库, 电子表格, 多维表格, 日历, 任务, 妙记) that it
  lacks is named with its own 「授权」 button: `grantLark([domain])` runs
  `lark-cli auth login --no-wait --json --domain <domain>` for that area only and shows the QR code.
  lark-cli adds the new scopes to the ones it holds, so nothing is signed out and areas granted
  before stay ([ADR 0114](../adr/0114-the-owner-sets-each-connection-action.md)). Only `--domain`
  values lark-cli accepts are passed (`LARK_GRANTABLE`). **用的是:** the machine's lark-cli and its
  version, the same one the terminal and other tools use.
- **Agent 用飞书时:** the actions in two lists, 直接做 (不问你) and 先问你, that the owner moves them between
  (§3j). The standard is the
  `outboundCheck` rule above: reads (chat history included) and new files in the owner's space do
  not ask; changing or deleting existing content, events, messages, mail, approvals and every other
  write ask, unless the owner allowed that step for the task. Observe mode asks for all.
- 退出登录 runs `auth logout` on the machine's lark-cli, so it asks for confirmation and says that
  the terminal and other tools sign out too. A signed-in drawer has no 重新扫码: 授权 adds an area,
  and 退出登录 then 连接 starts over.

**News sources** need no sign-in and are on unless switched off in 应用连接 → 资讯: GitHub Trending
(the web page; daily, weekly or monthly, per language), Hacker News (front page, best stories,
Algolia search) and arXiv (export API, newest first). Their tools are `GITHUB_TRENDING`,
`HACKER_NEWS` and `ARXIV_SEARCH`, read-only, never asking; the Herder reads them with `tool_call`
and digests still mark items `[told before]`.

**Notes.** Notion is a Composio app (§3). An Obsidian vault folder set in 应用连接 → 账号 → Obsidian
(`obsidianVault` in config.json, expanding `~/` and `~\`, checked to exist) is told to every new task like lark-cli.

## 3d. Tencent WeStock market quotes and research CLI (ADR 0076)

**Live quotes (`WESTOCK_QUOTE`).** Unless switched off in 应用连接 → 行情与投研 →
腾讯自选股 (`westockOff` in config.json), no sign-in is needed. The read-only `WESTOCK_QUOTE` is
one catalog entry, used by tasks and by the Herder alike, backed by `smartbox.gtimg.cn` search and
GBK-decoded `qt.gtimg.cn` market packets across A-shares, HK, US, ETFs, and major indices. Every
formatted answer states that objective market data is for reference only and is not investment
advice.

**Official research CLI (`westock`).** When the owner installs the `@tencent-adm/westock-data` CLI
from 应用连接, the host verifies the download from `stockbuddy.qq.com` against its pinned SHA-256
digest (`packages/host/src/westock.ts`), places the executable under `<home>/bin`, prepends that
folder to task `PATH`, and describes `westock` availability to new tasks via `toolNotes()`. Removing
the managed CLI deletes only `<home>/bin/westock(.exe)`.

## 3e. 雪球基金 personal fund holdings (ADR 0077)

**Local interactive login.** Under 应用连接 → 行情与投研 → 雪球基金, the owner accepts the read-only
notice (`connectDanjuan(true)`) and logs in inside an isolated Chrome/Edge window (`<home>/danjuan/profile`).
No credentials or verification codes are read or stored by AgentHerd.

**Read-only `DANJUAN_HOLDINGS`.** While signed in, one catalog entry serves tasks and the Herder
alike (beside Composio, news, and `WESTOCK_QUOTE`).
Holdings from `danjuanfunds.com` are enriched with recent N trading days of public NAV history
(`djapi/fund/nav/history`) to compute compounded per-fund returns and static estimated daily P&L. No
trade/subscription/redemption endpoints exist.

## 3f. Plugins (ADR 0094)

**Install.** 应用连接 → 插件: 「插件库」 lists the official Claude Code library
(`anthropics/claude-plugins-official`), 「从链接装」 takes a GitHub link. `previewPlugin` downloads the
folder into `plugins/.staging/` and shows the servers' commands or addresses, skills, needed keys
and the parts AgentHerd does not use; `installPlugin(source, keys)` keeps it in `plugins/<id>` and
`config.json` (`plugins`), keys as `plugin:<id>:<KEY>` secrets.

**Tasks.** Tools of every plugin that is on enter the catalog as `<ID>__<tool>` (toolkit
`plugin:<id>`). `readOnlyHint` tools run directly; all others ask the owner first, like app writes.
Each skill is a catalog entry too: `tool_show` reads its `SKILL.md` and the files it names, with
the digest checked.

**Herder.** Only for plugins with 「主管也能用」 on (off by default): the read-only tools and the
skills come through `tool_search` and `tool_call`/`tool_show` like any other source's.

## 3g. WeCom office connection (ADR 0103)

In 应用连接 → 账号 → 企业微信, choose 扫码登录 and scan with WeCom. One login supplies
credentials for the office services; no Bot Secret or per-service MCP URL is needed. The
host runs the [official WeCom CLI](https://github.com/WecomTeam/wecom-cli) in a dedicated
local profile. Cancel hides the QR and stops the pending login. Disconnect clears the local
login and blocks calls from older tasks; revoke WeCom grants separately if needed.

The tool list covers supported calendars, meetings and minutes, to-dos, documents,
mail, WeDrive metadata, contacts and eligible bot messaging. Listed
tools come from the CLI catalog; they do not prove that the account has the associated
WeCom grant. If WeCom rejects an operation, check that capability's authorization.
Methods that need unrestricted local file access are not exposed. For bot chats, only
approved sending and recent conversation metadata are in scope; no chat history,
archiving or incoming events.

Herder lists WeCom among the connected apps once its tool catalog is ready; it reads with
`tool_call` and delegates operations to tasks. WeCom is not a control channel. Existing
rules apply to verified reads. Writes and uncertain calls ask by default (§3j). A WeCom
request that reaches the inbox needs [channel approval](05-channels.md#approval-sources).
The pet cannot allow it. Without a bot the owner can deny or skip it. Deny rules still apply.
The official npm binary includes
[upstream call-chain reporting](https://github.com/WecomTeam/wecom-cli/blob/main/docs/data-collection.md).

## 3h. DingTalk office connection ([ADR 0105](../adr/0105-dingtalk-office-tools-use-dws.md))

In 应用连接 → 账号 → 钉钉, choose 连接. In the browser, scan the official authorization
page with mobile DingTalk and select the organization. Only the selected user and organization
are connected. You can cancel from the desktop; disconnect clears AgentHerd's local login,
not the organization grant. If DWS cannot open its local authorization lock before the
browser opens, the desktop shows a storage error and keeps 连接 available without a reset.
An incomplete authorization whose outcome is unknown still requires cleanup before retrying.
The organization must allow access and the user must have permission for the requested data.
The capability badges describe tools, not grants.

Task agents can list calendar events, find and read documents, find groups and read or
search their messages, and find AI 听记 and read summaries or transcripts. Direct messages
and the general video meeting history are out of scope. When a group text, new event or
new document needs confirmation (§3j), it gets a separate card. Only the bound owner can
allow it on that card in Feishu. Without a bot the pet offers deny and skip. Bulk and text
approvals do not count. Deny still wins. Changing or disconnecting the account invalidates
waiting calls. After a cancelled or uncertain write, check the destination before trying
again. AgentHerd does not retry the write.

The host runs the pinned [DingTalk Workspace CLI](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli)
with separate config and credential storage. There is no raw CLI, local file
transfer or DingTalk control channel; the Herder reads through the catalog (`tool_call`) and leaves
writes to tasks. For local desktop development, stage the binary with
`pnpm --filter @agentherd/desktop fetch-dws`; restart the desktop-owned host to pick it up. The macOS bundle includes it. An unstaged build displays 不可用.

## 3i. Turning a connection off from 我的连接

应用连接 → 我的连接 lists the connections in use, under 需要处理 (sign-in ran out or failed) and
已启用. The owner can turn each one off from its row, without opening the drawer behind 管理:

- Rows that sign in show 「断开」: 小红书 and 知乎 (`socialLogout`, then `disableSocial`), 飞书
  (`logoutLark`), 雪球基金 (`logoutDanjuan`), 企业微信 (`disconnectWecom`), 钉钉
  (`disconnectDingTalk`), Obsidian (clears `obsidianVault`) and connected Composio apps
  (`disconnectApp`). These are the same calls as the drawer buttons.
- On a working row 断开 asks for confirmation first, since getting it back needs a new sign-in.
  On a 需要处理 row it does not ask: the connection already does not work. For 飞书 the question
  says that the machine's lark-cli signs out, for the terminal and other tools too (§3c).
- 腾讯自选股, 公开资讯 and plugins have a switch instead. The 公开资讯 switch turns every source
  off; the drawer still turns single sources on and off.
- A 飞书 error comes from `lark-cli auth status` itself, so signing out would not clear it. That
  row keeps only 重新扫码. A Composio app still waiting for its browser sign-in has no account to
  drop, so it has no 断开 either.

After 断开 the connection leaves the list; it can be turned on again from 发现与扩展.

## 3j. What asks first, per action ([ADR 0114](../adr/0114-the-owner-sets-each-connection-action.md))

Every connection drawer has a card that shows what agents can do through it in two lists:
「直接做」 (不问你) and 「先问你」 (问我). The owner moves an action to the other list by clicking
it or dragging it there; a moved action has a blue dot, and 「恢复默认」 puts every moved action of
the connection back. The host builds the actions (`connectionActions(ref)` in
`packages/host/src/host.ts`, `packages/host/src/connection-actions.ts`); the card is empty while
the connection is off.

- **飞书:** the areas AgentHerd asks for (云文档, 知识库, 云空间, 电子表格, 多维表格, 幻灯片, 日历,
  任务, 妙记, 通讯录, 消息) and any other area the login reaches (邮箱, 审批 …), each with read,
  new file (云文档, 电子表格, 多维表格, 幻灯片, 思维笔记 only) and change or send. Direct calls to the
  open API are two more lines. Keys: `lark:<domain>:<read|create|write>`.
- **Other connections** (小红书, 知乎, 资讯, 自选股, 雪球, plugins, 企业微信, 钉钉, Composio apps): one
  line per tool the connection publishes now, keyed `app:<TOOL_SLUG>`.
- Each action starts in its standard list (`standardChoice`: the pipeline's answer in assist mode
  with no rules; 企业微信 and 钉钉 writes ask) until the owner moves it. `setActionChoice(key,
  choice)` keeps only differences in `herd.db` state `connection.actionChoices`; `null` goes back
  to the standard.
- **问我** asks in every mode, unless the owner allowed that step for the task. The Herder does not
  call a tool set to 问我 through `tool_call`; it says a task should.
- **不问** lets the call run without a card, sends and office writes included, unless the mode is
  observe, a pull request woke the turn, an owner's deny rule matches, the guard list or the
  mass-delete check hits, or the same command does another step that leaves the Mac. The card says
  so under the list.
- If the choices cannot be read, every connection action asks (04-herder §3).

## 3k. Mi Home connection (local experiment, [ADR 0123](../adr/0123-mijia-uses-an-external-read-only-worker.md))

Install the optional upstream runtime in its own environment; AgentHerd does not ship it:

```sh
uv venv --python 3.12 .mijia-venv
uv pip install --python .mijia-venv/bin/python 'mijiaAPI[mcp]==5.0.0'
```

On Windows use `.mijia-venv/Scripts/python.exe` in the second command. Set
`AGENTHERD_MIJIA_PYTHON` to the **absolute** path of that interpreter before starting
an isolated desktop and Host. Without that executable the row is unavailable.

In 应用连接 → 发现与扩展 → 米家 choose 连接 and scan with the Mi Home mobile app within two
minutes. The row can show 不可用 (`unavailable`), 未连接 (`disconnected`), 等待扫码 (`waiting`),
已连接 (`connected`), 连接失败 (`error`), or 待清理 (`cleanup-required`). The desktop lists
device names, homes, rooms and online status when known.
Manage the connection in 我的连接. You can cancel the scan or disconnect. The experiment requires a new scan after a Host
restart. Cancellation, disconnect, expiry, worker failure and normal Host shutdown close
the worker and remove the temporary login files. If cleanup fails, the desktop offers a
cleanup retry and blocks new scans. An abrupt stop can leave files in the OS temporary
directory.

Only the owner can connect Mi Home. While disconnected, the catalog points to the desktop
instead of suggesting `connection_open`. It lists `mijia_list_devices` and
`mijia_get_device_status` only while connected.
Find them with `tool_search`, inspect them with `tool_show` and use `tool_call` to run one.
The owner can set either read to 先问你 in the drawer. The Herder then leaves that read to a
task, which goes through the approval pipeline. The status tool accepts an ID from the
list and one or more supported properties: `on`, `brightness`, `color-temperature`,
`temperature`, `relative-humidity`, `battery-level`. It reports unavailable properties
without returning upstream diagnostics. Devices found only in the shared list are listed,
but upstream 5.0.0 cannot read their properties. Call these tools individually, not through a
Composio batch. A prepared call cannot read a different session after reconnecting.

### Control is off by default

Neither production entry point prepares or sends writes. The desktop shows account and device
reads without control buttons. The Herder can delegate reads through the task gateway; it has
no direct Mi Home write tool. The Host reserves all Mi Home names even when disconnected, so
another app cannot publish or answer under those names. It does not list or prepare the
fixture-only control tools: `mijia_list_controls`, `mijia_list_scenes`, `mijia_set_property`,
`mijia_run_action`, and `mijia_run_scene`.

A descriptor can validate an operation's shape without establishing what it will do. Missing
or unsupported descriptors, shared-only targets, and unverified effects are not eligible.
An existing manual scene can affect more than one device; its steps are not shown. A scene
identifier does not establish eligibility. There is no environment switch to enable writes.

### Confirmation paths exercised with inert fixtures

- **Owned desktop.** A private bridge previews one operation and requires explicit Confirm
  in the same trusted document; a standalone CLI Host or generic Host socket has no such
  authority. The `available()` check represents the transport, not permission to write.
  Closing or replacing the document before Main grants dispatch retires its proposal. After
  the grant, a lost reply can mean the operation ran; the desktop shows an unknown-outcome
  warning if it can still present the result. A committed operation cannot be recalled.
- **Herder-delegated task.** Control tools are called directly, never in a Composio batch.
  A write can ask only during the first ACP prompt delegated from a live, bound-owner native
  text message. A startup fallback before the first prompt keeps that attempt; a retry after
  a prompt does not. Schedules, mailbox turns, and socket input cannot grant write authority.
  Each operation requires a click on its dedicated exact card by the bound owner. Deny rules
  still apply; ordinary cards, bulk or text answers, and allow rules cannot approve it.

A proposal is single-use and expires after five minutes. The preview is literal and complete;
if redaction would change the underlying text or what the owner sees, the approval is blocked
rather than shortened or masked. Task preview details are not stored. The task card's decision,
item status, and audit must commit together before dispatch. If that fails, the card closes
without approval and nothing is sent.

| Outcome | Meaning |
| --- | --- |
| `not-sent` | No dispatch; the proposal was `stale`, `expired`, `cancelled`, `blocked`, or `busy`. |
| `rejected` | The worker received an explicit rejection. |
| `acknowledged` | The worker got an acknowledgement; the effect is not verified. |
| `verified` | A property read-back matched the approved value. |
| `mismatch` | A property read-back differed. The task and desktop do not receive the differing value. |
| `unknown` | No reliable receipt after dispatch. Check the device before deciding what to do next. |

There is no automatic retry or raw upstream command interface. See [ADR 0124](../adr/0124-mijia-writes-require-exact-owner-confirmation.md) and the [acceptance checklist](07-delivery.md#mi-home-acceptance-checklist).

## 3l. One GitHub Actions run on GitHub.com

In the pet, open **卡片 → GitHub Actions · 本机项目设置**. Choose a local project and enter
`owner/repository`. The window also checks the [selected Codex files](03-agents.md).
Clear the field to remove the mapping. A project first appears after a
task uses its folder. Folders with the same project id share this mapping on this computer.
A scratch task, unresolved folder or ambiguous mapping cannot authorize a read.

During an [eligible Codex prompt](03-agents.md), `tool_search` and `tool_show` include
`GITHUB_ACTIONS_READ_RUN`. Only the task gateway can dispatch it. The enclosing MCP call is
`tool_call` with arguments `{"name":"GITHUB_ACTIONS_READ_RUN","args":{"run_id":12345}}`.
The run id must be a positive safe integer. No batch, direct call, plugin, repository, URL,
headers or extra arguments are accepted. The Herder can delegate this read to a task.

The pet offers **本机审核**. Its separate window shows the [request reference](05-channels.md#local-credential-requests),
task, Codex, project, remaining time, type of token and complete GET URL.
The same URL goes to the built-in Host reader.
The owner enters a fine-grained token with Actions read permission for that repository and
explicitly confirms. See [approval sources](05-channels.md#approval-sources). One confirmation
can send only one GET to
`https://api.github.com/repos/{owner}/{repository}/actions/runs/{run_id}`.
There are no redirects, retries, polling, log reads or follow-up requests.

The Host needs direct HTTPS access to `api.github.com`. This read does not use the
system proxy. Both local windows warn that a proxy-only network can leave the result
unknown. An `UNSURE` notice reminds the owner to check GitHub and explains this limit.

Only a recognized `status` and `conclusion` (possibly null) return, for example
`{"status":"in_progress","conclusion":null}`. Failures return fixed codes
`RUN_UNAVAILABLE`, `INVALID_RUN_ID`, `NO_LOCAL_REPOSITORY`, `RUN_DENIED`, `NOT_SENT`,
`REJECTED` or `UNSURE`. An explicit HTTP 4xx is a rejection. A redirect, lost reply,
unexpected response or untrusted body after dispatch leaves the outcome unsure.

## 4. Failure behavior

| Case | Behavior |
| --- | --- |
| Relay script cannot reach the socket | It exits with an error; the agent reports the MCP server failed; the task runs without it |
| Token unknown or task ended | JSON-RPC error, connection closed |
| Composio returns an error (bad key, quota, app error) | Error result with Composio's message; key problems also show in 设置 |
| A source cannot be reached | Its entries are absent from the catalog; `tool_search` names it as off and `tool_call` to one gets an error result saying why. `tools/list` is unaffected |
| The owner does not answer an app card | As any item (04-herder §3); the call waits |
| The gateway crashes | No error path forwards a call: an open app call ends with an error result |

## 5. Tests

- Gateway: `initialize`/`tools/list`/`tools/call`/`ping`, unknown method, bad token, socket per
  platform; the relay script end to end with a fake socket.
- `herd_report` reaches the core and changes the stage (e2e with the mock agent calling the tool).
- Approval: hints → decision table above in every mode; rules on `app`; multi-execute with mixed
  tools makes one item decided by the strictest.
- Composio client with a fake `fetch`: session config, key check, connect link, disconnect,
  hosted MCP forwarding, errors.
- `session/new` and `session/load` carry the server; `mcp: false` and the Pi bridge do not break.
- Catalog: `tools/list` is the same fixed set (`herd_report`, `herd_ack` when allowed,
  `DOCS_CHECK` and the three entry tools) whatever the sources are; `tool_search` matches a
  name, a toolkit and a description, says which service is off when nothing matches, and lists the
  open connections for an empty query; `tool_show` returns a schema, and a skill whose file changed
  is refused; a read-only tool is one `isReadOnly` accepts, and every other kind, including one
  without hints, is refused for the Herder with a tool error rather than an approval card.
- `connection_open` asks the owner per connection (`asked`, no state change kept), does nothing on
  不用, answers `已经开着了` when open, and has no way to close one.
