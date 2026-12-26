# @nredd/pi-compact-tools

Render-only stock Pi `1.10.0` extension that compresses tool rows into one-line summaries, rolls consecutive compact tool calls between assistant prose messages into collapsible activity cards, suppresses empty hidden-thinking placeholders, surfaces live streaming reasoning headlines in the working indicator, and compacts expanded `assistant-thinking` Markdown without mutating session messages or `thinkingSignature`. Image-bearing tool calls detach automatically so images are never hidden. A failed call stays in its card, which counts it as `1 failed`. Expanding a row or card opens the native renderer where available.

The harness preset loads this package from its installed checkout. Use `/compact-tools` (or `/compact-tools show|reload|group on|off|verbosity low|medium|high|thinking compact|native|preset quiet|balanced|verbose`) to inspect and adjust settings. `/compact-tools show` opens the shared inspector when available; otherwise it opens in Pi's editor in the TUI keeps the notification in RPC, and writes to stderr in print and JSON modes, as every `/compact-tools` answer does.

Consecutive compact calls share one growing count across assistant turns. Prose starts a new run with the tools below it. Thinking that Pi draws does the same: its text while thinking blocks are shown, or the `Thinking...` label while they are hidden. Under [hidden-thinking suppression](#thinking-summaries-and-live-reasoning-status) hidden thinking draws no row and leaves the count intact, as hidden messages and extension state do. A change of thinking visibility regroups the rows on screen at the next call or message. Displayed messages, workflow cards, enabled cache-warming notices, summaries and standalone tools separate runs. Reload, resume, tree navigation, compaction and regrouping apply the same rules to the retained transcript. The last retained run stays open, so the next call joins it unless something visible comes first. A failed call counts in its run like any other. The calls of an interrupted or errored turn stay on their own rows, since Pi reports the interruption only there. A call that returns an image keeps its own row too, and so does a failed call of a tool with block rows, such as `Agent`. The calls after it start a new run, and a single one shows on its own until the next call joins it. The line Pi draws for a truncated turn, or for a failed turn that made no calls, separates the runs around it, and so does a shell command you run yourself. After a compaction during a session, manual or automatic, Pi keeps the retained rows above its summary, and the next call starts a new run below it. Changing a notice setting regroups the rows Pi redraws. Pi can add a cache-miss or reasoning-drop notice under any completed turn without telling extensions, so with `notices.cacheMisses` or `notices.reasoningDrops` on each turn keeps its own count. The same rule applies after a reload, a resume and a `/compact-tools` regroup. A row that Pi already drew with its native renderer stays as it is when a setting changes, and the calls below it start a new run. Pi tells extensions nothing about the status lines it draws, such as one from `ctx.ui.notify`, and does not save them, so a run stays whole above such a line. A thinking block you hide with a click still separates the runs around it: Pi keeps that choice inside the message row, where no extension can see it.

A collapsed compact call or run is one quiet, indented sentence on the transcript background: a status bullet, a bold past-tense verb for each tool family and dim details, such as `● Read 3 files (notes.md, +2) · Ran npm test · 2.5s`. A single call reads the same way with its own stats, as in `● Read notes.md · 42 lines`. The bullet is `●` once the calls settle and `○` while one is in flight. The failures of a run follow its verbs, as in `● Ran 13 commands (npm test, +12) · Read 3 files · 2 failed · 9.4s`, and the bullet turns to the `error` color only when every call failed. While the run grows, its line shows the count and the current action, and the failures follow once the calls settle. A failed call on its own is the same quiet sentence with a bullet in the `error` color and its exit code, or `failed` when it has none, as in `● Ran npm test · exit 2`. That holds in every density and for a call that fails schema validation, so a failed `preview` or `diff` row, such as a default `edit`, has no background and no preview either. The error shows once the run or the row is expanded, where a red `✗` marks each failed call of a run. Only the calls of an interrupted or errored turn keep a red `✗` and the error text on their collapsed rows. An expanded run leads with `▾`. A click on a finished row toggles it, as `ctrl+o` does for every row.

| Tools | Settled | In flight |
| --- | --- | --- |
| `read` | `Read 3 files` | `Reading notes.md` |
| `edit` | `Edited 2 files` | `Editing notes.md` |
| `write` | `Wrote 2 files` | `Writing out.txt` |
| `bash`, `powershell` | `Ran 2 commands` | `Running npm test` |
| `grep`, `find`, `web_search`, `memory_search`, `search_tools` | `Searched 3 times` | `Searching "TODO"` |
| `ls` | `Listed 2 directories` | `Listing src` |
| `fetch_content`, `get_search_content` | `Fetched 2 pages` | `Fetching <url>` |
| `update_steps` | `Updated steps`, `Updated steps 2 times` | `Updating steps` |
| `memory_write` | `Saved memory`, `Saved memory 2 times` | `Saving memory` |
| any other tool | `Used <name>`, `Used <name> 3 times` | `Using <name>` |

One call of a verb names its target directly, as in `Ran npm test`. Several calls count themselves and list the first distinct target with a `+N` for the others. In a run, a memory update and any other tool keep their targets in brackets, as in `Used codemode (subscription_usage)`, and a checklist update names no target. On its own row such a call reads without brackets, as in `Saved memory notes · saved`, and a checklist shows its progress, as in `Updated steps · 4/6 done`. In a run, a wildcard kind such as `mcp` names every tool it covers, so two MCP calls read `Used mcp 2 times` and the one in flight reads `Using mcp`. A call on its own row keeps its tool name. The family with the most calls leads, a change comes before a read on a tie, and checklist and memory updates come last. While a run grows, the count stays in place and the current action follows it, as in `○ 3 calls · Reading other.md`. A narrow row shortens the target, with no space left before the ellipsis, and shows the verb whole or not at all. The name after `Using` is its target and shortens the same way. The latest executing call wins over queued ones, and a path or command appears once its arguments are complete. The settled sentence fits whole parts to the row width and never clips a verb: the first phrase, then the failures, then live state and duration, then the other phrases in order, then the targets. A phrase that does not fit ends the sentence. A target that fits whole is placed before a longer one shortens, and its `+N` stays intact. The duration of a closed run spans from the end of the response that made its first call to its last result. It reads the times stored on the messages, so a reload or resume shows the same number. A response saved without its duration counts from the start of its request, live and on replay. Only a message with no time of its own falls back to the clock, or on replay to when its entry was written. An open run shows no duration. Rows narrower than 32 columns drop the indent. A failed call on its own shortens its target before its stats. Standalone `preview` and `diff` rows that did not fail keep their block, and `ctrl+o` opens the per-call breakdown. Diff edits join activity runs by default, with their details available when expanded. In an expanded run, the body of a successful `edit` is drawn from its saved diff, without reverse video, in the main transcript and in the [painter](#transcript-painter). A clipped row that has a block stays shaded through its ellipsis to the right edge. Each call in an expanded run previews four lines of its output. An `update_steps` call whose title already shows the count, as in `4/6 done`, drops the matching `Steps [4/6]` heading from that preview so a step takes its row. A standalone checklist keeps the heading. Longer output ends in a clickable `… 5 more lines · click to expand` row. A narrow row shortens it to `… 5 more lines`, then `+5`, then `…`, and never cuts a word or a number. The number counts lines of the result text, not rows: a line counts once however far it wraps, so the number is the same at every width and never exceeds what is hidden. A renderer that draws more rows than the text has lines is taken to be wrapping it, so the number still comes from the text. A checklist is the exception: its rows come from the call, so it counts one line for each step under a heading that shows the progress, as the `todo` renderer draws them. A preview that hides no whole line, because the cut falls inside a wrapped one, reads `… more · click to expand`. So does one whose renderer draws fewer rows than the text has lines, where neither number says what a click reveals.

Regrouping during a call keeps the pending rows and the count above them. To separate runs at a custom entry, listen for `pi-harness:entry-renderers:v1:query` alongside `pi.registerEntryRenderer`. The payload is `{ version: 1, register, isGroupingEnabled? }`. Call `register(customType, visible)` synchronously with the same predicate the renderer uses to decide whether to draw a standalone row for the entry data; entries whose renderer forwards presentation into an existing tool row and returns `undefined` (such as routed `subagents:completion` entries) report `false` so they leave no row, no spacer, and no group break. The optional `isGroupingEnabled()` callback reports whether activity grouping is currently enabled (listeners default to `true` when absent). Unregistered custom entries are treated as hidden state.

Custom-rendered tools whose quiet rows can join a painted activity block can answer `pi-harness:block-rows:v1:query` (`{ version: 1, register }`) by calling `register(toolName, joinable)` synchronously with a predicate that returns `true` only while the tool's row is quiet. Absent that registration (or an explicit `tools` override), native-default tools keep their native renderer on both live turns and history replay.

In a run the head draws these rows, where Pi's `try` does not reach. A call leaves its run when its `renderCall`, its `renderResult`, or a component's `render` or `invalidate` throws, and Pi draws its row with its own fallback. It is missing from the frame in which it throws while drawing, and the calls before and after it stay grouped. On a row of its own, a component that throws in either gets the fallback too. `context.lastComponent` is the component the tool returned for that part before, or `undefined`. It is taken back when the renderer returns, so a component that keeps its context doesn't keep every one before it. In a run its `invalidate` is called as on a row of its own.

A tool with no block rows keeps its own component on an expanded row. A throw from that component's `invalidate` is dropped: the row is drawn again as usual, with whatever the component then renders.

On any of these rows, a component may ask for a repaint of its row from `invalidate`. Until that call returns, no component of the row is invalidated again.

## Defaults and `verbosity`

Default configuration uses `language: "en"`, `verbosity: "medium"`, `default: { mode: "compact" }`, `grouping: { enabled: true, kinds: ["*"] }`, and `thinking: { mode: "compact", liveStatus: true }`:

- `verbosity: "medium"` (default): `edit` uses `diff` (title plus up to two changed lines on a standalone row) and joins activity runs; `Agent`, `plan_mode_question`, `plan_mode_complete`, `exit_plan_mode`, and `request_plan_review` stay `native` unless their owner extension registers them as quiet block-row members via `pi-harness:block-rows:v1:query`; all other stock and harness tools (including `codemode`, `get_subagent_result`, `steer_subagent`, and `stop_subagent`) resolve to `compact` and participate in inter-message activity grouping.
- `verbosity: "low"`: `edit` also compresses to `compact` and joins inter-message activity cards; `Agent` and plan-mode tools stay `native` unless registered as block-row members.
- `verbosity: "high"`: all tools resolve to `native` unless explicitly overridden under `tools`, and thinking compaction and live status stay off.

## Thinking Summaries and Live Reasoning Status

Configured via `thinking: { mode: "compact" | "native", liveStatus: boolean }` (also controllable via `/compact-tools thinking compact|native` and the interactive `/compact-tools` settings page):

- **Hidden-thinking suppression**: in `compact` mode (at `low` or `medium` verbosity), calls `ctx.ui.setHiddenThinkingLabel("")` so Pi `1.10.0` skips hidden-thinking rows and spacers when `hideThinkingBlock: true`. Switching to `native` or `verbosity: "high"` restores `undefined`.
- **Live reasoning status** updates Pi's editor border with the latest `**Heading**` or opening sentence while `liveStatus: true`. Once a tool call or visible text appears, later thinking blocks in the same message leave the border alone. The next assistant message can show a fresh headline. Message end, agent end and session shutdown clear it.
- **Expanded thinking Markdown**: registers a read-only `assistant-thinking` Markdown transformer via `pi.registerMarkdownTransformer`. At `medium` verbosity, bare multi-part `**Heading**` summaries collapse onto one line (`**Step 1** · **Step 2**`) and `**Heading**\n\nBody` padding tightens while preserving full reasoning text; at `low` verbosity, parts collapse to `**Heading** — first clause…`; in `native` mode or `high` verbosity, Markdown passes through unchanged.
- **Presets**: `quiet` and `balanced` use `{ mode: "compact", liveStatus: true }`; `verbose` uses `{ mode: "native", liveStatus: false }`.

## Harness Tool Summaries

Built-in one-line English summarizers cover stock tools (`read`, `write`, `edit`, `grep`, `find`, `ls`, `bash`, `powershell` -- preferring `toolSummary` over raw `command` and showing `ctrl+b bg` while running when `canBackground` is set) and harness tools:

- **Read ranges**: a whole-file `read` shows its line count, a partial one its range (`41-80`), and a single line its position once (`L7`). The file size follows when Pi cut the output short and declares it (`1-2000/2500`). A read that `limit` stopped shows no size, because Pi states the remaining lines only in a sentence for the model
- **Counts from declared data**: ranges and counts for `read`, `grep`, `find` and `ls` come from the call arguments and the `details` Pi declares (`truncation` and the limit fields), never from the wording of the notices Pi appends to tool output. A `find` or `ls` that stops at both its limit and the byte cut counts the rows Pi kept. An empty `grep`, `find` or `ls` result is still recognised by the sentence Pi returns for it
- **Codemode & subagent helpers**: `codemode` (leading `//` comment, distinct `tools.<name>(` calls, or first code line; `N calls` / `N failed` stats; strips boilerplate `Script (completed|failed)` / `Wall time` / `Output:` envelope from previews), `get_subagent_result`, `steer_subagent`, `stop_subagent` (`@handle` or `agent_id` target; `waiting…`/`checking…`/status or `steered`/`stopped`)
- **Planning & orchestration**: `update_steps` (`N/M done` with failed and skipped counts before the active or next pending title, using full outcome labels when settled), `manage_task`, `schedule`, `monitor_start`, `monitor_read`, `monitor_stop`, `goal_update`, `orchestrator_checkpoint`
- **Git & GitHub**: `git_status`, `git_diff`, `git_log`, `git_show`, `git_commit`, `git_worktree_*`, `gh_*`
- **Language & remote tools**: `cargo_*`, `py_*`, `ssh_exec`, `ssh_pull`, `ssh_push`, `resource_snapshot`
- **Memory & scratchpad**: `memory_write`, `memory_read`, `memory_search`, `memory_forget`, `memory_restore`, `memory_status`, `memory_consolidate`, `scratchpad`
- **Web, capabilities & routing**: `web_search`, `fetch_content`, `get_search_content` (readable `url`/`query`/`title` or 8-char `responseId`, string or array `findText`, `@offset`, and `matchCount`/`resultCount`/`returnedChars` stats), `source_check`, `search_tools`, `list_capabilities`, `promote_tools`, `demote_tools`, `subscription_usage`

## Transcript Painter

`openTranscript({ session, tui, host })` from `@nredd/pi-compact-tools/transcript` returns a component that draws another session, such as a subagent's, with Pi's own row components. `session` is that session, `tui` the terminal that shows it and `host` the `pi` of the showing session. It replays the saved entries and the turn in progress, then follows the session's events. It owns row order, spacing, expansion (`toggleExpanded`) and row cleanup; call `dispose` when the view closes. Scrolling and the frame around it are the caller's.

- Settings (`outputPad`, `hideThinkingBlock`, `terminal.imageWidthCells`, `markdown.codeBlockIndent`) come from `host.getSettings()`. Theme comes from Pi
- Tool, message and entry renderers come from the drawn session. A tool's missing renderers are filled from the built-in of the same name, and the compact-tools layer is taken off, so without a grouping answer that session's compact-tools changes nothing
- On `pi.events` the painter emits `pi-harness:transcript-rows:v1:query`; the first complete `TranscriptRows` answer groups its rows. compact-tools answers it with its grouped rows
- The text of an expanded tool result is cut to 16,000 characters: what a renderer is handed, a body opened by clicking, and a result whose renderer draws nothing. The exceptions are listed below
- A failure never reaches the caller. If grouping throws, grouping is dropped, the rows are rebuilt as Pi's and one error line says so. A throw from a tool's own renderer or component leaves grouping on, and a row that throws while rendering shows its literal text until it renders again without throwing

Known differences from the main transcript:

- Mermaid diagrams show as source
- Pi's cache-miss, cache-warming, reasoning-drop and compaction-cost notices are absent. Calls stay in one group where the main transcript ends a run for them: at a cache-warming notice, and at every turn while the cache-miss or reasoning-drop notice is on
- An errored turn has no `/bug` hint line
- Images are not drawn. Where the main transcript draws one below a tool row, this one has only what the row writes for it, such as `[1 image]`
- The drawn session's own nested `Agent` rows are not grouped with the calls around them
- A tool renderer resolver that loads before compact-tools and answers by itself replaces compact rows in the main transcript only. An expanded lone row here draws with its renderers, under the compact one
- A card from an entry renderer that does not declare itself, as described near the top of this page, splits a run here and not in the main transcript
- The 16,000-character cap of an expanded result also applies where the main transcript draws more:
  - a body opened by clicking, and a result whose renderer draws nothing: up to 64 KiB there
  - a result whose renderer throws, or whose tool the session no longer knows, while grouping is on: the main transcript draws all of it and the painter cuts it, even for a call on a row of its own. Without a grouping answer the painter draws all of it too
  - a closed preview, when the cap falls within the first four lines of a result: the line it falls in can be cut short, and the truncation note takes any preview line left after it
- Output that Pi draws itself, such as a `!` command, and a diff that a renderer draws from `details` are not capped
- A transcript opened after a compaction puts the summary first, as the main one does after `/reload`
- A shell command you run in that session, and the branch summary left by moving in its tree, appear when the transcript is next rebuilt: Pi sends no session event for them
- Partial output produced before the transcript was opened is missing until the next update
- Thinking summaries follow the drawn session's extensions and settings

## Checks Against Stock Pi

- `tests/host/transcript.test.ts` drives stock `InteractiveMode` in a headless terminal and asserts on the painted rows: one row for a run across turns, no row for a hidden call or hidden thinking, a split at each thing Pi draws between two calls, and the same rows after `/reload` and a resume. A Pi release that draws something new between tool rows, or stops drawing a listed element, fails there
- `tests/host/painter.test.ts` compares the painter with stock `InteractiveMode`, in raw ANSI and blank lines, one case per row rule and once for a painter opened at every session event
- `tests/host/transcript-parity.test.ts` compares the painter with stock `InteractiveMode` with grouping on, and has a case for each known difference of the [Transcript Painter](#transcript-painter) that changes rows
- `tests/stock-results.test.ts` runs stock `read`, `grep`, `find` and `ls` on real files and checks the row stats and the hidden-line hint of an expanded `read`, so it needs `rg` and `fd` on `PATH`

## Shared Row Look

`src/row.ts` is one of this package's two exports, `@nredd/pi-compact-tools/row`: the status bullet (`○` while working, `●` once settled, in the success, error or dim color), the red `✗` of a failed or interrupted row that keeps its own wording, the two-column indent that rows narrower than 32 columns give back, and `clipRow`, which fits a styled row to its width. `subagents` and `plan-mode` draw their own tool rows with it, so a quiet row looks the same whoever owns it. They bundle the file into their generated runtime; it imports stock Pi only and no other module of this package.

`src/transcript.ts` is the other, `@nredd/pi-compact-tools/transcript`, under the same rule. It is the painter described under [Transcript Painter](#transcript-painter).

A collapsed failed row has no background in any density. An expanded row or card, a `preview` or `diff` row that did not fail and an export snapshot keep a background. Each is painted by a plain theme background around text cut with `clipRow`. Stock truncation ends every style at its ellipsis, the background included. `clipRow` measures and cuts with stock Pi's public width utilities and ends only the text styles there, so the block reaches the right edge and no code reads the escape sequences stock Pi writes. A line that another extension's renderer draws inside an expanded row is shown as written: if that renderer ends every style itself, the shade stops there, as it does in stock Pi.

`isExportCall` tells a call that stock Pi renders for `/export` from a live row, by the render context the exporter passes. Every package asks it instead of keeping its own copy of the flags. `tests/export.test.ts` runs a turn in a real session and exports it with stock Pi's exporter, so a change in what the exporter passes fails that test.

## Configuration Path

Config resolution checks paths in order:

1. `PI_COMPACT_TOOLS_CONFIG` environment variable (when set and non-empty)
2. `<agentDir>/pi-compact-tools.json`
3. Legacy fallback `<agentDir>/extensions/pi-compact-tools/config.json` (when the primary file is absent)

## Attribution

This package derives from [`moonqianqiu/pi-compact-tools`](https://github.com/moonqianqiu/pi-compact-tools) version 0.7.11. The original authorship and [MPL-2.0 license](LICENSE) are retained. Local changes adapt the source, tests, defaults, and summarizers to stock Pi `1.10.0` and this repository.
