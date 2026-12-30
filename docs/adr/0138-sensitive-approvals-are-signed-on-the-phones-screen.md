# ADR 0138: A sensitive approval from the phone is signed with a key that needs the owner each time

- Status: Proposed
- Date: 2026-12-24
- Related: [Sensitive approvals on the phone](../design/2026-12-24-sensitive-approvals-on-the-phone.md),
  [0127](0127-the-app-is-agentherds-own-channel.md),
  [0132](0132-devices-pair-by-link-and-compared-digits.md),
  [0137](0137-a-computer-takes-commands-only-from-devices-it-allows.md),
  [issue #321](https://github.com/zszz3/AgentHerd/issues/321)

## Context

Some approvals, today the writes of 企业微信 and 钉钉, count only from a bound chat channel. The local API
cannot prove that a person pressed. Without Feishu the owner can only refuse them.

Messages from a paired phone are signed. That key is in the memory of the phone's Node runtime, where
the Herder runs too, and it signs without asking anyone. It proves the phone, not the person.

## Decision

1. **A second key, only for approvals.** It is made in the phone's secure key store, cannot be read out,
   and each use needs a fingerprint or the screen lock.
2. **The owner compares six digits before the computer trusts this key**, in the same order as pairing.
   A message signed with the device key is not enough.
3. **The signature covers the text the native card showed**, the item, a request the computer made for
   it, both devices and the time limit. The native code hashes what it displays.
4. **A request is for one item, once, for 5 minutes.** Nothing waits for a device that is off.
5. **The computer checks again before it acts**: the item, the parameters, the account and the rules. The
   decision is saved first. Any failure means the action does not run and the owner is told.
6. **It is a source of its own in the inbox.** No bulk answer, text answer, Herder or local API call can
   produce it.
7. **A text that is cut or has blanked parts cannot be approved this way.**
8. It is off until the owner turns it on at the computer for one phone, and is not released before a
   security review by someone other than its author.

## Alternatives

- **The device key signs.** No second key to set up, but a fault in the Node runtime could approve.
- **Trust the native card's answer without a signature.** The answer passes through Node.
- **A confirmation on the desktop instead.** Useful too, and still planned, but it does not help an owner
  who is away.
- **WebAuthn.** It needs a web origin and Google's or a maker's service on Android. Its signature covers
  a hash and not the text shown.

## Consequences

- One more comparison of digits for each phone, and again after a reinstall.
- Phones without a screen lock cannot do it. Android 8 to 10 need a fingerprint.
- Whoever knows the phone's screen lock can approve.
- A phone or computer that is taken over completely is not covered.
- Two implementations, TypeScript and Kotlin, must build the same signed text. Shared examples test it.
