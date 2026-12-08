# 0114. The owner sets, per connection action, whether AgentHerd asks first

- Status: Accepted
- Date: 2026-12-08
- Changes: [0056](0056-leaving-the-mac-asks-and-questions-close.md) (a send the owner set to 不问
  no longer asks), [0103](0103-wecom-office-tools-use-the-task-gateway.md) and
  [0105](0105-dingtalk-office-tools-use-dws.md) (an office write the owner set to 不问 no longer
  needs a fresh confirmation), [0110](0110-one-tool-catalog-and-three-entry-tools.md) (the Herder
  does not call a read the owner set to 问我)
- Related: [0007](0007-tiered-decisions-fail-open-to-human.md),
  [0059](0059-feishu-news-and-notes.md),
  [0064](0064-permission-follows-the-work-and-intake-starts-on-trial.md)

## Context

What asks the owner was fixed in code. Reads ran, new 飞书 files ran, and anything that changes
or sends something for the owner asked (ADR 0056), with WeCom and DingTalk writes asking again on
their own card (ADR 0103, ADR 0105). The 飞书 drawer showed this as two lists, 不问你 and 先问你,
that the owner could read but not change.

The owner wants both directions:

- some reads matter to them, such as an agent going through their 飞书 chat history, and they
  want to be asked first;
- some sends are routine for them, such as a message to their own group, and they do not want a
  card each time.

Owner rules (command globs with allow or deny) cannot say this. They have no "ask" action, they
match command text the owner never sees, and an allow rule does not pass a step that leaves the
Mac (ADR 0056).

The same drawer asked the owner to scan again for an area the sign-in did not reach, such as
日历. Scanning again meant signing out of the shared lark-cli and signing in with AgentHerd's
twelve domains, which could drop scopes the owner had granted elsewhere.

## Decision

1. **Every connection lists its actions.** 飞书 lists each lark-cli area AgentHerd asks for, and
   any other area the sign-in reaches, with up to three actions: read, make a new file in the
   owner's space (where the rules treat that apart), and change or send. Direct calls to the open
   API (`lark-cli api`) are two more actions, read and write. Every other connection (小红书, 知乎,
   资讯, 自选股, 雪球, plugins, 企业微信, 钉钉, Composio apps) lists one action per tool it
   publishes now.
2. **Each action has two choices, 问我 and 不问.** The drawer keeps two lists, 直接做 (不问你) and
   先问你, and the owner moves an action from one to the other by clicking or dragging it. Each
   action starts in its standard list (what the rules above do); a moved one is marked, and
   「恢复默认」 puts them all back. Only differences are kept, in `herd.db` state
   `connection.actionChoices`, by key: `lark:<domain>:<read|create|write>` (Markdown and docx
   count as `docs`) or `app:<TOOL_SLUG>`. Picking the standard again forgets the choice.
3. **问我 asks in every mode.** A call that takes an action set to 问我 goes to the owner
   (risk medium, reason `you asked to be asked: <key>`), unless it is a step that leaves the Mac and
   the owner allowed that step for this task (`session_start` `allowed`, ADR 0056, ADR 0064). The
   Herder does not call such a tool itself; a task does, and the task's call asks.
4. **不问 lets the call run without a card** when every connection action in it is set to 不问
   and it does nothing else that leaves the Mac. This includes sends and WeCom and DingTalk
   writes. It still asks or stops:
   - in observe mode;
   - on a turn a pull request woke (ADR 0064);
   - when the owner's deny rule matches (deny wins);
   - when the guard list or the mass-delete check hits (they run first and only escalate);
   - when the command line also pushes, merges or sends in a way no action names, or cannot be
     read.
5. **Fail toward the owner (ADR 0007).** If the choices cannot be read, the pipeline asks. A
   stored record that is not a set of choices counts as unreadable. A command the parser cannot
   read that names lark-cli asks when any 飞书 action is set to 问我. The Herder treats unreadable
   choices as 问我.
6. **A missing 飞书 area gets its own 授权 button.** It runs
   `lark-cli auth login --no-wait --json --domain <area>` for that area only and shows the QR code.
   lark-cli adds the new scopes to the ones it holds, so nothing is signed out and areas granted
   before stay. Only `--domain` values lark-cli 1.0 accepts are passed. The ready drawer no longer
   offers 重新扫码; 退出登录 and then 连接 still start over.

## Alternatives

- **An "ask" action for owner rules.** Changes `packages/protocol`, every exporter and channel,
  and still matches command text instead of actions the owner can name. Rejected.
- **One switch per connection.** Too coarse: the owner asked for chat history to ask while new
  documents run.
- **Separate choices per mode.** Doubles the list for little gain. Observe mode keeps asking for
  everything, as the owner set it up to watch.
- **Scan again with every domain.** Signs the shared lark-cli out (the terminal and other tools
  with it) and can lose scopes AgentHerd does not ask for. Rejected for the 授权 button.

## Consequences

- A send the owner set to 不问 leaves the Mac without a card. The drawer says which cases still
  ask, and the task report lists it among the automatic decisions.
- The pipeline reads one small state value per decision. A read error costs a card, never a run.
- Tools a connection adds later show with their standard until the owner chooses.
- A key whose tool is gone stays in the record and does nothing.
- Tests: `packages/rules/test/outbound.test.ts` (`callActions`), `packages/core/test/pipeline.test.ts`,
  `packages/core/test/action-choices.test.ts`, `packages/herder/test/catalog-tools.test.ts`,
  `packages/host/test/connection-actions.test.ts`, `packages/host/test/feeds.test.ts`, and the
  drawer tests in `apps/desktop/test`.
