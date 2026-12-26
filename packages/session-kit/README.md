# pi-session-kit

Session-scoped tools for goals, loops, an orchestrator watchdog, process monitoring, diffs, offline usage statistics,
auto-titles, path rules and a read-only resource dashboard. Each runtime owns its work; Pi installs no daemon,
cross-pane supervisor or persistent cron. The only installed persistence is the opt-in
`pi-stats-export schedule install` (see [usage sync](#usage-sync-and-scheduling)). Closing Pi stops active work.

- [Install and configure](#install-and-config)
- [Tasks, `bash`, `manage_task`, `schedule` and wakeup outbox](#tasks-and-wakeup-outbox)
- [Long-running compaction engine](#long-running-compaction-engine)
- [Session ergonomics (`/btw` and `/handoff`)](#session-ergonomics)
- [Orchestrator watchdog](#orchestrator-watchdog), [goals and loops](#goal-and-loop), [monitors](#monitor) and [process recovery limits](#monitor-process-and-matching-limits)
- [Context window](#context-window), [diff](#diff), [stats](#stats), [portable export/import](#offline-stats-and-portable-snapshots)
- [Titles and rules](#titles-and-rules), [child restrictions](#subagents-and-verification)
- [Resource dashboard](#mon-resource-dashboard), [development](#development)

The [publication workflow](../../docs/releases.md) publishes `@nredd/pi-session-kit` to npm with provenance under the MIT license.

## Monitor process and matching limits

Process and matching limits:
- `../diff/git.ts` awaits the scheduled group `SIGKILL` after timeout or output-cap termination, even if the leader exits and descendants close their pipes. The existing 2s TERM grace and 1s hard-resolve bound remain. Signals never fall back to a potentially reused bare PID.
- `pidfiles.ts` serializes each record behind a PID/token sweep guard, then rereads it before validation. A live guard is never removed, regardless of age; confirmed dead guards are reclaimed by unlinking only their immutable owner filename and removing the empty directory. Empty/unknown guards require manual inspection and are reported as failures, never age-reclaimed. Interrupted cleaners retain persisted recovery identities. Cleanup failures/busy guards are returned in `failed` and reported as startup warnings.
- For a leader that exited before the first sweep, a surviving member must belong to the recorded group and have started in the recorded spawn second, no later than the recorded spawn timestamp. Linux additionally validates the detached session ID against the original leader PID; macOS `ps` exposes an unusable zero session field, so group membership plus start time is the available identity boundary. Later-born-only survivors, changed persisted identities, reused live leaders and failed process queries retain the record and report failure rather than signal or silently discard it. An empty group permits removal. This conservative fallback cannot reclaim every orphan safely.
- `pidfiles.ts` authenticates the leader, snapshots group member PID/start-time/command identities, revalidates the leader, and atomically persists the snapshot before TERM. Cleanup is awaited; the file remains on uncertainty. Escalation and recovery require an exact surviving member identity in the recorded group, so leader death does not skip KILL. Reused identities do not authorize signals. Groups that escape via `setsid`, or change every recorded identity, cannot be safely reclaimed. `ps` has one-second start-time precision and identity checking plus signaling is not atomic on macOS; identical-command same-second PID reuse and check-to-signal races remain platform limitations.
- `matcher.ts` evaluates JavaScript regexes in one killable child process per matching monitor. A worker inside the child keeps its main loop responsive to IPC disconnect, so parent death also exits a child whose regex is spinning. Cleanup kills and reaps the whole process instead of waiting for Bun's slow `Worker.terminate()`. `BUN_BE_BUN=1` lets a compiled Bun host run the child as an interpreter rather than re-enter its bundled application. Each line has a 100ms execution deadline, startup and final drain have 1s deadlines, and queued text plus per-item overhead is capped at 256KiB. Lines already have the splitter's 4096-character cap. Matching preserves order and final-output match markers. Timeout, queue overflow or worker failure disables matching for that monitor and marks pending/future lines matched, conservatively waking on output rather than silently dropping alerts. This can produce false-positive wakes. Child process cleanup is awaited on exit and disposal; disposal interrupts pending matching immediately. Timer deadlines are subject to normal event-loop scheduling, not realtime guarantees. They run on the manager's `Clock` (real unreferenced timers by default), so an injected fake clock decides when a worker is late, not host load.

Regression commands (from the repository root):
```
cd packages/session-kit && npx vitest run tests/diff/git.test.ts tests/monitor/pidfiles.test.ts tests/monitor/manager.test.ts tests/monitor/matcher.test.ts
```
These exercise real TERM-resistant descendant processes, leader exit with closed pipes, orphan escalation, leader exit before any sweep, two concurrent real cleaners with interruption and dead-guard recovery, persisted recovery, changed identities, catastrophic backtracking, final match draining and shutdown during matching. Process fixtures require macOS or Linux.

## Standalone use

Pi provides the host modules and typebox. The package declares its exact published `@nredd/pi-resource-sampler` dependency. The consumer check installs this tarball alone and loads its declared entry with stock Pi.
The extension needs Pi >= 1.5.1, the first to export `getPromptCacheTtlMs`.

Persisted goal state follows the active session branch; restored goals remain paused.

`/mon` opens a read-only, full-pane view of local CPU, memory, load and processes, sampled
every ~2s by the shared `@nredd/pi-resource-sampler` library only while it is open. Details and
limits (macOS native CPU/footprint require Node >=26.1 or Bun, executable names keep 16 bytes,
RSS excludes compressed pages, `f` toggles a labelled footprint column,
and memory labels state their measurement basis) are in
[here](#mon-resource-dashboard). It is not a second `/monitor` process runner.

## Install and config

After `0.12.0` is published, install the release with:

```sh
pi install npm:@nredd/pi-session-kit@0.12.0
```

This release exports and imports only the compact v3 snapshot format. Update portable exporter
pins after publication using the published tarball's SHA-256.

`0.12.0` added current-rate estimates. They now use a package-local estimator (no host
`estimateTokenCost` export needed, so stock `@earendil-works/pi-ai` works); models without a
verified pricing `assessment` retain recorded costs and show unknown estimates. Malformed host pricing metadata is refused with the offending field named, never treated as a verified price.

Optional `~/.pi/agent/pi-session-kit.json` (respects `PI_CODING_AGENT_DIR`):

```json
{
  "titles": { "enabled": true, "model": "anthropic/claude-haiku-5-5" },
  "rules": { "enabled": true },
  "goal": { "enabled": true },
  "loop": { "enabled": true },
  "monitor": { "enabled": true },
  "tasks": { "enabled": true },
  "compaction": {
    "enabled": true,
    "model": "@fast",
    "minNetSavingsTokens": 4000,
    "modelLimits": true
  },
  "ergonomics": { "enabled": true },
  "inspector": { "enabled": true },
  "diff": { "enabled": true },
  "stats": { "enabled": true },
  "mon": { "enabled": true },
  "watchdog": { "enabled": true },
  "context": { "enabled": true }
}
```

Every module defaults on. Malformed config reports a diagnostic and uses defaults. Config, rules,
title aliases and stats share one call-time agent-directory resolver, preserving the environment override.
SDK hosts can use
`createSessionKit({ config, agentDir, homeDir, monitorRoot })` from `src/index.ts`: explicit `config` avoids
loading the config file, `agentDir` scopes config/rules/title aliases, `homeDir` derives those paths and stats
cache/session defaults when no agent directory is supplied (and is an isolated root for stats: other harnesses' paths, including `XDG_DATA_HOME`, come from it, never `process.env`), and `monitorRoot` isolates
monitor pidfiles and orphan sweeps. Optional `clock` (`now`, cancellable `setTimeout`/`setInterval`)
and `spawnMonitor` seams control scheduling and child lifetime in SDK tests; the real manager,
ring, coalescer, regex worker and host follow-up queue still run. The regex worker's startup,
per-line and drain deadlines use the same `clock`. Controlled stdout callbacks resolve
after matching/ingestion; native pipe events need not await them. A custom `spawnMonitor` must honor the
`SpawnOptions.onSpawn` contract in `src/monitor/process.ts`. Omitted options keep the CLI defaults. The extension installs no daemon or
persistent cron; only `schedule install` does. Deferred-tool configurations pin
`goal_update`, as the preset does: `alwaysActive` keeps it declared while Plan mode
narrows the active tools, and `neverDefer` keeps `demote_tools` from taking it out. A hand-written
`deferred-tools.json` needs it in both lists. `monitor_*` need no pin and can stay deferred behind `search_tools` (#291);
Plan mode freezes its tool selection at `/plan`, so it reaches `monitor_read` only when that tool was active before `/plan`.

## Tasks and wakeup outbox

Queued wakeups belong to the session that received them: closing or replacing that session discards its pending batch and reports the undelivered notices on stderr rather than sending them to the replacement. A throwing `pi.sendMessage` is reported through the bound mode-aware diagnostic sink (or stderr when no sink is bound), without retrying because the API gives no delivery acknowledgement; it may already have accepted the message. This is not an exactly-once delivery guarantee. Diagnostics are best-effort: a failing timer cancellation or diagnostic sink never drops an acknowledged wakeup.

Compatible with stock Pi `1.10.0`. The `tasks` module registers a unified per-session `TaskEngine` reusing `src/monitor/`'s process group isolation, pidfiles, ring buffer, and bounded regex matcher worker:

- `bash`: extends stock `bash` with optional `waitMsBeforeAsync` (`500..60000` ms), `isDaemon`, `notificationTimeoutSeconds`, `wakePattern`, `pty` (stdin pipe), `toolSummary`, the `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL` and `PI_REASONING_LEVEL` variables of its own session, live foreground `onUpdate` progress streaming (last 5 lines), `ctrl+b` foreground-to-background promotion, and Plan Mode enforcement via `pi-plan-mode:state-query` (refusing `isDaemon: true` and `pty: true` when active).
- `manage_task`: `list`, `status`, `send_input`, and `kill` across commands, bridged monitors, and schedules (read-only `list`/`status` admitted in Plan Mode).
- `/tasks [id | stop <id>]`: offers `pi-harness:ui:v1:open` when the host has UI. If unclaimed, the task list, even when empty, or an existing task's detail uses the inspector when available, then Pi's editor for multiline reports in the TUI, stderr in print and JSON modes without a bound UI, or `ctx.ui.notify` elsewhere. Usage errors, unknown IDs, stop results and an unavailable task engine are notifications, or [plain text on stderr](#headless-report-delivery) in print and JSON modes. `/tasks stop <id>` stops a task.
- `schedule`: pure TypeScript one-shot timers (`durationSeconds`, optional `timerCondition` early cancellation on `"any"` or `<senderId>`) and recurring 5-field cron jobs (`cronExpression`, optional `maxIterations`). Active schedules persist to `session-kit:schedules:v1` entries and recover across `session_start` and `session_tree` (overdue one-shot timers fire once immediately; overdue cron schedules emit at most one catch-up wakeup and re-arm for the next strictly future slot).
- Unified reactive wakeup outbox (`pi-harness:wakeup:v1:enqueue`): acknowledges `handled?.()` synchronously when bound, cancels matching `schedule` timers, and coalesces burst wakeups at turn boundaries into one structured `[Message]` follow-up (`session-kit:wakeup`). The model reads it, the transcript doesn't show it. Older sessions still hold displayed ones, rendered via `src/tasks/wakeup-view.ts` as a compact 1-line collapsible pill (`⚡ Wakeup · <sender> (<kind>)` / `⚡ N wakeups · ...`) that expands to the full `[Message]` details and output. The pill lists each sender and kind once, with a repeat count (`×N`) for a source that recurs in a mixed batch. When the list does not fit, it shortens to the first sender and the number of other sources (`⚡ 5 wakeups · cmd-5 +1`), then to the total alone. Expanded headers and output wrap under the notice body, indented below the summary.
- If the session closes or is replaced with notices still queued, the outbox reports the batch and reason to stderr. If the session is unavailable at flush or `pi.sendMessage` throws synchronously, the bound outbox reports through the inspector or a UI notification when available, otherwise stderr. It does not retry a synchronous failure because delivery may already have occurred. Diagnostics are not durable storage.
- The outbox validates notice fields and session ownership against the same snapshot used for delivery and timer cancellation, including notify-only events. The enqueue `handled` callback confirms only that the outbox accepted a snapshot of the notice; later producer mutations do not change the queued copy. The outbox's `pi.sendMessage` provides no delivery acknowledgement, so it cannot guarantee delivery, diagnose asynchronous send failures with their contents, or guarantee exactly-once delivery after handoff to Pi. The awaitable send helpers in a `withSession` callback bind to the replacement session instance and become available only after the old instance's outbox has shut down; they cannot acknowledge the old instance's delivery.
- Publishes all tasks exclusively over `pi-harness:tasks:v1:changed` and answers `pi-harness:tasks:v1:query` (replacing the old `aboveEditor` `session-kit:monitors` widget).

## Long-running compaction engine

The `compaction` module compacts every model at its own limit, on top of stock Pi `1.10.0` compaction. It never rewrites history between compactions, so between them it leaves the provider's prompt cache intact.

`limit = min(367,000, 90% of the window, 90% of the prompt size where the price goes up)`

Window and price steps (`contextWindow`, `cost.tiers`) come from the model registry, for the model that answered, so `router/*` and a directly picked model work the same. Price steps below 200,000 don't count, since a session can be above one right after a compaction. A model without a known window has no limit and keeps Pi's trigger, as do agents that don't load `session-kit`.

- Once a reply leaves the context at the limit, a summary is written in the background. The task goes on, and a later turn puts the summary in once the context holds the lower of two limits: the one the summary was written for, and that of the model that answered then. Never on a failed, aborted or truncated reply, so Pi's overflow and truncation recovery can retry. If another extension drops the entry, the summary stays for a later turn.
- Pi fires neither `session_before_compact` nor `session_compact` for such a compaction. An extension notices it on its next `turn_start`, by the newest `compaction` entry of the branch, or by the `entry_appended` session event.
- Pi's own trigger near the window stays as the safety net, where `compaction.reserveTokens` puts it. `compaction.keepRecentTokens`, also per model in `compaction.modelOverrides`, holds here as it does there, and `compaction.enabled: false` switches all of this off.
- `"modelLimits": false` in the `compaction` section of `pi-session-kit.json` goes back to Pi's trigger, with the summary written ahead of it.

- The background summary (`turn_end`, taken at the latest by `session_before_compact`): one at a time. Without a limit, and where Pi's trigger comes before it (e.g. a window under 160,000 with the default reserve), it starts at 75% of the window less Pi's built-in reserve of 16,384 instead, whatever `compaction.reserveTokens` says: a summary written early against a much lower trigger would remove so little that Pi compacted twice. A reserve large enough to put Pi's trigger before that start means no summary ahead of it, and the task waits while Pi's trigger writes one. A finished summary is used however far the session has moved on, as long as the entry it keeps from is on the branch and no newer compaction came: everything from that entry on stays word for word. When Pi's trigger fires while the summary is still being written, it waits for that one. It skips a summary that would remove fewer than `compaction.minNetSavingsTokens` tokens (default `4000`), asks again after a dropped stream or an overloaded provider as Pi's `retry` settings say, waits for the context to grow by `keepRecentTokens` after a summary that failed for good, twice as far after each further failure, and reports the first of them (Pi's trigger tries again, and writes its own summary if that fails too, e.g. when the model a router picks for it can't take the input), resolves `compaction.model` (`provider/id` or `@<tier>`, including `pi-virtual` models via `modelRegistry.streamSimple`), preflights cached `router:rpc:admit` (fail-open 100ms), emits `router:outcome` with the reported usage for physical responses, and records `pi.appendUsage({ kind: "precompact_discarded", ... })` only when a finished summary is discarded unused.
- Deterministic Orchestration Spine: collects live state from `/goal`, `/orchestrator` watchdog, `pi-plan-mode:state-snapshot`, `pi-harness:steps:v1:query`, `pi-harness:tasks:v1:query`, and `fileOps`, prepending a bounded `<orchestration_state>` block to `CompactionResult.summary` and attaching structured metadata in `CompactionResult.details`. While an orchestrator assignment isn't stopped and the `orchestrator` skill is loaded, a compaction's block opens with a line that tells the root to read the skill file again (not `/handoff`'s).
- Every summary `session-kit` writes ends with one line that says the file named by `$PI_SESSION_FILE` has the full history with complete tool output, since a summarizer only reads the first 2,000 characters of each tool result. It also names a command that splits the entries into lines before the search. An entry is one long line, and tools cut long lines, this `bash` after 4,096 characters. A line that is longer than that by itself is still cut. A session without a file gets no such line. When `session-kit`'s summarizer fails, Pi writes its own summary, without this line and without the `<orchestration_state>` block.

## Inspector

`inspector` claims `pi-harness:inspector:v1:open` in the interactive TUI and shows the report in a scrollable overlay
(arrows, PgUp/PgDn, Home/End, `y` copies the unwrapped text, Esc/`q` closes). Reports are never transcript rows, session
entries or model context. Interactive reports include `/context`, `/diff` and `/stats` usage, error and empty-state messages,
`/stats` load errors, `/goal` status, `/loop list`, `/monitor list`, task lists and details when the task UI does not
claim them, and `/orchestrator-watchdog` status. Other command notifications continue to use their existing surfaces.
If the inspector does not open, multiline TUI reports open in Pi's editor with an unavailable status in the title. Esc dismisses the report without adding a transcript row. When the inspector does not open, load warnings, including an empty history that has them, fall back to notifications instead of the editor. If the warning inspector cannot open before Stats, its data-load warnings still use notifications before the Stats overlay opens. Short notices and non-TUI delivery keep their existing paths.

### Headless report delivery

Command answers and usage errors (`/context`, `/diff`, `/stats`, `/goal`, `/loop`, `/monitor`, `/tasks`, `/mon`,
`/orchestrator-watchdog` and `/btw`, its answer included) never write a session message and never reach
model context:

- Print and JSON modes: the plain text on stderr; stdout carries no report.
  Stock Pi has no public extension API for a JSON stdout report that both avoids a session write and
  stays out of model context. Stderr can also carry Pi diagnostics.
- RPC mode: an `extension_ui_request` with `method: "notify"`.

## Session ergonomics

- `/btw <question>`: runs one tool-free model call (including `pi-virtual` models) against the current session context, reports `router:outcome` and `pi.appendUsage({ kind: "btw", ... })`, and displays the answer in a dismissible TUI overlay ([print and JSON modes](#headless-report-delivery): stderr) without appending anything to the session transcript. Works while streaming and in Plan Mode.
- `/handoff [focus]`: drafts a structured handoff brief from the Orchestration Spine (including extracted `fileOps`) plus model synthesis (including `pi-virtual` models, reporting `router:outcome` and `pi.appendUsage({ kind: "handoff", ... })`, with deterministic offline fallback), opens an editable confirmation overlay with OSC 7501 `blocked` status (`Enter` confirm, `Ctrl+G` edit, `Esc` cancel), seeds non-terminal steps into `pi-steps-state` in the fresh session, and attaches source session provenance. Cancel leaves both sessions untouched; works read-only in Plan Mode.

The approved `/handoff` session is saved as soon as it is seeded, so it can be resumed before its first turn; no message is added (`persistSession` in `src/ergonomics/handoff.ts`). If it cannot be saved, `/handoff` warns and leaves saving to Pi's next turn. In JSON and RPC modes the brief is sent as a message, so clients receive its `message_start` and `message_end` events; if another extension has already started a turn in the new session, Pi queues the brief until it can append it safely, and writing a new session file also needs a user or assistant entry, so `/handoff` warns.

## Orchestrator watchdog

**Arming.** A raw root `/orchestrator <scope>` (or `/skill:orchestrator <scope>`, to which `/orchestrator`
transforms when the `orchestrator` skill is loaded) arms a session-local watchdog, but only in `tui` or `rpc`
mode and only when a prompt template (`orchestrator`) or skill (`skill:orchestrator`) exists. Print and JSON
modes, child sessions and unknown commands are never armed, and child sessions cannot use the checkpoint tool.
State is in-process only and is discarded on session switch, reload or shutdown. Monitor and worker event
delivery is best effort, not durable polling.

**Nudges.** At a completed yield the watchdog asks the root to reconcile when something material changed
since the last reconciliation, or when the root last reported `actionable`. Worker completions, monitor
events and human input are material: each advances the epoch (duplicate identities are ignored), clears the
receipt and gives the next yield a fresh nudge. The first yield after arming, with no material event and no
receipt, stays quiet, and so does every yield after a wait receipt. A running turn is never interrupted; it is
evaluated at its own yield. A live continuation from another handler (e.g. a todo reminder) at the same yield
supersedes the nudge, which then waits for the next real yield.

**Checkpoint.** A nudge names the current `assignment` and integer `epoch` inside ready-to-send `reconcile`
arguments, so the root answers it with one `orchestrator_checkpoint` call, adding `result`: `actionable`,
`owner_wait`, `external_wait`, or `complete`. `{action: "status"}` still returns the current assignment, epoch
and previous receipt, plus the same kind of ready-to-send `reconcile` object and the allowed `results`.
Validation stays strict: a missing `action` or `result` or a string `epoch` is rejected. `status` only echoes
the previous receipt, so every nudge needs a fresh `reconcile` for the current epoch, even an unchanged one;
that receipt clears the nudge debt (an `actionable` answer is nudged again at its next yield).
`actionable` is the root's own self-report, not a readiness, authority, dispatch or merge decision, and the
watchdog reads no structured queue state.

A `reconcile` whose epoch went stale because a material event landed after the nudge or `status` that named it
is not an error: it records nothing and returns a normal result with `stale: true`, a `note`, the current
`epoch` and the same `reconcile` object and `results` as `status`, so the root retries in the same turn; left
unretried, the missing receipt is simply nudged again. Epochs only rise, so only an epoch below the current one can be
stale. A `reconcile` for another assignment, or for an epoch above the current one, is rejected (re-read
`status`), as are a call on a suspended assignment and a call without an active assignment.

**Stalls.** Only `actionable` receipts that answer a nudge count toward a cap: on an unchanged state at most
2 nudges are sent and the third yield warns that the actionable retry limit was reached. Reconciling several
dispatches in one turn does not count, and a material event, human input, a wait receipt or an explicit
resume restarts the count; a material event also clears a stall that came from the cap. A nudge that is
ignored produces one visible stall rather than repeated turns; later events stay quiet until an explicit
resume or human input. If the root ignored a nudge while blocked, the stall is surfaced at the wake after it
unblocks.

**Stop, suspend and resume.** Only an explicit stop, completion, or a provider error or abort quiets the
watchdog; human input does not. `/orchestrator-watchdog stop` and a `complete` receipt are terminal for the
assignment: there is no reversible pause, and only a new `/orchestrator` re-arms. A provider error or abort
suspends it until `/orchestrator-watchdog resume`. Escape is such an abort: Pi skips `agent_before_settle`
for it and reports it only as `aborted` on `agent_settled`, which is where the watchdog, `/goal` and `/loop`
read it. A suspended watchdog starts no turn of its own. A completion notice that `pi-subagents` held through
the abort still starts its turn, as that package documents; the suspended watchdog adds no nudge to it.
Plan mode and parked quota defer wakes without suspending. `/orchestrator-watchdog resume` says why when it
cannot resume, and what to do: a terminal assignment cannot be resumed, Plan mode has to be left first, and
a quota park wakes the watchdog without a resume when it lifts.

**Wakes.** One scheduler owns the wake: after every event (material event, yield, human input, quota park or
unpark, provider stop, resume, stop, complete, teardown) a single timer is pending exactly while a nudge or a
stall still has to be evaluated, and none otherwise. No event cancels it without re-evaluating, so a new
agent run never drops a pending wake. A wake that finds the root blocked by Plan mode or parked quota
re-checks every 30 seconds for up to an hour (a timer, never an agent turn), then gives up until the next
material event, human input, an actual quota unpark (other schedule updates do not count) or resume.

One completion, or one wave whose completions `pi-subagents` joins into one notice, wakes the root once:
while a finished background agent's completion notice is still undelivered, no nudge is sent, neither by a
wake nor at the yield of an unrelated turn. The notice starts the turn that reads the results, and the nudge
follows at that turn's own yield. A wake waits one 30-second re-check per completion for the notice; if it
has still not been delivered (the result was read some other way), the wake proceeds without it. A delivered
notice or a `get_subagent_result` call ends the wait, the same rule `/goal` holds its nudge on. Only agents
whose start this session saw are waited for.

**Footer pill.** While an assignment is open, a root TUI session shows a filled pill in the footer. The words
carry the state without color; the first match wins:

| State | Pill | Theme color |
|---|---|---|
| no assignment, stopped or complete | none | |
| suspended (stalled or not) | `◇ orchestrator: paused` | `muted` |
| stalled | `◆ orchestrator: stalled` | `warning` |
| last reconciliation `owner_wait` | `◆ orchestrator: needs you` | `warning` |
| otherwise | `◆ orchestrator` | `accent` |

Children, print, JSON and RPC sessions publish nothing. A theme switch recolors the pill at the next watchdog update.

**Reload.** A `/reload` that discards an assignment (other than a stopped one) while agents this session
started are still running prints one warning, `orchestrator watchdog disarmed by reload; agents still
running: N. Start a new /orchestrator to re-arm it`. The agents keep running and their completion notices
still wake the parent, but nothing asks it to reconcile until then. Agents that already survived an earlier
reload are not counted, and no other teardown prints the warning.

**Deferred tools.** With `pi-deferred-context-engine`, `orchestrator_checkpoint` must stay available: add it
to both `alwaysActive` and `neverDefer` in `deferred-tools.json` so it is there on the first request without
promotion or a keep-pinned dialog. Explicit blocks still win. This pin is session-independent: the tool
remains visible outside an assignment, where calls return an error; it is not a scoped activation.

## Goal and loop

- `/goal <objective> [--turns N] [--tokens N]`: keep working toward an explicit objective. Default
  budget: 30 parent turns. Token accounting uses reported usage. `status`, `pause`, `resume` and
  `clear` manage it; the footer chip shows turn and token consumption.
- `goal_update({status: "complete" | "blocked", evidence})`: complete requires nonempty evidence.
  This is a self-report, not an independent verifier; it does not replace tests or todo evidence.
  Every root session has the tool, with or without a goal: a changed tool list can send the whole history
  uncached again. Without an active goal it answers that there is none, and in Plan mode the Plan policy
  blocks the call. A child session never has it.
- The settle nudge respects existing continuations, background-agent delivery and Plan permissions.
  Abort, settled provider error, budgets and a Plan-mode excursion pause/stop it. Resume restores a
  goal paused. A background agent stopped while still queued has no completion notice, so it no longer
  holds the goal busy; a stopped agent that started still waits for its notice. Quota recovery is left to the router; a parked dispatch or direct refusal pauses
  goals and loops, cancels goal wake timers, and requires explicit resume. Goal resume is refused
  while a quota-parked dispatch remains. A settled provider failure also pauses rather than spinning.
- `/loop <interval> <prompt> [--max N]`: repeat a prompt in the current conversation, unlike
  `Agent({schedule: ...})`, which launches fresh children. Minimum interval 30s; maximum 50 runs.
  `list` and `stop [id|all]` manage loops. Busy ticks are skipped, never queued. Plan mode and an
  active goal suspend ticks; settled errors pause loops, an abort (Escape) does not. Loops are not
  persisted across restarts. An interval above the lifetime of the session's prompt cache (pi-ai's
  `getPromptCacheTtlMs`, 1 hour with `PI_CACHE_RETENTION=long` on Anthropic models, else 5 minutes
  when unknown; a model with `compat.supportsLongCacheRetention: false` keeps its short lifetime) gets a
  warning: every tick would pay a cold cache.

## Monitor

- `monitor_start({argv, name, match?, wake?, todo?, timeout_s?})`: run an argv command, with the same
  `PI_*` session variables as `bash`, with stdin closed,
  no implicit shell. Five active monitors maximum, one-hour default timeout, 7 day (`604800` s) maximum. Explicitly passing a
  shell remains arbitrary command execution; this is not a sandbox.
- `monitor_read({id, since?})`: numbered output since a cursor. Ring buffers retain 2000 lines.
- `monitor_stop({id})`, `/monitor list`, `/monitor stop <id|all>`: stop and inspect owned monitors.
- A run that settles with monitors running gives an info notice (on stderr in print and JSON mode) naming each one and
  what wakes the parent (the `match` with terminal controls stripped). It gives none where the `pi-subagents` bar at
  the prompt already counts them: whoever shows them answers `pi-harness:tasks:v1:shown`. E.g.
  `Run ended with 2 monitors running, armed: m1 "ci" on /PASS|FAIL/ or exit, m2 "log" on exit`.
- Each monitor emits `session-kit:monitor:started` and, once, `session-kit:monitor:stopped` (exit, timeout, stop or
  session shutdown) on `pi.events` with `{ sessionId, id, name, wake, match?, todos? }`: `wake` is true when every batch
  wakes, `match` is the wake regex source, and `todos` is the deduplicated list of todo ids passed as `todo` to `monitor_start` (one
  positive integer, or up to 20; session-kit does not check they exist). A monitor with no `todo` arms no todo. The todo package reads them to tell what is armed at a settle and
  for which todo; no package imports the other.
- Output batches every two seconds into the bounded ring buffer (with dropped-line reporting). Passive batches neither start turns nor create transcript/model-context entries; call `monitor_read` to fetch them. A regex match, natural exit, timeout or `wake: true` sends the model one compact wake, not shown in the transcript, with a cursor after the output the model last saw through a wake or read, not a replay of buffered output. A bounded batch preserves its first and latest dropped matching lines as wake evidence even if later output evicts them from the ring.
- Children run in process groups: SIGTERM, then SIGKILL. Exit cleanup and pidfiles cover orderly quit
  and later recovery after SIGKILL. Sweeps reauthenticate the leader after enumerating members;
  uncertain identities or guards never authorize signaling. Reap checks are bounded to 20 polls
  after escalation; a timeout keeps authenticated recovery on disk rather than claiming cleanup.
  Start parameters are read once, before admission; a non-string `match` is rejected. A start then
  creates its recovery directory, so failing to create it denies the start before anything runs; a
  directory that exists but cannot be written fails later, at the pidfile write below.
  Commands launch directly: Node and Bun return from spawn only after the target exec'd, and an exec
  failure (e.g. `ENOENT`) is a start error with nothing recorded. Ownership and the pidfile are
  recorded in that same synchronous turn, before control returns to the event loop, so the exit
  backstop and disposal already cover a start still in flight. This is no pre-exec gate: the target
  may run before its pidfile exists, an uncatchable owner death (SIGKILL, native crash) between exec
  and that record can leak its group, and a pidfile write failure kills a target that already ran
  (`started pid N but cannot record monitor pidfile, so killed it`) at once, not a denial. Anything
  after exec, including exit `125`-`127`, is the target's own exit. A failure while setting up the
  matcher, batching or timeout also kills the child; its pidfile goes once its exit is processed.
  Disposal kills and waits for starts in flight, and a start that finishes after disposal began, or
  whose widget refresh began it, is never published. Concurrent disposal
  calls, including calls from termination callbacks, share one cleanup promise. Child sessions get
  headless per-session monitors (no widget, no startup orphan sweep across peer sessions, and no
  pending-monitor settle notice) when their subagent profile permits `monitor_*` tools, gated fail-closed
  through `session-kit:monitor:child-gate`: `monitor_start` is denied in Plan mode, requires a live child
  run and matching canonical worktree, enforces finite exit-only mode (`wake: false`/omitted, no `match`,
  `timeout_s <= 3600`), admits only the repo-owned exact check `["make", "check"]` resolved to a trusted
  system executable, drops wakes after run settle/abort, and reaps all owned processes on child settle,
  abort, turn cap, or `session_shutdown`. Exact `argv` plus canonical worktree admission is not an OS
  sandbox: inherited `env`, child-subprocess `$PATH`, and repo-owned Makefile/test code still run in the
  child's trust domain. Files live at
  `$TMPDIR/pi-monitors-<uid>/<ownerPid>.<generation>/<monitorId>.json`. Each manager gets its own
  directory even when two managers share a session and process, so disposal leaves other managers
  alone. Startup sweeps validate dead-owner records before signalling, including records in legacy
  `<sessionId>.<ownerPid>` directories, and never sweep a live owner's monitors.
  A group whose leader already exited is reaped only when a member started at spawn anchors it: its
  `ps lstart` must read under one second after, or under two before, the recorded spawn (`lstart` is
  a whole-second floor). A member that reads a second or more after the spawn cannot authenticate a
  possibly reused group, so its record is kept, not signalled. Within that window a later-born member
  in a reused group is indistinguishable; the dead leader, matching group and session, and no prior
  members bound that case, they do not exclude it.
- Plan mode admits only `monitor_read`; start and stop are mutating tools. Ordinary tool hooks apply
  to the tool call, but a custom argv tool does not automatically inherit Bash-specific policies.

## Context window

`/context` shows what fills the context, below the prompt and also while the agent works. It follows along as a request
starts, after its reply, after a compaction and after `/model`. The grid ends where the session compacts, not at the model's window, and each circle has the color of its row.
`Tab` shows what the rows are made of: results and calls by tool, the largest single results, definitions by package,
subagent reports and prompt sections sent again. Rows under 0.5% are added up as `Other` on the first page.

- Keys: arrows or `j`/`k`, page keys, `Home`/`g` and `End`/`G` scroll, `Tab` switches the page, `Esc` or `q` closes. The draft in
  the prompt stays, and the run goes on. The view closes with `/new`, `/reload` and a session switch
- Under 110 columns the circles stand closer, under 86 the grid gets smaller, under 55 it's one line. It never takes more
  than half of the window. With `NO_COLOR` letters stand for the rows. Where the head doesn't fit, the model's window goes first
- Without an interactive window the same numbers come as a table, over the [headless channels](#headless-report-delivery).
  If the view can't open, the table opens in the [inspector](#inspector)
- `/context --json` gives a script the whole report as one JSON object. It holds names and sizes only
- Nothing of it enters the session or reaches the model

`/context <agent>` shows the context of a subagent of this session in the same view, with its name in front of the model.
It takes the agent's name, handle or ID, with or without `@`, and completes the names, newest first. `/context <file>.jsonl`
shows a saved session, with the path taken from the working directory. `--json` works with both, before or after the name.

- While an agent runs, and until its session is closed, the view follows it as it follows the main one. After that its last
  report stays, for the last 100 agents of this Pi process
- An agent that doesn't load `session-kit` or ran in another process, and every saved session, is read from its session file.
  `source` is `"session"` there, and an open view stays as it is. Only the view of an agent from another process follows it,
  once it's resumed here with `session-kit` loaded
- An agent that is still queued, one that another agent started and one that isn't saved have no entry in this session, so
  they can't be asked for
- A file always gives an `estimate`. It lacks what hooks add to a request, and it doesn't say which tool definitions were left
  out of one, as `deferred-context-engine` does. Those count here and end up as a negative `Not explained`
- `/context <file>.jsonl --json` also has `compactions`: for each one on the branch the time (`at`) and the reports right
  `before` and right `after` it
- Window and limit are those of the model in this installation. A model that isn't configured here has neither. A tool that
  isn't loaded here counts under `not loaded`
- An agent that inherits its caller's prompt has all of it in one section, `preamble`, so its instructions are part of
  `System prompt`

How the numbers come about:

- The messages are those of the last request, as the last `context_with_system` handler gets them, and the reply to it. Where no request was sent yet (at the start, after a compaction, after `/tree`) they come from the session.
- `session-kit` has to be the last package in `settings.json` that changes the messages, as the preset has it. What a package after it adds isn't seen and lands in `Not explained` or stretches rows, and what it removes is still counted. So is a tool definition that `prepareLoadout` hides from requests, unless it's taken out of the messages too, as `deferred-context-engine` does.
- The total is what the provider reported. The title says `estimate` where no reply has counted the context as it is: before the first one, after a compaction, after `/tree`, when a session is opened again, after another model was picked (not a virtual one, which can stand for the same), and while a request with something new in it is in flight.
- The sizes come from the reported totals too: the growth from one request to the next is the size of what was added, and a reply counts as its output tokens. Characters only split what one step added, so rows are marked `~`. Between two replies that a compaction kept, the growth counts only if neither an older compaction nor another prompt lies between them. Without such an anchor, characters are divided by 2.4 for Claude, 3.6 for GPT, 3.1 for Gemini and 4 for anything else.
- `Not explained` is the total less all rows. It is shown as it is, and a warning follows when it's more than a tenth of the context. A step may be half larger or a third smaller than its estimate before the rest lands there. A negative one means that something counted here wasn't sent.
- `Prompt sent again` is a prompt section that changed in the middle of the conversation, on a model that keeps the first copy in place. A tool that is defined again there counts twice in `Tool definitions`. Other adapters put the new value or definition in place of the old one. Then it counts once, and what the head grows or shrinks by is taken out of the step that sent the change.
- Extension messages are told apart by their `customType`, tool definitions by the package that registered the tool. Subagent reports are the messages whose type starts with `subagent`, and a tool's result stays a tool result, also the one of `Agent`.
- Shares are of the size at which the session compacts: the [limit](#long-running-compaction-engine) of the model that answered, or Pi's trigger where that comes first. After another model was picked, window and limit are that one's, because Pi checks the next request against it. While compaction is off, shares are of the window.

Pi's own number (`ctx.getContextUsage()`) can be higher, because it counts both definitions of a tool also where only the last one is sent.

## Diff

`/diff [ref]` opens a read-only file/patch overlay. Default: staged and working changes against HEAD,
with untracked files listed. `j/k` or arrows scroll, `n/p` select files, `g/G` and PageUp/PageDown
navigate, `q` or Escape closes. Output is capped. Invalid refs and non-repositories produce clear
errors. Print and JSON modes write a stat as [plain text on stderr](#headless-report-delivery). The overlay is TUI-only and works in Plan mode.

## Local subagent usage report

The portable stats CLI also reports existing local pi child-session history:

```sh
node dist/pi-stats-export.mjs subagents --sessions-dir ./session-history > ./subagent-usage.json
```

Only `--agent-dir` and `--sessions-dir` are accepted; other flags are rejected by name.
The default root is `PI_CODING_AGENT_SESSION_DIR`, else `<agentDir>/sessions`, like `/stats`.
This reads originals only, never writes a cache or uploads data. Keep output private: it contains
local model labels and diagnostic paths. Export/import and `/stats` behavior are unchanged.

`groups` sort by agent type, physical provider/model, workflow and traffic. Each reports assistant
API `calls`, `input`, `output`, `cacheRead`, `cacheWrite`, `recordedCost`, `pricedCalls`,
`unpricedCalls`, `costComplete` and `unmatchedSessions`. Counts are not spawn counts or cost shares.
Recorded cost is a notional priced subtotal, not an invoice; missing prices are unpriced, not free.
Recorded zero prices remain priced, and aggregate costs preserve core's pricing-coverage semantics.
The shared `/stats` parser dedupes copied/forked usage; parent Agent reports are not charged again.

Attribution uses child names, `subagents:record`, Agent dispatch/result IDs and stable filenames
across relocated/symlinked roots. The recorded type takes precedence over the child name, then
the requested dispatch type. If a recorded path is absent, same-name copies must agree in
session ID and JSONL content. Divergent backups or missing parent joins produce `unmatched-session`
diagnostics and `complete: false`. Workflow grouping needs the `subagents:workflow` progress
that only sessions from before #1997 have, the rest shows workflow `unknown`. Missing types stay `unknown`;
missing/deleted children add to `missingSessions`/`unmatchedSessions`, never invented usage.

Review labels are INFERRED, not compliance evidence: `review-standards`, `review-spec`,
`review-coherence`, and `review-critic` (`critic`) use their agent type directly (and legacy
`code-reviewer` transcripts infer `review-standards`/`review-spec` from `Axis:` prompt headers).
`retry-repeat` means a resume or same-parent/type/axis/last-full-SHA repeat, and can label a
legitimate same-HEAD re-review. Other `code-reviewer` history stays `review-unknown`. Unpersisted
provider retries cannot be measured. Nothing here recommends weakening any review axis or the
independent critic.

Output is bounded to 200 groups and 20 diagnostics, with bounded terminal-safe labels and paths.
`totals` includes omitted groups; `omittedGroups` reports truncation. Errors, bad lines, unmatched
sessions, unpriced calls and `priceFallbacks` make `complete` false. Unbound prices are unpriced
with `price-fallback` diagnostics. Missing/unreadable roots and damaged files are reported, not
fatal. Totals can be partial; growing files are not an atomic snapshot, and deleted originals
have no cache fallback.

## Stats

`/stats` is Claude Code's `/stats` pane over fresh local sessions plus imported machine snapshots,
split by provider and model. It NEVER performs network I/O. The header shows `viewer last import`,
not producer freshness; without imports it says `viewer never imported`. Tab/Shift-Tab reaches
**Machines**, with each known label/opaque UUID, local scan status, per-harness status (found or
not installed, last event, unreadable-line counts locally; last clean read and `STALE` for imported
machines) and remote exported-at UTC instant plus age at opening. Old exports stay old after a fresh import; future clocks are flagged.
Unknown/rejected sources and retained last-good snapshots are explicit. This lists known sources,
not undiscovered machines. Invalid or missing snapshots show `incomplete coverage`.
Print/JSON output includes the same provenance (delivery: [headless reports](#headless-report-delivery)). Recorded costs stay unchanged; a separate offline current-rate API-equivalent estimate shows priced/unpriced coverage, never presenting a partial sum as complete. Details: [here](#offline-stats-and-portable-snapshots).

Pinned header: tabs and the coverage note, then the date ranges, the harness and the model filter, then a rule.
Overview: an activity heatmap (one column per week) with the headline numbers (favorite model,
total tokens, sessions, longest session, active days, streaks, cache tokens, recorded cost) beside
it from about 105 columns and under it below that, then the token chart. Models: the chart, then every
model grouped under its provider. From about 100 columns that is a table (tokens, share, in, out, cache
read, cache write, recorded cost; a subtotal line per provider), else three-line cards. Tab switches
tabs, `r` cycles All / 7d / 30d / 5h / 24h (default All), `h`/`H` cycle the harness (All, then each of
pi, claude, codex, opencode that has data; hidden when only one does), `m`/`M` cycle the filter (All,
each provider, each `provider/model`; it composes with the harness and falls back to All where that
harness lacks the model), `j/k` or arrows scroll, `q` or Escape closes.

- Harnesses: `/stats` reads pi sessions plus local Claude Code, Codex CLI and OpenCode usage
  (read-only, no network, nothing opened beyond usage fields; see [Offline stats](#offline-stats-and-portable-snapshots)) and
  imported machines' events of every harness, each labelled. Under All the Models table gains a
  Harness column (the harnesses behind each row; cards say `· pi,claude`) and, under the All model
  filter, the chart plots one line per harness. A harness that records no cost (Claude, Codex) is
  `unpriced`, never `$0`: a partial total reads `$1.50 + 3 unpriced`.
- Quota: Overview shows one row per quota window with a gauge, percent used, `resets in ...` and
  `observed 12m ago via codex`, dimmed once older than 15 minutes. A window that has already reset
  shows `reset 5m ago, no newer reading` and no percent (unknown, not the old value). Readings come
  from local Codex rollouts, optional Claude statusLine captures and imported snapshots, are
  account-wide (no harness, model or range filter applies), and are never fetched. Claude without
  a valid capture says `no local reading`. If present, `<agentDir>/router-state/v1/view.json` adds
  router rows to Overview and print output: window gauges, count or spend meters, credit pool
  balances and active blocks, labelled `reported`, `observed`, or `inferred`. Assumed or inferred
  window and meter spans are labelled separately from the utilization or quantity basis. Every row
  of a snapshot past its `expiresAt`, older than 15 minutes, or marked `stale` says `(stale)` in both
  outputs; a stale snapshot with no window rows adds `quota read stale`. Observed counts are local
  only, not provider totals. Credit pool balances are display-only text and never contribute to
  usage totals or blocks. Rows with unrecognized evidence or utilization bases are omitted. Narrow
  overlays wrap quota labels separately when they would hide the reading. Quota labels stop at 160
  columns with `…` in both outputs; router provider, family and bucket names stop at 40 each, so
  span and `(stale)` qualifiers always show.
  A quota read error the router reports is a row, `quota read error`. The view file itself fails
  open: a missing, non-regular, symlinked, unreadable or malformed file, one under a symlinked `router-state`
  or `v1` directory, or one over 1 MiB, adds no
  router rows and no warning, and the rest of `/stats` renders as usual. The router view is read
  locally and never included in portable stats snapshots. Test-only cut: owner-approved router D4 removed marks, so the router view test no longer asserts an observed `blocked until` mark.

- The chart is an asciichart-style line plot (`╭╮╰╯`), one line per provider under All (one per
  harness when several have data and none is picked), else the top three models. Where lines overlap they merge into junctions (`┴┬├┤┼`) so every line stays
  connected; the larger series keeps the colour. Line colours start at the theme's `accent` hue,
  saturated, with hues spread evenly over the lines drawn (two providers get opposite hues), so
  muted themes still separate them. The title row carries the legend on its right (it wraps under the
  title on narrow panes). Every block spans the whole pane, except the heatmap, which shows as many
  weeks as fit up to two years. Days sum into 1/2/3/7/14/30-day buckets (longer when needed) so the
  range fits the width; short ranges are interpolated, not stepped. Y ticks land on round values with
  little headroom. Height follows the pane in whole tick steps (5 to 40 rows): Overview grows the chart
  into the rows it has left, Models gives it what a short list leaves, at least half.
- X axis: a baseline with a mark under every tick, labels centred on their bucket's column (the first and
  last clamp to the plot edges). Ticks are evenly spaced, at most 13, never overlap and are never cut; the
  finest set whose labels fit wins, so a wider pane gets more of them. 5h and 24h label hours starting on
  the clock (`09:00`, or `9a` / `12p` when narrow; every hour, 2, 3, 4, 6, 12 or 24 hours apart; across a
  DST change they stay evenly spaced, so later labels shift by the hour) with a row of dates where they
  fit: each new local day first, then the first bucket. Day buckets: a week of single days gets `Wed 7`
  (or `Wed`), longer ranges get dates on every day, 2 or 3 days, every Monday or every other Monday
  (counted back from today for multi-day buckets), then month names, quarters, half years and years, with
  `'26` only where the ticks span more than one year. A pane too narrow for any label draws the baseline
  alone.
- Rolling 5h/24h use the original call timestamps in zero-filled one-hour UTC buckets, with
  partial edges labeled. Labels use viewer-local time and UTC offsets, including repeated DST
  hours. The same rolling filter feeds chart/model/overview totals; future calls are ignored in
  every range. Long ranges retain the daily chart and activity heatmap.
- Tokens = input + output + cache read + cache write. Anthropic reports almost every prompt token
  as a cache read or write while Codex reports it as input, so anything less undercounts agentic
  use by orders of magnitude. Cost is pi's recorded list price: notional on a subscription.
- Counted: assistant messages, under the provider/model that answered. Not counted: tool-result
  usage (pi-subagents' parent-side report; its child sessions already hold those calls), compaction
  usage, `router/*` rows, `faux` and zero-usage rows. A `/fork` or cross-machine copy counts once.
  Preserved assistant entry IDs distinguish equal-value events. Legacy records use the old tuple
  identity and are discarded when an identified counterpart exists. Raw names drive dedup;
  only display text is sanitized.
- Subagent children (parent link plus a `<type>#<8 hex>` name, or the matching persisted child
  marker, including renamed children) count toward tokens but not
  Sessions. A filter narrows Sessions to the sessions that used the filtered models.
- Source: `*.jsonl` under `$PI_CODING_AGENT_SESSION_DIR` or `<agentDir>/sessions`. Cache:
  `<agentDir>/pi-session-kit/stats-cache.json`, re-parsing only files whose size or mtime changed;
  deleted sessions keep counting; machine views also retain history from previously configured
  session roots. Version 1 caches migrate without dropping deleted-file records; available files
  are reparsed for preserved IDs. Version 1 and 2 records with unreadable lines are reparsed when
  their file is next listed; a deleted file keeps its old count. A corrupt record is dropped and
  rebuilt. All-NUL lines (crash padding) are skipped; other lines that are not JSON objects show
  as `! N unreadable lines`.
- Print mode prints a per-model table (with a harness column and a `by harness:` split when several
  harnesses have data), the `quota:` rows and coverage; JSON emits the same as a display message.
  Works in Plan mode.
- After `make install` at the monorepo root, `npm run build --workspace @nredd/pi-session-kit`
  reproduces `dist/pi-stats-export.mjs` inside this package. Copy this standalone Node 22+ artifact
  to another machine: neither Pi nor the loaded session-kit extension is needed at runtime.
  `node ARTIFACT export --agent-dir DIR --output OUT` writes ONLY `OUT/machines/<UUID>/`.
  `node ARTIFACT import --agent-dir DIR --input REPO` validates all machines and atomically
  publishes the local global cache. Both emit one JSON object on success; partial imports emit
  JSON and diagnostics with a nonzero exit. `export`, `import`, `restore`, `clean-recovery` and `subagents` perform no Git or
  network operations; only `sync` (and `schedule run`, which invokes it) uses Git.
  Schema, identity, atomicity and harness API details: [here](#offline-stats-and-portable-snapshots).

## Titles and rules

- Titles: one attempt after the first eligible TUI run of an unnamed persisted session. Without
  `titles.model`, candidates are Haiku 5.5, validated enterprise alias candidates (including the
  legacy Haiku 4.5 logical key), then GPT 6 Luna. `titles.model` is an explicit, fail-closed
  selection: an invalid, unavailable or unauthenticated configured model skips title generation;
  it never walks aliases or defaults. No silent retry after provider failure; explicit names and session switches win races. Children, headless runs,
  no-session runs and active planning are skipped. The first exchange reaches the title model as `> ` quoted
  data under an instruction not to follow it. Output is capped at six words/60 characters;
  shorter names are accepted. A reply of up to nine words is cut to six; a longer one is a
  sentence about the request, so it is rejected and the session stays unnamed.
- Rules: Markdown files in `.pi/rules/` and the agent directory's `rules/`, with YAML frontmatter
  `paths: ["src/**/*.ts"]`. No `paths`, no injection. Successful read/edit/write results receive
  matching rules once per context lifetime. Compaction resets deduplication. Eight rules per turn,
  4096 UTF-8 bytes per appended block. The system prompt is not rewritten. Rules injected after an
  edit inform subsequent work, not the edit already performed. The agent directory is resolved on
  each tool result, like title aliases and stats, so a later `PI_CODING_AGENT_DIR` change applies
  to the next result.

## Subagents and verification

`pi-subagents` exposes no public child-context marker. The kit recognises its generated
`<type>#<8 hex>` session names; this is a compatibility heuristic, not a security boundary.
Commands/continuations are guarded. At `session_start`, parent-only goal and watchdog checkpoint tools are
re-registered with Pi's `hidden` exposure: child scoping and deferred promotion cannot reactivate
their schemas or nested-call capabilities (`monitor_start`, `monitor_read`, and `monitor_stop` are
available in eligible child sessions only under fail-closed child admission (`session-kit:monitor:child-gate`: fixed
`["make", "check"]` resolved executable, finite exit-only up to 1 hour, exact canonical worktree match, live-run
ownership, and unconditional Plan denial). Root-only GitHub CI waits and merge admission stay in the parent/root
session). Tool-call and execute guards also deny parent-only child calls,
even after a child renames itself and reloads. Initial child binding persists a
`session-kit:child` entry with its session id; reload reads the active branch, not a generic
parent-session link (fresh Plan sessions also have parents). Replacement sessions do not inherit
cached identity or another session's marker. Goal, watchdog and monitor factories register the shared identity
hook before their rebuild hooks, without querying an unbound runtime during factory loading.
No private subagent marker is imported. Existing tool permissions are not widened.

A prior settle handler's continuation (including a todo reminder) suppresses the goal nudge;
the kit does not append a second reminder or request another continuation.

For verification commands and test boundaries, see [development](#development).

## /mon resource dashboard

`/mon` is a read-only, interactive-TUI view of local host resources. It is on by default and
disabled with `{ "mon": { "enabled": false } }` in `pi-session-kit.json`. In RPC/print/JSON modes
it only warns; it never samples there.

### Source

`src/mon/source.ts` is a thin mapping over the published `@nredd/pi-resource-sampler`, declared
as the exact runtime dependency `0.3.0` (`0.1.0` leaked argv-style process titles as macOS names
and could fake Bun host CPU). No collector lives in session-kit. Each open view creates
one sampler (its own CPU baseline) and disposes it on close; disposal aborts and awaits any active
sample, including its `ps` child on macOS. Mapping rules:

- Collector success and host CPU state are separate. Every resolved sample is `LIVE` and refreshes
  the last-success time, even while host CPU is `warming` or `unavailable`, because its memory,
  load and process data are fresh. The CPU readout then says `-- warming` or `-- unavailable`.
  The header pairs the state (`● LIVE`, `○ WAITING`, `▲ STALE`) with the local wall time of the
  last successful collection (`updated HH:MM:SS`, `last ok` when stale), so freshness is never
  inferred from the CPU state.
- `warming` and `unavailable` metrics become `--`, never zero. The first observation is a warming
  baseline; persistent warming shows the sampler's reason (e.g. `Host CPU warming: CPU counters
  have not advanced`).
- Two diagnostic tones. A warning (`▲`, warning color) means a limit hides data the user would
  expect: `Partial list: S of E seen (reasons)` for budget caps or collector failures (at most three
  reasons, in words: `time budget`, `process cap`, `read budget`, `ps failed`, ...), unavailable host
  CPU, persistent warming. A muted hint states an expected platform limit: Linux always skips kernel
  threads (no RSS) and processes that exit mid-scan, so a scan whose only reason is
  `process-unreadable-or-changed` is `N skipped: kernel threads, exited or unreadable`, not a
  warning; `N names unknown (no access, e.g. other users)`; macOS process CPU. The process header
  counts *sampled* rows, not host processes.
- Names are the sampler's executable basenames, never argv or process titles. `""` renders as a dim
  `(unknown)` (Linux hides other users' `/proc/PID/exe` without ptrace access). macOS `p_comm` keeps
  16 bytes, so a macOS name of 16+ UTF-8 bytes ends in a dim `…` (`Google Chrome He…`): possibly cut,
  never claimed complete. Names stay untrusted text: sanitized, never interpreted.
- Sampler `0.2.0` supplies macOS native interval CPU and footprint via builtin FFI and libproc,
  with process-start absolute ticks plus microsecond identity. Inaccessible PIDs and unsupported
  runtimes have unknown metrics; Node 22-25 lack the builtin FFI. `ps` whole-second start times
  alone never authenticate CPU. The view orders by RSS only when every process CPU is unavailable,
  until the user picks a sort. First samples are warming, so CPU order stays stable.
- History spacing uses the sampler's monotonic `monotonicTimeMs`, so wall-clock steps (NTP, manual
  changes) cannot invent or hide gaps; the wall `wallTimeMs` is only displayed (header clock and
  last-success UTC).
  Node's monotonic clock pauses during system sleep on macOS and Linux, so a suspend shows no gap.
  `scan Nms` (80+ columns) is the sampler's collection duration. Missing/zero memory totals and non-finite values become unknown.

### Presentation

- From 72 columns and 17 rows (one more per diagnostic line), CPU and memory/load cards sit side
  by side; CPU history is two rows (16 levels) there. Narrower or shorter terminals get a
  three-line summary (`CPU`, `RAM`, 1-minute load, one-row history); at six rows summary/chrome
  yields to the selected process, but a compact partial-list or stopped/retry warning remains visible.
  At eight rows, core CPU/RAM/load metrics take priority over optional history and platform hints.
  Compact metrics tighten spacing when needed to keep CPU, RAM and the 1-minute load visible.
  The last row reserves close/help. Below 60 columns the header
  keeps the update clock over the tagline.
- Columns: `PID`, `CPU%` (100 = one core), `RSS`, `MEM%` (RSS over total RAM, 60+ columns),
  `NAME` last so long names never push numbers off screen. `f` toggles the byte column between
  `RSS` and `FOOT` (native physical footprint, including compressed memory); unavailable/failed
  PIDs show `--`, never zero. `MEM%` and `m` sorting remain RSS-based in either view. `--` is dimmed. A `▸` marks the
  selection; a theme scrollbar appears only when the list overflows. The memory card adds 1-minute
  load per logical CPU.
- Host CPU severity colors the value (success under 50%, warning under 85%, error above) next to
  the number itself. Stale CPU retains the last measured value, muted rather than live severity-colored.
  Cards add a `last value` label; compact summaries rely on the `STALE` header instead, reserving
  the metric row for CPU, RAM and load.
- Host CPU history keeps each capture timestamp, uses a fixed 0..100% scale and at most 120
  samples, newest on the right. A column is the lower-median interval between captures, widened
  only when the history is longer than the width, so completion-paced drift never invents gaps.
  Columns with no CPU value after the first one are gaps (`·`), never zero or interpolation;
  columns before it are blank, including the warming baseline. Stale snapshots add no point. The caption states the actual span. The latest sample in a bucket wins.
  Stale views show the last successful capture's UTC timestamp (or `none`). Waiting/live/stale and
  CPU warming/unavailable use semantic theme colors and text, so meaning does not depend on color.
- Memory labels its actual basis. Non-macOS samplers report **total-free** (`T-F` in the compact
  summary), which includes cached files and is NOT Activity Monitor's Memory Used. Additive v1
  `memory.usage` metrics instead render **used (A+W+C)** (`A+W+C` compact), an estimate of resident
  App + Wired + Compressed physical RAM. total-free is a Linux basis only: on macOS free pages sit near
  zero, so it would read ~95%+. A failed native read there never flips the basis. The source keeps the
  last good A+W+C value for up to 30s and labels it `used (A+W+C, Ns old)` (`A+W+C~` compact);
  after that (on the monotonic or the wall clock, since a sleep pauses only the former), or with no good reading yet, the metric is `--`. Swap is not retained: it stays `--`. Cards also show swap used/allocated (missing swap stays `--/--`) and, on macOS, `cached` (Cached Files: file-backed + purgeable pages) and the kernel pressure level (`normal`, `warn`, `critical`, from `kern.memorystatus_vm_pressure_level`, as a suffix on the meter row), both read from the sampler's one accounting and shown only when the sampler provides them; the exactly pinned `0.3.0` does, while an older sampler (e.g. `0.2.1`) predates both, and then macOS shows `free pages` instead (near zero by design, NOT available RAM) and no pressure. Neither is retained when stale. Plain `free` appears only on the Linux total-free basis.
  `?` explains each basis, RSS excluding compressed pages versus Activity Monitor's footprint,
  executable names (`pi` runs as `node`), and decaying `ps %cpu` versus interval CPU.
  Load averages are not percentages. Process CPU is interval CPU, where 100% is one logical CPU and
  multithreaded processes can exceed 100%.
- The source registry dependency is `0.3.0` (`0.2.1` first removed the known Linux `/proc` iterator PID-exit race; the historical WSL incident's errno remains unproven). On native-capable macOS it supplies used/swap memory,
  footprint and interval process CPU; unsupported or inaccessible metrics remain `--`, never zero
  or an invented total-free fallback. Both consumer registry-resolution tests require those
  published bytes rather than a workspace link.
- The process viewport preserves selection by sampler identity, not PID or sorted row.
  Exited identities choose a bounded neighboring row; PID reuse cannot inherit selection.
  Unknown/non-finite measurements sort last with deterministic PID/identity tie breaks.
- `j/k` and arrows select; PageUp/PageDown page; `g/G` jump first/last; `f` toggles RSS/FOOT; `c/m/p` sort
  CPU/RSS/PID; `s` cycles sort; `?` toggles help; `q`/Escape close. CPU/RSS descend,
  PID ascends. Help has a bounded, wrapped viewport with a visible range and scroll hint;
  `j/k`, arrows, PageUp/PageDown and `g/G` scroll help without moving the process selection.
  No kill, locks, workload control, process arguments or environment display. Process names
  are the sampler's sanitized display names and are never interpreted.

### Ownership

`MonView` accepts presentation snapshots and never collects data. It caches rendered lines
by dimensions until update/input/theme invalidation. `MonPoll` owns one completion-paced probe
(~2s after the previous one completed), with no catch-up queue. Closing aborts collection,
cancels the timeout and awaits the sampler's disposal. Errors stop collection and retain
explicitly stale values; reopening is the retry mechanism. Late results are discarded.

`registerMon` opens a source only inside a TUI interaction and serializes replacement through
completed asynchronous disposal, including concurrent opens. Session shutdown/start invalidates
pending openers before they can create a source, even when Pi defers the UI factory. It registers
no model tool, persists no history, sends no model messages and does no network work.

### Verification

Run the [workspace gate](#development). Real-sampler tests collect two host observations and test
in-flight cancellation; fixture previews and before/after process-list snapshots are not equivalent
cancellation/reaping evidence. Node and Bun exercise the real interactive host, resize, close/reopen,
close-before-first-sample and shutdown. Mapping/layout tests use typed snapshots and fakes.

The source test requires the nested published sampler install, never the same-version workspace link.
The root packed-package contract installs the tarball alone through stock Pi with the registry sampler.
No Linux terminal recording is claimed by these automated proofs.

For a labelled manual preview without sampling, from `packages/session-kit`:

```sh
bun tests/mon/terminal.ts dark
bun tests/mon/terminal.ts light
```

These display `FIXTURE DATA` and `fixture-*` names, not host measurements.

## Offline stats and portable snapshots

Build `dist/pi-stats-export.mjs` (gitignored, not committed; it bundles the harness readers) with `npm ci && npm run build`.
The exact esbuild version and dependencies are locked; tests assert byte-identical rebuilds.
Copy only that file. Runtime is Node 22+ with builtins only, no Pi install, extension, private
repository or package install; `export`, `import`, `restore`, `clean-recovery` and `subagents` need no auth or network
access (`sync` and `schedule` run the system `git` and may reach the network). Importing the artifact is silent, even when
an importing process supplies a nonexistent entrypoint argument; direct and symlinked Node execution
still run the CLI. Packed-CLI tests explicitly launch `node`, including when their Vitest
host is Bun; this tests the artifact's declared runtime, not Bun's entry-module resolver.

Chart tick steps parse decimal powers directly rather than using implementation-approximated
exponentiation, keeping large finite ticks consistent between Node and Bun. Steps above the
numeric range retain infinite headroom.

```
node ARTIFACT export --agent-dir DIR --output OUT [--sessions-dir ROOT]
  [--harness pi,claude,codex,opencode] [--claude-dir DIR] [--codex-dir DIR] [--opencode-db FILE]
  [--replace-harnesses]
node ARTIFACT import --agent-dir DIR --input REPO
node ARTIFACT restore --agent-dir DIR --input SRC --output OUT
node ARTIFACT clean-recovery --agent-dir DIR --output OUT
node ARTIFACT sync [--harness pi,claude,codex,opencode]
  [--claude-dir DIR] [--codex-dir DIR] [--opencode-db FILE]
node ARTIFACT schedule install [--harness pi,claude,codex,opencode] [--node PATH]
node ARTIFACT schedule refresh
node ARTIFACT schedule run
node ARTIFACT schedule status
node ARTIFACT schedule reset
```

`schedule refresh` atomically replaces the stable exporter copy from `ARTIFACT` if a regular
exporter file or private scheduler config already exists. It does not install a schedule or write config.

`--replace-harnesses` publishes this scan as a replacement generation. It bypasses the
narrower-set, unreadable-history, missing-manifest and later-month safeguards below and unfreezes recovery files,
so it drops published history absent from the scan, sealed months included. It is timestamped after
the later of the readable published manifest and the outbox's recorded watermark
(`outboxes/<sha256>.published.json`, which can also hold an unpublished instant from a failed
publication) like any export, so viewers holding a recorded snapshot import it. Viewers holding a
newer snapshot than the replacement (e.g. when the manifest is unreadable, denied or missing and the
watermark is lost or predates an older kit's later export) keep their copy until this machine exports
a later `exportedAt`.
The usage text says so too.

`--harness` picks what an export reads; the default is `pi` only, so other tools are opt-in. Roots
default to each harness's own variable, then its standard path (`CLAUDE_CONFIG_DIR` or `~/.claude`,
`CODEX_HOME` or `~/.codex`, `OPENCODE_DB` or `$XDG_DATA_HOME/opencode/opencode.db`); the flags take
precedence. A scheduled run with a minimal environment must pass the flags. Without `pi` in the list
no pi session is read. The export-only flags are rejected on `import`.

The set an export published is recorded per outbox (see `outboxes/` below). A later export with a
*narrower* set than the last published one is refused before anything is read or written, because
its snapshot would silently drop the missing harnesses' history (e.g. a scheduled `--harness pi`
run after a manual `--harness pi,claude`). Widen the set, or pass `--replace-harnesses` to drop
the history on purpose. The check is against the recorded set *and* what the last published
snapshot holds, so a lost state file, or one that failed to update after a widening, cannot hide a
narrowing. What a snapshot holds is every harness with an event, a quota reading or a `lastGoodAt` mark in it
(one that cannot be read is assumed to be `pi`), and nothing if
nothing was published. After a narrowing the state and snapshot agree again. With the snapshot
unreadable *and* no recorded set the last published set cannot be established, so the export is
refused unless `--replace-harnesses` is given; with a recorded set it still guards a narrowing.
(If both the state and the snapshot have gone bad, a stale state can understate a widening that
was never recorded; that double fault is not defended.)

Exports, `restore` and `clean-recovery` lock the machine outbox with `.export.lock` (exports hold it
from reading the previous manifest through pruning and recording export state). A concurrent
operation fails without modifying the outbox; the CLI exits 1 and prints the lock path and age. At
one hour it reports a *suspected* stale lock, not proof that the writer stopped. A crash can leave
`.export.lock` behind. Stop scheduled writers, verify no export, restore or cleanup is running,
then run `rmdir` on the reported lock directory and retry. No operation reclaims a lock
by age, and readers can still import the last published snapshot. If releasing the lock fails after publication, export still succeeds and reports a warning
with the lock path. A failed publication still reports the original error; if releasing the lock
also fails, it is an `AggregateError` whose message is the original error followed by the same lock
warning, with `errors` `[original, unlock]` and the original as `cause`. A refusal (below) is the
exception: it stays a top-level `ExportRefusal` with the same `refusal` code and the refusal message
followed by the lock warning, and its `cause` is that `AggregateError` of `[refusal, unlock]`. A lock that vanishes before
its age is read is still contention; any other failure to inspect it is reported with its code.
`sync`
separately serializes whole sync runs.

`--agent-dir` defaults to `PI_CODING_AGENT_DIR`, then `~/.pi/agent`. The session root defaults to
`PI_CODING_AGENT_SESSION_DIR`, then `DIR/sessions`; `--sessions-dir` takes precedence. History
already cached under former roots is retained, even after files disappear. Paths are resolved
locally and never exported. `export`, `import`, `restore`, `clean-recovery` and `subagents` remain
data-only with no Git or network operations.

### Usage sync and scheduling

`sync` and `schedule` absorb the bounded usage Git transport and native per-user scheduler into
`dist/pi-stats-export.mjs` (`src/stats/sync.ts`, `src/stats/sync-lock.ts`, `src/stats/schedule.ts`).
Pi's interactive `/stats` runtime remains strictly offline and installs no daemon.

- `sync`: validates isolated canonical paths (refusing overlap between source, checkout, agent state
  and outbox, and refusing symlinks or non-regular files under agent state), acquires owner-aware
  locks at `<agentDir>/pi-session-kit/usage-sync.lock` and `<checkout>.lock`, runs `export` and `import`
  as a subprocess of `dist/pi-stats-export.mjs` itself (or of `PI_USAGE_EXPORTER`) in its own process group,
  killed after 60s or 1 MiB of output so a hung scan cannot hold both locks, with explicit `--harness` and root
  flags (never `--replace-harnesses` and never inherited `CLAUDE_CONFIG_DIR`/`CODEX_HOME`/`XDG_DATA_HOME`/`OPENCODE_DB`/`PI_CODING_AGENT_SESSION_DIR`),
  verifies the manifest and referenced shard sizes/SHA-256 digests before touching Git, syncs only
  `machines/<UUID>/` on the `pi-usage` branch with a bounded 60s network budget (`PI_USAGE_DEADLINE_MS`),
  and imports the updated checkout. A missing checkout is cloned from the source's raw
  `remote.origin.url` (or `PI_USAGE_REMOTE`), never from the `url.<ssh>.insteadOf` rewrite that `schedule run`
  adds, so the stored URL is the same for scheduled and manual runs and the remote check passes for both. Local Git inspection fails closed: an unreadable or empty checkout
  identity, an `git diff --cached --quiet` status other than 0 or 1, or a `git merge-base` status other than
  0 or 1 stops the sync with state retained (only status 1 means "history changed; preserve checkout and
  reclone"). `PI_USAGE_SOURCE_DIR` then `CHEZMOI_SOURCE_DIR` locate the source for `sync`; `schedule install`
  uses `CHEZMOI_SOURCE_DIR`, then the recorded configuration.
- Lock reclaim (`src/stats/sync-lock.ts`): owner records (`owner.json`) are validated fail-closed
  (positive integer `pid`, UTC ISO `startedAt`, valid UUID `boot` when present, 16-hex `nonce`
  required on `.reclaim` mutexes and no unknown keys); garbled or incomplete records never authorize
  reclaim. Both plain locks and `.reclaim` mutexes re-verify directory/file `dev`/`ino` and raw
  `owner.json` bytes immediately before renaming aside or tombstoning, and verify the moved
  `owner.json` after rename (restoring on mismatch), closing the release-and-reacquire race against
  a live successor.
- Refusal handling: the exporter's wire `retry` is authoritative. `refusalRetryPolicy` (`watermark-ahead` to
  `"after-time"`, all other codes to `"never-until-changed"`) is only the fallback for a legacy code-only
  trailer. `sync` surfaces fixed `EXPORT_REFUSAL_HINTS` with `[export-refused]` (naming `retry <class>` only when the
  exporter's class differs from that fallback) without forwarding raw exporter diagnostics, and `schedule run` records
  `errorClass`, `refusal`, `retry`, and config `fingerprint` atomically in
  `~/.local/state/pi-usage-sync/last-run.json`. When `retry` is `"never-until-changed"`, later
  `schedule run` ticks record `status: "skipped"` without respawning `sync` while the latch holds. The latch
  clears by itself when the scheduler configuration fingerprint (config, entrypoint, arguments) changes or
  when the data it depends on changes: the record stores `data`, a SHA-256 taken after the refused run over every
  local file a `never-until-changed` refusal depends on, under the agent directory the scheduled sync resolves
  (`PI_USAGE_AGENT_DIR`, then `PI_CODING_AGENT_DIR`, then `~/.pi/agent`; scheduled runs set neither): the sync
  outbox `pi-session-kit/sync-outbox` (history, manifest, shards), `pi-session-kit/export-state.json` and the
  per-outbox bookkeeping in `pi-session-kit/outboxes/`. A file contributes its permission bits, size, mtime and
  ctime, so rewriting it, repairing export state, or restoring read access to a denied manifest (`chmod` changes
  mode and ctime only) releases the latch on the next tick; a directory contributes only its type and permission
  bits, and `.export.lock` is ignored. The signature is taken before the sync runs and again after it exits, and
  the refusal is latched only when the two agree, so a repair made while the sync ran leaves it unlatched and the
  next tick re-evaluates. An entry that vanishes mid-walk is absent; any other stat or directory-read failure contributes its error code, so the signature never
  throws. The harness set is covered by the fingerprint; changes under a harness's own root do not clear the
  latch. `"after-time"` (`watermark-ahead`) is never latched and retries on the next tick.
  `schedule status` prints `latched: <refusal code>` or `not latched` for the entrypoint recorded in
  `last-run.json` (so it agrees with the scheduled job whichever copy of the script runs it). When configuration
  is missing or corrupt, `schedule run` exits 1 and records the failure in `last-run.json` without a stderr line;
  `schedule status` prints the fixed scheduler failure line and exits 1. An unsafe state directory also makes
  `schedule status` print that line and exit 1;
  `schedule reset` removes `last-run.json` only when it records a latched `never-until-changed` refusal, one
  with its `data` baseline (printing `latch cleared: <code>`), so the next tick retries; a refusal recorded
  but not latched (the outbox changed while the sync ran), a success or any other record prints `no latch` and
  is kept.
- Thin launchd/systemd invocation contract: `schedule install [--harness ...]` records
  `source`, selected `harnesses`, and any configured `CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
  `XDG_DATA_HOME` and `OPENCODE_DB` in `~/.local/state/pi-usage-sync/config.json` (`0600` in `0700`
  state dir), then installs a macOS LaunchAgent (`~/Library/LaunchAgents/io.github.nredd.pi-usage-sync.plist`,
  900s interval) or Linux systemd user unit (`TimeoutStartSec=600`) + timer (`~/.config/systemd/user/pi-usage-sync.{service,timer}`,
  15min interval) invoking the resolved absolute Node and exporter paths with `schedule run` and a
  service-safe `PATH`, without an external wrapper. Install chooses a stable Node alias matching the running
  binary and refuses other Node paths without one. `--node /absolute/path` or `PI_STATS_NODE` explicitly
  selects an executable Node path; this override is trusted to remain available. `PATH` is not searched.
  Reinstall checks whether a changed LaunchAgent is running and defers when it is. A run can still start
  between that check and bootout and be terminated. The next tick retries, but an interrupted export can leave
  `.export.lock` behind: no operation reclaims it by age, so stop writers, verify none is running and remove
  the lock as described above. Refusal latches retain their normal `schedule status`/`reset` behavior.
  Install enables the job before bootstrapping and retries bootstrap five times over about three seconds; if all attempts fail the job
  is unloaded and install reports that it must be rerun. An unavailable manager on a fresh install warns and exits zero;
  failure to migrate an existing job returns nonzero.
  A script path inside a versioned manager directory warns that reinstall may be needed after an upgrade.
  `schedule run` strips the environment to an explicit minimal set (blanking
  Git credential helpers and routing `https://github.com/nredd/*` to SSH) and forwards recorded
  harness roots as explicit `--claude-dir`, `--codex-dir` and `--opencode-db` flags.

Installing does not boot out or delete a LaunchAgent under any other label: a wrapper that previously
installed the job under a different label owns booting out that idle job and removing its plist when it cuts over
to this package (otherwise both jobs run).

Incomplete pi scans still fail before publishing: prior shards, manifest and export state stay unchanged.
The CLI reports totals plus at most 20 `pi-stats-scan: {"path":...,"line":...,"reason":...}`
records on local stderr. Lines are physical, one-based (including skipped empty/NUL padding);
`0` means a filesystem operation or an unavailable cached record, not a known line. Reasons are
`invalid-record`, `read-directory`, `read-file`, `write-cache`, or `cached-invalid-record`.
Paths are JSON-quoted, capped at 1024 characters and have C1 and all Unicode `Bidi_Control` characters
(including ALM, LRM and RLM) neutralized; JSON escaping preserves C0 safety, and U+2028/U+2029 are
escaped as `\u2028`/`\u2029` so each record stays one line for any reader. No raw
records, parser/OS exception text, prompts, message IDs or credentials are reported. These local
locations never enter usage shards or manifests. Bad cached files are re-read to recover locations;
deleted/former-root bad records remain fail-closed with an unknown line. Wrappers must explicitly
forward this bounded protocol; forwarding arbitrary exporter stderr is not safe.

An export refused until the owner acts exits 1 and ends stderr with exactly one
`pi-stats-refusal: {"code":...,"retry":...}` line after the message. `retry` is the exporter's own retry class and
the one field a wrapper honours: `"never-until-changed"` (every code this kit emits except `watermark-ahead`, and every
`clean-recovery` refusal) means retrying unchanged does not help until the exporter version, the arguments, or the
repaired history, outbox or export state change; `"after-time"` (`watermark-ahead`) may clear as the clock advances,
so retry on a bounded schedule (a recheck, not a guarantee, see below). A wrapper needs no fingerprint to choose
the class, but resuming a `never-until-changed` refusal automatically still needs a change signal; the bundled
scheduler keeps its fingerprints and outbox signature for that. The two-field line is the current format; a
legacy code-only line is still accepted by `sync`, which then falls back to this kit's class for the code. A
`retry` value outside the two classes, an unknown code, any extra or repeated member, or multiple
`pi-stats-refusal:` lines leaves the result ambiguous and unclassified (retryable). The producer is trusted:
a single valid trailer's `retry` is authoritative. No refusal is `"now"`: a failure with no trailer is unclassified (lock contention,
transient I/O) and is retried. `--replace-harnesses` stays strictly manual and is never implied by `retry`. Codes:
`history-unreadable`, `history-over-budget` (a published history, or the scan being published, does not fit
the 128 MiB expanded machine budget), `manifest-retired-format` (the published manifest is the retired v1 or
v2 format: only `--replace-harnesses` publishes, dropping that history), `manifest-missing`,
`harness-set-narrowed`, `harness-set-unknown` (the safeguards above that only a repair or an explicit
`--replace-harnesses` gets past), `watermark-ahead` (an implausible published or recorded `exportedAt`;
`--replace-harnesses` does not bypass it) and `export-state-invalid` (export state or outbox bookkeeping that
reads but does not validate; reported as `Invalid export state in <path>: <reason>`, never quoting
the file, which holds the salt, nor attaching its parse error). `clean-recovery` (below) uses the same
protocol, and every refusal it makes is owner action: retrying the cleanup alone never helps, only the
owner or a later export changing the outbox does. Its codes: `recovery-outbox-missing` (no outbox
directory for this machine under `--output`), `recovery-snapshot-unverified` (the active manifest is missing or
denied (`EACCES`/`EPERM`), or a shard it references is missing or corrupt: an ordinary export refuses
those too and `--replace-harnesses` would drop the history, so restore the manifest, the referenced
shards or read access, then retry; or the manifest is corrupt or not this machine's: export first; or it is a retired v1/v2 manifest, which an
export refuses with `manifest-retired-format` and only `--replace-harnesses` replaces), `recovery-set-unrecorded`
(the outbox has no bookkeeping of its own with a recorded recovery set) and `recovery-harness-lost`
(a lost harness's history may live only in frozen files); its `export-state-invalid` is the same
bookkeeping check as an export's. An uncoded cleanup failure (lock contention, `EIO` or any other
filesystem error, including a transient one reading the active snapshot, or a cleanup that stopped on a
concurrent change and exits 1 with only its warnings) is retryable once the outbox is quiet.
Each code comes from one fixed
refusal site, never from matching a message. Clock-dependent refusals may clear with time: an
ordinary export refused because its next instant falls in a later month than its clock succeeds once
the clock reaches that month, so it has no code and callers retry it. `watermark-ahead` is owner
action for a corrupt or hostile watermark. A published `exportedAt` more than 366 days ahead of the clock
clears once the lead falls to 366 days, so its `after-time` is a bounded recheck: stop at a deadline, not
for good, and not at once. A watermark past year 9999 (the year-10000 ceiling) never clears with time, so
`after-time` there is not a guarantee. `history-unreadable` means a published shard is
missing (`ENOENT`) or fails its digest/parse/validation, or reading `manifest.json` is denied
(`EACCES`/`EPERM`, persistent until the owner fixes its permissions). A denied manifest is reported as
`Published usage manifest is not readable (<EACCES|EPERM> on manifest.json); restore read access to it
and retry before considering --replace-harnesses, which drops published history absent from this
scan`: restoring access keeps archived history, while `--replace-harnesses` publishes over it by
rename, like a corrupt manifest. Any other filesystem error reading the manifest, a
shard or the state (`EIO`, `EMFILE`, `EBUSY`, a denied shard or state read, ...) says nothing
about the file, stays fatal under `--replace-harnesses` too, and is not a refusal. A malformed
`machine.json` is reported as `Invalid installation identity in <path>: not valid JSON`, never
quoting the file nor attaching its parse error; it has no code. A refusal whose lock release also fails keeps its code, with the unlock warning
appended to the message. No line means the failure is unclassified (lock contention, I/O, an
incomplete scan, usage, a month rollback): treat it as retryable. The diagnostic before the line is escaped to one
line (line breaks and other control characters as `\n`, `\uXXXX`; the fixed usage text excepted),
so a path cannot forge the line, but consumers must still accept only a complete
`pi-stats-refusal: {"code":"<code>","retry":"<class>"}` (a legacy line may omit `retry`) whose code is in the list
above and whose `retry` is one of the two classes, and only as the FINAL stderr
line of an export or `clean-recovery` that exited 1. Wrappers honour `retry`; they must never add
`--replace-harnesses` on their own. Library callers get the same code as `ExportRefusal.refusal`.

CLI results:

- Export: `{ "machineId": "<UUID>", "snapshotDir": "<OUT>/machines/<UUID>" }` on stdout, plus
  `"harnesses": { "<name>": { "found": bool, "problems": [..] } }` for each requested non-pi harness.
  A missing harness is `found: false`, not an error. `problems` are counts only (e.g.
  `claude: ! 2 unreadable lines`, Codex turns skipped for lack of per-turn records).
  A harness whose scan is incomplete (unreadable transcript files, a harness cache that cannot be
  written, a data root or OpenCode database that exists but cannot be reached, an OpenCode database
  that is busy or unreadable) is `failed: "kept"`. So is one that is *not found* while the last
  published snapshot holds data for it (a moved or unmounted root, a wrong `--codex-dir`), with the
  diagnostic `<harness>: not found, but data was published before`; only `--replace-harnesses`
  publishes the empty replacement. A harness never published and not found stays silent. Kept: what this machine
  last published for that harness (events, sessions, quota) is carried into the new snapshot
  unchanged, a diagnostic goes to stderr, and the export still succeeds, so one flaky harness
  cannot stop the pi export or replace good history with a partial scan. With nothing published
  yet there is nothing to carry. If the previous manifest itself is unreadable (or replacement
  was requested over unreadable shards, see below) the harness is
  `failed: "lost"` (diagnostic `<harness>: last published contents unreadable`): it is missing
  from this snapshot, and stderr says so. While the harness is still missing, further unreadable
  manifests do not mark it fresh. A lost harness with no data to carry gets no `lastGoodAt` stamp,
  even if the previous manifest stamped it. A clean scan of a reappearing harness clears its loss
  marker; recovery files stay frozen (the export warns `recovery files retained: run clean-recovery to
  remove those the active snapshot covers`, see `clean-recovery` below). Pi itself still fails closed.
  `consecutiveFailures` counts failed exports of a harness in a row (kept in the outbox's state file,
  reset by a clean one). It never changes the exit code (see below): a caller that wants to warn
  about a harness stuck on carried data reads `failed`, `consecutiveFailures` and, on import,
  `stale`.
  A transcript that vanishes between listing and reading (Claude and Codex prune old ones) is not a
  failure; its cached record stays.
- Import: `{ "imported": N, "retained": N, "problems": [], "importedAt": MS, "stale": [..] }` on
  stdout. `stale` lists `{machineId, harness, lastGoodAt}` for every cached machine harness whose
  `lastGoodAt` is more than 2 days behind its manifest `exportedAt` (data carried through failures);
  each is also a stderr line, and none changes the exit code.
- Restore: `{ "machineId", "snapshotDir", "exportedAt", "restored": [..] }` on stdout, plus `warnings`
  if releasing the export lock failed. Requires `--agent-dir`, `--input SRC` and `--output OUT` (rejecting
  export-only flags). `SRC` may be a sync root (`<SRC>/machines/<UUID>`) or a direct machine snapshot
  directory (`<SRC>`) distinct from the target outbox, holding `manifest.json` and its referenced shards
  (or only `manifest.json` when the shards are already in the outbox, or only the missing/damaged shards
  when `manifest.json` is already in the outbox). Under the outbox's `.export.lock` it validates the
  manifest as this machine's and refuses to replace a readable newer manifest for the same machine,
  even if its shards are damaged. It authenticates all referenced shards within a 128 MiB cumulative
  expansion budget and separately limits the source shard bytes retained for writing to 128 MiB.
  After validating the whole snapshot, it atomically writes missing, damaged, denied or symlinked
  shards first and `manifest.json` last, without pruning or changing outbox bookkeeping. A validation
  failure publishes nothing, but taking the lock may leave a newly created machine directory empty.
- Clean-recovery: `{ "machineId", "snapshotDir", "removed": [..], "failed": [..], "kept": [{ "file", "reason" }] }`
  on stdout, plus `warnings` when an unlink failed or cleanup stopped (see recovery cleanup below), each
  escaped to one line. It exits 0 whatever it kept, except 1 (with no refusal line) when it stopped on a
  `changed` file; a refusal removes nothing, exits 1 and ends stderr with its `pi-stats-refusal` line.
- Exactly one JSON object is emitted. Diagnostics go to stderr.
  Exit contract: an export that published a snapshot exits 0, however many harnesses `failed`
  (kept or lost) and however many times in a row: those are fields of the JSON result, plus a
  stderr line each, for the caller to record as warnings. So is `warnings: ["export state not
  recorded"]`, when the snapshot is out but the outbox's state file could not be written (the next
  export still derives the set from the snapshot). A nonzero exit means nothing was published: an invalid
  command, an incomplete pi scan or unwritable pi cache, an unwritable output, corrupt installation
  state, a refused narrower harness set, a published or recorded `exportedAt` implausibly far ahead (more than
  366 days, or past year 9999), an ordinary export whose next instant falls in a later month than its
  clock, or a readable manifest whose history is not (or a corrupt manifest with no recorded harness
  set). A clock behind that bound within its month is not one: it publishes just after it and exits 0
  with a `warnings` entry. (A harness cache that cannot be written is a failed
  harness, carried, not a nonzero exit.) A partial or corrupt import emits a JSON result and exits
  nonzero, retaining every failed machine's last-good snapshot; one that only finds stale harnesses
  exits 0 and lists them in `stale`.
- A failed export never replaces the previous manifest. Its validated immutable shards may remain
  unpublished. Export writes only its own machine directory; it never edits another machine.

Installation state, never synced:

- `DIR/pi-session-kit/machine.json`: persistent UUID v4 and label, created exclusively and
  atomically on first use. Default label is `Pi machine`, not the hostname. A corrupt identity
  fails rather than silently enrolling another machine. Copying an entire agent dir also copies
  its installation identity: remove `machine.json` on a genuinely new installation before export.
- `DIR/pi-session-kit/stats-cache.json`: local parser cache v2, including file paths and compact
  usage tuples. Version 1 entries for deleted files stay intact; existing files reparse even if
  their mtime/size match. Strong identities are not invented for inaccessible legacy files.
  Failed stat/parse operations count as incomplete history; a failed reparse retains the last-good
  cached record. Invalid cached identities and raw provider/model pairs are discarded. Persisted
  child markers apply only to the matching session ID, surviving user-visible renames.
- `DIR/pi-session-kit/export-state.json`: the installation's secret salt (32 hex). The salt keys the
  quota account discriminators below and never appears in a snapshot; like `machine.json`, it is
  created exclusively and atomically, a corrupt file fails rather than being replaced, and export
  never rewrites it. Older kits kept the outbox bookkeeping below here, installation-wide; an outbox
  without its own state file inherits those legacy fields, then records its own.
- `DIR/pi-session-kit/outboxes/<sha256>.json`: one outbox's bookkeeping, keyed by the SHA-256 of
  the resolved `<OUT>/machines/<UUID>` path and written only under that outbox's export lock (the
  `outboxes/` directory is created 0700, the file is written 0600 through an atomic rename; on POSIX
  an existing `outboxes/`, e.g. one an older kit created 0755, is tightened to 0700, and one that is
  a symlink, not a directory or not owned by this user refuses the export before anything is
  written), so
  two outboxes of one agent dir cannot record stale state over each other's recovery set. The key is
  the lowercase hex SHA-256 of that `realpath`, so aliases of one outbox share a file. The format is
  exactly `{version, harnesses, failures, recoveryPending, recoveryFiles, lostHarnesses,
  historyHarnesses}` with `version: 1` required (no `salt`, no other field): `harnesses` and
  `historyHarnesses` are harness lists or `null`, `failures` maps a harness to a positive count,
  `recoveryPending` is a boolean, `recoveryFiles` a list of shard filenames or `null`, and
  `lostHarnesses` a harness list. Any other shape fails the export. `harnesses` is
  the harness set the last successful export published (`null` until one is recorded), written only
  after the manifest is published. `failures` holds consecutive failed exports per harness.
  `historyHarnesses` records which harnesses published events or quota, not merely enrolled empty tools.
  Recovery metadata is persisted before publishing over unreadable history: `recoveryFiles` freezes
  the filenames present at that failure, while `lostHarnesses` records only unavailable history.
  `recoveryPending` keeps the recovery warning visible; it does NOT disable normal pruning.
  Old boolean-only recovery state captures its protected files once on upgrade; unknown old data
  coverage does not invent lost harnesses. Explicit `--replace-harnesses` publication clears recovery
  metadata. Failure to persist the protected set aborts before replacing the manifest. A corrupt
  file fails the export. Moving the sync checkout changes the key, and deleting the file loses it:
  the outbox then starts from the legacy fields and cannot tell its frozen recovery files from
  superseded generations. So that export prunes nothing it cannot account for: every shard file that
  neither the active manifest nor the inherited fields name is frozen as a recovery file, recovery
  stays pending, and the result warns `no bookkeeping for this outbox: froze N unaccounted shard
  files as recovery files; pass --replace-harnesses to drop them`. To rebind instead, first stop
  and drain every scheduled sync and manual exporter: moving the checkout while an export holds
  `.export.lock` moves the held lock with it, later exports then fail with `EEXIST`, and no export
  ever reclaims a lock by age. Then move the checkout and `outboxes/<old key>.json` (with
  `outboxes/<old key>.published.json`, which keeps the publication watermark) to the new key before
  the next export. Never overwrite an existing `outboxes/<new key>.json` without reconciling
  its `recoveryFiles` with the old one (the overwritten set is unprotected from pruning), and when
  both keys have a valid `.published.json` keep the greater `exportedAt` rather than overwriting a
  newer destination watermark. To accept
  the loss instead, pass `--replace-harnesses`.
  A missing `manifest.json` is a first export only when the outbox has no own bookkeeping and no
  shard files. Otherwise (e.g. the manifest alone was deleted) publishing the scan would replace the
  sealed history and prune the shards holding it, so the export is refused before the salt, the scan
  cache or any bookkeeping is written, keeping every shard: `Published usage manifest is missing
  from "<dir>", but this outbox published before (its bookkeeping or shard files remain); restore
  manifest.json from the sync checkout, or pass --replace-harnesses to publish without that
  history`. To repair it, stage the sync checkout outside the outbox and run
  `pi-stats-export restore --agent-dir DIR --input SRC --output OUT`. A crash between the first
  export's shard writes and its manifest is refused the same way; nothing was published, so
  `--replace-harnesses` loses nothing there.
- `DIR/pi-session-kit/outboxes/<sha256>.published.json`: the outbox's publication watermark, same
  key and directory as its bookkeeping, `{version: 1, exportedAt}` with `exportedAt` a positive
  integer millisecond instant before year 10000 (`0`, or a read or validation failure on the file,
  supplies no bound and leaves the manifest alone to bound `exportedAt`; successful publication still
  requires writing the replacement atomically, so e.g. a directory at its path aborts the export with
  nothing published). Every export writes its own chosen `exportedAt` there (0600, atomic rename)
  under the outbox lock after its refusals and before any shard or manifest write, so that publication
  cannot complete without recording its timestamp first; failing to write it fails the export with
  nothing published, and later exports can follow only the manifest and watermark bounds still readable
  on disk. Tradeoff: a later
  failed shard write or manifest rename leaves that unpublished `exportedAt` recorded and still bounds
  subsequent exports (including the later-month refusal or, if the failed run's clock had jumped more
  than 366 days ahead and was then corrected, `watermark-ahead`, even though `manifest.json` never
  published that timestamp). It bounds the next publication instant with the manifest (see the
  clock-behind rules under "Offline stats and portable snapshots"). It is a separate file because
  older kits refuse any extra bookkeeping field. It never counts as an earlier publication for the
  missing-manifest check above, and older kits neither read nor advance it.

  The far-future and later-month errors suggest deleting the named sidecar only if it is later than
  the intact published manifest, its history is intact, and the manifest on its own would not block
  publication for either clock error. Follow that advice only if
  you know the export that recorded the later timestamp never published: fix the clock, make sure
  no export is running, delete only that sidecar, and retry. An older restored manifest can look the
  same; if viewers saw the later generation, they will reject lower timestamps. If unsure, leave
  the sidecar in place. Never roll back a published manifest.
- `DIR/pi-session-kit/stats-global.json`: one atomically replaced document containing validated
  last-good machine snapshots, last successful import time and coverage problems. Imports do not
  mutate local usage or installation identity. A wholly failed import does not advance the sync
  time; a partial import records valid updates and marks coverage incomplete. The assembled cache
  accepts up to 128 MiB; exceeding that limit fails before replacement and retains its last-good
  bytes. Tests inject final-document byte accounting at the exact limit and one byte over, while
  retaining real import validation and atomic publication.

Snapshot version 3, the only format. Manifest versions 1 and 2 (expanded `.json` shards) are no longer
read or written: a viewer reports such a machine as an incomplete snapshot (dropping only that machine
from its cache), and an exporter refuses an outbox holding one with `manifest-retired-format`; only
`--replace-harnesses` publishes, and it drops that history:

```
machines/<UUID>/manifest.json
machines/<UUID>/<YYYY-MM>-<sha256>.json.gz
```

Manifest exact keys:

- `version`: `3`.
- `machineId`: persistent UUID v4, matching its directory.
- `label`: installation label, maximum 1024 characters. Not a session name.
- `exportedAt`: positive UTC Unix milliseconds. Monotonic per outbox; see
  [Publication clock and watermark](#publication-clock-and-watermark).
  `restore` preserves the backup's `exportedAt`; viewers holding a newer snapshot keep their copy
  until a later export passes it.
- `lastGoodAt`: per harness in the snapshot (`pi`, `claude`, ...), when it was last read
  cleanly: positive, at most `exportedAt`. Equal to `exportedAt` unless the harness failed and its
  previous contents were carried, when it stays at the previous mark (or the previous `exportedAt`
  for a snapshot with none), never later than `exportedAt` even if the previous snapshot's clock ran
  ahead.
- `shards`: unique file references, each exactly `{month, file, sha256, bytes}`. `file` MUST
  equal `<month>-<sha256>.json.gz`. No absolute paths, traversal or arbitrary filenames.

v3 wire keys: `{v, m, t, s, p, d, e, q}`. `v` is `3`; `m`/`t` are machine/month. `s` is a sorted
session identity table (32-byte hashes in canonical base64); `p` is a sorted table of
`[provider, model]` pairs. Metadata rows in `d` are `[sessionIndex, startOffset, duration, child]`,
where `child` is `0` or `1`. Event rows in `e` are
`[sessionIndex, harnessIndex, entryId, offset, modelIndex, input, output, cacheRead, cacheWrite, cost]`.
A shard holding lineage (an event with a numeric `origin`, a retired row or an occupancy record) is
wire version 4 inside the v3 manifest: keys `{v, m, t, s, p, d, e, q, x}` plus `o` when occupants are
recorded, `v` is `4`, each event row gains an eleventh element, `origin` (a nonnegative integer for a
legacy pi row, else `null`), and `x` lists retired rows as the ten event elements, then the successor's
fingerprint in canonical base64 and the reason code `1` (`revised`), sorted like events. `o` lists the
occupancy record, rows `[sessionIndex, origin, fingerprint]` (the fingerprint in canonical base64),
sorted by session, origin, then fingerprint; it is omitted when empty, and a version 4 shard without it
(published before occupancy was recorded) is still valid but proves nothing about occupancy. A shard
without lineage stays version 3, byte-identical to older kits. Older kits reject a version 4 shard as invalid and keep their last-good machine snapshot until
they update. The manifest version is unchanged, and so are shard file names: the `sync`
subcommand (`src/stats/sync.ts`) checks only the manifest version (1-3), the
`<month>-<sha256>.json.gz` name, size and digest, never a shard body, so by reading it passes a
version 4 shard as is; no test here covers that.
Offsets are milliseconds from the UTC month start; `harnessIndex` indexes
`["pi", "claude", "codex", "opencode"]`. `entryId` is canonical base64 of the first 12 bytes of
the full entry hash, or `null`. Export and deduplication refuse collisions between known full
identities rather than merging them. Cross-version matching uses that same 96-bit prefix plus
attribution, timestamp and counters; legacy entry hashes remain unchanged on disk.
`q` contains the quota objects below. Metadata sorts by identity; events sort by timestamp then
fingerprint, using UTF-16 code-unit order, never locale collation. The model table sorts by the
canonical JSON serialization of each `[provider, model]` pair, also in UTF-16 code-unit order.
The independent Python packed contract uses the same key. All other identity fields are
reconstructed, not repeated per event.

The canonical compact JSON is compressed with gzip level 9 and zero mtime. Digests and `bytes`
cover the compressed bytes. Imports reject noncanonical compact JSON, invalid indexes/rows and
expanded JSON above 128 MiB, in addition to the 128 MiB regular-file bound. A machine transaction
also has a cumulative 128 MiB decompressed-JSON budget: each shard is charged before another is
accumulated, including when reading a producer's previous generation. They accept equivalent
gzip streams from other zlib builds without recompression. The expanded cache still uses
`{version, machineId, month, events, sessions, quota}` (plus `retired` and `occupancy` for lineage) and
strict validation below; cached machines also retain a `wire` array of base64 producer bytes,
authenticated against the manifest and checked against the expanded projection on every read, so cache
validation is compression-version independent. This local viewer
cache stores both the expanded projection and base64 wire bytes, so it is larger than the published
gzip files; its separate assembled 128 MiB bound and last-good replacement rule still apply.

Shards are published first, manifest last. After publication the serialized exporter removes
unreferenced shard files from its own machine outbox. Readers racing pruning retain their last-good
machine snapshot and retry next sync. Valid content-addressed files are never rewritten; corrupt
bytes at an existing filename are repaired through an atomic rename. A readable manifest whose
shards are missing, corrupt or inconsistent with each other is kept: export fails before writing,
naming every unreadable shard file (`Published usage history is unreadable (...)`), because
publishing the scan alone would evict the intact archived months from the active snapshot. Restore
the files with `pi-stats-export restore --agent-dir DIR --input SRC --output OUT` from a sync
checkout staged outside the outbox, then export again. Or pass `--replace-harnesses` to publish
without that history. Authenticated shards that together exceed the 128 MiB expanded machine budget
are not damage: that export fails with `Published usage history exceeds the 128 MiB expanded machine
budget (from <file>)`, where restoring files will not help, and only `--replace-harnesses` publishes
(damaged files are reported first). An unreadable manifest cannot name its history; that read failure freezes the
then-present recovery filenames before publication. Only that set is protected: later superseded
active-month generations still prune normally, even while recovery remains pending. A genuinely
new read failure can extend the protected set; ordinary exports cannot. Recovery copies therefore
survive repeated exports without reintroducing full-month accumulation after one transient failure.
Only recorded lost harnesses stay lost; an enrolled tool that never had data remains non-failed
and fresh. Recover or back up the frozen files before accepting replacement with
`--replace-harnesses`. Cleanup continues per file with safe errno counts; post-publication errors
warn without skipping export-state bookkeeping.

Frozen recovery files are never pruned by an export, so repeated read failures or bookkeeping losses
can accumulate superseded generations. `clean-recovery` is the explicit, recovery-only way to drop
the redundant ones; no export runs it, so a scheduled sync never does. It requires `--agent-dir`
(it never falls back to the default installation). A missing outbox is refused
(`recovery-outbox-missing`); one that cannot be inspected (e.g. `EACCES`) surfaces that error
unchanged and uncoded. It takes the outbox's export
lock (contention fails exactly like an export) and refuses, removing nothing, unless the active
manifest is this machine's v3 manifest and every shard it references authenticates, the outbox has
its own bookkeeping with a captured `recoveryFiles` set, and `lostHarnesses` is empty (a lost
harness's history may live only in frozen files); those refusals are coded `recovery-snapshot-unverified`,
`recovery-set-unrecorded` and `recovery-harness-lost` (see the refusal protocol above), while transient
I/O reading the active snapshot surfaces uncoded. Then a frozen file is removed only when the active
manifest does not reference it, it is a regular `.json.gz` file whose bytes match the SHA-256 in its
name and decode as this machine's shard of its month, and the active snapshot already holds every
row of it: each event by identity and every value but lineage metadata (a frozen row without `origin`
is covered by the same row published with one, and the reverse), or a frozen counted row the active
snapshot has since retired (held there as a recorded replacement), or, for an identified call (one with
an `entryId`), the active snapshot's row of the same recorded identity (harness, session and entry) with
other counters: the corrected successor under the export's own correction rule, so a generation holding
only the pre-correction form of a streaming call is covered
([#1318](https://github.com/nredd/pi-harness/issues/1318)). A frozen legacy row (no `entryId`) is covered
only by itself or a recorded retirement, never by inference from its counters: when equivalence cannot
be proven from recorded data the file stays frozen. Each frozen occupant must also appear in the active
occupancy record: an event alone cannot preserve its position evidence. Each frozen retired row by an identical active retired row, each session
within the merged active session's span and child marker, and each quota reading by an at least as
fresh reading of the same window that resets no earlier (the reading `mergeQuota` would pick
anyway). Everything else stays frozen and is listed in `kept` with a reason: `active`, `missing`,
`unreadable` (including a symlink, never followed, and a leftover of a retired format such as an expanded
`.json` shard, which is never compared) or `not covered`. Every candidate stays in `recoveryFiles` until its unlink succeeds (or
finds it already absent); the set shrinks once, after the unlinks, and `recoveryPending` clears once
it is empty. So a crash or a failed bookkeeping write (warned as `recovery set not updated: removed
files stay listed as missing (harmless)`) leaves only stale names of absent files, which exports
ignore and later cleanups keep as `missing` (so `recoveryPending` stays set), never an unprotected
frozen file. `removed` lists files
now gone (unlinked or already absent); `failed` lists files whose unlink failed (warned as
`redundant recovery file removal failed (they stay protected): <errno counts>`), still on disk and
still protected. Right before each unlink the active manifest is authenticated again, then reread
after that shard pass, and the candidate is authenticated again (regular file, bytes matching its
name); on any change cleanup stops, lists that file and the rest in `kept` as `changed` (still
protected), warns `recovery cleanup stopped: the active manifest changed; N redundant files left in
place` and exits 1 with no refusal code (any error during the recheck counts as a change). Stage any
git checkout or backup copy outside the outbox and run `pi-stats-export restore` (`restoreSnapshot`).
Locked restore needs no quiescence. Do not run a raw checkout or manual copy into the outbox alongside
`clean-recovery`: those writes bypass the lock and can still lose a frozen shard they reference if
they land between the recheck and `unlink`. Coverage is judged against
the active snapshot as it is now: once removed, those rows are as protected as any other published
history, no more. Shard files outside the frozen set are left to export pruning.

The active UTC month replaces its previous generation. Past-month files stay immutable for
append-only late events, session-end extensions and quota observations. A corrected identified
call (same harness/session/entry identity, different timestamp/counters) or changed session start/child
attribution retires the affected months' references and regenerates those months from the clean
scan instead, so partial streaming rows cannot remain beside their final counters. Cross-month
corrections regenerate both affected months. Only the superseded rows are dropped: every other event,
every distinct session end and every quota reading the retired shards held that the scan does not reproduce
exactly (calls and sessions archived only in published history, earlier and later session ends, quota
readings) is carried into delta shards of the regenerated month. Each distinct sealed end of a session
whose start or child attribution was corrected is carried under the corrected attribution, in the
corrected start month, unless it is before the corrected start (the scan's own end dominates it) or in
the active month (rebuilt from the scan, so a deleted call there takes its end with it). The corrected
session is then floored at its latest sealed call still published under it, wherever its old metadata
lived, so it never ends before its own archived call. A sealed call whose unchanged entry moved to another
session and is republished under it in a regenerated month floors only that session. Past 32 shards the carries are packed
losslessly into the fresh shard and as few more as validation allows (never compacted away); if the month
still needs more than 32 shards (e.g. 33 readings of one quota window) the export is refused before anything
is published, leaving the previous manifest and shards intact, and `--replace-harnesses` is the explicit
way through. Entry identities shared by distinct sessions are not
revisions of one another. Legacy events without an `entryId` are matched by row lineage, below;
without lineage a corrected counter or timestamp still appends beside the old row in a sealed month.
Old file bytes are not changed, only superseded.

Row lineage (decision record, [#1033](https://github.com/nredd/pi-harness/issues/1033)): a legacy pi
row has no entry identity, so a corrected counter or timestamp is a new fingerprint. Count balancing
cannot tell a correction from a lost call plus a new one and can silently drop published history, so
it is not used. Instead each legacy row carries its `origin`: its position among its transcript's
counted calls, which an append-only transcript keeps across a correction. A position two scanned
transcripts of one session share is published as `null`, never guessed.

The occupancy record (`occupancy`, wire key `o`) is what makes that provable: at every publication each
shard records, for the month of the row, every legacy row the scan observed at a `(session, origin)`
position as `(session, origin, fingerprint)`, counted or not, for every session that counts a legacy row or
already published one (a session that never published a legacy row and whose rows dedup discarded whole, such
as a fork copy, records nothing). That includes copies a cross-session
fingerprint dedup discarded before the snapshot was built (e.g. when an identified copy of the call sits in
another session), which are otherwise invisible to a later export. The previous generation alone then
proves who ever occupied a position, with no inference from the current scan. The record is only ever
added to: sealed months gain it in delta shards, and the active month, which is rebuilt from the scan,
keeps what its previous generation recorded. A snapshot published before the record existed has none,
so it is evidence unavailable: nothing retires on it until the rows are observed again by an export
with this kit. The first export after the upgrade adds one
delta shard per sealed month holding legacy rows. The record counts against the 128 MiB expanded machine budget like any shard; when a scan with it does not
fit, the export is refused with `history-over-budget` rather than publishing less evidence. Archive old
sessions outside the scan, then remove `<agent-dir>/pi-session-kit/stats-cache.json` so the next scan
rebuilds the cache. Archived and deleted sessions then stop counting locally; rows already published remain
protected by the lineage rules below unless history is explicitly replaced. Use `--replace-harnesses` to
publish without retained history, or archive sessions and rebuild the cache before retrying a replacement
that itself exceeds the budget. Cost: retirement needs that history, so it is rarer
than before while evidence is missing or a position was ever contested, and the correction then
over-counts as before lineage. On export a sealed row with an origin is retired only when all of these
hold, else it stays counted:

- the scan no longer holds the row's fingerprint
- the scan still holds another row from a month sealed by the previous manifest or from its active UTC
  month, under that session (a fork copy in another session does not count) and at its published origin
  (the anchor). Rows in future months of that manifest cannot anchor, even after a rollover
- the previous publication's persisted occupancy proves the positions: the anchor is the sole live
  occupant of its own origin and the lost row the sole live occupant of its own, each with its own
  occupancy record, and no position of that session records a second live occupant. Any published legacy
  row of the session with an unknown origin vetoes it too. A retired row was superseded at its position,
  so it no longer counts as an occupant only at its uniquely recorded position in the same session. If the
  retired fingerprint appears at multiple positions in that session, all remain live. Without proof both copies stay counted: an over-count as before
  lineage, never a deletion. Append-only transcript positions remain an assumption, not proof against
  every possible replacement transcript
- the scan holds a legacy row at that origin of that session (one a position shared by two transcripts
  never gets), in the same UTC month, under the same provider and model
- that successor is not published at all yet (counted or retired)
- one-to-one: no other lost row names that same successor. A contested successor retires none of
  them; they stay counted, and validation rejects two retired rows naming one successor

A retired row is never deleted: its shard is rewritten with the row moved from `events` to `retired`,
naming its `successor` and `reason` (`revised`), and the successor is published beside it. A retired
row survives every later export, lossless packing past 32 shards and month regeneration; a scanned row
identical to a retired one is not counted again. A legacy row gets no origin when its fingerprint
occurs more than once in its session or more than one transcript occupies its position, even if the
scan deduplicates those calls. Legacy rows sealed before lineage gain an origin only after a previous
export recorded the same row at its unique current scanned origin. The first export records occupancy
without rewriting the row; a later export can backfill it. This proves continuity only since occupancy
was recorded, never where the row occurred before recording. Backfill applies only to version 3 shards;
version 4 rows with a null origin remain unknown, including rows in a shard rewritten by a partial backfill.
Changed or ambiguous rows remain counted without an origin. Lineage relies on
append-only transcripts: a
rewritten transcript that puts a new call at a published call's origin, same month and model, retires
the old row (kept in `retired`, so the double count turns into a recorded replacement, never a loss).
`--replace-harnesses` rebuilds from the scan and drops retired rows with the rest of the history.
Sealed event prices are not retroactively repriced. Explicit `--replace-harnesses` starts a new generation.

### Publication clock and watermark

Every manifest seals exactly the months before its `exportedAt` month; that is the only record of what
was sealed. The wall clock is read once, before the published manifest is read; the export publishes at
`max(now, floor(bound) + 1)` against the publication bound below, so viewers holding a recorded snapshot
import it as newer. A clock behind that bound within the same UTC month (e.g. a small rollback) therefore still
publishes and exits 0, strictly after it, and nothing sealed reopens. The export warns `clock is behind
the last published export (<now> < <published>); published at <exportedAt> instead` (kept verbatim when
the recorded watermark supplies `<published>`, including after a failed publication); exporting twice
within one millisecond advances by 1 ms without a warning. Until the clock passes it, `exportedAt` stays
ahead of the wall clock and viewers flag the snapshot as a future clock. Quota expiry and harness reads
still use the wall clock.

An ordinary export whose next instant falls in a later month than its clock (the published export is
in a later month, or ends the clock's month) is refused with no cache or publication writes (the
refusal runs under the outbox's `.export.lock` directory, which is released afterwards on a best-effort
basis): `Clock
(<now>) is in an earlier month than the next export after the last published one (<published>);
publishing would seal months this clock has not left. Fix the clock or wait until <YYYY-MM>, or pass
--replace-harnesses to publish without published history absent from this scan`. When the sidecar is
later than the manifest, the error says `recorded bound` instead of `last published one`. There is no
refusal code: it clears with time, so wrappers retry it. Publishing would seal
the clock's own month (and any between) while it is still in it, so later deletions and corrections
there could never apply, and the next export could not tell those months from ones a clock-ahead
export sealed. Waiting keeps all history. `--replace-harnesses` publishes just after the published
export (viewers import it) and drops sealed history absent from the scan; until the clock reaches that
month, each export needs it again. The bound is the later of the readable manifest's `exportedAt`
(including a manifest whose shards are unreadable) and the outbox's recorded watermark
(`outboxes/<sha256>.published.json`, above), which every export writes before publishing anything. So
an export over a corrupt manifest, under `--replace-harnesses` over a denied or missing one, or over a
restored older manifest still publishes strictly after every timestamp the watermark actually recorded,
and viewers holding that recorded snapshot import it. Older kits neither read nor advance the file:
while `manifest.json` stays readable at an older kit's later `B`, the max still follows `B`, but if an
older kit published `B` after the file recorded `A` and `manifest.json` is then corrupt, denied or
missing under `--replace-harnesses`, or restored to an instant before `B`, the new export is bounded
only by the later of `A` and that restored manifest (still before `B`); while this clock is behind `B`
it can publish before `B`, viewers holding `B` reject it (`Older machine snapshot`, reported as
`Incomplete snapshot <machine id>`) until an export passes `B`, and because `A` is a valid recorded
watermark the unbounded warning below does not fire (silent mixed-version gap). Only with neither (the watermark deleted, unreadable, invalid or `0`, the checkout
moved and so rekeyed without rebinding, or every earlier publication came from an older kit that
recorded none) does the export use the wall clock rather than guess a watermark. An ordinary
export over a corrupt manifest (when a recorded harness set survives; with no own or inherited
`harnesses` set either, an ordinary export refuses `harness-set-unknown`), and a `--replace-harnesses`
export over a corrupt, denied or missing one
(missing while this outbox's bookkeeping or shard files remain), then still publishes and exits 0 but warns
`no readable published manifest bounds this export (<manifest.json unreadable|EACCES on
manifest.json|manifest.json missing>); published at <exportedAt> by this clock, so viewers holding a
later snapshot of this machine keep it until this clock passes it`. An ordinary export over a denied or
missing manifest still refuses (`history-unreadable`, `manifest-missing`), watermark or not; a denied
shard is retryable I/O that fails the export, not an unbounded one. The unbounded publication itself is
complete (a viewer holding
nothing of this machine imports it), but a viewer holding a later snapshot rejects its older `exportedAt`
and reports it as `Incomplete snapshot <machine id>` until this clock passes the lost watermark, which
nothing here can detect. Restoring `manifest.json` from the sync checkout, or moving
`outboxes/<old key>.published.json` along with the bookkeeping when the checkout moves (keeping the
greater valid watermark when the destination key already has one), before exporting keeps the recorded
bound. The warning fires once: the wall-clock publication records a new manifest
and watermark that bound later exports, and the lost watermark is forgotten, so a wrapper that ignores
warnings never notices. The
same applies to a far-future clock, which predates this warning: with no manifest or watermark the
later-month and 366-day refusals have nothing to compare, so that instant is published with exit 0
and every later honest export is bounded by it (and refused as `watermark-ahead` while it is more
than 366 days ahead). A first export (no manifest and nothing left of an earlier one) does not warn.

A watermark (manifest or recorded) more than 366 days ahead of the wall clock, or one leaving no instant
before year 10000 (where `YYYY-MM` months stop sorting after sealed ones), is refused first, before the damaged-history
check and with no cache or publication writes (under the outbox lock, like the later-month refusal),
replacement included: `Published usage manifest
exportedAt (<published>) is more than 366 days ahead of this clock (<now>) or leaves no instant before
year 10000 to publish after it ("<dir>/manifest.json"); there is no supported in-place repair
(https://github.com/nredd/pi-harness/issues/1327): back up this outbox and publish into a fresh one.
--replace-harnesses does not bypass this` (refusal code `watermark-ahead`); when the recorded watermark is
the later one, the message starts `Recorded usage publication watermark exportedAt` and names
`outboxes/<sha256>.published.json` instead of the manifest. Follow the sidecar guidance above only
for a known never-published export. A far-future date in a published manifest has no supported in-place
repair ([#1327](https://github.com/nredd/pi-harness/issues/1327)). Do not lower or remove a published
`exportedAt`: that can lose history, invalidate the manifest, and cause viewers to reject the lower timestamp.

New exports cap each sealed v3 month at 32 manifest references. When a late update would exceed
that limit, or an older manifest already exceeds it, the exporter keeps the first shard byte-for-byte
and repacks later shards and any new delta losslessly when that fits within 32 shards. Only when it does
not does it compact them: that keeps archived calls and the maximum session end even after transcripts
leave the scan, but drops lower session ends and quota readings that can never win, including ones a
regeneration preserved. The viewer orders equal-time imported calls within a session
by event ID regardless of shard boundaries. Compaction keeps quota readings that can win as windows
reset, using separate shards for readings of the same key. Base readings participate without
occupying any delta slots. The combined reader orders quota by the serialized
`[provider, limitId, window, account]` key in UTF-16 code-unit order, independent of manifest order.
If the quota history cannot fit the cap
or the candidate exceeds the reader's cumulative expansion budget, including one generated shard
above 128 MiB expanded on its own (`Machine snapshot exceeds 128 MiB expanded`), export fails without publishing or pruning. No format change is required; readers still accept older, larger manifests.

The manifest switches to the new references before obsolete files are pruned. Write errors before
manifest publication leave the previous manifest and its shards readable; frozen recovery copies
stay protected. Rename provides atomic visibility, not power-loss durability: files and directories
are not fsynced. Usage data stays local; compaction does not enable remote sharing.

Event exact keys:

- `id`: SHA-256 event fingerprint.
- `harness`: `pi`, `claude`, `codex` or `opencode`.
- `entryId`: SHA-256 of `entry:<preserved assistant entry ID>` (first 24 hex characters), or `null` for legacy records.
- `sessionId`: opaque session ID.
- `ms`: original positive UTC Unix milliseconds, in the shard's UTC month.
- `provider`, `model`: raw physical attribution, each nonempty and at most 1024 characters.
- `input`, `output`, `cacheRead`, `cacheWrite`: nonnegative safe integers, not all zero.
- `cost`: finite nonnegative recorded notional cost, or `null` when the harness records none
  (Claude, Codex). `null` is not 0: totals treat it as 0, but it is not a recorded price.
- `origin` (lineage shards only, always present there): a legacy pi row's transcript origin, or `null`.

Lineage shards also hold `retired`: retired legacy pi rows with the event keys above (no `origin`) plus
`successor` (the fingerprint that replaced it, counted or itself retired) and `reason` (`revised`).
Retired rows are never counted; a fingerprint is counted or retired, never both, at most once per machine.

The identified fingerprint is SHA-256 of the JSON array
`[harness, entryId, ms, provider, model, input, output, cacheRead, cacheWrite]`. The harness is also part of
the dedup key, so a pi row and a Codex row with equal counts never merge.
Notional price changes do not create new events. Different entry IDs survive equal usage. Copied entries across forks/machines count once. Legacy
fingerprinting and matching use `[provider, model, ms, input, output, cacheRead, cacheWrite]`,
intentionally without cost to preserve the old tuple rule; identified counterparts supersede
legacy duplicates.

Quota observation exact keys (stored in the UTC month of `observedAt`):
`{harness, provider, limitId, window, usedPercent, resetAt, durationMs, observedAt, planType, account}`.
`harness` is the observer, `provider` the router provider name (Codex: `openai-codex`), `window`
`5h`, `7d` or `<seconds>s`, times are epoch ms, `planType` is a string or `null`. No account email,
ID or credits. `account` is `""` or a SHA-256 of `<salt>`, the harness and the harness's own account
ID, computed locally (Codex `creator_account_id`); the ID is never stored and the salt never leaves
the machine. Where a harness exposes no account ID (Claude, or a Codex rollout without one) the
value is `""` and the reading assumes a single account for that harness: two such accounts would
merge. Because the salt is per installation, the same account seen on two machines carries two
discriminators and shows as two readings, not one. A snapshot reports each
`(provider, limitId, window, account)` once.
Across machines and harnesses a reading that has not yet reset beats one whose `resetAt` has passed,
then the freshest `observedAt` wins (ties break deterministically) and the observer is kept;
readings are never summed. An expired reading is kept only when nothing live exists, for display
as `reset, no newer reading`; it never beats a live one however fresh its clock. `loadCombined`
returns the merged `quota`, evaluated at its `now` argument.

Compatibility: only v3 manifests are read. A machine still publishing v1 or v2 (expanded `.json`
shards) imports as an incomplete snapshot: its retired-format copy in the viewer cache is dropped and the machine
shows as incomplete until it exports again with this kit. An exporter whose outbox holds a v1 or v2 manifest refuses with `manifest-retired-format` and
publishes nothing; `--replace-harnesses` publishes a fresh generation and drops that history. There is no
migration. `exportedAt` ordering and atomic last-good imports are unchanged. Update viewers before producers:
older kits cannot read v3 manifests, nor version 4 lineage shards (only producers with legacy
rows publish them). Every producer writing to one outbox must be upgraded together, before any
producer with legacy rows publishes version 4: an older v3-only exporter treats the manifest as
unreadable and republishes from its scan, so sealed months and retired rows drop out of the active
manifest and survive only as frozen recovery files. Update viewers, every producer and every kit that runs `sync` together.

An encoding-only sample from one installation's three months measured 58,607,359 bytes for the
same events re-encoded as one expanded generation (a format since removed) versus 5,091,659 v3 gzip bytes (11.51x). It is not a
bloated-tree or Git-history comparison. The complete read-only measurement script and captured
aggregate output are [here](https://github.com/nredd/pi-harness/pull/1036#issuecomment-6977251237).

Removing superseded files bounds the published tree, not Git history. Owner-run history replacement:
- Stop every writer; create and verify an offline bundle (`git bundle create "$BACKUP" --all`,
  `git bundle verify "$BACKUP"`).
- In a separate staging clone, make a signed orphan root containing exactly each machine's manifest
  and its referenced shards, with no symlinks or extra generations.
- Import old and staged trees into disposable viewers with the verified standalone exporter.
  Require no problems, the expected machine count and deep equality of their cached `machines`
  objects; top-level import timestamps may differ. Run `git fsck --full` on staging.
- The owner alone approves replacement of remote history. Verify its HEAD equals the approved root;
  fresh-clone and repeat validation for every writer before scheduling resumes. Keep the backup.

Neither the exporter nor the sync helper automates history replacement or force-pushing.

Session exact keys: `{id, startMs, endMs, child}`. Header IDs hash as `session:<header ID>`;
unidentified legacy sessions use a local path hash and therefore cannot always be matched across
machines. Session metadata is independent of event dedup, lives in the start timestamp's UTC
month, and merges time bounds by ID through the same helper for local and imported histories.
Children retain usage but do not contribute to session count.
Only sessions owning a retained event count. The oldest session owns copied events, independent
of machine read order. Every exported event references session metadata.

No message content, tool arguments/results, paths, session names, environment, credentials or
source objects are exported. Explicit projections, not object spreads, enforce the allowlist.
Raw attribution is retained to avoid display-sanitization collisions. Schema validators reject
unknown fields, unsupported versions, duplicate IDs, invalid counters/time/months, excluded test
providers, identity/digest/byte-size mismatches, symlink files and missing session metadata.

Import validates a whole machine before replacement, retaining last-good data for bad, missing
or older snapshots. Other valid machines still advance. Only the final validated global document
is atomically renamed, so `/stats` sees either the old or new complete cache, never a mixed import.
Producer updates are invisible until the producer exports AND the viewer imports. Coverage counts
known machines, not undiscovered installations; it is not proof that every machine has synced.

`/stats` freshly scans local sessions and combines them with this cache without network access.
`loadCombined` keeps every imported event's `harness` label. Passing
`{ harnesses: [...] }` also scans this machine's Claude, Codex and OpenCode data (the `/stats`
command does; the library default reads none, and an explicit `agentDir` without `homeDir` is an
isolated root that reads none either). Local scans are deduplicated against imported events by the
same fingerprint, their quota merges with imported quota (`Combined.quota`, freshest per window and
account), and their count-only diagnostics land in `Combined.harnessProblems`. A null cost stays
`null`: `/stats` shows `unpriced`, and a total over mixed calls reads `$X + N unpriced`.
`Coverage.sources[].harnesses` holds per-harness status: locally `found` (false is "not
installed"), `lastEventMs` and `problems`; for imported machines `lastGoodAt`, `lastEventMs` and
`stale` (see `STALE_AFTER_MS`).
Its header labels cached coverage, **viewer last import**, local-only/never-imported state and
incomplete coverage. Tab/Shift-Tab cycles Overview, Models and **Machines**. Machines lists each
known installation's label plus full opaque UUID (default labels may repeat), fresh local scan
status, and each remote producer's **exported-at** UTC instant and age at opening. Use j/k or
arrows to scroll; narrow panes wrap details. Print/JSON output includes the same provenance;
empty histories include it in the notification. Range/model filters do not filter provenance.

The viewer import clock is NOT producer freshness: importing a ten-day-old export today still
shows a ten-day producer age. Future export clocks say `future; clock skew`, never fresh.
Absent/invalid display timestamps say `unknown`. An invalid manifest fails validation and
retains last-good data; rejected known UUIDs without last-good data show unknown export time.
Missing/rejected sources with retained data say `Incomplete import; retained last-good snapshot`.
Unreadable caches report incomplete
coverage, not invented machine identities. Only known sources are listed; this cannot discover
machines that have never supplied a snapshot. No freshness threshold implies fleet completeness.

Labels come only from the existing local `machine.json`, never automatic hostname/environment
collection. Keep custom labels non-sensitive: they are exported. No schema or sync cadence changes.
Future calls are ignored in display totals, not removed from durable history. Statistics
are not subscription quota measurements or router inputs.

Harness readers (#367; exported by the CLI above and shown in `/stats`):

`src/stats/harness/` reads Claude Code, Codex CLI and OpenCode usage into the same `Call` model as
pi (`Call.harness`: `pi | claude | codex | opencode`). Roots: `CLAUDE_CONFIG_DIR` or `~/.claude`;
`CODEX_HOME` or `~/.codex`; `OPENCODE_DB`, else `$XDG_DATA_HOME/opencode/opencode.db`. Local file
reads only. A missing root is silent ("not installed"). Parsed files are cached in
`DIR/pi-session-kit/stats-harness-cache.json` by size and mtime, history for deleted files kept. A record that counted
unreadable lines is re-read on every scan until it parses clean; a deleted file's record keeps its count.
That local, never-synced file is keyed by absolute transcript path (so Claude's cwd-encoded project
directory names live there as keys); its values and every reader result carry no paths. It also
records a hash of the installation salt (never the salt). When that changes, usage records are kept
(a pruned transcript's history exists nowhere else) but quota is dropped and every record is marked
for re-parse, so quota for files that still exist is re-derived under the new salt on the next scan.

Purging a harness: history for transcripts a tool has since pruned lives only in this cache and in
the published snapshots. To drop a harness on purpose, export without it using
`--replace-harnesses`; to also forget what the cache remembers of deleted files, delete
`stats-harness-cache.json` (existing files re-parse; pruned history is gone for good).

- Claude: `projects/**/*.jsonl` including `subagents/`. One response is written once per content
  block, so rows collapse by `(message.id, requestId)`, keeping the largest output count.
  Subagent files and sidechain rows count toward tokens, not Sessions. Cost `null`.
  The optional `<Claude config root>/rate-limits.json` capture is read on every scan, outside the
  transcript cache. Root selection is unchanged: explicit `--claude-dir`/`roots.claude`, then
  `CLAUDE_CONFIG_DIR`, then the injected home or native `~/.claude` (an injected home ignores
  process environment). Contract: `{observed_at:<epoch seconds>,rate_limits:{five_hour?:
  {used_percentage,resets_at},seven_day?:{used_percentage,resets_at}}}`. Observation time must be
  finite, positive and not in the future; percentages finite 0..100; resets positive safe-integer
  epoch seconds within the canonical snapshot timestamp bound (8,640,000,000,000 seconds). Only these named windows become
  canonical `anthropic` quota (`5h`/`7d`, account `""`, plan `null`), never arbitrary fields or IDs.
  Missing, unreadable, malformed, non-file or over-64-KiB captures silently contribute no quota;
  invalid/absent windows are unknown, not zero. They never fail a transcript scan or replace its
  history. Partial captures do not retain a previous sibling; expired readings follow the reset
  display policy above, not old usage as current. Only snapshot v3 is imported; see Compatibility above.
  Source reader integration is #963; capture producer nredd/dotfiles#144 is merged. The reader must
  still be published and the producer configured before an installed exporter/viewer can consume
  captures. Merging capture alone never enabled this reader. This change does not publish, activate
  or bump pins.
- Codex: `sessions/` and `archived_sessions/` rollouts. `token_usage_record` rows are joined to
  `turn_context.model` by turn. `input` is `input_tokens` minus the cached and cache-write subsets.
  Turns without per-turn records (older Codex, including old turns of a resumed rollout) are
  skipped with a count-only diagnostic, never approximated.
  `rate_limits` from `token_count` rows become quota observations (provider `openai-codex`),
  freshest per `(limitId, window, account, resetAt)` per rollout, so a newer already-reset reading
  never hides an older live one. No account dimension on usage; quota carries the salted `account`.
- OpenCode: a read-only `node:sqlite` read in keyset pages of 2000 rows, yielding to the event loop
  between pages, cached per session in the harness cache under a stamp of the database plus its
  `-wal` (summed size, newest mtime): an unchanged database is never reopened, a changed one is
  re-read in full (`/stats` shows `reading opencode, N rows` in its loading status). The
  open is `immutable=1` only when the WAL is checkpointed and absent (so a read never creates
  `-shm`/`-wal` and pending WAL rows are always visible); 2s busy timeout, then a generic "database
  busy" diagnostic. The query projects only counters, IDs, timestamps and model names. `reasoning` tokens count as output. The
  schema follows third-party readers; a mismatch or missing `node:sqlite` is a diagnostic.
- Entry IDs hash `<harness>:<native id>`, session IDs `<harness>-session:<native id>`. Only counts,
  timestamps, raw provider/model names, Codex quota labels (`limit_id`, `plan_type`, percentages,
  reset times) and hashes are projected: no text, tool arguments, cwd,
  titles, directory names, account IDs or credentials. `history.jsonl`, `auth.json`, credential
  files and Codex SQLite databases are never opened. Diagnostics are counts only.
- Cost is `null` for Claude and Codex; OpenCode's recorded cost is kept, `null` when
  absent. The harness cache is version 4: older caches (cost 0, quota without `account`) are dropped and
  re-parsed.

Current-rate API-equivalent value:

- `Recorded cost` is the saved observation: never overwritten, never a current-rate fallback, not
  subscription spend. Transcripts, snapshots, event IDs, dedup and deleted-file history are unchanged.
- `/stats` also estimates each retained physical event with the package-local `estimateTokenCost`
  (`src/stats/estimate.ts`, a port of the fork's estimator; stock `@earendil-works/pi-ai` exports none),
  over already-loaded models only (no catalogue refresh, auth or network).
  Context tiers apply per event before summing.
- Overview and Models show the range/filter estimate and priced/unpriced event and token coverage;
  print mode adds a per-model column. Machines adds source, checked date, units, conditions and
  unpriced reasons. A partial sum reads `priced subset only`; no priced events reads `unknown`, never
  $0. Verified free events price at zero.
- Lookups are exact provider/model identities with assessed rates; aliases are never guessed. Unavailable
  models, non-token charges and unassessed rates stay unpriced. Stock pi-ai catalog rows carry no
  `cost.assessment`, so `src/stats/price-table.ts` supplies one for exactly the identities verified on
  2026-12-13 against first-party pages (OpenAI API pricing; Anthropic pricing, models overview and
  deprecations; Gemini Developer API pricing; Cerebras inference docs). A model that already carries its
  own assessment, e.g. a custom `models.json` entry, is never overridden. Custom `baseUrl` proxies are not
  distinguished, so a proxied listed id is priced at the first-party list rate.
- Assessments expire: a `checkedAt` that is not a real date, or older than 90 days at the evaluation date,
  is unpriced. Refresh the table and `PRICE_TABLE_CHECKED_AT` from the official pages to extend it.
- Deliberately unpriced (unknown, not guessed): `openai-codex` (API equivalence unverified),
  `amazon-bedrock`, xAI (long-context threshold unpublished), OpenAI ids absent from the current page,
  Google models whose audio rate differs from text, and OpenRouter / Vercel AI Gateway rows (owner-approved
  omissions, #1715). The fork's
  archived gateway feed data is third-party and the fork's MIT license covers its code, not that data, so
  it is not ported.
- It is list-price value, not request-date billing or an invoice. Bedrock uses published Standard,
  global cross-region, US East (N. Virginia) USD per million tokens as a baseline, not actual routing.
- Snapshots do not keep cache-write lifetime, service mode, region or provenance, so a write with
  unknown TTL stays unpriced. Classifier/image calls reported inside tool results are not counted.
- The exporter/importer carries recorded values only; no snapshot migration.
- `tests/stats/pricing-core.test.ts` and `tests/stats/estimate.test.ts` run in the normal suite against the real
  package-local estimator.

Harness API:

- `src/stats/library.ts` is a Pi-independent barrel for parser, aggregation and snapshot APIs.
- `parseSession`, `flatten`, `dedupCalls`, `hourlySeries`, `makeSnapshot`, `validateManifest`,
  `validateShard`, `validateSnapshot`, `exportStats`, `importStats`, `restoreSnapshot`,
  `cleanRecovery`, `loadCombined`, `coverageLabel`.
- `hourlySeries(calls, "5h" | "24h", now, keyOf?)` is deterministic, zero-filled, filters exact
  rolling boundaries and labels partial edges. UTC buckets keep repeated DST hours separate;
  viewer-local labels carry UTC offsets, including fractional-offset zones.

Limits: legacy no-ID copies can only use tuple dedup, legacy session metadata without header IDs
cannot reliably match across machines, and concurrent sync workflows must serialize writes to
one agent directory. The combined global cache is bounded to 128 MiB; a larger import fails
without replacing last-good data. Export, import and the viewer do no automatic discovery, network refresh or daemon work; only the opt-in `sync`/`schedule` commands touch Git and the network. Reinitializing
both the local parser cache and source history permanently loses that machine's local history;
keep these installation files out of synced snapshots but do not routinely delete them.

## Development

From the repository root:

```sh
make install
npm run check --workspace @nredd/pi-session-kit
make check
```

The workspace check runs Biome, strict TypeScript and the full Vitest suite on Node and pinned Bun.
Tests mirror `src/` under `tests/`; package helpers/data live in `tests/fixtures/` and
shared clocks/doubles in `@nredd/pi-test-lib`. Real core session/interactive harness scenarios
cover file-backed restore, child rename/reload, command completions, rules, titles, loops,
monitor wakes/cursors/caps/timeouts, diffs, stats and resource views without operator credentials.
Cross-extension Plan/subagent/todo behavior remains in the root integration tier.

`tests/fixtures/session.ts` uses the public-SDK `@nredd/pi-test-lib/harness`; only
`tests/fixtures/terminal.ts` imports the stock terminal fixture (`packages/test-lib/src/interactive.ts` in the repository).
The host scopes Pi configuration to `harness.tempDir` through reload and session replacement.
Pass a live `sandboxAgentDir()` handle to share test settings. The host accepts custom resource loaders
and enables no tools unless the scenario names them. Supplying tool definitions alone is not an opt-in. Only one host may run at a time. Disposal blocks
raw input, pending prompt dispatch and reload immediately, then restores the global theme aliases, keybindings and color level.
An interrupted submission rejects instead of reporting success. Concurrent disposal calls share the same cleanup result.

The historical 38-case headless scope on Node and Bun covered these files: `tests/fixture-boundary.test.ts`,
`tests/monitor/extension-boundaries.test.ts`, and `tests/scenarios/{goal,goal-restore,loop,monitor,
child-identity,isolation,rules,command-callbacks}.test.ts`. These cover goal continuation,
evidence/restore, loop scheduling/isolation, monitor lifecycle/failure/cleanup, child rename/reload,
command completions and rules. Pass those ten files to `node ../test-lib/src/run-vitest.ts node
--coverage.enabled=false` (replace the engine argument `node` with `bun` for Bun).
The graph controls follow shared helpers and reject non-stock testing exports in both fixtures.
The terminal fixture targets stock Pi 1.9 `InteractiveMode` with an injected xterm terminal.
The headless scope does not exercise terminal rendering or virtual title routing.
The stock port keeps the title fallback, virtual provider routing and manual /name assertions in
`titles.test.ts`, monitor rendering in `extension-terminal.test.ts` and styled-cell checks in
`stats-view.test.ts`. The stock editor input dispatch does not replace those assertions.
Static graph checks do not replace the full suite or establish runtime parity.

Native process tests require macOS or Linux. From `packages/session-kit`:

```sh
node ../test-lib/src/run-vitest.ts node tests/diff/git.test.ts tests/monitor/pidfiles.test.ts tests/monitor/manager.test.ts tests/monitor/matcher.test.ts
```

They exercise TERM-resistant descendants, leader exit/closed pipes, concurrent/interrupted cleaners,
recovery guards, identity changes, catastrophic regexes, final-match drain and disposal. Keep fixture
parent-liveness guards and real readiness barriers: aborting a worker must not leave an infinite
fixture process, and fake timeout clocks must not race native startup. Synthetic PIDs never reach
real signals. Zombie observations are not evidence of a live process; direct children are reaped
before native stop/dispose resolves and orphan disappearance is checked separately.

Use one injected clock for lifecycle deadlines and fixed stats histories. Real terminal input is
split through Pi's `StdinBuffer`; each fixture owns/disposes its host, including assertion failures.
The nested worker-death regression uses the isolated-home launcher environment and checks both its
owning process and detached group cleanup. Do not replace these with passing mocks or fixed sleeps.

The stats CLI rebuild test writes to per-test temporary output, never shared `dist/`.
Packed CLI tests disable lifecycle scripts and launch Node explicitly, including under Bun;
byte-identical rebuilds verify the declared standalone Node artifact, not Bun's entry resolver.

## Stock Pi cuts (#1715)

Owner-approved cuts for stock Pi 1.9.0. Production and test-only cuts are listed separately.

Production:

- Price table (owner-approved): unpriced rather than ported are `openai-codex`, `amazon-bedrock`, xAI, the old
  OpenAI ids (`gpt-5` family, `o3`), Google audio-rate models and the OpenRouter / Vercel feeds; an
  assessment older than 90 days is unpriced; fork rows for Sonnet 4.5, undated `claude-haiku-4-5` and
  `gemini-2.5-flash` are not carried; custom `baseUrl` proxies are priced at the first-party list rate; there
  is no auto-refresh.
- `unavailableToolHint` (`src/index.ts`, `config.features`): removed. Stock has no `tool_not_found` event, so the
  `search_tools` suggestion cannot be produced; Pi's default "Tool X not found" error applies. A leftover
  `unavailableToolHint` key in `pi-session-kit.json` or an SDK config is ignored. Dead code removed with it:
  `displayToolName`, its name-length constants and the `node:util` import in `src/index.ts`.
- `TOOL_NAMES` export of `src/monitor/index.ts`: removed, it had no caller outside tests (now
  `tests/fixtures/monitor/helpers.ts`).

- `createValuer` estimator injection (`src/stats/pricing.ts`): removed, along with the `Estimate` type and the
  "host has no estimator" branch; only tests overrode it. Valuation always uses `src/stats/estimate.ts`.

Test-only (no coverage threshold changed):

- `tests/stats/pricing.test.ts`: assertions moved from an injected estimator to the real one (pinned clock);
  unknown-model, malformed-metadata and non-finite-total cases kept.
- `tests/stats/price-table.test.ts`: dropped the arbitrary `>40 rows` count; the per-row validity sweep and
  exact-rate assertions stay.
- `tests/scenarios/tool-not-found.test.ts`: deleted with the hook it exercised.
- `tests/stats/pricing-core.test.ts`: "resolves the real shared estimator from the installed pi-ai peer" is replaced by "resolves the package-local estimator, independent of the pi-ai peer" (stock 1.9 omits the host estimator export); `tests/stats/pricing.test.ts`: "fails closed on old hosts, unpriced responses and invalid totals" is replaced by "fails closed on unknown models, malformed metadata and non-finite totals" (no old-host or host-estimator case remains)
- `tests/fixture-boundary.test.ts`: "the same graph guard rejects the real terminal fixture's fork-only dependency" is replaced by "rejects an injected fork terminal import" and "terminal fixtures reach the shared harness without fork testing exports"
- `tests/scenarios/home-injection.test.ts`: dropped the hint-flag cases; injected-home and SDK-config loading stay covered.

## Changelog fragments

Add `changes/<issue>.<category>.md` instead of editing the shared Unreleased block.
Use the [one-line fragment grammar](https://github.com/nredd/pi-harness/blob/main/packages/subagents/README.md#changelog-fragments), including
its matching issue link. From the repository root, `make check-contracts` validates
all packages and `make fold-changelog PACKAGE=session-kit` folds this package only.
See the [release contract](https://github.com/nredd/pi-harness/blob/main/docs/releases.md#changelog-fragments).

The npm package ships `CHANGELOG.md`, not `changes/`. A release cut from `main` without
a fold omits any pending fragments from the shipped changelog. Run `make fold-changelog`
during release prep and commit the result before tagging.

The #932 migration moves no historical bullets: `0.12.0` already released the
previous `[Unreleased]` entries. The released changelog is unchanged.
