# @nredd/pi-todo

[![npm version](https://img.shields.io/npm/v/@nredd/pi-todo.svg)](https://www.npmjs.com/package/@nredd/pi-todo)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Declarative step checklist extension for stock [Pi Agent](https://github.com/badlogic/pi-mono) (`1.10.0`). Registers the `update_steps` tool, `/steps` (and `/todos` alias) commands, approved-plan seeding, session replay, and the versioned `pi.events` snapshot API consumed by the unified `belowEditor` Fleet/Tasks deck.

## Install

```sh
pi install npm:@nredd/pi-todo
```

No runtime dependencies outside stock Pi peers (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox`).

## Tool: `update_steps`

Replaces the active ordered step checklist in one call (`[]` clears active steps).

```ts
update_steps({
	steps: [
		{ title: "Inspect module", status: "done" },
		{ title: "Implement change", status: "in_progress" },
		{ title: "Run tests", status: "pending" },
	],
});
```

- **Statuses**: `"pending" | "in_progress" | "done" | "skipped" | "failed"`.
- **Bounds**: up to `12` steps; trimmed `title` must be non-blank and at most `120` characters.
- **Ergonomics**: use for 3--12 step tasks, skip for 1--2 step asks or open exploration, call in parallel with the first real tool call of a step, and mark all steps terminal before the final reply.
- **Rendering**: collapsed 1-line summary (`✓ <done> · ● <in_progress> [done/total]`); expanded view shows the full ordered checklist.

## Commands

- `/steps` (alias `/todos`): in interactive mode, emits `pi-harness:ui:v1:open` (`{ version: 1, sessionId, target: "steps", handled }`) so an attached UI can open its Steps view; tries the transient inspector if unclaimed, then opens the checklist in Pi's editor if the TUI inspector is unavailable. RPC keeps its notification fallback. In headless print/JSON modes, writes `Steps command requires an interactive session.` as one line to stderr.

## Persistence & Replay

- Persists each change as a `pi-steps-state` (`version: 1`) custom session entry.
- Read-only replay fallback for legacy `rpiv-todo-state` entries in resumed sessions (`completed -> done`, `deferred -> skipped`, `deleted` filtered out) so older sessions resume without errors.

## Event Bus Contract (`pi.events`)

- Emit `pi-harness:steps:v1:changed` with `StepsSnapshot` (`{ version: 1, sessionId, steps, updatedAt }`) on every state change, session start/resume/tree/compaction replay, and plan seeding.
- Answer `pi-harness:steps:v1:query` (`{ version: 1, sessionId?, reply }`) synchronously.
- Listen to `pi-plan-mode:plan-approved` (`{ version: 1, planId, plan, sessionId }`): extracts up to 12 concise step titles (skipping context sections such as Summary, Risks, Assumptions, and Re-plan if), deduplicates by `planId`, seeds as `pending`, persists `pi-steps-state`, and emits `pi-harness:steps:v1:changed`.
- Query `pi-harness:tasks:v1:query` (`{ version: 1, sessionId?, reply }`) before emitting a settle reminder; safe when zero listeners reply.
- Emit `pi-harness:ui:v1:open` (`{ version: 1, sessionId, target: "steps", handled }`) from `/steps` and `/todos` in interactive mode before trying `pi-harness:inspector:v1:open` and falling back to `ctx.ui.notify`.

## Compaction & Settle Reminders

- **Post-compaction**: on the first non-Plan request after a compaction, also one that `session-kit` puts in at a turn boundary without a `session_compact`, if any `pending` or `in_progress` steps exist, appends one ephemeral hidden context reminder listing the current checklist. Skips injection when the latest `compaction` entry on the branch already embeds `<orchestration_state>` with a `Steps:` section.
- **Settle**: when a run settles outside Plan Mode with `in_progress` steps, zero running subagents (`subagents:started`/`completed`/`failed`), and zero running external tasks, emits at most one continuation reminder per user prompt.

## Development

```sh
make -C packages/todo check
npx biome check packages/todo
npx tsc -p packages/todo/tsconfig.json --noEmit
```
