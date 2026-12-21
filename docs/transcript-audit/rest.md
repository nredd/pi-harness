# Remaining packages audit (incomplete)

Baseline: pi-harness `39fc29280480d2b29f62968c7cc340c15b4369ee`, stock Pi 1.10.0. This is one verified slice, **not** the exhaustive inventory required by #1933. All other remaining package and non-package paths, modes, triggers and outcomes are unresolved; the candidate index in `../transcript-source-index.md` is not an inventory. Do not treat omitted paths as silent.

## Preset footer request boundary

**Producer and trigger:** `packages/preset/src/index.ts:234-241`: the expanded footer's `turn_start` handler appends a `preset:footer-request` custom entry for each TUI turn. The accompanying `session_start` handler installs the footer only in TUI (`index.ts:263-268`). Footer message listeners observe assistant activity and repaint, and shutdown disposes the poller (`index.ts:243-260`).

**Runtime-verified:** `packages/test-lib/tests/transcript-audit-rest.test.ts` loads the actual `createExpandedFooter` extension into the stock interactive harness with a synthetic provider response and inspects the viewport, JSONL, next outgoing request, resized viewport, and reloaded branch independently. One TUI turn shows the synthetic answer but not the boundary name in the live viewport; JSONL contains the boundary, the outgoing request excludes it, the answer remains visible after resize, and the reloaded branch retains the boundary. This does not establish replayed footer appearance or all footer content, repeated turns, failure handling, streaming behavior, or terminal stderr.

**Other modes:** The `ctx.mode !== "tui"` guards in `index.ts:235,265` are source evidence that these two paths neither append the boundary nor install this footer outside TUI. Print, JSON and RPC execution was not independently verified. The marker is a custom session entry, not a `sendMessage` custom message; do not generalize its request exclusion to hidden messages: `display: false` does not exclude custom messages from model context.

**Disposition and owner:** Preserve footer and request-boundary behavior pending the #1931 owner decision on intentional surfaces. Finish cross-mode, repeated/error and replay verification under #1933. This entry does not cover the router usage event consumer or other preset paths.
