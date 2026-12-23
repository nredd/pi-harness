//! Protocol types for the pi-computer-use Windows helper.
//!
//! This crate provides the JSON-lines protocol types used to communicate
//! between the TypeScript host and the Rust helper binary.

pub mod capture;
pub mod desktop;
pub mod error;
pub mod freshness;
pub mod guard;
pub mod input;
pub mod protocol;
pub mod refs;
pub mod state;
pub mod uia;
pub mod window;

pub use error::{ErrorCode, ProtocolError};
pub use protocol::{Request, Response};

/*
PI_DOCS_REFERENCE_BEGIN reference/platforms/windows

`windows-bridge.exe` is the native helper for the root-forest Windows backend. It is spawned by the TypeScript helper client and speaks stdin/stdout JSON-lines protocol version **6**.

## Backend contract

The TypeScript Windows backend is intentionally stateless. It forwards root-forest seam calls to the Rust helper:

- `listRoots({ pid? })`: cheap HWND metadata only, plus `instanceUnavailable` when the window could not be bound to a verifiable instance, and `complete` indicating whether every visible window (or PID-scoped window) could be enumerated and read completely. `rootRef` is issued per HWND and instance tag. Roots do not fabricate pairing or sheet counts; HWND/class/style diagnostics live under `metadata` when useful.
- `look`: atomic observe result with `lookId`, outline, window payload (`rootRef`, `kind`, frame, scale), and optional image. Menu/outline-only roots omit `image`; coordinate acts against those roots fail with `coordinate_unavailable_for_root`.
- `act`: forwards the typed `PlatformActRequest` whole. The helper validates `lookId`, resolves refs from helper-owned look state, applies policy, executes, and returns honest outcome/evidence plus `performed.deltaSource` and shallow `rootDelta`.
- `uiaReadText` / `uiaWaitFor`: helper-side live UIA reads/polls. No TypeScript screenshot polling or module-level element state is used.

## Root metadata

Windows roots are top-level HWNDs:

- `#32768` class => `kind: "menu"`
- `#32770` class => `kind: "dialog"`
- owned popups => `kind: "popover"`
- other HWNDs => `kind: "window"`

The helper declares per-monitor-v2 DPI awareness at startup and reports `scaleFactor = GetDpiForWindow(hwnd) / 96`.

## Refs, actions, and deltas

Observed `@e` refs store UIA RuntimeId and AutomationId metadata. RuntimeId is authoritative; a reused AutomationId cannot revive a removed element. Ref-targeted actions resolve a live `IUIAutomationElement` first:

- `press`/`click`: `InvokePattern`, then `TogglePattern`, then `SelectionItemPattern`, then `ExpandCollapsePattern`, then LegacyIAccessible default action; successful pattern grounding reports `grounding: "description"`, `delivery: "ax"`. Coordinate fallback is blocked by `ax_only` and preflights occlusion with `ElementFromPoint`.
- `setText`: `ValuePattern.SetValue`, then `CurrentValue` read-back for nonpassword targets. Exact read-back is `worked`; a different value is `didnt` with the observed `evidence.value`, not a claim that nothing changed. Password writes return `unknown` without read-back or value evidence. A failed mutating/read-back API is uncertain and never replayed.
- `scroll`: `ScrollPattern` where exposed; wheel fallback is raw input and policy-gated.
- `typeText`, `keypress`, `drag`, `moveMouse`, and coordinate targets remain raw input and report `unknown` unless verified.

`readText` resolves the live element and reads TextPattern → ValuePattern → CurrentName. `waitFor` polls the live UIA subtree at about 150ms intervals and reports `complete: true` only when a `gone` walk finished without truncation or unread nodes (or `complete: false, incomplete: true` on an undecided timeout). Both require the admitted `pid` and `windowId`, and `waitFor` without `lookId` also requires the exact `rootRef`; each read and poll checks that the HWND is still the window instance that ref or the owning look was issued for (PID, process creation time and instance tag) before acquiring the UIA root, after acquiring it and after the walk, and returns `root_stale` otherwise.

Discovery uses a selected-subtree UIA event registration and a bounded raw-view walk (at most 200 nodes and 64 levels within a 1.5-second traversal budget), never provider-side `FindAll(Subtree)` or a global screen-reader setting change. UIA connections/transactions have 500-ms limits. Coordinate fallback (`main.rs` `coordinate_fallback`) derives its points from a live UIA snapshot of the target, requires valid current bounds within the owning window and successful hit testing of every point, and revalidates them immediately before input. Errors refuse before input; cached screenshot bounds are never used. `coordinate_fallback` calls `live_ref_target` (which calls `guard::validate_live_target`), `guard::validate_path` for a revalidation inside the mutation, `guard::deliver_path` (which itself calls `validate_path`) and `guard::observe_after_delivery`. The headless live-target tests in `tests/guard_tests.rs` cover `validate_live_target` and `deliver_path`; they do not cover `coordinate_fallback`'s own sequence of revalidating before and again inside the mutation, the HWND-bound snapshot read or the centre-point arithmetic in `main.rs`, so they do not prove that production delivers to the final rectangle. A readable fixture label does not establish screen-reader-dependent discovery: the scoped event registration and bounded walk exist in source, but no rich-app run shows they surface labels that need a screen reader.

Open evidence (#983): no native wrong-desktop, wrong-session or integrity refusal evidence; no production post-activation freshness, stale-frame, DPI-scaled or negative-origin acceptance; no two-session input queueing evidence; no Windows run at this source or Windows ARM64/WSL2 desktop acceptance.

Window/session/desktop and mandatory-integrity checks precede mutation. Every single action delivery, including semantic UIA admission, takes a session-local named Win32 mutex, as do complete foreground batches. A five-second wait or abandoned owner refuses without replay. This kernel lease is not the WSL transport's persistent uncertain-delivery fence. Diagnostics advertise `fail-closed-live-target-v1`; protocol `6` (window-instance-bound roots, looks and owner-bound `uiaReadText`/`uiaWaitFor`) and architecture `1`.

Root deltas are baselined at act time. The helper polls a cheap top-level HWND signature for early settle (`deltaSource: "win-poll"`), then takes short catch-up snapshots before returning the final full before/after diff. If no change is seen before the cap, it returns the full snapshot timeout path (`"snapshot"`).

## Protocol

Request envelope:

```json
{ "protocolVersion": 6, "id": "req_1", "cmd": "listRoots", "args": {} }
```

Response envelope:

```json
{ "protocolVersion": 6, "id": "req_1", "ok": true, "result": { } }
```

Diagnostics (`cmd: "diagnostics"`) returns the protocol version and helper process metadata. The TypeScript backend rejects a mismatched version with a “Restart Pi …” error.

## Remote acceptance notes

- **Item 5 / menus:** click Notepad's File menu, read `rootDelta`, then observe the `appeared` root's `ref`. Menus are separate roots; observing the original Notepad window will not show the menu contents.
- **Item 7 / occlusion:** record element coordinates from a fresh look, cover the window, then issue a coordinate act (`target: { "x": ..., "y": ... }`, `policy: "default"`). Expect `occluded_target`. Ref-targeted acts may re-resolve and do not exercise this coordinate preflight path.
- **Item 8 / ref re-resolve:** fresh look, capture any element ref, move the window, then act on the same ref with the same `lookId`. RuntimeId/AutomationId re-resolution should succeed with refound semantics, not `stale_ref`.
- **Pressability smoke:** a fresh look at Win11 Notepad must show `canPress: true` on menu bar items and buttons. If not, attach the raw outline dump so the capability matrix can be inspected.

## Local constraints

- Local child process only; no service, socket, or network listener.
- Helper path: `%USERPROFILE%\.pi\agent\helpers\pi-computer-use\windows-bridge.exe`.
- UIAccess/elevated-window limitations are reported as errors; there is no interactive permission grant loop.
PI_DOCS_REFERENCE_END
*/
