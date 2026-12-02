# Changelog

All notable changes to `@juicesharp/rpiv-todo` are documented here.

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning: [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.16.0] - 2026-12-02

- Move the extension and locales to `src/`, and tests to `tests/`. Upstream updates are manual ports; the manifest owns the new entry path.

### Changed

- First CI-attested release; no code change.
- Cover every branch of the extension on the primary and Bun signals, deleting fallbacks that no caller could reach; no behavior change ([#414](https://github.com/nredd/pi-harness/issues/414)).
- A todo with a running `session-kit` monitor started for it (`monitor_start` with `todo: <id>`) is reported at a settle as `waiting on a monitor, which wakes the parent` (info, shown once) instead of `held by the parent`, and falls back to the warning when the monitor stops or expires with the todo still `in_progress`. A linked monitor arms only its todo and the notice reads `armed: monitor for #<id>`; a monitor without a link now arms no todo (it used to arm the whole session, so an unrelated long monitor silenced every held todo and the held-work reminder), and `todo clear` drops links to cleared todos ([#522](https://github.com/nredd/pi-harness/issues/522))
- `renderCall` reads the fork-only `probe` render-context field structurally, so it compiles and behaves the same on upstream 1.5 cores that omit it ([#918](https://github.com/nredd/pi-harness/issues/918))
- Test against the pinned core `v1.3.0-nredd.13` release tarballs. ([#1041](https://github.com/nredd/pi-harness/issues/1041))
- Record the spent stale- and empty-list nudge budget in a versioned `rpiv-todo-nudge-budget` custom entry and restore it on resume or `/reload` from a valid entry only, not from the transcript marker. Sessions from before this entry can nudge once more after upgrading. ([#1161](https://github.com/nredd/pi-harness/issues/1161))
- List the previous same-cwd session's open todos in fresh parent RPC sessions too, not only TUI; one-shot print and JSON runs still get no list ([#1321](https://github.com/nredd/pi-harness/issues/1321)).
- Warn delegated child sessions in `todo` tool results when deferring a non-plan task todo that deferring does not end the task (continue now or hand back with a named blocker), while keeping parent sessions and plan-item deferrals unchanged ([#1475](https://github.com/nredd/pi-harness/issues/1475)).

### Added

- Call out in-progress tasks in the Todos heading, e.g. `Todos (8 open, 6 in progress)` (also the `/todos` header), as a subset of open in the warning color; omitted at zero. Reuses the translated `status.in_progress` label, so no new locale key.
- Run the complete split-package suite standalone with pinned dependencies, lockfile, vendored upstream test helpers, Biome and strict TypeScript. All 253 stock upstream tests and the fork's existing tests run under Vitest; native interactive regressions also run on Bun 1.3.14.
- Keep clickable headings, wheel scrolling over every task, atomic `ops` batches, whole-list counts, and duplicate-of-plan-item guards.
- Seed verbatim approved Plan tasks, require completion evidence and deferral reasons, and remind once before wrapping up with open Plan work.
- Collapse the Todos panel on resume by default, configurable with `collapseOnResume`.
- Warn when a run settles with `in_progress` todos outside Plan mode, naming them with an armed clause that says todos arm no wake ([#292](https://github.com/nredd/pi-harness/issues/292)).
- Show a todo's `owner` on the overlay and in `/todos` as `@owner`, plus the live state of the top-level `pi-subagents` agent it names (`queued`, `running`, `done`, `failed`, `stopped`), matched within the current session by slugged id, `handle`, `name`, `nameBase` or a reopened agent's `previousId` from `subagents:created` / `started` / `completed` / `failed`, so `Auth Audit` matches `auth-audit`, a retry under the same name takes over only when spawned after the first try settled (by pi-subagents' `spawnSeq`/`settleSeq`), so a concurrent or queued sibling never masks the owner, and a settled retry outranks an owner still `queued` ([owner match rule](./docs/overlay.md#owner-match-rule)), and `/new` never shows an old session's agent. An `in_progress` todo whose agent failed or stopped is marked `✗ failed` or `✗ stopped` and named in the run-settle warning; the todo stays `in_progress` until the parent completes it with evidence ([#444](https://github.com/nredd/pi-harness/issues/444)).
- Nudge the parent once per human prompt when open todos go stale, even with a background agent armed (`staleAfterSettles`, default 10), or when it works without a list in the TUI (`emptyAfterToolCalls` and `emptyReminderCooldownSettles`, both default 10), and list the open todos once on the first request after a compaction ([#1082](https://github.com/nredd/pi-harness/issues/1082)).
- List the previous same-cwd session's open todos once, read-only, on the first request of a fresh parent TUI session started by `/new` (its live branch at shutdown) or at startup ([#1267](https://github.com/nredd/pi-harness/issues/1267)); headless parents follow in [#1321](https://github.com/nredd/pi-harness/issues/1321).

### Fixed

- A live background agent that survives a `/reload` or a `/resume` back into its session ([#586](https://github.com/nredd/pi-harness/issues/586)) is no longer reported lost or held, and no longer triggers the held-work reminder. Only a process `startup` marks an unnamed owner lost; the session asks pi-subagents to re-announce survivors. A survivor registered under a file this session was forked from (its header's `parentSession` chain: `/fork`, a fork of a fork, or a `/reload` in either) wakes that session instead; one of any other session (`/new`, `/resume` of another session, a sibling fork or a descendant) says nothing about this owner, so a same-named dead owner stays `held` and reminds. A repeated identical `started` no longer reorders a running agent, so a re-announced survivor cannot shadow a newer same-named failed agent. A todo owned by an ancestor's survivor reads `agent running for another session, which it wakes instead of this one` (info), is never armed here and never triggers the held-work reminder. The set is rebuilt from pi-subagents' announcement at every bind and settle, so `/reload` or a finished survivor cannot leave it stale.
- Stop a settle with parent-held `in_progress` todos from being human-only and unenforced ([#586](https://github.com/nredd/pi-harness/issues/586)): an owner already set when the session resumed that no agent event has named since is reported, after a process `startup` only, as `owner agent not found after resume` (warning, every settle) instead of `held by the parent`; parent-held work with a running `session-kit` monitor or a background agent with a verified completion notice armed is shown once as info rather than a warning every wake; and held or lost todos with nothing armed trigger one hidden `agent_before_settle` reminder per prompt that lists them.
- Reissue informational settle notices when a live blocker's status, owner or owner agent state changes, without repeating unchanged reports.
- Align default agent guidance with parallel owned work: mark every started task in progress, complete verified work immediately, and allow atomic batches of already verified independent results without a global active-task cap.
- Reject action-inapplicable fields before mutation instead of silently ignoring requested status or dependency changes. `create` remains pending-only; `update` requires additive dependency fields. A rejected field inside `ops` rolls back the batch.
- Invalidate cached settled update/delete rows when their live-store fallback changes. Foreground mutation, replay, eviction and pointer changes notify weak renderer subscriptions; probes do not subscribe and valid historical result snapshots stay immutable. Real core interactive regressions fail before the fix and pass after it under Vitest and Bun.
- Preserve evidence only across unambiguous, unchanged Plan work with versioned heading scope and provenance. Preserve prose, code-only work, shared context, and fence boundaries.
- Render settled rows from validated historical snapshots after reload and resize; report batch mutations from their own immutable outcomes.
- Suspend implementation reminders during replanning, preserve foreground ownership across stale child shutdowns, and skip malformed snapshots.
- Rebase the seven fork patches onto released `2.13.9`. Persist atomic mutations and Plan approvals with an explicit persistence marker; replay legacy Plan snapshots plus later tool results without rolling completed work back, while rejecting stale outer results after nested mutations.
- Convert fork-only imports to `.ts` and use public Pi 1.1.0 mouse and settlement types.
- Group the run-settle `in_progress` report by why each todo is open, `owner agent failed or stopped`, `held by the parent`, `blocked` and `agent running`. A todo counts as `blocked` only on a live dependency (`in_progress` and not abandoned, or `pending` with a running owner agent whose completion notice is verified); one whose open blockers are all `deferred`, unowned or abandoned is `held`. An `Agent`-tool background spawn heard at `subagents:created` shows `queued` and counts with `agent running` until it starts; a queued resume includes the preceding settle and a new queue sequence, so it is shown as queued without letting a stale `created` overwrite a later state. Abandoned and parent-held work warns on every settle; a report where everything waits on a running agent or a live dependency is info and shown once until a todo's group, owner, owner agent state or blockers change, or a person prompts. Each displayed todo names its owner alongside any blocker details, including free-text owners with no agent state. Running or queued owners without an explicitly verified completion notice warn rather than suppressing repeated reports; foreground handoffs carry their run identity to update eligibility safely. The armed clause now reads `armed: no todo-owned wake (agent notices list session wakes; unlinked monitors arm no todo)` so it no longer reads as nothing being armed ([#448](https://github.com/nredd/pi-harness/issues/448)).
- Restrict stale-list todo nudges to parent TUI sessions, restore their prompt budget on resume or `/reload`, and expand stale- and empty-list guidance only on the follow-up request. Count empty-list work from tool-result `message_end` events in assistant source order, so an extension that delays a parallel `todo` completion can no longer make its reset land after a later call and miss the nudge. The tool name and `isError` come from the matching `tool_execution_end`, so an earlier extension's `message_end` replacement cannot rename a `todo` result or flip an `Agent` result's outcome; an earlier `tool_result` handler still can. ([#1161](https://github.com/nredd/pi-harness/issues/1161))
- Replace the parent-oriented held-work settle reminder in delegated child activations with a child-specific `rpiv-todo-child-reminder` once per prompt ([#1474](https://github.com/nredd/pi-harness/issues/1474)).

## [2.13.9] - 2026-10-17

### Changed

- Faster extension startup: relative imports now name the published `.ts` files instead of nonexistent `.js` targets, so Pi's loader (jiti) no longer runs fallback resolution for each of them on every launch. Runtime behavior is unchanged. Thanks @ry4nyu for #306, and @szastupov for #304.

## [2.13.8] - 2026-10-12

## [2.13.7] - 2026-10-12

## [2.13.6] - 2026-10-12

## [2.13.5] - 2026-10-12

### Fixed

- **Tasks changed from codemode scripts survive resume, reload, tree navigation and compaction.** A `todo` call made through another tool (Pi's codemode, or any `ctx.executeTool` caller) never becomes a standalone tool result on the session branch, so replay could not see it. Tasks created only that way came back empty, and a task completed that way rolled back to its last directly recorded status. Every call that changes the list now also saves its snapshot as a `rpiv-todo-state` custom entry (never sent to the model), and replay restores from the latest one. Sessions saved before this change still replay from tool results. ([#290](https://github.com/juicesharp/rpiv-mono/issues/290))

## [2.13.4] - 2026-10-11

## [2.13.3] - 2026-10-11

## [2.13.2] - 2026-10-11

## [2.13.1] - 2026-10-11

## [2.13.0] - 2026-10-11

## [2.12.0] - 2026-09-30

### Fixed

- **`typebox` is declared as a `peerDependencies: "*"` entry, no longer a `dependencies` entry.** Pi provides `typebox` to extensions and aliases the bare specifier to its own bundled copy at load time, so the copy this manifest installed was dead weight at best and a second live instance at worst. Pi 0.99.1 warns at every startup about the old shape ("Host-provided extension packages must be declared in peerDependencies with a \"*\" range, not dependencies: typebox"); this clears it once the release is installed. Contributed in #282; reported in #266, #268, #272 and #277.

## [2.11.0] - 2026-09-21

## [2.10.1] - 2026-09-13

## [2.10.0] - 2026-09-12

## [2.9.0] - 2026-09-01

## [2.8.0] - 2026-08-29

## [2.7.1] - 2026-08-24

## [2.7.0] - 2026-08-21

## [2.6.4] - 2026-08-20

## [2.6.3] - 2026-08-20

## [2.6.2] - 2026-08-18

### Changed

- The todo overlay now follows Pi's tool-output expansion mode: expanding shows every task instead of retaining the `+N more` summary, while collapsing reapplies `maxWidgetLines`.

### Fixed

- The in_progress prompt guideline now says "a task from the todo list" instead of "any task", so it no longer overrides the "skip it for single trivial tasks" rule in Pi's flat guideline list and pushes the model into one-item todo lists for every request (#154).

## [2.6.1] - 2026-08-17

### Added

- Package card cover on pi.dev: `package.json` now declares `pi.image` pointing at the package's `docs/cover.png`.

## [2.6.0] - 2026-08-15

## [2.5.2] - 2026-08-14

## [2.5.1] - 2026-08-14

## [2.5.0] - 2026-08-13

### Fixed
- Terminal control characters (ANSI/C1 escape sequences, newlines, bidi overrides) in model-controlled task text — subject, description, activeForm, owner — are now stripped before terminal rendering (#151, #152).

## [2.4.0] - 2026-08-03

## [2.3.1] - 2026-07-31

## [2.3.0] - 2026-07-31

## [2.2.0] - 2026-07-29

### Changed
- The todo overlay is now lazy-loaded, deferring its module cost from session start to first render (#108).

### Fixed
- A model no longer gets trapped in a failure loop when it omits the `status` field from an `update` call after context compaction: the error message now enumerates the mutable fields, the `status` parameter description leads with its mutation role instead of reading like a list filter, and a prompt guideline carries the literal `update {id, status: 'completed'}` call shape as a durable recipe (#137).
- A transient overlay-load failure during tool execution no longer surfaces as an extension error: the tool result stands, a `[rpiv-todo]`-prefixed warning is logged, and the overlay retries on the next event. A rejected overlay import is no longer cached for the process lifetime, so a late first load after dependency churn recovers instead of staying broken.

## [2.1.0] - 2026-07-23

### Changed
- README rewritten to follow the documentation standard shared across all packages.
- npm tarball now includes the versioned `docs/` reference and no longer ships cover or screenshot art.

### Fixed
- The todo overlay now follows theme changes live instead of keeping colors from the theme active when it was first rendered, and its color semantics are clearer: in-progress subjects are highlighted, task IDs and metadata are dimmed, and completed/deleted tasks are muted.

## [2.0.0] - 2026-07-21

### Added
- Configurable collapse/expand shortcut for the todo overlay via the new `collapseKey` config field (default `ctrl+shift+t`; `off` disables it).
- Configurable overlay height via the new `maxWidgetLines` config field (default 12, applied on the next repaint).
- Todo state is now isolated per session, so a detached or child session can no longer read or overwrite another session's tasks.
- Honor `XDG_CONFIG_HOME` when locating the config file, falling back to the legacy `~/.config` location when the new one is absent.

### Fixed
- An update that changes nothing now reports `No change` instead of `Updated`, so a model no longer re-issues the same no-op update in a loop.
- Session shutdown tears the overlay down cleanly even when disposal races a stale terminal context, instead of leaving it rendering empty.
- Tool registration no longer fails with a missing-module error under package installers that do not materialise peer dependencies.

## [1.20.0] - 2026-06-15

### Added
- Chinese (`zh`) translations (`locales/zh.json`) (#68).

## [1.19.1] - 2026-06-10

## [1.19.0] - 2026-06-09

### Fixed
- The todos overlay renders a trailing blank line so its last row no longer sits flush against the input box. (#65)

## [1.18.2] - 2026-06-04

## [1.18.1] - 2026-06-04

## [1.18.0] - 2026-06-04

### Fixed
- Stale extension context after auto-compaction no longer causes spurious warnings during overlay replay.

## [1.17.1] - 2026-06-01

## [1.17.0] - 2026-06-01

## [1.16.1] - 2026-05-30

## [1.16.0] - 2026-05-30

## [1.15.0] - 2026-05-28

## [1.14.7] - 2026-05-28

## [1.14.6] - 2026-05-28

## [1.14.5] - 2026-05-28

## [1.14.4] - 2026-05-28

## [1.14.3] - 2026-05-28

## [1.14.2] - 2026-05-28

## [1.14.1] - 2026-05-28

## [1.14.0] - 2026-05-28

## [1.13.0] - 2026-05-25

## [1.12.0] - 2026-05-21

## [1.11.0] - 2026-05-20

### Changed
- Relocate npm + MIT badges from the cover area to the License section in README.

## [1.10.2] - 2026-05-20

### Changed
- Refresh npm cover (`docs/cover.{svg,png}`) to share the unified card layout used across the `@juicesharp/rpiv-*` family.

## [1.10.1] - 2026-05-19

## [1.10.0] - 2026-05-19

## [1.9.2] - 2026-05-19

### Changed
- Adding a translated locale no longer requires editing the extension entry — drop `locales/<code>.json` next to the existing files and it loads automatically on next start.

## [1.9.1] - 2026-05-19

## [1.9.0] - 2026-05-18

## [1.8.3] - 2026-05-18

## [1.8.2] - 2026-05-17

## [1.8.1] - 2026-05-17

## [1.8.0] - 2026-05-16

## [1.7.0] - 2026-05-15

## [1.6.1] - 2026-05-14

## [1.6.0] - 2026-05-14

## [1.5.2] - 2026-05-13

### Added
- Configurable LLM guidance overrides via package config.

## [1.5.1] - 2026-05-13

## [1.5.0] - 2026-05-12

## [1.4.2] - 2026-05-11

## [1.4.1] - 2026-05-11

## [1.4.0] - 2026-05-10

## [1.3.1] - 2026-05-10

## [1.3.0] - 2026-05-08

## [1.2.1] - 2026-05-07

## [1.2.0] - 2026-05-07

## [1.1.5] - 2026-05-05

### Changed
- Overlay UX: completed todo items now stay visible until the next agent response starts, then disappear from later overlay renders. Replay-driven lifecycle events (`session_start`, `session_compact`, `session_tree`) reset that per-overlay display memory so replayed completed items can be shown once again.

## [1.1.4] - 2026-05-03

### Added
- Localized TUI chrome (overlay heading, `/todos` section headers, status words) via `@juicesharp/rpiv-i18n`. 8 locales out of the box (de, en, es, fr, pt, pt-BR, ru, uk). LLM-facing strings (response envelope, reducer errors) stay English.

### Changed
- `@juicesharp/rpiv-i18n` is now a soft optional peer (`peerDependenciesMeta.optional: true`). The bridge and module-init `registerStrings` call use a dynamic `await import()` inside try/catch, so a standalone install of just `rpiv-todo` no longer fails with `Cannot find module '@juicesharp/rpiv-i18n'` — the extension stays online with English-only UI when the SDK isn't present, and lights up localization automatically when it is.

## [1.1.3] - 2026-05-03

## [1.1.2] - 2026-05-03

## [1.1.1] - 2026-05-03

## [1.1.0] - 2026-05-03

## [1.0.19] - 2026-05-03

## [1.0.18] - 2026-05-02

## [1.0.17] - 2026-05-02

## [1.0.16] - 2026-05-02

## [1.0.15] - 2026-05-02

## [1.0.14] - 2026-05-01

### Changed
- Cover redesigned as a macOS-style terminal-window screenshot mimicking the real `Todos (2/7)` overlay.

## [1.0.13] - 2026-05-01

### Added
- `docs/vertical-cover.{svg,png}` — portrait-orientation hero artwork (1280×800 canvas; PNG downscaled to 320×711).

### Changed
- Cover canvas extended from 1280×640 to 1280×800 with refreshed crop marks/footer.
- README hero swapped from `docs/cover.png` to `docs/vertical-cover.png`, rendered at `width="160"`. The `<a>` wrapper around the `<picture>` was removed so the image is no longer a clickable link to the package directory.

## [1.0.12] - 2026-05-01

### Added
- `docs/cover.png` — package hero (rasterized from `docs/cover.svg` via `rsvg-convert`, 1280×640).

### Changed
- README hero: open with a `<picture>`-wrapped `cover.png` above the shield badges so pi.dev's package-card image extractor picks the friendly artwork instead of the npm version shield. Existing `docs/overlay.jpg` screenshot retained below the description.

## [1.0.11] - 2026-04-30

### Changed
- Internal refactor: `todo.ts` split into layered modules under `state/`, `tool/`, and `view/`. The reducer, store, replay, task-graph, response envelope, schema, and view formatters each live in their own file; `todo.ts` is now a thin registration shell that re-exports the pre-refactor public surface so `index.ts`, the overlay, and existing tests keep importing from `./todo.js`. `package.json` `files` array updated to ship the new modules (16 production files in the tarball).
- README rewritten with a user-outcome opener and a new `## Features` section (live overlay, survives `/reload` and compaction, status states, dependency tracking with cycle detection, smart truncation). `package.json` `description` synced.

### Added
- `ship-manifest.test.ts` — verifies `package.json` `files` covers every production `.ts` module across the package tree, so future module additions can't silently fall out of the npm tarball.

## [1.0.10] - 2026-04-30

## [1.0.9] - 2026-04-30

## [1.0.8] - 2026-04-29

## [1.0.7] - 2026-04-29

## [1.0.6] - 2026-04-29

## [1.0.5] - 2026-04-29

## [1.0.4] - 2026-04-28

## [1.0.3] - 2026-04-28

## [1.0.2] - 2026-04-28

## [1.0.1] - 2026-04-28

## [1.0.0] - 2026-04-28

## [0.13.0] - 2026-04-28

## [0.12.7] - 2026-04-26

## [0.12.6] - 2026-04-26

## [0.12.5] - 2026-04-24

## [0.12.4] - 2026-04-24

## [0.12.3] - 2026-04-24

## [0.12.2] - 2026-04-24

## [0.12.1] - 2026-04-24

## [0.12.0] - 2026-04-24

## [0.11.7] - 2026-04-23

## [0.11.6] - 2026-04-22

## [0.11.5] - 2026-04-22

## [0.11.4] - 2026-04-21

## [0.11.3] - 2026-04-21

## [0.11.2] - 2026-04-21

## [0.11.1] - 2026-04-20

## [0.11.0] - 2026-04-20

## [0.10.0] - 2026-04-20

### Added
- Testability exports: `__resetState()` resets module-level `tasks` + `nextId` to their initial state; `getNextId()` exposes the current id counter alongside existing `getTodos()`. Follows the sibling reset convention (`invalidateSkillIndex`, `clearInjectionState`) used elsewhere in the monorepo. Production behaviour unchanged.
- Canonical reducer + replay test suites (`todo.reducer.test.ts`, `todo.replay.test.ts`) validating the full Vitest harness shape for downstream packages to follow.

## [0.9.1] - 2026-04-20

## [0.9.0] - 2026-04-19

## [0.8.3] - 2026-04-19

## [0.8.2] - 2026-04-19

## [0.8.1] - 2026-04-19

## [0.8.0] - 2026-04-19

## [0.7.0] - 2026-04-18

## [0.6.1] - 2026-04-18

## [0.6.0] — 2026-04-18

### Changed
- Consolidated into the `juicesharp/rpiv-mono` monorepo. Version aligned to the rpiv-pi family lockstep starting point. No runtime behavior change from `0.1.2`.
