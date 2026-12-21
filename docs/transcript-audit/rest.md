# Remaining packages audit (incomplete)

Baseline: pi-harness `39fc29280480d2b29f62968c7cc340c15b4369ee`, stock Pi 1.10.0. This is one verified slice, **not** the exhaustive inventory required by #1933. All other remaining package and non-package paths, modes, triggers and outcomes are unresolved; the candidate index in `../transcript-source-index.md` is not an inventory. Do not treat omitted paths as silent.

## compact-tools

The extension is render-only with respect to tool execution (`packages/compact-tools/src/index.ts:42-65`); the resolver does not replace tool schemas, arguments or results. The following rows identify independent producer families. `T` = transcript, `U` = transient UI/stderr, `S` = session/reload, `M` = next model request. Source-only conclusions are not live-host assertions. Owner #1933 for unverified behavior, #1929 for notification surface, and #1931 for intentional renderer choices.

| Producer and trigger | T | U | S | M | Evidence, disposition |
| --- | --- | --- | --- | --- | --- |
| `index.ts:115-130` invalid config at TUI session start | stock notification row | stock notification; no direct stderr write here | no explicit entry | no direct change | source-only; keep warning, #1929; no-UI guard skips it |
| `commands.ts:48-49,58-159` `/compact-tools show/reload/group/verbosity/thinking/preset` or bad args | stock notification row | notification; runtime settings may cause row repaint | no explicit entry | no direct change | runtime-verified only for TUI idle `group off`; other branches and streaming/headless unresolved; preserve information #1929 |
| `config-page.ts:443-454,466-497` interactive settings page, save failure, unavailable/throwing custom UI | errors notify stock row | custom page or warning/error notification | no explicit entry; successful settings persist in config, not session | no direct change | source-only; preserve recovery and errors #1929; RPC custom can return unmounted |
| `index.ts:65`, `render/compact.ts:185-354`, `render/group.ts:171-183`, `grouping.ts:734-805` tool rendering, grouping, tool/message events, restored transcript | renders tool call/result rows and exported snapshots, potentially delegates base renderer | repaint during execution | no explicit entry; derives grouping from existing transcript on tree/compaction (`index.ts:134-148`) | no change to tool execution or context by resolver | source-only; #1931 owner choice; live/streaming/reload/error and headless need probes |
| `index.ts:102-105`, `thinking.ts:74-78,136-177` assistant thinking transformation and live status | compacted thinking display according to config | hidden label and working-message updates, cleared on visible output/end | no explicit entry | no direct change | source-only; #1931 owner choice; streaming needs probe |

The real-extension TUI probe in `packages/test-lib/tests/transcript-audit-rest.test.ts` observes the `group off` notification on the live viewport and independently checks JSONL and the next faux-provider context do not contain it. It does not establish stderr or other modes. No direct `sendMessage`, `sendUserMessage`, `appendEntry`, prompt/context hook, stdout or stderr write was found in `packages/compact-tools/src`; indirect host effects remain as above.

## Preset footer request boundary

**Producer and trigger:** `packages/preset/src/index.ts:234-241`: the expanded footer's `turn_start` handler appends a `preset:footer-request` custom entry for each TUI turn. The accompanying `session_start` handler installs the footer only in TUI (`index.ts:263-268`). Footer message listeners observe assistant activity and repaint, and shutdown disposes the poller (`index.ts:243-260`).

**Runtime-verified:** `packages/test-lib/tests/transcript-audit-rest.test.ts` loads the actual `createExpandedFooter` extension into the stock interactive harness with a synthetic provider response and inspects the viewport, JSONL, next outgoing request, resized viewport, and reloaded branch independently. One TUI turn shows the synthetic answer but not the boundary name in the live viewport; JSONL contains the boundary, the outgoing request excludes it, the answer remains visible after resize, and the reloaded branch retains the boundary. This does not establish replayed footer appearance or all footer content, repeated turns, failure handling, streaming behavior, or terminal stderr.

**Other modes:** The `ctx.mode !== "tui"` guards in `index.ts:235,265` are source evidence that these two paths neither append the boundary nor install this footer outside TUI. Print, JSON and RPC execution was not independently verified. The marker is a custom session entry, not a `sendMessage` custom message; do not generalize its request exclusion to hidden messages: `display: false` does not exclude custom messages from model context.

**Disposition and owner:** Preserve footer and request-boundary behavior pending the #1931 owner decision on intentional surfaces. Finish cross-mode, repeated/error and replay verification under #1933. This entry does not cover the router usage event consumer or other preset paths.
