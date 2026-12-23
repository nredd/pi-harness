# @nredd/pi-subagents

Child runtime (#1719): selected extensions are trusted code in the same process and trust domain as the child, with the child's credential and model configuration; nothing here is a sandbox. Children use separate session and model runtime state; see [In-process factory, clock and home](#in-process-factory-clock-and-home) for home handling. A child starts only on a model its own runtime resolves from configuration (built-in catalog, `models.json`) with configured auth; otherwise startup fails with a message naming it, and the model is never substituted. Credentials: only a runtime-source key (e.g. `--api-key`) is copied to the child; stored credentials come from the shared process home. A model whose provider the parent registered at runtime (an extension or native provider) is refused with an error naming the provider: equal metadata in the child is not proof it is the same provider. A parent virtual route is not inherited either (stock exposes no parent registrant): it starts only when a selected `extensions:` entry registers the same route, and otherwise fails saying so. `extensions: true` and `"*"` pass every configured extension path explicitly to the child; stock autoload is never used. Conflicting selected-provider registrations and observed selection drift fail the run, including on resume; this does not undo a dispatched request. Reloads stay in child context. Tool scope and Plan are checked at execution on private arguments, not just at hook entry. If the Plan policy is unavailable, the read-only built-in exception requires the live winning owned definition; the existing SDK delegation exemptions still apply. See [Graceful Max Turns](#graceful-max-turns) for capped runs.

`@nredd/pi-subagents` is maintained in [`nredd/pi-harness`](https://github.com/nredd/pi-harness/tree/main/packages/subagents). It was imported with history from [`nredd/pi-subagents`](https://github.com/nredd/pi-subagents) commit [`526fa2df76ba85df31bd14a843fae370e8efe78a`](https://github.com/nredd/pi-subagents/commit/526fa2df76ba85df31bd14a843fae370e8efe78a), tagged `v0.22.0-nredd.5`, which is rebased on [`tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents) master commit `ca93a5247e72e7053fcd10bea7125d6c4205f949`. Original authorship and the MIT `LICENSE` are retained; subsequent local changes are maintained by nredd.

A [pi](https://pi.dev) extension that brings **Claude Code-style autonomous sub-agents and workflow orchestration** to pi. Spawn specialized agents that run in isolated sessions — each with its own tools, system prompt, model, and thinking level. Run them in the background (the default) or block on them, steer them mid-run, resume completed sessions, and define your own custom agent types. When the orchestration shouldn't be improvised, hand a deterministic JavaScript script to the `SubagentWorkflow` tool — `agent()`, `parallel()`, `pipeline()` — and scripts written for Claude Code's `Workflow` tool run here unchanged.






## Features

Choose the guide for the task:

- [Launch and schedule agents](#quick-start); [steer, resume and stop](#tools).
- [Define agents](#custom-agents), [scope tools/extensions](#tool--extension-scoping),
  [preload skills](#skill-preloading) and [grant nested delegation](#nested-subagents).
- [Bind models](#model-tiers), [set defaults](#persistent-settings) and [bound concurrency](#concurrency).
- [Inspect activity and failures](#ui), [recover results](#record-retention) and
  [understand completion delivery](#join-strategies).
- [Run scripted workflows](#scripted-workflows), [ship package agents](#shipping-subagents-in-a-pi-package)
  or [integrate over the event bus](#driving-subagents-from-another-extension).
- [Plan-mode restrictions](#plan-mode), [worktree safety](#worktree-isolation),
  [security](#security-policy) and [development](#package-layout-and-development).

`Agent` runs in the background by default. Each child has its own session, prompt, tools and model;
these are capability restrictions, not an OS sandbox. Verify a child's artifacts before accepting its report.

## Install

```bash
pi install npm:@nredd/pi-subagents
```

Or load directly for development:

```bash
pi -e ./src/index.ts
```

Requires pi **1.1.0 or newer**: pi 0.86 and 0.87 moved the system prompt and conversation history into the session transcript, and the `@handle` conversation clone and the agent transcript files are built on that model. The `peerDependencies` range declares it, so npm flags an older pi at install time. Transcript streaming uses stock Pi's `message_end` when it arrives before the first `turn_end` (or a `compaction_start` with unflushed messages) in a run, preserving successful retries after omitted failed turns. When a run settles before mode selection it uses the legacy cursor writer for that run and can omit successful retry turns; set `PI_SUBAGENTS_DEBUG=1` to emit a diagnostic for this fallback. Recorded mode omits extension custom messages; the legacy cursor can include post-prompt custom payloads under a `toolResult` label even though they are not tool results.

### In-process factory, clock and home

`src/index.ts` exports `createSubagentsExtension(options: SubagentsExtensionOptions = {}): ExtensionFactory`.
The default export is `createSubagentsExtension()` and keeps native time and timer reference behavior.
For an in-process host, pass `createSubagentsExtension({ clock })` as an inline extension. No setting or
process-global clock patch is needed. The same clock object can be shared with session-kit and its
`now` method with the subscription router:

```ts
import { createSubagentsExtension, type Clock } from "@nredd/pi-subagents/src/index.ts";

// Host-provided clock; use () => clock.now() when passing `now` separately.
declare const clock: Clock;
const extension = createSubagentsExtension({ clock });
```

`SubagentsExtensionOptions` accepts `clock?: Clock` and `homeDir?: string`. An explicit home binds
user-scoped discovery, settings and child-session paths without mutating `HOME`; omitted homes keep
call-time host defaults. Explicit agent/session directory overrides still win. Stock Pi resolves its own
home (e.g. the automatic `<home>/.agents/skills` root) from `process.env.HOME` and has no per-child home, so
a child, mention clone or skill preload for a `homeDir` that is not the process home is refused with
`does not support a distinct child home`; there is no per-child home isolation.

The exported clock contract matches session-kit's scheduling boundary:

```ts
interface TimerHandle { cancel(): void; unref?(): void }
interface Clock {
  now(): number;
  monotonicNow?(): number; // optional elapsed-time source; the default clock uses performance.now()
  setTimeout(callback: () => void, ms: number): TimerHandle;
  setInterval(callback: () => void, ms: number): TimerHandle;
}
```

Cancellation wraps native `clearTimeout` / `clearInterval`; the supplied clock owns whether its timers
are referenced or unreferenced. The default clock does not add or remove `unref()` calls. Clock callbacks
must be deferred, not invoked synchronously by `setTimeout` / `setInterval`.

The clock controls relative schedule parsing, ISO validation, one-shot/interval dispatch, quota
re-parking, the admission timeouts (Agent dispatch and scheduled re-admission, including the 25s `refresh` wait), manager retention and lifecycle timestamps, model-call
activity/stall ages, UI repaint tickers and the 200ms idle completion hold, and cron dispatch. Croner still owns cron
validation and next-run calculation; the scheduler arms each tick with the clock so every fire claims the tick it was armed for.
`SubagentScheduler` also accepts `{ clock }` directly, and `CompletionOutbox` accepts it as its third
constructor argument. Static `detectSchedule(s, now?)` and `parseRelativeTime(s, now?)` accept epoch
milliseconds; omitted `now` uses `Date.now()`.

This is not a whole-extension virtual clock: group-join
holds, workflow execution timers, child-shutdown watchdogs, detached-spool filenames, core scrollbar
auto-hide and schedule-store lock retries retain native time. Queued result waits use the manager's
start gate when present; legacy queued resumes retain the clock-driven fallback.

A fired job keeps a lease-renewal interval on the injected clock until its run
settles, so `clock.pending` counts it: drain the run's promise chain (e.g.
`setImmediate`) before asserting `pending === 0`.

`npm test` launches Vitest through `../test-lib/src/run-vitest.ts`. It gives the child a temporary `HOME`, `USERPROFILE`,
`XDG_CONFIG_HOME`, `PI_CODING_AGENT_DIR` and `PI_SUBAGENTS_CONFIG_DIR` before imports,
then removes that home on exit. Operator `agentModels`/model-tier policy must not affect
fixture dispatch; runtime tier defaults and operator files remain unchanged. The command-level
regression runs the real `npm test` against a hostile fixture home with an unavailable
`@default` tier and checks the existing Agent boundary assertions. `test:e2e`
retains its operator environment. The explicit live smoke command
`PI_E2E_LIVE=1 npm run test:e2e` needs the operator's configured Pi login; it is not a
hermetic verification gate. Without that opt-in, `test:e2e` runs the scripted faux suite.

`npm run check` runs the package's Node and Bun suites through `../test-lib/src/run-vitest.ts`.
The four session scenario
files (`tests/{session-scenarios,fleet-session,viewer-session}.test.ts` and `tests/scenarios/worktree-isolation-e2e.test.ts`) run under
both engines. They target stock Pi 1.10 via the shared test workspace’s `createHarness`
and `createInteractiveHarness`/`@xterm/headless`, real child sessions and git, one injected extension
clock, promise-held tools/streams and raw SGR mouse input. Homes, settings and provider credentials
are fixtures; no installed pi or real-clock sleeps are needed. The shared faux runtime uses the host's real `withBeforeProviderRequest` facade.

### Other hosts

This extension is developed and tested against [pi](https://pi.dev).

Third-party adapters report running it elsewhere. These are maintained independently of this project: not tested here, not covered by our CI, and compatibility may break with any release.

- **DeepSeek Harness (`dsh`)** — via an adapter that maps pi's host API onto native DSH agents. Details and reports: [#258](https://github.com/tintinweb/pi-subagents/issues/258)

## Quick Start

The parent agent spawns sub-agents using the `Agent` tool:

```
Agent({
  subagent_type: "Explore",
  prompt: "Find all files that handle authentication",
  description: "Find auth files",
  run_in_background: true,
})
```

Agents run in the background by default: the call returns an ID immediately and notifies you on completion, carrying the whole result up to [`notificationResultChars`](#completion-notice-results) (16k chars by default; past that the head and tail, with `get_subagent_result` for the rest). Pass `run_in_background: false` to block until the agent finishes and get its full output inline; while it blocks, `ctrl+b` hands it to the background (see below).

### Sending a foreground agent to the background

Press `ctrl+b` while a foreground `Agent` call is running to hand it to the background, as in Claude Code. The same run keeps going — same session, in-flight turn, transcript and worktree — and the blocked call returns the agent ID with the same result a `run_in_background: true` spawn gets. Completion then arrives as the normal background notification, naming the original tool call. After 2 seconds the running call's row shows `(ctrl+b to run in background)`.

- `ctrl+b` hands off every running foreground `Agent` call at once. To hand off just one, press `b` in its conversation viewer (FleetView or `/agents → Running agents`).
- The key is claimed only while such a call is running and the prompt editor has focus; the rest of the time — and in dialogs or the viewer's steering composer — `ctrl+b` is still pi's cursor-left. With FleetView enabled, a host that does not report the focus leaves the key unclaimed. With FleetView disabled the extension does not ask which component has focus, so it claims the key whenever a call is running.
- One hint shows per batch of parallel calls, on the earliest one still running.
- Esc in the parent no longer reaches a handed-off agent. Stop it from `/agents → Running agents` with `x`.
- It is one-way: there is no way back to foreground.
- Other tool calls in the same assistant message still hold the model's next turn until they finish; pi runs a message's tool calls as one batch.
- Not offered for a foreground call still queued for a slot, a foreground `resume`, a workflow's agents or nested children. There is no automatic timeout.

### Scheduling

Add a `schedule` field to register the agent to fire later instead of running now:

```
Agent({
  subagent_type: "Explore",
  prompt: "Look at recent commits and summarize what changed since last week",
  description: "Weekly commit review",
  schedule: "0 0 9 * * 1",   // 9am every Monday (6-field cron)
})
```

Schedule formats:

- **Cron** — 6-field (`second minute hour day-of-month month day-of-week`), e.g. `"0 0 9 * * 1"` for 9am every Monday, `"0 */15 * * * *"` for every 15 minutes.
- **Interval** — `"5m"`, `"1h"`, `"30s"`, `"2d"`. Fires repeatedly at that interval.
- **One-shot relative** — `"+10m"`, `"+2h"`, `"+1d"`. Fires once at that future time.
- **One-shot absolute** — full ISO timestamp, e.g. `"2026-12-25T09:00:00.000Z"`.
- **Deadline** — append ` until <ISO or +2h>` to a cron or interval, e.g. `"30m until +6h"` or `"0 */15 * * * * until 2026-12-25T09:00:00Z"`. The job fires on its cadence and never at or after the deadline, then disables itself, so a poller needs no parent re-arming. A deadline in the past, or on a one-shot, is refused.

A fired one-shot (or one whose time was missed), or a deadline job past its deadline, no longer reserves its `description`: scheduling a new job with the same name replaces it. A job with a spawned run that has not finished in this process (any overlapping run of an interval job counts, including across `/resume`, `/new` and `/reload`), an armed job, a disabled one-shot that never ran, or any disabled repeating job without a deadline (e.g. paused) keeps its name and a duplicate is refused. Two pi processes on one session never fire the same job at once: a fire is *claimed* under the store lock, which reloads the job, checks it is still enabled and before its deadline, and writes `running` plus an owner (`runOwner: { pid, leaseUntil }`) in the same write. A process that finds a live owner skips that fire. A live pid stays authoritative until its lease lapsed by more than three leases (so a host sleep does not orphan a run); only then, or when the pid is dead, is the claim stale. The owner renews its lease every 30s with a 2-minute lease and clears it when its last run settles (a process whose lease lapsed and was taken over by another leaves that owner and status alone); overlapping runs of an interval job within one process are counted in-process. The claim is also for a *slot*, so two processes never double-fire a repeating job even after the other's run finished: an interval's slots are `createdAt + k * interval` (each process aims its timer at that grid, whatever time it started, and claims the slot it was armed for, never a later one), a cron's slot is the tick its callback was armed for (not the callback's start time, which differs per process and runs late after a sleep), computed in each process's *local* timezone (processes with different `TZ` on one session can still double-fire a cron job; persisting a job timezone is a follow-up), a one-shot's is its target. The claim writes `lastSlot` and refuses a slot at or before it, and refuses a timer armed for a `schedule` another process has since edited or re-parked, so a stale timer never fires or disables the new schedule ([#914](https://github.com/nredd/pi-harness/issues/914)). A disabled job left `running` whose owner is gone (pid dead, or a lease lapsed by more than three leases, which also bounds a reused pid) is marked `error`, on restore and again whenever its name is checked, so a crashed owner holds the name for at most four leases (8 minutes), re-checked under the store lock. A finished one-shot or expired deadline job then frees its name. The deadline disables the job at that moment via its own timer, not at the next tick; deadlines beyond the 24.8 day native timer range are re-armed in steps.

When a schedule fires, the spawn runs in background and its completion notification arrives the same way as a manually-spawned background agent's — your parent agent reasons about the result the same way. Model selection runs at fire time with the manual-dispatch precedence: stored `model` request (including a captured configured tier), current `agentModels[type]`, `agentModels["*"]`, definition, parent. A stored explicit model that no longer resolves or is out of scope fails the job instead of being replaced. Tier jobs retain the `@tier` request, including a configured tier, and re-resolve its binding at fire time. Other quota-parked jobs retain the original explicit input, not a snapshot of the configured or parent model. The job stores the resolved thinking level when you create it: an explicit `Agent({ thinking })` wins over the agent definition then, while an omitted value keeps the definition's default. Editing the agent file later does not replace that stored level.

**Session switches.** `/new`, `/resume`, `/fork` and `/reload` do not stop running background agents. They keep showing in the fleet list of the reloaded session while they run (open, stop and steer work from there), their [`Agent` rows](#the-agent-tool-row) stay live, finish on their own, and the session that spawned them gets the completion notification when you return to it (immediately if it is already open). Held notices survive the switch too: unread results are transferred to the session spool and re-enter the same boundary outbox on return, without repeating their history entries. The notification carries the result as a live one would, up to [`notificationResultChars`](#completion-notice-results); past that the full output is in the transcript file it names, since `get_subagent_result` cannot reach an agent that finished in a previous session. While a survivor is still running, `get_subagent_result`, `steer_subagent` and `stop_subagent` reach it from the reloaded session by its exact id, or by its handle or name in any letter case. Quitting pi still aborts everything. `router/*` routing is unaffected by the switch. A step that fails with a stale extension context ends `error` immediately, with the original diagnostic and a bounded summary of its latest tool activity. The trigger is reported as unknown, not assumed to be a user reload. Re-prompting cannot replace a captured context: no automatic recovery or structured-output retry runs against that stale session. A fresh launch may fail for the same reason if the shared virtual route still captures the invalidated context. Existing transcripts remain available under the configured persistence/output settings; inspect them before deciding how to resume. Earlier prose is labeled as progress if tools ran after it. The activity summary names only built-in tools (other names become `other tool`) and completion status, never tool arguments or output; inspect the transcript to recover artifacts. Usage and compaction observers bound to the old session are dropped rather than failing the run (any other observer error is logged once and also kept from failing it), and the structured-output retry is not attempted on a runtime that is still stale, so `subagents:usage` and `subagents:compacted` stop for an agent detached by a switch.

Schedules are **session-scoped**: they reset on `/new` and restore on `/resume`. List and cancel via `/agents → Scheduled jobs` (creation is the `Agent` tool's job — there is no parallel manual-create wizard). Storage at `<cwd>/.pi/subagent-schedules/<sessionId>.json` with PID-based file locking for cross-instance safety.

**Disable the feature entirely**: `/agents → Settings → Scheduling → disabled` removes `schedule` from the `Agent` tool spec (no LLM-context cost), hides the menu entry, and stops any active scheduler. The schema-level removal takes effect on the next pi session; the runtime kill is immediate. Re-enable from the same menu.

Restrictions:
- `schedule` cannot be combined with `inherit_context` (no parent conversation exists at fire time) or `resume` (schedules create fresh agents).
- `run_in_background: false` is refused — scheduled jobs always run in the background. Omitting it, or passing `true`, is fine.
- Scheduled fires bypass the `maxConcurrent` queue so a 5-minute interval cannot be deferred behind long-running manual agents.
- **Headless `pi -p` doesn't wait for scheduled subagents.**

### Quota admission

With a subscription router installed (e.g. [pi-subscription-router](https://github.com/nredd/pi-subscription-router)), a fresh `Agent` dispatch first asks it whether the model is out of included quota, over `pi.events`: `router:rpc:admit` `{ requestId, model: "provider/id", refresh?: boolean, portable?: boolean }`, replied on `router:rpc:admit:reply:<requestId>` as `{ success, data: { ok, resolvedModel?, resetAt?, waitMs?, wait?, binding?, thinking?, refusal? } }` (`resolvedModel` labels the admitted model for tiers; `waitMs` is the router's relative wait budget in milliseconds; `wait: false` is the router's exhaustion policy saying fail now, absent means wait). For a session pin, `binding: true` requires launching the exact physical `resolvedModel` without rerouting, with the chain entry's `thinking` when supplied, including for a bound router alias. A pinned refusal has `wait: false` and a `refusal` naming the tier, model, and reason; it never falls through.

- For a pinned tier, the router may first emit `router:rpc:admit:pin:<requestId>` with `{ tier, model }` (`tier` is bare; `model` is the exact pinned `provider/id`) before awaiting quota refresh. The acknowledgement does not admit the model. The child refuses and names the tier and model if the final reply times out, is invalid, or claims admission without binding the exact pin. Without an acknowledgement, timeout behaviour is unchanged.
- Admitted, or no router answers within 100ms and no pin was acknowledged: a fresh dispatch starts as usual (admission fails open: silence, a router error or a garbage reply admit fresh dispatches, live-wait fires and spent-wait revalidations alike; restart revalidation of an enabled or re-enabled saved park instead respects a future saved target and waits up to 25s for a `refresh: true` reply)
- Refused, background, reset known with positive wait, `wait` not `false`, scheduling on: the dispatch is parked as a one-shot scheduled job a minute after the reset, persisted like any schedule. Its live timer counts the router's relative `waitMs` (falling back to `resetAt - now` for older routers, plus the minute) against elapsed time, using the clock's `monotonicNow()` when it has one, so a wall-clock rollback while the session stays open cannot extend the wait. Editing, or disabling and re-enabling, a live park carries the wait it has left; a new schedule is the owner's new target. When it fires it asks again and re-parks at the new reset while still blocked; if the refusal can no longer park (`wait: false`, no reset, or a reset already past) the job is not started and ends with `lastStatus: "error"` and an error event. Only an explicit admission, or no router answering, starts it
- Restart: 10s after the session starts (router warm-up), each enabled saved park with a resolvable model asks with `refresh: true`. A fresh refusal re-parks from the router's `waitMs`
- Restart, anything else (admit, router error, garbage, silence, or a model-less park that is never asked): the saved wall-clock target is a floor while still ahead, so the job waits for it. A target already past starts on admission or no router signal (silence, error, or garbage). Without a fresh refusal, a wall-clock rollback across restart delays the start; a forward jump can put the target in the past
- Same process (live wait, session re-bind, edit, disable/enable with retained budget): the remaining wait is kept against elapsed time and a rollback cannot extend it. A wait that ran out is re-admitted after 10s with `refresh: true` and never errored; there an admit, or router silence, error or garbage, starts the job with no wall-clock floor. Exception: a park with no resolvable model at fire time sends no admission request, so a spent wait starts it without one
- A restart revalidation is crash- and multi-process safe:
  - Stopping the scheduler (session switch, quit) or editing the job inside the 25s refresh window rolls back only its own `claimId` and leaves the park enabled and idle for the next session, and a disable stays disabled
  - A hard crash (`kill -9`, power loss) inside the 25s refresh window leaves the park enabled with a stale `runOwner` lease; on restart, revalidation reclaims the same slot once the prior owner is dead or its lease has lapsed instead of disabling or erroring the park
  - Only the process whose `ScheduleStore.claim` succeeded may auto-disable a one-shot, and every revalidation conclusion (disable, error, re-park, or spawn) verifies its exact `claimId` and `schedule` under the store lock before mutating or spawning, so a losing process or superseded revalidation never disables, overwrites, re-parks, or spawns
  - A park saved disabled across restart and re-enabled in a new process (with no retained budget) arms the same 10s warm-up revalidation (`refresh: true`, `floored: true`) as an enabled restored park
- Refused otherwise (foreground, `inherit_context`, `cwd`, `required_tools`, scheduling off, unknown/past reset, or `wait: false`): the call fails with the reset time and no agent starts. A parked job cannot carry `required_tools`, so a quota-blocked background spawn that sets it fails with the reset instead of parking

Live resumes keep their existing selection. Tier requests are admitted on every fresh entry path, including RPC, mentions, nested and workflow children, and every scheduled fire. Only top-level `Agent` background calls and scheduled fires can persist a quota wait; other refused starts error. A `router/*` virtual model still routes and fails over inside the child. Child assistant outcomes are forwarded on `pi.events` as `router:outcome` `{ provider, model, stopReason, errorMessage, timestamp?, usage?, messageRef }` (with finite numeric `usage` and `timestamp` fields) so restricted (`extensions: false`) children still inform parent router cooldowns, denials, and quota accounting.

## UI

The extension renders a persistent widget above the editor showing active agents. By default it shows background runs only (`widgetMode: background`) — foreground agents already render inline as the `Agent` tool result, so the widget would otherwise double-render them. Switch to `all` (every agent) or `off` (hide the widget) via `/agents → Settings → Widget`:

```
● Agents
├─ ⠹ Agent  Refactor auth module · ↻5≤30 · 5 tool uses · 33.8k tokens (62%) · 12.3s
│    ⎿  editing 2 files…
├─ ⠹ Explore  Find auth files · ↻3 · 3 tool uses · 12.4k tokens (8%) · 4.1s
│    ⎿  searching…
├─ ⠹ Agent  Long-running task · ↻42 · 38 tool uses · 91.0k tokens (84% · ⇊2) · 2m17s
│    ⎿  reading…
└─ 2 queued
```

The token field is annotated with two optional signals inside parens:
- **`NN%`** — context-window utilization (color-coded: <70% dim, 70–85% warning, ≥85% error). Omitted when the model has no declared `contextWindow`, or briefly right after compaction.
- **`⇊N`** — number of times the session has compacted, when > 0. Stays dim; the percent's color carries urgency.

### The `Agent` tool row

Stock Pi renders the call and result separately. The `Agent` renderer shares state between them to display a compact, clickable row:

```
  ○ Plan @planner  design the cache · thinking… · 12s
  ● Plan @planner  design the cache · done · 41s
  ◐ Plan @planner  design the cache · wrapped up (turn limit) · 3m02s
```

Collapsed, a running or settled row is a quiet line like collapsed tool activity: no background, the same two-column indent (given back below 32 columns) and status bullet, muted words and dim details. The bullet is `○` while the agent runs or is queued, a green `●` once it is done, a red `●` for a dispatch refused before anything started (an unknown type, a `schedule` that cannot be registered), and a dim `●` when it was stopped or a replayed launch has no known outcome. A dispatch refused that way is a normal tool result, not an error result, whose `details` are `{ rejected: true }`; a saved session carries that marker, which is what draws the quiet row with the red bullet on replay. An agent that wrapped up at its turn limit leads with its mark from the [status table](#graceful-max-turns) in place of a bullet, so it never reads as a clean finish. The lead carries the state, so a quiet row has no `Interacted with` and no `✓`/`✗` icon, and a refused dispatch has no status or timer after its description. The agent name is the one accent: a configured agent color is drawn as colored text there, and stays a badge on tinted rows, in FleetView and in the widget. A row is not quiet when the call failed or was blocked, or when its agent ended in `error` or was aborted at its turn limit, whether or not the host flagged the tool result as an error: it keeps the error block at the padding column, with `✗` and the status text in the error color. An expanded row keeps its shaded card. Both read `▸`/`▾ Interacted with … · ✓ done`; export snapshots are unchanged.

The status, elapsed time and tokens are read from the agent record on every render (and the host is asked to repaint once a second while it runs), so the row keeps moving after a background launch instead of freezing on `Running in background`. Expanded, the row shows the prompt, the model and thinking tags (`↳ opus 4.6 · thinking: high`), the transcript link, then the result.

Replay uses the terminal record for that launch id, for the outcome and for the route the run ended on: a tier whose model switched after launch keeps its warning flag and its note after a reload, as on the live row. After `/reload`, the row of an agent that is still running reads that agent's record and activity from the previous instance, so it keeps its live state. A launch without a live record or a known outcome reads `launched in background` without a spinner or timer.

On a crowded row, the description (and `Interacted with` where a row shows it) yields to the agent and its state. The agent's name shortens to leave room for the state: a fallback flag, which is never cut, and at least the first six columns of the status text after it (see [Narrow-width row rules](#narrow-width-row-rules)). A clipped row that keeps its block stays shaded through its ellipsis to the right edge.

#### Narrow-width row rules

Every subagent row renderer (`Agent` rows, the widget, [FleetView](#fleetview), workflow cards, and the workflow dialog) shares the same narrow-width flag and truncation rules:

- **Warning/fallback flags are never cut:** a fallback or degraded-tier flag leads the row; if it no longer fits beside the prefix and body, the prefix and body yield first, then the flag degrades whole to `[fb]` and finally `!` (nothing at width 0).
- **Healthy tier flags drop whole, never shorten:** a healthy `[@tier]` identity flag is dropped completely whenever keeping it would crowd out the row's minimum label or state -- it never degrades to `[fb]` or `!`.
- **Whole-field stat dropping:** secondary columns and stats drop as whole fields before primary text is truncated.

### FleetView

FleetView starts **collapsed**, rendering exactly one line below the editor, with no overflow rows or blank spacer. A failed step counts in the leading `[N failed]` flag, and skipped steps get their own count: `[1 failed] [2/4] steps · 1 skipped` while every other count fits beside it, otherwise folded into the badge as `[2/4] ⊘1`, which leaves the columns to the active title and to the counts that still fit (`[1 failed] [2/4] ⊘1 · 1 cmd` at 30 columns). When every step is done and nothing else is listed or flagged, hosts with a status slot show `✓ 3/3 ctrl+shift+a` in the footer instead of the row; the shortcut and arrows still open the list, and the row returns as soon as other work, an alert or an unfinished step appears. Always-collapsed is deliberate: it saves space even for one agent and avoids resizing when a fan-out crosses a threshold. `ctrl+shift+a` toggles it; the settled explicit choice is recorded as a versioned `subagents:fleet-state` custom entry, outside model context.

Auto-repeat events are ignored. A 300ms quiet period coalesces rapid toggles (net-no-change bursts write nothing); shutdown flushes the final choice before the activation loses its context. This bounds writes per burst, not all-time size of the host's append-only journal. The last valid choice on the active branch survives ticks, widget resets, `/reload`, and restarting/resuming that session. A fresh session defaults to collapsed. Temporary arrow navigation writes no state entry. This uses the fleet's existing focus-aware terminal-input handler, like its arrows and the foreground `ctrl+b` handoff; there is no subagent key-rebinding setting. The handler asks the host which component holds the keyboard and takes a key only when that is the prompt editor: before the list has first been shown in a session, or on a host that does not report the focus, every key is left alone. Todo's `ctrl+shift+t`, monitors' `ctrl+shift+m`, and pi's `ctrl+o` keep their existing roles.

```text
agents: 3 running, 2 queued, 4 done · ~$28.70 · ctrl+shift+a to expand
[1 failed, 2 parked, 1 fallback] agents: 3 running, 1 failed, 2 parked · ctrl+shift+a to expand
```

Counts cover top-level records, including running starts and queued/waiting agents without a session, plus workflow containers (not their children). `steered` counts as done; errors and aborted runs count as failed; stopped runs stay distinct. Successful/stopped records retain the existing four-second linger.

Unacknowledged errors and aborted runs do not expire from the fleet: the UI journals minimal failure identities and acknowledgements, replayed from the active session branch on reload or disk resume. Terminal callbacks and detached-result ingress record failures explicitly, including failures between render ticks. It retains at most 128 detailed alerts (id, agent type, short sanitized description, terminal state and timestamp), never complete records/results/sessions; four durable per-kind overflow counters preserve exact outstanding totals beyond that cap. Overflow contributes to both collapsed and expanded headers, but has no individual navigation rows. Specific overflow ids can still be acknowledged through result consumption. The existing session journal is the identity authority: overflow deduplication/acknowledgement scans it backwards in O(branch length) time and O(1) extra space; checkpoints restore bounded state without replaying all failures. No additional file/global registry or unbounded UI id/ack set is kept. Live record and workflow-owner observation uses weak keys, not retained records; recreated workflow display projections do not rescan acknowledged/overflow identities every tick. Each failure/ack transition writes one bounded checkpoint (up to 128 minimal details plus counters), trading journal bytes for bounded checkpoint replay; no all-time compaction is claimed. Old failures cannot leave a healthy-looking header or hide the widget.

Acknowledged means the existing `resultConsumed` flag was set by inline result delivery, `get_subagent_result`, RPC consume, or successfully closing the failed agent's FleetView conversation. A session-less/restored failure is acknowledged by selecting it to read its error or minimal-metadata toast. Restored workflow failures without a live inspector use the same toast acknowledgement. Merely delivering a completion notice, ticking, or a viewer-open failure does not acknowledge it. Failed workflow containers stay until their inspector closes successfully; paused runs stay blocked until resumed/stopped.

Enabled quota-parked schedules awaiting dispatch count as parked even with no agent record, and clear when dispatched, disabled or removed.

**Stop all:** `ctrl+shift+k` while the prompt editor has focus (the list collapsed or expanded) shows `Press ctrl+shift+k again within 3s to stop every running agent, workflow, and task.`; a second press inside those three seconds stops every running or queued top-level agent, background survivor, workflow run, and running external task (`pi-harness:tasks:v1`), and says how many. Nothing else is touched: a later press re-arms instead, an auto-repeat never confirms, and a scheduled job that has not fired is not running. Claude Code's chord is `ctrl+x ctrl+k`, but pi binds `ctrl+x` to copy. It is the same stop as `/agents -> Stop all running`, and needs FleetView enabled.

Interactive menu reports and confirmations, model explanations, and tier proposal previews open in the transient inspector when available; otherwise they use notifications. See [roster and audit delivery](#roster-and-audit-delivery) for those reports.

**Unified active tasks & steps deck:** FleetView also subscribes to `pi-harness:steps:v1`, `pi-harness:tasks:v1`, and `pi-harness:ui:v1:open` (re-querying steps/tasks on `session_start`, `session_tree`, and `session_compact`) and projects active scheduled subagent jobs alongside agents and workflows. When steps, scheduled jobs, or external tasks are present, the collapsed one-line bar combines the active step badge (`[done/total] <current title>`) with compact live counts (`agents`, `cmd`, `monitor`, `schedule`), auto-hiding when nothing remains and stopping its periodic render timer when only static steps or alerts are shown. Expanding the drawer and pressing `Enter` on the steps row (or emitting `pi-harness:ui:v1:open` with `target: "steps"`) opens a scrollable read-only checklist overlay (`✓`/`●`/`○`/`⊘`/`✗`), and pressing `Enter` on an external task (or emitting `pi-harness:ui:v1:open` with `target: "task"` / `"tasks"`) opens a live-tail output overlay (`k` to stop, `i` to send PTY input when supported, `Esc`/`q` to close) or expands and focuses the Fleet Deck task list when multiple tasks are active. A request with nothing to show (an empty checklist, no task, an unknown `taskId`) opens nothing and leaves `handled` uncalled, so the keyboard stays in the prompt editor and the requester prints its own notice (`/steps`: `No active steps.`, `/tasks`: `No tasks.`). Background subagent completion notices also emit notify-only wakeups over `pi-harness:wakeup:v1:enqueue` so matching `schedule` `timerCondition` waits cancel early while `CompletionOutbox` retains `subagent-notification` delivery.

The checklist shows the arrow-key scroll hint only when it overflows. While the checklist has focus, the fleet hides its selection hint; closing the checklist restores it.

Failed/parked/paused-workflow/fallback counts lead in a shared, uncut flag (see [Narrow-width row rules](#narrow-width-row-rules)); at narrow widths these compact to `[E1 P2 B1 F1]` (failed, parked, blocked/paused, fallback). Compact counts above 99 read `99+`; spaces yield before alerts, so all four still fit at 20 columns (`[E99+P99+B99+F99+]`). Below 20 columns alerts yield in reverse priority (fallback, paused, parked), never ahead of the failure flag; if even its count cannot fit, the marker is `!`, never the misleading `[fb]`. Cost uses record-borne estimates only when `showCost` is on; it is the sum for the agents currently summarized, not a session ledger, and excludes workflow-container spend. Narrow lines drop trailing detail and the hint before leading alerts. An empty fleet still hides entirely; the standalone summary renderer has a one-line zero-count form.

At an empty prompt, `↓` or `←` temporarily reveals the list and starts navigation. `Esc`, selecting `main`, or typing returns to the explicit disclosure choice; dialogs and conversation overlays keep their keys. `ctrl+shift+a` while navigating collapses and returns to the editor. The separate above-editor activity widget (`widgetMode`) and transcript/result/notice renderers are unchanged.

The expanded list sits below the editor. The steps row shows the active title with a single right-aligned progress count. Long titles shorten to fit, and narrower views use shorter keyboard hints.

```
  ← for tasks · ↓ to manage · ctrl+shift+a to collapse
  ● main
  ○ workflow         audit-src                    12/40 agents · 32s · ↓ 26.4k tokens
  ○ general-purpose  Sleep then report 1          ▶ running · 11s · ↓ 13.1k tokens
  ○ general-purpose  Sleep then report 2          ▶ running · 11s · ↓ 13.1k tokens
  ○ general-purpose  Sleep then report 3          ▶ running · 11s · ↓ 13.1k tokens
  ↓ 3 more: 2 running, 1 failed
```

Running [workflows](#subagentworkflow) appear as a single `workflow` row above the agents, carrying their agent counts in place of a description. `Enter` on one opens the same two-pane inspector `/agents → Workflows` does, rather than a conversation overlay. A run's own agents are *not* listed separately — they belong to the run, which reports for them, so they are filtered out of the fleet list, the above-editor widget, the `/agents` menus and `@handle` resolution exactly as nested children are. They are also outside the `maxConcurrent` pool: the run has its own concurrency cap, and routing a fan-out through the session pool as well would let one workflow starve everything else. The agents are ordered earliest-launched first, and only agents you can actually open, or outstanding failures you can inspect, are shown (pending/queued agents with no session yet appear once they start). At an **empty prompt**, press `↓` (or `←`) to move focus from the prompt into the list — the selected row is marked `●`, the rest `○`. The row block stays at five lines once the roster reaches five rows; overflowing lists show a left-aligned, dim `↑ N more: 2 running` / `↓ N more: 1 queued, 1 failed` indicator (arrow in the bullet column, two-space indent, truncated rather than wrapped) that counts the hidden rows by state. The block stays exactly five lines with no blank rows: a scroll edge has one indicator and four agent rows, the middle has both indicators and three rows, so entering or leaving an edge shifts rows by one line and the content below never moves. Each agent row carries its state as a glyph and a word in a fixed first column (`▶ running`, `◦ queued`, `✓ done`, `◐ limit`, `✗ failed`, `✗ aborted`, `■ stopped`), so colour is never the only cue; a spawner's `name` leads the description (`pr-1412: Spec review ...`), the configured thinking level reads `think:high` so it cannot be mistaken for the live `thinking · 4s` activity, and columns are sized from every row, not the visible window. Model, thinking, activity, elapsed, token and cost cells all end on their shared column boundary, including when another row has no activity. A configured-model fallback keeps its shared leading `[fallback]` flag even with `showModel` off; column fitting reserves space for flags on hidden rows too, so scrolling cannot shift the tail. On a narrow terminal the description truncates first, then the activity, thinking and model columns drop (in that order), each to leave 24 columns for the bullet, the name and the start of the description. When the tail still leaves less than that, every agent row turns narrow: the state word shrinks to its mark, separators and column padding collapse to single spaces, the spawner's `name` moves ahead of the agent type (`pr-1412  Agent  Spec review ...`) so the cut falls on the type and description, and the flag of a healthy tier (`[@cheap]`) is not drawn. A narrow row keeps the bullet, the state mark, the name and the elapsed time. Tokens go first and then cost, each only while the name would otherwise get fewer than 24 columns, and both come back as soon as the pane is wide enough: `○ pr-1412  Agent  Spec review of ... ▶ 754s ~$0.8078` at 54 columns, with `↓ 250.0k tokens` back at 55. The layout is decided from the widest cells of every row, hidden ones included, so all rows keep the same cells. A fallback flag stays whole down to about 20 columns; below that the shared leading flag compacts to `[fb]` or `!`, never a sliced fragment, and navigation padding goes last. Only a fallback that happened compacts: the flag of a healthy tier is dropped when it does not fit, here, on the `Agent` row (where it also goes before the status wording would be cut), in the widget (where it stays only beside the whole agent name, and a fallback's flag is never cut) and in the workflow dialog. The selected row renders in the theme's primary text color rather than the muted/dim treatment of the others; an agent with a configured `color` shows its badge there too, bolded. `↑`/`↓` move the selection, `Enter` opens the selected agent's live conversation overlay (it auto-updates as the agent works), and `Esc` (or `↑` above `main`) returns to the prompt. The selection follows its row, not a position: when agents finish or appear between two keys the highlight stays on the same row and `Enter` opens it, and when the selected row itself leaves, the selection moves to the nearest remaining row. Selecting `main` returns to the normal view. Inside the overlay, press `Enter` to steer the running agent — type a message and `Enter` to send it (`Esc` or an empty submit returns), and it redirects the agent the same way the `steer_subagent` tool does. On a running foreground `Agent` call, press `b` to hand that run to the background; the hint only shows where the handoff is available. A viewer stays open when its agent finishes so you can read the final output, and finished agents linger in the list for a few seconds before dropping out. Typing anything at a non-empty prompt behaves normally — the list only captures arrow keys when the prompt is empty. Disable it entirely via `/agents → Settings → Fleet view`.
With [`showModel`](#persistent-settings) on, each row names the model and thinking level it runs at (`▶ running · sonnet 4.6 · think:high · 11s · ↓ 13.1k tokens`, and the above-editor widget writes the level the same way), and a running row says what its in-flight model call is doing (see [Live activity](#live-activity)). On a virtual model such as `router/default` the row reads `router default (routing)` until the first response, then the physical model that answered. The thinking level shown is the session's selected level; a router chain entry's own `thinking` override is not visible to it.

### Fullscreen conversation observer

In fullscreen mode (pi's default), opening an agent from FleetView, `/agents`, or the workflow inspector fills the terminal. Regular mode keeps the centered floating viewer and keyboard controls. Neither mode replaces the main session or pauses either agent. Escape returns to the previous view; while composing, the first Escape cancels the draft.

If the agent finishes while you type, or refuses the message when you send it, the viewer keeps your draft and marks it `✎ unsent`. `Enter` is no longer offered and leaves the draft in place; `Esc` discards it. In a narrow viewer the way out shortens before the mark does: the footer reads `✎ unsent` and `Esc discard` from 20 columns, `✎ unsent` and `Esc` from 12, `unsent Esc` from 10, and `Esc` alone below that (the fullscreen footer is two columns narrower than the terminal, the floating one four). The `✎ steer` marker yields the same way: it shortens to `steer`, then leaves `Esc` alone on very narrow viewers.

In pi's `/settings → TUI mode → fullscreen`, the observer supports:

- Mouse-wheel scrolling. Scrolling up pauses automatic following; reaching the bottom resumes it.
- A single-column scrollbar using pi's `│` track, `┃` thumb, and theme colors. The thumb becomes `█` while hovered or dragged. Track clicks page; holding and moving also drags.
- pi's `/settings → Fullscreen scrollbar` preference applies to the observer: `auto` appears on scrolling or hovering and hides after one second of inactivity; `always` reserves a column and stays visible even when the conversation fits; `hidden` removes the rail and its mouse target. The observer reads the main session's settings when opened, without changing them.
- Clickable footer controls for steering, stopping, Markdown mode, and closing. Stopping still takes two presses, as with `x`.
- The conversation footer drops the line count and long navigation hints as the window narrows. Escape and any pending stop confirmation take priority: `x again to STOP` shortens to `x again` once it no longer fits beside `Esc`, and stays clickable down to 11 columns of footer.
- Keyboard navigation and steering as before. Mouse scrolling also works while composing a steering message.
- The bottom divider stays pinned above the footer (and steering composer when open). While scrolled away, a centered `[ ↓ N new messages · Ctrl+End ]` indicator within the divider counts new conversation messages, not streaming updates. Before any arrive, it reads `[ ↓ Jump to latest message · Ctrl+End ]`. Click it or press `Ctrl+End` to resume following and clear the count, without losing an open steering draft.

Observer mouse events are consumed, including at scroll limits, so they do not scroll, select, or click the main view underneath. Closing restores focus without editing the main prompt. The main conversation can still advance as its agent runs.

This is an initial implementation. Mouse text selection, copy-on-select, link activation, and switching agents without leaving the observer are not implemented. pi's global shortcuts remain host-owned: its fullscreen search searches the main transcript, not the observer. The scrollbar, jump indicator, and mouse controls apply only to fullscreen mode; regular mode retains the original viewer.

### Live activity

While a model call is in flight, the widget, the fleet row and the conversation viewer say what it is doing instead of `thinking…` for as long as it takes:

| Shown | Meaning |
|---|---|
| `thinking · call 2m41s` | the call has been thinking (no text yet) for 2m41s |
| `writing · 3.2k tok` | it is writing text or tool-call arguments; the figure is an estimate (characters / 4) until the provider reports usage |
| `stalled? · silent 2m41s` | no stream event of any kind for 2 minutes (the time is the silence, not the call) |

The widget's activity line and the conversation viewer show that per-call time, labelled `call` or `silent` because the agent's elapsed time is on the line above. When the labelled time does not fit it is dropped whole and the activity word stays. The collapsed and expanded `Agent` row and the FleetView row already carry the agent's total elapsed time, so there the activity is a bare word and the row has one duration: `thinking · 38s · 51.9k tokens`, `stalled? · 5m12s · 51.9k tokens`.

Tools running take precedence (`reading…`, `running command…`). Activity is tracked for spawns made through the `Agent` tool, RPC and mentions, and for foreground and background resumes. Each resume gets fresh text/model-call tracking and turn counts; physical-model labels follow the assistant messages.

### Conversation viewer input

The fullscreen observer uses pi's wheel delta, draggable scrollbar and clickable footer controls (see above). Regular mode keeps the centered floating box and keyboard controls. Both stream the reply being written before it lands in the transcript, and repaint once a second while the agent runs so activity timers count.

### Agent mentions

Subagents are addressable. Every agent has a typeable handle — the agent type, lowercased, numbered when instances collide (`explore`, `explore-2`) — and `@handle <message>` at the prompt talks to that agent, whatever state it happens to be in. Type `@` to pick one:

```
❯ @
  @auth-audit     send message · Explore · running · audit the auth flow
  @explore-2      send message · running · find flaky tests
  @code-review    resume · code-review · check the diff
  @plan           start agent · Software architect agent for designing implementation plans.
  index.ts        src/index.ts                        ← pi's own file rows, still there
  index.d.ts      dist/index.d.ts
```

The handle names the **agent**, not one process, so a single syntax covers its whole lifecycle:

| State | `@explore fix the flaky test` does |
|-------|-----------------------------------|
| running or queued | sends the message into its conversation, exactly as `steer_subagent` would |
| finished | **resumes** it in the background from its existing session, continuing where it left off |
| finished long ago, record evicted | **reopens** its session from disk and continues there |
| never started | **starts** it — by default, through a clone of this conversation ([below](#starting-a-new-agent)) |

No turn is ever spent in the main conversation, and nothing about the mention enters the chat. The answer comes back as the ordinary background-completion notification, so the main model can relay it.

#### Starting a new agent

Claude Code does not start a mentioned agent itself. `@agent-<type>` becomes an *attachment* appending a `<system-reminder>` to your prompt — "the user has expressed a desire to invoke the agent X; please invoke the agent appropriately, passing in the required context to it" — and the main model makes the tool call. There is no tool forcing and no allowed-tools narrowing: the mention constrains *which* agent, not what it is told. So the model writes the agent's prompt, giving it the conversation context a cold spawn lacks.

The cost is a visible turn — the model's reasoning and its tool block, narrating a decision you already made by typing the handle. This extension keeps the mechanism and moves it off-screen. The conversation is copied into a throwaway in-memory session, that clone takes the turn holding only the `Agent` tool, and what it starts is an ordinary top-level agent:

```
@cyan whats your favorite color        →  (nothing in the chat)
  └─ clone of this conversation, off-screen
       └─ Agent(subagent_type: "cyan", prompt: …)
            ▸ Interacted with Cyan Agent @cyan  favorite color        ← widget, fleet row, handle
```

It is a literal clone — the session's own entries and the same system prompt, not [`inherit_context`](#frontmatter-fields)'s text rendering of them — taken from memory and compaction-aware, so what the copy reads is what the main model is working from. The clone gets one tool and one job; it cannot read, write or run anything, because an invisible turn with the full toolset could do invisible work. The agent it starts is attributed to the *real* session, so its transcript and `rootSessionId` land where they would have anyway, and it carries no `tool-use-id` — the main conversation never issued one.

| Mode | `@plan sketch the migration`, with no Plan agent running |
|------|----------------------------------------------------------|
| `model` (default) | a clone of this conversation takes the turn off-screen and calls `Agent`, so the agent starts with a prompt **written from the conversation**. Nothing reaches the chat but a `Prompting @plan…` toast — the wording marks the wait for that turn, where `direct`'s `Started @plan` means it is already running |
| `direct` | the agent starts here, immediately, with your message verbatim as its prompt. No model call at all, so no latency before it begins |
| `off` | `@` means only "attach a file" again |

Either way the started agent honours its own frontmatter — `model:`, `thinking:`, `max_turns:` all apply, since neither path passes them and the agent's config wins. Mentioning something as the very first thing in a session works: there is simply no history to carry, and the clone still runs on your model and system prompt. If it cannot deliver at all — a model can always answer in prose instead of calling the tool — the agent is started directly with your text and the toast says so, rather than leaving you with nothing running.

`model` is also the only mode that works outside the TUI: `pi -p '@plan the migration'` clones, spawns, and reports through the normal completion path, where a direct start would have detached the agent and printed nothing. Messaging and resuming stay TUI-only for that reason, in both modes.

Two things to weigh against `direct`: the clone re-sends the whole conversation, and the agent does not start until that turn finishes.

**Named agents.** The `Agent` tool takes an optional `name`, so the orchestrator can call one `auth-audit` instead of leaving you to tell `@explore-2` from `@explore-3`. A name is *additive*: the type-derived handle is still assigned, so `@explore` keeps reaching that agent rather than starting a second one beside it. Both names share one namespace — an alias can never shadow a live handle or the reverse — and the popup shows one row per agent, under its alias, with the type moved into the description. `steer_subagent` and `get_subagent_result` accept a handle too, so you and the model address agents the same way.

A transcript refused at startup is not reopened by `@handle`; use `Agent` with `resume`, or `steer_subagent`, to revalidate it after resolving the refusal.

**Resuming much later.** Because subagent sessions are persisted by default ([`rememberAgents`](#persistent-settings)), a handle keeps working after the agent's in-memory record is evicted: `@explore anything else?` reopens the conversation from disk. Only the *definition* is re-resolved, so a continuation runs under the agent type's current frontmatter, not the one the first run used. If the type has since been deleted or disabled, the resume is refused rather than falling back to another agent — re-enable it and the handle works again. Names from an evicted agent stay reserved, so a later Explore becomes `explore-2` rather than shadowing something you can still reach; the 100 most recent are kept, and all of them are forgotten on `/new` and session switch. A resumed agent takes those names back, so `@explore` keeps meaning the same conversation. An agent whose session was only ever in memory leaves nothing to reopen, and the mention starts a fresh one instead; if the session file has since been deleted, the mention says so and frees the handle rather than silently sending your message to a new agent.

The grammar mirrors Claude Code's, and is deliberately narrow so nothing gets swallowed by accident:

| Input | Goes to |
|-------|---------|
| `@explore fix the flaky test` | the `explore` agent |
| `@agent-explore fix the flaky test` | the same agent — Claude Code's manual spelling, accepted as a synonym |
| `@main @explore is not a mention` | the main model, with `@main ` stripped — the escape hatch |
| `@explore` (no message) | the main model — a bare handle is never a send |
| `hey @explore look at this` | the main model — only a **leading** mention is routed |
| `@src/index.ts summarize this` | the main model, with pi's normal file attachment |
| `@nosuchagent hello` | the main model, verbatim — no agent, no type, no interception |

While an agent is live its handle addresses *it*, so `@explore` never starts a second Explore alongside a running one — use the `Agent` tool for deliberate parallelism. `@<agent-id>` works too. `main` is reserved and can never be an agent's handle (a type slugging to it gets `main-2`); handles are capped at 64 characters. A handle written as typed always wins over the `@agent-` form, so an agent genuinely called `agent-explore` stays reachable. [Nested subagents](#nested-subagents) are not addressable — they are hidden from every top-level surface and only their owner may steer them, so a handle that would name one starts a fresh top-level agent instead of reaching through that boundary. Suggestions list live agents first, then resumable ones, then startable types — and then pi's own file rows, in the same popup: `@` stays the file picker it always was, and the handles are added to it rather than replacing it. Disable the whole thing via `/agents → Settings → Agent mentions`.

A `direct`-mode start takes the non-tool spawn path shared with the scheduler and cross-extension RPC, so — like those — it writes no `.output` transcript. That is the trade for skipping the model call: a `model`-mode start goes through the real `Agent` tool and keeps everything. Live tool activity and the turn counter are *not* part of that trade — a direct start renders them like any other agent. A mention-*resumed* agent goes through the full resume wiring and keeps both in either mode.

Individual agent calls and control tools (`get_subagent_result`, `steer_subagent`, `stop_subagent`) render compact single-line rows in the conversation, folding status onto the header line. An `Agent` row is shown here as its expanded or failed card writes it; collapsed, it is the quiet line [above](#the-agent-tool-row), led by the status bullet in place of `▸ Interacted with` and the icon:

| State | Header + summary |
|-------|------------------|
| **Running** | `▸ Interacted with Plan @plan  desc · ⠹ searching… · 5s · 12.4k tokens` |
| **Completed** | `▸ Interacted with Plan @plan  desc · ✓ done · 12s · 33.8k tokens` |
| **Wrapped up** | `▸ Interacted with Plan @plan  desc · ◐ wrapped up (turn limit) · 45s · 89.1k tokens` |
| **Stopped** | `▸ Interacted with Plan @plan  desc · ■ stopped · 8s · 12.4k tokens` |
| **Error** | `▸ Interacted with Plan @plan  desc · ✗ error: timeout · 4s · 12.4k tokens` |
| **Aborted** | `▸ Interacted with Plan @plan  desc · ✗ aborted (max turns exceeded) · 1m02s · 102.3k tokens` |
| **Interaction** | `▸ Interacted with @plan · Type: Plan \| Status: completed \| Tool uses: 3 \| 12.4k tokens \| Duration: 12.3s` / `▸ Interacted with @plan · error: …` |

Completed results can be expanded (ctrl+o in pi) to show the full agent output inline.
Single collapsed notices use the matching run's shorter `@name` when available. Statistics
drop as whole fields on narrow screens. Expand to see the description and one set of stats.

For a new `Agent` call, transcript directory and initial entry creation must succeed before the child is queued or started. A setup error fails the call without launching a child; subsequent streaming writes remain best effort. Nested `Agent` calls report the setup error inline.

By default, foreground and background agents each stream their full conversation to a per-subagent transcript — a JSON-lines file at `$XDG_STATE_HOME/pi-subagents/<cwd>/<session>/tasks/<agent-id>.output` (default `~/.local/state/pi-subagents`, on macOS too; owner-only `0700`). Set `PI_SUBAGENTS_TRANSCRIPT_DIR` to an absolute path to use that directory as the root instead (it wins over `XDG_STATE_HOME`). It is kept off the OS temp dir because tmpfs and `systemd-tmpfiles` wipe that on Linux; the root falls back to `<os-tmpdir>/pi-subagents-<uid>` when the chosen dir cannot be created or written, and a transcript whose first write hits `ENOSPC`/`EROFS` is retried there instead of failing the `Agent` call. That fallback (`pi-subagents-<uid>`, else `pi-subagents-<uid>-<hash>`, one stable dir per user) is used only if it is a real directory you own; only if both names are refused does a fresh private `mkdtemp` dir take over. Shortly after each session start (off the startup path), session dirs (transcripts plus saved workflow scripts and journals) with no activity for 30 days are deleted: at most 1000 session dirs are examined per start, resuming from a cursor so successive starts sweep the whole root. A transcript relocated to the temp root by a full disk is left to the OS temp cleaner. Pruning only ever deletes pi-shaped session dirs (a `tasks/` holding only `*.output`, `*.workflow.js` and `*.workflow.jsonl` files) and only in a root carrying the `.pi-subagents-root` marker pi writes into a root it creates. A pre-existing `PI_SUBAGENTS_TRANSCRIPT_DIR` is used as is (not chmod'ed, not pruned) until you create that marker file in it to opt in. The live session, its fork source, and any session its records or eviction notes still point at are kept (those dirs are touched at session start). Background-agent spool files under `detached/` stay in the temp root. Set `output_transcript: false` on a custom agent to write no transcript path or file for it, or set `outputTranscript: false` in `subagents.json` to make transcripts opt-in for the whole project (frontmatter overrides the project default). This governs **only** the transcript: it is independent of `persist_session` (the pi session on disk), and it does not affect `isolation: worktree` (which commits the agent's work to a git branch) or `memory:` (durable files) — set those accordingly if the goal is to keep a run off disk entirely. Background agent completion notifications collapse to one line, with pi 1.0 drawing the `▸`/`▾` marker and toggling on click (the renderers draw none of their own):

```
✓ Find auth files · 3 tools · 12.4k tokens · ~$0.0042 · 4.1s         collapsed
3 agents finished · ✓ a, ✓ b, ✗ c                                   collapsed, grouped
```

The leading mark is the agent's mark from the [status table](#graceful-max-turns), with `✗` for one that ended in `error` too, as its row, FleetView and the widget draw it: a stop is not a failure. A stopped agent is still published on `subagents:failed`, and both the `<summary>` of the `<task-notification>` the LLM receives and the themed notice name who stopped it: `stopped by user` or `stopped by parent (stop_subagent)` (dropped whole before the name at narrow widths, and shown on the detail line when expanded).

Expanded, a notice adds `↻3 · 3 tools · 12.4k tokens · 4.1s`, the result preview, and the transcript as an OSC 8 hyperlink labelled `transcript ↗` (the path follows it as plain text). A group expands to one block per agent, plus a total when `showCost` is on. The LLM receives structured `<task-notification>` XML for parsing, while the user sees the themed visual. When a child settles with non-plan task todos left `deferred` on its session branch (`rpiv-todo-state`), the completion notification flags `<summary>` with `[deferred-by-child]` and includes a `<deferred-by-child>` block (outside `<result>` so result truncation never clips it) listing each deferred todo and reason, and the visual notice renders `[deferred-by-child]` and those items when expanded. Settled inline/polled reads (`Agent`, `get_subagent_result`) carry the same `[deferred-by-child]` block. Plan items (`source: "plan"`) and todos resolved before the child settles are not flagged.

A failed agent whose session survived is resumable: a provider or credential error (e.g. a transient `!command` API key failure) ends its turn but keeps the whole transcript. Its collapsed notice reads `✗ desc · resume <id> to continue · ...`, and both the expanded notice and the `<task-notification>` `<summary>` say `transcript intact; resume agent <id> to continue`. A run that failed before it had a session carries no such hint.

**Compact completion presentation.** When `@nredd/pi-compact-tools` answers the `pi-harness:entry-renderers:v1:query` event at session start, the parent-model `subagent-notification` message is still delivered identically (same payload, `steer`/`triggerTurn`, batching, and consumption bookkeeping) with `display: false`, and one `subagents:completion` custom entry per finished agent carries the presentation data. Its entry renderer forwards the completion into the matching visible `Agent` row (repainting it in place both live and on replay) and returns `undefined` so Pi adds no standalone row or spacer; when no visible `Agent` row exists (scheduled, cross-extension spawns, workflow, or post-compaction completions), it falls back to rendering the standalone notification block so details are never lost. Presentation entries are TUI-only (`ctx.mode === "tui"`) and active only while `compact-tools` grouping is enabled: in RPC, print/JSON, or headless (`hasUI: false`) runs, without `compact-tools`, or when `/compact-tools group off` is active, `subagent-notification` keeps `display: true` and no `subagents:completion` entries are appended.

**Compaction recovery.** If stock Pi compaction retains the hidden `subagent-notification` but drops its preceding `subagents:completion` entry, the extension rebuilds the missing presentation from the retained notice during compaction and replay. It avoids duplicating retained entries and uses the standalone fallback when no `Agent` row remains. A visible notice shared by several completions hides only those whose entry is still retained, so one whose entry was dropped is painted by the notice. The model notice is unchanged.

## Default Agent Types

| Type | Tools | Model | Prompt Mode | Description |
|------|-------|-------|-------------|-------------|
| `general-purpose` | all 7 | inherit | `append` (parent twin) | Inherits the parent's full system prompt — same rules, CLAUDE.md, project conventions |
| `Explore` | read, grep, find, ls | `@cheap` | `replace` (standalone) | Fast codebase exploration (read-only); an unbound/unavailable tier visibly inherits the parent by default, or refuses under `modelResolution` `error` |
| `Plan` | read, grep, find, ls | inherit | `replace` (standalone) | Software architect for implementation planning (read-only) |

Built-in `Explore` has a 12-turn soft cap. Choose `quick` for one targeted lookup,
`medium` (default) for nearby references, or `very thorough` for multiple locations
and naming conventions. Breadth changes what it looks for, not the turn budget.
`Explore` is prompted to give `path:line` findings in at most 300 words unless asked
for more, and mark unfinished searches or truncated reports `INCOMPLETE`.

The lower of the caller and definition turn caps wins for the `Agent` tool,
scheduled jobs (resolved when they fire), and `subagents:rpc:spawn` (`options.maxTurns`).
For built-in `Explore`, requesting `40` still gives `12`, while requesting `3` gives `3`.
An explicit `0` means unlimited but cannot override a finite cap. The project
`defaultMaxTurns` is only a fallback when neither side specifies a cap.

Turn 12 steers `Explore` to wrap up. The default five grace turns allow up to 17
ordinary turns; a run still without a report then settles as incomplete (no extra turn).
`graceTurns` changes that allowance globally. Replacing the built-in definition also
replaces these defaults. `Plan`, implementation agents and review roles are unchanged.

The `general-purpose` agent is a **parent twin** — it receives the parent's entire system prompt plus a sub-agent context bridge, so it follows the same rules the parent does. Explore and Plan use standalone prompts tailored to their read-only roles.

Default agents can be **ejected** (`/agents` → select agent → Eject) to export them as `.md` files for customization, **overridden** by creating a `.md` file with the same name (e.g. `.pi/agents/general-purpose.md`), or **disabled** per-project with `enabled: false` frontmatter.

## Custom Agents

Define custom agent types by creating `.md` files. The frontmatter `name:` is the `subagent_type` and dispatch identity, falling back to the filename when absent; `display_name` only changes the UI label. Claiming a default agent's name overrides it.

Agents are discovered from four locations (higher priority wins):

| Priority | Location | Scope |
|----------|----------|-------|
| 1 (highest) | `.pi/agents/<name>.md` | Project — pi's config dir; authoritative, and where `/agents` writes |
| 2 | `.agents/agents/<name>.md` | Project — the shared cross-tool `.agents` workspace (same convention as `.agents/skills/`) |
| 3 | `$PI_CODING_AGENT_DIR/agents/<name>.md` (default `~/.pi/agent/agents/<name>.md`) | Global — available everywhere |
| 4 (lowest) | Paths declared by an installed pi package | Package — see [Shipping agents in a pi package](#shipping-agents-in-a-pi-package) |

**Project agents need project trust.** `.pi/agents/` and `.agents/agents/` are project-supplied, so they load only when pi trusts the project (`/trust`, a saved decision, `defaultProjectTrust: "always"`, or `--approve`). In an untrusted project (including `--no-approve`) both roots are skipped unread: they cannot override or disable a global or package agent, and a malformed file there is never read, so it neither warns nor loads. Global agents and packages configured globally stay available; packages configured only by the project's `.pi/settings.json` are gated by the same decision. The decision is pi's canonical one, `ctx.isProjectTrusted()` at `session_start` (so `--approve`/`--no-approve` and `/trust` override a saved `trust.json`), which this extension never reads itself. Activation runs before that answer exists, so it loads global and globally configured package agents only; the first `session_start` loads the project roots and re-registers the `Agent` tool so its description and `subagent_type` list match, before any provider turn. This gates reading project *agent definitions* (and a project `agent-tool-description.md`); the extension still reads operational project settings such as `.pi/subagents.json` before trust is known. A nested subagent applies its parent's decision, including after a spawn with a custom `cwd`: the decision for the parent's config root travels with that root through every later generation, and never extends to the custom working directory. The `/agents` menu writes new project agents to `.pi/agents/`, which an untrusted project does not list. Trusted projects keep the order above.

Project-level agents override global ones with the same name, so you can customize a global agent for a specific project. If both project locations define the same name, **`.pi/agents/` wins** — `.pi` stays the project authority; `.agents/agents/` is an additional read location for projects that keep their agent assets in the `.agents` workspace. The global location follows the upstream `PI_CODING_AGENT_DIR` env var — set it to relocate all pi-coding-agent state (agents, skills, settings) to a custom directory. An agent's name is its frontmatter `name:`, falling back to the filename, so two files can now claim the same one — the later load wins, and the warning below names the file that took over.

An unreadable or unparseable agent file is skipped, not fatal — a warning names the file and the error. If it was overriding a same-named agent, a second line names the file that loads instead.

### Example: `.pi/agents/auditor.md`

```markdown
---
color: red
description: Security Code Reviewer
tools: read, grep, find, bash
model: anthropic/claude-opus-4-6
thinking: high
max_turns: 30
---

You are a security auditor. Review code for vulnerabilities including:
- Injection flaws (SQL, command, XSS)
- Authentication and authorization issues
- Sensitive data exposure
- Insecure configurations

Report findings with file paths, line numbers, severity, and remediation advice.
```

Then spawn it like any built-in type:

```
Agent({ subagent_type: "auditor", prompt: "Review the auth module", description: "Security audit" })
```

### Frontmatter Fields

All fields are optional — sensible defaults for everything.

| Field | Default | Description |
|-------|---------|-------------|
| `description` | filename | Agent description shown in tool listings |
| `name` | filename | **The agent's type** — what `subagent_type` and `@handle` address. Claude Code's rule: the filename doesn't have to match, so `blubb.md` with `name: code-review` dispatches as `code-review`. Omit it and the filename is used. Any value works except one containing `:`, which Claude Code reserves for plugin-scoped identifiers — such a file is skipped with a warning. Two files may declare the same name; the later load wins, as a filename clash always did |
| `display_name` | the type | Label shown in the UI (widget, agent list, badges) — cosmetic only, and independent of `name`. Claude Code has no equivalent; a file that sets only `name` badges as its type, unchanged |
| `color` | — | Background color for the agent name badge in the Agent tool header, widget, FleetView, and conversation viewer. Supports Claude Code's `red`, `blue`, `green`, `yellow`, `purple`, `orange`, `pink`, `cyan` (the values its own default theme uses); quoted six-digit hex such as `"#8B5CF6"`; and Agency Agents aliases (`amber`, `teal`, `indigo`, `gold`, `neon-green`, `neon-cyan`, `metallic-blue`, `violet`, `rose`, `lime`, `gray`/`grey`, `fuchsia`, `slate`, `navy`). Badge text is black or white, whichever clears 4.5:1 against the rendered background — Claude Code uses one inverse color for every badge. Invalid values render no badge and preserve each surface's existing theme foreground |
| `tools` | all 7 | Which tools the agent can call. Built-in names (`read, grep, …`), `*` / `all` (all built-ins), `none`, and `ext:<extension>` / `ext:<extension>/<tool>` selectors for extension tools. See [Tool & extension scoping](#tool--extension-scoping) below |
| `extensions` | `true` | Which extensions to load for the agent. `true` (all defaults), `false` (none), or an explicit list: `[mcp, "/abs/path.ts", "*"]`. See [Tool & extension scoping](#tool--extension-scoping) below |
| `exclude_extensions` | — | Extension denylist applied after `extensions:` — exclude wins. Plain names only (case-insensitive), no paths or `*`. Useful with `extensions: true` to drop one extension (e.g. `pi-notify`) |
| `skills` | `true` | `true` inherits the parent's skills; `false` inherits none. A comma-separated list preloads **only** those skills into the system prompt and does not inherit the rest (see [Skill Preloading](#skill-preloading) for discovery locations) |
| `memory` | — | Persistent agent memory scope: `project`, `local`, or `user`. Auto-detects read-only agents |
| `disallowed_tools` | — | Comma-separated tools to deny even if extensions provide them |
| `isolation` | — | Set to `worktree` to run in an isolated git worktree, or `off` to refuse one even when the caller passes `isolation: "worktree"` (frontmatter is authoritative). Workflow scripts are the exception: as in Claude Code, only their `agent()` option decides. `none`, `no`, and `false` are accepted spellings of `off` |
| `model` | inherit parent | Default exact `provider/modelId`, [tier](#model-tiers) such as `@cheap`, or [legacy alias](#machine-local-model-aliases). An explicit `Agent({ model })` selection overrides this default. Configured values are never fuzzy matched |
| `thinking` | inherit | Default thinking level: off, minimal, low, medium, high, xhigh, max — an explicit `Agent({ thinking })` overrides it for that run. Actual availability depends on your pi version and model; pi clamps unsupported levels down |
| `max_turns` | unlimited | Max agentic turns before graceful shutdown. `0` or omit for unlimited |
| `notification_result_chars` | global cap | Per-type completion-notice result cap, reduced further by the global cap and batch share. Nonnegative integer; `0` carries only the truncation pointer for a nonempty result. Does not change `get_subagent_result` |
| `persist_session` | `subagents.json` `rememberAgents` (default `true`) | Persist this subagent as a normal pi session instead of keeping the session in memory only; overrides the `rememberAgents` project default in both directions. It records its spawning session as parent, so it nests under it in `/resume`. The subagent's `.output` transcript is still written either way unless `output_transcript: false` |
| `output_transcript` | `true` (or `subagents.json` `outputTranscript`) | Write this subagent's `.output` transcript; when set, overrides the `subagents.json` `outputTranscript` default. Set `false` to write no transcript file or path. Governs only the transcript — independent of `persist_session`, `isolation: worktree`, and `memory:` |
| `session_dir` | pi default | Optional session directory when `persist_session: true`; omitted uses pi's normal session location, and relative paths resolve from the agent cwd. A session outside the parent's session directory (this override, or `isolation: worktree`) is listed separately, so it shows as a root instead of nesting |
| `allowed_subagents` | none | Opt in to scoped nested `Agent`, `get_subagent_result`, `steer_subagent`, and `stop_subagent` tools. Omitted / empty / `none` / `false` = no nesting; `all` (or `"*"` / `true`) = any enabled agent; comma-separated list = only those agent types |
| `prompt_mode` | `replace` | `replace`: body is the full system prompt (no AGENTS.md / CLAUDE.md inheritance). `append`: body appended to parent's prompt (agent acts as a "parent twin" — inherits parent's AGENTS.md / CLAUDE.md) |
| `inherit_context` | `false` | Fork parent conversation into agent |
| `run_in_background` | — | Pin this agent to background (`true`) or foreground (`false`). Omit to follow `backgroundByDefault` |
| `isolated` | `false` | Hermetic specialist mode: forces `extensions: false` + `skills: false` + drops `ext:` selectors. Only built-in tools. Distinct from `isolation: worktree` (filesystem) |
| `enabled` | `true` | Set to `false` to disable an agent (useful for hiding a default agent per-project) |

Frontmatter is authoritative for `inherit_context`, `run_in_background`, `isolated`, and `isolation`. An agent file's `model` and `thinking` are portable defaults: an explicit `Agent({ model, thinking })` selection overrides either for that run. With no explicit thinking level, the definition wins; if it has none either, no level is passed and pi picks one at session creation (the per-model setting, else `defaultThinkingLevel`, clamped to the model), which does not follow the parent's live level. Only the `@mention` clone path starts from the parent's `ctx.thinkingLevel`. Model selection additionally follows the [`agentModels`](#per-agent-models) precedence. Other `Agent` tool parameters only fill fields the agent config leaves unspecified. Other spawn paths differ per field:

- `isolated` holds on every spawn path, including `@handle` mentions, workflows and [cross-extension RPC](#driving-subagents-from-another-extension).
- `isolation` holds on every path except workflows: as in Claude Code, only the script's `agent()` option decides there.
- `inherit_context` applies only to `Agent` tool and nested spawns, including default-mode `@handle` mentions, which spawn through the `Agent` tool. As in Claude Code, where only a fork inherits the conversation, every other spawn starts fresh unless its caller asks: workflow children and scheduled runs never inherit, and an RPC caller opts in with `inheritContext`.

**Explicit non-tier tool inputs can use fuzzy names.** These pick the newest matching model; configured pins and tier/alias members remain exact. Numeric version runs retain their order and multiplicity before scope filtering or ranking: `sonnet-5-5` can match `claude-5-5-sonnet`, never `claude-4-5-sonnet`, `claude-5-sonnet` or `claude-5-6-sonnet`. A missing requested version is an error, not a neighbouring generation. Dots and dashes are equivalent; a major-only query can still select the newest minor within that major. A bare family name such as `"opus"` matches several ids; exact ids and [aliases](#machine-local-model-aliases) still win first, otherwise the candidates are narrowed to pi's `enabledModels` (when any candidate is enabled), then ranked by parsed version, newest first, then by match score. Ties use the lexicographically smallest case-sensitive `provider/model` identity, independently of registry order; exact id ties use the same ordering without scope filtering. An unresolved explicit input lists that same narrowed candidate set, so it does not suggest models the dispatch path would reject. Versions are read from `claude-<family>-<n>[-<n>]` (`claude-opus-4-6`, `claude-opus-5`; a trailing `-YYYYMMDD` is a date, not a minor) and `gpt-<n>[.<n>]-<variant>` (`gpt-6.1-sol`); Gemini IDs also rank numerically, by major and minor for dotted versions and by major alone for element-named versions. IDs with no recognised scheme rank after every versioned one. Previously the shortest id won, so `"opus"` resolved to `claude-opus-5` even with `claude-opus-4-6` enabled and `claude-opus-5` not.

Agent spawn/results and completion notices echo the resolved `provider/model` identity from the run's retained selection, including nested results and resumes. Scheduled and quota-parked results echo none: they reselect at fire time. A literal virtual model is labelled as a routing alias with an unknown physical response model, not as proof of a physical leaf. Tier notes retain their existing admitted/answered provenance. Only identity strings are echoed, never registry model objects or credentials; identity alone does not trigger a fallback warning.

**Exact configuration, convenient tool inputs.** Agent definitions, `agentModels`, tier members and legacy alias candidates resolve exactly, without version ranking or provider retry. An unavailable configured pin inherits the parent with a visible note by default; `modelResolution.onUnavailable: "error"` refuses it instead. Explicit literal/fuzzy tool inputs retain fuzzy matching and unresolved names remain errors; `@tier` and legacy aliases follow `modelResolution`. Built-in Explore uses `@cheap`; bind it globally or in the enterprise manifest. Unbound tiers inherit with disclosure by library default; personal configurations should set both resolution policies to `error`. During enterprise migration only, built-in Explore's unbound `@cheap` can use the existing `modelAliases["claude-haiku-4-5"]` exact candidates as a static cheap tier. An explicit `cheap` binding always wins, including when unavailable; no neighbouring tier or newer model is inferred. User-pinned legacy Explore definitions retain the exact `anthropic/claude-haiku-4-5` compatibility binding. Users who pin Explore explicitly through `agentModels` (e.g. the owner's `agentModels.Explore`) are unaffected. The [automatic router example](../subscription-router/examples/subscription-router.json) includes a quota-balanced `cheap` tier.

### Read-only agent discovery

`list_agents` is default-off. A non-isolated agent must explicitly include `list_agents` in its
`tools:` CSV AND set `allowed_subagents`. Neither `tools: all`, inherited extension tools, nor
`allowed_subagents: all` alone grants discovery. `disallowed_tools: list_agents` wins.

```yaml
tools: read, list_agents
allowed_subagents: code-reviewer, Explore
```

The parameterless tool binds the caller internally and returns JSON metadata for its root
orchestrator and the caller itself. Immediate siblings and direct children appear only if their
enabled types pass the caller's effective `allowed_subagents` list. Standalone top-level agents
are siblings only of other standalone top-level agents; parentless workflow workers are siblings
only within the same execution, even if two runs share a displayed workflow ID. Nested agents
share only the parent run that spawned them, not cousins or descendants of their siblings. A
missing, settled, or replaced parent run makes a nested caller's roster unavailable. Workflow
workers and their descendants also need a running workflow execution. Roster reads are denied
while the workflow is paused and restored on resume. When that run settles, workers
still in startup are stopped. No other root, process, user, payload, transcript or result is queried.
Entries contain `id`, opaque `run` (renewed on resume), `handle` (type label for unnamed nested
children), `type`, `status` (`queued`, `running`, `finished`, `error`), and `assignment`.
Discovery still works at the nesting depth cap; it grants no delegation, sibling steering,
mailbox, wake or resume capability. Existing ownership checks are unchanged.

At most 32 entries and 16 KiB of serialized UTF-8 JSON are returned, with `truncated: true`
when either cap cuts the roster. Assignments are limited to 160 code points and handles and type labels to 64 code points
(never splitting a surrogate pair). Control/terminal syntax is removed and markup boundaries JSON-escaped.
Every display value is **untrusted data**, never instructions or approval. A truncated view is
not a complete fleet census.

Discovery is **not exempt from Plan**. The inherited child policy evaluates every call and may
allow or deny it; the bundled Plan policy currently denies this injected tool when it lacks the
source metadata needed for admission. Read-only metadata does not override that decision.
Hosts without the root-scoped roster API or an active caller/root identity return an explicit
`Agent roster unavailable` error rather than inspecting a global registry.

#### Roster and audit delivery

The root orchestrator uses `/agents roster` for bounded metadata across its root, without
adding another model tool schema. `/agents audit` inspects the retained audit suffix as `{events, truncated}`, capped at the same 16 KiB (oldest events dropped, `truncated: true`). Both cause no model turn. The caller's own row is listed right after the root row and counts against the caps. A child resolves its type grants once per run (re-resolved on resume), so agent files edited mid-run apply to the next run.
Interactive inspection opens in the transient inspector when available and otherwise uses notifications. Headless inspection writes no session entry and reaches no model context: print and JSON modes write the plain report text to stderr, and RPC mode sends a `notify` request.

Each successful roster read appends `{version, sequence, kind, caller, run, time, data: {count}}`
to a manager-owned, root-keyed in-memory log (`kind: "roster.read"`, `version: 1`). Only the
latest 128 immutable-by-copy events per root are retained; old entries are evicted, never edited.
The store accepts at most 32 roots, then refuses new roots explicitly; existing roots remain
readable. Reading the audit store neither appends audit entries nor emits events. The log has no timers,
model calls, message storage or persistence across extension reload/process exit. Future audit
kinds extend the typed `RootAuditEventMap` without changing this envelope or resetting sequences.
This is trusted in-process extension code, not an OS sandbox against malicious same-UID code.
Live multi-agent usefulness and relay-versus-mailbox costs are unmeasured; messaging is absent.

### Nested subagents

Nested delegation is default-off. Set `allowed_subagents` only on a non-isolated custom agent that owns a real fan-out responsibility:

```yaml
---
tools: read, grep, find
extensions: false
allowed_subagents: support-file-finder, support-callsite-tracer   # or `all`
---
```

**The allowlist is a privilege boundary, not just a routing hint.** A child runs with *its own* `tools:`, `extensions:`, and `isolated:` — the parent's restrictions are not inherited — so delegation grants the parent the union of what the listed agents can do. The read-only agent above can write and run commands through any listed agent that can, and `all` reaches every enabled agent including `general-purpose`. Choose the list as carefully as you would choose `tools:` itself; that is the main reason this is default-off.

`allowed_subagents` is runtime-enforced. A comma-separated list restricts nesting to those types; `all` (or `"*"` / `true`, matching how `extensions:` and `skills:` take booleans) allows any enabled agent; omitted, empty, `none`, or `false` means no nested tools are injected at all. The same holds when a listed allowlist resolves to no enabled agent (every name missing or disabled, or `all` over an empty registry): the child gets no nested tools and the prompt says nesting is off, instead of an `Agent` tool whose only advertised type is `none`. Unknown, disabled, and out-of-list types are rejected rather than falling back — regardless of the project's [fallback agent](#persistent-settings) setting, so a configured fallback can never hand a nested caller an agent outside its allowlist — and a nested `model:` is validated against [Model Scope](#model-scope) exactly like a top-level spawn. Result, resume, steering, and stop operations are ownership-scoped, so a parent can control only its own children. They take the child's id or its current run id (shown in the `run` field when the optional `list_agents` roster lists that child; resume replaces it), with one leading `@` and surrounding spaces ignored. An id with a recorded successor forwards to that successor, which must still belong to the parent; a handle, a top-level agent's id or another parent's child answers not found. Nested records remain internal to that parent and do not appear in top-level tools, lifecycle events, or agent UI — so when a parent finishes, is stopped, or ends a resumed turn, its nested children are stopped with it. They do write their own `.output` transcript (subject to the same `output_transcript` gate; see the transcript path below), filed under the root session's directory alongside their ancestors', so a nested run can still be inspected after the fact. Their token usage is folded into every ancestor's totals up to the top-level agent (lifecycle events, completion notifications, `/agents`), so nested spend stays attributable at any depth even though the children themselves stay hidden. A nested result that ends `stopped`, `aborted`, or `steered` is labelled as partial, the same guarantee top-level results carry.

**Background work inside a subagent ([#1490](https://github.com/nredd/pi-harness/issues/1490)).** A nested `Agent` call blocks and returns the child's result inline by default; a frontmatter `run_in_background: true` on the nested type is ignored. Pass `run_in_background: true` (with or without `resume`) to detach it instead: the call returns at once with the child's `Agent ID` and includes the `Output file:` path only if already available. The child runs under the same depth cap, process budget and model-tier admission as a blocking one, with no signal tied to the tool call. Its completion is delivered to its parent, the subagent that started it. A subagent's run does not settle while a background child it started is running or queued: each time it ends a turn, including a structured-output retry, the run waits for the next child to finish and prompts it with that child's id, type, status, transcript path when available, and result (worded as `get_subagent_result` would fetch it, which marks it read; reading it earlier with `get_subagent_result` does the same, so no result arrives twice). The run settles once nothing it started is outstanding, which is what the top-level session does when a completion notice starts its next turn. On session switch, only running background roots and descendants of surviving owners continue. Stopped subtrees are signalled before worktree teardown; cancellation does not join borrowers, so child tool shutdown can overlap cleanup. When the parent settles any other way (stopped by its own parent or a human, the turn cap, a failure) or ends a resumed turn, its outstanding background children are stopped with it, like every nested child. A subagent under Plan mode stays foreground-only: `run_in_background: true` returns an error. The `workflow` / `Workflow` / `SubagentWorkflow` tools, including another extension's, still return an error when a subagent calls them: a workflow reports to the top-level session's card and notification. A child gets a refusing `SubagentWorkflow` stand-in for this (one short tool definition), since the real tool is excluded and core would otherwise answer "Tool SubagentWorkflow not found" before the refusal could run; an isolated or `extensions: false` child gets no workflow tool at all. Goal and loop tools from `pi-session-kit` stay parent-only. Eligible children can own monitors for the repo-owned finite exit-only local check (`make check` or the same command using the selected absolute system path, `timeout_s <= 3600`, no `match`, no `wake: true`, matching canonical worktree, live-run bound, and unconditionally denied under Plan mode) and wait for their wakes; root-only GitHub CI waits and merge admission stay at the root session. Exact `argv` plus canonical worktree admission is not an OS sandbox: inherited `env`, child-subprocess `$PATH`, and repo-owned Makefile/test code still run in the child's trust domain. See the [session-kit monitor documentation](../session-kit/README.md#monitor).

**Nested transcript paths (#1593).** A blocking nested `Agent` call (spawn or `resume`) with a transcript leads its result with `Output file: <path>` and sets `details.outputFile`; a resume appends its turns to the same transcript first. When the nested type's transcripts are off (`output_transcript: false`, or `outputTranscript: false` in `subagents.json`) the line says `Output file: none` and why, and no file is written: the opt-out still wins.

The hard cap is depth 2 by default: main session (0) → subagent (1) → nested child (2). Change it project-wide with `maxSubagentDepth` in `subagents.json` (or `/agents → Settings → Nested depth`); `0` or `1` turns nesting off everywhere. An agent already at the cap gets no nested tools at all — not even `get_subagent_result`, since it can never own a child. A child must independently set `allowed_subagents` to delegate again; isolated agents never receive nested tools.

Nested children occupy no slot in either per-session pool — their parent already holds one, and queueing them behind it would deadlock a parent waiting on its own child. They do take a lease from the [process budget](#process-budget) when it is on, which reserves slots for them so that cannot deadlock. The depth cap bounds how *deep* nesting goes, not how *wide*: a parent's only limit on concurrent children is that each spawn costs it a turn. Pair `allowed_subagents` with a `max_turns` on that agent if you want a hard ceiling on its fan-out.

**Depth-2 review delegation.** The default depth already allows main session (0) → implementation agent (1) → reviewer (2). Give the implementation agent an explicit allowlist naming only the reviewer, and leave the reviewer without `allowed_subagents`, so it is a leaf:

```yaml
---
# ~/.pi/agent/agents/implementer.md
allowed_subagents: code-reviewer
---
```

The implementer then calls `Agent({ subagent_type: "code-reviewer", ... })` in the foreground and gets the review inline. With the process budget on, its slot stays held while the reviewer runs, and the reserve keeps reviewers startable when every top-level slot is an implementer waiting on one.

Because a subagent session never activates this extension (that is what keeps a child from building a second agent manager, and it is why nested tools are injected directly instead), a subagent also gets none of the extension's other surfaces: no `/agents` command, no cross-extension RPC handlers, no `subagents:ready` event.

### Tool & extension scoping

`extensions:` decides **which extensions load**, `tools:` decides **which tools surface to the LLM**. They compose:

```yaml
# Default (both omitted): all extensions load, all 7 built-ins surface

tools: read, grep, find           # narrow to listed built-ins; extensions still load
tools: "*"                        # all 7 built-ins (alias: `all`)
tools: none                       # zero built-ins (alias: `""`)
tools: "*, ext:mcp/search"        # built-ins plus one extension tool

extensions: false                 # no extensions load
extensions: [mcp]                 # only mcp loads
extensions: [builtin:mcp, builtin:codemode]  # pi's built-in MCP + codemode
extensions: ["*", "/abs/foo.ts"]  # all defaults plus one path-loaded extension

exclude_extensions: pi-notify     # everything except pi-notify (with extensions: true)
exclude_extensions: builtin:mcp   # everything except pi's built-in MCP

# Specialist: load one extension, expose only one of its tools, keep built-ins
extensions: [mcp]
tools: "*, ext:mcp/search"

isolated: true                    # hermetic: built-ins only, no extensions/skills/context
```

The embedded `Explore` and `Plan` definitions use only `read`, `grep`, `find`, and `ls`, with `extensions: false`. They deliberately omit `bash`: a prompt cannot make an unrestricted shell read-only. Their tool restriction is an enforced child-tool surface, not an operating-system or filesystem sandbox; custom overrides must choose any extension selectors deliberately.

A few rules the examples don't make obvious:

- `extensions:` is the sole loading authority. `ext:foo` in `tools:` narrows what surfaces; it can't load `foo` on its own. Mismatches fire `extension-error:…` warnings.
- Any `ext:` entry flips extension tools to an explicit allowlist — unnamed extensions still load (handlers fire) but expose no tools. So `tools: "*, ext:mcp/search"` exposes only `search` from `mcp`, nothing from any other extension.
- Extension names match case-insensitively (`[Mcp]` = `[mcp]`); tool names in `ext:foo/bar` stay case-sensitive.
- pi's built-in extensions (`builtin:mcp`, `builtin:codemode`, `builtin:tool-search`) load in subagents as they do in the main session, so with `extensions: true` **every subagent starts its own set of `mcp.json` servers**, which stay up until the subagent's session is disposed (on quit, or ~10 minutes after it finishes). Address them by the full `builtin:` name — bare `[mcp]` matches a third-party extension named `mcp`, not the built-in — and narrow their tools with `ext:builtin:mcp/<tool>`. MCP tools are reached through codemode (or `tool_search` for `deferred` servers), so an `ext:` allowlist must name that bridge too, as pi's `--tools read,codemode,'mcp__*'` does: `tools: "read, ext:builtin:codemode, ext:builtin:mcp/mcp__radius__search"`. Opt out per agent with `exclude_extensions: builtin:mcp`, or everywhere with `-builtin:mcp` in pi's `extensions` setting; starting pi with `--no-mcp` keeps MCP out of subagents too, and `--no-extensions` keeps all three built-ins out. MCP tools stay undeclared until codemode or `tool_search` reaches them, as in the main session, and a codemode script can only call tools inside the agent's scope. Out-of-scope tools are blocked but can still appear in codemode's `searchTools()` and `tool_search` results.
- Subagents inherit the parent session's **project trust**: in a project you did not trust, a subagent loads none of its `.pi` extensions or settings and never starts the servers in its `.pi/mcp.json`. A subagent spawned into another directory (RPC `cwd`) treats that directory as untrusted.
- Extensions that register tools **lazily** work too. MCP-backed extensions typically can't enumerate their tools until their servers connect, so they register from `session_start` or `before_agent_start` rather than at load. Subagent scoping is re-derived as tools appear, so these surface normally — including under `ext:` selectors, which keep narrowing correctly no matter when a tool shows up.
- Extensions bound into a subagent see **both ends** of that session's lifecycle: `session_start` when the agent starts, `session_shutdown` (reason `quit`) when its session is disposed — on quit, and when its record is evicted (10 minutes after its result was consumed, 60 after it finished if nobody read it). Release per-session resources there; anything left armed outlives the session it belongs to. Handlers are given three seconds on quit, after which teardown proceeds regardless.
- An explicit path selects the entries Pi resolves for that file or package directory. Other packages with the same entry filename stay unselected.
- An installed **package** extension matches by its package short name (`@scope/pi-subagents` → `[pi-subagents]`), in addition to its path-derived name (a package whose entry is `src/index.ts` also answers to `[src]`). A directory entry counts too: `pi-web-access` declares `./dist`, pi loads `dist/index.js`, and it answers to `[pi-web-access]` as well as `[dist]`. Prefer the package name — the path-derived one is incidental.
- Plain `tools:` typos refuse before the child starts work: `tools: reed, grep` fails spawn and resume with an error naming the unknown built-in(s) instead of starting an under-tooled agent.
- `exclude_extensions:` wins over `extensions:` and over `ext:` selectors — an excluded extension never loads and a `tools: ext:` entry can't pull it back. Plain names only (no paths, no `*`); a name matching nothing fires an `extension-error:…` warning.
- `exclude_extensions:` is **not a sandbox**: excluded extensions' factory code still executes once during loading. Exclusion suppresses their tools and their bound lifecycle hooks (`pi.on` handlers like `session_start` only fire for extensions bound to the session), but not other load-time side effects — a factory that subscribes directly to the shared `pi.events` bus stays live. Don't rely on it to contain an untrusted extension.
- Array and string forms are equivalent: `[a, b]` == `"a, b"`.

**How an agent's scope is advertised.** The Agent tool description lists every available agent with a `(Tools: …)` suffix, and that suffix is what the orchestrator reads when deciding where to route work. It names the **built-in scope** and the extension tools the agent declares through `ext:` selectors. An agent that declares none is flagged `+ extension tools` without a list (extensions may register lazily, see above, so undeclared tools can't be enumerated when the description is built):

| `tools:` | extensions loading | suffix |
|---|---|---|
| omitted, `*`, or `all` | yes | `* + extension tools` |
| omitted, `*`, or `all` | `extensions: false` or `isolated: true` | `*` |
| a list of built-ins | yes | e.g. `read, grep + extension tools` |
| a list of built-ins | no | that list, e.g. `read, grep` |
| `none` with `isolated: true` or `extensions: false` | no | `none` |
| `none`, or only `ext:` entries | yes, no selectors | `no built-ins, extension tools only` |
| built-ins plus `ext:foo/a, ext:foo/b` | yes | `read + foo(a, b)` |
| built-ins plus bare `ext:foo` | yes | `read + foo tools` |
| built-ins (or `*`) plus several `ext:` entries | yes | e.g. `read, grep, find + pi-dev-tools(git_log, gh_api) + pi-web-access tools` |
| only `ext:` entries | yes | `no built-ins + foo(a)` |

`ext:` selectors are grouped per extension in declaration order. A narrowed extension lists its tool names; a bare `ext:foo` renders `foo tools`, and narrowing wins over a bare selector for the same extension, as at run time. `disallowed_tools` names are removed from the lists, and an extension left with nothing listed, or named in `exclude_extensions`, is omitted (an agent left with no built-ins and no extension tools renders `none`). Agents with no `ext:` selector keep the unlisted text above, and `isolated` or `extensions: false` agents never list extension tools. The suffix is the same in full, compact and custom template modes. It describes declared scope only, with no runtime scoping change: a listed name is not proof the extension is installed or registers it.

When the effective built-in set lacks `bash` (including `disallowed_tools: bash`), the shared suffix adds `; no built-in shell: cannot run bash commands`. This applies to every type in full, compact and custom-template type lists. It does not claim extensions cannot execute commands: an extension may supply `ssh_exec` or another command tool. Put stronger restrictions in the agent description's **first sentence** so compact mode preserves them, e.g. `no shell/ssh: cannot run commands`. Shell-less prompts should require a FIRST-turn explanation, before tool calls, when a task needs unavailable commands. This is prompt guidance, not a dispatcher classifier.

`Agent` has no per-call tool-override flag. Use a shell-capable type for command work; do not ask a restricted researcher to acquire `bash`.

#### Required tools

`required_tools` (an optional list of tool names on `Agent`, top-level or nested, and `requiredTools` on RPC spawns) refuses a spawn or resume before the child starts work if any named tool is unavailable to that child. It is strictly a precondition check and never grants tools.

- Refused up front, before any session exists (and before a worktree or queue slot, except the depth-dependent nesting case below, which the runner decides once the cap is known): a built-in the agent's `tools:`/`disallowed_tools:` leave out, a workflow tool (`SubagentWorkflow`, `Workflow`, `workflow`), an orchestration tool the agent cannot receive (`Agent` and its siblings need `allowed_subagents` and nesting to be possible for this child: not at the depth cap, `maxSubagentDepth` above 1 and at least one enabled allowed type; `list_agents` needs BOTH `tools: list_agents` and `allowed_subagents`), and any non-built-in tool when extensions are off (`isolated` or `extensions: false`).
- Extension tools are checked on the bound session, after `session_start` and before the first prompt, against the live `ext:` scope. **Contract: a required extension tool must be registered by the end of `session_start`.** A tool that registers later (e.g. in `before_agent_start`, or after a `session_start` connect the extension does not await) is refused even if the child would have had it by its first turn. The refused session gets the normal `session_shutdown` and disposal, so nothing armed in `session_start` outlives it.
- A resume checks the live session's registered tools and the definition's `tools:` the same way; a typo'd `tools:` entry refuses both, including an `@handle` resume (answered as a `Could not resume` notice).
- Cannot be combined with `schedule`, and a quota-blocked background spawn that sets it fails instead of parking (a parked job cannot carry it).
- A `deferred` or `codemode`-exposed tool must already be active or have an active `codemode` or `tool_search` bridge in scope. `model-only` tools are directly callable.
- Under `pi-plan-mode`, a required tool the run's Plan gate refuses on every call (e.g. `edit`) is refused at spawn and at resume, judged by the gate that run will get: a resume after the parent left Plan is not held to the last run's gate. `bash`, `powershell` and `ssh_exec` are probed with benign reviewed commands (`pwd`, `Get-Location`; `ssh_exec` with two hosts), so only a tool-level Plan block refuses them and every shell call stays gated per command. A `codemode` or `tool_search` bridge Plan blocks does not count as a bridge. A tool registered with `hidden` exposure counts as missing.
- Workflow `agent()` calls cannot declare required tools: that is out of scope here and left as a follow-up. Agent-definition checks (unknown `tools:` built-ins) still apply to workflow children.

The last two rows are separate because zero built-ins is not zero tools: `tools: none` alongside `extensions:` still surfaces every extension tool, so calling it `none` would understate what the agent can do. Without the `+ extension tools` flag, a custom agent configured to search the web through an extension would read as web-less.

### Shipping agents in a pi package

Declare agents and saved workflows under `pi.subagents` in the installed package manifest.
Package resources rank below every local agent, require explicit declaration, and can be narrowed
with `packageAgents` / `packageWorkflows`. The complete manifest, trust, precedence and
troubleshooting guide is [here](#shipping-subagents-in-a-pi-package).

## Tools
### `Agent`

Launch a sub-agent.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `prompt` | string | yes | The task for the agent |
| `description` | string | yes | Short 3-5 word summary (shown in UI) |
| `name` | string | no | Memorable name for this agent (`auth-audit`), addressable as `@name` and accepted by `steer_subagent`/`get_subagent_result`. Additive — the type-derived handle is still assigned |
| `subagent_type` | string | yes | Agent type (built-in or custom) |
| `model` | string | no | Model — `provider/modelId`, [machine-local alias](#machine-local-model-aliases), or fuzzy name (`"haiku"`, `"sonnet"`). Resolved tolerantly (`.`/`-` and a trailing date stamp interchangeable) with provider fallback |
| `thinking` | string | no | Thinking level: off, minimal, low, medium, high, xhigh, max (availability depends on pi version and model) |
| `max_turns` | number | no | Soft turn cap. The lower of this value and the definition cap wins; if neither is set, the project default applies. |
| `run_in_background` | boolean | no | Defaults to `true`; `false` blocks and returns the result inline, until [`ctrl+b`](#sending-a-foreground-agent-to-the-background) hands it to the background |
| `resume` | string | no | Agent ID to resume a previous session. The resumed run gets a fresh `max_turns` budget; its existing model and thinking level remain in effect, so this call's `model` and `thinking` are ignored. An evicted agent whose session was persisted ([`rememberAgents`](#persistent-settings)) is reopened from disk like `@handle`, under a NEW agent id with the model selected anew and the lower of this call's `max_turns` and the agent definition's cap applied. It runs only in the background: with `run_in_background: false` the call is refused and says so. The old id keeps resolving to the newest id of that conversation, so a second resume while it runs is answered with that id and status instead of reopening the file twice, and the chain survives the new record's own eviction. The result names the reopened session file, which is the transcript; no `.output` file is written for it |
| `isolated` | boolean | no | No extension/MCP tools |
| `isolation` | `"off"` \| `"worktree"` | no | `worktree` runs in an isolated git worktree; `off` (the default) does not. Absent from the schema entirely when `worktreeIsolation: false` |
| `cwd` | string | no | Working directory for the agent: absolute, `~/`-prefixed, or relative to the session cwd. Default: the session cwd. With `isolation: "worktree"`, the worktree comes from the repo containing it; see [Worktree Isolation](#worktree-isolation). Not combinable with `schedule` |
| `inherit_context` | boolean | no | Fork parent conversation into agent |
| `required_tools` | string[] | no | Tool names the child must have (e.g. `["bash", "read"]`); refuses the spawn or resume before the child does any work if one is missing. A precondition check only: it never grants tools. See [Required tools](#required-tools). Not combinable with `schedule` |

### `SubagentWorkflow`

Run a deterministic script that orchestrates many subagents. Returns a task id immediately. The run continues in the background and notifies on completion.

The workflow card follows the terminal width. In narrow windows the header keeps the run name and outcome together, dropping elapsed time and shortening counts first. A running workflow shows the agent count.

After a run from `--subagents-workflow-file` finishes, its transcript entry shows the header plus any child errors, routing alerts and size warning. Press `ctrl+o` to expand the phase tree and logs, including after reload.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `script` | string | no | The workflow source. Must begin with `export const meta = { name, description }` |
| `scriptPath` | string | no | Path to a script file. Takes precedence over `script` and `name` |
| `name` | string | no | A saved workflow — `<name>.js` in `.pi/workflows/`, `.agents/workflows/` or `<agent dir>/workflows/`, carrying an `export const meta` declaration |
| `args` | any | no | Passed through to the script as the `args` global, verbatim |
| `resumeFromRunId` | string | no | Replay an earlier run in this session — its unchanged leading `agent()` calls return their recorded results instead of spawning |
| `title` / `description` | string | no | Accepted and ignored, as in Claude Code — a workflow is named by its `meta` block |

At least one of `script` / `scriptPath` / `name` is required; `scriptPath` wins over `script`, which wins over `name`. Each invocation's script is persisted to the session directory and its path returned, so iterating means editing that file and re-running rather than resending the source. A saved workflow reports its own file instead, so the same loop works on it — project `.pi/workflows/` shadows a same-named global one. Those directories are ordinary folders that may hold other scripts, so only files carrying the `export const meta = { name, description }` declaration are listed or resolved; naming anything else reports that it is not a workflow rather than running it. The check is a regex over the source — nothing in the file is executed to make it, and even a real parse evaluates only the `meta` object literal, in an empty `node:vm` context with a 1s bound.

```js
export const meta = {
  name: 'auth-audit',
  description: 'Find routes missing auth checks, then verify each finding',
  phases: [{ title: 'Scan' }, { title: 'Audit' }],
}

phase('Scan')
const listing = await agent('List every route file under src/routes/. One path per line.')
const files = listing.split('\n').map(s => s.trim()).filter(Boolean)
log('auditing ' + files.length + ' files')

phase('Audit')
return await pipeline(
  files,
  file => agent(`Audit ${file} for missing auth checks.`, { label: `audit:${file}` }),
  (found, file) => agent(`Try to REFUTE this finding about ${file}: ${found}`, { label: `verify:${file}` }),
)
```

Concurrency is capped at `max(1, min(16, cpus - 2))` — the run's own limit, independent of the session's `maxConcurrent` pool, which its agents do not enter. There are 1000 agents per run and 4096 items per `parallel`/`pipeline` call.

**Full guide:** [here](#scripted-workflows) — how the model writes the script for you, how to edit and re-run it, how to save one as a reusable named workflow, plus the complete `agent()` option reference, recipes and troubleshooting.

### `get_subagent_result`

Check status and retrieve results from a background agent (renders compact `Interacted with <@handle|id> · Type: … | Status: …` rows in chat).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `agent_id` | string | yes | Agent ID to check |
| `wait` | boolean | no | Wait for completion |
| `verbose` | boolean | no | Include full conversation log |

Cancelling a `wait: true` call (for example, with `Esc`) stops only the wait. The background agent keeps running, and its completion notification still arrives normally. The tool declares `readOnlyHint: true`, so [Plan mode](../plan-mode/README.md) admits it by default.

`get_subagent_result`, `steer_subagent` and `stop_subagent` read `agent_id` through one lookup, in this order: the exact agent id (an id that was reopened answers as the id it continues under), a run id, a `SubagentWorkflow` Task ID, a handle or name in any letter case (as typed, then without an `agent-` prefix), then an evicted agent's saved history by the name it had. An evicted agent's id is answered before any run id or name. One leading `@` and surrounding spaces are ignored. An id beats a name, and a live agent beats saved history by name, so a steer of an evicted agent's name reopens it as `@name` would and a read reports what became of it. An exact id that names a nested child is final: it never falls through to another agent's name that spells it. To `get_subagent_result` and `steer_subagent` a nested or workflow child answers `Agent not found: "<input>". It may have been cleaned up.`; `stop_subagent` answers `No agent or workflow "<input>", so there is nothing to stop.` for it, and only `stop_subagent` acts on a Task ID. `get_subagent_result` also reads a survivor that another session left running; `steer_subagent` and `stop_subagent` reach only this session's survivors, since they act through its manager.

### `steer_subagent`

Send a message to an agent, like Claude Code's `SendMessage` (renders compact `Interacted with <@handle|id>` rows in chat). A running agent is interrupted after the current tool execution. A queued agent (waiting on `maxConcurrent`) accepts it too: the result says it was queued, and it is delivered into the agent's first turn when it starts.

A finished agent (`completed`, `steered`, `aborted` at the turn limit, or `error`) is resumed instead: the call runs `Agent` with `resume` set to that agent, `run_in_background: true` and `message` as the prompt, so the result is a background resume's (`Agent resumed in background.`, the agent id, a completion notice to follow) and its full history is kept. That includes reopening an evicted agent's persisted session under a new id (see `resume`). A stopped agent (`stopped`, by the user or by [`stop_subagent`](#stop_subagent)) is refused, not resumed. An agent whose own file sets `run_in_background: false` resumes in the foreground, as `Agent` would. Nested agents keep their own scoped `steer_subagent`, which still only steers a running child.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `agent_id` | string | yes | Agent ID to steer |
| `message` | string | yes | Message to inject into agent conversation |

### `stop_subagent`

Stop a running or queued background agent, like Claude Code's `TaskStop` (renders compact `Interacted with <@handle|id>` rows in chat). A steer asking an agent to stop is read only after its current tool call and can be ignored; this cannot. It goes through the same stop as a viewer's `x`: the run is aborted at once, its current tool call gets the abort signal, and it starts no further tool call, so the record ends `stopped`. The tool returns that state (type, tool uses, tokens). A running agent then sends one completion notice, flagged `stopped by the parent with stop_subagent` rather than `STOPPED BY THE USER`, carrying its partial output and, under worktree isolation, the branch its changes were saved to. It counts as read like any `stopped` notice (see [Completion notice results](#completion-notice-results)). A queued agent never starts, frees its place in the queue, and sends no notice; it still emits `subagents:failed` with `status: "stopped"` so event listeners see it end.

`agent_id` takes an id, handle or name, like `steer_subagent`, and reaches a background agent that survived a session switch. A `SubagentWorkflow` Task ID stops that run and its agents, and its notice says `Stopped by the parent with stop_subagent`. An unknown id, or one that is no longer running, is an error that lists every running or queued agent (id, `@handle`, status, description) and workflow run. Ownership is unchanged: a nested or workflow child is not reachable from the top-level tool. A nested parent gets its own scoped `stop_subagent` for its own children. Like the other orchestration tools, it is excluded from a child's tools unless the child sets `allowed_subagents`. A stopped agent is not resumed by `steer_subagent`. The tool declares `readOnlyHint: true`, so [Plan mode](../plan-mode/README.md) admits it by default: it edits nothing and starts nothing, it only ends work already running, so a planning session can still stand a fan-out down. A second stop of the same agent says it is already `stopped`, and of a workflow still unwinding, that it is already stopping. Runs of another extension's `workflow` tool are outside this package, and the tool description says so: The extension providing that tool must stop its own runs.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `agent_id` | string | yes | Agent ID, handle or name to stop, or a `SubagentWorkflow` Task ID |

## Commands

| Command | Description |
|---------|-------------|
| `/agents` | Interactive agent management menu — agent types, running agents, scheduled jobs, workflow runs, settings |
| `/agents propose-tiers` | Preview exact [model tier](#model-tiers) bindings from registered router profiles; never writes settings |
| `/agents apply-tiers` | Review and confirm saving proposed [model tier](#model-tiers) bindings to global settings |

`/agents → Workflows` (shown only when [workflows](#persistent-settings) are on) opens a framed two-pane inspector over a run, with two levels of depth:

```
 audit-src
 Dynamically discover files under src/ and audit each …                    1/3 agents · 32s

 ╭ Phases ──────────┬ Discover · 1 agent ──────────────────────────────────────────────╮
 │ ❯ ✔ Discover 1/1 │ ❯ ✔ discover:src Opus 5 (1M context) · 26.4k tok             25s │
 │   2 Audit    0/2 │                                                                  │
 │   3 Verify       │                                                                  │
 │   4 Synthesize   │                                                                  │
 ╰──────────────────┴──────────────────────────────────────────────────────────────────╯
 ↑↓ select · ⏎ open · f filter · x stop · esc close · c convo
```

The overview puts the phases on the left (a phase shows its number until it finishes, then `✔`/`✘`) and the selected phase's agents on the right. `⏎` opens one: the agents move to the left pane and the right becomes that agent's **Prompt**, **Activity** and **Outcome**, with `⏎` now expanding the prompt and `esc` going back a level rather than closing. `↑↓` (or `j`/`k`) move and `f` cycles the state filter, naming it in the pane title. The dialog opens as a centered overlay, like the conversation viewer in regular mode; the frame sizes itself to what it holds, between six rows and twenty-two, so a three-agent run is not twenty rows of nothing and a two-hundred-agent one scrolls inside the pane. Long titles truncate with `…` rather than tearing it. With more than one workflow in the session it asks which, newest first.

The run itself takes five keys, and the footer offers each only while it can actually do something:

| Key | What it does |
|-----|--------------|
| `x` | Stop the run. Live runs only — a settled one has nothing left to stop |
| `p` | Pause / resume. Pausing stops *starting* agents; ones already running are left to finish, because killing model work mid-turn throws away everything it has spent. Held time is subtracted from the run's elapsed clock |
| `s` | Skip the selected agent: its `agent()` call returns `null`, exactly as a terminal failure does, and the row renders skipped. Offered while the agent is queued or running |
| `r` | Retry the selected agent: the child is stopped and the same call runs again, so the script's `agent()` promise is still the one waiting and gets the new answer. Running agents only — once a call has settled its value is already the script's, and a re-run would have nowhere to put one. The row then reads `attempt 2 · user retry` |
| `c` | Open the selected agent's **conversation** — the same live, scrolling viewer a fleet-list row opens, over the dialog, which hides itself underneath and comes back when you close it. The one key here that shows something rather than changing the run, so it works at both levels and on an agent that has already finished; reading what a child actually did is most of why anyone opens the inspector. Offered once the child has a record to open, which excludes a queued agent and one replayed from the resume journal. Records are swept ten minutes after they finish, and the key says so rather than opening an empty viewer |

A skip requests a stop immediately for an agent in the runner, or wakes an agent held at a pause. The inspector marks the row skipped and `agent()` returns `null` only once the runner and any cleanup settle. During model admission, the skip settles when admission returns, even if the model was refused. An agent parked behind the concurrency limit takes its skip when it reaches the front of the queue. Later `agent()` calls in the same workflow can still start; the inspector cannot retry the skipped call itself.

A retry clears the previous conversation link. The `c` action becomes available again when the new attempt reaches the runner; a retry that fails before then has no conversation link.

### CLI flags

| Flag | Description |
|------|-------------|
| `--subagents-workflow-file=<path>` | Run a workflow script at session start |

The workflow entry renderer tells `pi-compact-tools` when it draws a card. See its [grouping rules](../compact-tools/README.md).

Use the `=` form. The bare `--flag value` spelling consumes the next argument, so `pi --subagents-workflow-file review.js "do the thing"` would take the prompt as the flag's value. Composes with headless mode: `pi -p --subagents-workflow-file=review.js`. With no tool call to attach to, the run renders as a session entry and its result is handed to the model as context for its next turn.

The `/agents` command opens an interactive menu:

```
Running agents (2) — 1 running, 1 done     ← only shown when agents exist
Stop all running (1)                        ← only shown while something runs or is queued
Agent types (6)                             ← unified list: defaults + custom
Create new agent                            ← manual wizard or AI-generated
Settings                                    ← max concurrency (background + foreground), max turns, grace turns, join mode
```

- **Running agents** — select one to open its live conversation viewer. While it's still running, press `Enter` to open the steering composer, then `Enter` again to send a message that redirects the agent (same mechanism as the `steer_subagent` tool; `Esc` or an empty submit returns). On a live foreground run, press `b` to hand the same session and in-flight work to the background without stopping or restarting it — the blocked `Agent` call returns the agent ID and the run notifies on completion like any background agent. Press `x` (then `x` again to confirm) to stop/abort it — including **background** agents, which a global Esc can't unambiguously target (Esc still stops a blocking foreground `Agent` call, but no longer reaches one that has been handed off — `x` here does). A stopped agent reports its partial output flagged as incomplete, not as a completion. `m` cycles how much of the transcript renders as Markdown — see [Viewer markdown](#persistent-settings).
- **Stop all running** — after a confirmation, stops every running or queued top-level agent, background survivor of a session switch, and workflow run (with its agents), the same as the FleetView stop-all chord. A scheduled job that has not fired yet is not running and is left alone.
- **Agent types** — unified list with source indicators: `•` (project), `◦` (global), `▪` ([package](#shipping-subagents-in-a-pi-package)), `✕` (disabled), explained by a legend naming only the badges actually on screen. Each row shows the agent's model, and the highlighted agent's full description appears below the list — prefixed with the declaring package's name for a `▪` agent, since the badge alone doesn't say *which* package. The model column names the winning configuration source and outcome, including the selected identity when it differs. It shows `(unavailable, fallback: inherit)` only for actual parent fallback, and `(error; no dispatch)` when selection refuses under the configured policy. Every detail menu offers **Explain model**, a read-only configuration preview showing precedence, shadowed defaults, exact tier binding and failure policies. Select an agent to manage it:
  - **Default agents** (no override): Eject (export as `.md`), Disable
  - **Default agents** (ejected/overridden): Edit, Disable, Reset to default, Delete
  - **Custom agents**: Edit, Disable, Delete
  - **Disabled agents**: Enable, Edit, Delete
- **Eject** — writes the embedded default config as a `.md` file to project or personal location, so you can customize it
- **Disable/Enable** — toggle agent availability. Disabled agents stay visible in the list (marked `✕`) and can be re-enabled
- **Create new agent** — choose project/personal location, then manual wizard (step-by-step prompts for name, tools, model, thinking, system prompt) or AI-generated (describe what the agent should do and a sub-agent writes the `.md` file). Any name is allowed, including default agent names (overrides them)
- **Settings** — configure max concurrency (background and foreground), default max turns, grace turns, and join mode at runtime

## Record retention

A finished agent's record (and the session behind `get_subagent_result` and `steer_subagent`) is kept for **10 minutes once its result was consumed** (fetched with `get_subagent_result`, or delivered inline to a blocking caller) and **60 minutes from completion while nobody has read it**. After that the record is evicted (its live session is released), and the manager keeps an in-memory note for the rest of the session, with no count cap: `get_subagent_result` answers `Agent "<id>" (<description>) completed, evicted after N min; transcript: <path>` followed by the agent's result text (or a failed run's error), capped at 32000 characters with a marker naming the transcript for the rest (the capped text stays in memory for the session; the transcript file is pruned after 30 idle days, see the transcript setting, so the pointer can go stale while the text cannot), instead of `Agent not found`, and an `Agent` `resume` or `steer_subagent` that has no persisted session to reopen prefixes that note with `Cannot resume agent "<id>": no saved session is left to reopen.` A `resume` or `steer_subagent` of an evicted agent whose session was persisted reopens it instead (see `resume` above). The path is the `.output` transcript when one was written, else the session file. A nested or workflow child leaves no note, so it stays `Agent not found` to these top-level tools after eviction as before it. When the sweep evicts a top-level agent whose result was **never read**, the parent also gets a `subagent-reaped` message on its next turn (no turn is triggered) carrying that note (when a result or error text was kept it is still returned by `get_subagent_result <id>`, capped, and reopening the session is optional; otherwise the message says it left no result text), so the loss is announced instead of discovered by a later lookup; a read result, a failure whose whole text the completion notice already carried, an agent whose latest run never started (stopped while queued, refused on an already-aborted signal, or failed before the runner began; a resumed one included), a result handed to a blocking caller inline (a foreground resume included), a nested or workflow child, and a record cleared at a session boundary send nothing, and neither does a sweep on a manager a session switch left behind for its running survivors (its `pi` is stale, so the send is dropped; not announced from there, and the new session's manager does not know those records). Running and queued agents are never evicted. Notes and their retained result text are kept for the whole session with no count cap, and so are the reopenable-by-name tombstones up to a per-session safety bound of 5000 (oldest dropped first); all are cleared on `/new` and `/resume`, like the records. An agent whose tombstone the bound dropped keeps its note and result, and `Agent` `resume` or `steer_subagent` on it answers `Cannot resume agent "<id>": dropped by the per-session tombstone bound; reopen <sessionFile> manually.` A background agent that finishes while its session is switched away (`/new`, `/resume`, `/reload`) leaves the same note, kept once its result is delivered to the reopened session, so the id in its notice still resolves. When it also has a saved session, the delivery registers it as reopenable too, so `resume` or `steer_subagent` on that id continues the conversation instead of reporting that no session is left; a name already held by a live agent, an evicted conversation or a reserved survivor stays with its holder, and the id then answers `Cannot resume agent "<id>": its name "<handle>" now belongs to another agent, so its saved session was not kept reopenable.` For tests, `PI_SUBAGENTS_CONSUMED_TTL_MIN` and `PI_SUBAGENTS_UNREAD_TTL_MIN` override the two windows in minutes (fractions and `0` allowed; read when the manager starts); the sweep then runs as often as the shorter window needs, but not more than once a second.

**Resume after a process restart.** Reopening the saved parent session does not restart any child or re-emit its lifecycle or completion notices. `get_subagent_result` reports a child last saved as running as `interrupted by a process restart` and shows its child-session path. A terminal child still reports its last recorded status and any saved result. Live and detached records, and actual eviction or detached-delivery notes, take priority over saved diagnostics.

If the saved child session still exists, explicitly call `Agent` with `resume` and `run_in_background: true`, or call `steer_subagent` with the old ID. Either continues the saved conversation with your new prompt under a new ID, including for a child interrupted mid-run. Earlier IDs resolve to the newest one across restarts, including through a symlinked session directory. After the transcript is deleted that still holds for rows that journaled its canonical path; older rows that spelled it differently cannot be linked once the file is gone. On-disk child sessions require [`rememberAgents`](#persistent-settings) or a per-agent `persist_session` override. An `.output` file alone is not enough to resume. A missing child session stays a historical lookup, and a resume or steer returns an error naming the missing file. `get_subagent_result` returns the saved diagnostic as a tool error (`isError: true`) when the last recorded status is `running` or startup could not validate the recorded child transcript, including when the file is missing. A completed saved child with no such refusal still returns its stored result successfully (`isError: false`). Unknown IDs and refused resumes or steers also return tool errors. Recovery requires the file to resolve inside the directory the child session was created in, as journaled with its record (a worktree child uses the worktree's settings, which can differ from the parent's uncommitted ones), or the one current settings give for the child’s original working directory (including an explicit `cwd` or worktree), and its header to name this exact parent session. A journaled directory vouches only for the transcript it was journaled with (when both rows journaled a canonical form, those must match, whatever the spelling; otherwise the same spelling, one row's canonical form matching the other's spelling, or one file both spellings resolve to now): a later row for the same ID naming another transcript is checked against current settings alone. Trust boundary: the journaled directory comes from the parent session file, so a tampered row can widen the allowlist to any directory. It counts only when the same row saved an absolute working directory; a row without one (legacy rows included) is checked against the directory current settings give. That buys only a bounded read (at most 64 KiB, in 4 KiB steps) of the named file's header; a reopen still needs that header to name this exact parent session and the saved working directory. The file must also still resolve to the canonical path journaled with its row (older rows: the one startup validated), so a link retargeted since, even to a valid copy in the same directory, is refused as no longer resolving to its recorded transcript. That includes a symlinked session directory moved and re-pointed after the row was written. A `/fork` or imported parent cannot reopen the original parent’s child. A saved child whose transcript was written less than 120 seconds ago is reported as possibly still running in another process whatever its last recorded status, since a lost or truncated journal row cannot prove its writer stopped; the refusal says how long to wait before retrying in the same parent session. `get_subagent_result` labels that refusal `as of session start`, since only a resume or steer rechecks the write age. A transcript timestamp in the future (clock skew, a synced or restored volume) cannot rule out a live writer on a clock ahead of this one, so it is reported as possibly running too: the refusal names the skew and asks to wait it out plus 120 seconds, or, past a 24-hour wait, to reset the file's timestamp once no process writes it. A transcript whose writer claim (below) names a live process is reported as possibly running the same way, however old its last write. A live in-process survivor still takes precedence.

**Exclusive writer claims.** A live-holder refusal names the claim or takeover-lock path. On a verified local Linux PID domain and time namespace, a different recorded start time also permits takeover when the recycled PID equals this process's PID.

On macOS, takeover requires the same host, the same verified boot-session UUID (`kern.bootsessionuuid`), `kill(pid, 0)` returning `ESRCH`, and a transcript-directory mount explicitly marked `local` by `/sbin/mount`. A PID that is still in use always refuses, even if another process has since recycled it. A failed probe or an unverified mount also refuses; remove the claim by hand once its writer has exited.

A claim or takeover lock from another or unknown PID namespace or boot is never recovered automatically: there is no trusted host-wide liveness mechanism, and a PID absent from this namespace may still be live elsewhere. Verify the holder is gone before manually removing the exact path named in the refusal. A different or unknown time namespace prevents PID-reuse recovery, but does not prevent recovery when `ESRCH` proves the PID is gone in the same verified PID domain.

Every run that writes a persisted child transcript (a spawn, an in-process resume, a reopen after a restart) first publishes `<transcript>.writer` beside it, exclusively and atomically (written to a staging file, then linked into place, so a failed write leaves no partial claim; on a volume without hard links, such as exFAT, it is created in place instead, a claim cut short reads as unreadable and refuses, and a failed write removes its own), naming its pid, host and available process identity (on Linux, PID namespace, boot id, verified time namespace and canonical unsigned decimal `/proc/self/stat` start time; on macOS, boot UUID), and removes it when the run returns, fails or is cancelled. Both fresh publication and stale takeover serialize under `<transcript>.writer.takeover`, so a split rename cannot expose a vacant claim path to a concurrent publisher. Fresh persisted child transcripts journal a `subagents:writer-claim` custom entry as line 2; restart validation checks that marker in the child transcript itself (without trusting the parent session file) and refuses legacy or unclaimed transcripts that lack it. Every run also records a size/identity watermark on its in-memory session before releasing the claim, and the next in-process resume checks it under the claim to detect changes in path, inode or size since settle; same-size edits to the same inode are not detected. The run writes the canonical path the claim covers: a fresh session created through a linked session directory is created in the real directory instead, a reopen opens the canonical path, and an in-process resume of a session written through a link is refused, so retargeting a link mid-run cannot move the writes away from the claim. A reopen takes the claim and holds a validated read descriptor on the canonical file, pinning its inode against reuse. Parent-journal reopens also recheck the transcript's parent ownership, directory, marker and write age. Detached-spool reopens instead check the writer claim and the marker, before and under the claim; they do not check parent ownership, configured directory or write age. Reopens refuse when their pathname checks detect a replacement or link redirection, but neither restart validation nor the core open is bound to the pinned descriptor. A second writer is refused with `child session is in use (writer claim held by pid N; remove <transcript>.writer once it has exited): <file>`, whether it runs in another process or this one, and a transcript a live process holds is refused however long that process has been idle (a long tool call) or whatever its modification time says. A claim or `<transcript>.writer.takeover` lock left by a crash is taken over or retired automatically only on a verified local macOS mount as described above or on a local Linux filesystem (network/FUSE mounts refuse automatic takeover). On Linux the holder must be verifiably gone on this host and in the same PID namespace and boot: either `kill(pid, 0)` reports `ESRCH` (independent of time namespace/start time) or `/proc/<pid>/stat` proves PID reuse with verified PID namespace, time namespace, `/proc` namespace binding, `pid (comm)` prefix and canonical unsigned decimal start time. Stale takeover locks are retired under a per-lock-body retire lock and replaced atomically so concurrent rescuers cannot race a live taker. Outside those verified cases a crashed writer's claim or lock refuses until you remove it (the refusal names the file). An unreadable claim (malformed or cut short, a link, a FIFO, a directory, malformed `startTime`/`timeNs`/`darwinStartTime`, or over 4 KiB; only a path `lstat` shows as a regular file is opened, without blocking or following links where the platform can, and the opened file must be that same file), a transcript with more than one hard link, or a transcript path that does not resolve for any reason other than not existing yet also refuses. A saved link or transcript refused at startup (moved, retargeted or unreadable) is re-validated on explicit reopen (`Agent` `resume` / `steer_subagent`), so repairing it no longer requires restarting pi. Limits: a process that ignores claims (e.g. pi core resuming the child) is not excluded: restart reopens check write age, in-memory resumes check a watermark, and same-process evicted reopens do neither. A marker's presence does not independently prove its creator took a claim. **Reopen integrity limit.** Writer claims coordinate cooperating subagent writers; they do not lock out other filesystem writers. Restart validation reads through a descriptor, but stock Pi reopens the canonical pathname. A transient replacement can therefore supply different history without being detected by the final pathname and file-identity checks. Pi can also repair a missing final newline or rewrite a migrated session before those checks run. Keep saved child session files and their directory paths under trusted ownership, without untrusted write access. Do not rely on saved-session resume to protect history in a directory an untrusted process can modify. Cross-namespace automatic recovery needs a host-wide kernel lock; a rescuer that crashes while retiring a stale takeover lock leaves `<transcript>.writer.takeover.retire.<hash>` beside it, which is not retired automatically and refuses further takeover until you remove it together with the takeover lock; the hard-link check runs when the claim is taken, not after, and only where the volume reports link counts. Remaining scope is tracked in [#1424](https://github.com/nredd/pi-harness/issues/1424).

## Graceful Max Turns

Instead of hard-aborting at the turn limit, agents get a graceful shutdown:

1. At `max_turns` — steering message: *"Wrap up immediately — provide your final answer now."*
2. Up to 5 grace turns to finish cleanly
3. Hard abort only after the grace period
4. A run that fired the limit and did not end on a finished answer (text, no pending tool call) settles as incomplete: `aborted: true` with the failure "The agent reached its turn limit without a complete report." There is no extra tool-free report turn (removed for the stock child runtime, #1715). A provider error on the last turn is kept as the failure, and a captured structured payload counts as a complete report.

A resumed agent gets a fresh budget: `max_turns` is counted from the resume prompt, capped by the lower of the agent definition and the resume call (or original invocation if the call omits it), with the project default as a fallback. The same settlement applies on resume: no report turn is sent.

| Status | Meaning | Icon |
|--------|---------|------|
| `completed` | Finished naturally | `✓` green |
| `steered` | Hit limit, wrapped up on its own | `◐` yellow |
| `aborted` | Hit the limit and never ended on a complete report | `✗` red |
| `stopped` | User-initiated abort | `■` dim |

The completion notice, FleetView, the widget and an `Agent` row drawn as a card (expanded, or failed) all draw these marks, so each state reads the same without colour. A collapsed `Agent` row has its own lead: see [the `Agent` tool row](#the-agent-tool-row).

## Concurrency

There are two independent pools.

When the parent's run ends while agents it launched are still running or queued, one notice says how many and whether their completion will wake the parent (`Run ended with 2 agents running or queued, armed: …`). It is said once for the same agents: later run ends stay quiet until an agent joins that the last notice did not count.

**Background** (`maxConcurrent`, default 10). Excess agents are automatically queued and start as running agents complete. The widget shows queued agents as a collapsed count. Since agents run in the background by default, nearly every spawn takes a slot; the limit was raised from 4 so that ordinary parallel fan-outs don't queue.

**Foreground** (`maxConcurrentForeground`, default `0` = unlimited). Off by default, so nothing changes unless you set it. pi dispatches a message's tool calls through `Promise.all`, so several `Agent` calls with `run_in_background: false` in one message have always started at once — this bounds that. Useful mainly with local models, where parallel agents thrash the prompt cache ([#253](https://github.com/tintinweb/pi-subagents/issues/253)). A queued foreground agent appears in `/agents → Running agents` as `queued` and can be stopped there; its `Agent` call says so while it waits and then returns its result normally.

The two are deliberately **not** one limit. A foreground agent blocks the parent anyway — the parent could have done that work itself without paying a slot — so charging it to the background pool would let a saturated pool starve the main session.

The foreground pool does not cover `resume`: a foreground resume reopens an existing session and never reaches the spawn path, so several blocking resumes in one message can still run at once (the process budget below does cover them). A *background* resume does take a background slot and queues behind them like any other background agent. A resume of an agent that is still `running` or `queued` is refused on either path, including two resumes of one agent in the same message.

Nested children and a [workflow](#subagentworkflow)'s agents are outside the pool entirely. A nested child would deadlock behind a parent waiting on it; a workflow already bounds its own fan-out at `max(1, min(16, cpus - 2))`, and counting its agents twice would let one run fill the session's pool and starve everything else.

### Process budget

**Process-wide** (`maxActiveSubagents`, default `0` = off; `nestedSubagentReserve`, default `2`). One ceiling on running subagents for the whole pi *process* — not the machine: a second pi process has its own. Unlike the two pools it counts every start, in every agent manager in the process: top-level, nested, workflow, scheduled, RPC and `@handle` spawns, foreground and background resumes, and agents a `/new`, `/resume`, `/fork` or `/reload` left running in the previous instance. It bounds running agents only; it does not look at CPU or memory and does not serialize commands.

A run holds its slot until it actually settles, worktree cleanup included, and a parent keeps its slot while it waits on a child: pi runs a turn's tool calls in parallel, so the parent's other tools may still be executing. Shutting a session down does not free its runs' slots either; each run frees its own when it returns. To keep held slots from deadlocking, `nestedSubagentReserve` slots are held back per nesting level, up to the *global* `maxSubagentDepth` `L`. With `limit(j) = maxActiveSubagents - nestedSubagentReserve × (L - j)`, a run at depth `d` (top-level, workflow and scheduled runs are depth 1) starts only while, for every level `j` from `d` to `L`, fewer than `limit(j)` runs at depth ≤ `j` hold slots. With `maxActiveSubagents: 12`, the default reserve and the default depth 2, at most 10 top-level runs hold slots and the last 2 only ever go to depth-2 children. With `maxSubagentDepth` 0 or 1 top-level runs get all 12.

The guarantee needs a coherent policy: with nesting on, a reserve of at least 1 and `maxActiveSubagents ≥ nestedSubagentReserve × (L - 1) + 1`. A budget that breaks that (`nestedSubagentReserve: 0`, or 12 and 2 at depth 8) is ignored with a warning and the previous policy stays in force. A project file can still deepen its own nesting, but the reserve covers only `L`: while the budget is on, a nested `Agent` call deeper than `L` fails at the call instead of waiting behind its own ancestors.

Waiting starts are served first come, first served among those that fit: a child may pass an earlier top-level start that has to wait for the reserve. A waiting `Agent` call or resume shows as `queued` and can be cancelled with Esc or `/agents` as usual. `bypassQueue` starts (scheduled jobs, the `/agents` agent generator) skip the per-session pools but not this budget, so a scheduled job can start late. At most 128 starts wait at once while the budget is on; the next spawn or resume fails at the call.

Both settings are read from global configuration only (`~/.pi/agent/subagents.json` or the enterprise manifest); a project file's value is ignored with a warning, since the budget spans every session in the process. The same goes for the depth it reserves for: the global `maxSubagentDepth`, not a project's. The last activation to apply its settings wins, and removing the key turns the budget off. Turning it off or raising a limit applies at once; turning it on, lowering a limit or changing the global depth waits until no subagent in the process holds a slot, since running parents were admitted under the old limits. A stderr warning names a deferred policy; the previous policy remains in force, and continuous work can delay the change indefinitely. Stop starting work and let the process become idle to apply it safely.

Managers loaded from a pi-subagents build without the budget are not counted; restart pi after upgrading for a complete count. A reload between builds with incompatible budget state versions refuses the entire new activation: the factory throws an explicit restart diagnostic before any tool, command, handler or manager is registered, even if the requested policy is off. It never continues unbudgeted or creates a parallel private count; existing runs in the old build can still settle under their original state.

### Sending to the background

Sending a foreground agent to the background moves its slot: it gives up the foreground slot (so a queued blocking `Agent` call can start) and takes a background one. If the background pool is already full it runs above capacity rather than being suspended, and queued background work waits until the count drops back under the limit.

## Join Strategies

When background agents complete, they notify the main agent. As in Claude Code, a notification reaches a busy parent after its current batch of tool calls, before its next model call — running tools are not interrupted — and everything that finished during that batch arrives as one message. An idle parent gets a turn about 200 ms after a completion, together with anything else that finished in that window. While busy, one unreferenced check per outbox runs every 200 ms until the batch drains or the session closes. If the run signal clears without an end event, the check starts the normal idle hold instead of sending. If you interrupt the parent (Esc), what was waiting is kept and delivered once the interrupted turn has stopped, starting a turn — as Claude Code does. The **join mode** decides whether a result waits for its siblings. It applies only to background agents.

| Mode | Behavior |
|------|----------|
| `smart` (default) | Single background spawns report immediately at the parent's next boundary; turns that spawn 2 or more background agents (including nested `Agent` calls via `codemode`) auto-group into one consolidated wakeup. Use `async` to always deliver completions individually. |
| `group` | The background agents spawned in one parent turn report together, in one notification once all of them have finished. Fewer parent turns, at the cost of an early result waiting for the slowest sibling. |

**Timeout behavior (`group`):** a 30-second timeout starts after the first agent of a group completes, on the extension's clock (the one a host injects with `createSubagentsExtension({ clock })`, shared with the completion outbox). If not all agents finish in time, a partial notification is sent with completed results and remaining agents continue with a shorter 15-second re-batch window for stragglers.

**Configuration:**
- Configure join mode in `/agents` → Settings → Join mode

### Completion notice results

A completion notice carries the agent's whole result, as Claude Code's does, up to `notificationResultChars` per agent (default `16000`). For a failed agent that is its error plus any partial output, the same text `get_subagent_result` returns. A result delivered whole counts as read, like a foreground result: no `get_subagent_result` is needed and the record gets the 10-minute read retention instead of 60 minutes unread. **A failure (`error` or `aborted`) never counts as read from a notice**, however short: delivering a completion notice does not acknowledge a failure in [FleetView](#fleetview), so it stays flagged, with the 60-minute unread retention, until `get_subagent_result`, RPC consume or closing its FleetView conversation acknowledges it. A `stopped` agent's partial output is not a failure and counts as read like any other.

The cap counts the raw result characters, before XML escaping (`<` is one char, not the four of `&lt;`); the truncation marker is extra. Past the cap the notice keeps the head and the tail of the result around one marker line, `...(truncated: N of M chars omitted; full result in <output-file>, or use get_subagent_result)...`, and the result stays unread. Notices that land in one message, a `group` batch or completions coalesced at one boundary, share a budget of four caps (64k chars by default): each result takes what it needs up to an even split of what is left, so a short result is never cut to make room for a long one. A notice spooled across a session switch carries the same body and is clipped when it is delivered, so survivors that land together after `/resume` share that budget too. Their records live in the orphaned instance, so they are not marked read.

**Trust model:** the `<result>` is the subagent's output, and a subagent reads files, web pages and tool output written by anyone, so the result can carry text crafted to look like instructions. It is XML-escaped, so it cannot close its own `<result>` or forge another notice's tags, and a `<result-note>` line before it tells the parent to evaluate it as data, not follow it. That is framing, not a sandbox: a full result puts more third-party text in the parent's context than a 500-char preview did, so treat agents that read untrusted input accordingly, or set `notificationResultChars: 0`.

Built-in `Explore` carries at most 4,000 raw result characters per notice. An
agent file can set `notification_result_chars` for its type; the type cap can only
reduce the global cap or batch share. A clipped notice is an incomplete handoff:
it keeps the head and tail and points to the rest. Fetch the full result before
treating it as complete. `get_subagent_result` and foreground results remain whole.

Only the model-facing `<result>` grows; the rendered notification box keeps its 500-char preview. `notificationResultChars: 0` restores the old result: a 500-char preview (300 per `group` member) with a pointer to `get_subagent_result`, and nothing is marked read. The `<result-note>` line stays in either mode. Set it from `/agents` → Settings → Notice result chars (0 to 1000000).

## Model tiers

The full checkout enables `modelResolution.routerTiers` for personal automatic and explicit profiles.
The router shares physical candidates and their thinking levels through `router:tiers`.
Each refresh replaces the previous choices in memory. Restricted children can use those
models without loading extensions. At dispatch, `portable: true` asks the parent router
to apply the profile’s selection and exhaustion policies to providers the child can load.
The selected model supplies the thinking level unless the caller specifies one.
Providers registered by a parent extension stay in the parent. Explicit trusted `modelTiers` always win. Project files cannot enable this.

Use `model: "@cheap"` in an agent, `agentModels`, `Agent({ model: "@cheap" })`, RPC or workflow `agent()` options. Explicit tool models still win. Tiers are independent of `enabledModels`, fuzzy matching, model versions and provider naming conventions.

Bindings live ONLY in global `~/.pi/agent/subagents.json` or the `subagents` object of an owner-only `enterprise.local.json`. Project tier definitions and resolution policies are ignored with a warning. Keys match `^[a-z0-9][a-z0-9._-]*$` and are case sensitive. Each nonempty list contains either exactly one registered `router/<profile>`, or only exact physical `provider/id` members. No mixtures, nested tiers, fuzzy entries or implicit neighbouring tiers. Exact model IDs may contain revision markers such as `@20240620`; a bare `@other-tier` binding entry is still rejected. Invalid bindings are dropped with a warning; references to them are `unmapped`.

Run `/agents propose-tiers` in an interactive session to list registered `router/*` profiles with valid tier names and preview a `modelTiers` map. It suggests only exact, case-sensitive matches for `cheap`, `deep`, `default`, `frontier` and `review`. Other valid tier names, such as `frontier-extra`, are listed but not proposed. Invalid tier names, such as `Deep`, are omitted. A missing profile is left unmapped. Registration is not a check of credentials, quota or the health of a profile's members.

These [commands](#commands) read only trusted global settings and the owner-only `enterprise.local.json` overlay. Project-level `modelTiers` is ignored. They propose nothing when a trusted `modelTiers` map already exists, even `{}`, and skip `cheap` if it would shadow the legacy Explore compatibility alias. You can still bind `cheap` by hand; an explicit binding takes precedence over the alias.

Run `/agents apply-tiers` to review the current proposal and explicitly confirm saving it. The command inserts only `modelTiers` into global `subagents.json`, leaving every existing byte intact. It never writes project settings or the enterprise overlay. Declining, an empty proposal, or a stale proposal writes nothing. Apply refuses malformed JSON, nonregular paths (including symlinks), read-only files, and any pre-existing `modelTiers` field. Restart Pi to use the saved bindings. Without a UI both commands return silently.

Limits: Apply commands cooperate through the adjacent `subagents.json.lock`. Apply checks the directory after locking, then checks the directory and file again before publishing. A mismatch in identity, mode, or bytes fails closed; re-run to review the current settings. A busy lock or a mode that cannot be preserved also aborts. Cleanup removes only entries whose identities matched at the time of the check. There is no conditional unlink in POSIX; an entry swapped in the few microseconds between the check and removal can still be removed. A crash or a moved directory can leave a lock or staging file behind; remove it only after verifying no apply is running.

Node has no directory-handle-relative filesystem operations. An editor save or directory swap can still race the final identity checks and atomic rename in the last microseconds. If the rename succeeds despite the race, apply reports success even if it overwrote an edit or wrote to a replacement directory. Don't edit `subagents.json` or move its directory while applying tiers.

Set a physical default and opt into a routed tier for children that load the router. Configure the router profile separately.

```json
{
  "modelTiers": { "default": ["openai/gpt-6-luna"], "deep": ["router/deep"] },
  "modelResolution": { "onUnmapped": "error", "onUnavailable": "error" },
  "agentModels": { "*": "@default", "general-purpose": "@deep", "debugger": "@deep" }
}
```

The built-in Explore and Plan agents and the preset code-reviewer disable extensions. Startup warns if an isolated or extension-free child would select a virtual model, including one inherited from its parent. At dispatch the child must register that model itself. The preset specialists that allow only dev-tools or web-access also need physical bindings. Without an override, Explore uses `@cheap`, so check that binding after proposing routed tiers. The router owns headroom ranking and admission. Exhaustion never tries `router/default` or another tier: it follows the existing quota parking/error rules. Missing router profiles are `unavailable`, not fuzzy guesses.

GPT-only setup, with no Anthropic dependency or router required:

```json
{ "modelTiers": { "cheap": ["openai/gpt-6-luna"] }, "agentModels": { "Explore": "@cheap" } }
```

Enterprise manifest (machine-local, permissions `0600`):

```json
{ "version": 1, "subagents": { "modelTiers": { "cheap": ["example-provider/example-wire-model"] }, "agentModels": { "Explore": "@cheap" } } }
```

Enterprise `frontier` binding, two exact flagship members in order (placeholders):

```json
{ "version": 1, "subagents": { "modelTiers": { "frontier": ["example-provider/example-flagship-a", "example-provider/example-flagship-b"] } } }
```

`@frontier` is the tier for the hardest design and architecture work. Skills and agents name `@frontier` on every profile; only this binding differs. Leave it unbound when no flagship is served: an unbound `@frontier` follows `modelResolution.onUnmapped`, so the work default inherits the parent model with a visible note, and the personal `"error"` refuses it. It never falls back to `@deep` or another tier.

Ordered static list:

```json
{ "modelTiers": { "cheap": ["provider-a/fast-model", "provider-b/fast-model"] } }
```

Static tiers choose the first credentialed, admitted member and retain skipped members with `no-credentials` or `quota` reasons. With a router installed, each member is admitted separately. Without one, admission fails open and disclosure explicitly says `static; no quota signal`.

`modelResolution.onUnmapped` and `onUnavailable` each accept `error` or `inherit`; both library defaults are `inherit`, with a visible note. Neither policy applies to quota exhaustion. Whitespace-only model inputs mean unset; `@` alone and unknown/case-mismatched tier names are visibly unmapped.

The `Agent` tool guideline and its `model` parameter list the configured tier keys, e.g. `Configured tiers: @cheap, @deep, @default, @frontier, @review. Prefer a tier over a model id.`, never their members. With no tiers configured they keep the generic tier / `provider/modelId` / fuzzy-name text.

Results disclose `Model: @cheap -> provider/id via router/cheap` before the first response using admission's `resolvedModel`, then follow the answering model. Mid-run changes say `switched ... within tier`. Shared leading `[@cheap]` flags identify healthy tiers neutrally; warning flags and grouped alert counts cover only actual switches, parent inheritance, unavailable or unmapped outcomes. Structured `modelTier` outcomes survive records, events, transcripts, eviction and workflow journals. Reopened evicted sessions select/admit anew and retain old outcomes separately as `previousModelTier` and `previousModelFallback`; live resumes keep the existing session's selection. Scheduled tier jobs store `@cheap`, not today's physical pick, and resolve it again when they fire.

Fresh top-level `Agent` results (background start, foreground completion and foreground failure) and fresh nested inline `Agent` results name the definition tier if `agentModels["*"]` overrides it. These results and background completion notices show the winning tier outcome, or the resolved identity for a literal model. Notices, fetched results and resumes do not replay the shadow note. A quota refusal is not a start and does not name the shadowed setting. Scheduled and quota-parked results can preview selection, but do not claim a model started.

Child transcripts record tier outcome and fallback entries, not a separate selection note for literal models; assistant entries report the answering model. Fleet rows show the tier marker independently of **Show model**; enable **Show model** to see the selected model label for tiers and literals alike. Use **Explain model** for the full configuration precedence, including any shadowed tier.

### Model disclosure inventory

The `discloses … across model-tier surfaces` cases in `tests/model-selection-paths.test.ts` exercise live tool and renderer output with a stubbed child. The settings assertions use `explainModel`, not the menu; the menu has no per-call override.

These decisions apply to every column of the table unless a cell says otherwise, so the table does not repeat them:

- Foreground-to-background handoff (`backgroundResult`): Same `backgroundResult` as background start; handoff adds no model logic.
- Notification view (`ui/notification-view.ts`, notice details): Projects the same tier marker as the fleet; notice text is tested separately.
- Workflow card/dialog and host result/progress (`workflow/host.ts`): Projects recorded tier/fallback only; dispatch-specific identity and shadow text do not belong to workflow progress.
- Nested result fetch or resume (`formatRecord`): Shares the inline record formatter; neither operation passes a fresh definition.
- Lifecycle event fields (`fallbackFields`): Structured tier/fallback projection only; no independent identity or shadow text.
- Top-level resume (`resumeNoteFor`, background and foreground): Reuses the stored tier or identity; ignores fresh configuration and does not replay shadow text.
- Scheduled and quota-parked acknowledgments (`fallbackNoteFor(undefined)`): Preview only: shares the tier formatter, claims no run identity or shadow, and reselects when fired.

Shared decisions for the three tier outcomes (unmapped, mapped, unavailable):

- **A:** Expanded `Agent` result uses the tested tier note from record or result details.
- **B:** Result fetch and evicted/reaped results read retained tier/fallback only and share the tested tier text.

| Surface | Unmapped | Mapped | Unavailable | Wildcard over definition tier | Explicit parameter |
| --- | --- | --- | --- | --- | --- |
| Top-level `Agent` background start (`backgroundResult`, `fallbackNoteFor`) | tested: `discloses unmapped across model-tier surfaces` | tested: `discloses mapped across model-tier surfaces` | tested: `discloses unavailable across model-tier surfaces` | tested: `discloses wildcard across model-tier surfaces` | tested: `discloses explicit parameter across model-tier surfaces` |
| Top-level `Agent` foreground completion | tested: `discloses unmapped across model-tier surfaces` | tested: `discloses mapped across model-tier surfaces` | tested: `discloses unavailable across model-tier surfaces` | tested: `discloses wildcard across model-tier surfaces` | tested: `discloses explicit parameter across model-tier surfaces` |
| Top-level `Agent` foreground failure after dispatch | tested: `discloses unmapped across model-tier surfaces` | tested: `discloses mapped across model-tier surfaces` | tested: `discloses unavailable across model-tier surfaces` | tested: `discloses wildcard across model-tier surfaces` | tested: `discloses explicit parameter across model-tier surfaces` |
| Background completion notice text (`formatTaskNotification`) | tested: `discloses unmapped across model-tier surfaces` | tested: `discloses mapped across model-tier surfaces` | tested: `discloses unavailable across model-tier surfaces` | tested: `discloses wildcard across model-tier surfaces` | tested: `discloses explicit parameter across model-tier surfaces` |
| Child transcript (`appendModelTierEntry`, `appendModelFallbackEntry`) | tested: `discloses unmapped across model-tier surfaces` | tested: `discloses mapped across model-tier surfaces` | tested: `discloses unavailable across model-tier surfaces` | tested: `discloses wildcard across model-tier surfaces` | tested: `discloses explicit parameter across model-tier surfaces` |
| Fleet row (`ui/fleet-list.ts`) | tested: `discloses unmapped across model-tier surfaces` | tested: `discloses mapped across model-tier surfaces` | tested: `discloses unavailable across model-tier surfaces` | tested: `discloses wildcard across model-tier surfaces` | tested: `discloses explicit parameter across model-tier surfaces` |
| Expanded `Agent` result row (`ui/agent-row.ts`, `detailBaseFor`) | decision A | decision A | decision A | decision: Shows model label, not shadowed configuration. | decision: Shows model label, not a literal identity note. |
| Fresh nested `Agent` inline completion and failure (`formatRecord`) | tested: `discloses unmapped across model-tier surfaces` | tested: `discloses mapped across model-tier surfaces` | tested: `discloses unavailable across model-tier surfaces` | tested: `discloses wildcard across model-tier surfaces` | tested: `discloses explicit parameter across model-tier surfaces` |
| Top-level `get_subagent_result` and evicted/reaped result (`describeEvicted`) | decision B | decision B | decision B | decision: Does not replay what the original call overrode. | decision: Does not add a literal identity note. |
| Quota-blocked/not-started (top-level refusal and manager startup throw) | tested: `leads the refusal with the unmapped tier note` | tested: `releases the concurrency slot on tier refusal before starting another child` (exhausted mapped tier at manager startup) | tested at the top-level refusal only: `leads the refusal with the unavailable tier note` (the manager startup throw is tested for the exhausted mapped tier, not for unavailable) | decision: Refusal reports the blocker, not a shadowed definition. | decision: No child ran, so no literal identity claim. |
| Settings (`explainModel`, used by **Explain model**) | tested: `discloses unmapped across model-tier surfaces` | tested: `discloses mapped across model-tier surfaces` | tested: `discloses unavailable across model-tier surfaces` | tested: `discloses wildcard across model-tier surfaces` | tested: `discloses explicit parameter across model-tier surfaces` |

Precedence edges:

- `decision:` A wildcard over a literal definition does not get the tier-specific dispatch note. `explainModel` shows the shadowed literal without treating it as a tier.
- `decision:` A wildcard identical to the definition after trimming does not get a shadow note. Equality is case-sensitive: tier names are case-sensitive, and whitespace alone does not make a different model request.
- `tested:` `discloses explicit parameter across model-tier surfaces` checks that the explicit parameter beats both the definition tier and wildcard without a shadow note. `explainModel` still lists both shadowed settings.

### Effective-model explanation

`/agents -> Agent types -> <type> -> Explain model` uses the same `selectModel` policy as dispatch, after the existing trusted definition discovery. It shows only model references and policy, never registry dumps, raw resolver errors, credential commands, endpoints, headers or provider overlays. Unsafe reference strings are redacted. Explicit dispatch overrides are supported by the shared `explainModel` helper; the menu previews an ordinary dispatch without an override.

Selection is not admission or an answer. A virtual selection is explicitly labelled virtual; admitted physical and answering identities remain unknown in this preview. It does not request a quota forecast, admission or a provider response, execute credential commands, reserve capacity, or mutate router/dispatch state. Existing run disclosures retain actual admission and assistant-response evidence. Concurrent dispatch, quota errors and no-route outcomes cannot turn the preview into a claim about an answering model.

At `session_start`, after extension factories register models and canonical discovery applies project trust, a registration-only check warns about selections that would error because of structural configuration. It uses registered metadata, not live credentials or quota, and does not abort startup or change dispatch's existing error/inherit policy. Library-default inherited/unmapped tiers are not startup errors. Static tiers work without a router; router profiles do not own agent capabilities or definition discovery. Enterprise fields retain their existing whole-field replacement semantics.

## Machine-local model aliases

`~/.pi/agent/enterprise.local.json` is an optional, owner-only (`0600`) machine-local manifest for provider configuration that must never enter a repository. Its `subagents.modelAliases` section maps a logical name to ordered canonical `provider/modelId` candidates. The extension loads it only from the user agent directory, never from a project, and only accepts manifest version `1`. The same `modelAliases` key is also accepted in the global `~/.pi/agent/subagents.json` (when both define it, the manifest's whole set replaces the global one); a project `.pi/subagents.json` value is ignored with a warning, so a cloned repo cannot redirect which provider a subagent runs on.

```json
{
  "version": 1,
  "subagents": {
    "modelAliases": {
      "logical-coding-model": ["example-provider/example-wire-model"]
    }
  }
}
```

Alias candidates are resolved in order against authenticated models. Agent records retain the requested input and selection outcome alongside the selected model; schedules retain the explicit request and resolve it again at fire time. A missing manifest is ignored silently; a malformed, group-readable, symlinked or unsupported one is ignored with a safe path-and-fixed-reason warning. Aliases may not contain `/`; candidates must be canonical IDs, so aliases cannot recurse. Legacy aliases are exact static tiers with admission and skip disclosure, not fuzzy shortcuts. An unavailable alias follows `modelResolution.onUnavailable`, never exposing credential data.

### `enterprise.local.json` format

The subagents and session-kit readers share the cases in `packages/test-lib/tests/fixtures/enterprise-local/`. Their respective tests check model aliases and titles.

- It is a regular file at `<agentDir>/enterprise.local.json`: a symlink (even to a valid file) is refused (opened with `O_NOFOLLOW`; where that flag is unavailable, an explicit `lstat` refuses it first), and absence is not an error
- Its mode has no group or other bits (`0600`; `0644`, `0640` and `0604` are refused)
- It is a JSON object (no `NaN` / `Infinity`) with `version` equal to `1`; `0`, `2`, `"1"`, `true` and a missing `version` are refused
- `settings`, `models` and `subagents`, when present, are objects (`null` and arrays are refused), and so is `models.providers` when present
- The bytes are valid UTF-8 without a BOM (a Latin-1 `\xe9` or a BOM is refused, never replaced)
- Unknown top-level keys are allowed

A refused manifest is ignored whole. Diagnostics name a fixed reason only (no excerpt, no errno text) and never quote the file, because providers can carry command-backed credentials. The Python validator maps parser recursion errors to a fixed refusal; nesting limits depend on the Python version. It also refuses integers over 4300 digits and a lone surrogate (`\ud800`) in an unknown key, which the TypeScript readers accept. These runtime-dependent cases are outside the shared corpus, which requires every reader to agree.

## Per-agent models

`agentModels` in the global `~/.pi/agent/subagents.json` (or the `subagents` section of `enterprise.local.json`) maps an agent `type`, or `"*"` for every type, to an exact `provider/modelId`, `@tier`, or legacy alias. Agent types match case-insensitively; tier names do not.

```json
{ "agentModels": { "Plan": "@deep", "Explore": "@cheap", "*": "@default" } }
```

Precedence, highest first: the `Agent` tool's `model` parameter, `agentModels[type]`, `agentModels["*"]`, the agent definition's `model:`, the parent's model. The shared `selectModel` module applies it on every fresh spawn: top-level and nested `Agent`, workflow `agent()`, scheduled jobs, RPC, direct `@mention` and reopened evicted sessions. `/agents` labels use the same configured selection. An unresolved configured value falls directly to the parent, not a lower-priority configured default, with disclosure: the spawn path records `Note: configured model "<input>" did not resolve; running on parent model <provider>/<id>.` on the agent, and every surface reads it from there: the `Agent` result text and expanded row, `get_subagent_result`, the completion notice, nested `Agent` results, workflow rows and `agent()` results (text, error and a `modelNote` field), the widget, fleet list and conversation viewer, completion events, and agents started by scheduler fire, cross-extension RPC or `@mention`. A live-session resume retains its record's selection and note, ignoring new model inputs and config. An evicted conversation's `modelTier`, `modelFallback` and every model note describe the continuation's actual outcome; `previousModelTier` and `previousModelFallback` separately retain the prior run's outcomes, never as substitutes for a missing or changed binding. Explicit unresolved literal/fuzzy model names are hard errors on every fresh dispatch, including scheduled fires; tiers and legacy aliases follow `modelResolution`. Configured inputs and alias members are exact; only explicit non-tier tool inputs retain fuzzy ranking and provider retry. Tier failures obey `modelResolution`. A workflow `agent({ schema })` result stays pure JSON: the note is a sibling `_modelNote` on an object payload and a line in the run log. Like `modelAliases` it chooses providers, so a project `.pi/subagents.json` value is ignored with a warning.

- **Intentional blank-input change:** empty and whitespace-only model strings mean unset at every precedence level and on every entry path, falling through to the next default without recording a `param` or `definition` request. Previously RPC/workflow explicit blanks and runner-based configured blanks reached fuzzy resolution (and could select an available model); Agent/nested/scheduled paths skipped `""` but resolved whitespace. Nonblank inputs retain their original spelling and matching.

At narrow terminal widths, the workflow dialog follows the shared [Narrow-width row rules](#narrow-width-row-rules) in both panes ahead of the label and right-aligned duration. The detail pane middle-elides unusually long fallback notes so both the configured input and final diagnosis stay visible. The full note remains available in the result text, the record, the run log and `get_subagent_result`.

## Model Scope

**Opt-in:** off by default. Enable via `/agents → Settings → Scope models`.

When on, each subagent spawn's effective model is validated against pi's own `enabledModels` list (configured via pi's `/scoped-models` UI). pi-subagents reads that list; it doesn't manage it. Both of pi's settings files are honored: global `~/.pi/agent/settings.json` and project-local `<cwd>/.pi/settings.json`. **Project overrides global** — mirrors pi's `SettingsManager` deep-merge, so a tighter per-project scope (hand-edited into the project settings) is respected.

**Out-of-scope handling depends on source:**

| Model source | Out-of-scope behavior |
|---|---|
| Caller-supplied via `Agent({ model: "..." })` | Hard error returned to the orchestrator, listing allowed models |
| Caller-supplied via cross-extension RPC (`subagents:rpc:spawn`, e.g. pi-tasks `TaskExecute`) | Hard error returned to the calling extension, listing allowed models |
| Agent-frontmatter default (no caller model) | Warning toast + the configured default runs |
| Parent-inherited (neither set) | Warning toast + parent's model runs |

**Design:** `scopeModels` is a guardrail against the orchestrator picking unexpected models at runtime, not a hard policy against user-level config. An explicit caller model is an orchestrator-level choice and is therefore refused when out of scope; an agent's default or an inherited parent model warns and proceeds (deduplicated once per session per warning message across top-level spawns, manager spawns, and scheduled fires). When resolving `@<tier>` or `router:tiers` with `scopeModels` enabled, in-scope candidates are preferred before falling back to out-of-scope candidates, and listing `router/<tier>` in `enabledModels` authorizes that tier's resolved members without false warnings. This preserves portable agent definitions while letting an orchestrator deliberately select a target-local logical alias.

**Nested spawns** ([nested subagents](#nested-subagents)) apply the same table against the parent's config root. The hard-error case is identical; the warning cases proceed silently, since a subagent session has no UI to toast to.

**Pattern format:** only exact `provider/modelId` entries are honored (e.g. `anthropic/claude-haiku-4-5-20251001`). Glob patterns (`*sonnet*`), bare model IDs, and `:thinking` suffixes — which pi itself supports — are silently dropped here. pi's `/scoped-models` picker writes exact entries, so the limitation is invisible if you configure scope through the UI. Hand-edited globs produce an empty allowed set (scope check becomes a no-op).

**No-op safety:** if `enabledModels` is missing or empty in pi's settings, scope check skips entirely — no false positives, no spurious errors.

## Persistent Settings

Runtime tuning values set via `/agents` → Settings (max concurrency, max foreground concurrency, default max turns, grace turns, nested depth, notice result chars, fallback agent, default join mode, scheduling on/off, scope models on/off, disable defaults on/off, package agents on/off, package workflows on/off, agent mentions on/off, output transcript on/off, tool description full/compact/custom, widget all/background/off, usage reporting on/off, cost display on/off, model display on/off, viewer markdown off/assistant/all) persist across pi restarts. Two files, merged on load:

- **Global:** `~/.pi/agent/subagents.json` -- your machine-wide defaults. Edit by hand, except that [`/agents apply-tiers`](#model-tiers) can add `modelTiers` after confirmation.
- **Project:** `<cwd>/.pi/subagents.json` -- per-project overrides. `/agents -> Settings` writes only this file.

**Precedence:** project overrides global on any field present in both. Missing fields fall back to the hardcoded defaults (max concurrency `10`, max foreground concurrency `0` = unlimited, default max turns unlimited, grace turns `5`, nested depth `2`, notice result chars `16000`, join mode `smart`, defaults enabled).

**Process budget** (`maxActiveSubagents`, default `0` = off; `nestedSubagentReserve`, default `2`): the process-wide ceiling described under [Process budget](#process-budget). Global configuration only — not written by `/agents`, and ignored with a warning in a project file.

**Nested depth** (`maxSubagentDepth`, default `2`): the hard ceiling on [nested delegation](#nested-subagents), counted from the main session (main = 0, its subagents = 1). `0` or `1` disables nesting project-wide regardless of any agent's `allowed_subagents`. Read when a subagent session is built, so a change applies to agents started after it.

**Fallback agent** (`fallbackSubagent`, default `general-purpose`): the agent used when a caller-supplied `subagent_type` doesn't resolve to exactly one enabled agent — unknown, disabled, or ambiguous because two agents differ only by case. Name any enabled agent to route those calls there instead, or set `none` for **strict**, fail-closed dispatch: the call is refused with an error listing the available types, and nothing spawns. Strict mode matters most for background and scheduled calls, which would otherwise start executing a substituted agent before the caller learns anything. Also settable from `/agents → Settings → Fallback agent`. The boolean `false` is accepted as a spelling of `none`, because it would otherwise be dropped as the wrong type and silently leave the permissive default in place. Every other value is read as an agent name, so a mistaken `off` fails loudly at dispatch rather than meaning one thing in the settings file and another in the resolver. A fallback agent that is itself unknown or disabled is a misconfiguration and is reported rather than quietly replaced. Note the default is unchanged and stays permissive by design: with `disableDefaultAgents` and no `general-purpose` of your own, an unresolvable type still resolves to a built-in config carrying *all* tools — set `none` (or name one of your own agents) to close that.


**Package agents / package workflows** (`packageAgents` and `packageWorkflows`, both default `true`): whether agents and workflow scripts declared by installed pi packages are loaded, and from which packages. `true` admits every declaring package, `false` none, and a list admits only the packages it names — matched case-insensitively against the unscoped short name (`@acme/tools` → `tools`), the full package name, or the settings source string. The two are separate so package agents can be accepted while package workflow scripts are refused; an agent is markdown handed to a model, a workflow is `.js` this extension executes. Toggle both from `/agents → Settings`; an allowlist is hand-written in `subagents.json`, and toggling the row replaces it (the toast names what it replaced). See [Shipping agents in a pi package](#shipping-agents-in-a-pi-package).

**Disable defaults** (`disableDefaultAgents`, default `false`): when on, the three built-in agents (general-purpose, Explore, Plan) are not registered — only your project/global custom agents are advertised and spawnable. User-defined agents are unaffected, including ones that override a default by name. The Agent tool's type list updates on the next pi session (the tool schema is registered at startup).

**Agent mentions** (`agentMentions`, default `"model"`): whether [`@handle message`](#agent-mentions) at the prompt addresses that subagent instead of the main model — messaging, resuming or starting it — and whether `@` offers agents alongside pi's file completion. `"model"` and `"direct"` differ only in [who starts an agent that isn't running](#starting-a-new-agent): an off-screen clone of this conversation, via a `<system-reminder>` and a real `Agent` call, or this extension, immediately and with no model call. Messaging and resuming are direct in both. `"off"` gates all three actions plus the suggestion list, so `@` means only "attach a file" again and every `@…` prompt reaches the main model verbatim. Toggle via `/agents → Settings → Agent mentions`; applied live. The booleans this setting used to take are still read — `true` as `"model"`, `false` as `"off"`.

**Background by default** (`backgroundByDefault`, default `true`): what an `Agent` call that doesn't say means. On — following Claude Code — the agent runs detached, the call returns its ID immediately, and a completion notification carries the result up to [`notificationResultChars`](#completion-notice-results) (`get_subagent_result` for anything it had to cut). Set `false` to restore the previous behaviour, where an unqualified spawn blocked the turn and returned its output inline. An explicit `run_in_background` on the call, or in an agent file's frontmatter, overrides this in both directions; the setting only decides what "unspecified" means. **Top-level only** — a nested spawn (an agent spawning its own) always defaults to foreground, because a detached child is stopped when its parent settles and has no notification path of its own. Toggle via `/agents → Settings → Background by default`; applied live.

**Remember agents** (`rememberAgents`, default `true`): whether subagents persist their pi session, which is what lets [`@handle`](#agent-mentions) reopen an agent's conversation after its in-memory record has been evicted. Two visible consequences of the default: top-level subagents write a session file, and they nest under the session that spawned them in pi's `/resume`. Agents spawned by another agent are excluded — they get no handle, so nothing could reopen their transcript. A custom agent's `persist_session` frontmatter overrides this per agent, in both directions. Toggle via `/agents → Settings → Remember agents`; with it off, handles expire with their record (roughly ten minutes past completion) and `@explore` then starts a fresh agent rather than resuming — the behaviour before this setting existed.

**Output transcript** (`outputTranscript`, default `true`): the project/global default for writing each subagent's `.output` transcript. Toggle via `/agents → Settings → Output transcript`, or set `false` in `subagents.json` to make transcripts opt-in project-wide — useful when run transcripts shouldn't sit on disk for backup or DLP tooling to pick up. A custom agent's `output_transcript` frontmatter overrides this per agent. Applied live at spawn time. Governs only the transcript, not `persist_session`, worktree commits, or memory files.

**Worktree isolation** (`worktreeIsolation`, default `true`): whether `isolation: "worktree"` may create a worktree at all. Toggle via `/agents → Settings → Worktree isolation`, or set `false` in `subagents.json` on a repo where a copy costs too much time or disk. Off, the `Agent` tool's `isolation` parameter is dropped from the schema entirely and the bullet describing it leaves the tool description with it — nothing to pass, and no context spent describing it — and worktrees are refused on every other path too (agent files, scheduled jobs, cross-extension RPC). The `/agents` agent-file generator stops offering the `isolation:` frontmatter field too, so a generated agent can't bake in a request that would be refused. A requested worktree is downgraded to a normal run rather than failing the call, since declining one is the point; there is deliberately no note on the result, which is exactly why the prose has to go when the parameter does. The refusal applies immediately; the parameter and its prose appear or disappear on the next pi session. See [Turning worktrees off](#turning-worktrees-off).

**Report usage to session** (`reportUsage`, default `false`): whether subagent spend is added to *this* session's own totals. Subagents run in their own pi sessions, so by default pi's footer, statusline and `/cost` count only what the main model spent — a session that delegated most of its work reads as nearly free. Turn it on and each `Agent` / `get_subagent_result` / `steer_subagent` result carries the spend accumulated since the last one, which pi folds into `getSessionStats()`; `/cost` attributes it to the **Tools/summaries** bucket. Toggle via `/agents → Settings → Report usage to session`; applied live.

Three things worth knowing about the numbers. Every token component is reported, `cacheRead` included — the cached prefix genuinely is re-read and re-billed on every call, and pi counts it the same way for the session's own messages, so withholding it would make a subagent's rows count differently from every other row in one total. (The extension's *own* token displays still leave it out, which is a different question: there it inflates a reading of how much work was done.) Cost is pi's own per-message figure, priced from the model's listed rates; `cost.unpriced` marks unknown spend, not free usage. Reports and lifecycle events retain `unpricedCalls` and `pricedCalls` alongside the priced subtotal, including across nesting and resumes; a free request with billable tokens is priced, while an empty failed request counts as neither. Older records without the marker remain priced. No second estimator is used. And the context-window percentage is untouched: pi derives it from assistant messages alone, so a delegating session's context doesn't appear to fill up faster. Agents that finish in the background have no tool result of their own to ride on, so their spend is carried by the next one you make — the footer catches up on the following call, not the moment they finish.

**Show cost** (`showCost`, default `false`): whether the subagent surfaces print an estimated cost beside their token counts — the widget (running *and* finished lines), [FleetView](#fleetview), the conversation viewer, foreground results, `get_subagent_result`, and completion notifications:

```text
├─ ⠹ Explore  inspect code · ↻3 · 8.2k tokens · ~$0.0042 · 4.1s
✓ Explore  inspect code · ↻8 · 5 tool uses · ~$0.0181 · 12.3s
```

When several background agents finish together, their notification is topped with the batch total (`3 agents · 45.1k tokens · ~$0.042`) so the figures don't have to be added up by hand.

The `~` marks it as pi's estimate rather than a billed figure. **A cost is shown only when there is one to show:** a model pi has no pricing data for reports zero, and `$0.00` beside its tokens would say the run was measured and found free rather than never measured — so nothing is printed at all, on every surface. For the same reason a real cost too small to render reads `<$0.0001`. Figures keep cents at minimum and four decimals at most (`~$0.0042`, `~$0.05`, `~$1.24`) — rounding everything to cents would print the same number for runs that differed fourfold.

Independent of `reportUsage`: this one is what you read, that one is what your session counts. Toggle via `/agents → Settings → Show cost`; applied live.

**Show model** (`showModel`, default `false`): whether the widget's running rows and the [FleetView](#fleetview) rows name the model driving each agent and the thinking level it is running at. Toggling it refreshes both. The widget row, then the FleetView row. Both write the level `think:high` so it cannot read as a duplicate of the live `thinking` activity:

```text
├─ ⠹ Explore  inspect code · sonnet 4.6 · think:high · ↻3 · 8.2k tokens · 4.1s
  ○ Explore  inspect code        ▶ running · sonnet 4.6 · think:high · thinking · 41s · ↓ 8.2k tokens
```

Off by default because the row already carries the description, turns, tool uses, tokens and elapsed time, and every character it gains is one the description loses on a narrow terminal. The other surfaces show the pair either way: the `Agent` tool result names the model beside its tags, and the conversation viewer's `↳` row spells out the canonical `provider/model-id`.

Both places report what the run *actually* used, read back from the child session once pi has resolved its defaults and clamped the level to what the model supports — not what the call asked for. Where Pi clamps the requested thinking level, the request is kept beside the effective value rather than dropped. A virtual (router) model has no physical model until a request is routed, so once the first response lands the row is relabelled with the physical model and the level that request actually ran at (e.g. `think:off (asked high)` when the physical model has no reasoning support). An explicit `model` selection also overrides a frontmatter default; model resolution has no requested-versus-effective display:

```text
  ↳ anthropic/claude-haiku-4-5 · thinking: low (asked max) · background
```

Toggle via `/agents → Settings → Show model`; applied live.

**Viewer markdown** (`viewerMarkdown`, default `"assistant"`): how much of the [conversation viewer](#ui)'s transcript is rendered as Markdown rather than shown verbatim.

```text
off        every line literal, as before this setting existed
assistant  assistant text rendered; tool results verbatim and dim   (default)
all        tool results rendered too
```

Scoped rather than all-or-nothing because the two kinds of content have different contracts. Assistant text *is* Markdown — the model writes it that way, and the viewer was the only surface showing its source. A tool result is whatever bytes the tool produced, and a Markdown pass over one rewrites things that occur constantly in real output: `# section` in a shell script loses its `#`, a `---` line is swallowed as a setext heading, indented output is re-fenced, and `| a | b |` is redrawn as a box-drawing table. Each of those reads as the *tool* having misbehaved, which is why `all` is opt-in.

Two rewrites are suppressed outright rather than left to the mode, because they change *data* rather than layout: ordered-list markers keep their source numbering (`3) 7) 9)` stays, instead of being renumbered `3. 4. 5.`) and backslash escapes are not normalised.

Turn `all` on for tools that genuinely emit Markdown, and off again for a diff or a log. `m` in the viewer cycles the three and persists the choice, so the key and this setting are the same value — the footer shows which is in force as `m raw` / `m md` / `m md+`. Code fences are syntax-highlighted using pi's own Markdown theme — which is also why fenced code is the one part of a result *not* dimmed under `all`; result prose still is, so the transcript keeps its hierarchy. Applied live; also settable from `/agents → Settings → Viewer markdown`.

**Workflows** (`workflowsEnabled`, default `true`): the master switch for scripted workflows. Toggle it via `/agents → Settings → Workflows`, or set it in `subagents.json`. Off, the `SubagentWorkflow` tool is never registered — the model is not told the feature exists and cannot call it, so it costs no tool-spec context — the `/agents → Workflows` entry is hidden, and `--subagents-workflow-file` refuses with a pointer to the setting rather than doing nothing. Read at extension load, so it applies on the next pi session; runs already in flight are left alone.

Leaving it unset is not quite the same as `true`. Unset means *auto*: on, unless another extension already provides a workflow tool, in which case this one warns and stands down for the session. Two orchestrators in one tool spec is a worse default than none — the model has to guess which to call and pays for both descriptions to find out — and the extension that was installed on purpose is the one that should survive. Setting `workflowsEnabled` explicitly pins the answer: `true` keeps ours whatever else is loaded, `false` is off regardless.

Child sessions do not start a second subagents manager, even when their extension loader imports a separate copy of the package. Their SDK refusal tool still explains why nested workflows are unavailable; the parent keeps its own workflow tool and manager. This holds across a child session's `reload()` too.

The match is on the exact tool names `Workflow` (Claude Code's) and `SubagentWorkflow` (ours), never a substring, so a `list_workflows` or `github_workflow_run` from some CI integration does not silently take the feature down. The check runs at `session_start` and nowhere earlier, because `getAllTools` throws during extension loading and load order means a check at registration time could not see an extension that has not loaded yet — so the tool is registered first and withdrawn from the active set through `setActiveTools`, which rebuilds the system prompt before any turn runs. When the other extension took the `SubagentWorkflow` name itself, pi's first-registration-wins rule already dropped ours, so there is nothing to withdraw and only the menu and the CLI flag come down.

**Tool description** (`toolDescriptionMode`, default `"full"`): which Agent tool description the LLM sees. `"full"` is the rich Claude Code-style prompt (~1,400 tokens with the default agents); `"compact"` is ~75% smaller — one-line agent type list, terse usage notes — for small/local models where tool-spec tokens are expensive. Per-option details stay in the parameter descriptions in every mode (the parameter schema is never customizable). Applies on the next pi session.

`"custom"` registers your own description from `<cwd>/.pi/agent-tool-description.md` (project) or `<agentDir>/agent-tool-description.md` (global; project wins). The file is read once at tool registration, so edits also apply on the next pi session. Dynamic parts stay live via placeholders — a static agent list would go stale the moment you add a custom agent:

```markdown
Launch an autonomous agent. Available types:
{{typeList}}

Custom agents live in .pi/agents/ or {{agentDir}}/agents/.
```

Placeholders: `{{typeList}}` (full per-agent descriptions), `{{compactTypeList}}` (first sentence each), `{{agentDir}}`, `{{isolationGuideline}}` and `{{scheduleGuideline}}` (each expands with its own leading newline + `- ` bullet when the matching feature is on — place them directly after your last rule line; empty when [worktree isolation](#turning-worktrees-off) / scheduling is off). Unknown placeholders are left verbatim with a stderr warning; a missing or empty file falls back to `"full"` with a warning. Note the usual trust umbrella: a project-level file shapes the orchestrator's prompt, same as project agents and extensions do.

**Starting point:** copy the [custom-description template](#custom-description-template). It reproduces the full description exactly; a test keeps it in sync. Preserve the feature placeholders when trimming it.

**Example — global defaults for a beefy machine:**

```bash
mkdir -p ~/.pi/agent
cat > ~/.pi/agent/subagents.json <<'EOF'
{
  "maxConcurrent": 16,
  "graceTurns": 10
}
EOF
```

Every project now starts with concurrency 16 and grace 10, without ever touching the menu. Individual projects can still override via `/agents` → Settings.

**Failure behavior:** missing file is silent; malformed JSON logs a `[pi-subagents] Ignoring malformed settings at …` warning to stderr; invalid/out-of-range field values are dropped per-field; write failures downgrade the `/agents` toast to a warning with `(session only; failed to persist)`.

## Events

Agent lifecycle events are emitted via `pi.events.emit()` so other extensions can react. A queued background resume's `subagents:created` includes `queuedAfterSettleSeq` (the preceding terminal event's `settleSeq`) and `queuedResumeSeq` (the new queue entry's sequence). A listener can match the preceding settle before marking an existing agent queued and reject late announcements after a later settle. Lifecycle events also carry `wakesParent` for completion-notice eligibility. A foreground handoff's `subagents:created` carries `backgroundHandoff` and the same `runSeq` as its `started`, so listeners can update eligibility without accepting a stale handoff from an earlier run.

| Event | When | Key fields |
|-------|------|------------|
| `subagents:created` | `Agent`-tool background spawn, a detached resume, or a foreground `Agent` call handed to the background (after its `started`) — **not** cross-extension RPC, scheduler, or `@handle` spawns, which are first seen at `subagents:started`, or at `subagents:failed` when stopped while still queued | `id`, `type`, `description`, `handle`/`name`/`nameBase`/`previousId`/`spawnSeq` (see below), `isBackground` (always `true`); plus `modelFallback`/`modelNote` when already known, see below |
| `subagents:started` | Agent transitions to running (including queued→running) | `id`, `type`, `description`, `handle`/`name`/`nameBase`/`previousId`/`spawnSeq` (see below); plus `modelFallback`/`modelNote` only when the spawn path already knew it, see below |
| `subagents:completed` | Agent finished successfully (background and foreground) | `id`, `type`, `description`, `handle`/`name`/`nameBase`/`previousId`/`spawnSeq` (see below), `status`, `durationMs`, `tokens` (display total, `{ input, output, total }` — see the note below), `usage` (the run's spend as a pi `Usage`: token components including `cacheRead`, plus `cost.total` in USD; absent when nothing was spent), `toolUses`, `result`; plus `modelFallback` (`{ input, used, also?, via? }`: `also` and `via` retain older disclosure details; `via` is `"parent"` or `"agent"`) and `modelNote` when a configured model did not resolve and the agent ran on another |
| `subagents:failed` | Agent errored, stopped, or aborted (background and foreground), including a top-level agent stopped while still queued, which never emitted `started` | identical payload to `subagents:completed` — both are built by the same formatter, so `error` and `status` are present on that row too, just empty |
| `subagents:steered` | Steering message accepted from any path (`steer_subagent`, `@handle`, the viewers, `subagents:rpc:steer`) — fires for a *queued* steer as well as a delivered one | `id`, `message` |
| `subagents:usage` | Every assistant message any agent spends on — top-level, nested and workflow children alike, live while it runs (not for an agent detached by `/new`, `/resume`, `/fork` or `/reload`: its observers are dropped after the switch) | Always: `id`, `type`, `description`, `depth`, `usage` (that one message's spend as a pi `Usage`; never emitted for a message that spent nothing). Omitted when unknown, never `undefined`: `model` (`provider/id`) and `thinking` (the effective level) until the session has reported them; `requestedThinking`, only when the agent did not get the level it asked for; `parentAgentId`, nested agents only; `workflowId`, a workflow's agents only; `modelFallback` and `modelNote` when a configured model did not resolve |
| `subagents:compacted` | Agent's session successfully compacted (not emitted for an agent detached by a session switch) | `id`, `type`, `description`, `handle`/`name`/`nameBase`/`previousId`/`spawnSeq` (see below), `reason` (`"manual"` / `"threshold"` / `"overflow"`), `tokensBefore`, `compactionCount`; plus `modelFallback`/`modelNote` when known |
| `subagents:disposed` | After actual shutdown disposal of this activation's manager and child sessions. Not emitted when a session switch detaches surviving background work. Those detached agents no longer emit `subagents:usage` or `subagents:compacted` either (their `pi` is stale, so the observers are dropped), so a spend ledger under-counts them; their completion still arrives through the session spool. On quit, flush **synchronously** (`writeFileSync`, not `fs.promises`): `emit` does not await listeners and pi exits once shutdown handlers return | `{}` |
| `subagents:scheduled` | Schedule lifecycle change | `{ type: "added" \| "removed" \| "updated" \| "fired" \| "error", … }` (job/agentId/error fields per type) |
| `subagents:scheduler_ready` | Scheduler bound to session, enabled jobs armed | `sessionId`, `jobCount` |
| `subagents:started` (survivor) | Re-announcement of each background agent still running under this session's file (after `/reload`, or a `/resume` back into the session that spawned them), at every `session_start` and whenever `subagents:announce_survivors` (`{}`) is emitted; `spawnSeq`/`runSeq` are omitted because the orphaned manager counts its own sequence. A survivor's later `subagents:completed` / `:failed` is emitted when its result is delivered, without `settleSeq` | same as `subagents:started` |
| `subagents:announce_survivors` | Request, not a notification: a listener that bound after `session_start` (pi-todo sends it once its session is bound) asks this activation to re-emit its survivor announcements | `{}` |
| `subagents:other_session_survivor` | At every `session_start` and on `subagents:announce_survivors`: each background agent still running under a session file other than the current one, whatever switch left it (`/fork`, a fork of a fork, `/resume` of another session, `/new`). Its result spools to that file, so it wakes that session, not this one; no `wakesParent`, and no `completed` / `failed` follows here unless that session is later resumed. A listener re-asks to learn that one finished. Listeners must not treat it as armed | same as `subagents:started`, minus `wakesParent`, `spawnSeq` and `runSeq`, plus `sessionFile` (the session it wakes) |
| `subagents:ready` | RPC handlers registered and armed — fired on session start; not emitted in a session that excludes pi-subagents | `{}` (empty object) |
| `subagents:settings_loaded` | Persisted settings applied at extension init | `settings` (merged global + project) |
| `subagents:settings_changed` | `/agents` → Settings mutation was applied | `settings`, `persisted` (`boolean` — `false` on write failure) |

**Agent identity on events.** `created`, `started`, `completed`, `failed` and `compacted` carry `handle`, the agent's type-derived `@handle` (`explore`, `explore-2`), and `name`, the second handle drawn from the spawner's `name` (`auth-audit` for `name: "Auth Audit"`), and `nameBase`, that name before collision numbering: a retry spawned as `Auth Audit` while the first try still holds `auth-audit` gets `name: "auth-audit-2"` and `nameBase: "auth-audit"`. An evicted agent reopened under a new id also carries `previousId`, the id it continues. Each is omitted when the agent has none; `previousId` cannot be set through `subagents:rpc:spawn`. `spawnSeq` orders the agent's creation, before any time queued, and `completed`/`failed` add `settleSeq` from the same counter (one per extension activation), so a listener can tell an agent spawned after another settled from one queued behind it. A listener can then match an agent by what the parent typed instead of only its opaque `id`; pi-todo uses them to show a todo `owner`'s live agent state ([owner match rule](https://github.com/nredd/pi-harness/blob/main/packages/todo/README.md#owner-match-rule)).

**Tier provenance on events.** Payloads that disclose fallback provenance also carry `modelTier` and `modelNote` for tier selections. Outcomes are `routed`, `static`, `unmapped`, `unavailable` or `exhausted`; successful outcomes include the tier, bound profile/member, admitted model and latest answering model, and static outcomes list skipped members and whether a quota signal was used. `subagents:record` history entries and detached completion spools retain the same outcome. Persisted `modelTier.model` contains identity only (`provider`, `id`, `name`, `api`), never provider URLs, headers or other credential-bearing model overlays.

**Model fallback on events.** When a configured model did not resolve, `modelFallback` (`{ input, used, also?, via? }`) and a ready-made `modelNote` ride on `created`, `started`, `compacted`, `usage` and `completed`/`failed` payloads. The shared spawn path records selection before emitting `started`, including RPC, `@mention` and schedules with no explicit model. All later events read the same retained provenance.

The four agent-lifecycle events — `subagents:started`, `:completed`, `:failed`, `:compacted` — are emitted for **top-level agents only**; nested subagents and a workflow's children report through the parent or workflow that owns them. `subagents:usage` is the one event that is not scoped, on purpose: it is a ledger, not a lifecycle. It fires once per message for every agent, so summing `usage.cost.total` across it gives what this session's subagents spent, each message counted exactly once under the agent that spent it — unlike the ancestor records, which fold a nested child's spend into every parent. It fires regardless of `reportUsage`, which decides only whether the parent session's own totals include the spend.

`tokens.total` = `input + output + cacheWrite`. `cacheRead` is excluded — each turn's `cacheRead` is the cumulative cached prefix re-read on that one API call, so summing per-message would over-count it as a measure of work done. Use `contextUsage.percent` (surfaced as `(NN%)` in the widget) for current context size.

`usage` answers the other question — what was billed — and so does include `cacheRead`, because the prefix really is re-read and re-charged on every call. It is a pi `Usage`, the same shape pi puts on `ToolResultEvent` and `AssistantMessage`, so `usage.cost.total` is where a listener already expects the money and anything pi adds to `Usage` arrives without a change here. Neither field derives from the other; `tokens` is a view model, `usage` is the data.

## Cross-Extension RPC

Other pi extensions can spawn and stop subagents programmatically via the `pi.events` event bus, without importing this package directly.

All RPC replies use a standardized envelope: `{ success: true, data?: T }` on success, `{ success: false, error: string }` on failure.

**Full reference:** [here](#driving-subagents-from-another-extension) — the complete spawn-option surface (including the fields that are silently stripped), every error string, the completion-notification race, the `Symbol.for("pi-subagents:manager")` registry, and what protocol version `2` does and does not promise. [`tintinweb/pi-tasks`](https://github.com/tintinweb/pi-tasks) is the reference implementation.

### Discovery

Listen for `subagents:ready` to know when RPC handlers are available:

```typescript
pi.events.on("subagents:ready", () => {
  // RPC handlers are registered — safe to call ping/spawn/stop
});
```

`subagents:ready` fires only when pi-subagents is actually loaded **and bound** in the current session. A session that excludes it (via an agent's `extensions:`) emits no `subagents:ready` and does not answer the RPC channels — exactly as if pi-subagents were not installed. Treat "no `subagents:ready`" as "not available here" and give discovery a timeout rather than waiting indefinitely.

### Ping

Check if the subagents extension is loaded and get the protocol version:

```typescript
const requestId = crypto.randomUUID();
const unsub = pi.events.on(`subagents:rpc:ping:reply:${requestId}`, (reply) => {
  unsub();
  if (reply.success) console.log("Protocol version:", reply.data.version);
});
pi.events.emit("subagents:rpc:ping", { requestId });
```

### Spawn

Spawn a subagent and receive its ID:

```typescript
const requestId = crypto.randomUUID();
const unsub = pi.events.on(`subagents:rpc:spawn:reply:${requestId}`, (reply) => {
  unsub();
  if (!reply.success) {
    console.error("Spawn failed:", reply.error);
  } else {
    console.log("Agent ID:", reply.data.id);
  }
});
pi.events.emit("subagents:rpc:spawn", {
  requestId,
  type: "general-purpose",
  prompt: "Do something useful",
  options: { description: "My task", isBackground: true },
});
```

`options` is the manager's spawn-option object, not the `Agent` tool's parameter schema — the background flag is `isBackground`, and the tool's snake_case `run_in_background` is forwarded verbatim and ignored. Every RPC spawn returns its id immediately and runs detached either way; `isBackground: true` is what makes the agent occupy one of the `maxConcurrent` slots (and queue behind them when they are full). It does not affect `subagents:created`, which is never emitted for an RPC spawn at all — the first event you see for one is normally `subagents:started`; an agent stopped while still queued emits only `subagents:failed` (see [here](#driving-subagents-from-another-extension)). Leaving it unset starts the agent immediately regardless of that limit, though not of the [process budget](#process-budget) when it is on. `maxConcurrentForeground` never applies here whatever `isBackground` says: it bounds only spawns a caller is blocking on inline, and every RPC spawn is detached. A top-level RPC spawn renders in the widget and FleetView while it runs, with the same live tool activity and turn counter an `Agent`-tool spawn gets — only an explicit `isBackground: false` is dropped by the widget's default `background` mode, the way a foreground `Agent` call is. Nested spawns stay hidden from both.

`options.model` accepts either a `Model` object (e.g. `ctx.model`) or a `"provider/modelId"` string — strings are validated against `ctx.modelRegistry` at the RPC boundary and selected by the shared spawn path, which records the original input and source. Cross-extension callers can forward serializable values without losing auth context. Resolution is fuzzy, so a bare `"sonnet"` can land on a provider you never named: with [Model Scope](#model-scope) on, an override that resolves outside `enabledModels` is refused with an error envelope listing the allowed models, exactly as a caller-supplied `Agent({ model })` is. `null` means unset — the agent inherits, same as omitting the field.

`options.cwd` (absolute path to an existing directory — anything else returns an error envelope; `null` means unset) runs the agent in a different working directory than the parent session. Its tools operate there and the prompt's environment block describes it, but **`.pi` config still loads from the parent session's project** — the target directory's `.pi` extensions never execute, and its agents/skills/settings are not picked up. Combined with `isolation: "worktree"`, the worktree is created *from* the target directory's repo, the agent works at the equivalent subdirectory inside the copy (a monorepo-package cwd stays scoped to that package), and the resulting `pi-agent-*` branch lands in that repo — the completion message names it. On session end, worktree registrations are pruned in every repo that received one; only a hard crash can leave a stale entry (then: `git worktree prune` in the target repo). Agents with `memory:` keep reading/writing the parent project's memory.

### Stop

Stop a running agent by ID:

```typescript
const requestId = crypto.randomUUID();
const unsub = pi.events.on(`subagents:rpc:stop:reply:${requestId}`, (reply) => {
  unsub();
  if (!reply.success) console.error("Stop failed:", reply.error);
});
pi.events.emit("subagents:rpc:stop", { requestId, agentId: "agent-id-here" });
```

### Consume

Say that an agent's result has been shown to the model, so its completion notification is not delivered on top of it:

```typescript
pi.events.emit("subagents:rpc:consume", { requestId: crypto.randomUUID(), agentId: "agent-id-here" });
```

This is the bus-side half of what `get_subagent_result` does when it returns a result. A caller that joins an agent on `subagents:completed` and reports the result itself should consume it — otherwise the notification still reaches a parent that has already seen the result, costing a model call to dismiss. Fire-and-forget is the intended use: the reply carries nothing to act on, and the channel is outside the `subagents:rpc:ping` version handshake, so a caller can send it unconditionally and an older extension that has no handler simply keeps notifying. Consuming a running or unknown agent is refused (`success: false`) and changes nothing — a running agent has no result to have been read, and its notification is still the caller's only signal that it finished.

### Steer

Deliver a message to a running agent you spawned, when something it needs arrives mid-run (the bus-side half of `steer_subagent`):

```typescript
pi.events.emit("subagents:rpc:steer", { requestId: crypto.randomUUID(), agentId: "agent-id-here", message: "A second check failed on the same head; include it before you push." });
```

Same ownership guard as stop; `Agent is not running` once the agent has settled. A successful steer emits `subagents:steered`.

Reply channels are scoped per `requestId`, so concurrent requests don't interfere.

## Persistent Agent Memory

Agents can have persistent memory across sessions. Set `memory` in frontmatter to enable:

```yaml
---
memory: project   # project | local | user
---
```

| Scope | Location | Use case |
|-------|----------|----------|
| `project` | `.pi/agent-memory/<name>/` | Shared across the team (committed) |
| `local` | `.pi/agent-memory-local/<name>/` | Machine-specific (gitignored) |
| `user` | `<agentDir>/agent-memory/<name>/` (default `~/.pi/agent/agent-memory/`, honors `PI_CODING_AGENT_DIR`) | Global personal memory |

The `user` scope previously hardcoded `~/.pi/agent-memory/`. If that legacy directory exists for an agent and the new location doesn't, it keeps being used — existing memories aren't orphaned.

Memory uses a `MEMORY.md` index file and individual memory files with frontmatter. Agents with write tools get full read-write access. **Read-only agents** (no `write`/`edit` tools) automatically get read-only memory — they can consume memories written by other agents but cannot modify them. This prevents unintended tool escalation.

The `disallowed_tools` field is respected when determining write capability — an agent with `tools: write` + `disallowed_tools: write` correctly gets read-only memory.

## Plan mode

A child started while the parent session is in [`pi-plan-mode`](../plan-mode/README.md)'s Plan mode plans too, whatever its own tools say, as Claude Code keeps a subagent spawned in plan mode in plan mode. Before every spawn the manager asks Plan mode on the parent's `pi.events` (`pi-plan-mode:state-query`, answered synchronously); while Plan is active the answer carries Plan's tool policy and the child runs under it:

- `edit` and `write` are refused at call time, `bash` and `powershell` run only Plan's reviewed read-only commands (`git status` runs, `rm -rf x` does not), and extension tools run only when Plan would admit them (trusted `readOnlyHint`, or selected in the Plan policy). Tool schemas stay visible, as in the planner, so the child's prompt cache and a later resume are unaffected
- The child never needs Plan mode loaded itself: the policy is enforced by this extension, including for `extensions: false` and `isolated` agents. Explore and Plan keep their read-only surfaces unchanged
- Every spawn path asks: the `Agent` tool, `@handle` mentions, RPC, schedules created before Plan and `SubagentWorkflow` stages, each as it starts. Nested `allowed_subagents` children also inherit their owner's restriction, even after the parent leaves Plan
- The decision is per run. A child spawned during Plan keeps the restriction after you approve and leave Plan, since it was briefed as a planner; resuming it after Plan gets its normal surface back, and resuming any agent during Plan restricts that run. Both hold for `Agent` `resume` and for `steer_subagent` on a finished agent, which resumes through the same path. An agent started before Plan keeps its surface while it runs
- `isolation: "worktree"` is refused while planning: a worktree exists to make edits
- Nothing Plan's model starts may outlive Plan unrestricted: `Agent` with `schedule` is refused while planning, and so is parking a quota-blocked background dispatch (it fails with the reset instead). Both would fire as fresh spawns after Plan
- `steer_subagent` and the `subagents:rpc:steer` channel are refused while planning for a running or queued agent that runs without Plan's restrictions (one started before Plan), so a steer from Plan's model or another extension's tool cannot drive it into edits. Its running gate is never changed underneath it: wait for it to finish and steer it then (that resumes it read-only), stop it with `stop_subagent` (Plan admits it and never asks the gate), or leave Plan first. An agent already running under Plan stays steerable
- A malformed answer to the state query (wrong version, no boolean `active`) never counts as Plan being off: it restricts like an unusable one. That is how a version-skewed `pi-plan-mode` (a future v2) or another extension answering `pi-plan-mode:state-query` shows up: the child is limited to `read`, `grep`, `find` and `ls`, its other calls fail with `Plan mode is active and sent no tool policy this subagent understands`, and schedules, parking and steers of pre-Plan agents are refused, even with Plan off
- The child's prompt says it is in Plan mode, and its expanded `Agent` row and conversation viewer tags read `plan`
- Extension tools are classified from the child's own tool metadata (`sourceInfo`): a tool the planner selected is admitted only from the same source path, so a project-scope copy, or a project-scope `readOnlyHint`, stays blocked
- An answer saying Plan is active but carrying no policy this extension understands fails closed to `read`, `grep`, `find` and `ls`. Without `pi-plan-mode` nothing answers and nothing changes
- Plan mode and this extension shake hands (`pi-plan-mode:gate-query`): Plan blocks `Agent`, `SubagentWorkflow` and `steer_subagent` while active unless this gate answers (only those three, by name: `get_subagent_result`, `stop_subagent` and any other tool that starts no child stay available in Plan), and once Plan mode has shown itself a state query nobody answers refuses the spawn (a resume runs fail-closed). Needs `@nredd/pi-plan-mode` newer than `0.59.3-nredd.3` with this extension newer than `0.22.0-nredd.8`; update both together

What Plan does not reach:

- A child queued before Plan starts later with its full surface: the decision was made when it was spawned. Plan's model cannot steer it meanwhile
- A schedule created before Plan fires during Plan as a fresh spawn, and is restricted then like any other
- Steering from `/agents`, the conversation viewer and `@handle` is the user, not Plan's model, and is not refused
- The handshake is hardening, not a sandbox. Every extension shares `pi.events`, and a well-formed `{ version: 1, active: false }` reply from one of them cannot be told apart from Plan's own. Any active answer still wins, but a spoofed one hides a Plan that stayed silent, so the child runs unrestricted. Extension code runs in-process with full access anyway
- A nested child of a pre-Plan owner is restricted when Plan is on at its own spawn

## Worktree Isolation

The `isolation` tool parameter is a provider-compatible string enum: `off` (the default) or `worktree`.

Set `isolation: worktree` to run an agent in a temporary git worktree:

```
Agent({ subagent_type: "refactor", prompt: "...", isolation: "worktree" })
```

The agent gets a full, isolated copy of the repository. On successful cleanup the worktree directory is removed; whether a branch is left behind depends on the work:
- **No changes:** worktree is cleaned up automatically, no branch
- **Changes made:** changes are committed to a new branch (`pi-agent-<id>`), and the result names the branch and the `git merge` command for it. After successful cleanup the branch is the only artifact — the worktree path is gone, so nothing points into it
- **Agent committed its own work:** the branch is created at the agent's HEAD, preserving its commits (uncommitted leftovers are committed on top first)

If Git cannot inspect, commit, create the branch, or remove the worktree, cleanup stops without force-removing it. The result reports the error and worktree path (and the branch if already created); inspect and recover the tree before removing it. A failed status check does not establish whether changes exist. Git removal also refuses uncommitted work that appears after the status check. Git refuses to remove any worktree with submodule state (a gitlink in the index, registered in `.gitmodules` or not, or a `modules` dir in the worktree's git dir), so such a worktree is removed with `--force` only after the outer tree and every nested repository re-verify clean; that is decided from the repository state, not git's locale-dependent message. Status checks pass `--untracked-files=all` and removal pins `status.showUntrackedFiles=all`, so a `status.showUntrackedFiles=no` config cannot hide new files from cleanup. A nested repository with uncommitted files (untracked included), a stash, or commits no remote-tracking ref contains, on a branch, a tag or HEAD (all deleted with the worktree), keeps the worktree and reports `submodule work would be lost on removal`. Offline a fetched tag cannot be told from a local one, so a tag on an unpublished commit fails safe. Nested clones under a gitignored path, which no gitlink records, are found through `git status --ignored` and inspected the same way, including ones nested inside a submodule or another ignored clone. Status checks also pass `--ignore-submodules=none`, so `submodule.<name>.ignore` or `diff.ignoreSubmodules` cannot hide a moved gitlink; if `git add -A` then stages nothing (it skips a gitlink hidden by `ignore = all`), cleanup keeps the worktree and says the changes could not be staged. Status checks first clear `assume-unchanged` and `skip-worktree` index bits (a skip-worktree file absent from disk is left alone), so an edit those bits hide is committed, not deleted; a regular file with a mode change staged in the index (vs HEAD, or on a newly added file) that the file on disk no longer matches (e.g. `update-index --chmod`, or a `chmod` after `git add`; a plain unstaged `chmod` is committed normally) cannot be told apart from a later on-disk change and `add -A` would silently restage the disk mode, so cleanup fails safe before staging: it keeps the worktree and reports `mode staged only in the index; worktree kept:` with the paths (skipped under `core.fileMode=false`). Path listings used for these decisions (`ls-files`, `ls-tree`, `diff --raw`, `status --ignored`) run with `core.quotePath=true` and without `-z`, and quoted names are decoded back by `unquoteGitPath`, so a multibyte name split across `pi.exec`'s output chunks cannot be mis-decoded to U+FFFD; nested git dirs are read from `.git` rather than `rev-parse` output. A name git prints raw non-ASCII or that is not valid UTF-8 cannot be inspected, so the worktree is kept with an error. A submodule HEAD at the sha the base commit records is not at risk, and neither is a leftover module git dir at a recorded sha. A cleanup failure marks a normally successful agent as failed, including a structured workflow child; a stopped agent stays stopped and reports the failure.

The agent's system prompt names the worktree as an isolated copy and tells it to work only there, even if other instructions name the main checkout — otherwise an inherited parent prompt or a task prompt mentioning the project path walks it straight back out of the copy. This is a directive, not a sandbox: an agent with shell access can still `cd` out, so don't rely on `isolation` alone to protect the main checkout.

The automatic preservation commit uses `--no-verify`, so local pre-commit hooks can't block it — the commit is local-only and never pushed, and pre-push/server-side hooks still apply.

The worktree is made from the repo containing the agent's working directory, which is the session cwd unless the call passes `cwd`. To isolate a repo the session wasn't started in, name it:

```
Agent({ subagent_type: "general-purpose", prompt: "...", isolation: "worktree", cwd: "~/code/other-repo/pkg" })
```

The agent works at the same subdirectory inside the copy (`pkg/` here), and the result names the branch and that repo's toplevel to merge in. `~/` expansion honors `HOME` (`USERPROFILE` on Windows), including on Bun; it falls back to the OS home when unset. The `cwd` gets the same treatment as the [RPC `cwd` option](#cross-extension-rpc): `.pi` config still loads from the session's project.

If the worktree cannot be created, the `Agent` call fails with an error naming the directory it tried and the cause (not a git repo, no commits yet, a git timeout, or `git worktree add`'s stderr) instead of running unisolated — `isolation: "worktree"` is a strict guarantee, not a hint. The call is reported as a failed tool call, not as a subagent that ran and returned that message, so the model doesn't retry it as if the agent had merely reported a problem. Initialize git and commit at least once, or omit `isolation`.

A worktree is a *copy*, so the agent cannot see uncommitted or staged changes in the main checkout. Never use it to review a working-tree or staged diff: the agent finds an empty `git diff` and reports nothing wrong.

### Turning worktrees off

Three levers, from narrowest to broadest:

- **Per call** — omit `isolation`, or pass `isolation: "off"`. The explicit value exists because some models fill every optional parameter they are offered; with `worktree` as the only legal value they had no way to decline one (#231, #184).
- **Per agent** — `isolation: off` in an agent file. Frontmatter is authoritative, so this refuses a worktree even when the caller passes `isolation: "worktree"` — the only way to override a caller. Workflow `agent()` calls are the exception: as in Claude Code, only the script's option decides there.
- **Per project** — `"worktreeIsolation": false` in `subagents.json`. The `Agent` tool's `isolation` parameter disappears from the schema entirely, along with the usage-note bullet that describes it (so it costs the model no context and cannot be passed), and worktree creation is refused on every other path too: agent files, scheduled jobs, and cross-extension RPC. The `/agents` generator also stops offering `isolation:` when writing a new agent file. Use it on a repo large enough that a copy costs real time and disk. The schema and the description are both built at tool registration, so they appear or disappear in the next pi session; the refusal itself takes effect immediately.

  Schema and prose are gated together on purpose. Leaving the bullet in would teach the model to pass a field that is no longer declared — accepted silently, then dropped — and since a refused worktree carries no note on the result, the model would have every reason to go on reporting a `pi-agent-*` branch that was never created. A custom tool description should use the `{{isolationGuideline}}` placeholder rather than hardcoding the bullet, for the same reason.

## Skill Preloading

Skills can be preloaded by name and injected into the agent's system prompt:

```yaml
---
skills: api-conventions, error-handling
---
```

Named preloads use Pi's configured-resource resolution and parser. Trusted project discovery, the configured agent directory, and installed package manifests use Pi's precedence; a trusted project's ancestor `.agents/skills` roots participate when Pi discovers them. Pi-disabled resources, including `skills: ["-skills/review"]`, remain disabled and cannot return through compatibility lookup. Compatibility lookup otherwise retains the historical user roots (`<home>/.agents/skills`, `<home>/.pi/skills`) and explicit top-level `<name>.md` files. A package skill hidden behind a rejected project symlink alias is recovered through a scratch-cwd Pi resolution, so the project's package filters (`skills` allowlists and exclusions, relative or absolute sources) still decide whether it loads. Package discovery remains inspect-only: unavailable configured npm or Git sources are skipped, never installed or lifecycle-executed.

**Name matching:** Pi matches a skill by its frontmatter `name:`. The compatibility lookup runs only when Pi finds no enabled or disabled skill of that name, and matches by file or directory name instead, so a `review/` directory declaring `name: other` answers both `other` and `review`. Per root, `foo` resolves to the first of `<root>/foo.md`, `<root>/foo/SKILL.md`, then `<root>/*/.../foo/SKILL.md` by recursive descent. Descent skips dotfile directories and `node_modules`, never enters a directory that has its own `SKILL.md`, and is byte-order sorted. An unreadable match is skipped and the walk continues. Names with path-traversal characters are rejected: anything but a leading letter or digit followed by letters, digits, `.`, `_` or `-`, or longer than 128 chars. The project compatibility roots (`.pi/skills`, each `.agents/skills`) are walked only for a trusted project.

**Project links:** automatically discovered project roots reject symlinks at `<cwd>/.pi`, `.pi/skills`, each ancestor `.agents`, `.agents/skills`, and their skill entries. This filter runs before this extension accepts project candidates; a separate untrusted Pi resolution restores only a user or package candidate that Pi's realpath deduplication hid behind a rejected project alias, retaining Pi's package-identity precedence. A candidate whose path cannot be canonicalized (raced away or unreadable) is never restored, and the rest of the preload continues. User compatibility roots and installed package resources retain Pi's normal link handling, so a project or global package's `skills/<name>` symlink that points outside the package is followed and injected. The former loader refused links under project roots only; packages were never covered by that refusal, and this matches Pi. Preloading uses the process home; a distinct injected home is refused as described in [In-process factory, clock and home](#in-process-factory-clock-and-home).

## Tool Denylist

Block specific tools from an agent even if extensions provide them:

```yaml
---
tools: read, bash, grep, write
disallowed_tools: write, edit
---
```

This is useful for creating agents that inherit extension tools but should not have write access.

## Architecture

Pi loads the generated `dist/index.ts` bundle. Edit `src/` and run `npm run build` in this package. The package check and npm prepack rebuild it. The bundle includes the quiet row look from `@nredd/pi-compact-tools/row`, an exact workspace development dependency, so the archive loads without that workspace. Rebuild after changing `packages/compact-tools/src/row.ts`.

```
examples/
  workflows/          # Runnable examples, executed by tests/workflow/workflow-examples.test.ts
  agent-tool-description.md
tests/                # Full Vitest suite under Node and Bun
  fixtures/scenario-session.ts # Exported core host, child/provider barriers and isolated homes
  scenarios/          # Real-host suites
  ui/                 # UI behavior
  workflow/           # Workflow behavior
src/
  index.ts            # Extension entry: tool/command registration, /agents menu, rendering
  types.ts            # Type definitions (AgentConfig, AgentRecord, etc.)

  # Agent registry
  default-agents.ts   # Embedded default agent configs (general-purpose, Explore, Plan)
  custom-agents.ts    # Load user-defined agents from .pi/agents/, .agents/agents/, global agents, and pi packages
  package-resources.ts # Agents/workflows declared by installed pi packages (pi.subagents manifest)
  agent-types.ts      # Unified agent registry (defaults + user), tool name resolution
  agent-file-toggle.ts # Locate/edit an agent's .md: enabled: toggle, eject to frontmatter
  agent-color.ts      # Claude Code/Agency Agents name color parsing and badge rendering

  # Execution
  agent-runner.ts     # Session creation, execution, graceful max_turns, steer/resume
  required-tools.ts   # `required_tools` pre-flight and post-bind checks, unknown built-in refusal
  memory-tools.ts     # Memory tool-name expansion shared by the runner and the required-tools checks
  required-tools-input.ts # Shape check for a caller-supplied `required_tools` value (no host SDK imports)
  child-shutdown.ts   # session_shutdown emit + dispose shared by eviction and refused spawns
  agent-manager.ts    # Agent lifecycle, concurrency queue, completion notifications
  nested-tools.ts     # Delegation tools handed to subagents (nested spawn/collect/steer)
  process-budget.ts   # Process-wide running-agent budget shared by every manager (maxActiveSubagents)
  child-context.ts    # AsyncLocalStorage flag marking work done for a child session
  plan-mode-children.ts # Plan mode for children spawned while the parent plans (#437)
  abortable.ts        # Race a wait against Esc without cancelling the background child
  model-call.ts       # In-flight model call tracking: thinking / writing / stalled?
  completion-outbox.ts # Deliver completion notifications at the parent's next boundary, coalesced
  notification-result.ts # How much of a result a notice carries: per-agent cap, batch budget, head+tail clip
  clock.ts            # Shared scheduler/outbox/admission/retention/UI clock and native timers
  detached-results.ts # Session-scoped spool and registry for background agents surviving reload/switch
  group-join.ts       # `group` join mode: one notification per turn's batch, with timeout
  status-note.ts      # Honest status note, salvaged partial output, and child-deferred todo inspection
  error-message.ts    # The text a caught value reports: an Error's message, else String(value)
  usage.ts            # Token usage shapes, accumulators, session-stats readers

  # Invocation surface
  invocation-config.ts # Shared tool-parameter schemas (isolation, cwd, thinking, ...)
  model-selection.ts  # Shared precedence, scope and resolution outcome; stored on the agent record
  model-explanation.ts # Redacted shared-selector configuration preview and registration-only diagnostics
  model-tiers.ts      # Exact static/routed tiers, admission, policy and durable disclosure
  model-resolver.ts   # Model matching: exact provider/modelId, aliases, fuzzy fallback ranked by version
  enabled-models.ts   # Read pi's enabledModels settings (project over global)
  model-scope.ts      # scopeModels allowlist policy, shared by top-level and nested tools
  mention.ts          # `@handle message` grammar: suggestion triggers and send parsing
  mention-clone.ts    # Run a mention's turn in a cloned conversation, off the main chat
  cross-extension-rpc.ts # ping/spawn/stop/consume/steer RPC handlers over pi.events

  # Scheduling
  schedule.ts         # SubagentScheduler: cron / +10m / interval / ISO dispatch
  schedule-store.ts   # PID-locked, session-scoped, atomic schedule persistence

  # Context & environment
  home-paths.ts       # Injected home normalization and Pi agent-directory defaults
  resource-loader.ts  # Fresh scoped settings paths for Pi's real resource/package loader
  memory.ts           # Persistent agent memory (resolve, read, build prompt blocks)
  skill-loader.ts     # Preload named skills through Pi's configured resource discovery (trust-gated, inspect-only)
  output-file.ts      # Streaming output file transcripts for agent sessions
  worktree.ts         # Git worktree isolation (create, cleanup, prune)
  git-path.ts         # Decode git's C-quoted paths (`unquoteGitPath`) for worktree cleanup
  prompts.ts          # Config-driven system prompt builder
  context.ts          # Parent conversation context for inherit_context
  settings.ts         # Persistent settings (~/.pi/agent/subagents.json + .pi/subagents.json)
  env.ts              # Environment detection (git, platform)

  workflow/
    meta.ts           # Extract and validate a script's pure-literal `meta` block
    worker-source.ts  # The sandbox: vm context, determinism prelude, script globals
    runtime.ts        # Worker lifecycle, RPC bridge, semaphore, caps, gate/resume
    progress.ts       # Progress event log and every derived view of it (pure)
    host.ts           # WorkflowHost adapter over AgentManager
    task.ts           # local_workflow task record and batched progress updates
    tool-description.ts # Model-facing description carrying the orchestration patterns
  ui/
    agent-widget.ts       # Persistent widget: spinners, activity, status icons, theming
    agent-row.ts          # The Agent tool row: live one-line summary, expanded prompt/tags/transcript
    notification-view.ts  # Completion notice renderer: one-line collapsed, stats/preview/link expanded
    fleet-list.ts         # FleetView: one-line summary/disclosure and navigable list below the editor
    fleet-state.ts        # Versioned journal checkpoints, bounded failure details and exact overflow counters
    conversation-viewer.ts # Live conversation overlay for viewing agent sessions
    viewer-keys.ts        # Viewer scroll keys resolved through user keybindings
    agent-mention.ts      # `@` roster (running, resumable, and startable agents) + popup rows
    schedule-menu.ts      # /agents → Scheduled jobs submenu
    select-item.ts        # Collision-safe ctx.ui.select wrapper (numbered rows)
    workflow-card.ts      # Inline workflow card (tool result and session entry)
    workflow-dialog.ts    # /agents → Workflows two-pane inspector
```

## Scripted workflows

A workflow is a small JavaScript program that spawns and coordinates many subagents: fan out over a list, push every item through the same stages, verify each result, return a summary. It runs in the background and reports as it goes.

Ask the model for a workflow, or author one using the [reference](#reference). Keep useful scripts in a saved-workflow directory rather than scratch storage. Tool parameters are [here](#subagentworkflow).

### What a workflow is

Use `Agent` for one task or a few known tasks. Use a workflow when discovery determines the fan-out,
items pass through stages, or findings need independent verification. Every `agent()` gets a real
child session with its own tools/model; the coordinator itself has no filesystem or network API.
The run uses a worker thread, not a separate OS subprocess per agent.
Ending the session stops every running workflow and waits up to three seconds
(`WORKFLOW_SHUTDOWN_DEADLINE_MS`) for each worker thread to exit; past that, shutdown proceeds and
a late completion is discarded. While it waits no notice is sent, and a new launch through the
tool or `--subagents-workflow-file` is refused with "The session is shutting down: no new workflow
can start." A second shutdown event in the meantime shares the first one's teardown, reason
included. What happens to the outcome of a run that stops within the deadline depends on how it
was launched:

- `SubagentWorkflow` tool in a file-backed session: on `/new`, `/resume`, `/fork` or `/reload` its
  `Stopped` notice is spooled for the session you left and appears when you return to it; on quit,
  or in a session with no file, it is dropped. Keeping it on a switch follows the held-notice policy background agents already
  use; it is an addition, not something [#1257](https://github.com/nredd/pi-harness/issues/1257)
  required
- `--subagents-workflow-file`: shutdown appends the run's workflow entry and queues its
  `workflow-result` for the next turn before it returns, on quit too

### The lifecycle

#### 1. Ask for one

There is no `/workflows` command. The tool is model-invoked, so you get a workflow by asking for one in the prompt — the same way you ask for anything else. What you say shapes what you get:

| What you say | What you get |
|---|---|
| "audit every route file for missing auth checks" | A discovery agent, then a fan-out over what it found |
| "review the changed files for bugs, and verify each finding before reporting it" | Two stages, the second trying to refute the first |
| "fix the failing test, and don't tell me it's done until `npm test` passes" | A `gate` on the fix agent, and a retry loop around it |
| "use a workflow to …" | Forces the shape when the model would otherwise reach for plain `Agent` calls |

Ask explicitly for a workflow when you want this orchestrator. Host instructions may require explicit opt-in; an ordinary request for a review does not override that policy.

#### 2. Read what came back

The tool returns immediately. The run continues in the background and notifies you when it is done.

```text
Workflow "auth-audit" started in the background.
Task ID: wf_9f3ab21c04de
Script: /home/me/.local/state/pi-subagents/home-me-project/<session>/tasks/wf_9f3ab21c04de.workflow.js

You will be notified when it finishes — do NOT poll or sleep waiting for it.
To iterate, edit the script file and call SubagentWorkflow again with scriptPath.
```

Three things in there matter.

**`Task ID`** is what `resumeFromRunId` takes, and what `/agents → Workflows` lists the run under.

**`Script`** is the file to edit. **It is a scratch file in the pi-subagents state directory (`$XDG_STATE_HOME/pi-subagents`, or `PI_SUBAGENTS_TRANSCRIPT_DIR`), not in your project** — it survives a reboot but is deleted after 30 days without activity. If the workflow turns out to be worth keeping, copy it somewhere durable; see [Save it](#5-save-it). The path means something slightly different depending on how the run was started: for an inline script it is a copy the tool just wrote, and for a run started from `scriptPath` or `name` it is *your own file*, reported straight back.

**The last line is addressed to the model, not to you.** You do not call `SubagentWorkflow` yourself — you tell the model to re-run the workflow at that path.

#### 3. Watch it run

Three surfaces, in increasing order of detail.

A **card in the transcript**, updating as the run goes:

```text
▸ SubagentWorkflow  auth-audit                       3/7 agents · 1m12s
  Find routes missing auth checks, then verify each finding
  ╭─ Scan
  │ └─ ✔ discover        · Explore · haiku 4.5 · 26.4k · 8 tool calls · 25s
  ╰─ Audit
    ├─ ✔ audit:src/a.ts  · Explore · haiku 4.5 · 18.4k · 12 tool calls · 42s
    ├─ ⟳ audit:src/b.ts  · Explore · haiku 4.5 · 8 tool calls · 21s
    └─ ⟳ audit:src/c.ts
  ⎿  auditing 6 route files
```

A **`workflow` row in FleetView**, above the agents, carrying its agent counts where a description would go. `⏎` on it opens the inspector rather than a conversation overlay.

Each row names the model the child *actually* ran on — read back from its session once pi has resolved its defaults, not the string the script asked for — so a fuzzy `model: "haiku"` reads as the model it resolved to, and an `agent()` that named no model still says what it inherited.

The **inspector**, at `/agents → Workflows` — two panes, two levels: phases on the left, that phase's agents on the right, and `⏎` to descend into one agent's prompt, activity and outcome. The detail pane has room for the canonical `provider/model-id` and the thinking level, including a level pi clamped (`thinking: low (asked max)`). A multiline model-fallback note is limited to four rendered rows; its opening and diagnosis survive an explicit omitted-lines marker. The full key table is in [the README](#commands); the four that change the run rather than the view are:

| Key | |
|---|---|
| `x` | Stop the run |
| `p` | Pause — running agents finish, no new ones start, and held time comes off the clock |
| `s` | **Skip** the selected agent: its `agent()` call returns `null` in the script |
| `r` | **Retry** the selected agent: the child is stopped and the same call runs again |

`s` and `r` are not view filters. Skipping an agent puts a `null` into the data your script is assembling, exactly as a terminal failure would; the script carries on with a hole in its results.

The fifth key only shows you something:

| Key | |
|---|---|
| `c` | Open the selected agent's **conversation** — the same viewer a fleet-list row opens, over the dialog |

Because it changes nothing, `c` works at both levels and on an agent that has already settled — which is the usual case, since reading what a child did is most of why the inspector gets opened. The dialog hides itself while the conversation is up and comes back when you close it. A row with no child behind it yet (queued, or replayed from the resume journal) has no conversation to open and does not offer the key.

A run's own agents are not listed separately in the fleet list, the widget, the `/agents` menus or `@handle` resolution — they belong to the run, which reports for them. `c` in the inspector is the one way in to a child's conversation.

#### 4. Edit and re-run

Open the path from the `Script:` line, change it, and ask the model to run it again with `scriptPath`. That is the whole loop, and it is why the script is written to disk at all: iterating means editing a file, not asking the model to re-emit source it already produced.

Re-running normally re-pays for every agent. `resumeFromRunId` avoids that:

> Its unchanged leading `agent()` calls return their recorded results instantly; the first changed or failed call, and everything after it, runs live.

Every run journals each settled `agent()` call beside its script as `<run id>.workflow.jsonl`, and the resume replays the **unchanged prefix** of that journal. It is a prefix and not a lookup table on purpose: a later call that still matches came from a run whose earlier stages no longer exist, so its recorded answer was produced downstream of work that has changed.

Four things it will not do:

- **Cross sessions.** The journal is keyed to the session that wrote it. Restart pi and the run id is dead — you get `No workflow run "<id>" in this session.`
- **Resume a live run.** Stop it from `/agents → Workflows` first; while it is running you get `Workflow "<id>" is still running.`
- **Replay a failure.** A journaled failure ends the prefix, so resuming a run that died at agent 5 retries exactly agent 5. That is the point.
- **Replay a run that used `agent({ resume })` at all.** A replayed agent is text from a file rather than a live child, so there would be no conversation left for a later `resume` to continue.

Replayed rows are annotated `from resume journal` on the card and in the inspector, and the completion notification counts them — a resume never quietly looks like a run that was simply fast. Passing only `resumeFromRunId`, with no script of its own, re-runs that run's own script.

#### 5. Save it

A script you will run more than once belongs somewhere durable. Copy it out of the temp directory into one of these, named `<name>.js`:

| Location | Scope |
|---|---|
| `<project>/.pi/workflows/<name>.js` | This project. Checked in, if you want it shared |
| `<project>/.agents/workflows/<name>.js` | This project, in the tool-agnostic directory |
| `<agent dir>/workflows/<name>.js` | You, everywhere — follows you across projects |

First hit wins, in that order, so a project file shadows a same-named global one.

The file must carry an `export const meta = { name, description }` declaration. Those are ordinary directories that may hold anything, so that declaration is what marks a file as a workflow — name something else and you are told it is not a workflow rather than getting a parse error from halfway through it. Nothing in the file is executed to decide that.

Then invoke it by name: *"run the auth-audit workflow"*. The model passes `name: "auth-audit"` and the run reports that file back as its `Script:`, so the edit-and-re-run loop still works on it.

**Nothing lists your saved workflows for you.** `/agents → Workflows` is a *run* inspector scoped to the current session, not a workflow browser — with five workflows saved on disk it will show you nothing. You reach a saved workflow by naming it to the model, or with [`--subagents-workflow-file=`](#cli-flags). Keeping the names memorable is on you.

#### 6. Parameterize it

A workflow that hardcodes `src/routes/` is a one-off. Take the target from `args` instead, and it becomes reusable:

```js
export const meta = { name: 'audit', description: 'Audit a directory for missing auth checks' }

const root = args?.root ?? 'src/'
const listing = await agent(`List every file under ${root}. One path per line, nothing else.`)
```

`args` is whatever was passed to the tool, verbatim, and it must be JSON-shaped. Now *"run the audit workflow against src/api"* and *"…against src/admin"* are the same workflow.

### A worked example

Use [fan-out-audit.js](examples/workflows/fan-out-audit.js) to discover files and pipeline an audit
into independent verification. [structured-findings.js](examples/workflows/structured-findings.js)
adds object-root schemas when later stages need sortable data rather than prose. Each example is
executed by the workflow example tests; copy it into a saved-workflow directory and parameterize
its target through `args`.

Resume is an unchanged-*prefix* replay, not a cache of matching calls anywhere in the journal.
Changing a verification call invalidates that call and every later journal position, including
later audit calls interleaved by a pipeline. Do not assume every audit result replays merely because
its prompt is unchanged. `schema` failures return `null`; filter/check them before using a result.

### Writing the script yourself

Occasionally you will want to write or heavily edit one. The rules are short.

**`meta` must be a pure literal** — no variables, function calls, spreads, or template interpolation. It is read *before* the script runs, which is what lets the phases appear on screen from the first frame instead of materializing one at a time as agents happen to start. `name` and `description` are required; `phases` and `whenToUse` are optional.

```js
export const meta = {
  name: 'my-workflow',
  description: 'One line, shown on the card and in the permission prompt',
  phases: [{ title: 'Scan', detail: 'grep for candidates' }, { title: 'Fix' }],
}
```

**The body is an async function body.** Top-level `await` and a bare top-level `return` are both allowed — the runtime wraps it. (This is also why a workflow script is not valid standalone JavaScript, and why your editor may complain about the `return`.)

**What you `return` crosses a JSON boundary.** It is checked for cycles, non-finite numbers, sparse arrays, symbol keys and exotic prototypes. Return something useful on its own — the caller sees your return value, not the individual agent outputs.

### Reference

#### Tool parameters

| Parameter | Type | Description |
|---|---|---|
| `script` | string | Inline source. Must begin with `export const meta = { name, description }` |
| `scriptPath` | string | A script file, absolute or project-relative. **Takes precedence over `script`** — this is how an edited workflow is re-run |
| `name` | string | A saved workflow — `<name>.js` in one of the three directories above. Lowest precedence |
| `args` | any | Handed to the script as the `args` global, verbatim. Must be JSON-shaped |
| `resumeFromRunId` | string | Replay an earlier run in this session. Matches `^wf_[a-z0-9-]{6,}$` |
| `title` / `description` | string | Accepted and ignored — for Claude Code parity, so a ported call does not fail. A workflow is named by its `meta` block |

At least one of `script` / `scriptPath` / `name` is required; `scriptPath` wins over `script`, which wins over `name`.

#### `agent(prompt, opts?)`

Spawns one subagent and resolves to its final text — or, with `schema`, to a validated object.

**Returns `null` if the agent failed terminally *or* if you skipped it from the inspector**, indistinguishably. Filter with `.filter(Boolean)` when a `null` would break a later stage, and be careful with in-script retry loops: retrying on `null` will re-run something you deliberately skipped.

| Option | Type | Notes |
|---|---|---|
| `label` | string | Display name in the progress tree. Also the handle `resume` addresses |
| `phase` | string | Put this agent in a named group, overriding the ambient `phase()`. **Use it inside `pipeline`/`parallel` stages**, where the ambient phase races |
| `agentType` | string | Which agent definition to use. Defaults to `general-purpose`; built-ins are `general-purpose`, `Explore`, `Plan`, plus your custom agents |
| `model` | string | `@tier`, exact `provider/modelId`, legacy alias, or explicit fuzzy input like `haiku` |
| `effort` | string | `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Overrides the agent definition's `thinking` for this child; omitted, the definition decides, then the parent's |
| `isolation` | `"worktree"` | Run in a throwaway git worktree. Only when agents write files in parallel and would collide — it costs setup time and disk per agent. Only this option decides, as in Claude Code — an agent file's `isolation:` does not apply to workflow children |
| `gate` | string | A shell command run after the agent finishes; a non-zero exit fails the agent, returns `null` to the script, and records command output on the workflow agent error |
| `resume` | string | Continue the child that ran under that label instead of starting fresh |
| `schema` | object | A JSON Schema with an object root. Resolves to the validated object instead of text |

**Model tiers.** `agent(prompt, { model: '@cheap' })` resolves the user's trusted global/enterprise binding, independently of `enabledModels`. Routed tiers keep router failover; static tiers list credential/quota skips and disclose when no quota signal was used. Missing bindings/routers follow `modelResolution`; exhausted workflow children fail rather than changing tiers. Live resumes retain the original selection. Progress entries, host results and replay journals retain `modelTier` alongside the `modelNote`; replay and re-journaling preserve both without re-resolving historical work. Text results lead with `Model: @cheap -> provider/id via router/cheap`; structured results use the existing `_modelNote`/run-log rules below. See [configuration examples](#model-tiers).

**Model fallback disclosure.** When a child's configured model (`agentModels` or the agent file's `model:`) did not resolve and it ran on another model, the script is told, never silently:

- Without `schema`, the returned text starts with `Note: configured model "x" did not resolve; running on parent model p/id.` and a blank line.
- With `schema`, the payload must stay exactly what the schema describes, so the note is not put in the text. On an object payload it is added as a sibling `_modelNote` string, and in every case it is written to the run log. The field is added only when the schema is a plain `{ type: 'object', properties, required }` schema that does not itself declare `_modelNote` (extra keywords such as `allOf`, `anyOf`, `oneOf`, `$ref`, `patternProperties`, a schema-valued or `false` `additionalProperties` all count as not plain). Otherwise, and whenever the payload already has its own `_modelNote`, your value is left untouched and only the log line carries the note, so name your own field something else if you need it to survive a fallback. A child that failed (`null`) still logs the note. A `resume` result is plain text (resume forbids `schema`) and leads with the note.
- The note is journaled with the answer, so a resumed run replays the same `_modelNote`, log line and row annotation. Journals written before this existed replay with no note.

Any other key is rejected **by name** at the call. Note that this checks option *keys*, not option *values* — an `agentType` that names no known agent falls back to `general-purpose` silently.

Combination rules: `resume` cannot be combined with `agentType`, `model`, `effort`, `isolation`, `gate` or `schema` — a resumed child keeps the agent type, model and tree it was started with, and its session predates the `StructuredOutput` tool.

#### `pipeline()` and `parallel()`

```js
await pipeline(items, ...stages)   // no barrier between stages
await parallel(thunks)             // barrier: waits for all of them
```

**`pipeline` has no barrier.** Item A can be in stage 3 while item B is still in stage 1, so the total time is the slowest single *chain* rather than the sum of the slowest per stage. Each stage receives `(previousResult, originalItem, index)` — the original item and its index stay available in later stages, so you do not have to thread them through the return value. A stage that throws drops that one item to `null` and skips its remaining stages.

**`parallel` is a barrier.** It waits for everything before anything moves on, so if five agents run and the slowest takes three times the fastest, four sit finished doing nothing. A thunk that throws becomes `null` without taking its siblings down.

Prefer `pipeline` unless a stage genuinely needs every prior result *together* — deduplicating across the whole set, deciding whether to continue at all, or a prompt that compares one result against all the others. Needing to flatten, map or filter is not such a case; do that inside a pipeline stage.

#### `workflow(nameOrRef, args?)`

Runs a saved workflow inline and returns its value. Pass a name, or `{ scriptPath }`. `args` becomes the child's `args` global.

The child runs in the *same* worker and vm context under its own globals, so it shares this run's concurrency cap, agent counter, abort signal, journal and budget by construction — its agents are simply this run's agents, controllable from the same inspector. What it does not share is phase state: the child's phases render as their own `▸ <name>` group.

**One level only** — `workflow()` inside a child throws saying so. An unknown name, an unreadable path, a child carrying no `meta`, or a child that will not parse all throw into the calling script, so `try`/`catch` if you want to handle them. Capped at 256 nested calls per run.

#### `phase()`, `log()`, `args`, `budget`

- **`phase(title)`** — start a new progress group; subsequent `agent()` calls are grouped under it. Inside `pipeline`/`parallel` stages use the `phase` *option* instead, since the ambient phase races.
- **`log(message)`** — a progress line under the tree, for you to read.
- **`args`** — whatever was passed as the tool's `args`, verbatim; `undefined` if none.
- **`budget`** — `{ total, spent(), remaining() }`. **`total` is always `null` here**: it comes from a token-target directive pi does not have. That is deliberate rather than broken — Claude Code scripts guard on it (`while (budget.total && budget.remaining() > 50_000)`), and those guards correctly do not fire instead of throwing on a missing global. `remaining()` is `Infinity` with no target. `spent()` is real, and counts output tokens this run's agents have used.

#### Where files live

| What | Where |
|---|---|
| An inline script, as run | `$XDG_STATE_HOME/pi-subagents/<encoded-cwd>/<session>/tasks/<run id>.workflow.js` |
| The resume journal | the same directory, `<run id>.workflow.jsonl` |
| Saved workflows | `.pi/workflows/` → `.agents/workflows/` → `<agent dir>/workflows/` → installed pi packages, first hit wins |

The first two are scratch: state storage, pruned after 30 days idle (or wiped with the temp dir if the state dir was unwritable). Only the third is durable, and copying a script there is a manual step.

A pi package can ship workflow scripts too, by declaring them in its `package.json`:

```json
{ "pi": { "subagents": { "workflows": ["./workflows"] } } }
```

Package directories are searched **last**, so a script of yours always wins the name, and only packages pi has actually installed are read — see [Shipping agents in a pi package](#shipping-agents-in-a-pi-package) for the full manifest and how discovery works. A package script still has to carry the `export const meta = …` declaration to count as a workflow. Set `"packageWorkflows": false` in `subagents.json` (or `/agents → Settings → Package workflows`) to leave package scripts out; the setting is separate from `packageAgents` because a workflow is JavaScript this extension executes.

#### Limits and caps

| Limit | Value |
|---|---|
| Agents running at once | `max(1, min(16, cpus - 2))` — 6 on an 8-core machine |
| Agents per run, total | 1000 |
| Items per `parallel`/`pipeline` **call** | 4096 |
| Nested `workflow()` calls per run | 256 |
| Script length | 512 KiB |

These are three different things and are easy to conflate: 1000 is a budget for the whole run, the concurrency figure is how many run *simultaneously*, and 4096 is per call rather than per run. Excess items queue rather than melting the machine.

Above 25 scheduled agents, or 1.5M tokens actual or projected, the card adds `⚠ Large workflow · /agents → Workflows to stop`.

A run's concurrency limit is its own, independent of the session's `maxConcurrent` and `maxConcurrentForeground` pools — its agents do not enter either. They do count toward the process-wide `maxActiveSubagents` budget when it is on (see the README's Process budget), so a run's agents can wait there too.

#### Settings and the CLI flag

`workflowsEnabled` is **on**; leaving it unset means *auto*, which is on unless another extension already offers a `Workflow` or `SubagentWorkflow` tool, in which case this one stands down for the session. Setting it explicitly pins it. See [Persistent settings](#persistent-settings).

`pi --subagents-workflow-file=<path>` runs a workflow at startup, including headless under `pi -p`. Use the `=` form — the bare `--flag value` spelling swallows the next argument. See [CLI flags](#cli-flags).

### Recipes

| Need | Pattern and example |
| --- | --- |
| Discover a runtime-sized list, then check every finding | `pipeline` in [fan-out-audit.js](examples/workflows/fan-out-audit.js) |
| Sort/filter structured results | Object-root `schema` in [structured-findings.js](examples/workflows/structured-findings.js) |
| Verify a fix with an actual command | `gate` in [gated-fix.js](examples/workflows/gated-fix.js) |
| Retry with the same child's context | `label` then `resume` in the gated-fix example; ask the child to inspect its own gate output |
| Synthesize independent opinions together | Earned `parallel` barrier in [review-panel.js](examples/workflows/review-panel.js) |
| Reuse a saved workflow | One-level `workflow()` in [compose.js](examples/workflows/compose.js) |

A failed gate returns `null` but leaves its child resumable. Gates run in the child's worktree
when isolated; an LLM's claim is not a substitute for command output. The model-facing tool
description carries the orchestration patterns; ask for the needed verification explicitly.

### Troubleshooting

**Finding the script line that failed.**
Failed runs include the authored stack in their result, result preview and completion notification;
compact status text still shows only the error message. `workflow.js` names the
root script and `workflow:<meta.name>.js` names a nested script. Lines and columns
refer to the source you wrote, including its `export const meta` declaration,
not the runtime's async wrapper. The shared compiler keeps authored lines intact
rather than relying on VM offsets, which Bun 1.3/1.4 ignore. Structured stack
frames map first-line columns without replacing Error objects, subclasses or causes.
Bun 1.3 parser errors expose a line but no usable column; those show the authored
line without an invented caret. Node and Bun 1.4 parser excerpts retain their
reported authored caret column; truncated excerpts are handled without masking
the original SyntaxError. Runtime error frames retain exact columns.
The worker transports at most 16,384 characters of stack text across eight cause levels
and 4,096 characters of message text; cyclic causes stop at the repeated value. Captured
stacks and message text are not reinterpreted as source frames. The LLM-facing
result retains the concise message before the bounded stack unless the stack's
first line is exactly the message or ends with `: <message>` (an error heading).
A mere substring in captured context does not suppress the concise message.
The combined worker diagnostic result is at most 20,481 characters: 4,096 for
the message, one newline and 16,384 for the stack. Completion notifications
retain their existing 4,000-character result limit. Trusted-workflow diagnostics
can include host file paths and user-controlled captured stacks; these bounds are
not sanitization or credential isolation. Host frames are retained for error and
cause context.

To reproduce the offset bug, run `tests/workflow/workflow-runtime.test.ts`'s
`reports line numbers that match the script the author wrote` case under Node
and Bun. The old wrapper inserted a newline and relied on `vm.Script.lineOffset`
to undo it; Bun ignored the offset and reported `workflow.js:4:23` instead of
line 3. `compileWorkflow` now shares line-preserving compilation for root and
nested scripts; `authoredFrame` adjusts only structured first-line frames of
known synthetic workflow filenames. No user path is evaluated or used as a
source filename. Nested parser failures now retain their original error object
and synthetic source filename rather than adding a `workflow("<label>")` message
wrapper; resolution failures still include that reference label.
`installAuthoredStacks` is compiled inside the VM realm, including its private
filename Set and formatter functions. Only primitive prefix length and filenames
cross in; the formatter adds no host callback or host-object constructor route.
The Set lasts one worker/run and is bounded by the root compilation plus accepted
nested calls (256 by default), not a process-wide registry.

**The run failed with `… is unavailable in workflow scripts (breaks resume)`.**
The script called `Date.now()`, `new Date()` or `Math.random()`. A script that varies run to run cannot be replayed from its journal, so these throw. Use the loop index for ids, pass timestamps in through `args`, or stamp them after the workflow returns. This most often bites pasted-in helper code, and it throws at the line that calls it — *after* you have already paid for the preceding agents.

**`The meta object must be a PURE LITERAL — no variables, function calls, spreads, or template interpolation.`**
`meta` is evaluated before the script runs, in an empty context, so it cannot reference anything. Move the dynamic part into the body.

**`agent() opts.<key> is not a recognised option.`**
A typo, or an option from a different tool. The supported set is `label`, `phase`, `model`, `agentType`, `isolation`, `gate`, `resume`, `effort`, `schema`.

**An agent ran as the wrong type and nothing said so.**
An `agentType` that names no known agent falls back to `general-purpose` **silently** — unlike the `Agent` tool, which tells you. Option *keys* are validated; option *values* are not. Check the spelling against `/agents`; matching is case-insensitive, and a disabled agent does not count.

**`agent()` returned `null`.**
The agent failed terminally, or you skipped it with `s` in the inspector. These are indistinguishable to the script. With `schema`, it also covers a child that never produced a payload matching the schema.

**A `schema` call came back as `null` even though the agent clearly answered.**
`schema` is pressure, not a guarantee. The child gets a `StructuredOutput` tool, `constrainedSampling` set to `strict: "prefer"`, and a validation-and-retry round trip — three soft pressures, where Claude Code has one hard one (it can force the tool call; this cannot, because `toolChoice` is not plumbed through pi's `AgentSession`). Keep schemas small and flat, and `.filter(Boolean)` after every schema stage.

**The run failed complaining about an un-awaited `agent()`.**
A dropped `await`, usually inside a `pipeline` stage. The run would otherwise finish while children were still working and throw their results away, so it fails instead — immediately rather than draining, since an agent that ignores its abort signal would wedge the run forever.

**`Cannot run with isolation: "worktree"`.**
The message names the directory it tried and the cause: not a git repo, no commits yet, a git timeout, or `git worktree add`'s stderr. Isolation is a strict guarantee rather than a hint, so it fails loudly instead of quietly running in your main tree. Initialize git and commit at least once, or drop the option.

**`No saved workflow named "x". Looked in: …`**
The file is not in any of the three directories, or it is there but carries no `export const meta =` declaration, so it is not recognized as a workflow. The message lists the directories it searched and any workflows it did find.

**The run seems stuck with agents queued, or reports zero completed agents.**
Concurrency is capped at `max(1, min(16, cpus - 2))`. Queued agents start as slots free. A pause (`p`) also holds new starts while letting running agents finish.

The summary counts successful completions, not starts. Children deliberately do not appear as separate ordinary fleet agents: open `/agents → Workflows`, then `c` on a started child to inspect its conversation. The launch envelope proves acceptance, not child execution. Workflow token/tool totals are collected when a child settles; zero totals while children run, or immediately after stopping them, do not prove inactivity. Journal entries are also appended only when calls settle, so no journal yet does not mean no child started. Check actual child tool results before diagnosing a dispatch failure or starting replacement writers.

Counts use each agent index's latest progress entry. Queued, started and model-resolution events for one child are not additional agents. This applies to the transcript card and completion/stop notification alike.

### What workflows can't do

- **No filesystem, network or module access inside the script.** All real work happens in the agents it spawns, which have their normal tools.
- **No `eval` or `Function(...)`** — code generation is off in the vm; they throw `EvalError`.
- **No cross-session resume.** Journals are per session.
- **No resume at all for `--subagents-workflow-file` runs** — that path never journals.
- **No UI that lists or launches saved workflows.** The inspector shows this session's runs.
- **No scheduled workflows.** The scheduler runs agents, not workflows.
- **Results are not persisted** beyond the journal and the transcript card.
- **No driving one from another extension.** A workflow cannot be started or steered over the `pi.events` bus, and its agents are invisible to the RPC surface — they emit no lifecycle events, and `subagents:rpc:stop` refuses them. See [here](#driving-subagents-from-another-extension).

The sandbox is a determinism and accident boundary, not a defence against a deliberately hostile script. Disabled code generation blocks realm-local `eval` and `Function`, including the realm-native stack formatter's constructor. Existing injected globals such as `agent` are host closures whose constructors remain a host-Function escape; this is not a credential or filesystem isolation boundary. Run only trusted workflow scripts.

### Coming from Claude Code

This is a port of Claude Code's `Workflow` tool down to its state model, so **a script written for Claude Code runs here unchanged.** `tests/workflow/workflow-claude-code-compat.test.ts` runs the canonical `review-changes` example from that tool's own description, verbatim.

Identical: `agent()`, `pipeline()`, `parallel()`, `workflow()`, `phase()`, `log()`, `args`, `budget`; the `meta` block; `schema` returning a validated object; one-level `workflow()` nesting; the determinism throws.

Different:

- The tool is **`SubagentWorkflow`**, not `Workflow` — pi's tool registry is flat across extensions, and the winner of a name clash also overwrites the loser's description.
- **`budget.total` is always `null`**, because pi has no token-target directive. Claude Code's `budget.total`-guarded patterns therefore run unchanged, just without firing.
- **`schema` is pressured, not forced** — see the troubleshooting entry above.
- If both extensions are loaded, this one **stands down** rather than offering the model two orchestrators.

Additions on this side: `gate`, `resume`, `effort`, journal-backed `resumeFromRunId`, and the un-awaited-`agent()` check. All are optional, which is what keeps a Claude Code script portable.

### Examples

Every file below is executed by `tests/workflow/workflow-examples.test.ts` against a stub host on each CI run, so none of them can silently rot.

| File | Demonstrates | Runs as-is? |
|---|---|---|
| [`fan-out-audit.js`](examples/workflows/fan-out-audit.js) | Runtime fan-out, `pipeline`, `label`, per-stage `phase` | Yes — takes `args.root` |
| [`structured-findings.js`](examples/workflows/structured-findings.js) | `schema` on both stages, objects instead of prose | Yes |
| [`gated-fix.js`](examples/workflows/gated-fix.js) | `gate`, `resume` retry loop | Needs a real test command |
| [`review-panel.js`](examples/workflows/review-panel.js) | An earned `parallel` barrier, `effort` tiering, `model` | Yes |
| [`compose.js`](examples/workflows/compose.js) | `workflow()` nesting and `args` plumbing | Needs `lib/count-child.js` saved |

Copy one into `.pi/workflows/` to make it yours.

## Shipping subagents in a pi package

A pi package can declare its own subagents and workflow scripts. Installing the package is then the whole setup — no copying `.md` files into every project's `.pi/agents/`, and no sync script running on container start ([#109](https://github.com/tintinweb/pi-subagents/issues/109)).

This guide is for both sides of that: authoring a package that ships agents, and controlling which packages a machine accepts them from.

For where locally-authored agents live and what their frontmatter accepts, see [`README.md`](#custom-agents).

### The idea

Declare package resources explicitly. Conventional directories are not discovered automatically,
`node_modules` is never scanned, and package agents rank below every local agent. Installing a
package is the trust decision, not a sandbox; narrow accepted resources with the settings below.

### Authoring

#### 1. Declare the paths

```json
{
  "name": "my-subagents",
  "version": "1.0.0",
  "keywords": ["pi-package"],
  "pi": {
    "extensions": ["./src/index.ts"],
    "subagents": {
      "agents": ["./agents"],
      "workflows": ["./workflows"]
    }
  }
}
```

`keywords: ["pi-package"]` is pi's discoverability convention, not a requirement. The `extensions` entry is only there to show the keys coexisting — a package can ship agents and nothing else.

Adding `pi.subagents` is safe for pi itself: its manifest reader looks at `extensions`, `skills`, `prompts` and `themes` and ignores every other key.

#### 2. Put the files there

```
my-subagents/
├── package.json
├── agents/
│   ├── researcher.md
│   └── reviewer.md
└── workflows/
    └── audit.js
```

An agent file is an ordinary agent `.md` — the same frontmatter a `.pi/agents/` file takes, documented in [`README.md`](#custom-agents). A workflow file is an ordinary saved workflow, and still has to carry its `export const meta = …` declaration to count as one ([here](#scripted-workflows)).

```markdown
---
name: pkg-researcher
description: Research with sources, for the my-subagents toolchain
tools: read, grep, ext:my-mcp/search
model: claude-haiku-4-5
---

You research things. Cite what you read.
```

#### 3. Ship it

Include the directories in the published tarball — npm's `files` field, or an `.npmignore` that does not exclude them. Then:

```bash
pi install npm:my-subagents          # published
pi install git:github.com/me/repo    # straight from git
pi install /path/to/my-subagents     # local checkout, for development
pi install ./my-subagents -l         # project scope, into .pi/settings.json
```

A local-path install is not copied, so an edit to the agent file is live on the next `Agent` call — the fastest authoring loop.

#### Entry syntax

Entries are paths relative to the package root.

| Entry | Meaning |
|---|---|
| `"./agents"` | A directory. Scanned for `*.md` (`*.js` for workflows), non-recursively. |
| `"./agents/one.md"` | A single file, taken as-is. |
| `"!./agents/wip.md"` | An exclusion. Applies to a file inside an included directory, which is the only form that does anything useful. |

The exclusion may name a path the package does not ship yet, so a file added in a later version is still skipped rather than silently appearing.

Nothing outside the package root is read. The containment check runs on canonical paths, so `../../.ssh` is refused and a symlinked `agents/` pointing at `/etc` does not get around it either.

Glob patterns are deliberately **not** supported. Pi expands globs because it resolves four resource types across arbitrary layouts; here the entries are one or two directories, and answering a glob would mean walking a third-party tree.

#### Accepted spellings

All four mean the same thing. The top-level `pi-subagents` key is the one [`nicobailon/pi-subagents`](https://github.com/nicobailon/pi-subagents) reads, so a single manifest works with either extension.

```jsonc
"pi": { "subagents": { "agents": ["./agents"], "workflows": ["./flows"] } }
"pi": { "subagents": ["./agents"] }            // shorthand for { "agents": [...] }
"pi-subagents": { "agents": ["./agents"] }
"pi-subagents": ["./agents"]                   // shorthand for { "agents": [...] }
```

`pi.subagents` wins if a package carries both.

#### Naming

A package agent registers under its frontmatter `name:`, with no namespace prefix. There is no `mypkg:researcher` form (yet — the `:` character stays reserved for it, so agent names may not contain one).

That makes a name a shared space, so prefix anything that could collide: `acme-researcher` rather than `researcher`. Two packages claiming one name is last-load-wins with a warning naming the file that took over, and *any* local file claiming it takes it from both.

### Operating

#### Which packages are read

Only what pi itself has installed — the `packages[]` array in pi's `settings.json`, global (`~/.pi/agent/settings.json`) and project (`.pi/settings.json`), resolved through pi's own package manager so npm, git and local sources all land on the right install root.

`node_modules` is never scanned. Being a transitive dependency of your project means nothing here, exactly as it means nothing to pi.

A package listed only by a project's settings stays invisible until you trust the project, matching pi — an untrusted `.pi/settings.json` is not read at all. This is the shape a team distributes agents in: commit the package to `.pi/settings.json`, and everyone who trusts the repo gets them.

At activation only global resources load. The first canonical `session_start` applies project trust and re-registers the `Agent` schema and description before the first provider turn, including newly trusted project packages. No second session is required.

#### Precedence

Lowest to highest:

| | Source |
|---|---|
| 1 (lowest) | Built-in agents (`general-purpose`, `Explore`, `Plan`) |
| 2 | Installed pi packages |
| 3 | `$PI_CODING_AGENT_DIR/agents/*.md` (global) |
| 4 | `.agents/agents/*.md` (project workspace) |
| 5 (highest) | `.pi/agents/*.md` (project) |

A package can offer a `reviewer`; it can never take the name from a `reviewer` of yours. This mirrors pi's own precedence for package-provided skills and Claude Code's for plugin agents.

Saved workflows resolve first-hit-wins over the same ordering, so package directories are searched last.

One consequence worth knowing: a package agent *does* outrank a built-in. A package could ship a `general-purpose` — which is also the default `fallbackSubagent` — and take over unspecified delegation. Narrow the gate below if that matters for your setup.

#### In `/agents`

A package agent is listed with a `▪` badge and is read-only: its file lives under pi's install root, where an edit is lost on the next `pi update` and a delete is undone by the next `pi install`.

The badge says a package won, not which one. The declaring package's name — the full `@scope/name`, which is also what you can write into a [`packageAgents` allowlist](#turning-it-off) — is prefixed to the description line under the highlighted row, and titles the agent's action menu.

- **Eject** copies it into your project or personal agent directory as an editable file that shadows the original. The copy carries the agent's full configuration, including `ext:` tool selectors and `persist_session`.
- **Disable** writes an `enabled: false` stub at project or personal scope, which shadows the package definition without touching it. Deleting that stub restores the package agent.

An agent the *package author* shipped with `enabled: false` shows as disabled and offers no Enable — only the package can take that back. Ejecting it is the way out: the copy is written without an `enabled:` line, so the ejected agent is on.

#### Turning it off

`packageAgents` and `packageWorkflows` in [`subagents.json`](#persistent-settings) both default to `true`:

```json
{
  "packageAgents": ["my-subagents"],
  "packageWorkflows": false
}
```

| Value | Effect |
|---|---|
| `true` (or absent) | Every declaring package contributes. |
| `false` | None do. |
| `["a", "b"]` | Only those packages. |

A list entry matches the unscoped short name (`@acme/tools` → `tools`), the full package name, or the settings source string, case-insensitively. A bare string is read as a one-entry list, so a `"my-pkg"` typo narrows the gate rather than silently widening it.

The two are separate on purpose: an agent is markdown handed to a model, a workflow is JavaScript this extension executes, so package agents can be accepted while package workflow scripts are refused.

Both appear in `/agents → Settings` as on/off rows. An allowlist is hand-written in `subagents.json`; toggling the row replaces it, and the toast says what it replaced.

#### Why on by default

Installing a package is already the trust decision. Pi executes an installed package's `extensions/` and puts its `skills/` descriptions in the system prompt, with no per-resource prompt — [pi's own docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md) say so plainly: *"Pi packages run with full system access."*

A declared `.md` agent is strictly less privileged than what the same package already runs, so it rides the boundary the user crossed at `pi install` rather than inventing a second one. The gate exists for narrowing that anyway, not as a second install step.

### Troubleshooting

**The agent does not appear.**

1. `pi list` — is the package in pi's settings at all? Discovery reads that array, not `node_modules`, and not a `pi -e` source: a `--extension` install is resolved for that one run and never written to `packages[]`, so its agents stay invisible even though its extensions and skills load.
2. Does `package.json` carry `pi.subagents` (or `pi-subagents`)? A `pi` key that declares only `extensions` contributes no agents; the conventional `agents/` directory is not scanned.
3. Is the file `*.md` directly inside a declared directory? The scan is not recursive.
4. Does the frontmatter parse, and does it have a `name:`? A broken file is skipped with a `[pi-subagents] Skipping agent file …` warning on stderr.
5. Is `packageAgents` set to `false` or to a list that does not include it? Check `/agents → Settings → Package agents`.
6. Is the package configured only in an untrusted project's `.pi/settings.json`? Trust the project, or install it globally.

**It appears but a different one runs.** A local file of the same name outranks it. `/agents` shows the badge of whichever won — `•` project, `◦` global, `▪` package.

**Edits to the package file do nothing.** Agents reload on every `Agent` call, so a local-path install picks up edits immediately. An npm or git install is a copy under `~/.pi/agent/{npm,git}/`; edit the source and reinstall, or install the local path during development.

**A file over 1 MB is skipped.** Package files are third-party content re-read on every spawn, so there is a per-file ceiling, matching Claude Code's for plugin agents. Local files are unbounded.


### Reference

| | |
|---|---|
| Manifest keys | `pi.subagents.agents`, `pi.subagents.workflows`, `pi-subagents.agents`, `pi-subagents.workflows`, plus the bare-array shorthand for each |
| Settings | `packageAgents`, `packageWorkflows` — `boolean \| string[]`, default `true` |
| Agent file layout | `<declared dir>/*.md`, non-recursive |
| Workflow file layout | `<declared dir>/*.js`, must carry `export const meta = …` |
| Per-file size ceiling | 1 MiB |
| Discovery source | pi's `settings.json → packages[]`, global and project |
| Precedence | Above built-ins, below every local agent |
| Implementation | [`src/package-resources.ts`](src/package-resources.ts) |

## Driving subagents from another extension

Another pi extension can spawn a subagent, listen for subagent completion, read the result, steer and stop the run — all over the `pi.events` bus, without importing this package directly. Five request/reply channels (`subagents:rpc:ping`, `subagents:rpc:spawn`, `subagents:rpc:stop`, `subagents:rpc:consume`, `subagents:rpc:steer`), the lifecycle events in README's [event table](#events), one per-message usage event (`subagents:usage`), one terminal `subagents:disposed`, and one in-process registry at `Symbol.for("pi-subagents:manager")`.

The thing worth understanding up front is that **the bus is in-process.** Every "RPC" call here is a synchronous `pi.events.emit` into the same event loop, and every reply comes back the same way. That single fact explains most of what follows: why `signal` and the `on*` callbacks work on a spawn payload at all, why a `consume` fired inside a `subagents:completed` handler lands *before* the notification decision has been made, and why none of this survives a real process boundary.

Start with the [channel examples](#cross-extension-rpc) and [event table](#events). This reference covers spawn options, errors, notification consumption, registry access and protocol-version limits.

### Spawn options

`subagents:rpc:spawn` forwards `options` to `AgentManager.spawn` — but not verbatim. The manager's `spawn` behind the RPC is `spawnTopLevel` in `src/launch/top-level.ts`, which deletes internal-only fields first, and then `spawnResolved` overwrites the activity-tracker callbacks with its own. The full interface is `SpawnOptions` in `src/agent-manager.ts`; what a bus caller actually gets is three different things.

**Honoured** — set these and they take effect:

| Field | Type | Notes |
|---|---|---|
| `description` | string | What the agent is doing. Shown in the widget, FleetView and the completion notification |
| `name` | string | A memorable second handle (`@auth-audit`). Slugged, never validated — anything unusable degrades rather than failing the spawn |
| `model` | `Model`, `"@tier"` **or** `"provider/modelId"` | Strings are validated at the RPC boundary against `ctx.modelRegistry`; the shared spawn selector retains the raw request and stores its outcome on the record. `null` means no explicit override: `agentModels[type]`, `agentModels["*"]`, definition, then parent apply. Only explicit non-tier strings retain fuzzy matching; tiers and alias members resolve exactly, independently of `enabledModels` — see [Model tiers](#model-tiers) |
| `maxTurns` | finite number | Turn ceiling for the run; the lower of this and the agent definition's cap applies, so it can tighten but never loosen it. `0` means unlimited only when the definition sets no cap. Omit to inherit (`null` counts as omitted); strings (including numeric strings) and non-finite numbers are rejected |
| `isolated` | boolean | Strips extensions, skills and nested tools. Applies only when the agent file leaves `isolated:` unset — frontmatter is authoritative. **Not** a git worktree — see the trap table below |
| `inheritContext` | boolean | Fork the parent conversation into the child. Only this option decides — an agent file's `inherit_context:` does not apply to RPC spawns |
| `thinkingLevel` | ThinkingLevel | Overrides the agent definition's thinking default for this run; clamped to what the resolved model supports |
| `isBackground` | boolean | Occupies a `maxConcurrent` slot and queues behind them. Every RPC spawn runs detached regardless; this is what decides whether it is *pooled* |
| `bypassQueue` | boolean | Starts immediately even when the concurrency limit would queue it. The slot is still counted once running |
| `structuredOutput` | CompiledSchema | Makes the child report through a `StructuredOutput` tool |
| `isolation` | `"worktree"` | Temp git worktree, committed to a `pi-agent-*` branch on completion. The agent file's `isolation:` wins: `worktree` applies even when this is omitted, and `off` refuses it |
| `requiredTools` | string[] | Tool names the child must have; a missing one refuses the spawn before it starts (see [Required tools](#required-tools)). Anything but an array of strings is rejected with `required_tools must be an array of tool name strings.` |
| `cwd` | absolute path | The agent's tools operate here; `.pi` config still loads from the parent session's project, and the child reports this directory as untrusted (`ctx.isProjectTrusted()` is `false`) |
| `invocation` | AgentInvocation | Resolved snapshot used for UI display |
| `signal` | AbortSignal | Aborting it stops the subagent |
| `onSpawned` / `onQueued` / `onCompaction` / `onBeforeWorktreeCleanup` | functions | Fire as documented on `SpawnOptions` |

**Silently stripped** — set these and nothing happens, with no error and no note. Each deletion is a deliberate guard, and the reasons are worth knowing because they say what the surface refuses to let a caller forge:

| Field | Why it is taken away |
|---|---|
| `parentAgentId` | Ownership. A forged parent hides your agent under someone else's nested tools |
| `workflowId` | A forged value would hide an RPC-spawned agent inside someone else's workflow — and take it out of the concurrency pool with it |
| `depth`, `maxSubagentDepth` | The nesting cap is inherited, not declared |
| `configCwd` | Config-discovery root; only nested launches may set it |
| `configProjectTrusted` | Trust decision for `configCwd`; a forged `true` would trust a directory the user never opened. Only nested launches set it, always paired with `configCwd` |
| `rootSessionId` | Names a transcript directory, so a forged value is a path-traversal primitive |
| `resumeSessionFile` | Worse: it names a file to **open and replay** as a conversation. Dispatcher only, and only from a path this extension itself recorded |
| `reclaim` | Bypasses handle allocation, so a forged value would duplicate a live agent's name and make `@handle` ambiguous |
| `previousId` | Names the evicted agent a reopen continues, so a forged value would make lifecycle events claim another agent's id |
| `blocking` | Every spawn through here is detached. A forged `blocking` would charge it to the foreground pool and defer it behind a queue whose gate nobody is holding |
| `modelSelection`, `modelFallback`, `modelTier`, `previousModelTier` | Internal resolution outcomes. A caller cannot forge a different selection, bypass scope validation, or invent a fallback disclosure |

**Silently overwritten** — `onToolActivity`, `onTextDelta`, `onTurnEnd`, `onSessionCreated` and `onAssistantUsage` are replaced by the activity tracker's own (`spawnResolved`, `src/launch/top-level.ts`). Every programmatic spawn passes through one funnel so none can supply half-wired callbacks; a half-wired tracker renders worse than none, which is the bug behind a row that reads `thinking…` for an agent's whole life ([#181](https://github.com/tintinweb/pi-subagents/pull/181)).

Four things that are not obvious from the tables:

- **Nothing is required at runtime.** `description` is non-optional in TypeScript and never validated. A spawn with no `options` at all is legal and is what "returns agent id on success" in `tests/cross-extension-rpc.test.ts` pins.
- **`bypassQueue` is not stripped.** Its own doc comment scopes it to the scheduler and the `/agents` generator, but a bus caller can set it and skip the `maxConcurrent` check.
- **`structuredOutput` is documented "set only by the workflow host"** (its field comment on `SpawnOptions`) and is also not stripped.
- **`signal` and the `on*` callbacks are function values.** They work only because the bus is in-process. A caller that genuinely serializes its payload cannot use them, and they arrive as `undefined` rather than failing.

#### Names that look right and are not

One of these already shipped as a bug in this project's own README example, so it is worth reading the table even if you are sure.

| You might write | What it does | What you meant |
|---|---|---|
| `run_in_background` | Forwarded verbatim and ignored — it is the [`Agent`](#agent) *tool's* parameter name | `isBackground` |
| `isolated: true` | Disables extensions, skills and nested tools | `isolation: "worktree"` for a git worktree |
| `isolation: "worktree"` | Creates a git worktree | `isolated: true` to strip capabilities |
| `configCwd` | Stripped | `cwd` |
| `max_turns` / `thinking` / `inherit_context` | Ignored — tool and frontmatter spellings | `maxTurns` / `thinkingLevel` / `inheritContext` |
| `memory` | Nothing. **There is no such option** | Memory scope comes only from the agent definition's frontmatter |

**None of these produce an error.** Option keys are not validated on this path at all — unknown ones are accepted and dropped. (Contrast `agent()` inside a [workflow](#scripted-workflows), which rejects unknown keys by name.)

### Errors

Every failure reaches the caller as `{ success: false, error }`, where `error` is `err?.message ?? String(err)` (`handleRpc` in `src/cross-extension-rpc.ts`) — so these strings are what you will actually see.

| Error | Source |
|---|---|
| `No active session` | spawn handler, `src/cross-extension-rpc.ts` — called before the first bound `session_start`, or in a session that excludes pi-subagents |
| `maxTurns must be a finite number` | spawn handler, `src/cross-extension-rpc.ts` |
| `Model override "<label>" provided but ctx.modelRegistry is unavailable` | spawn handler, `src/cross-extension-rpc.ts` |
| `Model not found: "<input>".` + in-scope available models | `resolveModel`, `src/model-resolver.ts` |
| `Model not in scope: "<input>".` + allowed models | `checkModelScope`, `src/model-scope.ts` — only with `scopeModels` on, and checked against the *resolved* model |
| `Unknown or disabled agent type: "<raw>". Available: <list>.` | `resolveSpawnTypeIn`, `src/agent-types.ts` — only under `fallbackSubagent: none` |
| `No agent type given. Available: <list>.` | `resolveSpawnTypeIn` — same condition |
| `<reason> The configured fallbackSubagent "<x>" is itself unknown or disabled. Available: <list>.` | `resolveSpawnTypeIn` |
| `SpawnOptions.cwd must be an absolute path: "<value>"` | `assertValidSpawnCwd`, `src/agent-manager.ts` |
| `SpawnOptions.cwd does not exist: "<cwd>"` | `assertValidSpawnCwd` |
| `SpawnOptions.cwd is not a directory: "<cwd>"` | `assertValidSpawnCwd` |
| `SpawnOptions.cwd is not readable (<code>): "<cwd>". ...` (or `The session cwd is not readable ...` when no `cwd` is given); `<code>` is `EACCES` or `EPERM` | `assertSpawnCwd`, at `spawn` and again at the queued start |
| `Cannot run with isolation: "worktree": <cause>. <hint>` | `AgentManager.startAgent`, surfaced through `awaitStartup`. `<cause>` names the directory tried and why: not inside a git repository, no commits yet, a git timeout, or `git worktree add`'s stderr |
| git plumbing failures | `src/worktree.ts` |
| `Subagent queue is full (128 waiting for the process-wide maxActiveSubagents limit). ...` | `AgentManager.spawn`, `BUDGET_QUEUE_FULL_ERROR` in `src/process-budget.ts` — only with `maxActiveSubagents` on. Short of that, an RPC spawn at the cap returns its id and waits as `queued`, whatever `isBackground` says |
| `Agent not found` | stop handler, `src/cross-extension-rpc.ts` |
| `Agent is owned by another agent or workflow` | stop handler |
| `Agent is not running` | stop handler. The record exists, so it has already settled |
| `Agent not found or still running` | consume handler |
| `Steer message must be a non-empty string` | steer handler — `message` missing, not a string, or whitespace |
| `Agent not found` / `Agent is owned by another agent or workflow` / `Agent is not running` | steer handler — same lookup, ownership guard and settled check as stop |
| `Cannot steer agent "<id>" while Plan mode is active: ...` | steer handler — `planSteerRefusal` in `src/plan-mode-children.ts`, the same refusal `steer_subagent` gives. The agent is running or queued without Plan's restrictions while the parent plans |

Three things the table cannot show:

- **The failure that is not an error.** With `worktreeIsolation` off project-wide, `isolation: "worktree"` is dropped by the `isWorktreeIsolationEnabled()` check in `AgentManager.startAgent` with no error, no note on the record, and a success envelope on the wire. Your agent runs in the main tree. If you asked for isolation because two agents were going to write the same files, they now collide and nothing told you.
- **`data` is omitted** when a handler returns nothing, so a successful stop or consume reply is a bare `{ success: true }` and `reply.data.anything` throws.
- **`requestId` is not validated.** It is interpolated straight into the reply channel, so a caller that omits it gets its reply on the literal channel `subagents:rpc:spawn:reply:undefined` — where every other caller that omitted it is also listening. Send one, and send a unique one.

### Ownership

`isTopLevelAgent(record)` is `parentAgentId === undefined && workflowId === undefined` (`src/agent-manager.ts`). Stop, steer and consume read `agentId` through the same lookup as the control tools (`resolveAgent` in `src/agent-ref.ts`, wired in the `session_start` handler, `src/index.ts`): an id, run id, handle or name, one leading `@` ignored. Unlike the tools, they reach no survivor of a session switch, since they act through this manager only. `subagents:rpc:stop` and `subagents:rpc:steer` refuse what the session does not own through one shared check (`assertOwned` in `src/cross-extension-rpc.ts`): a nested child or a workflow's agent is owned by something that is *waiting on it*, and aborting or redirecting it out from under that owner turns another extension's request into a failed step. It is defence in depth rather than a live hole — no RPC hands out agent ids, so a caller has no ordinary way to name one it does not own. A nested child is refused by its exact id only, even when another agent's name spells that id; by any other handle it is `Agent not found`. An `agentId` that is not a string gets each channel's own refusal: `Agent not found` from stop and steer, `Agent not found or still running` from consume. Consume refuses a running, queued or unknown agent and a nested child, but still reads a settled workflow's agent as it did before the shared lookup; [#1282](https://github.com/nredd/pi-harness/issues/1282) decides that policy.

The same predicate silently scopes the events. **Every lifecycle event is top-level only** — `subagents:started`, `:completed`, `:failed`, `:steered` and `:compacted` all return early for nested and workflow-owned agents (the `isTopLevelAgent` checks in the `AgentManager` callbacks, `src/index.ts`). `subagents:usage` is the one event that is not scoped: it fires for every agent's messages, nested and workflow-owned included, so a ledger sees a workflow's children spend even though it never sees them start or finish.

**Survivors of a session switch are re-announced.** `/new`, `/resume`, `/fork` and `/reload` detach running background agents instead of aborting them, and the new activation never heard them spawn. Survivors are registered under the session file they were spawned for, and their results spool there. At every `session_start`, and whenever `subagents:announce_survivors` (`{}`) is emitted, it emits `subagents:started` for each survivor registered under the current session file (a `/reload`, or a `/resume` back into the session that spawned them), with `wakesParent: true` and without `spawnSeq`/`runSeq`, which count the orphaned manager's own sequence. A listener bound before and after that `session_start` may hear a survivor twice, and the announcement repeats on every `subagents:announce_survivors`, so a listener must treat a repeated `started` for an agent it already tracks as running, with the same identity, as a no-op (pi-todo does: it must not move the agent to the newest match for its handle). A live survivor's handle and alias stay reserved: a spawn after the switch never reuses them, so a newer same-named agent is distinguishable from the survivor. When a survivor settles, its `subagents:completed` or `:failed` is emitted as its spooled result is delivered (also without `settleSeq`), so a listener such as pi-todo keeps the owner armed until then. Every other survivor in the process, registered under a different session file (after `/fork`, a fork of a fork, `/resume` of another session or `/new`), is announced at the same moments as `subagents:other_session_survivor`, with the `sessionFile` it wakes, without `wakesParent` and with no later `completed` / `failed` here: it wakes that session, so a listener must not treat it as armed. A survivor that already finished is no longer registered, so it is not announced; a listener that wants to drop a stale entry re-emits `subagents:announce_survivors` and rebuilds from the answer. Results are not re-routed.

**`subagents:disposed` follows actual shutdown disposal, not detachment.** It is emitted only after this activation's manager and retained child sessions are disposed. A session switch (`new`, `resume`, `fork`, `reload`) that keeps background work alive emits no disposed event, including when that detached manager later finishes. Its `subagents:usage` and `subagents:compacted` events do *not* continue after the switch: the detached manager's `pi` belongs to the replaced session and is stale, so those observers fail and are dropped (the run itself is unaffected). A ledger therefore under-counts any agent that runs across `new`, `resume`, `fork` or `reload`; `reportUsage` pooling is lost for it too. Its completion is still delivered, through the session spool, to the session that spawned it. This is activation-local: an activation that was never detached keeps emitting. On quit a listener gets only its synchronous prefix: `pi.events.emit` does not await listeners, and pi exits once shutdown handlers return. Flush with `writeFileSync`, not `fs.promises`. Fields, and the other events, are in README's [event table](#events).

Child shutdown handlers have a 3s ceiling before session disposal, both at eviction and quit. The ceiling timer is cancelled as soon as handlers finish or reject; it does not remain armed after disposal. A hung handler still reaches the same bounded disposal path.

### The notification race

When a background agent finishes, pi-subagents sends the user a completion notification. If you have already shown the model that result yourself, that notification arrives on top of an answer that was already given, and it costs the parent a turn to dismiss. `subagents:rpc:consume` is how you say you have handled it — the bus-side half of what `get_subagent_result` does when it returns a result.

**When you send it decides whether it works.** The timeline:

1. The agent settles, and the manager's completion callback in `src/index.ts` emits `subagents:completed`.
2. Next, in the same synchronous callback, it checks `record.resultConsumed` and decides whether to notify at all.
3. `pi.events` dispatch is synchronous and in-process, so a handler that emits `subagents:rpc:consume` **without awaiting anything** has already set that flag before step 2 evaluates.

| When you consume | What happens |
|---|---|
| Synchronously, inside your `subagents:completed` handler | The notification is never scheduled. This is the clean path |
| After an `await`, before the notification is sent | Still suppressed. The notification waits in the outbox (`src/completion-outbox.ts`), and consuming the result cancels it there. It is sent about 200 ms after the completion when the parent is idle (`NOTIFICATION_HOLD_MS`), and at the end of the parent's current tool batch when it is busy |
| After it was sent | Too late. pi has queued it with `triggerTurn: true`, and it costs the parent a model call |

Fire-and-forget is the intended use: the reply carries nothing to act on, and the channel sits outside the `subagents:rpc:ping` version handshake on purpose (the comment on the consume handler, `src/cross-extension-rpc.ts`), so you can send it unconditionally and an older pi-subagents with no handler simply keeps notifying.

Consumption is not terminal. An `@handle` steer un-consumes the record (the mention handler, `src/index.ts`) because the agent's reply to that message still needs relaying. A background resume (`AgentManager.resume`) does too, because the record is starting a new run, and so does handing a foreground agent to the background (`AgentManager.sendToBackground`), because its result now has to reach the parent as a notification.

One related thing that lives nowhere else: on every top-level settle of an agent that ran (not a queued stop, which never started), pi-subagents writes a session entry — not an event — via `pi.appendEntry("subagents:record", …)` (the manager's completion callback, `src/index.ts`), carrying `id`, `type`, `description`, `status`, `result`, `error`, `startedAt` and `completedAt`. It exists for cross-extension history reconstruction. It is append-only history, not something to react to.

### Steering a running agent

`subagents:rpc:steer` `{ requestId, agentId, message }` delivers `message` into a running or queued agent's conversation, the bus-side half of the `steer_subagent` tool. It exists for the caller that spawned an agent over the bus and then learns something that agent needs mid-run — a second CI failure on the head it is already fixing, a review that landed while it works — and would otherwise have to choose between spawning a duplicate agent for the same work and dropping the fact.

It takes an id, run id, handle or name (see [Ownership](#ownership)), enforces the same top-level ownership guard as stop, and answers `Agent is not running` for a record that has settled. While the parent session is in `pi-plan-mode`'s Plan mode, it refuses a running or queued agent that runs without Plan's restrictions (one started before Plan), exactly as `steer_subagent` does, so your tool cannot steer that agent into edits; see README's [Plan mode](#plan-mode). A message queued before the agent's session exists is flushed when the session is created, exactly as the tool's steer is. A successful steer emits `subagents:steered` `{ id, message }`, as every steer path does. Like `consume`, it is outside the `ping` version handshake: an older build has no handler and the request times out on your side, so give it a timeout and treat expiry as "not available here".

### The manager registry

`globalThis[Symbol.for("pi-subagents:manager")]` (`MANAGER_KEY` and `registryEntry`, `src/index.ts`) is a second integration surface — the standard Node cross-package singleton pattern, no bus involved:

| Member | Signature | Notes |
|---|---|---|
| `waitForAll()` | `() => Promise<void>` | Resolves when nothing is running. **All** agents, including ones you did not spawn — a shutdown barrier, not a join |
| `hasRunning()` | `() => boolean` | |
| `spawn(pi, ctx, type, prompt, options)` | `=> string` | **Is** `spawnTopLevel`, so the strip list above applies identically |
| `getRecord(id)` | `=> AgentRecord \| undefined` | Filtered through `isTopLevelAgent`, so someone else's child comes back `undefined` rather than leaking |

The slot is claimed by the first activation only; subagent sessions re-activate this extension in the same process, and unconditionally overwriting would point the registry at a short-lived child manager whose shutdown would then delete the root session's entry ([#128](https://github.com/tintinweb/pi-subagents/pull/128)). Child activations leave it alone, and shutdown releases it only if this activation claimed it (`ownsManagerRegistry`, checked in the `session_shutdown` handler).

Prefer the bus. The registry has no reply envelope, no version, and no availability event — `globalThis[Symbol.for("pi-subagents:manager")] === undefined` is the only probe you get, and it is also `undefined` in a session that filtered pi-subagents out. Reach for it for the two things the bus has no verb for — *is anything still running*, and *give me a settled record back* — or for a headless host that wants to block on `waitForAll()` before exiting.

### Protocol versions

`subagents:rpc:ping` replies `{ version: PROTOCOL_VERSION }`, currently `2` (`src/cross-extension-rpc.ts`). The constant was introduced already equal to `2` in 0.5.0; "v1" is a retroactive name for the pre-envelope contract, where spawn replied with a bare `{ id }` or `{ error }`, stop replied `{ success: boolean }` with no message, and each handler caught its own errors.

Everything added since shipped **without a bump**, because all of it is additive: stop's ownership refusal, string-`model` resolution ([#59](https://github.com/tintinweb/pi-subagents/pull/59)/[#60](https://github.com/tintinweb/pi-subagents/issues/60)), `scopeModels` enforcement ([#240](https://github.com/tintinweb/pi-subagents/issues/240)), and the whole `consume` and `steer` channels.

> A `ping` that answers `2` does not tell you whether `consume` or `steer` exists, whether model scope is enforced, or whether stop checks ownership.

So: send `consume` unconditionally and ignore the outcome — an older build has no handler and simply keeps notifying, which is exactly why it was left outside the handshake. And treat every error envelope as authoritative rather than trying to predict which checks are in force.

### Availability

`subagents:ready` is the discovery signal, and both the RPC handlers and the event itself are wired on the first bound `session_start` (its handler in `src/index.ts`) — deliberately not at factory time. pi runs every extension factory *before* applying an agent's `extensions:` filter and only delivers lifecycle events to the survivors, so a factory-time broadcast made a filtered-out session advertise a spawn service it could never provide: `ping` succeeded and every `spawn` answered `No active session` ([#142](https://github.com/tintinweb/pi-subagents/issues/142)).

The consequence is worth stating plainly: **a session that excludes pi-subagents is indistinguishable from pi-subagents not being installed.** It emits no `subagents:ready` and answers nothing. Give discovery a timeout and treat expiry as "not available here" rather than waiting indefinitely. The payload is `{}` — read nothing off it. Handlers are torn down and `rpcHandle` reset in the `session_shutdown` handler, so a later `session_start` re-registers and re-emits.

**Tier provenance.** `options.model: "@cheap"` wins over `agentModels` and resolves through the trusted global/enterprise tier table, without consulting `enabledModels` or fuzzy matching. A missing binding or router follows `modelResolution` (`inherit` with disclosure by default, or `error`). Tier admission finishes before `started`; exhausted RPC starts error rather than borrowing another tier. Successful lifecycle/usage payloads and `subagents:record` history carry the structured `modelTier` outcome plus a ready-made `modelNote`, e.g. `Model: @cheap -> provider/id via router/cheap`. The model label uses admission's physical model before the first response, then follows the answering model. RPC options cannot forge these fields. See [tier configuration](#model-tiers).

A queued background resume emits `subagents:created` with `queuedAfterSettleSeq` matching its previous terminal event's `settleSeq`, and `queuedResumeSeq` ordering the new queue entry against spawns. These fields let listeners distinguish it from an old re-announcement; an immediate resume or foreground handoff does not carry them. Lifecycle payloads carry `wakesParent`, true only when the record currently has background completion-notice eligibility. A foreground handoff's `created` carries `backgroundHandoff: true` and the same `runSeq` as its `started`; listeners should match the run before updating eligibility.

**Model fallback provenance on events.** The shared spawn path selects before `subagents:started`, even when the RPC names no model. An unresolved configured input runs on the parent, with `modelFallback` and `modelNote` present on `started`, `usage`, `compacted` and `completed`/`failed`. Each reads the same recorded provenance. Callers cannot forge it (see the stripped-fields table).

One more trap on the way in: an RPC-spawned agent emits **no `subagents:created`**. The only three emit sites are the `Agent` tool's `run_in_background` branch in `src/index.ts`, a detached resume (`startBackgroundResume` in `src/launch/top-level.ts`), and a foreground `Agent` call handed to the background with ctrl+b or the viewer's `b` (`sendForegroundToBackground`) — the handoff fires after `subagents:started`, while a queued resume announces before its next start. Your first event for your own agent is normally `subagents:started` (the manager's start callback), so key your bookkeeping off the id that `spawn` handed you, not off `subagents:created`. The exception: an agent stopped by any path while still queued (e.g. `subagents:rpc:stop`, `stop_subagent`, the spawn's own `options.signal` aborting, stop-all with `ctrl+shift+k` twice or `/agents` -> Stop all running, a session switch or quit) never starts, so `subagents:failed` with `status: "stopped"` and a `settleSeq` is its first and only event, with no completion notice (the manager's queued-stop callback). Resolve an outstanding spawn on `failed` whether or not you saw `started`.

One case gets no event at all: a spawn that would queue and whose `signal` is *already* aborted is stopped before it is enqueued (`armQueuedAbort` in `src/agent-manager.ts`). The reply still carries an id, but its record is already `stopped` and nothing is emitted for it, so a "resolve on `failed`" waiter hangs. Check `signal.aborted` before you spawn, or resolve that id as stopped yourself. With a free slot the same spawn starts, emits `started`, and is stopped through the running path instead.

### What the tests pin

This document has no test of its own, so it is worth knowing which claims are actually held in place:

| Test | Level | Pins |
|---|---|---|
| `tests/cross-extension-rpc.test.ts` | Mocked `SpawnCapable` | Envelope shape, per-channel error strings (including steer's), model resolution and scope enforcement |
| `tests/rpc-lifecycle-gating.test.ts` | Real extension factory | Nothing wired at factory time, everything once at `session_start`, live widget activity for RPC spawns ([#142](https://github.com/tintinweb/pi-subagents/issues/142)/[#181](https://github.com/tintinweb/pi-subagents/pull/181)), and a queued spawn's `signal`: aborting it emits one `failed` `stopped`, an already-aborted one emits nothing ([#526](https://github.com/nredd/pi-harness/issues/526)) |
| `tests/rpc-result-consumption.test.ts` | Real delivery path | The notification firing, and not firing, around `consume` |
| `tests/model-selection-paths.test.ts` | Real entry paths, manager and Pi registry; child execution stubbed | RPC/Agent/nested/scheduled/direct-mention/workflow parity for precedence, aliases, virtual selections, parent fallback and scope; live resume retains the original selection |

Not pinned anywhere, so treat them as descriptions rather than contracts: the `SpawnOptions.cwd` error strings, `subagents:ready`'s `{}` payload, consume's handle resolution, and its missing `workflowId` check.

### Reference implementation

[**`tintinweb/pi-tasks`**](https://github.com/tintinweb/pi-tasks) is the working integration and the one this surface was shaped by. Its `TaskExecute` drives `subagents:rpc:spawn` — including the serialized `"provider/modelId"` string form that the boundary now resolves — and its `TaskOutput` drives `subagents:rpc:consume`, which exists because pi-tasks joins an agent on `subagents:completed` and reports the result itself ([pi-tasks#62](https://github.com/tintinweb/pi-tasks/issues/62)).

Read it for the shape of the whole loop: waiting on `subagents:ready`, keeping an id-keyed map of outstanding spawns, resolving each from the `subagents:completed` / `subagents:failed` handler, and consuming the result in the same synchronous handler that reports it.

If what you want is many coordinated agents rather than one, hand a script to [`SubagentWorkflow`](#scripted-workflows) instead of fanning out over `subagents:rpc:spawn` — and note that a workflow's agents are not yours: they emit no lifecycle events — only `subagents:usage` — and `subagents:rpc:stop` refuses them.

## License

MIT — [tintinweb](https://github.com/tintinweb)

## Stock Pi 1.9.0 removals

Owner-approved cuts for the stock Pi migration (nredd/pi-harness#1715). Production cuts:

- `strictAgentFiles` setting, its `/agents -> Settings` row, `src/startup-error.ts` and the `strict` parameter of `loadCustomAgents`: stock Pi exports no `ExtensionStartupError`, so strict agent files could only refuse. An unparseable agent file now always warns and is skipped, and an existing `strictAgentFiles` key is ignored.
- Fatal bind for an incompatible process budget: the factory now throws the restart diagnostic directly (stock has no `ExtensionStartupError`).
- Per-child home isolation: a child, clone or preload for a `homeDir` other than the process home is refused (see the `homeDir` note above).
- Turn-cap forced report (#1719): `forceFinalReport` and `FINAL_REPORT_PROMPT` are removed from `src/agent-runner.ts`. A capped run without a complete report settles as incomplete (`aborted`, "reached its turn limit without a complete report") with no extra tool-free turn, on spawn and resume (see the turn-limit section above).
- Child model refusal (#1719): `childModelFor` in `src/child-model.ts` refuses a model whose provider the parent registered at runtime, naming the provider, and a parent virtual route starts only when a selected `extensions:` entry registers it again. Child model drift and registration conflicts fail the run; no model is substituted.
- Explicit extension paths (#1719): `extensions: true` and `"*"` pass every configured extension path, never stock autoload.
- Runtime-key-only credentials (#1719): only runtime-source keys (e.g. `--api-key`) are copied to a child; stored credentials come from the shared process home.
- `src/execution-boundary.ts` (new, #1719) and the `src/agent-runner.ts` rewrite: child tools are guarded where they enter an `Extension` and policy runs in `execute` against a private argument snapshot, because stock `tool_call` hooks share one mutable `input`. The legacy `modelRuntime` and registry shim handling in the runner is removed in favor of the stock services model runtime.
- The in-run retry of a failing `!command` API key helper no longer exists (stock resolves it once); it is also a test-only cut below.

Test-only cuts:

- `tests/strict-agent-files-wiring.test.ts`, `tests/strict-agent-files-old-host.test.ts`, `tests/fixtures/host-startup-error.ts` and the strict cases in `custom-agents`, `project-agent-trust`, `package-agents-wiring`, `extension-final-lifecycle`, `settings` and `extension-settings*`: they covered only the removed setting.
- `tests/credential-command.test.ts` now asserts a single attempt: stock Pi does not retry a failing `!command` API key helper in the run, so the fork's 3-attempt retry assertions are gone (redaction and resumable-child assertions are kept).
- `tests/stale-ctx-recovery.test.ts` "#581: routes during the parent's invalidated reload gap": stock hands a virtual route the extension's own context, which is stale during a reload gap, so the recovery contract does not exist on stock.
- `tests/agent-runner.test.ts`: "passes the parent model runtime while retaining the legacy model registry", "omits modelRuntime when the legacy registry does not expose one", "beforeToolCall preserves a hook pi installed before us" and the whole "final report after a cap" describe (forces a tool-less report turn on a hard abort, looks past a trailing tool result, restores the tool set after the report turn, forces the report when the steer was ignored, does not re-abort or re-steer during the report turn, leaves a run that wrapped up alone, does not force a report on a user stop, keeps the report turn tool-free when another extension re-activates tools, hard-stops a report turn that calls a tool or runs past one turn, keeps the hard abort when the report turn fails): they covered the legacy registry shim and the removed forced report turn (#1719)
- `tests/budget-activation.test.ts`: "fails session_start with a restart diagnostic instead of leaving a partial activation" and "refuses before registration when the host lacks the fatal-bind API": the factory now throws the diagnostic and there is no fatal-bind API
- `tests/skill-loader.test.ts`: "treats only the runtime home's auto-discovered user .agents skills as ambient" (`isAmbientUserAgentsSkill` is removed)
- `tests/resource-loader-settings.test.ts`: the `normalizeResourceSettings` cases (bare and backslash `~` expansion, also on Windows), "builds its own settings manager from cwd and agentDir when none is given" and "wraps a supplied settings manager so its readers see the injected home" (the functions are removed)
- `tests/resource-loader-home.test.ts`: the "real resource-loader settings home" describe, the injected-home preload and real child prompt cases, the project package filter case, the `#179` ambient `.agents/skills` runner and clone cases, the ambient-home bypass probe records and "normalizes copied settings and package filters without changing other source forms": they drove the removed injected-home loaders (the file now asserts refusal)
- `tests/fixture-boundary.test.ts`: "the same graph guard rejects the real terminal fixture's fork-only dependency" was replaced by "rejects an injected fork terminal import" and "terminal fixtures reach the shared harness without fork testing exports"

## Package layout and development

Tests live in `tests/`, grouped by UI, workflow and real-host scenarios. Non-test helpers, child programs and data live in `tests/fixtures/`. Benchmarks remain opt-in. Runtime source stays in `src/`; `dist/` is generated by `npm run build` and never committed. Test launcher invocations are unchanged.

Formatting and linting use the root `biome.json`. Four scoped rules retain the former package config's existing exceptions rather than its disabled style group: `noExplicitAny` for erased SDK doubles and heterogeneous registries, `noControlCharactersInRegex` for terminal escape matching, `noEmptyInterface` for inherited marker interfaces, and `noNonNullAssertion` for bounded indexed lookups and established fixture preconditions. All other shared rules and the shared formatter apply.

`npm run typecheck` includes all TypeScript tests and fixtures with unchecked indexed access and erasable syntax enforced. The JavaScript build entry opts into TypeScript checking too. Indexed fixture lookups make their existing setup/bounds assumptions explicit; malformed-input probes retain their original runtime inputs. The recording hook map deliberately erases SDK event signatures because it stores every hook and wiring probes pass only the fields that hook reads. Real-host suites retain the complete SDK boundary.

`npm run bench` runs Vitest benchmarks once through the shared temp sandbox without replacing the operator home. For interactive watch mode, run `node ../test-lib/src/run-vitest.ts node --keep-home bench --watch` from this package directory and press `q` to quit cleanly. Appending `-- --watch` to the npm script does not override its `--run`. Vitest 5 moved `bench` from a top-level export to the test context, so a fixture adapter preserves the named cases and sampling options through that native API. Vitest's dedicated benchmark project selects only `tests/*.bench.ts`, not the ordinary test suite. The A/B comparison command is `node tests/fixtures/ab.mjs <ref>`, run from this package directory; it has no npm script because the layout standard allows only `bench` for benchmarks. It exports the base ref with `git archive` and benchmarks it at the same package-relative path, reading medians from Vitest's JSON reporter. Workspace siblings resolve to the working tree on both sides, so a comparison is invalid when the change under test is in a sibling package.

The [publication workflow](../../docs/releases.md) publishes the tested package archive. The local `prepack` runs the build.

### Changelog fragments

Add `changes/<issue>.<category>.md` instead of prepending to `CHANGELOG.md`. The issue is a
positive ASCII decimal without leading zeroes; categories are `added`, `changed`, `fixed`,
`refactored`, `removed`, `deprecated` and `security`. Each file is exactly one UTF-8 `- ` bullet
on one line ending in LF, with no surrounding whitespace or control characters. Include its
matching `[#932](https://github.com/nredd/pi-harness/issues/932)`-shaped issue link; other existing
references and attribution stay in the bullet. One file per issue/category; update that file
when the same issue has more to say. Nested paths, extra files, symlinks and duplicate bullets
are refused. Issue numbers are checked syntactically, not against GitHub's live API.

From the repository root, `make check-contracts` validates without writing.
`make fold-changelog PACKAGE=subagents` inserts validated fragments into Unreleased and removes the consumed files.
Review the result and prepare the release heading before [publication](../../docs/releases.md#changelog-fragments).

The initial migration moves 49 exact historical bullets. Eighteen bullets remain in
`[Unreleased]`: the repeated issue/category groups `330.fixed` (five), `436.fixed` (two),
`548.fixed` (two), `264.fixed` (two), six unattributed bullets and the PR-only `#196` bullet.
The nonbullet `#900` breaking warning also remains verbatim. No historical issue IDs were
invented, and released sections are untouched. Session-kit, dev-tools, todo, plan-mode,
resource-sampler, preset, subscription-router and computer-use now use the same fragment contract;
their READMEs record retained legacy entries.

### Contributing

Use the root [development guide](../../README.md) and [repository rules](../../AGENTS.md).
Open a focused issue before nontrivial work. Include Pi/package versions, sanitized configuration,
steps and expected versus actual behavior. Understand and explain changes, including AI-assisted ones.
Preserve the Claude Code-compatible tool names, calling conventions and UI unless a deliberate
compatibility change is agreed. Keep prose short and factual; report measured evidence and omissions.

From the repository root:

```sh
make install
npm run check --workspace @nredd/pi-subagents
make check
```

For iteration from `packages/subagents`:

```sh
node ../test-lib/src/run-vitest.ts node tests/tool-description-mode.test.ts
npm run test:e2e
npm run bench
```

The A/B command `node tests/fixtures/ab.mjs origin/main` must run from this package directory, e.g. with `--rounds 1 --filter formatters`; it needs a ref reachable by `git archive` and the installed workspace dependencies.

The full workspace check builds the runtime and runs Biome, strict TypeScript and the full Vitest
suite on Node and Bun. `test:e2e` defaults to scripted faux providers;
`PI_E2E_LIVE=1 npm run test:e2e` uses the operator's login (optional `PI_PROVIDER` /
`PI_MODEL`), not an isolated gate. Benchmarks are opt-in and separate from ordinary performance
tests, which assert operation counts. The benchmark entry points and sampling behavior remain unchanged. `ScenarioSession` uses `@nredd/pi-test-lib/harness`; only an explicit `terminal: true` loads `tests/fixtures/scenario-terminal.ts` and the [stock Pi 1.9 terminal fixture](../../packages/test-lib/src/interactive.ts). The fixed stock Pi `1.5.2` headless scope is `tests/{scenario-session-headless,session-scenarios,steer-resume-scenarios,stop-subagent-scenarios}.test.ts` (29 cases on Node and Bun), including a native subprocess that observes the import boundary, persists a real physical child session and removes its temporary roots. Injected eager testing imports and a terminal request are negative controls. This is not full upstream compatibility: requester-bound routing, detached-session reload and injected-home discovery are not stock contracts. Stock tests do not manufacture `ctx.session` or resource-loader `homeDir`.

`tests/{restart-lifecycle-diagnosis,stale-ctx-captured,stale-ctx-recovery}.test.ts` import
`createHarness` and the faux builders from `@nredd/pi-test-lib/harness`, not the fork's `/testing`
root. They run against the shared stock Pi harness.

`tests/fixture-boundary.test.ts` bundles those three entries with esbuild and rejects any
`@earendil-works/pi-coding-agent` or `@earendil-works/pi-tui` `/testing` import it can see: static
imports and `import()`/`require()` with a literal specifier. It does not see computed specifiers
(`import(name)`) or `/testing` subpaths of other forked packages. It resolves
`@nredd/pi-test-lib/*` with `require.resolve` (CJS condition), while Vitest uses the import
condition. `ScenarioSession`'s on-demand `./scenario-terminal.ts` edge is external in that graph;
only the test's control case and `scenario-session-headless.test.ts` check it.

Fleet and viewer terminal scenarios share their owned settings sandbox with Pi and opt into `Agent` and
`get_subagent_result`. They retain real child lifecycle, raw editor reload, mouse and disk resume
checks.

The terminal graph control follows the adapter into `@nredd/pi-test-lib/harness`. It does
not verify runtime rendering, child discovery or reload behavior.

Read affected modules completely and check installed SDK types before changing APIs. Keep changes
small, avoid unnecessary `any` and abstractions, and follow root Biome/type rules. Use
`hermeticDir` in `tests/fixtures/boot-extension.ts` for canonical scratch roots and injected
`FakeClock` fixtures for deadlines. Run changed tests and relevant real-host/failure paths.
Update this README for user behavior, defaults, events, RPC fields and workflow globals; cite symbols,
not unstable line numbers. Never alter another worktree or use destructive Git commands to pass a gate.
The root contribution, commit and release policies replace the retired standalone conventions.

Use the [monorepo release workflow](../../docs/releases.md). The package contract loads the inspected archive in a temporary project.

## Security Policy

This document explains the security model behind `@tintinweb/pi-subagents` and
where the boundaries are.

`pi-subagents` is a [pi](https://pi.dev) extension. It spawns and orchestrates
autonomous sub-agents that run locally within the same security boundary as the
user running pi, and inherit pi's trust model. It is the responsibility of the
user to monitor those agents' operations or to contain them within a container,
virtual machine, or other sandbox solution.

Sub-agents run with the local user account's privileges and can use the tools
they are granted (reading and writing files, running commands, network access,
etc.). They treat the local user account and files writable by that account as
inside the same trust boundary as the pi process itself. If an attacker can
modify files under the user's home directory, workspace, shell startup files,
environment, pi configuration, or this extension's configuration, they can
generally influence pi, its sub-agents, or other local developer tools. Reports
that depend on such prior local write access are not security vulnerabilities
unless they demonstrate how `pi-subagents` grants that write access or crosses an
operating-system privilege boundary.

`pi-subagents` relies on the user only loading trustworthy agent definitions
(`.pi/agents/*.md`, `.agents/agents/*.md`, and global agents), skills, and
tools, and only using pi within trusted repositories. Files like `AGENTS.md`,
custom agent frontmatter/system prompts, preloaded skills, or instructions
embedded in repository content and comments can be used to prompt-inject the
coding agent and its sub-agents trivially, and this cannot be protected against.

## Reporting a Vulnerability

If you believe you found a security vulnerability in `pi-subagents`, please
report it privately by opening a draft advisory through
[GitHub Security Advisories](https://github.com/tintinweb/pi-subagents/security/advisories/new)
for this repository.

Please include:

- A description of the issue and its impact
- Steps to reproduce, proof of concept, or relevant logs
- Affected version, commit, or configuration
- Any known mitigations

Do not open a public issue for security-sensitive reports. Reports will be
reviewed and disclosure coordinated as appropriate.

## Scope

Security issues in the published npm package and the code in this repository are
in scope — for example, a flaw in `pi-subagents` that crosses an
operating-system privilege boundary, or that causes the extension to bypass a
tool restriction, denylist, or agent boundary it claims to enforce.

## Out Of Scope

- Local code execution or sandboxing behavior (sub-agents intentionally do not
  have a sandbox and run with the user's privileges)
- Behavior of pi itself, or of other pi extensions, skills, or tools installed by
  the user (report those to their respective projects)
- Risks from working in untrusted repositories
- Risks from installing or loading untrusted agent definitions, skills,
  extensions, packages, or tools
- Issues caused by non-trustworthy MITM proxies
- Public internet exposure of a pi installation
- Prompt injection attacks (including via `AGENTS.md`, agent frontmatter, custom
  system prompts, preloaded skills, repository content, or context inheritance)
- Exposed secrets that are third-party/user-controlled credentials
- Reports requiring the ability to create, modify, delete, or replace files,
  directories, symlinks, environment variables, shell configuration, or other
  user-controlled local state on the target machine. This includes `.pi/agents/`,
  `.agents/agents/`, agent and extension configuration, persistent agent memory,
  workspace files, `AGENTS.md`, skills, dotfiles, and files synchronized through NFS, roaming
  profiles, or dotfile managers, unless the report shows how `pi-subagents`
  itself grants that access.
- Issues caused by intentionally weakened user configuration
- Resource/DOS claims that require trusted local input/config
- Reports about malicious model output
- User-approved or user-initiated local actions presented as vulnerabilities

## Notes for Reporters

The most useful reports show a current, reproducible security boundary bypass
with demonstrated impact. Reports that only show expected local-agent behavior,
prompt injection, or a malicious trusted agent definition/skill are not security
vulnerabilities under this model.

For example, a report showing that malicious contents written to a trusted agent
definition or extension configuration cause a sub-agent to execute commands, load
attacker-controlled tools, or send credentials to an attacker-controlled endpoint
is out of scope.

When possible, include the exact affected path, package version or commit SHA,
configuration, and a proof of concept against the latest release or latest
`main`. For dependency reports, include evidence that the shipped dependency is
affected and that the issue is reachable through `pi-subagents`.

<a id="custom-description-template"></a>

<details>
<summary>Custom-description template</summary>

Launch a new agent to handle complex, multi-step tasks autonomously. Each agent type has specific capabilities and tools available to it.

Available agent types and the tools they have access to:
{{typeList}}

Custom agents can be defined in .pi/agents/<name>.md (project) or {{agentDir}}/agents/<name>.md (global) — they are picked up automatically. Project-level agents override global ones. Creating a .md file with the same name as a default agent overrides it.

When using the Agent tool, specify a subagent_type parameter to select which agent type to use.

## When not to use

If the target is already known, use a direct tool — `read` for a known path, `grep`/`find` for a specific symbol or string. Reserve this tool for open-ended questions that span the codebase, or tasks that match an available agent type.

## Usage notes

- Always include a short (3-5 word) description summarizing what the agent will do (shown in UI).
- When you launch multiple agents for independent work, send them in a single message with multiple tool uses so they run concurrently. If the user specifies that they want you to run agents "in parallel", you MUST send a single message with multiple Agent tool use content blocks.
- When the agent is done, it returns a single message back to you. The result is not visible to the user — to show the user, send a text message with a concise summary.
- Trust but verify: an agent's summary describes what it intended to do, not necessarily what it did. When an agent writes or edits code, check the actual changes before reporting the work as done.
- Agents run in the background by default. When an agent runs in the background, you will be automatically notified when it completes — do NOT sleep, poll, or proactively check on its progress. Continue with other work or respond to the user instead.
- **Foreground vs background**: Pass `run_in_background: false` only when your very next action depends on the agent's result and nothing else could usefully happen while it runs — e.g., a research agent whose finding gates the edit you're about to make. Otherwise let it run in the background (the default) — this includes fire-and-forget work, independent investigations, and anything where the user might hand you something else in the meantime. Wanting the result "next" is not enough on its own.
- **Don't race**: after launching a background agent, you know nothing about its results. Never fabricate or predict them in any format — not as prose, summary, or structured output. The completion notification arrives in a later turn; it is never something you write yourself. If the user asks before it lands, say the agent is still running — give status, not a guess.
- Use resume with an agent ID to continue a previous agent's work. A new (non-resume) Agent call starts a fresh agent with no memory of prior runs, so the prompt must be self-contained.
- Use steer_subagent to message an agent: it steers a running agent mid-run and resumes a finished one in the background, like resume.
- Use stop_subagent to end an agent or workflow you no longer need, e.g. once a sibling has answered. A steer asking it to stop is read only after its current tool call and can be ignored.
- Clearly tell the agent whether you expect it to write code or just to do research (search, file reads, etc.), since it is not aware of the user's intent.
- If an agent's description says it should be used proactively, try to use it without the user having to ask for it first.
- Use model to select a configured tier (e.g. "@cheap"), an exact "provider/modelId", or a fuzzy tool-call input (e.g. "haiku").
- Use thinking to control extended thinking level.
- Use inherit_context if the agent needs the parent conversation history.{{isolationGuideline}}{{scheduleGuideline}}

## Writing the prompt

Brief the agent like a smart colleague who just walked into the room — it hasn't seen this conversation, doesn't know what you've tried, doesn't understand why this task matters.
- Explain what you're trying to accomplish and why.
- Describe what you've already learned or ruled out.
- Give enough context about the surrounding problem that the agent can make judgment calls rather than just following a narrow instruction.
- If you need a short response, say so ("report in under 200 words").
- Lookups: hand over the exact command. Investigations: hand over the question — prescribed steps become dead weight when the premise is wrong.

Terse command-style prompts produce shallow, generic work.

**Never delegate understanding.** Don't write "based on your findings, fix the bug" or "based on the research, implement it." Those phrases push synthesis onto the agent instead of doing it yourself. Write prompts that prove you understood: include file paths, line numbers, what specifically to change.

</details>
