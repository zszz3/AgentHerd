# Plan 026: A computer tells the devices the owner allows about its tasks

## Status

- Milestone: M3
- Size: M
- Risk: MEDIUM (task texts leave the computer, encrypted, for devices the owner allowed)
- Depends on: 024, 025
- Planned at: `3cdffbc`, 2026-12-25

## Why this matters

The owner wants to see on the phone what the computer is doing
([issue #320](https://github.com/zszz3/AgentHerd/issues/320)). This is step 2 of that issue. Giving
work from the phone is step 3.

## Current state

Paired devices know each other's name, system and presence. No message carries a task.

## Scope

**In scope:** what a device says it is and understands, the owner's switch per device, the messages
`task.state`, `task.list`, `task.projects` and `task.wanted`, and the switch in the app.

**Out of scope:** work and answers from another device (step 3, issue #321), the phone app.

## Steps

1. `packages/devices`: messages of other parts, abilities, and `about` to each new device.
   **Verify:** `pnpm exec vitest run packages/devices` → passes.
2. `packages/core`: the tables `device_rights` and `task_links` (schema 28) and `SharedTasks`.
   **Verify:** E2E-TASKS-RETURN passes.
3. `packages/host` and the desktop app: `allowDeviceTasks`, the switch when pairing (on for a phone, off
   for a computer) and in 设备. **Verify:** `packages/host/test/devices.e2e.test.ts` passes; look at both
   dialogs in the browser preview.

## Done criteria

- [x] All steps verified
- [x] Specs 02 and 06 and the E2E table updated
- [x] `plans/README.md` state updated

## STOP conditions

- A message would have to change the owner's switch.

## Maintenance notes

- Pull request #309 also adds a schema. The one merged later takes the next number.
- This computer does not say `tasks/1` itself until it can take work (step 3).
