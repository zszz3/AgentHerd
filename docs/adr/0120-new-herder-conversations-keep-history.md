# 0120. New Herder conversations keep history

- Status: Accepted
- Date: 2026-12-11
- Changes: [0095](0095-the-herders-conversation-in-tables-and-folds-that-nest.md),
  [0096](0096-the-context-tab-reads-herd-db-and-shows-the-folds-as-a-tree.md),
  [0113](0113-turn-memory-rides-after-the-conversation.md)

## Context

The Herder restores a single conversation after each restart. The owner wants to start on a
fresh topic while keeping old messages available for later reference. Folding keeps a summary in
the active context, so it cannot make a fresh start. The chat text is already kept separately
from the model's messages, with a local full-text index.

## Decision

1. **Start at a turn boundary.** The pet's 「新对话」 asks the Herder to switch in its turn queue.
   A turn waiting for retry keeps its place. The new conversation starts with a fresh model
   history, fold state and provider cache session id. The active id is kept in `herd.db`.
2. **Keep the archive in the same database.** Schema 23 assigns the existing turns, messages,
   folds, rounds and model requests to the first conversation. Later writes and context reads use
   the active conversation. Turn ids in the pet's chat remain unique across conversations.
3. **Search owner-visible chat.** 「搜索历史」 uses the existing local text index and a substring
   query for short terms. Each result names a conversation and a message. The pet opens a window
   of that conversation around the hit. It can page in either direction.
4. **Quote on purpose.** The owner can attach one message to the next turn. The local host
   resolves the conversation and turn ids and bounds the excerpt. The Herder receives labeled
   reference text separately from the owner's instructions. Ordinary per-turn memory capture and
   recall still apply to the owner's own words.

## Alternatives

- Clear the active model's message array and save it. The save would rewrite the original log,
  which would leave its folds and message references without the originals.
- Search folded blocks. That would miss visible chat that the model never folded.

## Tests

`E2E-HERDER-CONVERSATION` starts a new conversation, keeps the old archive searchable and checks
what the model sees after a restart. The host test also opens the exact search hit and quotes it
through the pet interface.
