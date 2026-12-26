# A Herder on every device: shared tasks and memory, a sync server, a phone app

- Status: Design agreed in discussion with the maintainer on 2026-12-18 and changed on 2026-12-22:
  each device has its own Herder, and devices share tasks and memory
  ([ADR 0130](../adr/0130-each-device-has-its-own-herder.md)). Plan 021 is complete on one computer.
  Multi-device support is pending. The earlier shapes are in §Rejected.
- Related: ADR [0005](../adr/0005-channel-abstraction-feishu-first.md),
  [0012](../adr/0012-channel-is-the-only-decision-surface.md),
  [0018](../adr/0018-one-herder-as-secretary-separate-approvals.md),
  [0043](../adr/0043-tasks-work-on-hidden-copies.md),
  [0045](../adr/0045-herder-context-folded-by-the-model.md), [0070](../adr/0070-a-desktop-pet.md),
  [0072](../adr/0072-cards-in-the-pet.md); spec [02](../spec/02-architecture.md),
  [05](../spec/05-channels.md), [06](../spec/06-security.md).
- Plans: [020](../../plans/020-every-herd-db-write-is-kept-in-a-change-log.md),
  [021](../../plans/021-the-herd-runs-without-feishu.md),
  [022](../../plans/022-the-host-has-a-herder-part-and-a-workstation-part.md) (on hold),
  [023](../../plans/023-one-sync-server-runs-on-node-and-on-cloudflare.md),
  [024](../../plans/024-two-computers-pair-and-exchange-encrypted-messages.md).
- Detail: [Tasks from the phone](2026-12-24-tasks-from-the-phone.md) (proposed): P1-c and P1-d for a
  phone and one computer, with the part of P1-b they need.
  [Sensitive approvals on the phone](2026-12-24-sensitive-approvals-on-the-phone.md) (proposed) follows it.

## How to use this document

- This is the master document for the work. Read it before you change anything in this area, then
  read the plan you execute.
- §Decisions and §Rejected record what was discussed. Most alternatives were already weighed and
  turned down for a reason written here. Do not reopen one without new facts; if you do, say which
  fact.
- §Roadmap lists every step. Later steps are written as plans when their open questions
  (§Open questions) are answered, following the rule in `plans/README.md`.
- When a plan changes state or a decision changes, add a line to §Progress log. A changed decision
  also gets an ADR.

## Goal

The owner talks to a Herder on the phone or on any of their computers. Each device has its own
Herder. All of them see the same tasks and know the same things about the owner. Work runs on the
device that fits: code tasks on a computer, phone tasks on the phone. No device is special: when one
is off, the Herders on the others keep working.

The maintainer's words:

- 「我想做一个单独的手机端」 (2026-12-18; not only Feishu).
- 「我们也可以有让手机只操作手机的操作」 (2026-12-18; the phone also does phone work).
- 「不可能把主管放服务器的」 (2026-12-18; the Herder does not run on a server).
- 「这样我手机就没办法自己派活了」 (2026-12-18; against a fixed primary computer).
- 「我现在想的是，每个设备各自一个主管。。。但是任务状态是共享的」 and 「记忆是共享的」 (2026-12-22). This
  replaces 「主管只有一个，我也可以直接在电脑调用」 of 2026-12-18.

## Today

- One computer runs everything in one host process: the Herder, inbox, outbox, tasks and herd.db
  (spec 02 §2).
- The pet is the local chat entry. The owner can bind Feishu later without interrupting tasks
  or sharing earlier messages (D8 and D9).

## Decisions

**D1. One Herder per device** (changed 2026-12-22, ADR 0130).

- Each device that runs AgentHerd has its own Herder, with its own conversation and context.
- Devices share two things: tasks (D3) and memory (D15).
- A message goes only to the Herder of the device where the owner said it, so two Herders never act on
  the same message.
- Accepted gap: a Herder does not know what the owner said on another device, except through tasks and
  memory.

**D2. Every device is an entry; every device is also a workstation.**

- An **entry** is where the owner talks to a device's Herder: the phone app, the pet and the app on a
  computer, and Feishu on the computer where it is bound.
- A **workstation** is where work runs:
  - a computer runs code tasks: task copies, ACP agents, the agents' logins;
  - the phone runs phone actions only: system capabilities first (alarm, calendar, navigation,
    notifications, clipboard), screen actions later.

**D3. A task has one home. Other devices read it and send commands** (changed 2026-12-22, ADR 0130).

- The **home** of a task is the computer that runs it. Only the home changes the task's stage,
  conversation and outside actions.
- Every other device keeps a copy to read: name, project, stage, latest report, the owner's words that
  started it and the device they came from. When the owner says 「刚才那个改一下」 on another device,
  its Herder can find the task this way.
- Other devices send **commands**: start, prompt, stop, end, answer an approval. Each has an id. The
  home runs each one once and refuses one that no longer applies.
- The home numbers its updates. After a lost connection a device asks for what came after the last
  number it has.
- When the home is off, the other devices show the last known state and its time. Commands wait, and
  the Herder says so.
- Why: with one writer per task there is nothing to merge and nothing to lock.
- In code, the line between devices is close to the task methods of `HerderHost`
  (`packages/core/src/herder-port.ts`): `tasks`, `startTask`, `promptTask`, `cancelTurn`, `endTask`.

**D4. Coding agents run on the owner's computers.** A task stays on the computer that runs it. When
that computer is off, the task waits. A task is never moved to another computer without the owner.
Why: task copies are worktrees of local repositories with uncommitted files (ADR 0043); agents use
the owner's subscription logins (ADR 0068) and model services found on that computer (ADR 0107);
tasks also use `lark-cli`, the owner's Chrome (小红书, 知乎) and local tools.

**D5. The server only connects.** It relays messages between paired devices and keeps them, encrypted,
for a device that is off. It never runs a Herder and never sees content. Why: maintainer,
「不可能把主管放服务器的」. The reason as understood (assumed, not confirmed by the maintainer):
AgentHerd is installed by each owner, the project does not run owners' Herders, and content stays with
the owner. Which server is the owner's choice (D18).

**D6. End-to-end encryption between the owner's devices.** Task updates, memory, commands and approvals
are encrypted with keys only paired devices hold
([ADR 0132](../adr/0132-devices-pair-by-link-and-compared-digits.md)): the first device makes a
**herd key**; a new device gets it at pairing; each device also has its own key pair to sign what it
sends. Removing a device gives the others a new herd key by itself; they do not pair again.

**D7. Pairing.** A paired device shows a link, for a phone as a QR code; the new device is given it;
both show a check code; the owner confirms on the paired device. Each device has its own identity and
can be revoked alone. The first device set up creates the herd. Making a link and removing a device
need the password the owner set on the sync server, so a stolen device can do neither (2026-12-23).

**D8. The app channel.** In phase 0 the pet is the only local chat entry. The owner can turn it
off and bring it back in the desktop app under Settings → Show desktop pet. The Herd keeps running.
The phone app comes later, with a Herder of its own.

First run keeps the optional Feishu bot step with a Skip button. The owner can bind the bot
later in Settings while tasks run. Binding leaves the Herd, agent sessions and pending requests
in place. The bot handles chat and cards. Feishu under App connections has its own sign-in and
permissions for tools such as documents and calendars ([ADR 0127](../adr/0127-the-app-is-agentherds-own-channel.md)).

**D9. One conversation per device; approval cards on every device** (changed 2026-12-22).

- The pet and a bound Feishu bot are two entries to the Herder of one computer. Feishu receives new
  messages and eligible cards created after binding succeeds. Earlier messages and cards stay local,
  including later edits to those cards. A task already running can send a new report after binding.
- An approval of a shared task shows on every eligible device. The first valid answer closes the card
  everywhere. The task's home checks the answer before it counts. Each entry keeps its approval
  restrictions.

**D10. A Herder works from its own device** (changed 2026-12-22).

- a task starts on this computer by default, when the project is here;
- the paths of files dropped on a pet belong to this computer;
- 打开 opens on this computer;
- a command to another computer names the device it came from.

**D11. Every device shows a result; one device rings and tells it** (changed 2026-12-22).

- Every eligible device shows approval cards and the report of a finished task.
- Only one device rings (sound and system notification): the device of the owner's last input, which
  is a message or a press in AgentHerd.
- Only the Herder of that device says the result in its own words (ADR 0053). The other devices show
  the plain report. Why: one Herder turn per device would say the same thing several times and cost a
  model call each. The device that gave the work is not the right one to tell it either: it may be
  off, for example a locked phone.
- When the device of the last input is offline (lid closed, network lost), the phone rings.
- Accepted gap: a computer the owner left on and online keeps ringing; the phone still shows the card
  without ringing. Typing in other apps is not input and is not watched.

**D12. Device-local work stays local.** Installing an agent, signing in to an agent and a computer's
own settings are done in that computer's app, by its workstation part, not through the Herder.

**D13. Choosing a computer for a task (proposed, confirm in Q5).** "The project" is matched by id (D16).

1. The computer the owner spoke from, when the project is there.
2. Otherwise, the only computer that has the project.
3. When several computers fit, the Herder asks; it does not guess (OpenClaw does the same with
   several eligible nodes).
4. When the right computer is off, the task waits and the Herder says so.

**D14. Devices send records, not changesets** (changed 2026-12-22). What crosses the server is a task
update, a memory entry, a command or its answer, never a copy of herd.db. The change log (plan 020,
ADR 0129) was built to copy the whole Herder state to other devices. Nothing reads it now (Q6).

**D15. Memory is shared** (2026-12-22, ADR 0130).

- Every device has all of the memory, and any device can add to it. Each entry names the device it
  came from.
- A decision that allows a step leaving the computer (ADR 0057, ADR 0064: `decisionWords` in
  `packages/herder/src/memory.ts`) counts only on the device where the owner said it. On another
  device the Herder knows of it and asks once; after a yes it counts there too. Why: a lost phone must
  not hand out permission to push. What a decision tells tasks to do or not to do applies everywhere.
- One computer tidies the memory in the background. If each did, they would rewrite the same entries
  against each other (Q11).

**D16. A project has an id of its own** (2026-12-22, ADR 0130). Memory and tasks name the id. Each
device keeps which of its folders that is:

```
project #17 "shop-api"
  work computer → /Users/me/work/shop-api
  home computer → D:\code\shop-api
```

When the owner first gives work for a folder on a device, AgentHerd looks for its project:

1. The same git remote address, with ssh and https forms of one address counted as the same: joined
   without asking.
2. One of the two has no remote, and both have the same first commit: joined without asking.
3. Another project has the same name: the owner is asked once, with both paths, 「是同一个」 or
   「不是」. Both answers are kept. The work does not wait: until a yes the folder is a new project,
   and a yes joins their memory.
4. Otherwise it is a new project.

- The same name alone never joins two projects: many are called `demo` or `test`, and mixed memory is
  worse than missing memory. When nothing matches, the only loss is that this device does not use the
  other one's memory of the project.
- Two folders with different names are not asked about. The owner can tell the Herder to join two
  projects or to split one.
- Memory scopes are folders today (`project:<folder>`, `packages/core/src/memory-store.ts:119`). The
  upgrade gives each folder an id.

**D17. Feishu, mailbox sources and timers belong to one computer** (2026-12-22, ADR 0130): the one
where they were set up. When it is off, they wait. No other device takes them over, so none runs
twice.

**D18. The owner chooses the sync server** (2026-12-22, [ADR 0131](../adr/0131-the-owner-chooses-the-sync-server.md)).

- The first version offers two: the owner's own server, and Cloudflare in the owner's own account for
  those who have no server. Both run the same small program (`packages/sync-server`), so to the app a
  server is an address and a password.
- All devices of a herd use one server. The address travels in the pairing link, so only the first
  device has it typed in.
- Keys do not depend on the server. Moving to another one sends the new address to the paired devices
  and needs no new pairing.
- Later, when someone needs it: object storage or a shared drive, as a second transport. A public
  server of the project comes after the maintainer has used his own for a while; it has to be paid for
  and watched.

## Rejected, and why

| Option | Why not |
| --- | --- |
| Feishu as the only remote entry | The owner wants an app of AgentHerd's own. |
| The phone as a remote control for one computer | Useless when that computer sleeps. With several computers the owner must pick whose Herder to talk to, and memory splits. |
| The Herder on a server | The maintainer ruled it out (D5). |
| The Herder on a fixed primary computer ("the first one set up is the primary"; manual move) | When it is off, the other computers and the phone cannot use the Herder: 「这样我手机就没办法自己派活了」. |
| The Herder moves between computers by lease, phones excluded | With every computer off, the phone still cannot dispatch work. |
| One Herder shared by all devices, its state copied everywhere (this design until 2026-12-22) | It needs a turn lock, a full copy of herd.db on every device and a replay of every change. In a real run 87 % of the log was the Herder's own context, which no other device needs. Its one gain, going on with the same conversation anywhere, is mostly covered by shared tasks and memory. |
| Several Herders that all get the owner's messages | They would each act on the same message: duplicate tasks and replies. In D1 a message reaches one Herder only. |
| Herders that share nothing | The owner would teach each device the same things, and could not steer a task from another device. |
| No Herder: agents as equal peers in rooms (dsh-go 蜂巢) | AgentHerd's value is a secretary that asks only when needed. Peer rooms need the owner watching. |
| Agents on the phone (a Linux userland as in dsh-go) | Repositories and logins are not there; phones stop background apps; impossible on iOS. |
| Agents in cloud sandboxes (Omnara's current design) | Subscription logins need the owner's machine; cost; contradicts local-first. |
| No server: LAN gateway with a listening port, or P2P only | The maintainer chose a version with a server: 「我们就只做有服务器的版本，通过服务器互联」. |
| A splicing relay with one computer as the TLS server (LendHand's `relay.js`) | It fits the rejected fixed-home design. A device that is off must still get what it missed, so the server stores ciphertext and relays messages. LendHand's code stays a reference for pairing and the Android side. |
| Radius, the relay behind Pi Roam | Its public API has no way to connect as a host, it keeps nothing for a device that is off, and its server code is not public (checked 2026-12-22). |
| Tailscale, a tunnel, or `pi-env` port forwards as the only link | Both sides must be on. |
| A project known by its git address or its folder | Some projects have no address and an address can change; a folder differs per computer (D16). |

## Shape

```
                  Sync server: relays, keeps ciphertext for devices that are off
          ┌───────────────────────────┼───────────────────────────┐
        Phone                      Work Mac                     Home Mac
  its own Herder             its own Herder               its own Herder
  phone actions              code tasks (their home)      code tasks (their home)
          └────────── shared: tasks (read + commands) and memory ──┘
```

| Part | Computer | Phone | Server |
| --- | --- | --- | --- |
| Entry (UI) | pet and app; Feishu where bound | app | — |
| Herder and its conversation | its own | its own (phase 2) | never |
| Tasks | home of the ones it runs; a copy of the others | a copy | ciphertext in transit |
| Memory | full copy | full copy | ciphertext in transit |
| Feishu, mailbox sources, timers | on the computer where they were set up | no | — |
| Workstation | code tasks | phone actions | — |
| Keys | device key, herd key | device key, herd key | none |

### Flows

1. **The owner, on the phone: "修一下 shop-api 的 401".** The phone's Herder sees that the project is on
   the home Mac (D13, D16) and sends it a start command. The home Mac starts the task. Its updates
   reach every device.
2. **Later, at the work Mac: "刚才那个 401 的，顺便加个测试".** The work Mac's Herder did not hear the
   first message. It finds the task by the owner's words in the task's copy and sends a prompt to the
   home Mac.
3. **An approval.** The agent on the home Mac asks for permission. The guard list and rules run on the
   home Mac first. The card shows on eligible devices (D9) and one rings (D11). The home Mac checks
   the source and request before accepting the first valid owner decision.
4. **"明早 7 点叫我", on the phone.** The phone's Herder starts a phone action. The phone's own safety
   rules decide.
5. **Every computer is off.** The phone's Herder still answers. It shows the last known state of the
   tasks, and code tasks it is given wait for their computer.

### Who writes what

| Data | Written by |
| --- | --- |
| A task's stage, conversation, reports and outside actions | the task's home |
| Commands and answers to approvals | the device where the owner gave them; the home applies them |
| A memory entry | any device, as a new entry that names its device |
| Tidying memory | one computer (Q11) |
| A Herder's conversation, folds and context | its own device, never shared |
| Mailbox letters, timers, the Feishu connection | the computer where they were set up |

## Safety

The non-negotiables in `AGENTS.md` hold. What changes or is added:

- **Owner only becomes paired devices only.** Inbound actions are accepted only from paired devices
  of this herd. Each device can be revoked.
- **The guard list runs on the task's home**, before an action leaves it, whichever device sent the
  command.
- **Fail toward the human.** A lost connection or an unclear answer means items wait. Nothing is
  allowed by default.
- **Permission does not travel with memory** (D15).
- **Secrets.**
  - Agents' logins and model keys used by tasks never leave their computer.
  - Every device needs a model for its Herder (Q3).
  - The server holds no key that opens content. It sees device ids, sizes and timing.
- **Phone actions** keep LendHand's rules, enforced on the phone and not changeable by the Herder:
  payment and bank apps are refused; sending, ordering and paying need a confirmation with a real
  finger touch; logins, codes and passwords are handed back to the owner; card and ID numbers are
  masked before anything is sent to a model.
- **Remote devices get a reduced method list**: the commands of D3 and nothing like `setKey`,
  `putService`, `installPlugin` or `setupFeishu`.
- **New trust boundaries** for spec 06: paired device ↔ sync server ↔ paired device; a task's home ←
  a command from another device.
- Later: approvals signed by the answering device and checked by the task's home, so a compromised
  device or server cannot forge the owner's yes (idea from LendHand's v0 draft).
- **Approval sources.** Plan 021 keeps local input separate from channel approvals
  (`packages/core/src/inbox.ts:564-569`). The general local API cannot establish a human click.
  The [desktop approval design](2026-12-20-desktop-approvals-and-app-accounts.md) separates
  optional bot setup, trusted desktop confirmation and independent tool accounts. Only the first
  stage belongs to plan 021. A paired device's signed answer needs its own review.

Plan 020 uses [ADR 0129](../adr/0129-herd-db-changes-are-kept-in-an-append-only-log.md): its
original 0126 went to [Oh My Pi](../adr/0126-oh-my-pi.md) on main. Plan 021 uses
[ADR 0127](../adr/0127-the-app-is-agentherds-own-channel.md). Plan 022 reserves 0128. Check main
and open pull requests before assigning an ADR number.

## Roadmap

### Phase 0: on one computer with an optional Feishu bot

| Plan | Outcome | State |
| --- | --- | --- |
| [020](../../plans/020-every-herd-db-write-is-kept-in-a-change-log.md) | Every write to herd.db is kept in an append-only change log; a copy rebuilt from the log equals herd.db | done; nothing reads the log since 2026-12-22 (Q6) |
| [021](../../plans/021-the-herd-runs-without-feishu.md) | The Herd runs without Feishu; the pet is AgentHerd's own channel; Feishu is one more entry when bound | done |
| [022](../../plans/022-the-host-has-a-herder-part-and-a-workstation-part.md) | Inside one process, the host has a Herder part and a workstation part with one typed interface between them | on hold: the line between devices moved (D3); rewrite or drop |

### Phase 1: two computers through the server

| Step | Outcome | Needs |
| --- | --- | --- |
| P1-a | [023](../../plans/023-one-sync-server-runs-on-node-and-on-cloudflare.md): the sync server, on the owner's server and on Cloudflare. [024](../../plans/024-two-computers-pair-and-exchange-encrypted-messages.md): device keys, herd key, pairing with a check code, revoke, encrypted messages that wait for a device that is off | built 2026-12-23 except the Cloudflare installer and changing the server |
| P1-b | Projects have ids (D16), on one computer: memory scopes move from folders to ids | — |
| P1-c | Shared tasks (D3, D9, D13): each computer sees the other's tasks, starts, prompts and stops them, and answers their approvals | P1-a, P1-b, Q5 |
| P1-d | Results and ringing (D11) | P1-c, Q7 |
| P1-e | Shared memory (D15) | P1-b, P1-c, Q10, Q11 |

### Phase 2: the phone

| Step | Outcome | Needs |
| --- | --- | --- |
| P2-a | Android app, first version, without a Herder: shared tasks and a task's conversation, approvals, results, pairing, settings, notifications through a foreground service under D11 | P1-d, Q2, Q4 |
| P2-b | The phone has its own Herder: with every computer off, the owner still talks to it and hands out work | P1-e, P2-a, Q2, Q3 |
| P2-c | Phone actions, system capabilities: the phone is a workstation for alarm, calendar, navigation, notifications, clipboard, share and similar, through system intents | P2-b |

### Phase 3: later

- Screen actions on the phone (LendHand hands mode: accessibility reads and taps, safety gate on the
  phone, the thinking in the phone's Herder).
- iOS, with blind push: the push carries only a count and a random token; content comes over the
  encrypted connection (ds-harness-remote's pattern).
- Real deletion of a memory on every device.
- Spaces: groups of devices or Herders that share nothing (工作 / 个人).
- Approvals signed by the answering device.

## Open questions

| # | Question | Blocks |
| --- | --- | --- |
| Q1 | Answered 2026-12-22 (D18): the owner chooses; their own server or Cloudflare, with the same program. | — |
| Q2 | Phone app stack. P2-b wants the TypeScript Herder on the phone: React Native / Expo, or an embedded JS engine or Node (dsh-go embeds Node), versus Kotlin native reusing LendHand's `android/core` and a second Herder implementation. SQLite's session extension is no longer needed there (D14). | P2-a, P2-b |
| Q3 | Does the owner set up the Herder's model on each device, or is the key shared between devices, encrypted? | P2-b |
| Q4 | Before P2-b, may the phone start a task on a chosen computer directly, without a Herder (Happy's model)? | P2-a |
| Q5 | Confirm D13 for a project on several computers. Proposed 2026-12-24: from a phone, one match is used and several are asked about ([Tasks from the phone](2026-12-24-tasks-from-the-phone.md) §7). | P1-c |
| Q6 | The change log has no reader now and grows fast (3.3 MB in 30 minutes). Turn it off (`Store` has the option `changeLog: false`), or keep it for something else, such as backup? | — |
| Q7 | Does opening the chat panel count as input for D11? Proposed 2026-12-24: no (same page, §6). | P1-d |
| Q8 | Answered 2026-12-22 (D17): the Feishu connection belongs to the computer where it was bound. | — |
| Q9 | Answered 2026-12-23 ([ADR 0132](../adr/0132-devices-pair-by-link-and-compared-digits.md)). A second reviewer of the code is still wanted. | a release |
| Q10 | Two devices change the same memory entry while apart: which one counts, and is the other kept? | P1-e |
| Q11 | Which computer tidies the shared memory, and what happens when it is off for a long time? | P1-e |

## Research behind this (2026-12-18)

Licenses matter: AGENTS.md rule 6 forbids copying PI-Desktop and OpenBot code; AGPL code (dsh-go) is
reference only.

- **dsh-go 2.1.0 蜂巢** (AGPL-3.0, reference only; upstream `ccch1mneyyy/dsh-go` at `5f65097`): agents
  are equal peers with no central agent; rooms are append-only records with fixed merge rules; the
  phone relays hive feeds between computers; a desktop gateway pairs a phone by QR over Noise IK on
  the LAN; a standalone agent host on each computer outlives the phone's connection. App in Flutter
  with native parts, Node embedded for the engine. Docs: `docs/design/agent-hive.md`, `desktop.md`,
  `agent-host.md`, `multi-backend-agents.md`. Local older snapshot: `learn-agent/dsh-go`; tutorial
  chapter on its remote access: `learn-agent/dsh-go-tutorial/ch05.md`.
- **LendHand** (MIT, same author; `learn-agent/lendhand`): `relay/relay.js` (splicing relay, sees only
  TLS bytes), pairing with a 6-digit check code and token hashes (`phone/lib/pairing.js`), Android
  `core` in Kotlin with JVM tests, hands mode (`docs/hands.md`: accessibility, safety gate on the
  phone), and `docs/design-v0-supervisor.md` (one supervisor, devices dial out, device-signed
  approvals).
- **Happy** (`slopus/happy`, MIT): a daemon per computer; the server stores ciphertext and syncs by
  sequence; QR pairing hands the account key to the new device; native Swift and Kotlin apps; its
  push carries plain text (avoid).
- **ds-harness-remote** (`liguobao/ds-harness-remote`, MIT): Noise IK; LAN → P2P → TURN → relay;
  blind push signal (count and a random token, content fetched over the encrypted channel).
- **OpenClaw** (`openclaw/openclaw`, MIT; local `learn-agent/openclaw`): one Gateway runs the agent;
  phones and computers are nodes that declare capabilities; with several eligible nodes the caller
  must name one; an offline node keeps its sessions; an approval can be answered on any device, the
  first answer wins; pushes carry only a wake-up or a fixed sentence.
- **Omnara** (`omnara-ai/omnara`, Apache-2.0): the current version runs the model loop in cloud
  workers and uses machines as executors, so subscription logins are impossible; the old version
  wrapped CLIs by reading terminal output and was abandoned as unmaintainable.
- **Pi Roam** (`apps/roam` in `earendil-works/pi`, MIT; docs and parts of the source read at `44c44ee`
  on 2026-12-22, not run): one server on one computer keeps everything, and every other device is a
  browser page on it, so it is the rejected fixed-home design. Away from home the page comes through
  the owner's own host name or through Radius, a hosted relay that can see the content. Its agents run
  on the server and only their file and shell operations go to other machines; ACP agents run their own
  tools, so that split does not fit here. Worth taking for D3: a kept terminal numbers its output and
  a reconnected client gets what it missed (`packages/env/docs/protocol.md`).
- **Phone-use agents** (Open-AutoGLM, mobilerun, Mobile-Agent): the model never runs on the phone;
  mobilerun's Portal app dials out to its controller; the model marks sensitive taps for a human
  confirmation; fixed tasks are better done through intents and deep links than by tapping.

## Proposed glossary terms

Add to `docs/spec/glossary.md` with the first ADR of this work. **Relay** and "worker" are taken.

| Term | Meaning | Do not use |
| --- | --- | --- |
| **Entry** | A place where the owner talks to a device's Herder: the phone app, a computer's pet or app, Feishu | surface, client |
| **Workstation** | A device where work runs: code tasks on a computer, phone actions on the phone | worker, node |
| **Home** (of a task) | The computer that runs the task, the only one that changes its state | owner, primary, master |
| **Command** | What another device asks a task's home to do: start, prompt, stop, end, answer an approval | request, RPC |
| **Project id** | The id of a project that is the same on every device; each device keeps its own folder for it | repo id, path |
| **Sync server** | The server that relays between paired devices and keeps ciphertext for a device that is off | relay, hub, cloud |
| **Paired device** | A device of the herd with its own key | |
| **Phone action** | Work the phone does for its Herder: a system capability, later a screen action | |

## Docs to update as the plans land

- ADRs, one per group of decisions. Written: the app channel (0127); a Herder per device, shared tasks
  and memory, project ids (0130); the sync server (0131), with a baseline change when plan 023 ships
  it, because frozen default 1 says AgentHerd has no server of its own. Keys and pairing
  (D6, D7): 0132. To write: choosing a computer (D13).
- Spec 01 lists "no cloud service", "no remote host" and "no mobile app" as non-goals for v1. Change it
  with the first step that ships one of them.
- Spec 02 (processes, packages, storage), 05 (channels), 06 (trust boundaries), 07 (E2E scenarios),
  the glossary, `README.md` and `README.zh-CN.md` (Feishu no longer required).

## Progress log

- 2026-12-18: Design discussion; decisions D1–D14. The first draft (Herder on a fixed home computer,
  splicing relay) was replaced by this document. Plan 020 written; two spikes passed on Electron
  44.7.0 (Node 24.21.0) and Node 26.7.0: changesets replay the Herder's in-place writes exactly, a
  rolled-back transaction leaves nothing, and FTS indexes rebuild through their triggers. The spike
  scripts lived in a session scratch folder and are gone; plan 020 lists what they checked. Plans 021
  and 022 written.
- 2026-12-18: The documents moved to branch `docs/one-herder-every-device`, based on main
  (`fa5b784`). Every `file:line` in the plans was rechecked against `fa5b784`. ADR numbers changed to
  0126–0128 because main had taken 0121. Plan 021 gained the exact approvals of ADR 0124 (main) and
  the owner-message receipts.
- 2026-12-18: Plan 020 done on branch `feat/herd-db-change-log`: every herd.db write is kept in `change_log`; bases are page
  images from `serialize()` (not `sqlite.backup()`, which is async); schema 23 gives `decisions` a
  primary key. A copy of the owner's real herd.db (11 MB, schema 22) upgraded to 23 with all 902
  decisions kept and, after 52 writes, rebuilt equal from base and log, under Node 26.7 and Electron's
  Node 24.21. Still pending: a live run with Herder turns on a copied home. For sync (P1-b): copies
  match by primary key, but hidden rowids (tables without an INTEGER PRIMARY KEY) and
  `sqlite_sequence` counters can differ on a rebuilt copy (ADR 0129, Consequences).
- 2026-12-20: Clarified D8 and D9 for plan 021. Binding the bot keeps tasks running and shares
  only new messages. The app can reopen the pet. Feishu tool access has separate controls.
  ADR 0127 proposed. Implementation pending.
- 2026-12-20: Added the three-stage desktop approval design. Plan 021 preserves approval
  sources and existing tool grants. Later stages have separate reviews.
- 2026-12-21: Plan 020 on main's latest, ADR renumbered to 0129. A base written while another
  process commits was named one changeset too early, so a rebuild replayed that changeset again
  and stopped on a conflict (seen once in three runs of the old code on a copy of the owner's
  herd.db). The base now takes its seq from the image's own log, and its temp file has a name of
  its own. Four runs of the new code with a writer and a process that drops and rewrites the base
  rebuilt equal. The live run on a copied home (real Feishu, Herder model and Pi; questions, a
  memory, a task, an approval, a restart) was done before this merge and rebuilt equal after both
  stops; its log grew to 3.3 MB in 30 minutes, 87 % of it `herder.context` (see PR #254).
- 2026-12-21: Plan 021 implemented D8 and D9 on one computer. The pet works without Feishu.
  Binding keeps tasks running and shares only new messages and eligible cards. Approval
  sources and tool permissions are unchanged.
- 2026-12-21: The maintainer accepted ADR 0127; baseline 0.3.0 changes defaults 4 and 8. Fixed
  two Herds running at once when the owner reconnected while a replacement bot's Herd started.
- 2026-12-22: The maintainer changed the shape: each device has its own Herder, and devices share tasks
  and memory (ADR 0130, proposed). D1, D3, D9–D11 and D14 changed; D15–D17 are new; the turn lock, the
  duty lease and the copy of herd.db are gone. Q8 answered; Q10 and Q11 added. Plan 022 is on hold:
  its line between a Herder part and a workstation part is not where devices meet any more. Nothing
  reads plan 020's change log now (Q6). Pi Roam added to the research.
- 2026-12-22: The owner chooses the sync server, and the first version offers an own server and
  Cloudflare (D18, ADR 0131, proposed). A spike ran one core on Node and on Cloudflare's local runtime
  with equal results. Q1 answered. Plans 023 (server) and 024 (pairing and encrypted messages) written.
- 2026-12-22: The maintainer accepted ADR 0130 and ADR 0131. Plan 023 can start once its Feature Issue
  is open. Plan 024 waits for the maintainer's yes to its key design (Q9).
- 2026-12-22: The owner chose how several devices look together: the 牧场 page (issue #275, spec 08
  §8), one meadow per device, the phone included. The first version shows this computer only.
  P1-c adds the other computers there, P2-a the phone. 「添加设备」 will be on that page.
- 2026-12-23: P1-a built (issue #278, plans 023 and 024): the sync server on Node and on Cloudflare's
  local runtime, keys, pairing, removing and presence. The 牧场 has a meadow for each other computer
  with its Herder; their tasks are not shared yet. The maintainer: removing a device must not make the
  others connect again. He then chose who manages devices: whoever has the server's password, which
  the owner sets on the server (ADR 0132, accepted). Baseline 0.4.0. Not done: an installer for Cloudflare,
  changing the server, a run between two real computers.
- 2026-12-23: The owner renamed the 牧场 page to 营地 (camp). The picture and the code names stay.
- 2026-12-24: [Tasks from the phone](2026-12-24-tasks-from-the-phone.md) and
  [ADR 0137](../adr/0137-a-computer-takes-commands-only-from-devices-it-allows.md) proposed for issue
  #320: a phone and one computer before two computers. They would change D11 (the home's Herder tells
  the result) and add a switch per device to D3. No decision above changes until they are accepted.
- 2026-12-24: [Sensitive approvals on the phone](2026-12-24-sensitive-approvals-on-the-phone.md) and
  [ADR 0138](../adr/0138-sensitive-approvals-are-signed-on-the-phones-screen.md) proposed for issue #321.
