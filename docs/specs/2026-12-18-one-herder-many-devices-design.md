# One Herder on every device: a phone app, more computers, a sync server

- Status: Design agreed in discussion with the maintainer on 2026-12-18. Not built. It replaces the
  first draft of the same day, which put the Herder on one fixed "home" computer (rejected, see
  §Rejected).
- Related: ADR [0005](../adr/0005-channel-abstraction-feishu-first.md),
  [0012](../adr/0012-channel-is-the-only-decision-surface.md),
  [0018](../adr/0018-one-herder-as-secretary-separate-approvals.md),
  [0043](../adr/0043-tasks-work-on-hidden-copies.md),
  [0045](../adr/0045-herder-context-folded-by-the-model.md), [0070](../adr/0070-a-desktop-pet.md),
  [0072](../adr/0072-cards-in-the-pet.md); spec [02](../spec/02-architecture.md),
  [05](../spec/05-channels.md), [06](../spec/06-security.md).
- Plans: [020](../../plans/020-every-herd-db-write-is-kept-in-a-change-log.md),
  [021](../../plans/021-the-herd-runs-without-feishu.md),
  [022](../../plans/022-the-host-has-a-herder-part-and-a-workstation-part.md).

## How to use this document

- This is the master document for the work. Read it before you change anything in this area, then
  read the plan you execute.
- §Decisions and §Rejected record what was discussed. Most alternatives were already weighed and
  turned down for a reason written here. Do not reopen one without new facts; if you do, say which
  fact.
- §Roadmap lists every step. Phase 0 plans are written. Later steps are written as plans when their
  open questions (§Open questions) are answered, following the rule in `plans/README.md`.
- When a plan changes state or a decision changes, add a line to §Progress log. A changed decision
  also gets an ADR.

## Goal

The owner talks to one Herder from the phone or from any of their computers, and the Herder gets the
work done on the device that fits: code tasks on a computer, phone tasks on the phone. Any device
that is on can be used. No device is special.

The maintainer's words (2026-12-18):

- 「我想做一个单独的手机端」 (not only Feishu).
- 「主管只有一个，我也可以直接在电脑调用」 (one Herder, reachable from every computer too).
- 「我们也可以有让手机只操作手机的操作」 (the phone also does phone work).
- 「不可能把主管放服务器的」 (the Herder does not run on a server).
- 「这样我手机就没办法自己派活了」 (against a fixed primary computer).

## Today

- One computer runs everything in one host process: the Herder, inbox, outbox, tasks and herd.db
  (spec 02 §2).
- The owner reaches it through the desktop pet or Feishu. Without a Feishu binding the Herd does not
  start (`packages/host/src/host.ts:1210`), and the pet refuses a message or a press
  (`packages/host/src/pet.ts:497`).

## Decisions

**D1. One Herder per owner.** One conversation, one memory, one task list, whatever the number of
devices. Separate Herders for separate areas of life (for example 工作 and 个人) may come later as
separate spaces that share nothing (§Roadmap, phase 3).

**D2. Every device is an entry; every device is also a workstation.**

- An **entry** is where the owner talks to the Herder: the phone app, the pet and the app on each
  computer, and Feishu when it is bound.
- A **workstation** is where work runs:
  - a computer runs code tasks: task copies, ACP agents, the agents' logins;
  - the phone runs phone actions only: system capabilities first (alarm, calendar, navigation,
    notifications, clipboard), screen actions later.

**D3. The Herder state is a replicated, append-only log, and a Herder turn runs on the device where
the owner spoke.**

- Each device keeps a full copy of the Herder state (herd.db), kept in step through the server.
- The device that receives the owner's message runs that turn, the phone included, then appends what
  changed.
- One turn at a time: the server hands out a **turn lock** that carries no content. A device that
  wants to run a turn while another holds the lock waits, catches up on the log, then runs.
- **Background duties** (watchdog, mailbox sources, schedules, telling the owner when a task ends, the
  Feishu connection when bound) are held by one online computer through a **duty lease** from the
  server. With no computer online they wait.
- Why: the Herder cannot run on a server (D5), and a fixed primary computer leaves the owner without
  a Herder whenever it is off, even when another computer or the phone is at hand. This follows the
  split in Anthropic's Managed Agents article (session log / harness / sandbox; translation in
  `learn-agent/managed-agents`): the log is the session, the turn runner is the harness, the
  workstations are the sandboxes.

**D4. Coding agents run on the owner's computers.** A task stays on the computer that runs it. When
that computer is off, the task waits. A task is never moved to another computer without the owner.
Why: task copies are worktrees of local repositories with uncommitted files (ADR 0043); agents use
the owner's subscription logins (ADR 0068) and model services found on that computer (ADR 0107);
tasks also use `lark-cli`, the owner's Chrome (小红书, 知乎) and local tools.

**D5. The server only connects.** It relays messages between paired devices, keeps the encrypted log
so a device that was off can catch up, and hands out the turn lock and the duty lease. It never runs
the Herder and never sees content. Why: maintainer, 「不可能把主管放服务器的」. The reason as
understood (assumed, not confirmed by the maintainer): AgentHerd is installed by each owner, the
project does not run owners' Herders, and content stays with the owner.

**D6. End-to-end encryption between the owner's devices.** Log entries, messages and approvals are
encrypted with keys only paired devices hold. Proposal, not settled (Q9): the first device makes a
**herd key**; a new device gets it at pairing through a key exchange inside the QR flow (the pattern
Happy uses for its account key); each device also has its own key pair to sign what it sends.

**D7. Pairing.** A paired device shows a QR code; the new device scans it; both show a check code;
the owner confirms on the paired device. Each device has its own identity and can be revoked alone.
The first device set up creates the herd.

**D8. The app channel.** The pet and the phone app are AgentHerd's own channel. Feishu becomes
optional: the Herd starts without it, and when bound it is one more entry.

**D9. One conversation on every entry.** Every view reaches every entry. An answer from any entry
counts, and the same card closes on the others, as the pet and Feishu do today (ADR 0070). The first
answer wins; a later one does nothing.

**D10. The Herder knows the device of each message.** A message or press names its device:

- a task starts on that computer by default, when the project is there;
- the paths of files dropped on a pet belong to that computer;
- 打开 opens on that computer.

**D11. One device rings.** Every entry shows a card. Only one device rings (sound and system
notification): the device of the owner's last input, which is a message or a press in AgentHerd.
When that device is offline (lid closed, network lost), the phone rings. Accepted gap: a computer the
owner left on and online keeps ringing; the phone still shows the card without ringing. Typing in
other apps is not input and is not watched.

**D12. Device-local work stays local.** Installing an agent, signing in to an agent and a computer's
own settings are done in that computer's app, by its workstation part, not through the Herder.

**D13. Choosing a computer for a task (proposed, confirm in Q5).**

1. The computer the owner spoke from, when the project is there.
2. Otherwise, the only computer that has the project.
3. When several computers fit, the Herder asks; it does not guess (OpenClaw does the same with
   several eligible nodes).
4. When the right computer is off, the task waits and the Herder says so.

**D14. State is stored as SQLite session changesets in an append-only `change_log`** (plan 020), not
as domain events. Context folding is not affected: folds never delete messages and sit on top of them
(ADR 0045, ADR 0095; `packages/core/src/herder-store.ts:287`), and the in-place writes the Herder
makes replay exactly as row changes (spikes in plan 020).

## Rejected, and why

| Option | Why not |
| --- | --- |
| Feishu as the only remote entry | The owner wants an app of AgentHerd's own. |
| The phone as a remote control for one computer | Useless when that computer sleeps. With several computers the owner must pick whose Herder to talk to, and memory splits. |
| The Herder on a server | The maintainer ruled it out (D5). |
| The Herder on a fixed primary computer ("the first one set up is the primary"; manual move) | When it is off, the other computers and the phone cannot use the Herder: 「这样我手机就没办法自己派活了」. |
| The Herder moves between computers by lease, phones excluded | With every computer off, the phone still cannot dispatch work. |
| Several Herders on one memory at once | They would each act on the same message: duplicate tasks and replies. Preventing that needs a lock, which is one Herder again. ADR 0018 already chose one Herder over one per project. |
| No Herder: agents as equal peers in rooms (dsh-go 蜂巢) | AgentHerd's value is a secretary that asks only when needed. Peer rooms need the owner watching. |
| Agents on the phone (a Linux userland as in dsh-go) | Repositories and logins are not there; phones stop background apps; impossible on iOS. |
| Agents in cloud sandboxes (Omnara's current design) | Subscription logins need the owner's machine; cost; contradicts local-first. |
| No server: LAN gateway with a listening port, or P2P only | The maintainer chose a version with a server: 「我们就只做有服务器的版本，通过服务器互联」. |
| A splicing relay with one computer as the TLS server (LendHand's `relay.js`) | It fits the rejected fixed-home design. With D3 every device needs the log and the lock, so the server stores ciphertext and relays messages. LendHand's code stays a reference for pairing and the Android side. |
| Rewriting herd.db tables as domain events | Every writer, the folds and the context engine would change. Changesets give the same log without a rewrite. |

## Shape

```
                      Sync server: relays, keeps the encrypted log, turn lock, duty lease
          ┌───────────────────────────┼───────────────────────────┐
        Phone                      Work Mac                     Home Mac
  entry + phone actions      entry + code tasks           entry + code tasks
  Herder state copy          Herder state copy            Herder state copy
  runs a turn when the       runs a turn when the         runs a turn when the
  owner speaks here          owner speaks here            owner speaks here
                             may hold background duties   may hold background duties
```

| Part | Computer | Phone | Server |
| --- | --- | --- | --- |
| Entry (UI) | pet and app | app | — |
| Herder state (herd.db + `change_log`) | full copy | full copy (phase 2; Q2) | ciphertext log only |
| Herder turn | yes | yes (phase 2) | never |
| Background duties | one online computer holds them | no | hands out the lease |
| Workstation | code tasks | phone actions | — |
| Keys | device key, herd key | device key, herd key | none |

### Flows

1. **The owner, on the phone: "修一下 shop-api 的 401".** The phone takes the turn lock, catches up on
   the log, runs the Herder turn, picks the home Mac (the project is there, D13), sends "start task"
   to the home Mac through the server, appends its changes and releases the lock. The home Mac's
   workstation starts the task. Progress and the report go into the log; every entry shows them.
2. **An approval.** The agent on the home Mac asks for permission. The guard list and rules run on the
   home Mac first. The item reaches every entry; the device of the last input rings (D11). The owner
   answers on any device; the answer reaches the home Mac; the first answer wins.
3. **"明早 7 点叫我".** The Herder turn, wherever it runs, dispatches a phone action to the phone. The
   phone's own safety rules decide.
4. **Every computer is off.** The phone shows history, runs Herder turns (phase 2) and queues code
   tasks for their computers. Background duties wait for a computer.

### Who writes which rows (for sync)

Changesets are row changes. To avoid conflicts, each row has one writer:

- the Herder's tables (messages, rounds, folds, context state, memory, owner cards): the holder of
  the turn lock;
- a task's progress, transcript and outside actions: the workstation that runs the task;
- mailbox letters, schedules, watchdog alarms: the holder of the duty lease;
- the owner's input (messages, presses): the device where it was given, as new rows with unique ids
  that the next turn consumes.

The exact table-by-table split is decided in the sync plan (P1-b).

## Safety

The non-negotiables in `AGENTS.md` hold. What changes or is added:

- **Owner only becomes paired devices only.** Inbound actions are accepted only from paired devices
  of this herd. Each device can be revoked.
- **The guard list runs on the workstation**, before an action leaves it, whichever device runs the
  Herder turn.
- **Fail toward the human.** A lost connection, a missing lock or an unclear answer means items
  wait. Nothing is allowed by default.
- **Secrets.**
  - Agents' logins and model keys used by tasks never leave their computer.
  - The Herder's model key must be on every device that runs a Herder turn, encrypted (Q3).
  - The server holds no key that opens content. It sees device ids, sizes and timing.
- **Phone actions** keep LendHand's rules, enforced on the phone and not changeable by the Herder:
  payment and bank apps are refused; sending, ordering and paying need a confirmation with a real
  finger touch; logins, codes and passwords are handed back to the owner; card and ID numbers are
  masked before anything is sent to a model.
- **Remote entries get a reduced method list**: no `setKey`, `putService`, `installPlugin`,
  `setupFeishu` or similar from another device.
- **New trust boundaries** for spec 06: paired device ↔ sync server ↔ paired device; workstation ←
  Herder turn holder.
- Later: approvals signed by the answering device and checked by the workstation, so a compromised
  device or server cannot forge the owner's yes (idea from LendHand's v0 draft).
- **Local input is weaker than a channel answer today.** Items that need a channel approval (ADR
  0103: WeCom, DingTalk and similar writes) cannot be allowed from the pet
  (`packages/core/src/inbox.ts:564-569`). The likely reason, not written down: the local API socket
  is reachable by any process of the owner's user, including the agent whose action waits. Plan 021
  keeps this rule. A paired device's signed answer is the candidate to count as a channel approval
  in phase 1; whether the pet should give ordinary approvals is part of that work.

ADR numbers are reserved: 0126 for plan 020, 0127 for plan 021, 0128 for plan 022, whatever order
they run in. On 2026-12-18, 0119 and 0121 to 0125 were taken on main or by open pull requests
(#240, #189); 0120 was free but left alone between them.
Before writing one of these ADRs, check that its number is still free on main and in open pull
requests.

## Roadmap

### Phase 0: on one computer (nothing visible changes, except that Feishu becomes optional)

The three plans are independent and can run in any order or in parallel sessions.

| Plan | Outcome | State |
| --- | --- | --- |
| [020](../../plans/020-every-herd-db-write-is-kept-in-a-change-log.md) | Every write to herd.db is kept in an append-only change log; a copy rebuilt from the log equals herd.db | written |
| [021](../../plans/021-the-herd-runs-without-feishu.md) | The Herd runs without Feishu; the pet is AgentHerd's own channel; Feishu is one more entry when bound | written |
| [022](../../plans/022-the-host-has-a-herder-part-and-a-workstation-part.md) | Inside one process, the host has a Herder part and a workstation part with one typed interface between them | written |

### Phase 1: computers through the server (needs all of phase 0)

| Step | Outcome | Needs |
| --- | --- | --- |
| P1-a | Sync server and pairing: device keys, herd key, QR pairing with a check code, revoke, encrypted relay of messages, store and forward | Q1, Q9 |
| P1-b | Log sync: devices exchange `change_log` entries through the server, catch up after being off, one writer per row | 020, P1-a |
| P1-c | A second computer is a workstation: 022's interface carried over the server; the Herder picks the computer (D13) | 022, P1-a, Q5 |
| P1-d | Turn lock and duty lease: any computer runs a Herder turn; one online computer holds background duties | P1-b |
| P1-e | Device-aware messages and ringing (D10, D11) | 021, P1-a |

### Phase 2: the phone

| Step | Outcome | Needs |
| --- | --- | --- |
| P2-a | Android app, first version, as an entry: chat with the Herder, cards, tasks and a task's conversation, pairing, settings, notifications through a foreground service under D11 | 021, P1-a, Q2 |
| P2-b | The phone runs a Herder turn: with every computer off, the owner still dispatches work | P1-d, Q2, Q3 |
| P2-c | Phone actions, system capabilities: the phone is a workstation for alarm, calendar, navigation, notifications, clipboard, share and similar, through system intents | P2-a |

### Phase 3: later

- Screen actions on the phone (LendHand hands mode: accessibility reads and taps, safety gate on the
  phone, the thinking in the Herder turn).
- iOS, with blind push: the push carries only a count and a random token; content comes over the
  encrypted connection (ds-harness-remote's pattern).
- Log compaction, and real deletion of a memory.
- Spaces: separate Herders that share nothing (工作 / 个人).
- Approvals signed by the answering device.
- Optional, if wanted before P2-b (Q4): the phone starts a task on a chosen computer directly,
  without a Herder turn (Happy's model).

## Open questions

| # | Question | Blocks |
| --- | --- | --- |
| Q1 | Which server: share LendHand's (Aliyun 8.130.31.33, Node, systemd) or a new one? What runs there (Node, like the relay)? Can owners run their own? | P1-a |
| Q2 | Phone app stack. P2-b wants the TypeScript Herder on the phone: React Native / Expo, or an embedded JS engine or Node (dsh-go embeds Node), versus Kotlin native reusing LendHand's `android/core` and a second Herder implementation. The phone also needs SQLite with the session extension to apply changesets (not checked for any mobile SQLite library). | P2-a, P2-b |
| Q3 | Is the Herder's model key on the phone and on every computer, encrypted, acceptable? | P2-b, P1-d |
| Q4 | Do we want the interim "phone starts a task directly" before P2-b? | — |
| Q5 | Confirm D13 for a project on several computers. | P1-c |
| Q6 | Log growth and real deletion of memories: when, and how (new base, truncate)? | phase 3 |
| Q7 | Does opening the chat panel count as input for D11? | P1-e |
| Q8 | With Feishu bound: the Feishu connection is a background duty of one computer (D3). Confirm. | P1-d |
| Q9 | Encryption design: herd key and device keys as proposed in D6; key change on revoke. | P1-a |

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
- **Phone-use agents** (Open-AutoGLM, mobilerun, Mobile-Agent): the model never runs on the phone;
  mobilerun's Portal app dials out to its controller; the model marks sensitive taps for a human
  confirmation; fixed tasks are better done through intents and deep links than by tapping.

## Proposed glossary terms

Add to `docs/spec/glossary.md` with the first ADR of this work. **Relay** and "worker" are taken.

| Term | Meaning | Do not use |
| --- | --- | --- |
| **Entry** | A place where the owner talks to the Herder: the phone app, a computer's pet or app, Feishu | surface, client |
| **Workstation** | A device where work runs: code tasks on a computer, phone actions on the phone | worker, node |
| **Herder state** | The Herder's conversation, folds, memory, tasks and cards; one copy per device, kept in step by the change log | |
| **Change log** | The append-only list of changesets that rebuilds and syncs the Herder state | journal, WAL |
| **Turn lock** | The server's grant that lets one device run the next Herder turn | |
| **Duty lease** | The server's grant that makes one online computer run background duties | |
| **Sync server** | The server that relays between paired devices, keeps the encrypted log and hands out the lock and the lease | relay, hub, cloud |
| **Paired device** | A device of the herd with its own key | |
| **Phone action** | Work the phone does for the Herder: a system capability, later a screen action | |

## Docs to update as the plans land

- ADRs, one per group of decisions: the app channel (changes 0005, 0012, 0070); one Herder on every
  device with a replicated log (D1–D3, D14); the sync server and encryption (D5–D7); ringing (D11);
  choosing a computer (D13).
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
  `sqlite_sequence` counters can differ on a rebuilt copy (ADR 0126, Consequences).
