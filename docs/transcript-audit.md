# Transcript audit (#1933)

This is the index and disposition report for the slice audits below. The slices record observations at their stated baselines; some descriptions and file lines predate fixes on this branch. Current implementation and tests take precedence. This branch changes production code and tests across multiple packages as well as audit documentation. The inventory is not proof that every mode, trigger or failure path is covered.

## Slice index

Count one producer row per Markdown table with an Evidence column; continuation rows in the same table count even when separated by blank lines. Ignore headings, separators, prose and non-producer evidence tables. Classify each row by its leading evidence label: runtime-verified (including `RV`, `R`, and mode-qualified runtime evidence); source-only (`SO`); not-applicable/no-output-API (`NA`, `N`); or unresolved (`UN`). A row with mixed evidence is counted once by its leading classification, not once per mode. Thus runtime-verified does not imply every assertion or mode in the row was exercised. The prose-only preset entry in `rest.md` is not a table row; `rest.md`'s five compact-tools rows are included even though later `r1.md` overlaps them. Totals are row counts, not unique producers.

| Slice | Runtime-verified | Source-only | Not-applicable / no-output-API | Unresolved | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| [sk](transcript-audit/sk.md) | 4 | 0 | 0 | 0 | 4 |
| [k1](transcript-audit/k1.md) | 34 | 0 | 0 | 0 | 34 |
| [k2](transcript-audit/k2.md) | 19 | 0 | 0 | 0 | 19 |
| [k3](transcript-audit/k3.md) | 28 | 4 | 3 | 0 | 35 |
| [k4](transcript-audit/k4.md) | 48 | 0 | 0 | 0 | 48 |
| [sa](transcript-audit/sa.md) | 36 | 0 | 8 | 0 | 44 |
| [pw](transcript-audit/pw.md) | 47 | 0 | 2 | 0 | 49 |
| [r1](transcript-audit/r1.md) | 31 | 0 | 2 | 0 | 33 |
| [r2](transcript-audit/r2.md) | 36 | 0 | 3 | 0 | 39 |
| [r3](transcript-audit/r3.md) | 19 | 5 | 0 | 0 | 24 |
| [r4](transcript-audit/r4.md) | 25 | 1 | 1 | 0 | 27 |
| [rest](transcript-audit/rest.md) | 1 | 4 | 0 | 0 | 5 |
| **Total** | **328** | **14** | **19** | **0** | **361** |

Zero unresolved row labels does not mean zero unresolved cases: individual rows and the slices' introductory scope statements identify untested modes, triggers, output surfaces and packages.

## Decisions

Owner decisions recorded 2026-12-21:

- #1899 option B is approved and implemented: completion presentation is grouped into the visible Agent row where possible, with a standalone fallback. Delivery to the model remains distinct from presentation.
- Reports never go through `sendMessage` as the desired interface. Existing JSON/RPC behavior is not silently changed: no code change to those contracts without an owner-approved interface.
- Distinguish three output classes: transient UI/status, diagnostics, and intentional model/session content. Preserve actionable errors and intentional tool results and wakeups; do not treat all visible output as noise.
- No upstream Pi requests, ever. Work within the public host interfaces and record limitations here.

The transient inspector claims TUI reports and leaves other modes to their existing fallback (`packages/session-kit/src/inspector/index.ts:63`, `packages/session-kit/src/report.ts:12`). It is not a session entry or model message. The existing JSON fallback remains an explicit exception pending #1930, not approval of report persistence.

## Findings

Paths are relative to the repository root. Status describes the specific finding, not all behavior of a package or issue. Slice evidence includes stock-host probes where cited; source-only or partially observed cases remain qualified there.

| Finding and current evidence | Status |
| --- | --- |
| Per-turn memory previously accumulated stale duplicates. Request-only context injection now labels notes untrusted, inserts them before the real trigger, and clears state at session start/shutdown (`packages/memory/src/index.ts:1763`, `:1767`, `:1808`, `:1954`, `:1984`; r2 M6). | Fixed on this branch |
| Missing-qmd install notice no longer repeats on reload (`packages/memory/src/index.ts:1787`; r2 M1 is historical). | Fixed on this branch |
| Router denial diagnostics use session surfaces rather than `console.warn` (`packages/subscription-router/src/exhaustion.ts:91`, `packages/subscription-router/src/index.ts:511`). | Fixed on this branch |
| Computer-use stderr output is centralized (`packages/computer-use/src/index.ts:413`); subagents warnings use mode-aware diagnostics (`packages/subagents/src/diagnostics.ts:1`, `packages/subagents/src/settings.ts:616`). | Fixed on this branch |
| Pending-agent and `/steps` notices write stderr in headless modes (`packages/subagents/src/index.ts:2587`, `packages/todo/src/index.ts:198`). | Fixed on this branch |
| Late subagent callbacks are guarded after teardown (`packages/subagents/src/index.ts:1080`, `:1331`, `:2188`); `/agents` settings use the session cwd (`packages/subagents/src/index.ts:5694`). | Fixed on this branch |
| Loop tick failures now report a diagnostic instead of disappearing (`packages/session-kit/src/loop/index.ts:52`); `/goal` warns when the session allowlist excludes `goal_update` (`packages/session-kit/src/goal/index.ts:119`). | Fixed on this branch |
| Inspector close/reopen and pre-mount shutdown races, stale copy completion and non-Error copy rejection are guarded (`packages/session-kit/src/inspector/index.ts:56`, `:98`, `:129`; `packages/session-kit/src/inspector/view.ts:89`). | Fixed on this branch |
| `/stats` TUI load errors use the inspector report path (`packages/session-kit/src/stats/index.ts:67`). #1899 completion grouping has row and standalone paths (`packages/subagents/src/ui/agent-row.ts:99`; branch commits `03c2f4d1c`, `b82ec1922`). | Fixed on this branch |
| #1886 stopped-agent attribution, #1887 narrow-width rows and #1888 tier-flag fitting were changed and covered (`packages/subagents/src/ui/agent-row.ts:108`, `packages/subagents/src/ui/fallback-flag.ts:42`; commits `ddb57fb24`, `638b0feb5`, `09c24af26`). #1898 adds collapsed validation reasons (`packages/compact-tools/src/render/summarize.ts:584`; `c31941a93`). | Fixed on this branch |
| #1889 superseded ready chooser and headless guidance (`packages/plan-mode/src/plan-mode.ts:1606`, `packages/plan-mode/src/presentation.ts:109`); #1890 runtime export resolution and terminal mapping (`packages/test-lib/src/terminal.ts:36`, `:52`; `952dd7083`, `84f0ee956`). | Fixed on this branch |
| #1892 executable-identity fixture and #1897 symlinked temporary-path WSL fixtures were fixed in computer-use tests (`packages/computer-use/changes/1892.fixed.md:1`, `packages/computer-use/changes/1897.fixed.md:1`). #1894 and #1895 router test cleanup and stock-host evidence are in commits `5b7a5d069`, `3b600c273`, `e2184ae26`, `255e1b2fd`; these are test changes, not new routing behavior. #1661 adds retry/resume evidence (`packages/subagents/changes/1661.changed.md:1`, `289356cc2`). | Fixed on this branch |
| JSON `/diff`, `/stats`, and `/agents roster` display messages persist and enter the next request; any replacement needs an approved JSON/RPC interface (#1930; `packages/session-kit/src/report.ts:27`, sa S8). | Open - owner decision |
| Some usage warnings remain silent in print/JSON when their notify-only fallback is used (`packages/session-kit/src/report.ts:9`, `:29`; k4). | Open - owner decision |
| Default memory snapshot modes persist the system memory block in the session (r2 M5; `packages/memory/src/index.ts:1889`). Per-turn mode has different semantics. | Open - owner decision |
| `display: false` does not universally exclude custom messages from model context; decide per message type, not globally (sa S15, k4 goal and watchdog). `@agent` model-mode makes an extra hidden provider request (sa S11). Workflow notifications can include a local `tasks/wf_` path in model context (sa S14/S15; #1931). | Open - owner decision |
| Web-access config initialization can still write `console.error` (`packages/web-access/src/index.ts:330`; #1929). Malformed session-kit config writes stderr; the real PTY probe captures output outside a virtual viewport, not its placement in a real repaint (`packages/session-kit/src/config.ts:110`; k4). | Open - owner decision |
| Ctrl+B toast can be overwritten by the pending-agents toast; late background completion after print mode returns does not deliver a notification (sa S3; `packages/subagents/src/index.ts:2587`). | Open - owner decision |
| #1900: Pi CLI model resolution does not read subagents `modelAliases`; the extension resolver is separate (`packages/subagents/src/model-resolver.ts:19`). This cannot be fixed in the extension without Pi core. | Open - accepted limitation |
| Cached `subscription_usage` is persisted in the session and emitted on JSON stdout; accepted (#1931; `packages/subscription-router/src/index.ts:687`; slice evidence). | Open - accepted limitation |
| Wakeups may be lost across session replacement: stderr diagnoses undelivered notices, but `pi.sendMessage` provides no acknowledgement (`packages/session-kit/src/tasks/wakeup-outbox.ts:153`). The handoff session file is absent until the next turn; the only public flush appends a user message, which was rejected (`packages/session-kit/src/ergonomics/handoff.ts:207`; k4). | Open - accepted limitation |
| #1917 Rust clippy/hook validation is platform-blocked; formatting configuration was added, not a claim that the blocked checks passed (`packages/computer-use/changes/1917.changed.md:1`). | Open - owner decision |
| `node:ffi` ExperimentalWarning was not reproduced on the stock CLI; the sampler probe did capture it, so this is not a general absence claim (r2 D8, r3). | Unreproduced |

## Not done / follow-ups

- Resolve #1930 report projection and the remaining #1929 diagnostic placement with owner-approved interfaces; retain JSON/RPC compatibility until then.
- Resolve #1931 context and persistence questions per message type; accepted cached usage and wakeup/handoff limitations are recorded above.
- Complete #1933's untested paths, real-TUI repaint and mode-specific cases; source-only rows and overlapping historical slices are not exhaustive coverage.
- Run #1917's blocked platform-specific checks where supported; do not infer a pass from the formatter configuration.
