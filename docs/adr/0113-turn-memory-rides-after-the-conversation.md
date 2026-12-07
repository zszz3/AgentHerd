# 0113. A turn's memory rides after the conversation, and the Herder keeps one cache session id

- Status: Accepted
- Date: 2026-12-07
- Changes: [0101](0101-memory-comes-with-each-turn.md) (where a turn's memory sits; what is recalled
  and when stays as it was)

## Context

ADR 0101 appended a turn's recalled memory to that turn's message and took it out after the turn,
so it is never saved. While the turn ran, each request carried the owner's message with the memory
block; on the next turn the same message came back without it. From that message on the bytes
differed, so the provider's prompt cache could reuse only what came before it: the whole last round
(the owner's message, the tool calls, their results and the reply) was read again on every turn.

Two more things kept the cache cold:

- Providers that place cache breakpoints (Anthropic `cache_control`) put the last one on the final
  message of the request. That message was the memory block or the fold nudge, which is gone or
  different in the next request, so the next request found no entry to reuse for the conversation.
- The Herder sent no session id. Providers and gateways that route prompt caches by a session id
  (pi-ai sends it as `session_id`, `x-session-affinity` or `x-session-id`, by provider) could send
  each turn to a different cache.

## Decision

1. **The owner's message is never changed for memory.** The turn's memory block (same content and
   limits as ADR 0101) is a separate note after the conversation in every request of that turn,
   like the fold nudge. It is not saved, and the next turn carries only its own. The owner's
   message, with its time line, is the same bytes in every later request.
2. **The cache breakpoint skips these notes.** When the last message of a request is such a note
   and carries `cache_control`, the marker moves to the last saved message before the notes
   (never to a system message or a thinking block). Requests without a trailing marker are not
   changed.
3. **One session id.** The Herder keeps `herder.sessionId` (`herder-<uuid>`) in its state, creates
   it once, and sends it with every request, including the reply suggestions, so the id is the same
   across turns and restarts.
4. The 上下文 tab counts the note as memory (「这一轮的记忆」), as before.

## Alternatives

- **Keep memory in the message and accept the miss.** One round re-read per turn; with tool-heavy
  turns this is most of the input.
- **Save the memory in the message.** The cache holds, but old recalls pile up in the history and
  later turns follow stale memory, which ADR 0101 ruled out.
- **Put memory in the system prompt.** Breaks the cache on every change (ADR 0101).

## Consequences

- The next turn reuses the cache through the previous turn's last tool result and reply; a test
  with a faux provider checks that the third request reads more from the cache than the second.
- The note sits after tool results in later steps of a turn, so it is re-sent at full price on
  each step; it is at most about 4,000 characters.
- Rewriting the request body (`onPayload`) ties the Herder to the shape of the Anthropic payload;
  a provider whose body has no `messages` array is passed through.
