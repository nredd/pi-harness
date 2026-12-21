# Transcript and context audit (#1933 deliverable)

Consolidated top-level report. Per-slice evidence lives in `docs/transcript-audit/`; the mechanical candidate list is `docs/transcript-source-index.md` (unreviewed, includes false positives, not an inventory). Evidence is synthetic; no private sessions or configuration. No production code changed.

## Scope and method

- Pinned revision: pi-harness `39fc29280480d2b29f62968c7cc340c15b4369ee`; stock Pi 1.10.0
- Packages: all 14 under `packages/` have a slice, plus four `scripts/*.py` (`r3`). Non-package preset resources and shared event consumers: only the unreviewed candidate index
- Method: real extension loaded into the stock host (`packages/test-lib` harness, interactive TUI viewport, `runPrintMode` text/json, `runRpcMode` where noted) with the faux provider and synthetic fixtures. Probes: `packages/test-lib/tests/transcript-audit*.test.ts`
- Four outcomes are inspected separately, never inferred from each other:
  - transcript rows (live viewport / stdout events)
  - transient UI and stderr/stdout (notify, status, widgets, overlays, raw writes)
  - session entries and replay (JSONL, reload, `session.messages`)
  - next model request (messages, system message, tool list)
- Evidence classes: **RV** runtime-verified (named probe), **SO** source-only (file:line read, not run), **NA** no direct output API (grep), **UN** unresolved (reason stated)
- Test-lib only: `packages/test-lib/tsconfig.json` sets `erasableSyntaxOnly:false` so probes can import session-kit fixtures; `tsc` on test-lib has existing baseline errors unrelated to the probes (see `sk.md`, `pw.md`, `k3.md`)

### Coverage statement

- RV is per scenario, not per producer: a row marked RV for idle TUI says nothing about streaming, print, JSON or RPC unless the row says so. Most RV rows are idle TUI; headless RV exists for `/diff`, `/stats`, `/mon`, `/agents`, `todo`, `computer-use`, `memory`, `web-access` (`/search`, `/curator`), `subscription-router` and `preset`
- RPC is source-only except where a probe exists: `k3` (`/diff`, `/stats`), `k4` (`/goal resume`), `r3` (preset, bundled child process), `r4` (`subscription-router`). Elsewhere RPC claims come from stock `rpc-mode.js` (notify -> `extension_ui_request`; callback widgets dropped; `custom()` returns undefined) and are SO
- Dev-tools, `gh`/`ssh`/`cargo`/`uv` tools were run against stub binaries, not real toolchains
- Stderr bleed under a live TUI is mostly proven by a spied `console.*` call, not by terminal paint; real PTY runs exist only for malformed session-kit config and the `node:ffi` check below
- Slices overlap (`sk`, `k3`, `k4` all touch `/diff`; `k1`, `k2`, `k4` touch loop/monitor/watchdog/goal/tasks); counts below are entries, not unique producers

### Known unresolved items

- Streaming TUI, print, JSON and RPC for most session-kit, plan-mode, web-access, compact-tools and deferred-context-engine rows: no host probe (`k1`, `k2` mode table, `pw`, `r1`)
- Late background notice in print/JSON with the real clock: outbox debounce ran on the fixture's fake clock, notice landed after `runPrintMode` returned (`sa` S3). Needs a real-clock run
- Detached workflow completion via `--subagents-workflow-file`: test host cannot inject CLI flags (`sa` S15)
- Linux-only branches: `computer-use` blocked-apps padding warning and its raw stderr write (`index.ts:442-445`, `config.ts:247`); host is darwin (`r2` C5)
- Real `qmd` binary, real `gh`/`ssh`/`cargo`/`uv`, macOS desktop helper: not run (`r2`). Memory exit-summary success branch needs a stub-auth fixture (`r2` M8). `git_commit` merge-approval hook needs a merge-state fixture (`r2` D4)
- RPC harness in `test-lib`: none reusable; `runRpcMode` takes over `process.stdout` as module state (`k3`), `r3`/`r4` use workarounds
- `session-kit` `stats/` helper and CLI modules (`k4`, UN); `/agents` menu key flows and ~40 subagents notify sites driven by select flows (`sa` S10); web-access populated `/search`, delete and curator flows (`pw`); plan-mode Show, edits and failure paths (`pw`)
- Real router usage collectors and native sampler stderr; token-by-token streaming of footer/thinking (`r3`, `r1`)
- Non-package preset resources, shared helpers and event consumers: candidate index only

## Slice index

Counting rule: one count per table data row whose table has an Evidence column; the class is the leading class token of that cell (so "Runtime-verified for idle TUI ... other modes source-only" counts RV). Prose-only entries, mode-gap tables and no-output summary tables without an Evidence column are not counted. Rows are entries, not unique producers; slices overlap. Slices `sa`, `r2`, `r4` carry their own tallies that classify mixed rows by reachable path (`sa` 21/13/8/2; `r2` 30/4/3/2, treating `C5` and `M8` as UN; `r4` counts `R4-02` separately); the table uses the mechanical rule for all.

| Slice | Scope | RV | SO | NA | UN | Rows |
| --- | --- | --- | --- | --- | --- | --- |
| [`sk`](transcript-audit/sk.md) | session-kit `/diff`, `output.ts` (TUI, JSON, print) | 3 | 1 | 0 | 0 | 4 |
| [`k1`](transcript-audit/k1.md) | session-kit loop, monitor, watchdog, goal | 5 | 29 | 0 | 0 | 34 |
| [`k2`](transcript-audit/k2.md) | session-kit mon, tasks/wakeup, titles, rules, compaction, router-admit | 7 | 12 | 0 | 0 | 19 |
| [`k3`](transcript-audit/k3.md) | session-kit `/diff`, `/stats`, `output.ts`, all five modes | 26 | 6 | 3 | 0 | 35 |
| [`k4`](transcript-audit/k4.md) | session-kit config, ergonomics, child, remaining features | 17 | 30 | 0 | 1 | 48 |
| [`sa`](transcript-audit/sa.md) | subagents, todo | 21 | 13 | 8 | 2 | 44 |
| [`pw`](transcript-audit/pw.md) | plan-mode, web-access | 10 | 37 | 2 | 0 | 49 |
| [`r1`](transcript-audit/r1.md) | compact-tools, deferred-context-engine | 2 | 29 | 2 | 0 | 33 |
| [`r2`](transcript-audit/r2.md) | computer-use, memory, dev-tools | 32 | 4 | 3 | 0 | 39 |
| [`r3`](transcript-audit/r3.md) | preset, resource-sampler, test-lib, `scripts/` | 6 | 18 | 0 | 0 | 24 |
| [`r4`](transcript-audit/r4.md) | subscription-router | 18 | 8 | 1 | 0 | 27 |
| [`rest`](transcript-audit/rest.md) | compact-tools, preset footer | 1 | 4 | 0 | 0 | 5 |
| Total | | 148 | 191 | 19 | 3 | 361 |

Manual adjustments to the mechanical parse: `k3` P14 and `r2` M9 counted RV, `sa` S8 RV and S9 SO (cells split by `|` or led by a mode tag). `rest` has one prose RV entry (preset footer boundary) not counted.

## Findings

Bug-looking or decision-worthy results, deduplicated across slices. Severity: high = data exposure or lost output with no workaround; medium = wrong persistence/context or lost diagnostics; low = noise. "Owner issue" is where the decision lives, not an approval to change code (see Decisions).

| # | Finding | File:line | Evidence | Severity | Owner issue |
| --- | --- | --- | --- | --- | --- |
| F1 | JSON mode `/diff`, `/stats` and the `/diff` not-a-repo error go through `say()` -> `sendMessage(display:true)`: streamed, persisted as `custom_message`, and sent to the model as a user-role message on the next request. RPC drops the same text (notify), print text uses stdout/stderr only | `packages/session-kit/src/output.ts:21`, `diff/index.ts:28-34`, `stats/index.ts:39-125` | RV (`sk`, `k3` P9, `k4`) | medium | #1930 |
| F2 | JSON `/agents roster\|audit` (no UI) sends `subagents-roster` custom message: streamed, persisted, roster JSON in next request. Print text mode is silent (stdout and stderr empty) but the message is still persisted and sent. TUI path (notify) is clean | `packages/subagents/src/index.ts:5640-5657` | RV (`sa` S8) | medium | #1930 |
| F3 | Silent usage warnings: `/diff a b` and `/stats x` call `ctx.ui.notify`, a no-op in print/JSON, so the command appears to do nothing. Same class, headless-invisible notices: `/mon` non-TUI warning (RV), `/steps` interactive-only error, pending-agent toast (SO), `/memory`, `/computer-use`, `/search` output | `session-kit/src/diff/index.ts:22`, `stats/index.ts:45`, `mon/index.ts:34-36`, `todo/src/index.ts:203`, `subagents/src/index.ts:2536` | RV (`k3` P1/P2, `k4` mon); SO for the rest | medium | #1930 |
| F4 | Memory block is written into `systemPromptOptions.sections.memory`; stock persists the sectioned system message, so memory contents (incl. sensitive notes) land in session JSONL and replay on resume. Same stock mechanism for dev-tools `resource-guidance` | `packages/memory/src/index.ts:1874-1949` (1940-1942), `dev-tools/src/resource/index.ts:366-372` | RV (`r2` M5, D2) | medium (privacy) | #1931 |
| F5 | Memory `per-turn` snapshot: stale first system message stays and a second mid-conversation system message with the new block is persisted and sent; duplicate memory in context | `packages/memory/src/index.ts:1874-1949` | RV (`r2` M6) | medium | #1931; follow-up issue |
| F6 | Cached `subscription_usage` section is persisted in a `role:"system"` entry each turn and streamed in JSON/RPC events (stock persists the whole sectioned prompt; extension writes only to `sections`). Distinct from `/router status`, which is notify-only and absent from session and request | `packages/subscription-router/src/index.ts:540` | RV (`r4` R4-12, R4-03) | medium | #1931 |
| F7 | `display:false` hides the TUI row only. It does not exclude persistence, JSON-mode event streaming, replay, or provider input. Seen for todo settle reminder, Plan contract, watchdog nudge, plan edit | `todo/src/index.ts:345,373`; `plan-mode/src/plan-mode.ts:1469-1484`; `session-kit/src/watchdog/index.ts:97,124,279-299`; `subagents/src/index.ts:4376` | RV (`transcript-audit.test.ts`, `sa` T10, `pw`); SO for watchdog | medium | #1931 |
| F8 | `@agent` mention clones history into a hidden extra provider request (full parent history + typed text, tool surface `["Agent"]`) with no user row | `packages/subagents/src/index.ts:1839-2010` (1963) | RV (`sa` S11) | medium | #1931 |
| F9 | Workflow `<task-notification>` puts the local state-dir script path `tasks/wf_...` into model context and a persisted message | `packages/subagents/src/index.ts:4025,4375` (`formatWorkflowNotification`) | RV (`sa` S14); detached path UN | low | #1931 |
| F10 | Raw `console.warn`/`console.error`/stderr writes outside the notify path; under a live TUI they can bleed. Sites: subagents `settings.ts:615-744`, `enterprise-local.ts:64`, `custom-agents.ts:315`, `output-file.ts:544`, `process-budget.ts:193,207`, `agent-manager.ts:214,705`, `index.ts:1592,2090,2765-2795,4180,4261,4315`; router `exhaustion.ts:103,125`; session-kit `config.ts:120,126`; web-access `index.ts:330,1310,1398,1436,2571,2624`, `github-api.ts:26`, `video-extract.ts:420`, `tool-activation.ts:86,169`, `extract.ts:158-190`; computer-use `index.ts:442-445` (Linux-only, SO) | listed | RV for `settings.ts:708` and `exhaustion.ts:103,125` (spy, not paint); rest SO | low-medium | #1929 |
| F11 | Malformed session-kit config: diagnostic goes to stderr out of band; real PTY captures it, absent from the host virtual viewport and from session/request. Real TUI repaint placement not observed | `packages/session-kit/src/config.ts:110-127` | RV (`k4` PTY) | low-medium | #1929 |
| F12 | `qmd` missing: multi-line install notice repeats on every session start and reload | `packages/memory/src/index.ts:1773-1775` | RV (`r2` M1) | low | #1929 |
| F13 | Bare `catch` around the wakeup `sendMessage` swallows every failure (comment: session replaced or closed while flushing); a failed flush leaves no trace. Source-only, loss not probed | `packages/session-kit/src/tasks/wakeup-outbox.ts:165` | SO (`k2`) | medium | follow-up issue |
| F14 | `AgentManager.onComplete -> pi.events.emit` threw `extension ctx is stale after session replacement or reload` as an unhandled rejection when the host was disposed with a child still running. Seen twice as a probe side effect; no dedicated assertion | `packages/subagents/src/index.ts:1303-1304` | RV-incidental (`sa` finding 4) | medium | follow-up issue |
| F15 | `/handoff` approval: the new session file is absent until the next turn, so a crash or exit in between loses the handoff session | `packages/session-kit/src/ergonomics/handoff.ts:151-225` | RV (`k4`) | medium | follow-up issue |
| F16 | Other swallowed failures with no diagnostic: loop tick catch stops all loops silently, title generation errors, unreadable rule files skipped, computer-use glow `catch {}` | `session-kit/src/loop/index.ts:31-53`, `titles/index.ts:23-67`, `rules/index.ts:26-43`; `computer-use/src/index.ts:455-467` | SO | low | #1929 |
| F17 | `/curator on` success message enters the next request even with `triggerTurn:false`; print stdout shows no confirmation; JSON streams it | `packages/web-access/src/index.ts:2683-2727` | RV (`pw`) | low | #1931 / #1930 |
| F18 | No-UI `/plan show` creates a `display:true` `proposed-plan` custom message that is persisted and appears in the next request | `packages/plan-mode/src/presentation.ts:100-150` | RV (`pw` headless plan) | low | #1931 |
| F19 | Subagent `subagent-notification` (steer + trigger turn) and `subagent-reaped` notices are `display:true`, persisted and in the next request | `packages/subagents/src/index.ts:842,1441` | RV (`sa` S2, S13) | info (intended delivery) | #1931 |
| F20 | `node:ffi` ExperimentalWarning from `resource_snapshot` on macOS: **unreproduced**, see Corrections | `packages/resource-sampler/src/darwin.ts:136` | RV negative (two real PTY runs) | withdrawn | none |

### Corrections to earlier claims

- `node:ffi` ExperimentalWarning (earlier `r2` D8 / finding 3: "painting over the TUI"): NOT reproduced on the stock CLI. Two real PTY runs showed the warning only when Node's own warning emitter was restored; with stock CLI behavior it did not appear. Recorded as unreproduced; `r2.md` D8 and its finding 3 are superseded by this entry
- Headless `/agents roster|audit` is silent in print text mode (stdout and stderr empty). The earlier top-level text implied visible output; the message is still persisted and sent (F2)

## Decisions

OWNER DECISIONS RECORDED 2026-12-21:

- #1899: option B approved. Delivery of the message stays hidden; a public entry renderer forwards into the compact activity row. Wakeups stay visible as activity. Message delivery is unchanged
- #1929, #1930, #1931: no code changes in this PR. Policy recorded below; implementation is separate, tracked as follow-up issues

Policy:

- Reports never go through `sendMessage`
- Three output classes: model input, report, diagnostic (a report with severity)
- Visibility, persistence, streaming and provider inclusion are independent properties; none implies another (`display:false` is not exclusion, F7)
- JSON/RPC contract changes need a separate owner-approved design. Architect suggestion: an opt-in, versioned report sidecar for JSON

Follow-up issues: TBD

### #1930 option analysis (headless inspection)

All need owner approval and a stock-host feasibility test first.

- Versioned structured RPC response/event (kind, severity, content, correlation id): good for machines; needs proven stock RPC extension support and correlation; unknown events can break clients
- Versioned JSON output record on stdout: good for line consumers; adds schema and migration burden; no bypassing stock APIs
- Print text: stdout for info, stderr for errors; keeps the human convention, cannot replace structured delivery
- Keep custom messages temporarily: preserves consumers, keeps persistence and context contamination; `display:false` does not fix it

Recommendation: versioned, correlated result in JSON/RPC only if stock public APIs deliver it without session entries (the sidecar above); keep print's stdout/stderr split; document the limit if stock cannot. Verify content, errors, JSONL, replay and next request independently.

### #1931 message-class policy

Proposed expectations, not measured behavior; each row remains an owner decision except where noted.

| Class | Live surface | Persistence | Model context |
| --- | --- | --- | --- |
| Tool call and result rows | Visible, expandable | Preserve | Preserve protocol and results |
| Subagent completion | Alongside compact activity (approved, #1899 option B) | Preserve | Preserve until decided |
| Subagent wakeup, parent handoff | Visible or signaled; details kept | Preserve | Preserve required input |
| Plan handoff, contract, edit, review | Visible, details accessible | Preserve | Preserve instructions |
| Web followup / user action | Visible or signaled | Preserve | Preserve actionable input |
| Goal, loop, monitor, scheduled wakeups | Enough to understand an automatic turn | Preserve | Preserve wakeup input |
| Report-only output | Transient inspector in TUI; explicit non-session headless result | No report entry | Exclude |
| Hidden custom message | Hidden is not absent | Choose per message | Choose per message |
| Router cached-usage section | None required | Not history | Retain until decided; distinct from `/router status` |
| Lifecycle and operational diagnostics | By severity (below) | Only where recovery/audit needs it | Exclude incidental |

### #1929 diagnostic surfaces

None authorizes hiding a warning or error. Verify real terminal bleed, resize, session replacement and repeated/concurrent events first.

| Severity / kind | Candidate surface | Safeguards |
| --- | --- | --- |
| Routine progress | Replaceable status or activity widget | Clear on completion; bounded growth |
| Warning, recoverable | Transient notification plus inspectable details | Visible long enough; dedupe without losing distinct failures |
| Fatal, permission-blocking | Modal or persistent actionable error | Never suppress; test no-UI and concurrent; keep exit status and stderr |
| Background completion | Compact activity and details; notification if action needed | Keep timing, batching, replay |
| Headless diagnostics | Structured error/event or stderr per contract | Keep JSON/RPC framing; no silent consumer changes |

Stock host exceptions and extension stderr are separate from extension notifications.

## Completion gap

#1933 is not complete: see Known unresolved items. Follow-up drafts cover the gaps that need new fixtures or real binaries (`audit-unresolved-evidence-gaps`).
