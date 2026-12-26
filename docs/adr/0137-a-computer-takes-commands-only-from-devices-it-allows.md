# ADR 0137: A computer takes commands only from devices it allows, and runs each at most once

- Status: Proposed
- Date: 2026-12-24
- Related: [Tasks from the phone](../design/2026-12-24-tasks-from-the-phone.md),
  [0130](0130-each-device-has-its-own-herder.md),
  [0132](0132-devices-pair-by-link-and-compared-digits.md),
  [0136](0136-the-herder-checks-a-result-before-telling-it.md),
  [issue #320](https://github.com/zszz3/AgentHerd/issues/320)

## Context

ADR 0130 lets other devices send commands to a task's home: start, prompt, stop, end, answer an
approval. It says each runs once, but not how, nor who may send them.

- Paired devices only see each other's name and presence so far. Commands let a device have code run
  on the computer. Owners who paired earlier did not agree to that.
- The connection notes a message's id before anything is done with it. A crash in between loses the
  message.
- A computer can be off for hours. An old command may arrive when it no longer fits.
- A device drops a message kind it does not know, without a word.

## Decision

1. **Each computer has a switch per device** for giving work and answering approvals. It is changed
   only on that computer. Devices paired before this version start with it off. While it is off, the
   computer sends that device nothing about tasks.
2. **Devices say what they can do.** No command goes to a device that did not say it takes them.
3. **At most once.** The computer saves a command with the note of its message, then acts. The same id
   gets the saved answer. A command the app stopped in is not run again: the owner is told that it is
   unsure.
4. **The home decides whether a command still fits.** A start or prompt has a time limit of 24 hours. A
   stop or end names the turn the owner saw. An answer to an approval names the text the owner saw.
   What no longer fits is refused with a reason.
5. **A command grants nothing.** The guard list, rules and approvals of the computer apply. A task from
   another device starts with no step allowed. Approvals that need a chat channel cannot be allowed
   from a device.
6. **A command names folders by ids the computer gave out**, never by a path.
7. **The home sends the whole state of a task**, numbered, not its changes.
8. **The home's Herder checks and tells the result**, and the home names the one device that rings.
   This changes D11 of the design, where the Herder of the ringing device tells it.

## Alternatives

- **Every paired device may send commands.** One step less for the owner, but an update would give
  devices paired earlier the power to run code.
- **At least once: run again after a crash.** Nothing is left unsure, but the same work can start
  twice.
- **The ringing device's Herder tells the result.** Its own words fit its conversation. It would need
  the task's prompts and steps for the check of ADR 0136, and a model turn on a locked phone.
- **Signed approvals for everything now.** Sensitive approvals need them and get their own review
  ([issue #321](https://github.com/zszz3/AgentHerd/issues/321)).

## Consequences

- The owner turns a switch on for a phone that is already paired.
- A stolen, unlocked phone that is allowed can start tasks and allow ordinary steps until the owner
  removes it.
- After a crash at the wrong moment the owner has to look whether the work was done.
- A task from the phone asks before each push or message, also when the owner named it.
