# ADR 0117: Memory comes back by example requests, and general know-how is not kept

- Status: Accepted
- Date: 2026-12-10
- Changes: [0101](0101-memory-comes-with-each-turn.md) (which entries come with a turn),
  [0038](0038-herder-memory.md) (what is written with an entry and what is not kept)

## Context

- Each turn brings up to six entries found by hybrid search (0.7 × vector cosine + 0.3 ×
  keyword score, at least 0.45). In the owner's `herd.db` on 2026-12-10, the note on the 小红书
  publish cookie had been recalled 132 times. Replayed, it comes with 33 of the owner's 159
  messages, most of them not about 小红书, such as 「orca是啥」 and 「什么是 MCP」.
- Replay on the owner's 159 messages and the four entries a turn could bring, with hand labels
  of which turn should bring which entry (bge-small-zh-v1.5, the model AgentHerd ships):

  | Way | Brought | Right | Wrong | Missed | Unrelated messages that got one |
  | --- | --- | --- | --- | --- | --- |
  | Today's blended score ≥ 0.45 | 69 | 12 | 49 | 26 | 27 of 79 |
  | Vector only ≥ 0.65 | 4 | 4 | 0 | 34 | 0 of 79 |
  | Vector with bge's query prefix ≥ 0.6 | 18 | 4 | 11 | 34 | 2 of 79 |
  | Rare words only | 29 | 7 | 15 | 31 | 7 of 79 |
  | Per-entry calibration z ≥ 2 | 21 | 7 | 7 | 31 | 1 of 79 |
  | Example requests ≥ 0.65 | 15 | 13 | 1 | 25 | 1 of 79 |
  | Example requests ≥ 0.65, kept 10 minutes | 33 | 18 | 5 | 20 | 3 of 79 |

- Why the first rows fail: entries are statements (「cookie 过期后要重新登录」), turns are requests
  (「帮我发到小红书」). A small model puts a request about as close to an unrelated statement as to
  the right one. Keywords match pieces such as `or` and `ca` in 「orca」.
- Short follow-ups (「发好了么」, 「好」) name no topic and match nothing.
- The owner on 2026-12-10, about two lessons on looking up prices that a review had kept from
  test questions: 「这种根本没必要记录到记忆里面」. They hold for any owner; the model knows them.

## Decision

1. **Example requests.** Every entry but `profile` carries 2–3 requests the owner might send when
   it should come back, in the owner's words and as a kind of request, not one item. The
   `memory` tool, the review and the experience job write them with the entry. A `replace` that
   names none keeps the old ones. They are cleaned like other text: spaces folded, secrets
   redacted, ≤80 characters, ≤3 (`cleanExamples`). Extra examples are cut, not rejected.
2. **Recall by them.** A turn's memory brings an entry when the vector of what the turn is about
   has cosine ≥ 0.65 with one of its example requests or with the entry itself
   (`MemoryStore.searchByExamples`). Keywords play no part in it. `memory_search` and the
   lessons for a new task keep hybrid search: there the Herder or a task asks on purpose.
3. **Kept for ten minutes.** Entries a turn brought come with every turn of the next 10 minutes,
   after the direct ones (`RecallCarry`, held by the Herder, gone after a restart). Only a direct
   match starts the time again, so a carried entry fades when the talk moves on.
4. **Older entries.** The memory worker asks the memory model for examples of entries that have
   none, 10 per request, only when the vector model is set up. An entry the model gives none for
   gets `[]` and is not asked about again; a failure waits 10 minutes.
5. **Without the vector model**, a turn brings only the profile card and the rules.
6. **Not kept:** general know-how any careful assistant has and nobody here taught. The
   `memory` tool, the review and the lesson and experience jobs ask: would it hold the same for
   any other owner, with nobody correcting the secretary? What is about this owner stays: their
   projects, accounts, tools, setup, people and corrections.
7. **Storage:** `memories.examples` (JSON) and `memory_example_vectors(memory_id, model, idx,
   vec)`, schema v21. The 记忆 page shows the examples in an expanded entry.

## Consequences

- Fewer wrong entries ride along: in the replay, 1 of 79 unrelated messages got one instead of 27.
- More is missed than with a looser match. In the replay the eight follow-ups while publishing to
  小红书 were still missed: none of them matched an example directly, so nothing was carried.
  `memory_search` stays for what recall misses.
- The replay used examples written by hand. Examples written by the memory model are not
  measured yet; their quality decides recall. Four entries and one owner's messages are a small
  sample, and 0.65 is fit to it.
- Each new entry costs one embedding per example. Old entries cost one memory-model request per
  10 entries, once.
- Entries the owner already has from general know-how stay until the owner removes them on the
  记忆 page; nothing deletes them on its own.

## Alternatives

- A model call each turn to pick entries: the most accurate, but it adds a request and seconds to
  every turn, for an answer that is usually 「none」.
- bge's query prefix, the previous message added to short ones, per-entry calibration, rare-word
  matches, and their mixes: all measured above or close to it; none came near example requests.
- Keeping an entry for the next N turns instead of 10 minutes: a turn count does not tell a pause
  from a new subject; the owner's follow-ups come within minutes.
