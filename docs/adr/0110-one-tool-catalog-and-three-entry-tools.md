# 0110. One tool catalog, and three entry tools for the Herder and tasks

- Status: Accepted; the Herder skips a read the owner set to 问我 ([0114](0114-the-owner-sets-each-connection-action.md))
- Date: 2026-12-02
- Changes: [0058](0058-xiaohongshu-zhihu-and-watches.md), [0059](0059-feishu-news-and-notes.md) (the Herder's `feed_read`), [0076](0076-westock-market-quotes-and-research-cli.md) (`stock_quote`), [0077](0077-xueqiu-danjuan-fund-holdings.md) (`fund_holdings`), [0094](0094-plugins-from-the-claude-code-library.md) (`plugin_call`, `plugin_skill`, the plugin lines of the prompt), [0089](0089-the-herder-knows-which-accounts-are-connected.md) (the accounts section names connections, not apps)
- Related: [0041](0041-agent-tools-through-a-local-mcp-gateway.md), [0103](0103-wecom-office-tools-use-the-task-gateway.md), [0105](0105-dingtalk-office-tools-use-dws.md); [09-agent-tools §1b](../spec/09-agent-tools.md), [04-herder §1](../spec/04-herder.md), [07-delivery](../spec/07-delivery.md), plan [019](../../plans/019-tool-catalog-entry-tools.md)

## Context

Every connection the owner turns on adds its tools to the one list an agent sees:
`apps()` (`packages/host/src/host.ts:1019-1035`) combines Composio, the socials, feeds,
WeStock, 雪球基金, plugins, documents, WeCom and DingTalk, and the gateway lists all of them
(`packages/core/src/mcp-gateway.ts:262-271`). On this computer that is about 33 tools with a
Composio key and a few connections; with everything on it is about 89, and Composio alone can
publish thousands of slugs. The list is fixed when the session starts, because `initialize`
answers `capabilities: { tools: {} }` and nothing can be announced later.

Three things follow from that.

- The names look alike and mean different things: `WESTOCK_QUOTE` and `stock_quote`,
  `DANJUAN_HOLDINGS` and `fund_holdings`, `XIAOHONGSHU_SEARCH_FEEDS`, `GITHUB_TRENDING`,
  `DOCS_CHECK`, `PLUGIN__tool`. An agent has to guess which one belongs to the owner's question.
- Each connection's usage notes are written into every task's prompt (`toolNotes()`,
  `packages/host/src/host.ts:561`), and the Herder gets the plugin tools and skills again as
  prompt lines (`packages/herder/src/prompt.ts:509-522`). The same words live in two places and
  drift.
- The Herder is the one that talks with the owner, yet it holds three one-off tools
  (`feed_read`, `stock_quote`, `fund_holdings`) and `plugin_call` for what is in fact the same
  question: "what can be read right now, and how do I read it". Anything else it cannot reach at
  all, so it starts a task to read one page.

The owner asked for a tool router instead: one place that knows every tool, the Herder and the
tasks asking it, rather than each connection pushing its own list and its own prompt paragraph.

## Decision

1. **One catalog.** A single list holds every tool AgentHerd can run today, from every source:
   name, toolkit, one-line description, whether it is read-only, and its schema. The task gateway
   and the Herder read the same catalog. A source's usage note about a tool is returned by
   `tool_show` with that tool, so it is read when the tool is, not written into every prompt.
2. **Three entry tools, the same for both.** `tool_search(query?, toolkit?)` finds tools by words
   in their name, toolkit or description (40 lines at most; an empty query lists the connections
   that are on now). `tool_show(name, path?)` gives one tool's full description, schema and notes,
   or, for a skill, its `SKILL.md` and then any `references/...` file it names, with the file's
   SHA-256. `tool_call(name, args)` runs one tool through the approval pipeline as before.
   A task's `tools/list` becomes `herd_report`, `herd_ack`, `DOCS_CHECK` and these three.
3. **Two classes, one rule.** Read-only is `isReadOnly`
   (`packages/core/src/tool-catalog.ts`, which `app-calls.ts` now imports):
   `readOnly === true` and `create`, `update` and `destructive` all `false`. A tool without hints
   is not read-only. The Herder may call read-only tools; tasks may call both. The Herder asking
   to run a write gets a tool error saying to start a task — it never queues an approval, because
   it never approves (ADR 0018).
4. **Search covers what is open.** `tool_search` looks at turned-on sources only. When nothing
   matches and a service the query names is off, the answer says which one and that
   `connection_open` can turn it on, so an empty answer is useful.
5. **The Herder can open a connection, never close one.** `connection_open(connection, why, app?)`
   takes a static list of connections from the tool's own definition (`资讯`, `自选股`, `雪球`,
   `小红书`, `知乎`, `企业微信`, `钉钉`, `飞书`, `Composio` with `app`), not their current state,
   so the tool keeps the prompt cache. The Herder asks the owner first, on a card with its reason
   and that connection's risk notice; the tool answers `asked` at once and remembers only when it
   asked. The owner's tap comes back to the Herder as a turn, so a second call without `why` does
   the work: the same path as the 应用连接 page, which sends the QR code or sign-in link to the
   owner only. That second call is refused unless the owner was asked about the same connection in
   the last 10 minutes, so the model cannot skip the question.
   One call would need the tool to wait on the owner's answer, and a turn held open for minutes
   loses the reason it was started. Steps only the owner can take stay theirs: accepting a risk
   notice, scanning a code, pasting a key (never in chat, 06-security §2). A connection that is
   already open answers `已经开着了`, and the catalog knows because its source answers with
   tools. There is no tool to close one: nothing the Herder needs to do is worth cutting off a
   task that is working.
6. **One-off Herder tools retire.** `feed_read`, `stock_quote`, `fund_holdings`, `plugin_call`
   and `plugin_skill` are replaced by the entry tools; their sources become catalog entries like
   every other source's. The Herder's tool count stays about the same (minus five, plus four).
   Results are cut at 20,000 characters and skills at 30,000, as today.
7. **The prompt says which connections are open, once.** The "Connected accounts" section keeps
   one line per connection (signed in or not) and stops there; the plugin tool and skill lines go,
   since `tool_search` carries them and is read only when needed. `toolNotes()` stays for what is
   not a tool (the `westock` CLI, the Obsidian folder).
8. **The Skills over MCP extension is not implemented yet.** `io.modelcontextprotocol/skills`
   (SEP-2640, Final) would have servers publish `SKILL.md` folders through `resources/read` with
   a digest manifest, but of the agents here only Claude Code supports it (public beta, from
   v2.1.331), and it needs protocol revision 2026-07-28 with `_meta` on every request, while the
   gateway still answers an `initialize` handshake. `tool_show` is the same idea in the one form
   every agent already speaks: list names and one line each, read the text when it is needed,
   check the digest when reading it. If the extension spreads, the catalog can serve it as well
   without changing what a task sees.

## Alternatives

- **Keep the flat list and hide the sources that are off.** Cheapest, but the list still grows
  with every connection, and the agent still guesses between `WESTOCK_QUOTE` and `stock_quote`.
- **Group tools per toolkit**, several MCP servers or one server with `X_*` names. The names stay,
  the prompt keeps the paragraph per source, and the Herder still has no way in.
- **Let the Herder call write tools too, with approvals.** It would approve nothing, but it would
  queue cards for work it cannot see finished; the task's pipeline already decides those.
- **Implement the MCP skills extension now** (item 8). One agent here can use it, and the gateway
  would change protocol revision first.
- **A real router with per-task narrowing** (each task sees only the toolkits its task names).
  Useful later; it needs the task's subject before the session starts, which the Herder only
  writes as free text. Deferred, not refused.

## Consequences

- An agent's first call with a tool it has not used takes one extra step (`tool_search` →
  `tool_call`); `tool_show` is needed only for arguments it cannot guess. Familiar tools are
  named in the search results, so the model can call them straight away.
- `tools/list` stops growing with the owner's connections: three names, the same on every task.
  The prompt cache therefore survives a connection being added mid-conversation.
- The schema of a tool is fetched on demand from its source (Composio's `GET /tools/{slug}`,
  already cached for a day for hints). A slow source now costs a slow `tool_show`, not a slow
  session start.
- A source that fails to describe a tool must say so in `tool_show` rather than hide it, so the
  Herder can tell the owner which connection is broken.
- The read-only rule is now the only door to the Herder, so a source that forgets its hints makes
  its tools unreachable for the Herder. That is the same fail-toward-the-human default as the
  pipeline, and the tests in 09 §5 hold both to it.
- Skills that live in a plugin folder are read through `tool_show` with the digest checked, so a
  file changed under a running conversation is refused instead of half-followed.
- Opening a connection from a task's report is now a thing the Herder can do itself; the 应用连接
  page keeps working as before, and both go through one code path.
