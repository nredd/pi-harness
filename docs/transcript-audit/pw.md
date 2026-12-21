# Plan mode and web access: partial audit

This is not the exhaustive #1933 inventory. The few cases below have limited runtime checks; the remaining plan-mode and web-access paths and operating modes still need inventory and runtime probes. Do not use this document as evidence that the slice is complete.

| Producer and trigger | Transcript | Transient UI / stderr | Session and reload | Next model request | Evidence, disposition and owner |
| --- | --- | --- | --- | --- | --- |
| `packages/web-access/src/index.ts` `/search`, no owned stored results (near line 2795), invoked twice at TUI idle | Stock notification appears in the live viewport. | `ctx.ui.notify` paints the notification; no stderr assertion was made. Resize after a subsequent answer retained the answer, but notification clearing was not asserted. | The notification text was absent from session JSONL and session messages after reload. | The notification text was absent from the faux provider's next request context. No assertion was made about its system prompt or tool definitions. | **Runtime-verified, limited to TUI idle and these observations.** Preserve discoverability while deciding an appropriate non-transcript diagnostic surface. Owner: #1929; inventory tracking: #1933. Print, JSON, RPC and streaming remain unverified. |

Probe: `packages/test-lib/tests/transcript-audit-pw.test.ts`, using the real web extension and a synthetic empty configuration and faux provider. Notification text is a synthetic, non-secret assertion.

## Plan-mode contract (partial)

| Producer and trigger | Transcript | Transient UI / stderr | Session and replay | Next model request | Evidence, disposition and owner |
| --- | --- | --- | --- | --- | --- |
| `plan-mode.ts:1469-1484`, `mode-contract.ts:33-42`: publish the Plan mode contract after `/plan start` | The persisted custom message has `display: false` and the contract marker is absent from the live viewport. | Mode status and notifications are separate paths; not asserted by this probe. No stderr assertion. | The real host persisted `plan-mode-transition` in JSONL; the branch after reload still contains its contents. | The faux provider received the contract content in its next request. `display: false` is **not** context exclusion. | **Runtime-verified for idle TUI.** Intentional model control, preserve unless the owner decides otherwise; #1931 and #1933. Streaming, print, JSON, RPC, error and repeated-transition behavior remain unverified here. |
| `plan-mode.ts:1091-1110`: `context_with_system` reconciles the contract against current state before a request | No independent transcript row is created by a context transform. | No independent UI or stderr output is produced in this hook. | This return value transforms request context, not stored session entries; the separately published contract can persist. | Reconciles a missing or stale Plan/normal contract into the returned messages. | **Source-only.** Runtime probe above confirms the next request contains a contract, but does not isolate this fallback. Owner #1931 / #1933. |
| `plan-mode.ts:461-481`, `completion-tool.ts`: synthetic `plan_mode_complete` tool call and dismiss ready chooser | Stock host renders the tool call/result and mounts the ready chooser. This probe did not select Show and does not prove that a `proposed-plan` custom row was created. | The interactive ready chooser appears; no stderr assertion. | The proposal text appears in JSONL and remains in the branch after reload. This check does not isolate the containing entry type. | The next faux provider context contains the proposal text. This check does not isolate which request message carries it. | **Runtime-verified only for the stated idle-TUI path.** Preserve intentional proposal delivery; owner decision #1931, tracking #1933. Other modes, Show, edits and failures remain unverified. |

The Plan probe `packages/test-lib/tests/transcript-audit-pw-plan.test.ts` uses the real extension, stock host and synthetic faux provider.

## Type-check baseline

The test-library TypeScript check fails after importing the real web extension. To distinguish baseline errors, an archive of `39fc29280480d2b29f62968c7cc340c15b4369ee` was type-checked with the same installed dependencies and the new web probe copied in. It reproduces the same errors in `web-tool-core.ts:1373-1443,1832-1929`, `xai-search.ts:192`, and `youtube-extract.ts:96,174`. This does not establish whether the pinned base's original test suite independently imports and checks those files.
