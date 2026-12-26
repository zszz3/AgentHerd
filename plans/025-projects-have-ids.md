# Plan 025: Projects have ids, and each device keeps their folders

## Status

- Milestone: M3
- Size: S
- Risk: LOW
- Depends on: —
- Planned at: `b92ae67`, 2026-12-25

## Why this matters

A phone gives a computer work for a project ([issue #320](https://github.com/zszz3/AgentHerd/issues/320)).
It must name the project without a path. This is step 1 of that issue and the part of P1-b (D16 of
[the design](../docs/design/2026-12-18-one-herder-many-devices-design.md)) that tasks need.

## Current state

A task keeps the path of its folder in `workspace.project`. Memory scopes are folders. Nothing says that
two folders hold the same project.

## Scope

**In scope:** the tables `projects` and `project_folders` (schema 27), the rules that join folders, and
filling them when a task starts and for saved tasks.

**Out of scope:** memory scopes (P1-e), the question about projects with the same name (D16, rule 3),
messages to other devices, and anything the owner sees.

## Steps

1. `packages/core/src/projects.ts`: read a folder's remote address and first commit, find or make its
   project. **Verify:** `pnpm exec vitest run packages/core/test/projects.test.ts` → passes.
2. `TaskRunner` notes the folder of a new task; `Herd` notes those of saved tasks after its start and
   waits for that when it stops. **Verify:** E2E-PROJECT-IDS passes.

## Done criteria

- [x] Both steps verified
- [x] Spec 02, the E2E table and the glossary updated
- [x] `plans/README.md` state updated

## STOP conditions

- An existing row or table would have to change.

## Maintenance notes

- Pull request #309 also adds schema 27. The one merged second takes the next number.
- A shallow clone has no first commit here. It joins by its address only.
