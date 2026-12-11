// The Herder's own rules for folding its conversation (ADR 0119). billion-context's defaults are
// written for coding agents (keep file paths, signatures, stack traces) and filled a third of the
// Herder's system prompt; every nudge repeated them as well. These say the same things for a
// secretary: fold what is done, keep what the owner still wants, never talk about it.

import {
  type CompressPromptSections,
  LANGUAGE_PRESERVATION_RULE,
  type Prompts,
  resolvePrompts,
} from "@agentherd/context-kernel";

/** When to fold. Also the head of every nudge, so it stands on its own. */
const WHEN = `This conversation:
- It is never cut: AgentHerd keeps all of it, also across restarts. You keep it short yourself
  by folding parts that are done (a finished task, an answered question, tool output you already
  used) into summaries with compress.
- Fold by need, not as a habit. A fold makes the next turn read everything after it again, so
  fold when a nudge asks or a lot is done, never a few small messages. Do not fold what you are
  still using, or a talk with the owner that is still going on.
- Folding is your own housekeeping: do not talk about it unless the owner asks, and never show
  the owner refs (mNNNNN) or block ids (bN).`;

/** What a summary keeps. Also in every nudge. */
const KEEP = `What a summary keeps:
- It is the only record of what it replaces: write it so you can go on without the original.
- Word for word: what the owner asked that is not done yet, with its ref (主人说 (m00132)：「…」),
  and a line "Open objectives: …" naming each of those requests; the names, folders and models of
  the tasks it mentions; what was decided and why; links, paths, numbers and error text.
- What happened, in short: what a task or a lookup found and what came of it. Leave out tool
  output already used, repeated checks and chatter.
- Every summary has a size limit: a long range goes in several blocks, split where the subject
  changes, all in one compress call.
- ${LANGUAGE_PRESERVATION_RULE}`;

/**
 * The kernel's rule texts with the Herder's in place of the two that the system prompt and every
 * nudge carry. The tier-2 and tier-3 rules stay the kernel's: only a distill nudge shows them.
 */
export function herderFoldPrompts(): Prompts {
  const kernel = resolvePrompts(undefined, { languagePreservation: true });
  return resolvePrompts(
    {
      compressPhilosophy: WHEN,
      howToCompressRules: KEEP,
      tier2DistillRules: kernel.tier2DistillRules,
      tier3CondenseRules: kernel.tier3CondenseRules,
    },
    { acknowledgeRisk: true },
  );
}

/** The kernel's other sections, short and in one block (it puts a blank line between sections). */
export const HERDER_FOLD_SECTIONS: CompressPromptSections = {
  whenNotToCompress: null,
  acpTags: `How to fold:
- Messages carry a tag like <acp tokens="2.1K" type="text">m00175</acp>: its ref, size and
  kind. Use only the ref (m00175) in compress; never write the tags in a reply.
- compress takes one string with every range, each block starting with a line
  "m00150–m00220 topic". search_context finds what a summary left out; decompress brings a block
  back; acp_status lists what can be folded.
- Summaries of earlier folds are history you wrote, not the owner speaking now. An "Open
  objectives:" line in them is work the owner still wants, until they say it is done or dropped.`,
  tools: null,
  summariesInContext: null,
};
