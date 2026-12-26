# ADR 0136: The Herder checks a task's result against the owner's words, and sends back what is missing

- Status: Accepted (by the maintainer, 2026-12-24, issue #310)
- Date: 2026-12-24
- Amends: [ADR 0053](0053-the-herder-tells-task-results.md) (decision 4: a voice turn changes
  nothing)
- Related: [ADR 0112](0112-zcode-the-owners-own-account-behind-zcode-acp.md),
  [ADR 0108](0108-documents-the-owner-reads.md),
  [#310](https://github.com/zszz3/AgentHerd/issues/310)

## Context

The owner asks: 「修好登录 401，跑一下测试，然后提 PR」. The agent changes the code, runs no test,
opens no pull request and replies 「已修好」. The Herder told the owner just that, and the owner
believed all three were done. The report prompt asked the Herder to keep the facts as the agent
gave them, and gave it nothing to compare them with.

How others do it (read 2026-12-24):

| Product | How a result is checked |
| --- | --- |
| OpenBot | After a turn, a cheaper model compares the request, the tool steps and the answer, and the work goes on by itself while something is missing, up to 30 times. Its changelog names two faults: it pushed agents to change things the user had told them to leave alone, and "search all sources" never ended |
| MiniMax Bunny | The main agent opens the deliverable itself; when an error would be costly, a second task examines it without the first one's account |
| Qwen Code | One line in the agent tool: treat the output as evidence and verify before relaying |

The maintainer's choice: when something the owner asked for is missing, the Herder has it done
without asking the owner again (2026-12-24).

## Decision

1. **A delegated task's result is compared with the owner's words before it is told.** The voice
   request carries `check`: the owner's and the Herder's words to the task, from its saved
   prompts, the steps it ran (the latest 40, one short line each), and the steps the owner refused
   or left unanswered since their last words to it. It is the same turn that
   tells the result, not a second model. A task the owner started without the Herder, a turn its
   pull request woke, and a result that is not `done` are not checked.
2. **Words others wrote are never the owner's.** GitHub news and AgentHerd's own prompts sit in
   the same saved conversation. Code leaves them out by their labels, so a comment on a pull
   request cannot become something the owner "asked for".
3. **What is missing goes back to the task.** In that turn, and only for that task, the Herder
   may call `session_prompt` once. AgentHerd keeps the text and sends it when the turn ends,
   labeled as the Herder's. Every other tool stays as closed as ADR 0053 made it.
4. **Twice at most, counted by code.** Then the owner is told what is still missing. A new request
   starts a new count. A task that ended its turn without a word is asked for its result first, by
   a fixed prompt; this counts as one of the two.
5. **Only what the owner asked for.** The prompt lists what is never missing: what they said to
   leave alone, what they did not ask for, more polish or sources, a step that waits for them or
   that they refused. What they refused comes from AgentHerd's own records: judging by the agent's
   words alone, a light model had a refused push tried again in 6 of 20 runs.
6. **The owner hears nothing in between and loses nothing.** The board says what the task makes up
   for. The replies so far are kept (`untold`) and go out with the next report. They also go out
   when the task ends, is stopped or moves into a relay, or when the Herder fails.
7. **The owner's newer words go first.** If they wrote to the task while its result was checked,
   nothing is sent back; the next result is checked against all their words.
8. **No approval comes from it.** The text is labeled as not from the owner and adds no allowed
   step: a push the owner did not allow still waits for their card. A task on the owner's own
   account (ZCode, Qwen Code, Oh My Pi) goes on only from the owner's message, so the Herder only
   tells what is missing.

## Alternatives

- **Ask the owner whether to make up for it.** They asked for it once already; the maintainer
  turned it down.
- **Check in code** (do the named files exist, did a test command run). Agents name their steps in
  their own ways, and research leaves no files. Such rules would call right results wrong.
- **A second task that examines the result.** More exact, slower and paid each time. It can come
  later for results where an error is costly.
- **Ask for "what done looks like" when work starts.** The owner's words already say it, and they
  go to the agent unchanged ([ADR 0019](0019-relay-verbatim-board-and-reports.md)).

## Consequences

- The check trusts what the agent wrote. The steps show that a test command ran, not that the tests
  passed: agents report "completed" for a command that failed.
- A report's prompt grows by the owner's words and up to 40 short lines.
- A result that goes back reaches the owner later, by the time the task needs for it.
- A light model can still miss something: it then asks the owner whether to go on, as before, or
  says it will have it done without sending it. The limit of two keeps a wrong send-back cheap.
- The count and the kept replies are in memory. After a restart the task is one of the cut-off ones
  the owner is asked about; its replies are in its conversation.
