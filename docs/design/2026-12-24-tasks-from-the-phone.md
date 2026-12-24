# Tasks from the phone: give work to a computer, follow it, approve it

- Status: Proposed on 2026-12-24 for [issue #320](https://github.com/zszz3/AgentHerd/issues/320).
  Nothing here is built. Code starts after the issue is approved.
- Related: the master document
  [A Herder on every device](2026-12-18-one-herder-many-devices-design.md) (D3, D9, D11, D13, D16),
  ADR [0130](../adr/0130-each-device-has-its-own-herder.md),
  [0132](../adr/0132-devices-pair-by-link-and-compared-digits.md),
  [0136](../adr/0136-the-herder-checks-a-result-before-telling-it.md),
  [0137](../adr/0137-a-computer-takes-commands-only-from-devices-it-allows.md) (proposed with this page).
- The phone app is [PokeBuddy](https://github.com/Blue-Berrys/PokeBuddy). Its side is in §Phone.

## Goal

The owner says on the phone 「让公司电脑修一下 shop-api 的 401」. That computer starts the task. The
phone shows which computer has it, how it goes and what waits for approval. The owner can add to it,
stop it, end it and answer ordinary approvals.

The first version has one phone and one computer. The messages name devices, so more computers need
no second protocol. A computer that allows no device behaves as it does today.

**Not here:** sensitive approvals ([issue #321](https://github.com/zszz3/AgentHerd/issues/321)),
shared memory and moving old memory to project ids (P1-e), tasks from one computer to another,
pictures and files with a command.

## What the code does today

Read at `2dae817`. These facts shape the design.

| Fact | Where | What follows |
| --- | --- | --- |
| A device drops a message kind it does not know, and says nothing | `#onMessage` in `packages/devices/src/devices.ts` | Devices say what they can do before anyone sends a command (§1) |
| The id of a message is noted before anything is done with it | same place | A crash in between would lose a command. Commands are saved in that transaction (§3) |
| The server sends what waited without marking the end | `#pump` in `packages/sync-server/src/core.ts` | A cancel can arrive just after the start it cancels (§3) |
| `startTask` makes the task id itself; the Herder's tool picks the agent and model | `packages/core/src/task-runner.ts`, `session_start` in `packages/herder/src/tools.ts` | The choice moves to a function both paths call (§4) |
| A prompt from the owner takes the latest pet or Feishu message as the one it answers | `takeOwnerMessage` in `packages/core/src/task-runner.ts` | A command needs its own origin (§4) |
| An approval marked `channelApproval` is allowed only from a chat channel | `decideMany` in `packages/core/src/inbox.ts` | A device is a new source and cannot allow these (§6) |
| Open approvals live in memory | `packages/core/src/inbox.ts` | The home sends what is open now, never "one more opened" (§5) |
| herd.db is copied before each schema upgrade; an older app refuses a newer schema | `packages/core/src/store.ts` | Going back to an older app needs that copy (§8) |

## How the devices connect

This part is built (plans 023 and 024). This page adds messages on top; the connection and the server
stay as they are.

```
Phone ── encrypted WebSocket ──▶ the owner's sync server ◀── encrypted WebSocket ── Computer ── ACP ──▶ agents
```

- **Both sides call out.** Nothing listens on the phone or the computer, and they never connect to
  each other directly. When the connection breaks, each tries again
  ([spec 02](../spec/02-architecture.md) §8).
- **Pairing** is a one-time link and six digits the owner compares
  ([ADR 0132](../adr/0132-devices-pair-by-link-and-compared-digits.md)).
- **The server cannot read a message.** It sees device ids, sizes and times
  ([spec 06](../spec/06-security.md)).
- **A message for a device that is off** stays with the sender until the server has it. The server then
  keeps it, encrypted, until that device has it, for 30 days at most. The 24 hours of a command (§2)
  are shorter and are checked by the computer.

**Where the server runs.** The owner chooses
([ADR 0131](../adr/0131-the-owner-chooses-the-sync-server.md)); the project runs none.

| Place | Works for | State |
| --- | --- | --- |
| A small cloud server of the owner, always on | At home and outside. **Recommended for this feature** | Built; [how to set it up](../../packages/sync-server/README.md). It needs a public IP address and one open port, no domain name. Not tried with the phone yet |
| The owner's own computer | The same local network. With that computer off, a command waits on the phone | Paired and showed presence this way on 2026-12-23, with the Android emulator |
| The owner's Cloudflare account | Owners without a server | The program runs on Cloudflare's local runtime; there is no way to install it yet. Reaching it from mainland China is not measured |

The load is small: the server passes on and stores messages, and runs no model and no task. A herd has
at most 16 devices and 200 MB of waiting messages. This is read from the limits in the code, not from a
load test.

**Limits today.**

- In the background the phone app went offline within about 30 s (emulator, 2026-12-23). §Phone has the
  lasting connection meant to solve this; it needs a test on real phones.
- Moving to another server needs no new pairing by design, but 「换服务器」 is not built (plan 024).

**Why not A2A.** It is made for agents of different owners that find each other and hand over work. Here
both ends belong to one owner and need shared state and exact commands. Pairing, messages for a phone
that is off, and signed approvals would still be ours to build.

## Design

### 1. What a device can do, and what it may do

These are two things, and both must hold.

- **Can.** `about` gets two fields: `can: ["tasks/1"]` and `type: "computer" | "phone"`. An older
  app leaves them out. The phone then says 「这台电脑的 AgentHerd 需要更新」 and sends nothing.
- **May.** Each computer has a switch per paired device, 「可以派任务和批准」. It is kept on that
  computer and changed only there, through the local API. No message changes it.
  - Devices paired before this version start with it off: the owner paired them only to see who is
    online.
  - Confirming a new pairing shows the switch, on for a phone. The owner sees it before saying yes.

While it is off, the computer sends that device no task and refuses each of its commands with
`not-allowed`.

### 2. Messages

They travel in the envelope of ADR 0132: signed, encrypted, kept by the server for a device that is
off. Task messages are always sealed to one device, not to the herd, because other devices may not be
allowed to read them.

| Kind | From → to | Content |
| --- | --- | --- |
| `task.command` | device → home | `id`, `type`, `at`, `until?` and the fields below |
| `task.answer` | home → device | the command's `id`, `state`, `why?`, `task?` |
| `task.state` | home → device | one task as it is now (§5) |
| `task.projects` | home → device | the projects of that computer (§7) |
| `task.wanted` | device → home | asks for all of the above again |
| `owner.here` | device → devices | the owner's last message or press was here (§6) |

Commands:

| `type` | Fields | Waits for the computer |
| --- | --- | --- |
| `start` | `folder`, `words`, `title`, `context?`, `agent?`, `replaces?` | 24 hours |
| `prompt` | `task`, `words`, `replaces?` | 24 hours |
| `stop` | `task`, `turn` | until it is back |
| `end` | `task`, `turn` | until it is back |
| `approve` | `task`, `item`, `shown`, `action`: allow, deny or skip | as long as the approval is open |
| `cancel` | `command` | until it is back |
| `find` | `name` | not at all: only while it is online |

- `words` are the owner's own, unchanged. `context` is what the phone's Herder adds, and the agent
  sees it labeled as not from the owner.
- Every message is checked against a strict shape. An unknown field, type or a text that is too long
  is refused, not guessed.
- Limits: `words` and `context` 8,000 characters each, a report 4,000, an approval's text as on a card
  today. All fit in the server's 256 KB.
- No message carries a path to use. `folder` is an id the computer gave out.

### 3. A command runs once, or the owner is told

The computer saves a command in the transaction that notes its message. Only then does it act.

```
saved → running → done | refused
          └─ the app stopped here → unsure
```

- The same `id` again gets the saved answer and does nothing. So the phone may send a command again
  when the computer is online and no answer came.
- After a restart, `saved` commands run. A `running` one does not run again:
  - a `start` whose task exists is `done`;
  - anything else is `unsure`, and the phone says 「电脑中途停了，不确定做没做」.
- `until` is checked by the computer, when it is about to act. Late is `refused: late`.
- After connecting, the computer waits until no message has come for 2 s before it runs commands.
  A `cancel` that waited with its `start` then wins.
- A `cancel` that comes too late is answered with the task that started. The phone offers 「停止」.
- **Sending again after 24 hours** makes a new command with `replaces`: the old id. If the old one ran
  after all, the computer refuses the new one and names the task. So a late answer never becomes two
  tasks.
- `stop` and `end` name the `turn` the owner saw. If the task has begun a newer turn, the computer
  refuses with `went-on`, and the phone asks 「任务又继续了，还要停吗？」. An old stop never ends new work.
- Removing a device, or turning its switch off, refuses its commands that have not run. Tasks it
  already started go on, and the owner can stop them on the computer.

A phone's clock decides `until`. A command whose `at` is more than 5 minutes ahead of the computer's
clock is refused as `clock`.

### 4. Starting a task on the computer

1. Check the switch, the shape, `until`, and that `folder` is known and still exists.
2. Pick the agent and model with the code `session_start` uses today, moved to a shared function.
   No Herder turn runs for it on the computer.
3. Call the same `TaskRunner.startTask`. Task copies, guard list, rules and approvals are the ones
   of any task.
4. Answer `done` with the task's id.

Rules of a task that came from a device:

- **It starts with no step allowed.** A push, pull request or message leaving the computer asks, also
  when the owner's words name it. The computer cannot check how the phone read those words, and
  permission does not travel (D15).
- **Agents that run on the owner's own account and need the owner's message** (`requiresOwnerRequest`:
  ZCode, Qwen Code, Oh My Pi) are refused with `only-here`. The phone says to start them on the
  computer.
- `PromptFrom` gets the value `device`. It counts as the owner's words for the result check, and does
  not take the latest pet or Feishu message as its own. Every place that compares `PromptFrom` is
  gone through.

### 5. What the phone sees

`task.state` is the whole of what is shared about one task. It replaces the one before.

| Field | |
| --- | --- |
| `task`, `rev`, `turn` | id, number of the update, number of the turn |
| `title`, `project`, `agent`, `stage` | as on the board |
| `words`, `from` | the owner's words that started it, and on which device |
| `report`, `at` | latest report or event |
| `ended?` | when and why |
| `waits` | its open approvals: `item`, `shown`, title, text, risk, reason, `until`, `where` |

- All tasks of the computer are shared, not only those the phone started (D3).
- Not shared: the conversation with the agent, diffs, terminal output, paths outside an approval's own
  text. Everything passes the redaction step first.
- `rev` is the larger of the last one plus one and the time in ms. A device ignores a smaller one. A
  restored copy of herd.db therefore does not fall behind.
- A changed stage or approval is sent at once. Other changes go out at most every 2 s per task, and a
  newer state replaces one the server has not been given yet.
- `task.wanted` is answered with the open tasks and those ended in the last 7 days, 50 at most, and
  the list of their ids. The phone drops what is not on it. It asks after pairing, after the switch
  goes on, and when the server reports a gap.
- With the computer off, the phone shows the last state with its time, never as current.

### 6. Approvals, results and which device rings

**Approvals.**

- `Inbox` gets a third source, `device`. It may answer one shown item at a time. There is no
  「全部同意」 and no answer by text from a device.
- `shown` is a hash of what the phone displayed. When the item changed since, nothing is decided and
  the phone shows the new text.
- An item with `channelApproval`, or an exact approval, has `where`: the phone says where to approve
  it. The phone may deny or skip the first kind. #321 changes this later.
- A mailbox script's approval also has `where`, and stays on the computer: spec 06 says its local card
  cannot be approved remotely. `Inbox` cannot tell these cards from others today, so they get a mark
  when they are made. Step 4 also says in spec 06 that other cards may be answered by an allowed
  device.
- The first valid answer counts. The others close, because `waits` no longer has the item.
- The time limit is the computer's. No answer is still a no.
- The decision keeps `source: "human"`. The audit log names the device.
- On the phone only a press on the card sends `approve`. The phone's Herder has no tool for it.

**Results.** The computer's Herder checks a result against the owner's words and tells it, as in
ADR 0136, also for a task from the phone. The phone shows that text as it is.

- Why: the check needs the task's prompts and steps, which stay on the computer (§5). It also works
  with the phone locked, and costs one model turn instead of two.
- This changes D11, where the Herder of the ringing device tells the result. See §Questions.

**Ringing.** The home decides, so two devices never both think it is their turn. It adds `ring` to a
state that needs attention:

1. the device of the owner's last message or press, when it is online;
2. otherwise a phone that is online, the last one used;
3. otherwise the computer itself.

`owner.here` is sent only when the owner moves to another device, not on every message. Opening a
page does not count (answers Q7 of the master document). A phone that gets `ring` late rings only when
the approval is still open.

### 7. Projects

D16 stays the goal. This step builds the part tasks need.

- Two tables: a project (random id, name, hash of the Git remote, first commit) and its folders on
  this computer (id, path, last used).
- A folder gets its project when a task first runs in it. Folders of saved tasks get theirs at the
  first start.
- Same remote, or same first commit when one side has no remote: same project. The remote loses its
  user name and password first, and ssh and https forms count as one. A folder inside a repository
  belongs to the repository's project.
- The same name alone never joins two. The question to the owner in D16 comes with shared memory: until
  then two entries cost nothing but a choice.
- **Memory is not touched.** Its scopes stay folders until P1-e.
- `task.projects` lists id, name, hash and first commit, and for each folder an id and a short label
  (the last two parts of its path).

How the phone picks (D13):

| The owner's words fit | The phone |
| --- | --- |
| one folder on one computer | sends it, and shows where |
| several folders or computers | asks; an offline one is listed as offline, never replaced |
| no known project, computer online | sends `find`; the computer looks as `project_find` does and offers up to 3; the owner picks |
| no known project, computer off | says that the first task of a project needs the computer online |

Two computers give one repository two ids for now. The phone sees the same hash and asks which
computer. Joining the ids is part of tasks between computers.

### 8. Storage on the computer

New tables only; no existing table or row changes. The schema number is the next free one when this is
merged (pull request #309 also adds one).

| Table | Content |
| --- | --- |
| `projects`, `project_folders` | §7 |
| `device_rights` | the switch, and what the device said it can do |
| `device_commands` | commands with their state and answer; kept 40 days, like message ids |
| `task_links` | per task: project, device it came from, command, owner's words, `turn`, `rev` |

herd.db is copied before the upgrade, as always. Going back to an older app means restoring that
copy, and what happened since is lost.

### 9. Where the code goes

| Part | Place |
| --- | --- |
| Message shapes, limits, `can` | `packages/devices`; PokeBuddy uses the same code from a pinned commit |
| A hook for kinds `Devices` does not handle itself, called in its transaction | `packages/devices/src/devices.ts` |
| Commands, states, projects, tables | `packages/core`, without Electron or a socket |
| Choosing agent and model | moved out of `packages/herder/src/tools.ts`, used by both paths |
| Wiring, the switch in the local API | `packages/host` |
| The switch in 「设备」 and at pairing; 「来自手机」 on a task | `apps/desktop` |

`packages/protocol` does not change.

## Phone

Built in PokeBuddy, with its own plan there.

- **Who does the work.**
  - The owner names a computer or says 「让电脑……」: the computer.
  - Alarms, calendar, reminders, records, looking things up: the phone.
  - Changing code, running commands, files on a computer: the phone asks once 「交给公司电脑做？」 and
    sends after a press.
- **After sending** the chat shows the computer and one of 等电脑上线, 已开始, 已拒绝, 不确定, with
  取消 or 停止.
- **Staying connected.** A foreground service with a lasting notification, on after pairing. The
  owner can limit it to the time a task runs. Android may still cut the network or stop the app;
  it connects again and catches up. After a forced stop the owner has to open the app.
- Commands and task states are kept in the phone's own database.

## Safety

| Risk | What holds |
| --- | --- |
| A stolen, unlocked phone starts tasks and allows ordinary steps | The owner removes it or turns its switch off on a computer. Guard list, rules and sensitive approvals still stop at the owner. **This risk stays**: a phone that may give work can have code run on the computer |
| An update gives devices paired earlier new power | Their switch starts off |
| The server repeats, holds back or reorders | Ids run once, `until` and `turn` are checked by the home, the signature covers the content |
| The phone's Herder, or text it read, approves something | It has no tool for it; only a press sends `approve` |
| A command points at a private folder | Only ids of folders the computer listed or found are accepted |
| A mistake in this code | Refused or unsure, and the owner is told; never allowed |

## Steps

Each is a pull request with its spec pages, tests and plan. Plans are written when this page is
agreed.

| Step | Outcome | Seen by the owner |
| --- | --- | --- |
| 1 | Projects have ids (§7) | nothing |
| 2 | A computer shares its tasks with a device it allows (§1, §2, §5) | the switch |
| 3 | A computer takes commands (§3, §4) | 「来自手机」 on a task |
| 4 | Approvals from a device, and ringing (§6) | cards close on both sides |
| 5 | PokeBuddy: tasks, commands, approvals, lasting connection | the feature |

Steps 1–4 are tested with a second `Devices` in the test as the phone, without PokeBuddy.

E2E scenarios to add to spec 07:

| ID | Scenario |
| --- | --- |
| E2E-TASKS-OFF | With no device, or the switch off: nothing about tasks is sent, commands are refused, and tasks run as before |
| E2E-TASKS-START | A device starts a task; it runs once, also when the command comes twice or the host stops at each step |
| E2E-TASKS-LATE | A command after 24 hours, a cancel that waited with its start, and a second try after a lost answer never make an unwanted task |
| E2E-TASKS-STOP | A stop for an earlier turn does not touch the newer one |
| E2E-TASKS-APPROVE | One answer closes the card everywhere; a changed, closed, late or channel-only item is not allowed |
| E2E-TASKS-RETURN | A device that was off gets the current state; a removed one gets nothing and can do nothing |
| E2E-TASKS-OLD | An older app on either side: the owner is told to update, and no command is lost silently |

Before a release: a real phone and a real computer over a real network, the phone locked for hours, and
at least one of the Xiaomi, Huawei or vivo systems.

## Questions

For the maintainer of AgentHerd. The first column is what this page proposes.

| # | Proposal | Otherwise |
| --- | --- | --- |
| 1 | A switch per device, off for those paired earlier (§1) | Every paired device may give work, as D3 reads |
| 2 | The computer's Herder tells the result of a task from the phone (§6) | D11 as written: the phone's Herder tells it, and then nobody does the check of ADR 0136 or the steps have to be sent |
| 3 | A task from the phone starts with no step allowed (§4) | The computer reads the owner's words for allowed steps, as `session_start` does |
| 4 | Blue-Berrys builds the project ids needed here (§7); moving memory stays with P1-e | zszz3 builds P1-b first, as said in #294 |
| 5 | A phone and one computer first, then two computers | The order of the roadmap |

## Rejected

| Option | Why not |
| --- | --- |
| Send the owner's words to the computer's Herder | A second model turn that can retell them wrongly. ADR 0130 has commands instead |
| Send changes to a task instead of its whole state | One lost change leaves the phone wrong. The state is a few KB |
| Take commands straight from the message handler, without a table | A crash between the note and the action loses the command without a word |
| Run an unfinished command again after a restart | It could start the same work twice |
| Name a folder by its path | A device could then point an agent anywhere on the computer |
| Let the phone read the agent's whole conversation | More to send and more to lose with the phone. It can come later |
