# Plan mode and web access: partial audit

This is not the exhaustive #1933 inventory. Only the case below has been checked end to end; the remaining plan-mode and web-access paths and operating modes still need inventory and runtime probes. Do not use this document as evidence that the slice is complete.

| Producer and trigger | Transcript | Transient UI / stderr | Session and reload | Next model request | Evidence, disposition and owner |
| --- | --- | --- | --- | --- | --- |
| `packages/web-access/src/index.ts` `/search`, no owned stored results (near line 2795), invoked twice at TUI idle | Stock notification appears in the live viewport. | `ctx.ui.notify` paints the notification; no stderr assertion was made. Resize after a subsequent answer retained the answer, but notification clearing was not asserted. | The notification text was absent from session JSONL and session messages after reload. | The notification text was absent from the faux provider's next request context. No assertion was made about its system prompt or tool definitions. | **Runtime-verified, limited to TUI idle and these observations.** Preserve discoverability while deciding an appropriate non-transcript diagnostic surface. Owner: #1929; inventory tracking: #1933. Print, JSON, RPC and streaming remain unverified. |

Probe: `packages/test-lib/tests/transcript-audit-pw.test.ts`, using the real web extension and a synthetic empty configuration and faux provider. Notification text is a synthetic, non-secret assertion. A hidden custom message (`display: false`) is not necessarily excluded from model context; no such message was exercised by this probe.
