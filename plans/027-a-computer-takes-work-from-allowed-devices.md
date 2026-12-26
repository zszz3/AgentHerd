# Plan 027: A computer takes work from the devices the owner allows

## Status

- Milestone: M3
- Size: M
- Risk: HIGH (a paired device can have an agent run on this computer)
- Depends on: 026
- Planned at: `af01725`, 2026-12-26

## Why this matters

The owner wants to give a computer work from the phone
([issue #320](https://github.com/zszz3/AgentHerd/issues/320)). This is step 3 of that issue
([design](../docs/design/2026-12-24-tasks-from-the-phone.md) §3 and §4).

## Current state

A computer tells an allowed device about its tasks and takes nothing from it.

## Scope

**In scope:** `task.command` with `start`, `prompt`, `stop`, `end`, `cancel` and `find`, `task.answer`,
and where a task came from, in its state and in the app.

**Out of scope:** approvals from a device and which device rings (step 4), sensitive approvals
(issue #321), the phone app.

## Steps

1. `packages/herder`: `chooseAgent` moves out of `session_start`.
   **Verify:** `pnpm exec vitest run packages/herder/test` → passes.
2. `packages/core`: the tables `device_commands` and `device_tasks` (schema 29), `DeviceCommands`, and
   `device` as a source of prompts. **Verify:** E2E-TASKS-START, -LATE and -STOP pass.
3. `packages/host` and the desktop app: connect it, say `tasks/1`, show 「来自…」 on a task.
   **Verify:** `packages/host/test/devices.e2e.test.ts` passes.

## Done criteria

- [x] All steps verified
- [x] Specs 02 and 06, the glossary and the E2E table updated
- [x] `plans/README.md` state updated

## STOP conditions

- A command would have to carry a path or an allowed step.

## Maintenance notes

- Pull request #309 also adds a schema. The one merged later takes the next number.
- `approve` is refused as `bad-command` until step 4.
