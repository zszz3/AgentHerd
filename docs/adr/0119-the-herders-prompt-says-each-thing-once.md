# ADR 0119: The Herder's system prompt says each thing once, and folds by its own rules

- Status: Accepted
- Date: 2026-12-11
- Changes: [0045](0045-herder-context-folded-by-the-model.md)

## Context

The Herder's system prompt had grown to about 42,000 characters (about 11,000 tokens) and went
with every request. The first `prompt.ts` (2026-11-04) was 3,048 characters. It then changed in 73
commits, 52 of them features: each new ability (the mailbox, quotes, ZCode, 出处) and each mistake
the Herder made added rules, and few were taken out.

- "What you do" was one flat list of 37 rules. Some said the same thing twice (one message per
  answer, the late-night line, how much to say), some details mattered only when the owner names
  them (ZCode, Antigravity, DSH, stock quotes, funds) but went with every turn, and one was out of
  date: since ADR 0110 the news tools take no `told` argument, yet the prompt still asked for it.
- billion-context's folding rules (ADR 0045) were 14,300 characters, a third of the prompt. They
  are written for coding agents: keep file paths with line numbers, function signatures, stack
  traces. Every fold nudge repeated about 6,000 characters of them.
- Many of the details are also in the tools: `session_start` describes each agent, the native
  model names and `allowed`; code refuses a ZCode task without the owner's opening words.

## Decision

1. The Herder's prompt is grouped: Tasks, Looking things up, Apps and accounts, Mailbox, Memory,
   Rules, then How you talk, the folding rules, Showing things and Connected accounts. Each thing
   is said once, in the group it belongs to.
2. A detail that only matters when the owner names it lives in the tool that uses it, with at most
   one line in the prompt: the agents Antigravity and DSH are left to `session_start`'s `profile`
   and `model`; ZCode keeps one rule, because code checks the rest; stock quotes, funds and news
   are one rule about reading with `tool_search` and `tool_call`.
3. The Herder folds by its own rules (`packages/herder/src/fold-rules.ts`): when to fold and what
   a summary keeps (the owner's open requests word for word with their refs and an
   `Open objectives:` line, task names, folders and models, decisions, links and numbers). They
   replace the kernel's philosophy and summary rules through `resolvePrompts` with
   `acknowledgeRisk`, so the nudges carry them too; the kernel's other sections are replaced by
   three short lines through the section overrides. The tier-2 and tier-3 distill rules stay the
   kernel's, since only a distill nudge shows them.
4. `mailbox_try` takes only what to look at (`kind`, `config`), not all of `mailbox_add`'s
   arguments.
5. A test keeps the whole system prompt under 22,000 characters. A new rule replaces an old one or
   goes in a tool's description.

## Consequences

- The system prompt is about 20,300 characters, half of what it was: about 5,700 fewer tokens on
  every request, and about 5,000 fewer characters in every fold nudge.
- The first request after the update rebuilds the prompt cache once.
- Changes to billion-context's folding rules no longer reach the Herder by themselves; when the
  kernel is updated, its rules are read against `fold-rules.ts`.
- Some examples that were added after a mistake are gone. If the mistake comes back, the fix is a
  sharper rule in its group or in the tool, not another example.
- News digests may repeat items: the news tools stopped recording what was told when they moved
  into the catalog (ADR 0110). That is a separate fix; the prompt no longer asks for `told`.
