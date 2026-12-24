# Sensitive approvals on the phone

- Status: Proposed on 2026-12-24 for [issue #321](https://github.com/zszz3/AgentHerd/issues/321).
  Nothing here is built. It needs [Tasks from the phone](2026-12-24-tasks-from-the-phone.md)
  (issue #320) and a security review by someone other than its author before it is merged.
- Related: [Desktop approvals and app accounts](2026-12-20-desktop-approvals-and-app-accounts.md),
  ADR [0103](../adr/0103-wecom-office-tools-use-the-task-gateway.md),
  [0127](../adr/0127-the-app-is-agentherds-own-channel.md),
  [0132](../adr/0132-devices-pair-by-link-and-compared-digits.md),
  [0138](../adr/0138-sensitive-approvals-are-signed-on-the-phones-screen.md) (proposed with this page).

## Goal

A task wants to write to 企业微信. The owner is away and has no Feishu bot. The phone shows a system
card with the task, the action, its target, its content and the account. The owner presses 允许 and gives
a fingerprint or the screen lock. The computer checks the signature and does exactly that one thing.

**Which approvals:** the items marked `channelApproval`. Today these are writes of 企业微信 and 钉钉.

**Not here:**

- Mi Home writes. They are off in the product, and
  [ADR 0124](../adr/0124-mijia-writes-require-exact-owner-confirmation.md) has its own conditions.
- Mailbox scripts, which spec 06 keeps on the computer.
- Confirming on the desktop itself (stage 2 of the desktop approvals design).
- iPhone. The messages fit it; its key and card need a design of their own.

## What exists, and why it is not enough

| Fact (`2dae817`; PokeBuddy `main` on 2026-12-24) | What follows |
| --- | --- |
| `decideMany` in `packages/core/src/inbox.ts` allows these items only from a chat channel, because the local API cannot tell a person from a program | The phone has to bring a proof of its own |
| The phone's device key is in the memory of its Node runtime, next to the Herder. It signs every message | Its signature says which phone sent something, not that a person pressed. A second key is needed |
| PokeBuddy's cards are native: the page and Node cannot press them, and they ignore a press while another app draws over them (`SafetyGate.kt`) | The card can stay; it gets the signature |
| Node gives the card its text | The card must sign the text it showed, or Node could show one thing and have another signed |
| A card's text is cut at 20 lines and secrets are blanked (`itemBody`) | A cut or blanked text cannot be signed |
| 钉钉 knows the company and user of its login; the 企业微信 connection keeps only a login number | The card can name the 钉钉 account. For 企业微信 see §Questions |

## Design

### 1. A key that needs the owner each time

- Kotlin makes a P-256 key in Android Keystore. It cannot be read out. Each signature needs the
  owner: a strong biometric or the screen lock.
- Android 11 and later take either. On Android 8 to 10 a key used once per check takes only a
  fingerprint **(verify on devices)**. Without a screen lock, or without a fingerprint there, the phone
  does not offer this.
- P-256, not Ed25519 as for messages, because older Keystores have no Ed25519. The computer checks it
  with `crypto.subtle`, so there is no new dependency.
- No time window: a check never covers a second approval.

### 2. The computer learns the key once

The device key cannot vouch for the new key: whoever controls Node has it. So the owner compares
digits again, on the native card and on the computer.

1. On the computer, the owner turns on 「可以确认敏感操作」 for the phone. It needs 「可以派任务和批准」
   from issue #320, and is off for every device at first.
2. The phone sends its new public key and a hash of a random number that Kotlin made.
3. The computer answers with its own random number.
4. The phone sends its number. Both show six digits made from the key and both numbers. Kotlin
   works out and shows the phone's.
5. The owner compares them and says yes on the computer, which then saves the public key.

This is the order used for pairing (`packages/devices/src/pairing.ts`): each side is fixed before the
digits can be known, so nobody can try keys until they agree.

Reinstalling the app, or a key the system made invalid, needs these steps again.

### 3. One approval

```
phone                                       computer
  the owner opens the waiting item
  approval.open {item} ───────────────────▶ still open? makes a request, valid 5 minutes
  ◀──────────────── approval.request {request, item, text, until}
  Kotlin shows the whole text
  允许 → fingerprint or screen lock → signs
  approval.signed {request, signature} ───▶ checks everything in §4, then acts
  ◀──────────────── approval.done {request, result}
```

- `text` is made by the computer and is all the owner sees: task, action, target, every parameter,
  account, and the name of the computer. Kotlin adds only its fixed frame and buttons.
- What is signed:

  ```
  agentherd-approval/1
  <herd> <computer id> <phone id> <item> <request> <until>
  allow
  <SHA-256 of the text Kotlin showed>
  ```

  Kotlin makes the hash from the text on the screen, not from a value it was given.
- A text over 8,000 characters, or one that redaction would change, is not offered. The phone says
  where else to approve it, as today.
- Characters that are invisible or change the direction of writing are shown as codes. A file name
  or a chat message then cannot make the card read differently from what runs.
- 允许 works only after the owner scrolled to the end of a long text.
- Refusing needs no signature. It stays as in issue #320.
- These messages are only for now. When either side is offline, nothing waits: the phone says so, and a
  signature is never kept for later.

### 4. What the computer checks

In this order, and all of it. One failure means nothing runs.

1. The message comes from a paired device, and both switches are on.
2. The request exists, is not used, and its 5 minutes on the computer's clock are not over.
3. The signature fits the saved key and the exact request, item and text.
4. The item is still open and the task still waits for it.
5. The operation and its parameters are the ones the text was made from.
6. The account is the same login as when the text was made.
7. No rule denies it now. This check exists for office writes and stays.

The request is marked used, and the decision and its audit line are saved, in one transaction before
the action starts. After a crash the request does not run again. What happened outside is
then `unsure`, as for every outside action
([ADR 0115](../adr/0115-outside-actions-are-recorded.md)).

`OwnerInputSource` gets a fourth value, `signed`. Only this path creates it, after the checks. It counts
for the one item it names. 「全部同意」, text answers, the Herder and the local API cannot reach it.

### 5. When it fails

| What happened | The owner sees |
| --- | --- |
| Too late, or the content or account changed | 「内容变了，请重新确认」 with a new request to open |
| Answered elsewhere first | the card closes and says where |
| The signature does not fit | on both devices: 「这次确认没有通过核对，没有执行」. The audit log keeps the reason |
| Three of these from one phone in 10 minutes | the computer turns its switch off and says why |
| The connection breaks after signing | 「不确定做没做」 until the computer answers |

### 6. Taking it back

Removing the phone, turning either switch off, or leaving the herd deletes the saved key and all open
requests at once. This happens on the computer and does not wait for the phone or the server.

### 7. Where the code goes

| Part | Place |
| --- | --- |
| Shapes, the signed text, the digits, checking a signature | `packages/devices`, pure functions with fixed examples that the Kotlin tests use too |
| Requests, the checks, the source `signed` | `packages/core` |
| Naming the account and noticing a changed login | `packages/host`, the 企业微信 and 钉钉 connections |
| The switch and the digits | `apps/desktop`, 「设备」 |
| Key, card, signature | PokeBuddy, Kotlin only; Node carries the messages |

One new table: a device's approval key. Requests stay in memory, because a restart should end them; the
used ones are in the decisions.

## What this protects against

| Who | What they can do |
| --- | --- |
| The sync server | Delay or drop. No approval |
| The phone's Herder, a page, or text either of them read | Open a card at most. It cannot press it or sign |
| Someone who controls the phone's Node runtime | Show a false text, whose hash then does not fit. No approval |
| A thief with the unlocked phone | Ordinary approvals (issue #320), not these, unless they pass the fingerprint or know the screen lock |
| A program on the phone with system rights | **Not covered.** It can change what the screen shows |
| A program on the computer with the owner's rights | **Not covered**, as today: it can read AgentHerd's files and act itself |
| The owner, not reading the card | **Not covered.** The card shows everything, but cannot make anyone read it |

## Steps

| Step | Outcome |
| --- | --- |
| 1 | `packages/devices`: the signed text, digits and checks, with fixed examples |
| 2 | The computer: key, switch, requests and checks, tested with a phone made in the test |
| 3 | PokeBuddy: key, card and signature |
| 4 | The security review, then the release |

Until step 4 is done the switch is not shown in a release.

E2E scenarios to add to spec 07:

| ID | Scenario |
| --- | --- |
| E2E-SIGNED-ALLOW | One signed yes runs one office write, once, with the parameters shown |
| E2E-SIGNED-REFUSE | A changed text, parameter or account, another item, a late or repeated request, a wrong key, the device key instead of the approval key: nothing runs and the owner is told |
| E2E-SIGNED-RULE | A deny rule added while the card is open wins |
| E2E-SIGNED-REVOKE | After removal, or with a switch off, a signature made before does nothing |
| E2E-SIGNED-SOURCE | The local API, the Herder, a text answer and 「全部同意」 still cannot allow these items |
| E2E-SIGNED-KEY | Digits differ when someone in between changes the key; a no saves nothing |

By hand on real phones: fingerprint, screen lock, a cancelled check, a new fingerprint added, Android 8
to 10, and one real write in a 企业微信 test account.

## Questions

| # | Question | Proposal |
| --- | --- | --- |
| 1 | Who reviews the security? | zszz3, or someone he names; not the author |
| 2 | How does the card name a 企业微信 account? The connection keeps no name | Look for one in the official CLI **(verify)**. If there is none, show 「企业微信 · 当前登录」 and when it signed in |
| 3 | Is the screen lock enough, or only a fingerprint? | Both. Some phones have no strong biometric. Whoever knows the screen lock can then approve |

## Rejected

| Option | Why not |
| --- | --- |
| Sign with the device key | It is in Node's memory and signs without the owner |
| A fingerprint check that only answers yes to Node | Nothing ties that yes to the text, and Node could invent it |
| Send the new key signed by the device key, without digits | Whoever controls Node could send their own key |
| Sign the item's id only | The content could change after the owner read it |
| One check for several approvals | A person reads one and approves five |
| Keep a signed yes until the computer is back | The situation may have changed by then |
| Allow everything of issue #320 with a signature | A fingerprint for each ordinary step teaches the owner to stop reading |
