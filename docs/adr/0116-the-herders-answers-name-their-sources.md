# ADR 0116: The Herder's answers name their sources, and code takes out the made-up ones

- Status: Accepted
- Date: 2026-12-08
- Changes: [0071](0071-look-things-up-and-keep-the-board-short.md) (when the Herder looks
  things up, and what its answer says about where the facts come from)

## Context

- The owner on 2026-12-08: 「agentherd现在随便问他个问题，他不会带着出处，我觉得这不好，需要改到
  system prompt里面」.
- In `herd.db` that day, 「字节一共多少人」 got one `web_search` and the answer 「约 15 万人」 with no
  link; the owner had to ask 「统计源是啥啊」. A question on bananas for breakfast was answered from
  memory.
- The prompt (ADR 0071) said to answer "with the links you used", but two other parts pulled the
  other way: the style rules ("no steps of how it was done", ADR 0088) and "a short answer or a
  single fact stays plain text" (herd-ui). The model read a link list as a step and left it out.
- Measured with the Herder's real system prompt and tools, `deepseek-flash`, real web lookups:
  - Old prompt, four fact questions (ByteDance head count, bananas for breakfast, the Python 3.14
    release date, what MCP is), two runs each: 0 of 8 looked anything up, 0 of 8 named a source.
    One Python answer from memory had a wrong claim.
  - A prompt that only asked for a 「出处：」 line: ByteDance and Python looked up and cited. Bananas
    and MCP were often answered from memory with well-known links the model never opened
    (Healthline, USDA, anthropic.com, modelcontextprotocol.io). A link that looks right but was
    never read is worse than none: it says the fact was checked.

## Decision

1. **The prompt asks for sources** (`packages/herder/src/prompt.ts`):
   - Facts are numbers, dates, prices, versions, news, and what a person, company, product or
     named idea is or did. When the answer states one, the first step is `web_search` and then
     `web_read` of the one or two best pages, even when the model thinks it knows: memory may be
     out of date. Two examples (「什么是 MCP」, 「减肥早饭适合吃香蕉么」) show it. The best pages are
     the maker's own or an official page, mainstream media and Wikipedia; a result marked 汇总页
     only when nothing else has it.
   - The answer ends with the pages used, at most three, and only links a tool showed: one page
     on one line, 「出处：<title> <link>」, more as "- <title> <link>" lines under 「出处：」. When
     the pages disagree or none is first-hand, it says so.
   - A page the answer only took a fact from is named in the 出处 line, not drawn as a herd-ui
     link as well (ADR 0074 still draws pages the answer talks about). In the app a one-fact
     answer about a car's price showed the official page three times: in the words, as a link
     card and in the 出处. The prompt alone did not stop it, so code also takes out a link card
     whose page the 出处 names, and the block when nothing is left in it (`withoutSourceCards`).
   - Facts from other tools or a task name them: 「出处：腾讯自选股」, 「出处：任务「<name>」」,
     「出处：你说过」.
   - Advice or an opinion answered without looking up ends with 「出处：没查，凭我知道的」. Small
     talk and AgentHerd's own state (tasks, approvals, the mailbox, settings) have no 出处 line.
   - The style rules say the 出处 is not a step of how it was done and always stays.
2. **Code takes out made-up sources** (`packages/herder/src/sources.ts`, ADR 0102: code keeps what
   the prompt does not). Before a reply is sent, the last 「出处：」 part outside code blocks is
   checked against the links the conversation showed: the owner's messages, events and task
   reports, tool results, and links the Herder passed to a tool that answered without an error
   (a page read after a redirect is still that page). The Herder's own words never count, in this
   reply or an earlier one, so a made-up link cannot vouch for itself. Links are compared by page:
   http or https, `www.` and mobile `m.` hosts, encoding, a trailing slash, `#` parts and `utm_`
   parameters do not matter.
   - A source line with an unseen link is removed. When none is left the line becomes
     「出处：凭记忆写的（列的链接没打开过，已去掉）」, so the owner knows the answer was not checked.
   - Each removal is logged as `herder.sources.dropped` with the count.
   - A link that only a `web_search` result showed is kept, and the line gets
     「（只看了搜索摘要）」: the Herder saw a title and a few lines, not the page. It counts as read
     once a tool reads it. GitHub links in search results count as read: their facts come from
     GitHub's API. Each note is logged as `herder.sources.unread` with the count.
   - A 出处 with a single source is written on one line, 「出处：<title> <link>」, whatever shape
     the model gave it: a heading with one bullet under it looked odd in the chat.
   - Text outside the 出处 part is not changed: a link in the answer itself is the model's to give.
3. **Search results put reposts last** (`repostsLast` in `packages/herder/src/lookup.ts`, the
   list in `packages/herder/src/sources.ts`). Pages that only collect what others wrote (百度文库
   `wenku`, `word`, `kuku`.baidu.com, 百度知道, 爱企查's AI answers under `/details/ugknowledge`,
   搜狗问问, 新浪爱问, 道客巴巴, 豆丁, 原创力文档) go after the other results and their title gets
   「（汇总页，非原始来源）」. A site matches by host and its subdomains, and by path where given:
   爱企查's company pages and the rest of baidu.com are not reposts. Nothing is removed: when only
   reposts have the answer, the Herder can still read one and say so.

## Consequences

- Measured with the final prompt and the check, same setup:
  - ByteDance 5 of 5, bananas 4 of 4, Python 2 of 2 looked up and cited the pages they read.
  - MCP 3 of 4 looked up and cited the official page; the fourth answered from memory, its two
    links were taken out and the line said so.
  - Rust or Go for a command-line tool (advice): one run said 「出处：没查，凭我知道的」, one researched
    with nine calls and cited the two GitHub repositories it read.
  - 「今天改了一天 bug 好累」: no 出处 line in 6 of 6 runs.
- Fact questions now take a few lookups before the answer: more time and more tokens per answer,
  traded for an answer the owner can check.
- The check cannot tell whether a page really says what the answer claims; it only stops links
  nobody showed and marks links nobody opened. A source with no link (「你说过」, a tool name) is
  not checked.
- In the app, 「iPhone 17 Pro 国行起售价」 was answered from one search, and the 出处 named a 百度文库
  page the Herder never opened, picked over 腾讯新闻 in the same results. That is why reposts go
  last and an unread source is marked. The note costs no time; asking the Herder to open every
  source first would make each answer slower, so the prompt does not.
- The repost list is short and by hand. A new content farm is not caught until it is added.
- Open-source answer engines and research agents read before this (Perplexica, Morphic, Open
  WebUI, qwen-code, codex, STORM, node-DeepResearch, gpt-researcher) have no list for Chinese
  reposts; qwen-code also separates opened pages from search candidates. Two of them had a domain
  list that matched nothing because of how it compared hosts, so this one is tested with real
  links. No code was copied.
- A model that writes 「出处」 differently (for example 「来源：」) is not checked; the prompt fixes
  the word.
