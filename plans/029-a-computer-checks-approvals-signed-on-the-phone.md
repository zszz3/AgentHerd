# Plan 029: A computer checks sensitive approvals signed on the phone

## Status

- Milestone: M3
- Size: M
- Risk: HIGH (a wrong check lets an office write run without the owner)
- Depends on: 028
- Planned at: `b977555`, 2026-12-30

## Why this matters

A write to 企业微信 or 钉钉 waits for a chat channel, which an owner without a Feishu bot does not have
([issue #321](https://github.com/zszz3/AgentHerd/issues/321)). This is steps 1 and 2 of the
[design](../docs/design/2026-12-24-sensitive-approvals-on-the-phone.md).

## Current state

A phone can refuse these approvals, not allow them.

## Scope

**In scope:** the signed text and its check, the phone's approval key, requests, the switch on the
computer.

**Out of scope:** the phone's key and card (PokeBuddy), Mi Home, mailbox scripts, iPhone, the security
review.

## Steps

1. `packages/devices`: the signed text, the digits and the check, with examples the Kotlin tests use too.
   **Verify:** `packages/devices/test/approvals.test.ts` passes.
2. `packages/core`, `packages/host`: key, requests, checks, the login of an office write. Schema 32.
   **Verify:** the E2E-SIGNED scenarios pass.
3. The desktop app: the switch and the digits, in development builds only. **Verify:** `pnpm check` passes.
4. Someone other than the author reviews the security. **Verify:** the review is linked in issue #321.

## Done criteria

- [ ] All steps verified
- [x] Specs 02 and 06, the glossary and the E2E table updated
- [ ] `plans/README.md` state updated

## STOP conditions

- An office write could run without a signature or an answer in the chat channel.
- The switch would be shown in a release before the review.

## Maintenance notes

- To release it, remove `SIGNING` in `DevicesDialog.tsx` and set ADR 0138 to accepted.
- Pull request #309 also adds a schema. The one merged later takes the next number.
