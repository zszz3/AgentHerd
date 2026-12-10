# ADR 0118: The profile card keeps three fields

- Status: Accepted
- Date: 2026-12-10
- Changes: [0091](0091-the-owners-profile-card.md) (the card's fields)

## Context

- The card had seven fixed fields: 称呼, 身份, 在做, 作息, 回答方式, 喜好, 在意. It comes first with
  every turn, and the 记忆 page shows every field, empty ones as 「还不知道」.
- In the owner's `herd.db` on 2026-12-10 one field of seven was filled. The owner:
  「我们记忆这个页面也要改一改，画像其实很多没用的东西」.
- What the dropped fields did:
  - 在做: what the owner works on goes stale within days, and `project` entries and the board
    already hold it.
  - 作息: no code reads it. The late-night line in the Herder's style comes from the `[Now: …]`
    line, not from the card.
  - 喜好 and 在意: vague, and nothing in the Herder's work depends on them.
- Asked which fields to keep, the owner picked 称呼, 身份 and 回答方式, asked that the entries of the
  others be deleted, and kept empty fields on the page as they are.

## Decision

1. **Three fields:** 称呼 (what to call the owner), 身份 (their job or role), 回答方式 (how they
   like answers). `PROFILE_FIELDS` in `packages/core` and `PROFILE_FIELD_NAMES` in
   `packages/host` hold the same list.
2. **Nothing else is written to the card.** The `memory` tool refuses a profile entry for another
   field, and so does a review. The prompts of the tool, the review and the Herder name only the
   three; what the owner works on goes to `project`, a lasting preference to `owner`.
3. **Old entries are deleted.** Schema v22: opening the database deletes every profile entry of
   在做, 作息, 喜好 or 在意, in any status, with its vectors and revisions
   (`deleteDroppedProfileFields`). They are not kept as 忘掉 entries, so they do not show under
   最近忘掉的 and cannot be brought back.
4. **The page shows the three fields**, empty ones as 「还不知道」, as before.

## Consequences

- The card that comes with each turn is at most three lines. A full card (three entries of 200
  characters) fits the 600-character cap, so a profile write can no longer fail for space.
- Deleted entries cannot be restored or undone. Lines the memory log wrote earlier (for example
  when the owner forgot an entry) still hold their text.
- 回答方式 overlaps with `owner` rules about how to report; the owner kept it.

## Alternatives

- Hide empty fields and keep all seven: the unused fields would still be written by reviews and
  still come with every turn.
- Keep the old entries as 忘掉 entries: they would fill 最近忘掉的 with fields the card no longer has.
