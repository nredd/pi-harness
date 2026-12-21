# Transcript and context audit (incomplete)

Baseline: pi-harness `39fc29280480d2b29f62968c7cc340c15b4369ee`, stock Pi 1.10.0. This is a partial source review, not the completed inventory required by #1933. Synthetic idle-TUI, streaming-TUI, print and JSON probes have been executed, as described below. The issue descriptions report earlier offline probes, but those are not reproduced here. Unlisted paths and outcomes are unresolved, not evidence of no output. No production behavior or owner policy has been changed.

## Synthetic idle-TUI runtime probe

`packages/test-lib/tests/transcript-audit.test.ts` runs stock Pi with a synthetic extension and faux provider. After an idle command emits a notification plus visible and hidden custom messages, the live screen contains the notification and visible message, but not the hidden message. After a user turn, the session JSONL and next faux-provider request contain both custom messages and exclude the notification. The probe also resizes the terminal and reloads the session; the answer remains visible after resize and the hidden message remains in session messages after reload. Evidence class: **runtime-verified**, for this synthetic idle-TUI scenario only; owner #1933. It does not establish behavior for any particular production call site, streaming, headless modes, compaction, or queued delivery.

`packages/test-lib/tests/transcript-audit-streaming.test.ts` separately holds a faux-provider response open and queues a visible custom message with `deliverAs: "followUp"` and `triggerTurn: true`. The first outgoing request excludes it; the second includes it, and the terminal and session JSONL contain it. Evidence class: **runtime-verified**, for this synthetic streaming scenario only; owner #1933. This does not establish the behavior of a production wakeup or other modes.

`packages/test-lib/tests/transcript-audit-headless.test.ts` invokes stock `runPrintMode` with a faux-provider session and a minimal runtime-host stub. In text mode, stdout contains the answer but neither custom message; in JSON mode, stdout contains the answer and both visible and hidden custom messages. In both modes, session JSONL and the next provider request contain both messages and exclude the notification; stdout excludes the notification. Evidence class: **runtime-verified**, for these synthetic in-process paths only; owner #1933. This is not an end-to-end CLI or RPC test, and does not independently capture stderr.

## Evidence and immediate dispositions

`Source-only` below describes code inspected at the baseline, not independently observed rendering, persistence, replay, or provider traffic. Mode-dependent host behavior must be verified separately. `Unresolved` means the property was not established here.

| Producer and trigger | Modes and output channels | Session and next request | Evidence; disposition and owner |
| --- | --- | --- | --- |
| `packages/session-kit/src/output.ts` `say`: `/diff` and `/stats` reports and errors | Print: info to stdout, other levels to stderr. JSON: visible `sendMessage`, no turn triggered. Other modes: `ctx.ui.notify`; actual RPC delivery is host-dependent. | JSON custom message is not a context-exclusion mechanism. Persistence, replay, and request contents need independent probes here. | Source-only; preserve interface pending #1930 decision. Issue #1930 reports an earlier `/diff` JSON persistence and next-request reproduction; it is not a reproduction by this audit. |
| `packages/subagents/src/index.ts` `presentRoster`: roster/audit output | With UI, notify; without UI, visible `sendMessage` without triggering a turn. Exact mode-specific delivery unresolved. | Custom message may enter model context; actual session/replay/request behavior unresolved. | Source-only; #1930 must reproduce the headless roster path, independently of `/diff`. |
| `packages/subscription-router/src/index.ts` `/router status` | Calls `ctx.ui.notify` with report text. Live and headless rendering unresolved. | Do not infer persistence or next request from the call alone. #1931 reports an earlier offline observation that the status dump was absent from the next request; not reproduced here. | Source-only; interactive report belongs to #1926; diagnostics policy #1929. |
| `packages/subscription-router/src/index.ts` `before_agent_start` | No report notification from this hook; when providers exist, writes a distinct cached, coarse usage and guidance section into system prompt options. | Changes the next system prompt; persistence/replay of the hook's inputs unresolved. This is not the `/router status` notification. | Source-only; retain pending explicit #1931 owner decision. |
| `packages/session-kit/src/goal/index.ts` and `loop/index.ts`: nudge / scheduled loop | `sendUserMessage`; goal additionally gates one path on idle TUI or RPC; loop enables template expansion. Streaming and other mode delivery need separate examination. | User-role delivery and potential new turn, not merely a visual notification. Exact queue, replay and next request unresolved. | Source-only; preserve wakeup and delivery, owner #1931. |
| `packages/session-kit/src/watchdog/index.ts` and `tasks/wakeup-outbox.ts`: wakeups | Custom-message delivery exists; watchdog requests a follow-up turn. UI, queue and other mode behavior unresolved. | Context, persistence, replay and eventual delivery unresolved. | Source-only; preserve wakeups; owner #1931. |
| `packages/plan-mode/src/plan-mode.ts` and `presentation.ts`: plan, handoff, review and edit messages | Custom-message and user-message producers plus plan widget and custom renderers. Exact trigger and visibility vary by path. | Potentially affects turns and model context; queue, persistence and replay need path-by-path verification. | Source-only; preserve plan contracts and handoffs; owner #1931. |
| `packages/web-access/src/index.ts`: activity and followups | Activity widget and multiple custom-message call sites. Individual triggers, modes and visibility unresolved. | Persistence and context unresolved by call-site listing. | Source-only; preserve followups; owners #1928 and #1931. |
| `packages/subagents/src/index.ts`, `agent-manager.ts`, `ui/fleet-list.ts`: fleet activity and completions | Widget, custom messages and error logging are present; exact triggers and rendering unresolved. | Records are appended using `subagents:record`; full replay and message delivery unresolved. | Source-only; approved completion placement alongside compact activity is #1899; other wakeup/persistence choices remain #1931. |
| `packages/todo/src/index.ts`: step state | Appends state entries; claimed/unclaimed `/steps` rendering and hint fallbacks unresolved. | State persistence exists; replay and request inclusion unresolved. | Source-only; hint bug #1932; audit remaining paths #1933. |
| `packages/preset/src/index.ts`: preset footer and request state | Footer/status composition and `appendEntry` exist; event consumers and every mode unresolved. | Replay and next request unresolved. | Source-only; finish preset and event-consumer inventory in #1933. |
| `packages/deferred-context-engine/src/index.ts`, `render.ts` | Notifications, prompt hook, and tool renderers exist. Specific triggers and output per mode unresolved. | Prompt/tool selection, session, replay and request impact unresolved. | Source-only; interactive work #1928 and #1899; audit #1933. |
| `packages/dev-tools/src/resource/index.ts`, `git/merge.ts` | Prompt hook exists; merge helper contains an error log. Runtime stderr ownership and host display unresolved. | Session and next request unresolved. | Source-only; diagnostics #1929; audit #1933. |
| `packages/memory/src/index.ts` | `before_agent_start` hook exists; trigger-specific effects and output unresolved. | Prompt, session and replay effects unresolved. | Source-only; #1928 and #1933. |
| `packages/computer-use`, `resource-sampler`, `compact-tools`, `test-lib` | Not yet traced; test-lib is a fixture library, not evidence that its consumers are silent. | Unresolved. | Unresolved; complete #1933 before calling any path no-output. |
| Non-package preset wiring, shared helpers, event consumers and stock exception handlers | Not yet comprehensively traced. | Unresolved. | Unresolved; #1933. |
| `session-kit/src/config.ts`, `subagents/src/agent-manager.ts`, `web-access/src/index.ts` | Source includes `console.error` paths; whether output bleeds into a live TUI or goes to captured stderr depends on host and launch context. | Do not infer session or model effects. | Source-only; investigate severity and stock-owned versus extension-owned rendering under #1929. |

Stock Pi extension documentation describes `sendMessage` custom messages as participating in LLM context. In particular, `display: false` is not a promise of exclusion from the model. Visibility, persistence, replay and model context must be measured independently, including after compaction and queued delivery.

## Owner decisions proposed, not approved

### #1930: headless inspection interface

All choices require owner approval and stock-host feasibility tests before implementation:

1. **Versioned structured RPC response/event** containing report kind, severity, content and correlation identifier. Good for machine consumers, but stock RPC extension support and request correlation must be demonstrated; an unrecognized event could break clients.
2. **Versioned JSON output record** on stdout, with errors represented as structured records rather than mixing arbitrary text into the stream. Good for line-oriented consumers, but introduces a schema and compatibility/migration burden; host support must be verified without bypassing stock APIs.
3. **Print mode text on stdout, errors on stderr** preserves the existing human-facing convention, but cannot replace structured RPC/JSON delivery. Existing consumers require compatibility checks.
4. **Keep custom messages temporarily** preserves existing consumers but also keeps persistence/context contamination. Hiding the row with `display: false` does not fix that.

Recommendation for owner decision: use a versioned, correlated structured result in RPC/JSON only if stock public APIs can actually deliver it without session entries; preserve print's stdout/stderr split. Specify rollout and compatibility with existing consumers first. If stock Pi cannot support a non-session channel, document that limitation and negotiate the interface rather than silently dropping or redirecting reports. Verify content, errors, session JSONL, replay and outgoing request independently.

### #1931: message-class policy

These are recommendations, not approvals. Persistence and context below describe proposed expectations, not verified current behavior. Every row remains an owner decision except the already approved placement noted below.

| Class | Proposed live surface | Proposed persistence | Proposed model context | Decision |
| --- | --- | --- | --- | --- |
| Tool call and result rows | Keep visible and expandable | Preserve history | Preserve tool protocol and results | Owner decision required |
| Subagent completion | Alongside compact activity, with details and delivery preserved | Preserve existing history | Preserve existing delivery until separately decided | Placement approved in #1899; persistence/context changes require owner |
| Subagent wakeup and parent handoff | Visible or clearly signaled; no loss of details | Preserve delivery/history | Preserve required model input | Owner decision required |
| Plan handoff, contract, edit and review | Visible, with details accessible | Preserve history | Preserve instructions and handoff | Owner decision required |
| Web followup / user-directed action | Visible or clearly signaled | Preserve history | Preserve actionable input | Owner decision required |
| Goal, loop, monitor and scheduled wakeups | Visible enough to understand an automatic turn | Preserve delivery and history | Preserve required wakeup input | Owner decision required |
| Report-only output | Transient inspector in TUI; explicit non-session headless result | No report message entry | Exclude report text | Owner decision required; #1930 for interface |
| Hidden custom message | Do not treat hidden as absent | Explicitly choose per message | Explicitly choose per message; `display: false` is insufficient | Owner decision required |
| Router cached-usage system-prompt section | No transcript row required | Not a substitute for session history | Retain until owner decides whether guidance belongs in system prompt | Owner decision required, distinct from `/router status` |
| Lifecycle and operational diagnostics | Severity-based surfaces below | Durable only where recovery/audit requires it | Exclude incidental diagnostics unless needed for recovery | Owner decision required |

### #1929: diagnostic surfaces

Recommendations require owner approval and stock-Pi validation; none authorizes hiding a warning or error.

| Severity / kind | Candidate surface | Required safeguards |
| --- | --- | --- |
| Routine progress and success | Replaceable status or activity widget | Clear completion and repeated-event behavior; accessible details; no unbounded transcript growth |
| Warning or recoverable failure | Prominent transient notification plus inspectable details | Keep visible long enough, preserve recovery action, deduplicate without losing distinct failures |
| Fatal or permission-blocking error | Explicit modal/confirmation or persistent actionable error surface | Never suppress delivery; test no-UI and concurrent failures; preserve exit status and stderr conventions |
| Background completion | Compact activity and details, or explicit notification if action needed | Preserve timing, delivery, batching and replay where applicable |
| Headless diagnostics | Mode-specific structured error/event or stderr as contract permits | Keep JSON/RPC framing intact; test disconnected clients and no-UI; do not change established consumers silently |

Stock host exceptions and extension stderr are separate from extension notifications. Verify actual terminal bleed, resize, session replacement and repeated/concurrent events before selecting surfaces.

## Completion gap

The complete #1933 matrix must enumerate every production package and relevant non-package path, every producer/trigger/mode including no-output paths, each output plane and owner/disposition. It must reproduce representative synthetic fixtures with the local faux provider across idle and streaming TUI, print, JSON and RPC, including empty/error, resize, repeat and reload. Inspect live render, session JSONL/replay, and the next request independently, including stdout, stderr, tools, compaction, hidden messages, queued and child delivery. Apart from the synthetic checks above, those runtime checks have not been performed here; #1933 is not complete.
