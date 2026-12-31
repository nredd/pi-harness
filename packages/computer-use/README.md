# pi-computer-use

`@nredd/pi-computer-use` lets Pi agents observe and control desktop apps and CDP browser pages.
This workspace is a fork of `injaneity/pi-computer-use`; see [Upstream](#upstream).
Managed browser shutdown shares concurrent cleanup of its temporary profile; failed removal stays
tracked for synchronous exit cleanup. This serializes removal attempts, not a proven fix for a
historical browser-profile leak.

## Install

```bash
pi install npm:@nredd/pi-computer-use
```

macOS 14+ ships per-architecture helpers. Setup installs at `~/Applications/pi-computer-use.app`
(or preserves an existing writable `/Applications/pi-computer-use.app`) and signs locally with the
existing stable keychain identity. Grant Accessibility and Screen Recording to that app. We do not
switch to upstream's CI self-signed bundle: changing signer would require a TCC re-grant.

If permissions stop working, check the resolved app path and grant Accessibility and Screen Recording
to that canonical app in System Settings, then restart the helper and recheck. Existing writable system
installs use `/Applications/pi-computer-use.app` instead. Preserve the local signing identity across
upgrades; a transition between local and release signing can change the designated requirement and
require new grants. A headless macOS test builds two helper versions, installs each as a temporary app
through `setup-helper.mjs` with one disposable self-signed identity, and compares their `codesign`
designated requirements. It does not cover transitions to release signing. Whether TCC grants survive
an upgrade cannot be proven headlessly: it needs a real TCC database and a signed app on a live desktop.
That live permission check is owner-only. Passive status checks do not probe ScreenCaptureKit after a denied preflight;
a successful preflight and capture readiness are reported separately.

Headless Vitest runs use a fake helper path and refuse to launch a helper without
`PI_COMPUTER_USE_LIVE=1`. The live opt-in can trigger TCC prompts and is owner-only. A `--keep-home`
run that connects to the real daemon also requires this opt-in; it enables live suites, so select tests
explicitly and run only on an authorized desktop.

Linux ships its locked Rust crate source, not a binary. Run inside the graphical user's AT-SPI2
session. Source builds are opt-in with `PI_COMPUTER_USE_ALLOW_BUILD=1`, use the user's cache rather
than the npm install directory, and need Cargo plus a C linker. See the
[Linux guide](#linux). Windows source remains in the repository;
Windows helpers and crate sources are not packed. If the Linux helper's input stream fails, in-flight
requests are rejected and the helper is stopped; a later request starts a fresh helper.
Windows helper commands reject with `Operation aborted.` when their signal aborts after sending,
without waiting for the command deadline. Cancellation clears the local pending request, timer and
listener; late replies are ignored. It does not stop native work already sent or kill the helper.
A Windows helper command whose reply is lost after the write rejects with code `reply_lost`: a
deadline (the `Helper command '<cmd>' timed out` message is unchanged), an abort (`Operation
aborted.`), or a helper exit (`Windows helper exited before replying.`; the original error stays on
`cause`, so `cause.code` is still `helper_disconnected`). `reply_lost` means only that no reply
arrived: the write was attempted, so whether the helper ran the command is unknown.
`act_ui` reads it for `act` and `actBatch` only. A per-step `act` stops that step as `unknown` with
`stoppedAt` and keeps the completed prefix; a strict-headless `actBatch` is `unknown` with no step
index. Both say not to replay the transaction, which is guidance, not enforcement. A read-only
command that loses its reply (e.g. a look) is an observation failure, not a delivery question. An
abort before the write (while the helper installs or starts) stays a plain `Operation aborted.`. A
stdin write that fails (e.g. `EPIPE` from a helper that closed its pipe) rejects that command with
the write error, never `reply_lost`, and the stream's `error` is handled.
Deterministic client tests use scripted stdio helpers, not Windows UI or native coverage.

## Windows host control from WSL2

This experimental opt-in selects the Windows backend instead of the default Linux/WSLg backend.
It requires a separately built, trusted native Windows helper; no helper is installed, no shell or
PowerShell is used for transport, and interop and privileges are never enabled automatically.
Build the helper from `native/windows/bridge-rs` in a trusted Windows checkout and independently
verify its provenance and SHA-256. In an interactive WSL guest with interop already available, set:

```sh
export PI_COMPUTER_USE_WSL_HOST=1
export PI_COMPUTER_USE_WSL_HOST_HELPER=/mnt/c/Example/windows-bridge.exe
export PI_COMPUTER_USE_WSL_HOST_SHA256='<verified-64-hex-sha256>'
export PI_COMPUTER_USE_WSL_HOST_LOCK=/mnt/c/Example/shared-input-lease
```

Alternatively, user-global `~/.pi/agent/extensions/pi-computer-use.json` (regular non-symlink
file, never project `.pi/computer-use.json`) can hold a pinned `wsl_host` object provisioned and
verified by `node scripts/setup-helper.mjs --platform wsl-windows` and applied by
`make harness-config WSL_HOST=<file>`:

```json
{
  "wsl_host": {
    "enabled": true,
    "helper": "/mnt/c/Example/helpers/0123456789abcdef/windows-bridge.exe",
    "sha256": "<verified-64-hex-sha256>",
    "lock": "/mnt/c/Example/shared-input-lease"
  }
}
```

Provisioning via `node scripts/setup-helper.mjs --platform wsl-windows --dest /mnt/c/Example`
cross-compiles `native/windows/bridge-rs` from WSL2 and checks these prerequisites before
starting `cargo build`:

- `cargo` (Rust toolchain via [rustup](https://rustup.rs))
- The `x86_64-pc-windows-gnu` rustup target (`rustup target add x86_64-pc-windows-gnu`)
- MinGW-w64 cross-compiler at `/usr/bin/x86_64-w64-mingw32-gcc` (for example,
  `sudo apt install gcc-mingw-w64-x86-64`)

When any prerequisite is missing, `setup-helper.mjs` fails early with actionable install hints.

When `PI_COMPUTER_USE_WSL_HOST=1` is set in the environment, environment variables take
precedence; setting `PI_COMPUTER_USE_WSL_HOST=0` disables WSL host control for that session.
User-global `wsl_host` enforces the same interactive-WSL/non-CI gate, canonical path checks,
SHA-256 verification before each helper start, diagnostics capability checks, effect-time blocklist
forwarding, and shared input-lease safety. `/computer-use` reports `wsl_host: enabled (<path>)`
when active. Configuration inspection uses the transient inspector when available, Pi's editor as the TUI fallback,
the existing host notification in RPC mode, and stderr in print and JSON modes. Configuration warnings, setup confirmations and permission notices
remain visible because they report actions or require attention. Run `node scripts/setup-helper.mjs --platform wsl-windows --verify --agent-dir ~/.pi/agent --json`
(or `--descriptor <file>`) for read-only verification of the pinned binary, PE header, SHA-256
digest, and lease directory.

The executable must be an explicit canonical regular file at most 64 MiB and match the pin before
the helper process starts. It is not checked again while that process runs: Windows refuses writes to
a running executable, and a file swapped in by renaming is never started by that session's transport.
Only a new Pi process, or a session reset (`/new`,
`/resume`, `/reload`) that finds the transport open and idle, starts a new helper and verifies again.
A reset that finds it busy, or closed by a helper exit or fault, a lost reply or a failed diagnostics
check, leaves it closed. The first diagnostics response must match the Windows protocol and architecture and
advertise `fail-closed-live-target-v1`: an old helper is refused even if its digest is pinned.
So is one without `request-deadline-v1` (`provision a compatible helper`): it would accept a command
with no [request deadline](#windows-native-helper-safety). Provision it again (the `--platform wsl-windows`
command above and `harness-config`, or your dotfiles update), then restart Pi.
The helper must also advertise `read-only-session-diagnostics-v1`
and report a nonzero process and session, `WinSta0`, the `Default` input desktop and a nonzero
integrity level before UI commands. Those sampled diagnostics are advisory and can become stale:
they never authorize an action in place of action-time guards. Every
[non-read-only command](#windows-native-helper-safety) requires diagnostics to also advertise
`effect-time-blocklist-v1` and forwards `effectiveWindowsBlockedApps()` (overwriting caller-supplied
`blockedApps` values). Helpers without `effect-time-blocklist-v1` still serve the read-only commands
and refuse every other with `wsl_blocklist_forwarding_unavailable` without retaining the lease. Keep helper and lease parents owner-controlled. Hashing is not Authenticode
and does not protect against same-user replacement between verification and execution. CI cannot opt in.

A refused host command surfaces as `WSL host helper command failed (<code>).`. The code is shown
only when it is a plain identifier (lowercase letters, digits and `_`, at most 64 characters),
otherwise as `unknown`; `app_blocked`, `foreground_required`, `root_stale`, `focus_not_acquired`, `target_not_editable`,
`occluded_target` and `coordinate_blocked` add fixed guidance,
as does a `look` for an image that fails with `capture_failed`, `internal_error`, `target_not_found` or
`input_deadline_expired` (its window may have been restored or raised; a menu never is, but gets the same text).
Neither the refusal's message nor the helper's stderr is surfaced, with one exception: when the helper exits because an
input outcome is uncertain, the lost-reply error names the command, the error code, the helper source position
where the error was raised and the step that made the outcome uncertain (e.g. where input was posted), from a
fixed-format stderr line that carries no message, title or text. With `headless` off, a refusal
after an earlier `act_ui` action ran stops the transaction instead of failing the call, reported
like any other [stopped transaction](#post-action-outcomes) and with the same guidance.

One bounded long-lived JSON-lines process runs with the executable's host-backed parent as its working directory and handles requests without coordinate conversion. Every
participating WSL session must use the same initially absent lease directory on the host volume.
It serializes complete requests and batches, not Windows-native helpers, other automation or human
input: do not run those concurrently. Requests are limited to 1 MiB, replies to 8 MiB and the queue
to 32; the default deadline is 15 seconds, maximum 120. Complete correlated response envelopes
are required. A timeout, disconnect, malformed frame or cancellation after send retains the lease,
reports `reply_lost` and closes the transport; no uncertain action is replayed. Even a clean exit
closes it, so a new helper cannot silently reuse old observations. Focus transfer checks the target
against `blockedApps` before restoring or raising it and tries a zero-input `AttachThreadInput`
handoff before falling back to the guarded `VK_MENU` hint, which refuses to post `Alt`
while a blocked app holds foreground. Restoring and raising post no input, so a focus or capture
failure before the hint is a normal refusal that keeps the helper and releases the lease, although
the window may already have been restored or reordered. Once the hint was posted, any later refusal
of that request is uncertain: the helper exits without acknowledging it, keeping the WSL lease fenced.
A batch refused at its first step with nothing posted keeps the helper even when its closing window
listing then fails: it replies with that refusal.

Never steal or age out a lease. Killing the WSL interop proxy does not prove the Windows helper
stopped. Before manually removing a retained lease, stop all relevant host helpers and verify they
are quiescent. Late filesystem operations may complete after a deadline, including lease creation;
cleanup verifies directory identity but cannot atomically exclude replacement by another process.

Cross-compiled `windows-bridge.exe`, `disposable_windows_fixture.exe`, and the opt-in
`PI_CU_WSL_WINDOWS_LIVE=1 npm run test:wsl-windows-smoke` flow were exercised live over WSL
interop against stock Pi on single-monitor 96 DPI Windows 11 Session 1 (`WinSta0\Default`),
covering bounded UIA discovery/reads, `setText`/`press` actions, pattern-with-coordinate HID
fallback, minimize/restore screenshot capture, `blocked_apps` refusal, concurrent session lock
queueing, and retained-lease preservation. A slow-provider case (`#2096`) delays the UIA provider of one synthetic
control past the deadline: `act` and `actBatch` reply `input_deadline_expired` before the client's timeout with
nothing delivered, also when UIA's own call timeout fails the call (`#2108`), and the same helper then clicks the
control. Keyboard cases (`#2046`) type into the entry field through
the outline root ref and through current focus without a ref, before and after a click, and show that a
refused `typeText` on a button keeps the helper and releases the lease. A menu-bar case (`#2068`) opens the `File`
drop-down with `Alt+F`, shows from the fixture's own state that `Down` and `Escape` arrived and closed the menu without
running a command, and that `typeText` is refused with nothing typed. A context-menu case (`#2081`) opens a
`TrackPopupMenu` menu by right click, reads its items on the `menu` root, chooses one with `Down` and `Enter` and one
by ref, dismisses it with `Escape`, and refuses `typeText`. Root-change cases (`#2106`) observe that menu by the `@r`
ref its `New root` line named, and press a button that replaces its own window: the result says `cause: replaced`, and
`observe_ui` accepts the successor ref its text names. An owned-popup case clicks a popup of the fixture and is
refused (`occluded_target`) on a second process's popup naming the fixture as owner. A click-through case shows that
the window takes a click under a layered, transparent popup, its own or that second process's. A XAML flyout is not built into the
fixture. Mixed-DPI negative-origin multi-monitor desktop
verification remains **NOT RUN**.

The smoke needs a quiet desktop: its fixtures must be able to take and keep the foreground. It uses its own staged
helper copy and lease directory, so it does not serialize with a session on the configured shared lease, and do not
drive the Windows desktop from anything else while it runs. It checks the foreground before each act: with another
process holding it, the act is refused and the run fails with a `CONTENTION:` line. Cleanup stops only processes running from its own staging directory, so other
sessions' `windows-bridge.exe` processes are left alone. It honors `CARGO_TARGET_DIR`.

## Windows native helper safety

The native source is `native/windows/bridge-rs/`. This source change is a sibling of the
opt-in WSL transport (#981), not a second transport. It does not enable WSL interop,
install a helper, change accessibility settings or grant privileges. #673 remains release-gating.

- Protocol `7` (from `6`: adds explicit `isPassword` protected-node outline signaling; `6` made native root refs per window instance and required `rootRef` on `uiaWaitFor` without a look; `5` added admitted `pid` and `windowId` to `uiaReadText` and `uiaWaitFor`; older helpers or clients fail the version check) and architecture `1`. Diagnostics advertise
  `capabilities: ["fail-closed-live-target-v1", "request-deadline-v1"]`. The coordinated WSL client must require
  both capabilities before accepting a helper; an owner-pinned SHA alone does not make an older executable safe.
  Native Windows diagnostics also advertise `read-only-session-diagnostics-v1` and return `pid`,
  `session_id` (Windows session ID), `window_station` and `input_desktop` (names), and
  `integrity_level` (numeric mandatory integrity RID). These fields are **advisory only**, never authorization:
  disconnect and reconnect can occur between the two active-session checks, and state can change after the reply.
  Consumers may refuse a mismatch but must not authorize an action from this sample; action-time desktop and
  session checks remain the sole guard. Failed queries or an inactive endpoint return an error. No privilege,
  desktop or session is changed. Non-Windows test builds do not advertise this capability.
  The literal is a STATIC claim in `diagnostics()`, not derived at runtime from the routes. It is guarded
  by the headless guard tests in `tests/guard_tests.rs` (live identity, every vertex, hit ancestry,
  focus-call refusals, focused-receiver admission; the live-target cases call `validate_live_target` and `deliver_path`, two of the guard functions
  `coordinate_fallback` calls, not `coordinate_fallback` itself) and `src/main.rs` unit tests (reserved-field stripping,
  keyboard-at-point refusal, strict RuntimeIds), plus the actual-helper fixture. Removing a guard
  without removing the literal is a review error, not something the helper detects.
- Ref fallback resolves the observed RuntimeId again, reads current bounds and checks the selected
  window/session/desktop, token integrity and hit-tested ownership before input. Missing, disabled,
  offscreen, occluded, reused or inaccessible elements refuse. No error falls back to screenshot
  coordinates, and no uncertain mutating result is replayed. A reused AutomationId cannot revive a ref.
  A failed pattern-availability query is an error, not an absent pattern or permission to fall back.
  Read-only value patterns refuse before writing (`target_not_editable`). Keyboard text/keys (`typeText`, `keypress`, `setText`) aimed at an x/y point are
  refused with `coordinate_blocked` (nothing would focus the checked point); target a ref instead, or omit it from
  `typeText` or `keypress` to use current focus.
- `act` keyboard input starts only when system keyboard focus is verified on the target or a descendant of it, inside
  the admitted window instance. Checked once, before the first unit: the window is foreground, the focused UIA
  element's ancestry reaches the window's own element through the target, every native handle on that path belongs
  to that window (an owned dialog is a different window; [popups of the window](#popups-of-the-window) are covered below), and the focused element's process and its nearest
  native window's process are identified and outside `blockedApps` (`app_blocked`), because an app hosted in another
  process's frame is not that process. The focused window's process is pinned after this check and not compared with
  those two, which can legitimately differ for hosted content.
  `openBrowserLocation` types without this receiver check: none of these focus guarantees apply to it.
- Checked before every posted unit of `act` keyboard input: the window is the admitted instance, the foreground window and the focused
  window (`GetGUIThreadInfo`, the active window where no focus window is reported) are inside it, and the focused
  window's process is the one pinned before the first unit and outside `blockedApps`. A failure before the first
  unit is a plain refusal; after input was posted it ends the helper without acknowledgement. A blocked app's UI
  hosted inside another process's window without its own window handle is checked only before the first unit.
- A ref keeps focus that is already inside it and calls `SetFocus` only otherwise, so `keypress` on a window goes to
  the control that has focus. If the focus it already has cannot be read, `SetFocus` is called only for a target that
  is neither the window root nor has children; the others refuse with `focus_not_acquired`. The outline root ref names
  the window's own element for `typeText` and `keypress`. Without a ref, focus is never moved: `typeText` and
  `keypress` go to the focused control of the observed window, with or without an earlier click. `setText` fallback
  needs the target itself to be a focused edit control, not a descendant of it.
- `typeText` needs the receiving control to be an edit control, or a `Document` that is focusable and enabled and has
  a read-only signal (`target_not_editable`). Either `ValuePattern` or the TextPattern attribute saying read-only
  refuses, and so does a failed query of either; an edit control that reports neither is treated as writable.
  `keypress` asks neither.
- While a menu is open (classic Win32 menus take no focus but read the keys), `typeText` and the `setText` keyboard
  fallback refuse with `focus_not_acquired`. `keypress` while a menu is open is attempted under the same focus checks,
  and is refused with `focus_not_acquired` if focus sits in another window
  ([popups of the window](#popups-of-the-window) are covered below). `keypress` to an open context
  menu, system menu or menu-bar drop-down is supported. `setText` through `ValuePattern` posts no keys and is
  unaffected.
- <a id="popups-of-the-window"></a>A popup of the window, such as a XAML context flyout, is part of it (`#2081`). It is a top-level window with
  `WS_POPUP` and no title bar whose owner chain reaches the admitted window, where the popup and every popup between
  belong to the window's process or to the process of the window holding keyboard focus inside it (a frame-hosted
  app's content). All of that is read again at each check. Any process can name another's window as owner, so a
  popup of another process over the window is still `occluded_target`, and `blockedApps` applies to a popup's
  executable as to any other. A dialog (`#32770` or `WS_EX_DLGMODALFRAME`) is not a popup, captioned or not. Nor is
  a popup that clicks pass through (`WS_EX_LAYERED` with `WS_EX_TRANSPARENT`, such as a tooltip): the window image
  leaves it out, and pointer input there goes by what lies beneath it. The
  window image draws each popup, clipped to the window's frame and without its black margin. Pointer input, and
  `keypress` by ref, follow what the image of the act's look showed at the point. Where it painted a popup, the topmost
  one there must still be at the point, as the same window at the same place and size: if it closed, moved or was
  replaced, neither the window nor a popup beneath may take the input (`occluded_target`), also for a later press of a
  multi-click or a drag vertex. Where it painted none, the point must be the window: a popup that opened since, failed
  to render or had no image (a semantic look) is `occluded_target`. Observe again in either case. `typeText` and
  `setText` never reach a popup by point. One relaxation of the focus rule above: for `keypress` only, UIA focus may
  lie in such a popup, of the same process or the content process and outside `blockedApps`, while Win32 foreground and
  keyboard focus stay in the window; a popup that takes them is refused. `typeText` and `setText` refuse focus whose
  UIA ancestry passes through the popup (a XAML flyout holding a text box was not exercised). The `keypress` path is not
  tied to the image (a popup that opened after the look, or was left out of the image, can receive keys), and popup
  ownership is checked once before the first unit, while the Win32 receiver is still rechecked before each unit. A popup root owned by a UWP app cannot be observed or acted on by
  itself (`coordinate_blocked`: its thread's desktop cannot be read); use the owner window's observation. Drive an open
  flyout with `keypress` without a ref, or `press` an item's ref: `keypress` by ref to an item can refuse with
  `focus_not_acquired`, because UIA may name a XAML popup item under the popup's handle at one read and under the
  content window's at the next. A ref that reaches outside the window's frame has no pointer fallback. A classic
  Win32 context menu (`#32768`) as `TrackPopupMenu` opens it has no owner and is not one: it is its own `menu` root, whose items are pressed by
  ref, and `keypress` without a ref on the window drives it.
- `keypress` takes `enter`/`return`, `escape`/`esc`, `tab`, `backspace`, `delete`, `space`, the arrows (`left` or
  `arrowleft`, and so on), `home`, `end`, `pageup`, `pagedown`, `f1`-`f24`, `ctrl`/`control`, `shift`, `alt`/`option`,
  `cmd`/`win`/`meta`, or one character; all keys of a call are held as one chord. An ASCII letter or digit presses its
  own virtual key without Shift on every layout, so `A` types `a` and a layout that shifts its digits types the
  unshifted character. Space, backspace, tab, carriage return and escape given as characters press their keys; other
  control characters are refused. Any other character is looked up on the focused window's keyboard layout
  (`VkKeyScanExW`; a layout that cannot be read, as in a classic console window, refuses with `focus_not_acquired`), and
  the Shift, Ctrl and Alt it needs (AltGr is Ctrl with Alt) are pressed just before it and held for the rest of the
  chord. A dead key is pressed as such and composes with the next keystroke. A key the layout has no virtual key for
  refuses the whole call with `invalid_request` before any key-down.
- Focus that is elsewhere, a `SetFocus` call or read-back that fails, and a target that cannot take focus refuse with
  `focus_not_acquired`. Nothing is posted by such a refusal, so it is a normal error reply that keeps the helper and
  releases the lease, even after `SetFocus` moved focus. After `SetFocus`, the helper's message for a refusal before any
  input says focus may have moved, whatever its code (a read-back past the request deadline is
  `input_deadline_expired`); a WSL2 error and a stopped transaction's text show only the code and its fixed guidance. A transaction keeps the steps delivered before a
  `focus_not_acquired`, `target_not_editable` or `invalid_request` refusal and stops there. A ref, the root ref included, also needs its
  centre point uncovered (`occluded_target`); current focus does not. The helper does not click again after that
  verification or type into the previously focused field.
- Every input executable is rebuilt from public request fields. Caller `resolved*` fields are
  discarded, including nested params. Text writes require an explicit string (empty is supported
  only when explicit); invalid button names, mixed/non-string key arrays and nonnumeric scroll
  deltas refuse during parsing before any mutation. Every actual rounded drag vertex (start, waypoints, end) is
  checked before the first mutation for live containment and hit-tested ownership. Coordinate paths
  use observed image pixels, reject stale window geometry and never clamp out-of-range vertices.
  The macOS helper rejects non-finite drag vertices or coordinates outside `[-1000000, 1000000]`
  (image pixels and grounded global points) before acquiring the HID lock or preparing input.
  Ref drag paths use `params.path` fractions in `[0,1]` of the current live control, starting at its
  current center, and remain entirely within that control and its owning window. Paths contain at
  most 1024 requested vertices. Scroll/click/move paths use the same read-only ownership boundary.
  Hit/ancestor RuntimeId or parent-provider errors propagate; only a genuine null tree end is absence.
  The hit element alone may report an empty RuntimeId (a WinForms listbox item does): it cannot be the
  target, so its ancestors decide, and one with no parent refuses.
- Discovery registers a temporary UIA event listener on the selected subtree and walks raw-view
  children, at most 200 nodes/64 levels with a 1.5-second traversal budget and 500-ms UIA provider
  connection/transaction limits. The listener is removed on scope exit. UIA can exceed a traversal
  budget inside an outstanding provider call; the transport's terminal timeout remains necessary.
  Rich apps that ignore scoped assistive-client discovery still need owner-enabled accessibility.
  The helper NEVER sets the global `SPI_SETSCREENREADER` flag; scoped discovery does not guarantee rich-app labels.
- Startup requires per-monitor-v2 DPI awareness. Geometry stays in physical pixels, including negative
  origins. Restore uses `SW_RESTORE`, never a taskbar toggle. Explicit focus/capture may try one paired
  Alt hint and `BringWindowToTop` under the physical-input lease. Ref action preflight never sends
  that hint. `act` never restores or foregrounds a window: use explicit `focusWindow`, then a fresh
  observation when needed. Stale identity/geometry or occlusion refusal changes neither input nor
  foreground/minimized state. UIA control focus happens only after full read-only admission.
  A successful `SetValue` with different read-back returns
  `didnt` and the observed `evidence.value`, including provider normalization or truncation; it is not
  terminal uncertainty. Password targets are identified before writing and never read back: their
  successful writes return `unknown` without value evidence. A failed write/read-back API remains uncertain.
  A capture failure after a restore or raise that posted no input (a render, a freshness check or a UIA
  read that timed out) is a plain refusal (`capture_failed`, `internal_error`) and the helper stays up; observe
  again. It is uncertain (terminal, no ack) only when the Alt hint was posted. Only a
  (near-)black render is treated as a failed compositor copy: a uniform light window is valid. A window that
  looks identical active and inactive is accepted after two matching renders at the 1.5 s deadline with a
  `capture_unchanged_after_transition` warning. Malformed or empty UIA RuntimeIds stop the look.
  A scoped look renders no image. Window images use selected-window `PrintWindow` rendering, not an occluder's screen pixels; only the window's
  [popups](#popups-of-the-window) are rendered the same way and drawn over it. Capture
  requires two matching completed renders, plus changed frame or rectangle evidence after activation
  or restoration, within 1.5 seconds. Missing freshness, moving windows, blank/failed renders and captures
  over 16 million pixels refuse explicitly. A static/background window whose freshness cannot be proved
  may refuse rather than return an old frame.
- Participating native helper processes share a session-local kernel mutex for every single `act`
  delivery, including semantic UIA delivery, plus restore/focus/capture and complete foreground batches.
  Single-action live ref admission and delivery run under the same lease as checked keyboard input. A foreground batch reserves input
  before live pattern probing, even if its observation advertised usable patterns. Kernel acquisition
  waits at most five seconds.
  Kernel abandonment refuses the waiting action; it never retries the crashed action. The Windows
  kernel integration test uses the separate `abandon-input-lease` fixture binary, not an
  environment-controlled test branch. Cargo supplies its executable path to integration tests,
  including `--all-targets`; it is not a helper delivery target. Windows releases
  thread ownership on death, but this is NOT a persistent uncertain-delivery fence. The WSL transport's
  retained host-volume lease remains authoritative after cancellation/timeout/helper failure; recovery
  requires the owner's documented review, never automatic lease stealing. No guarantee is made against
  a human, a nonparticipating program or hostile same-user code injecting input.
  Ordinary delivery failures attempt key/button release once. A possibly partial physical-input
  failure, an uncertain UIA mutating-call/read-back failure, or a failed post-delivery delta read terminates the helper without
  acknowledging the request, stops the batch and leaves the
  WSL transport's uncertainty fence intact. It never replays the failed operation. Lost stdout is
  terminal. Every terminal failure cancels admission and allows an active physical operation up to
  two seconds to release keys/buttons before forcing exit; a stuck provider can still leave input
  state uncertain, so the host lease stays fenced. A mismatched `SetValue` read-back is definite `didnt`
  evidence, not a claim that the control stayed unchanged and never permission to replay the write.
  Stdin EOF cancels queued mutations and stops the helper after at most a two-second
  shutdown grace instead of joining a stuck provider indefinitely. An already admitted action may
  have run, and a forced stop can leave key/button state uncertain. The owner must verify the stopped
  process and input/app state before clearing the retained WSL lease.

Windows pointer delivery (`act_ui` with `x`/`y` targets, a ref with no UIA pattern, or a ref click with `clickCount`
over 1 or a right or middle `button`):

- A move is injected with `SendInput`, not `SetCursorPos`, so targets that draw from input events see it. A pointer
  that does not reach the point fails the act as uncertain.
- `clickCount` (1 to 3, default 1) posts that many down/up pairs at one point. A later press is not posted once it
  would miss the system double-click time (`GetDoubleClickTime`) or rectangle (`SM_CXDOUBLECLK`/`SM_CYDOUBLECLK`).
  The reply reports `evidence.postedClicks`; one that may not have joined adds `evidence.deliveredUnits` (input
  events posted) and the error `input_deadline_expired` (time) or `coordinate_blocked` (the pointer left the
  rectangle). Each later press waits 100 ms, so a window the previous one opens can appear (a slower one can still
  take the press). Every press, the first included, is posted only while the target owns the foreground and the root
  window under the pointer; otherwise the error is `occluded_target`. A UIA pattern cannot double-click or press
  another button, so a ref with `clickCount` over 1 or a right or middle `button` is clicked with the pointer: it
  needs foreground delivery and strict headless refuses it.
- A drag posts every vertex in order, pausing 50 ms before each so the target's queue does not merge the moves.
  One drag pauses about 1 s at most, so paths over 21 vertices pause less and the target may merge some. A helper
  shutting down posts no further press or vertex and releases the button. The press at the start and each later
  vertex are posted only while the target owns the foreground and the root window at that point; otherwise the drag
  releases where it is, with `occluded_target`. The reply reports `evidence.postedVertices`.
  A drag that moves or resizes its own window (title bar or edge) leaves later vertices outside it, so while the
  foreground thread is moving or sizing that window (`GUI_INMOVESIZE`, `hwndMoveSize`) the window at the point need
  not be the target, but the blocklist still applies to its owner: a blocked or unreadable one stops the drag with
  `occluded_target` as above. A menu gets no such exception: a press on a menu-bar item that opens its
  drop-down, then a drag to an entry, stops at the start with `occluded_target`, because the drop-down is its own
  window (one that opens late can still receive the drag).
- [`scrollX`/`scrollY`](#scroll-deltas): Windows has no pixel wheel unit, so 100 pixels is one wheel notch
  (`evidence.postedWheel` reports the wheel data).
- The wheel data is posted one notch per event, vertical axis first and the remainder of an axis last, at most 100
  events per axis. The target must still own the point before each event; before each event after the first, the
  pointer must also still be there and the helper not be shutting down. The loop has no time limit of its own: only the
  [request deadline](#windows-native-helper-safety) bounds it. A scroll stopped short reports what it posted and
  [what is left](#scroll-deltas), with `occluded_target`, `coordinate_blocked` (the pointer moved) or
  `input_deadline_expired`. A replaced window or a shutdown between events ends the act as
  uncertain.
- A click, drag or scroll act that stops because of those checks on a press, the drag start, a later drag vertex or a
  wheel event replies with `evidence.deliveredUnits`, the input events already posted: the move alone counts as 1.
- On a ref with a UIA `ScrollPattern`, a scroll of at least one viewport is one absolute position write computed from
  the requested pixels and the reported view size, clamped to the ends; shorter scrolls and elements without usable
  position data move three lines per 100 pixels, at least one; the distance is approximate in both cases. The pointer
  does not move and no ancestor is searched. What each path reports is listed under [scroll deltas](#scroll-deltas).
  - The write is used when every requested axis the element can scroll reports a view size between 0 and 100 and a
    position, and one delta is at least the element's width or height on that axis. It covers all of those axes and
    reads each back once; an unreadable one has no `after`. The outcome is `worked` only when every requested axis
    moved toward its request, or was at that end and still is; otherwise `unknown`.
  - Line steps run until the delta is done or the [request deadline](#windows-native-helper-safety) passes; a
    scroll cut short stops the transaction with `input_deadline_expired`, `evidence.deliveredUnits` and what is left.
    A later action of the batch that starts past the deadline is a plain refusal. Ref scrolls have no time limit of
    their own.
  - A requested axis the element cannot scroll is reported as not scrolled. When it can scroll none of them, the act
    is refused with `invalid_request` and nothing changes: target the scrolling container.
  - The element is looked up once. Its identity, enabled and offscreen state, the window and shutdown are checked
    directly before every write; a write that fails is uncertain and nothing follows it.

A request that can post or write carries `budgetMs`, the client's timeout less 1.5 s, which the helper counts on
its own monotonic clock from reading the request. Past it the helper starts no search for a target element, restore
or raise, UIA write, scroll step or input unit, and releases of what it pressed still go out. It replies
`input_deadline_expired`: plain when the action posted nothing, otherwise with what it posted
(`evidence.deliveredUnits`, `unmovedScrollX`/`Y`). A batch keeps the steps that ran (`stoppedAt`). Two cases end as
uncertain, without a reply: `openBrowserLocation` cut short after typing, and a foreground transition cut short after
its Alt hint. What this cannot cover: a UIA call or input already handed to Windows may still take effect, an abort
stops only the client's waiting, and a request the helper reads more than 1.5 s late gets a deadline that late.
The focus and hit-test ancestry walks check it before each level, so a slow provider there is refused too once the
call in flight returns.
Nothing posts or writes without a deadline: every command except the read-only ones (`diagnostics`,
`listRoots`/`listWindows`, `uiaReadText`/`axReadText`, `uiaWaitFor`/`axWaitFor`; only the helper knows the aliases
`listWindows`, `axReadText` and `axWaitFor`) needs a budget. The helper refuses
any other, an unknown one too, with `invalid_request` when `budgetMs` is missing or unusable, so an older client can
only read. It advertises `request-deadline-v1`, and both clients refuse a
helper without it: the native one sends none of those commands (`helper_capability_missing`; rebuild with
`npm run build:windows`, then restart Pi: setup reinstalls a `prebuilt/windows/windows-bridge.exe` as it finds it, so a
stale one must be rebuilt or removed), the WSL one sends nothing but `diagnostics` and closes (provision the helper
again, then restart Pi). Before anything is sent, the native client refuses a timeout outside 1 to 2147483647 ms, and
the WSL one refuses a non-finite one or one below 1 ms (it caps the rest at 120 s).
The search for a target element also has its own 1.5 s bound after the tree walk, whatever the request.
A `look` whose deadline passed before its tree walk produced any element is refused with `input_deadline_expired`,
scoped or not. One cut short later returns what it walked, marked truncated (rendered `[truncated]`). After a posted Alt
hint a walk that comes up empty is returned the same way. A UIA lookup or read made before a delivery that fails, e.g.
a provider call that outlasts UIA's 500 ms timeout, or that finds its target unusable, is `input_deadline_expired` once
the deadline has passed, and until then keeps its own code, e.g. `internal_error`.

Native Windows protocol `7` advertises `effect-time-blocklist-v1` alongside `fail-closed-live-target-v1` and
`read-only-session-diagnostics-v1`, and carries explicit `isPassword` protected-node outline signaling.
Before sending any command but the [read-only ones](#windows-native-helper-safety), a client
must require `fail-closed-live-target-v1`, `request-deadline-v1` and `effect-time-blocklist-v1` from the same helper process (and WSL hosts also require `read-only-session-diagnostics-v1` via `assertWslHostDiagnostics`) and attach `args.blockedApps: string[]` with
its effective Windows executable basenames, including mandatory entries. Missing, empty or malformed lists
refuse physical input. Immediately before each cursor move, key-down or mouse input, the helper checks the
selected target and foreground owners and, for pointer input, the owner at the point; unreadable or blocked
owners refuse with `app_blocked` without posting the unit. Matching is case-insensitive and exact on the
basename; no path stripping or suffix synthesis is done to list entries. Cleanup releases owed after an
attempted press bypass admission. Except for the request deadline (see the `budgetMs` paragraph above), a refusal
after a previous physical post is uncertain: the helper stops without acknowledgement and must not be replayed.
Windows can change focus or point ownership between the
query and the OS input call, including the point check before each press, drag start and wheel event; this is not atomic and does not guard against nonparticipating processes.

Coordinate acts with `preserveFocus` require the target to already be foreground; the option never authorizes input into a background window.

Native `openBrowserLocation` requires an explicit nonempty `appName` matching a discovered browser root; it never types a URL into the first unrelated window.

The helper marks a window that draws nothing as `notDrawn`: `cloaked` when DWM does not compose it
(nonzero `DWMWA_CLOAKED`, e.g. a suspended app, an idle shell surface or a window on another virtual
desktop), or `zero_area` when its bounds are empty. Minimized windows are never marked. A failed read is
never evidence: unread bounds don't make a window `zero_area`, nor an unread cloak state `cloaked`, though
the other read can still mark it. A marked window reads as not onscreen, and `observe_ui` without a root
never falls back to one. `find_roots` leaves marked windows out of the page and
`totalMatches`, also for an exact `pid` or title query, and reports the matching ones it left out
(`details.omitted` and a final `Omitted N matching windows ...` line). They stay in the helper's listing,
so `complete` still covers every visible window and a saved root that becomes cloaked is not reported
closed. The taskbar (`Shell_TrayWnd`) and desktop (`Progman`) rank behind every other root with the same
text match, focused or not. Tool windows are kept, as real popups use that style.

Build and execute on an authorized Windows checkout, not inside an interop-disabled CI guest:

```sh
rustup toolchain install 1.97.1 --profile minimal --component rustfmt,clippy
cargo +1.97.1 build --locked --release --bin windows-bridge --manifest-path native/windows/bridge-rs/Cargo.toml
cargo +1.97.1 test --locked --all-targets --manifest-path native/windows/bridge-rs/Cargo.toml -- --test-threads=1
cargo +1.97.1 run --locked --release --manifest-path native/windows/bridge-rs/Cargo.toml --example disposable_windows_fixture
```

Native crate tests exercise real kernel input serialization and process-abandonment refusal without
an interactive desktop. The example opens ONLY its own disposable Win32 windows. `test:wsl-windows-smoke` runs it too, so a change that
breaks it fails there. It exercises scoped
assistive-client-dependent labels, pattern probing, current bounds after layout shifts, one actual
non-invokable click through the actual sibling helper executable's NDJSON `look`/`act` route, `typeText` refused
with `target_not_editable` on a label that takes focus, removed-ref refusal through that same process, restore, selected-window PNG capture/read-back and refused invalid/PID identities.
It prints the actual observed DPI.
It does not exercise owner apps, credentials, browser debug servers, PowerShell runtime control or WSL
interop. Session 0 or failed `OpenInputDesktop` returns `NATIVE_FIXTURE_FAILED` (exit `1`)
and requires an interactive desktop.
Non-Windows execution of the GUI example also fails. The kernel-abandonment binary has a Windows-only
body and is run only by the Windows desktop test; its empty non-Windows entry point exists solely
for `cargo build --all-targets`, not as passing test evidence. Unexpected API failures and fixture
assertions also fail the job. Fixture artifact status is `PASS`, `FAILED` or `NOT_REACHED`; a fixture
build failure is `FAILED`. Mixed-DPI
and negative-monitor execution remain explicit `NOT RUN` unless an authorized multi-monitor target
runs those cases; portable negative-coordinate tests do not substitute for that execution.

Windows helper verification is deferred. CI currently exercises Linux and macOS.

Local Rust unit tests and Windows-target cross-compiles are NOT Windows runtime proof. Single-monitor
96 DPI WSL2 -> Windows synthetic acceptance (`test:wsl-windows-smoke` and `disposable_windows_fixture`)
exercised unread labels, UIA and HID fallback controls, screenshot read-back, minimize/restore transitions,
desktop/session/blocklist refusals, concurrent Pi session queueing, and retained-lease safety (`#1754`).
Mixed-DPI and negative-origin multi-monitor desktop execution remains explicit `NOT RUN` unless an
authorized interactive multi-monitor host runs those cases.

## Tools

State-consuming desktop tools require an observation; missing or blank `stateId` fails with
`No observation state is available. Call observe_ui first.` The obsolete internal missing-window
guard is removed without changing this boundary (#755).

All platforms retain `find_roots`, `observe_ui`, `search_ui`, `expand_ui`, `inspect_ui`, `act_ui`,
`read_text`, `wait_for`, `launch_browser`, `navigate_browser`, and `evaluate_browser`.
macOS additionally registers `desktop_screenshot` and `desktop_input` (including app activation and
plain-text clipboard access). Desktop tools require `desktop_control: true` and `headless: false`.
Read-only observation tools (`find_roots`, `observe_ui`, `search_ui`, `expand_ui`, `inspect_ui`,
`read_text`, `wait_for`) declare `annotations.readOnlyHint: true` so [Plan mode](../plan-mode/README.md)
admits them by default; mutating, browser-control, and whole-display capture tools (`act_ui`,
`desktop_input`, `desktop_screenshot`, `launch_browser`, `navigate_browser`, `evaluate_browser`)
declare `readOnlyHint: false` so Plan mode keeps them opt-in.
Common terminals, password managers and system authentication agents are blocked by default (`app_blocked`, config `blocked_apps`): by bundle id on macOS and by executable basename on Windows and Linux (including WSLg). A Windows or Linux root whose executable cannot be determined is refused. The macOS helper refuses UI commands while the session is locked (`screen_locked`); see the [configuration reference](#preserved-configuration).
They share a scoped physical-input lock with `act_ui`; background semantic work stays independent.

The normal loop is find a root, observe it, then query or act from the returned immutable `stateId`.
`observe_ui` now defaults to compact controls; `detail: "outline"` returns the structural view.
Upstream's opt-in `activity_glow` is retained and defaults to false.

`launch_browser` uses a fresh temporary profile by default. An explicit user-global
`managed_browser_profile` can reuse a dedicated profile directory. **SECURITY: this exposes its live
sessions and cookies through unauthenticated loopback CDP to any local process that can reach the
port, including other UIDs.** Use only on a trusted single-user host; owner-only directory permissions
do not protect the debugging endpoint. See the [configuration reference](#preserved-configuration). The result reports the selected executable, and
browser observations warn with `authentication_required` on a possible login wall (a heuristic, not
proof of authentication).

On CDP browser states, `act_ui` `moveMouse` requires explicit `x`/`y` coordinates; a `ref`
target fails with `invalid_args` rather than sending absent coordinates. Browser `keypress` requires
a non-empty `keys` array (`invalid_args`). Both checks run before any batch step is delivered or
the observation epoch advances. Desktop ref movement is unchanged.

### Scroll deltas

`scrollX`/`scrollY` are screen pixels (points on macOS, CSS pixels in a browser), not screenshot pixels; positive is
right and down, at most 10000 per action. Outside a browser the distance is approximate: check the returned state.

A larger delta is cut to 10000, and `act_ui` and `desktop_input` refuse a `scroll` that rounds to zero on both axes.
`act_ui` `scroll` takes a `ref`, or `x`/`y` as a screenshot-pixel point. A browser page ignores `x`/`y` and scrolls its
window without a `ref`; a browser ref that is not a scroll container does not scroll.

After its summary, the `act_ui` result of a desktop root, or the error of a stopped one whose follow-up observation
was aborted, has one line per `scroll` action with something to report.
Each is built from fixed wording and these `evidence` fields; a value of another type or out of range is ignored:

| Line, after `Action N: ` | Evidence |
| --- | --- |
| `posted 3 wheel notches down (about 300 px; the app decides the distance).` | `postedWheel {x, y}`: 120 per notch, positive right and up, up to 12000 either way |
| `posted 9 scroll steps down; the app decides the distance.` | `postedScrollSteps {x, y}`: 1 to 10000, in the requested direction |
| `vertical position 12% to 57%.` | `scrollPercent {x, y}`, each `{before, written, after}`: `before` and `after` from 0 to 100 |
| `400 px down not scrolled.` | `unmovedScrollX`, `unmovedScrollY`: whole pixels, positive right and down, up to 10000 either way |
| `scroll sent; movement not confirmed.` | `outcome` `unknown` and none of the above |

Sentences that apply to one action share its line. When the outcome is `unknown`, an axis asked to move (`written`
differs from `before`) whose `after` still equals `before`, on the raw values, shows as
`vertical position 0%; movement not confirmed.`, because a queued write can read back stale. Any other read-back shows
as `12% to 57%`, also for an axis already at its end.

The last line also needs a step that did not stop, reported no error and no uncertain delivery (no `evidence.error`
either) and whose `deliveredUnits` is not 0. Any other step needs a `deliveredUnits` count of at least 2, since 1 is
the pointer move alone.

## In-process retained-state revocation

Desktop observation, query, action, and continuation paths enforce an in-process retained-state
revocation core (`src/revocation.ts`) at a single synchronous delivery boundary after all awaits:

- Live desktop looks are ordered on `desktop-pid:<pid>` (or `"global"` when a target lacks a valid
  positive integer PID) by `ResourceScheduler`, and protection is recorded immediately on receipt
  (before target-drift, abort, staleness, or graft refusals run).
  A protected look includes any node matching `isProtectedNode` (macOS secure fields, Linux
  `password text`/`unknown`, Windows `isPassword` from protocol `7`, missing/blank roles, or
  `[protected]` markers), a withheld visual reason (`protected_ax_identity_changed` or
  `protected_ax_unconfirmed`), or a missing outline.
- Protection advances a ledger-backed monotone generation and synchronously purges older desktop
  states from `SavedStates` and derived `@o` output files from `output.ts`. Unrelated PIDs remain
  readable. Titles, `@e` refs, transient Linux `@w` handles, and heuristic X11 pairing are never
  treated as identity proof.
- Same-PID narrowing applies only when `desktopRootIdentity` proves comparable platform
  window-instance evidence across both the target and the look; otherwise revocation stays PID-wide
  (`desktop-pid:<pid>`) or `"global"` when the PID is invalid:
  - **Windows**: requires matching lifetime-nonced `@w<id>` refs (`RefStore::default()`, high 32-bit
    nonce `1..=0xffffffff` and low 32-bit sequence `>= 1` parsed with `BigInt`; random 32-bit nonce
    collisions are `~2^-32`), matching positive safe integer `windowId` (HWND), `kind: "window"` on
    both target and look, `role: "Window"`, and no `instanceUnavailable` flag on the target.
    Narrowing keys on `hwnd:<windowId>` inside `windows:<nonce-hex>`, so same-HWND reuse within a
    lifetime revokes older states for that HWND while distinct HWNDs stay readable, and helper
    restarts with a new nonce revoke every state from prior lifetimes (domains and their per-root
    maps are folded into the PID-wide watermark past 4 domains).
  - **macOS**: remains PID-wide. The macOS helper's `windowElement` can fall back to heuristic CG
    window pairing and echo the caller's `windowRef`/`windowId`, `sheetElements` discards
    `sheetInventory(of:).complete` (emitting `sheetCount: 0` on failed reads), and sheets observed
    as standalone roots carry no `parentWindowRef` (CG window IDs alone never establish sheet/parent
    relationships). Narrowing stays disabled until the macOS helper attests same-epoch non-fallback
    ref resolution and complete sheet inventory.
  - **Linux**: remains PID-wide because inventory `@w` handles churn and reset, `windowId` comes
    from heuristic X11 pairing, `look` omits `busName`/`objectPath`, and AT-SPI object paths are
    app-controlled without kernel non-reuse proof.
  - Any proven-root protection event also advances the PID-wide unproven watermark so unidentifiable
    roots, sheets, and branch-restored states on that PID fail closed, and any unproven/PID-wide
    protection event revokes all proven-root states on that PID and clears the PID's per-root maps.
- A protected scoped `expand_ui` graft refuses with `protected_graft_refused` and requires a fresh
  `observe_ui` look after revoking all unsafe older states and derived `@o` pages on that scope
  (including copies outside the expanded subtree). A protected scoped reply that is rejected as
  stale or aborted still revokes unsafe peer states and derived `@o` pages first. Whenever a base
  state is present and a live capture or scoped graft switches roots, loses comparability, or moves
  from an unproven base to a proven root, `alignRootIdentity` degrades to PID-wide so protected
  replies revoke both roots; a clean scoped graft that loses comparability on a narrowed base fails
  closed with `StateRevokedError`.
- Success results, errors (including `boundToolError` overflow pages), `@o` reads/stores,
  desktop `SavedStates` writes, and `outline-store` commits all pass through the final delivery check.
  Missing, malformed, future, or revoked provenance fails closed. Full-capture persistence is
  deferred until the final delivery check passes, and cached queries (`search_ui` without OCR
  escalation, cached `expand_ui`, `inspect_ui`, and `read_text`) never write `SavedStates` or
  `outline-store`.
- The revocation registry survives same-process session resets (`shutdownComputerUseSession` and
  `reconstructStateFromBranch`), so pre-revocation branch history cannot be restored after a
  same-process revocation on the same scope.

Scope limits (tracked separately from `#1921`, `#1922`, `#1923`, `#1924`, and `#1925`): durable
desktop and browser protection requires the in-process delivery boundary (`#1921`/`#1923`) and the
durable ledger/locking protocol (`#1922`) together; neither provides durable protection alone.

## Browser/CDP revocation provenance and redaction (`#1923`)

Browser/CDP observations, cached queries, actions, continuations, and errors share `#1921`'s
`RevocationRegistry` (`kind: "browser"`, `scopeKey: "cdp:<targetId>"`) and final delivery boundary
with no parallel guard:

- **Detection and redaction (`src/cdp.ts`)**: `cdpSnapshotForContext` runs
  `DOM.getDocument({ depth: -1, pierce: true })` alongside `Accessibility.getFullAXTree` and
  `document.body.innerText`:
  - DOM elements matched by `backendNodeId` (walking `children`, open/closed `shadowRoots`, and
    same-process `contentDocument` iframes): `<input type="password">` and `autocomplete`
    credential tokens (`current-password`, `new-password`, `one-time-code`, `cc-number`, `cc-csc`,
    `cc-exp`, `cc-exp-month`, `cc-exp-year`) on `<input>`, `<textarea>`, and `<select>`.
  - AX signals on `Accessibility.getFullAXTree` nodes: `isPassword: true`, roles `password`,
    `password text`, and `axsecuretextfield`, subrole `axsecuretextfield`, AX properties
    `protected: true`, `inputType: "password"`, and credential `autocomplete` tokens, plus
    `isProtectedNode` (`unknown`, blank role, and `[protected]` markers).
  - Sensitive nodes and their AX descendants (such as `StaticText`, `InlineTextBox`,
    `MenuListPopup`, and `MenuListOption`) are marked `isPassword: true` and redacted to
    `[protected]` (clearing `description`, `identifier`, `value`, and `text` in `outline`, and
    setting `name: "[protected]"` with no `value` in `targets`; `authentication_required` still
    fires on `target.isPassword`). When any sensitive DOM/AX signal, protected node, or
    incomplete/failed DOM or AX inspection occurs (`DOM.getDocument` error, non-document root
    without `nodeType === 9`, truncated `children`/`shadowRoots`/`childNodeCount`, or a sensitive
    DOM element lacking a positive safe integer `backendNodeId`; `Accessibility.getFullAXTree` error,
    non-array `nodes`, non-plain-object AX entries/properties, duplicate `nodeId`s, non-array
    `childIds`, or id-less sensitive nodes with `childIds`), the snapshot sets `protected: true`
    and redacts non-empty `snapshot.text` to `[protected]`; when DOM inspection is
    incomplete/unmapped or the AX tree is malformed (`outlineIncomplete: true`), unverified AX nodes
    are also dropped rather than exposed in `outline` or `targets`. `read_text` on the outline root of a
    protected snapshot also redacts non-empty text to `[protected]`.
- **Shared revocation and delivery (`src/revocation.ts`, `src/state.ts`, `src/bridge.ts`)**:
  - `RevocationRegistry.recordBrowserSnapshot` reuses `browserSnapshotHasProtection` (backed by
    `restoreOutline` and `isProtectedNode`), binds the returned `RecordedBrowserSnapshot` and
    `browserProvenance` to the durable `ledgerId` when persistent (`#1922`), and advances
    `cdp:<targetId>` via `commitProtection`, synchronously purging older browser states and derived
    `@o` pages (including `boundToolError` overflow pages) for that target while leaving other CDP
    targets and desktop PIDs unaffected.
  - Every `cdpSnapshotForContext` caller (`observe_ui`, `launch_browser`, `wait_for`, `act_ui`
    including `expect` polling, `navigate_browser`, and `evaluate_browser`) routes through
    `readAndRecordBrowserSnapshot`, records protection before rejecting on an overlapping external
    revocation, skips diffs against a base state revoked by protection, and defers `SavedStates`
    persistence to `finalizeDelivery` via `delivery.browserCommit`.
  - `withBrowserWrite` checks `revocation.assertAllowed(state.provenance)` at write admission;
    `act_ui` rechecks before each action and `clickCount` repetition; `evaluate_browser` redacts
    `Evaluation value` to `"[protected]"` when the base or successor snapshot is protected.
  - Browser errors and `boundToolError` overflow pages carry `cdp:<targetId>` provenance through
    `finalizeError` and fail closed with `StateRevokedError` (without echoing error text or storing
    `@o` pages) when an explicit provenance entry is missing, malformed, or revoked (pre-binding
    errors with empty `delivery.provenances` fall back to `unscopedProvenance()`, matching `#1921`,
    while direct `boundToolError` calls fail closed on missing/revoked provenance). Late reads of
    copied browser `@o` pages fail closed at `finalizeDelivery`.
  - Browser revocation watermarks survive same-process `shutdownComputerUseSession` resets and are
    persisted in the durable ledger (`#1922`).
- **Honest limits**:
  - `DOM.getDocument` walks `templateContent` when present and marks `iframe`/`frame` elements
    lacking a document `contentDocument` (including cross-origin out-of-process iframes)
    incomplete/fail-closed; CSS masking (such as `-webkit-text-security: disc`) remains outside
    DOM inspection.
  - Tab `title` and `url` from `/json/list` are not redacted by snapshot redaction.
  - CDP console piggyback attached to native desktop Chrome observations carries desktop provenance
    (`desktop-pid:<pid>`) and is not inspected for password fields.
  - `reconstructStateFromBranch` does not restore browser states from branch history.
  - Unknown-PID desktop `"global"` revocation remains scoped to desktop and unscoped entries, not
    unrelated `cdp:<targetId>` browser targets.

## Durable revocation ledger and shared-store locking (`#1922`)

Persisted desktop outlines and `RevocationRegistry` share a durable store under
`<agentDir>/cache/pi-computer-use/`, implemented behind the acyclic `src/revocation-ledger.ts`
module:

- **Separate monotone ledger**: `revocation-ledger.json` (schema `version: 1`) lives outside
  `outlines/`, so evicting, deleting, or corrupting outline files never loses revocation
  watermarks. The ledger stores a random `ledgerId`, monotone `nextGeneration`,
  `maxDesktopRevoked`, `revokedBefore`, `maxDesktopPidRevoked`, and `rootDomainsByPid` (capped at
  4 domains per PID before folding into the PID-wide watermark).
- **Bound outline records**: every outline file in `outlines/` uses schema `version: 1` and binds
  `{ version, ledgerId, stateId, provenance, outline }`, where `provenance` carries `kind`,
  `scopeKey`, `generation`, `stateId`, `ledgerId`, and optional proven `rootIdentity` (canonical
  decimal `hwnd:<pos-int>` when `hwnd:`-prefixed). `loadStoredOutlineWithProvenance` verifies the
  record against the current ledger under the shared lock and returns the actual persisted
  provenance rather than resetting generation to `0`. `reconstructStateFromBranch` also checks
  `provenance.scopeKey` and, for Windows proven-root records, confirms `target.windowId` and
  `target.nativeWindowRef` match canonical `rootIdentity`.
- **Cross-process serialization and atomic writes**: `commitLedgerProtection`, `ensureLedger`
  (first-time initialization), `saveStoredOutline` (ledger check, monotone `(timestamp, sequence)`
  filename selection, atomic write, and eviction), and `loadStoredOutlineWithProvenance` execute
  under an exclusive lock file (`store.lock`, published from a unique same-directory `.tmp` file
  created with `O_CREAT | O_EXCL` at mode `0o600`, `fsync`, `close`, hard-link `linkSync`, and
  best-effort directory `fsync`, carrying `pid`, truncated 32-hex SHA-256 `hostHash`, `token`, and
  `createdAt`). Publishing via `linkSync` eliminates empty/truncated `store.lock` and
  `store.lock.recover` windows under `SIGKILL`, and cleans up the `.tmp` file if descriptor close
  or linking fails. Ledger and outline writes use unique same-directory `.tmp` files
  (`O_CREAT | O_EXCL`, mode `0o600`), `fsync`, atomic `rename`, and best-effort directory `fsync`.
  `isAllowed` reads the atomically replaced ledger directly
  (rejecting symlinked `storeRootDir()` and rejecting unbound `ledgerId: undefined` whenever a
  ledger is active), and `onRevoke` purges listeners against a single sweep snapshot without
  re-entering the lock or re-reading the ledger per entry. `captureCurrentTarget` evaluates base
  and pre-look provenances against the exact same ledger snapshot that `recordLook` reads, and
  protection-committing branches inside `recordLook` re-check `priorProvenances` against the
  pre-increment ledger snapshot inside `store.lock` before committing so a concurrent revocation
  still throws `StateRevokedError` after durably advancing the ledger.
- **Dead-owner lock reclamation**: a waiter first pre-checks `store.lock` read-only (valid owner,
  same `hostHash`, dead PID via `ESRCH`) before exclusively publishing `store.lock.recover` (temp
  file + `fsync` + `linkSync`, never stealing an existing `store.lock.recover`), then re-reads
  `store.lock` authoritatively inside `store.lock.recover` before unlinking it. Live-PID locks are never stolen by timeout; unparseable/truncated
  locks, foreign-host locks, symlinks, and a stuck `store.lock.recover` are never stolen.
  Acquisition times out after 5 seconds and fails closed.
- **Newest-only restore and pre-graft handling**: `loadStoredOutlineWithProvenance` inspects only
  the newest entry matching `OUTLINE_ENTRY_NAME` for `stateId`; if that newest matching entry is
  non-regular (symlink or directory), corrupt, legacy, or stale, it fails closed instead of
  falling back to an older copy. `saveStoredOutline` also fails closed (`false`) if `outlines/` is
  unreadable (`readdirSync` error) or if the newest matching entry for `stateId` is non-regular,
  even without `expectedLookId`. `reconstructStateFromBranch` keeps only the newest entry per
  desktop `resourceKey`. Clean scoped `expand_ui` grafts set `saveOutline: true` and
  compare-and-swap against `expectedLookId` under `store.lock`, so the post-graft outline replaces
  the pre-graft file on disk (`seq > 999_999` refuses writes cleanly without creating an invisible
  7-digit filename). `reconstructStateFromBranch` tracks the newest `expand_ui` `lookId` per
  `stateId` (treating any malformed newest `expand_ui` entry matched by `message.toolName` or
  `details.tool` with a string `stateId` and missing or non-string `lookId` as a refusal sentinel) and refuses any stored outline whose `lookId`
  disagrees. Protected `expand_ui` grafts advance the durable ledger and fail closed on restart.
- **Compatibility and failure semantics**:
  - Legacy inline branch outlines (`details.outline`) and legacy outline files
    (`{ stateId, outline }` without `version`, `ledgerId`, and `provenance`) are refused and
    never restored, and never trigger fallback to older states for the same root.
  - Upgrading from a pre-`#1962` install needs no action. When `revocation-ledger.json` is absent
    and every `outlines/` entry matching `OUTLINE_ENTRY_NAME` is a legacy file (a regular file of at
    most 16 MiB holding only a string `stateId` and an object `outline`), the first ledger
    initialization or recorded protection deletes those files under `store.lock`, then creates the
    ledger. Reads never delete them.
  - A missing `revocation-ledger.json` otherwise fails closed, deleting nothing: when `outlines/` is
    unreadable or not a directory (including a symlink), or any matching entry is current-format
    (`version`, `ledgerId`, or `provenance`), unparseable, oversized, unreadable, or not a regular
    file. The error names the store directory. To recover, close every Pi session using it, delete
    its `outlines/` directory, then retry; stored states from before can no longer be restored.
  - It also fails closed when the running process already observed a ledger for that store
    directory (restart Pi). Deleting and re-creating the ledger yields a new `ledgerId`, refusing
    older records and writers.
  - Corrupt, symlinked, schema-invalid, or rolled-back ledgers (lower `nextGeneration` or lowered
    per-scope watermarks relative to what the process observed) fail closed on reads, saves,
    provenance builders, and `isAllowed` without overwriting the corrupt file. If
    `recordProtection` fails to persist durably (corrupt ledger, lock timeout, or I/O error), it
    still purges listeners via an invalid sweep view, taints that store directory in the running
    process, and throws `StateRevokedError`.
  - Failed `saveStoredOutline` calls clean up their `.tmp` file, keep prior valid entries intact,
    and return `false`; `finalizeDelivery` turns that refusal into `StateRevokedError` naming
    `commit.stateId`, and runs `applyOutputEnvelope` before `savedStates.saveDesktop` and
    `savedStates.saveBrowser` so a concurrent revocation cannot leave a revoked state cached in
    `SavedStates`.

Honest limits:

- Locking and stale-lock recovery protect cooperating processes sharing the same host, PID
  namespace, and local POSIX filesystem only. Separate PID namespaces, containers, network
  filesystems, and non-cooperating same-user processes are not guarded.
- Directory and file checks verify the leaf store components (`pi-computer-use/`, `outlines/`,
  `revocation-ledger.json`, outline entries) with `lstatSync` rather than `O_NOFOLLOW` descriptor
  opens; a symlinked parent `<agentDir>/cache` directory is tolerated if configured for cache
  redirection.
- Desktop and browser observations bind to the durable ledger's `ledgerId`; `unscopedProvenance`
  remains lazy before the first durable ledger is created on a fresh store (avoiding creating a
  ledger on read-only agent dirs), and once the ledger exists any earlier unbound unscoped records
  fail closed as revoked.
- A dead-owner `ESRCH` check cannot prevent a recycled PID from delaying reclamation until manual
  removal (safe fail-closed). An empty/truncated `store.lock`, foreign-host `store.lock`, or
  crashed `store.lock.recover` also blocks further durable operations until an operator confirms
  no helper process is active and removes the stale lock file manually.
- Native helper cross-look node identity emission remains separate work, so live desktop looks stay
  conservative.

## Cross-look node identity narrowing (`#1924`)

`src/node-identity.ts` defines the shared, zero-dependency `VerifiedNodeIdentity` contract
(`source`, `epoch`, `rootInstance`, `token`, `verified: true`). `RevocationRegistry.recordLook`
reuses `parseVerifiedNodeIdentity`, `verifiedNodeIdentityKey`, and `verifiedRootInstanceKey`;
`sameVerifiedNodeIdentity` and `hasVerifiedAncestorContinuity` are `#1906`-facing continuity
helpers exposed on the same module without substituting for revocation (note that
`hasVerifiedAncestorContinuity` rejects empty chains, unlike `ancestorKeysForNode` on
`outline.root`):

- `@e` refs, per-look `wireRef` values, titles, identifiers, descriptions, rects, transient Linux
  `@w` handles, heuristic X11 pairing, and raw D-Bus object paths are never accepted as node
  identity proof.
- `RevocationRegistry.recordLook` defaults `allowNarrowing` to `false` (conservative whole-state
  revocation). Scoped `expand_ui` grafts and overlapping externally revoked captures never narrow.
- A full non-stale desktop look on a valid PID scope (`desktop-pid:<pid>`, never `"global"`) skips
  revoking older states only when every protected node in the look matches an already-established
  `VerifiedNodeIdentity` at or above the current effective scope watermark, with:
  - complete, confirmed tree (`node.truncated` and `node.unconfirmed` are both falsy) and no
    protected withheld visual reason (`isWithheldVisualReason`),
  - one consistent `(source, epoch, rootInstance)` across every identified node in the look and
    no duplicate `VerifiedNodeIdentity` keys,
  - unchanged `role`, `subrole`, `isPassword`, positive-area `rect`, and verified ancestor identity
    chain up to `outline.root`,
  - no taint from an earlier classification or readable-flip conflict, and no scope disablement
    from an earlier duplicate identity or mixed `(source, epoch, rootInstance)` look.
- Missing, malformed, unverified, replaced, moved, reparented, grafted, ambiguous, reused, or
  conflicting identities retain whole-state conservative revocation. Seeing a previously established
  protected identity as readable, with a changed classification, or under a different
  `DesktopRootIdentity` — even alongside an unchanged protected node or in an otherwise clean look —
  taints that identity permanently for the scope and revokes conservatively PID-wide (omitting
  `RecordedLook.rootIdentity`). Seeing duplicate `VerifiedNodeIdentity` keys or mixed
  `(source, epoch, rootInstance)` values on any valid PID scope (`desktop-pid:<pid>`, not `"global"`,
  not already disabled, with a parsed outline) — clean or protected, regardless of `allowNarrowing`
  or prior history — disables narrowing permanently for that scope and revokes conservatively
  PID-wide (omitting `RecordedLook.rootIdentity`). Tracking caps at
  `MAX_TRACKED_PROTECTED_NODES_PER_SCOPE` (4096) per scope; exceeding the cap also disables
  narrowing for that scope.

Current native bridge limits (all three remain conservative today):

- **macOS (`native/macos/src/bridge.swift`)**: `refStore.storeElement` mints monotonic
  `e<epoch>-<nextId>` refs without `CFEqual` deduplication and emits no `nodeIdentity` on the wire.
  Live macOS looks therefore still trigger conservative whole-state revocation.
- **Linux (`native/linux/bridge-rs/src/atspi.rs`, `src/state.rs`)**: emits `linux:<look_id>:@eN`
  and `identifier: node.accessible.path` (without bus destination or reuse protection), and emits no
  `nodeIdentity`. D-Bus object paths can be reused by toolkits, so live Linux looks remain
  conservative.
- **Windows (`native/windows/bridge-rs/src/main.rs`, `src/uia.rs`)**: tracks UIA `runtime_id`
  (from `uia.rs` `runtimeId`) helper-internally inside `ElementRecord`, but emits `win:<look_id>:@eN`
  as `ref`, `identifier` (from `automationId`, blanked when `is_secure`), `description` (from
  `className`, blanked when `is_secure`), and `subrole` (from `className`, unblanked) with no
  `runtimeId` or `nodeIdentity` on the wire. Live Windows looks therefore remain conservative until
  the helper attests non-reused, window-instance-scoped `runtimeId` continuity on the wire.

### Exact-absence identity continuity (`#1906`)

`absenceUnproven` in `src/bridge.ts` reuses `src/node-identity.ts` (`parseVerifiedNodeIdentity`,
`sameVerifiedNodeIdentity`, `hasVerifiedAncestorContinuity`, `verifiedNodeIdentityKey`, and
`verifiedRootInstanceKey`) without substituting for retained-state revocation. Both `wait_for` and
`act_ui` carry the pre-wait base outline and scope node into the successor check:

- An unread marker (`truncated: true`) on a strict ancestor of the scope, or `childrenUnread: true`
  (parsed with `truncated: false`, or with `truncated` omitted only on backends that do not set
  `unmarkedNodesUnread`; Linux sets `unmarkedNodesUnread: true`, so omitted `truncated` fails closed
  there, malformed non-boolean `truncated` or `childrenUnread` values fail closed on every
  backend, restored outlines strip `childrenUnread`, and `childrenUnread: true` always implies
  `truncated: true` so revocation and other unread checks stay fail-closed) on an exact `ref`
  scope, is exempted only when both outlines have unique, single-`(source, epoch, rootInstance)`
  verified identities, the scope matches uniquely by `sameVerifiedNodeIdentity`, either both nodes
  are the outline root or the full ancestor chain matches via `hasVerifiedAncestorContinuity`, no
  node on either the base or successor scope/ancestor chain is protected or unclassified (blocking
  protected <-> readable flips and protected ancestors), and `dropTextOverProtected` did not strip
  OCR `text` or redact a `pictureOnly` node inside the checked scope for a `text`/`value` check.
- Lookalikes (same role, title, `@e` ref, `wireRef`, or structural path without matching verified
  identity continuity), missing, malformed, unverified, reparented, duplicate, or mixed-root
  identities, protected or unclassified nodes (or protected <-> readable flips) on the scope or
  ancestor chain, `truncated` on the scope itself, unread subtree `scopeRef` nodes or descendants,
  `text`/`value` checks after OCR or `pictureOnly` redaction in the checked scope, and incomplete
  helper `waitFor` replies remain `inconclusive`. When a base scope carries verified identity that
  fails to match uniquely in the successor, any unread node anywhere in the successor keeps absence
  `inconclusive`. Note: `#1906` checks uniqueness within the `(base, successor)` pair only and does
  not yet query sticky cross-look `#1924` scope disablement or taint from `RevocationRegistry`.
- Current native helper wire limits: macOS, Linux, and Windows emit neither `nodeIdentity` nor
  `childrenUnread` today (only `truncated: true` when children or own fields fail to read or a walk
  is budget-cut), so live looks stay `inconclusive` under unread ancestors or exact scopes until the
  native helpers emit attested `nodeIdentity` (and, for exact-scope unread children,
  `childrenUnread: true` with `truncated: false`, or with `truncated` omitted only on macOS/Windows).

## Text from apps, pages and helpers

An app, a page or a helper chooses the result and error text listed here. It cannot start a line of its own, and each
text has a bound, `evaluate_browser` values excepted (#2057, #2080, #2070, #2085, #2086):

- Quoted text (element labels, values and identifiers, change-line fields, the `find_roots` browser-page title, the
  note header, browser result, root-change line, successor and modal note titles, the `evaluate_browser` value) is
  JSON, so a line break inside a string reads `\n`; U+0085, U+2028, U+2029 and the other C1 controls read `\uXXXX`
- In unquoted text (roles, subroles, actions, titles, app names and ids, URLs, note labels, console entries, helper and
  CDP error messages), each run of control characters (U+2028 and U+2029 included) collapses to one space
- A count, index, pixel size or version a helper reports is shown only if it is a non-negative integer, and `unknown`
  otherwise; `desktop_screenshot` frame coordinates are rounded to numbers
- A CDP page whose target id has such characters is not listed, since the id is also its identity

Text without such characters and within its bound is shown as before, and messages the extension itself writes over
several lines keep them. `details` is not rewritten, except `details.matches[].path` of `search_ui`, which is the
rendered path, `details.renderedOutline`, which is the rendered outline, `details.note.regions[].label`, and helper
and CDP error messages, which are rewritten as they are received.

Two results are content and keep their line breaks: `read_text` of an element, and the text `desktop_input`
`readClipboard` returns between its `<clipboard>` tags. An `@o` continuation page is the stored bytes from the
requested offset, so it can begin in the middle of one of the lines above. A header line before the page would not
change that, and a marker on its first line would change the bytes paging returns.

| Text | Where | Bound (characters) |
| --- | --- | --- |
| App and window titles | `observe_ui` summary and drift error; `act_ui` summary, root-change lines, successor and modal notes; the ambiguous-window error of macOS and Linux | 240 |
| Root app name, title, kind and native ref; browser-page title and URL | `find_roots` lines | 1048576 |
| App name and id | `app_blocked` and browser-use refusals; `desktop_input` `activateApp` | 1048576 |
| Linux `x11Pairing` status | `read_text` refusal | 240 |
| Helper and CDP error messages, CDP target URL, macOS helper executable path, Linux release journal | errors of every tool, `desktop_input` and `desktop_screenshot` included | 1048576 |
| Performed action name | `desktop_input` | 1048576 |
| Note header title and note labels, browser result line title | `observe_ui`, `act_ui`, `search_ui` | 512 |
| Follow-up observation's error message | `act_ui`, `wait_for` | 1024 |
| Element role, subrole, actions, identifier, label and value | outline, control and diff lines of `observe_ui`, `act_ui` and `wait_for`; `search_ui`, `expand_ui`, `inspect_ui`; the unadvertised-action error | 1048576 |
| Browser console level and text, one line per entry | `act_ui` and `observe_ui` of a desktop Chrome-family window | 240 (level), 1024 (text) |

`search_ui` and compact control lines also cut a `value` to 40 characters. The element bound is past the model text
limit: a longer result is cut there and the rest kept under an `@o` ref.
A console entry's text cut at its bound ends `… (N more characters)`, with the count dropped. `read_text` returns an element's
text in pages of 12288 characters, line breaks included.

## Input delivery safety contract

These rules apply to every OS and transport. They describe required behavior, not current parity.

1. Admit at effect. Before each logical unit (e.g. a keystroke or drag step), verify pinned delivery still reaches the selected target and global delivery cannot reach a blocked target. No slow work between check and post.
2. Stop on refusal or cancellation before the next unit. Admission is not a lease for the rest of the action. A transport that cannot cancel a request already sent reports its lost reply as `unknown`, never as a failure to retry.
3. On every exit, release any owed button or modifier through a cleanup path admission cannot refuse, and restore temporary clipboard contents.
4. If delivery stops after any unit was posted, report `unknown`, never `didnt`, with `evidence.deliveredUnits` and the refusal code. A post alone does not prove success.
5. Never automatically retry refused, partial or uncertain delivery.
6. Strict headless (`ax_only`) never posts synthesized input, focuses a window or moves the cursor. An action that needs those effects fails with `foreground_required`.
7. Refuse a known blocked app root with `app_blocked` in TypeScript before any helper call. Match the single `blocked_apps` list by host identity: macOS bundle id, Windows or Linux executable basename (case-insensitive), plus `WM_CLASS` on Linux X11. Never match an app-supplied display name.
8. PID-targeted delivery reaches only the selected process. Global delivery additionally needs a helper-side blocklist at effect. Windows accepts `blockedApps` as described above; Linux does not receive the list today, so selection-time refusal alone does not guard global input.
9. Use `app_blocked` for blocked identity (and, fail-closed, a macOS key-down whose AX key-focus probe failed), `foreground_required` for policy requiring foreground, `focus_not_acquired` for unconfirmed target focus, `occluded_target` for a covered target, `coordinate_blocked` for refused coordinates, `stale_ref` for an expired element ref, and `stale_look` for an expired helper observation.

Current implementation:

| Rules | macOS native desktop delivery | Windows native desktop delivery | Linux native desktop delivery |
| --- | --- | --- | --- |
| 1, 2, 8: admission, stop and routing | PID delivery targets the selected process. HID checks focus and blocked apps. Web `setText` rechecks after the focus write, value read and selection write, and before `cmd+a` and the replacement text; `typeText` and `keypress` admit every key-down and always send its key-up. Every key-down also probes AX key focus afresh, so a blocked app that takes key focus without becoming frontmost is refused before the next key-down (#1173). An AX probe that fails or times out refuses that key-down with `app_blocked` (fails closed); only a probe that reports no focused app at all falls back to the frontmost check. Gap: focus can change between admission and the HID post. | UIA and HWND delivery resolve the selected root; foreground input checks the effective helper blocklist at each physical post, with the check/post race described above. | AT-SPI is target-scoped; X11 XTEST is global and checks the active window before every event, not the blocklist, and rechecks the pointer point before every motion and button press, drag start included. A press of a key or button that is already down is refused with `input_unsafe`. SIGTERM, SIGINT or stdin EOF stop admission before the next event, even while every request worker is busy and more requests wait; requests read but not started are answered with `cancelled`. Every action or batch that holds the action lock once shutdown began answers `cancelled` without starting, whether it waited for the lock or got it at once, semantic (AT-SPI) actions included, and so do `focusWindow` and `openBrowserLocation`. A `focusWindow` or foreground activation admitted before shutdown checks again after its blocking X11 connection setup and atom lookup, right before sending `_NET_ACTIVE_WINDOW`, and answers `cancelled` without sending. A semantic action admitted before shutdown checks again right before `DoAction` or `SetTextContents`, after its preparatory AT-SPI reads, and answers `cancelled` without mutating; a mutation already sent finishes and is never replayed. A batch stops before its next step, keeping the outcomes of steps that ran. The helper posts what it owes and exits, and the client waits `HELPER_TERMINATE_GRACE_MS` (750 ms) before SIGKILL. A request still running 300 ms after shutdown began, e.g. stuck on an X11 reply that never comes, is not waited for: the helper exits with status 3 naming on stderr every owed release and every input a running action registered before submitting its press, or with status 0 when there are none and no unresolved journal problem. Replies already queued then, e.g. `cancelled` for requests that never started, get at most 200 ms more to reach stdout, so the helper's own waits on that path total at most 500 ms; they are best effort there, since a blocked stdout does not hold the exit. That limit is only for this stuck path: once every request finished, the helper still waits for its stdout writer without a limit, as before, so a blocked stdout there holds it until the client's SIGKILL. A TS abort or timeout only stops waiting: the protocol has no cancel message, so the action runs to its end or next refusal, and its lost reply is `unknown` with `reply_lost`. An event already submitted is never interrupted. The XTEST sequencer runs headless against a recording sink in tests; the live XTEST adapter is exercised by the `computer-use (linux-x64)` check, but the shared conformance runner has no automated run. |
| 3, 4: cleanup and partial delivery | Paste restores the previous pasteboard contents only if no newer write intervenes. Drag reserves mouse-up before any input and stamps every pointer event from a monotonic clock when it posts, so the reserved release never predates the down; a failed move or mouse-down allocation posts no unmatched release. No general partial-delivery count guarantee. | The helper attempts to release buttons after interrupted clicks and drags and keys after interrupted chords. Unicode typing posts per unit: each UTF-16 unit's down is admitted on its own, then its release is attempted, also after a failed or partial down. No clipboard handling or general partial-delivery count guarantee. | X11 attempts cleanup newest first and without admission on refusal, failure, panic or shutdown; a panic in one release does not skip the rest. A press with unknown delivery is kept as debt without posting a release for it. Unconfirmed releases are reported in `evidence.unconfirmedReleases` and block further physical input with `input_unsafe`. The same helper can settle known-press debt only after verifying the original X server, session and boot: an input seen up settles, a definitely rejected release can be retried, and a release whose delivery is unknown is never resent. A fresh helper or one without a verified binding requires [manual recovery](#linux-x11-recovery). Core pointer state shows only logical buttons 1 to 5 (after the pointer mapping), so horizontal scroll buttons 6 and 7 are unobservable: their momentary press skips the already-held check, and an owed release of one settles only by a confirmed release post, never by a state query, so one whose delivery is unknown stays owed. A state check and the post after it are separate requests, not atomic: another client can press or release in between. Before each XTEST press, the helper durably records its owed release as delivery-unknown in a private journal, so a later journal write failure cannot strand an acknowledged press. A failed journal update blocks further physical input and keeps the unresolved record for manual recovery. When an action opens the journal, and once more after the preparation of a `focusWindow` or an action's own focus, the helper checks the locked journal's actual destination and that it can stage, sync and rename a file of the maximum journal size. It does not repeat that probe per unit: a press publishes its record, which validates the destination and stages a file itself, and a pointer motion owes no release and does no journal I/O, so typing or dragging costs two publishes per press, not extra probes. Each unit still revalidates the X11 target, point and input state as applicable, and rechecks shutdown and the deadline before posting; the target's atoms are interned once per connection. First-time server-token initialization also waits for the journal check. Every publish or clear revalidates the loaded destination's type, identity and contents immediately before mutation. The lock excludes cooperating helpers; a non-cooperating same-user process can still replace the destination between validation and rename or unlink. This is conservative and cannot predict a later filesystem failure. Owed releases do not wait for another writability probe, and a chord or settlement posts its safely releasable inputs newest-first before persisting the resulting snapshot. Before a graceful exit the helper tries once, for at most 300 ms, to confirm owed releases on a fresh X11 connection, through the same settlement as a later request; if any stay owed it names them on stderr and exits with status 3. The client reads helper stderr (bounded to its last 8,192 bytes), latches status 3 on the `exit` event, before the pipes close, and rechecks it right before writing each physical command. Disposal waits boundedly for stderr to drain so a successor can inherit late journal recovery instructions. A physical command sent while a discarded helper's exit status is unknown waits for it, at most `DISCARDED_EXIT_WAIT_MS` (1,750 ms), and a helper that never exits is refused like status 3. So is a helper that died by a signal, e.g. the SIGKILL backstop, after the client attempted to write a physical command to that same helper, whether or not its reply arrived: it skipped its cleanup and exit report, so held keys and buttons are unknown. A request that cannot be serialized is never written and does not count. The signal death of a helper that only observed does not itself latch a refusal, even after an earlier helper of the session took physical input and exited cleanly; a refusal already latched stays. After status 3 the client refuses every later physical command (`act`/`actBatch` not limited to `ax_only`, `focusWindow`) for the session with `input_unsafe` naming the owed inputs and saying to release them by hand and restart Pi, so a respawned helper never continues past a possibly stuck key; semantic and observation commands still respawn it. Session shutdown waits for the same exit status and surfaces that refusal as a UI warning, also written to stderr on `/quit` or without a UI, since Pi stops the TUI before `session_shutdown` on `/quit`. The next session's client holds every physical write until that disposal settles and inherits the refusal first, so a command sent during the reset never reaches a fresh helper before the old status is known; concurrent resets chain the refusal to the newest client, and each disposal starts its own bounded wait when it begins, so concurrent resets overlap their waits instead of stacking them; a disposal resolves once both its own wait and its predecessor's disposal have settled. A release submitted when that wait ends is marked delivery-unknown first and named so, never resent. A reconnect or XTEST negotiation failure while releases are owed is `input_unsafe` naming them. SIGKILL, OOM, a crash or `panic = "abort"` skip cleanup, not the pre-press journal write. A rejected press is not owed; one whose reply was lost is. A stop after any posted XTEST event, or after an unconfirmed post, is `unknown` with `evidence.deliveredUnits` (confirmed events, owed releases included), `evidence.deliveryUncertain` and the refusal code. `act_ui` runs no later action and says not to replay; a stopped batch stays `unknown` once an earlier step ran. A strict-headless batch whose reply was lost is `unknown` with no step index, an abort during the follow-up observation keeps the stop text and its `unknown` trace on the thrown error, and a matching observed `setText` value never upgrades a stopped transaction to `worked`. A `didnt` refusal after an earlier step, e.g. a semantic step after a physical one, records `stoppedAt` even with no error and keeps the transaction `unknown`; so does an `input_unsafe` or `cancelled` thrown after an earlier step, keeping the checked prefix and stop index. Any stop, an errorless first-step `didnt` included, skips `expect` verification and value upgrades. No clipboard handling. |
| 5: retry | The bridge still retries `foreground_required` refusals outside strict headless. Result-based keyboard resend (a background `typeText` or `keypress` resent in the foreground after a `didnt` reporting `evidence.postedUnits: 0`) is currently inactive: no backend emits that result. A `typeText` is `worked` only when two successful readbacks differ; otherwise it is `unknown` with `evidence.deliveryUnknown`. An `AXPress` failure other than a dead element or a refused action (e.g. `cannotComplete`) is `unknown` with `ax_delivery_unknown`: no second press, no pointer fallback. A non-web `AXValue` write that fails ambiguously (e.g. `cannotComplete`) is `unknown` with `ax_delivery_unknown` and `evidence.deliveryUnknown`, and is not retried. A non-web accepted `AXValue` write whose readback is stale or failed is `unknown` with `evidence.deliveryUnknown`, never `foreground_required`, so the bridge does not automatically resend it (#1290). Each stops the transaction (#1240, #1241). | Shared fallback; a `didnt` without `evidence.postedUnits: 0` is not resent. | Shared fallback; a `didnt` without `evidence.postedUnits: 0` is not resent. X11 reports `didnt` or an error only when no input was posted or may have been. |
| 6: strict headless | Prohibits synthesized input, focus and cursor movement; input requiring foreground returns `foreground_required`. | Prohibits raw input and forced focus; raw-input refusal can be `coordinate_blocked`. | Prohibits XTEST and EWMH focus. A physical-only request (a coordinate target, an element action AT-SPI cannot perform semantically, or `focusWindow`) returns `foreground_required` right after request-shape validation, before any look, target or root lookup and before connecting to AT-SPI, so an unknown handle or an unavailable bus never masks it. An element `press`, `click`, `setText` or `typeText` tries AT-SPI first and is refused the same way only when it would fall back. This holds on X11, Wayland and with no graphical session, batch steps included (#1298). |
| 7: root selection | Enforced by bundle id. | Enforced by executable basename. Unidentified roots are listed as blocked and refused with `app_blocked`. | Enforced by executable basename: the `/proc/<pid>/exe` of the process that owns the root's own AT-SPI bus connection (a unique `:1.N` name), as reported by the bus. A window listed on another connection than its application entry never inherits that entry's identity, and a snapshot never reads a descendant on another connection (it stays `truncated`). X11 `WM_CLASS` (root `metadata.wmClass`) can only add a block. It is attributed only from an unambiguous window pairing: when another window of the same PID ranks equally (e.g. two same-title, same-bounds windows), the root reports no `wmClass`, and every tied window's class becomes a block-only alias, so a blocked sibling refuses the root conservatively (#1300). The app-supplied accessible app name is not used for `blocked_apps` or `browser_use` (#1295). Unidentified roots (unreadable `exe`, unknown PID, a foreign or well-known connection, a PID namespace mismatch, or a sandbox/proxy host such as `xdg-dbus-proxy`, `bwrap`, `flatpak`, `snap` or `snap-confine`) are listed as blocked and refused with `app_blocked`. `read_text` first looks up the exact root that owns the look by the AT-SPI bus name and object path the look retains, not its `@w` inventory handle or X11 window, so observing another app in between does not stale it. The lookup reads only the registry and that root's own application, and refuses the root when it is gone or under another PID (`root_stale`), unidentified, blocked or owned by a changed executable (`app_blocked`). Its X11 pairing ranks against the root's own live AT-SPI name and extents, never the frame or title the look saved, and the X11 listing it pairs from is bounded at 2 s (`metadata.x11Pairing`: `paired`, `ambiguous`, `unpaired`, `absent` or `unavailable`). Only a missing X display (`DISPLAY` unset or empty: no X11 session and no XWayland) is `absent`, confirmed absence of class evidence, and the read proceeds. With an X display, a listing that fails or passes the 2 s bound is `unavailable`: the window's `WM_CLASS` might be blocked, so `read_text` refuses with `inventory_incomplete` rather than treat the missing aliases as a clean policy check, and so does any other or missing status. One X11 listing runs at a time, shared by `listRoots` and `atspiLookRoot`: concurrent requests take turns within the 2 s bound, one absolute deadline per request that is checked again once the request has the slot (a request past it starts no listing) and once the reply is read (a reply read past it is `unavailable`), a listing stuck past it keeps its thread and X11 connection until it returns (x11rb has no per-request deadline), and every request in the meantime waits out the bound and is `unavailable` without starting another, so a stalled X server never accumulates threads. Discovery applies the same rule (#1311): `listRoots` reports each root's `metadata.x11Pairing` from the same bounded listing, and the Linux backend lists a root with any status other than `paired`, `ambiguous`, `unpaired` or `absent` without its `appId`, so `find_roots` shows it blocked and `unidentified`, and `observe_ui` and every action that resolves it refuse it with `app_blocked`. A listing is `unavailable` as a whole, never partial, when it returns an error, passes its deadline, or any X11 request it makes to enumerate, pair or classify windows fails, by a dropped connection or an X11 error (e.g. a window closed mid-listing): the atoms, the active window, the client list, and each window's geometry, position, `_NET_WM_STATE`, `WM_CLASS`, `_NET_WM_PID` and title. So is a `WM_CLASS` the reply did not carry whole (not a `STRING`, or past its 4 KiB read), and a present 32-bit property (the client lists, active window, `_NET_WM_STATE`, `_NET_WM_PID`) of another type or format or not read whole: unread, never absent, so a malformed `_NET_WM_PID` never leaves its window unpaired. The `_NET_CLIENT_LIST` fallback (no `_NET_CLIENT_LIST_STACKING`) fails the same way. Only a successful reply without the property (type `None`) is absence: a window without `WM_CLASS` has no class, and one without `_NET_WM_PID` pairs with no root, so a root with no window of its PID is `unpaired` and admitted on its executable. A filtered `find_roots` lists every app it matched in one `listRoots` request (`pids`) and one X11 listing, so a stalled X server costs it one 2 s wait rather than one per app queued past the 15 s client deadline. That request reads the apps' AT-SPI entries four at a time (`listRoots` unfiltered too), so up to four slow providers overlap: the accumulated latency drops to about one slow read per four apps, not to one read. Roots keep the registry's application order, and every app is read before the reply, so a PID-scoped request with any failed app read (a timeout, or a read that panicked) fails with the first such app's error in that order, never a partial list (#1320). Limit: more than four slow apps still add up, e.g. 40 apps at 1.7 s each pass the 15 s client deadline. A stalled or broken X server on an X display refuses every Linux root until a listing completes. Limits: a whole `WM_CLASS` that is not two NUL-terminated strings attributes no class, titles (ranking only) are read to 4 KiB, and `WM_CLASS` is app-supplied. A tie is `ambiguous` even when no tied window has a class, so an empty alias list never reads as a clean pairing. A lookup that times out in the helper, or gets no reply by the client deadline, is `inventory_incomplete`, never absence; an abort or a helper exit stays a lost reply. A malformed reply (no root object or no valid PID) is an error, not absence (#1300). When the bus supports `GetConnectionCredentials` `ProcessFD`, `/proc/<pid>` reads are bound to that pidfd by verifying its `/proc/self/fdinfo/<fd>` `Pid:` matches `pid` both before and after reading; a failed verification refuses identity (and drops block aliases) without falling back. Only when `GetConnectionCredentials` is unavailable (`UnknownMethod` / `NotSupported`) or omits `ProcessFD` does the helper fall back to confirming the root's bus PID again after the read (#1294); lookup failures, timeouts, and malformed credentials fail closed without falling back. Before reading target credentials, the helper compares the bus-reported PID of its own unique connection with `getpid()` and refuses identity on mismatch or lookup failure (#1912). These separate checks are not atomic. The reads and checks run only for roots a PID-scoped request wants, for every root of an unfiltered `listRoots` and for `atspiLookRoot`: a PID-scoped request skips any other app right after its initial lookup (`GetConnectionCredentials`, plus `GetConnectionUnixProcessID` when credentials are unavailable or omit `ProcessID`). An interpreter's (`python`, `python3`, `python3.N`, `node`, `nodejs`, `java`, `gjs`, `gjs-console`, `perl`, `ruby`) hosted script or module from `/proc/<pid>/cmdline`, read in the same window before verification, and Flatpak/Snap sandbox aliases (see [`blocked_apps`](#blocked_apps)) are block-only. Residual gaps: `execve()` keeps the same process instance/`ProcessFD`; out-of-scope PIDs skipped before `verify_pidfd` in a PID-scoped listing can still miss a colliding-namespace PID; and without `ProcessFD`, inherited bus FDs, delayed hangup processing, PID reuse before the read, or colliding numeric PIDs across namespaces remain unguarded (#1912). |
| 9: codes | Uses contract codes where applicable. | Platform-specific codes remain, including the strict-headless divergence above. | X11 pointer admission uses `occluded_target` for a covered point and `coordinate_blocked` for one outside the window. Platform-specific codes remain, including `input_unsafe` and `cancelled`. |

Configuration `blocked_apps` warnings use a UI notification when available and stderr otherwise; shutdown warnings also use stderr on quit because the TUI has already stopped.

### Linux X11 recovery

On Linux X11, the helper journals key and button release debt in `$HOME/.pi-computer-use-input/release-debt.json`. Helpers sharing a home share one lock even through different `DISPLAY` aliases. A busy lock refuses XTEST actions; a record for another X server instance, login session or boot is neither relabeled nor cleared. A fresh helper refuses any record before connecting to X11: an up observation cannot prove that the previous connection has no press still queued. Stop all helpers sharing the home, release the named inputs by hand on the original desktop and verify they stay up, then remove only `release-debt.json`, never `lock`, before restarting Pi. Keep the same `HOME` across helper restarts. On Linux, it must be absolute, with no `..` or symlink components. Its ancestors must be owned by root or the helper user, and writable shared ancestors must have the sticky bit. A press with unknown delivery also requires manual recovery in the same helper: a new X connection cannot prove that the old one has no press still queued. A definite release rejection stays retryable in the same helper, including its one exit attempt. A rejection of that exit attempt does not restore retry eligibility. If `XDG_SESSION_ID` is unavailable, the current connection can finish its own cleanup, but debt that survives it requires manual recovery. If the desktop binding cannot be read or a journal update fails, the refusal names existing recorded inputs when available and gives manual recovery instructions. Status 3 still latches `input_unsafe` in the client until restart, including the journal recovery instructions when reported. A valid prior record refused on startup or a failed journal update still unresolved at exit also produces status 3, even if nothing is known to be held. Helpers lacking the `release-journal` feature are rejected even when they report protocol 11; replace or rebuild them to get this behavior (#1256). Opening the lock removes `.probe-<pid>-*` and `.stage-<pid>-*` files left in the journal directory by another pid, e.g. after a kill. `focusWindow` also opens an XTEST connection and takes this journal lock, so it refuses, with `input_unsafe` for a record or an unresolved journal problem, and while another helper holds the lock, even though activation posts no input (#1456).

Journal and focus safety are verified across three layers (single-slot per-`HOME` serialization only; `#1432` was closed not planned, so per-server debt isolation is not delivered):

- In-process mocks, injected hooks, and socket-pair wire doubles: native unit tests (`RecordingSink`, `SYNC_HOOK`/`PROBE_HOOK`, `ScriptedStdout` on a paused clock, and `x11::wire_tests` over `UnixStream::pair()`) cover drag refusal/deadline/release-outcome logic, uncertain drag and chord presses refusing reconnect even when `is_down` reports up, newest-first settlement retaining remaining debt, `XtestSink::post` error vs disconnect classification (including carrying the failed release state into reconnect), `wrap_open_error` recovery formatting (tested directly, while `wire_tests` asserts `XtestSink::new` returns `Err` on atom-intern disconnect), shutdown bounds, and journal validation/replacement guards. Node/Vitest tests mock child emitters for status-3 latching, bounded stderr draining, signal death after physical writes, and overlapping resets (`test/linux-helper-client.test.mjs`, `tests/linux-helper-signal-death.test.ts`), and check `KILL_GRACE` parity against `main.rs` source text (`tests/linux-kill-grace.test.ts`).
- Process stand-ins (real `linux-bridge` binary with the dev-only `testing` feature, no X server): `native/linux/bridge-rs/tests/protocol_tests.rs` runs `testingAct` (against `RecordingSink`) and `testingStall` (sleeping in `off_worker`) for saturated shutdown, stalled typing and drag press/motion exits within `KILL_GRACE`, typing (scripted and wall-clock) and drag (scripted) deadlines skipping later units, and same-helper release-first settlement of rejected releases vs refusal of delivery-unknown releases.
- Live X11 server (`computer-use (linux-x64)` CI runs `npm run test:linux-live` and `npm run test:stock-pi-smoke` on private `Xvfb` displays; both launchers retain scratch directories if process-group cleanup cannot be verified): `live_x11_journal` exercises real XTEST key press/release, first root-token initialization, reconnect binding, and restart/focus refusal with retained debt; `live_x11_drag_and_recovery` exercises real XTEST drag press/motion/release, button-held `unmap_window` + `move_pointer` refusal and drop cleanup, reconnect release-first settlement from hand-seeded post-rejection debt (`ambiguous: false` in memory, `true` on disk), held-down delivery-unknown release refusal without resend (then settlement after manual release), and delivery-unknown press refusal while `Xvfb` reports the key up; and `runRestartedHelperRefusal` verifies the built `linux-bridge` binary refuses `focusWindow` and exits status 3 while leaving `release-debt.json` unchanged byte-for-byte.

Remaining limitations: live `Xvfb` runs do not inject server hangs or dropped X11 acknowledgements inside `Xvfb` itself (those wire faults are exercised over `UnixStream::pair()` in `wire_tests`, and stalls in `RecordingSink`/`testingAct`/`testingStall`); isolated `Xvfb` runs use separate `HOME`s rather than cross-home per-server debt isolation; non-cooperating same-user processes can race destination checks between validation and rename/unlink; and `SIGKILL`, OOM, or `panic = "abort"` skip cleanup and rely on the pre-press journal write and manual recovery.

| Separate transport | Current delivery |
| --- | --- |
| CDP/browser | Browser-state `act_ui` uses page-scoped DOM methods and CDP `Input` commands, not native desktop input. It dispatches synthesized page mouse and key events even with `headless: true`: the desktop `ax_only` gate does not apply. Native app selection policy does not apply to CDP pages. Press/release commands are paired on success, but there is no general owed-release or partial-delivery count guarantee. |

On Windows, `blocked_apps` matches the **window owner process**, not a shell, launch alias, or
hosted app. Match the exact executable basename, case-insensitively: `powershell.exe` matches
`POWERSHELL.EXE`; `powershell` and `C:\Windows\System32\powershell.exe` do not. Entries are opaque:
no directory stripping or `.exe` synthesis. The defaults include `conhost.exe`, `OpenConsole.exe`,
`wt.exe`, and `wsl.exe` when those processes own a root.

Windows saved roots and states retain the owner identity and recheck it against the exact root before live access. Older Windows session records without an identity require `find_roots` and a new observation. Look IDs are scoped to one helper lifetime: after a restart, observe again before reading text.
The helper requires the admitted HWND and PID to match the owning look before a live UIA text read.
Windows roots and looks are bound to a window instance: the owning PID, that process's creation
time, and an opaque instance tag the helper stores as the `PiComputerUseWindowInstance-v1` window
property (written once per window lifetime under a per-helper lock; an existing tag is kept). Windows
drops window properties when the window is destroyed, so a replacement window that reuses the exact
HWND, even in the same process, has no tag or a different one, and a reused PID has a different
creation time. Each root ref names one instance:
- Discovery issues the native root ref (`@w`) per HWND and tag, and `find_roots` issues the `@r` per
  native ref, so a same-HWND replacement is listed under a NEW `@r`. A root ref denotes the instance it
  was issued for; rediscovery never moves an old ref onto the replacement
- <a id="windows-root-deltas"></a>A `rootDelta` item of an `act` or `actBatch` reply that comes from the before and after window listings carries
  the same native ref, from the same helper store, so it matches the root `listRoots` listed or will list. An item
  known only from a window event, and the foreground-app item, carry none. A replacement that reuses the
  HWND reads as `closed` under the old ref and `appeared` under the new one, unless a listing could not verify
  that window
- Native root refs are namespaced per helper lifetime: each helper process numbers them from a random
  nonzero 32-bit nonce in the high half of the ref number. After a helper restart an old `@r` stays
  `root_stale` even when the same HWND and PID now host an untagged replacement that the new helper
  tags (nonce collision ~2^-32)
- An old `@r`, and every look, wait, focus or action that resolves through it, fails with `root_stale`
  once its instance is gone; call `find_roots` and observe the new `@r`. A look stays bound to the
  instance it observed, whatever a later discovery lists
- A root whose owner, process start or tag cannot be verified at discovery (e.g. a UIPI-protected or
  exited process) is listed as `unbound` and refused with `root_stale` and a "could not be admitted"
  message, distinct from the stale-instance message
- Without a look, the helper requires the exact `rootRef` for `uiaWaitFor` and resolves only that ref's
  binding, never the latest binding of the HWND
- The extension compares Windows roots by that instance's native ref, never the HWND: after an action
  the closure probe reports `target_closed` when only a same-HWND replacement is listed, and a new
  observation never reuses the old instance's outline refs

On Windows, `wait_for` and `act_ui` postconditions check the admitted instance before every UIA
poll. A closed HWND, a different owning PID or process, or a replacement window fails the next poll
with `root_stale`. Text reads and each wait poll recheck that instance after acquiring the UIA root,
before walking it, and again after the walk, discarding the result as `root_stale` if a check
detects drift. These are samples, not continuous monitoring. Whenever a live call (desktop access
check, capture, UIA resolution) fails, the helper samples the instance again before returning, so a
closed or replaced window reports `root_stale`; `coordinate_blocked` means the instance still matched.
Looks check the instance before capture, again after waiting for the input lease, before and after
baseline capture, before and after every raise and retry in foreground activation (a replacement after
a raise is `root_stale`, uncertain only once the Alt hint was posted), around each render and UIA extraction, and after capture, discarding
elements captured across a replacement. Focusing a saved root and opening a browser location
recheck after the lease wait and across every raise and retry. Point and ref raw-input paths
(ref click, press, wheel and drag, type, keypress and raw set text, and point click, scroll and
drag) resample the admitted instance after the final `ElementFromPoint` / `RuntimeId` occlusion hit
test or point ownership check and directly before every `SendInput` post,
refusing replacement while running button and modifier cleanup and preserving uncertainty when
input has already been posted. Every ref action (semantic pattern, focus for typing,
occlusion hit test and coordinate fallback) resolves its UIA element through that check: the
instance is sampled before acquiring the root, after it, after the RuntimeId search, and before
mutating patterns or `SetFocus`, so the element a mutation uses is the one validated.

Limits of the instance tag:
- It detects NON-ADVERSARIAL replacement, not authenticity. Any process UIPI lets write the window
  (the owner, or an equal or higher integrity process) can copy the admitted tag onto its own
  replacement or overwrite it; neither is detected
- A restarted helper accepts a tag that already exists without writing one, including one a previous
  helper or another process wrote
- Two helper processes (e.g. two Pi sessions) are not serialized against each other; concurrent first
  admissions of one window can leave one helper's binding stale, which fails closed with `root_stale`
- The tag binds the top-level HWND. For a frame-hosted app (e.g. `ApplicationFrameHost.exe`) it binds
  the host window, not the embedded app, so replacing only the hosted content is not detected
- Checks are samples between steps; a replacement in the instant between the final sample and an OS
  call is not detected

Known blocked desktop roots fail before helper readiness for live operations, including
`search_ui` OCR and `expand_ui` scoped looks. When `observe_ui` explicitly selects the saved
state's `@r`, this check covers both the saved owner and the latest root record.
On macOS this is an intentional ordering change:
`app_blocked` wins even if helper readiness would also fail. The macOS lists, matching, and
helper payloads are unchanged. Cached searches and expansions that need no new look remain available.

The cross-OS conformance suite and Linux keyboard-at-coordinate refusal are separate work.

## Documentation

- [Preserved guides and reference](#preserved-documentation)
- [macOS targeting and carried behavior](#macos-root-targeting)

The upstream website is retired. Its prose is preserved below; source-bound website generators no longer run.
The entry is `src/index.ts`. `test/` stays until #871 converts and moves the tests together.
The package declares `./src/index.ts`. Integration loads it in a real stock session without driving a desktop.
Build local native helpers with `make bridge`; `build` produces the macOS payload on macOS and is a no-op elsewhere.
The published tarball still includes macOS helpers, built rather than committed.
The upstream guides below are historical. Use the repository commands above for this workspace.

## Changelog fragments

Add new changes as `changes/<issue>.<category>.md` fragments rather than editing `[Unreleased]`.
The [fragment format](https://github.com/nredd/pi-harness/blob/main/packages/subagents/README.md#changelog-fragments)
and [folding procedure](https://github.com/nredd/pi-harness/blob/main/docs/releases.md#changelog-fragments)
are shared across packages.
`[Unreleased]` was empty when this package was enrolled.

## Checks and release

`npm run check` runs the deterministic JS/TS suites on Node (`coverage/primary/`), the async
verification suite on Node (`coverage/async/`), and the same runtime suite on Bun
(`coverage/bun/`). Neither Node nor Bun applies Vitest `coverage.thresholds`;
[repository coverage accounting](../../scripts/coverage.py) ([docs/coverage.md](../../docs/coverage.md))
enforces zero misses across the full `computer-use` JS/TS inventory (`src/` non-declaration files
and `scripts/*.mjs`, including `src/platform/macos/helper-build.mjs` and
`scripts/swift-coverage.mjs`), `tests/fixtures/check-async.mjs`, and the Python fixtures
(#645, #1274, #1915). Under WSL2, Node and Bun report `process.platform === "linux"`, so local runs
account as `linux-<arch>` rather than a separate WSL2 or Windows receipt; opt-in `test:wslg-smoke`
and `test:wsl-windows-smoke` stay outside deterministic coverage accounting.
Vitest reports native and live suites off their platform or opt-in as skipped. `test/macos-helper-live.test.mjs`
and the TCC-granted smoke are NOT RUN in CI; see [Live suite](#live-suite).

`npm run coverage:rust` needs Rust `1.97.1` with `llvm-tools-preview` and `cargo-llvm-cov` `0.9.1`, with
that rustup toolchain first on `PATH` (never a Homebrew `rustc` sysroot). The producer hashes
`Cargo.toml`, `Cargo.lock` and every file recursively under `src/` and `tests/`, including nested
fixture sources. Directory entries are not file inputs; linked/special inputs (including `Cargo.toml`,
`Cargo.lock`, `src/`, and `tests/`) fail explicitly rather than escape the crate or disappear from
metadata. This inventory does not select or exclude LLVM regions:

```sh
rustup toolchain install 1.97.1 --profile minimal --component llvm-tools-preview
cargo +1.97.1 install cargo-llvm-cov --version 0.9.1 --locked
export PATH="$(dirname "$(rustup which --toolchain 1.97.1 cargo)"):$PATH"
```

Before running, `rust-coverage.mjs` clears any stale `coverage.json` and `metadata.json` from
`--output` and publishes both only after validation succeeds. Windows Rust coverage is excluded
from CI and accounting (see
[docs/coverage.md](../../docs/coverage.md#windows-rust-producer-exclusion-and-historical-lcov-reconciliation-1919));
`--crate windows` remains opt-in for manual native Windows hosts only and refuses non-`win32` hosts.

The Linux Rust integration suite tests X11 root enrichment with synthetic snapshots: it checks
process ID filtering, title and geometry ranking, one-to-one window assignment, and propagation of
window metadata. It does not connect to X11 or AT-SPI.

`npm run coverage:swift` runs real-source headless motion and native assertions with one Swift
compiler worker. It covers analytic geometry, clock/lifecycle checks and the clamp mutation control.
This does not run the live overlay suite or prove physical pointer behavior.
`native/macos/tests/overlay_tests.swift` also checks the agent cursor dart on exact `agentCursorShape`
paths (axis, open notch, rounded tip, rotation by heading), renders `AgentCursorView` offscreen
through `ImageRenderer` (opaque orange body, translucent bloom, nothing past it or for an offscreen
renderer), pins the 8 s idle-hide delay and checks the idle-hide scheduler through an injected sleep
(receives the delay, fires once, never after cancellation); the default `Task.sleep` runs only with a
zero delay. These checks create no window: the cursor overlay window, its hosting view and
`AgentCursor.shared` stay live-only.
`native/macos/tests/headless_tests.swift` directly asserts complete `appBlockedMessage` literals for a
named bundle, nil (`unknown bundle id`), an empty bundle and a quoted Unicode application name.
These pure string checks do not discover applications or exercise live refusal callers, UI,
capture, input or permissions. LLVM regions are not branch outcomes or statements; the
full-source producer retains unexecuted live code.

`native/macos/tests/act_tests.swift` drives action dispatch and AX scroll traversal through fake
worlds and records constructed `CGEvent`s instead of posting them. It checks transaction
stopping, foreground retry and refusal order, scroll fallback, and pointer and keyboard event
sequences. It does not install a live input-suppression tap or exercise real application delivery.

`npm run coverage:swift` links all shipped Swift sources with the headless assertions.
Shipped sources are every `native/macos/src/*.swift`; tests are `native/macos/tests/*_tests.swift`, and a
Swift file anywhere else under `native/macos/` fails the run.
`native/macos/tests/ref_look_tests.swift` checks real `AXRefStore` ownership and snapshots plus
`LookNode.payload()` keys, flags, rectangles and recursive child order. It only constructs
self-process/managed-child AX handles and synthetic nodes, never queries AX attributes.
The child is reaped before assertions; a source-level guard forbids AX queries/actions.
Ordinary regression suites cover window equality, destination ownership, optional flags and child order.
Its AX traversal fixture returns a fresh equivalent node on the cycle's back edge, so identity-only
dedupe fails it; the walk dedupes by AX equivalence (hash buckets, then `CFEqual`).
`native/macos/tests/root_pairing_tests.swift` feeds synthetic CG window lists, detached `LookNode`
trees and fabricated root snapshots to root ranking, CG candidate and owner filters, AX/CG pairing,
look rect scaling, OCR placement, root identities and the root snapshot delta. Its only live calls
are AX title and frame reads on handles for PIDs above the macOS range, so pairing there sees empty
titles and frames; geometry and title pairing are checked on the scoring functions directly.
`native/macos/tests/ax_element_tests.swift` runs the AX element accessors, element payload and
`CGSize`/element decoding on application handles for PIDs above the macOS range. Those reads fail
at once, so it pins failure handling: a failed read stays failed and a sheet inventory incomplete,
never an authoritative absence; it holds whether the run is AX-trusted (`cannotComplete`) or not
(`apiDisabled`) and prints which. `native/macos/tests/root_event_tests.swift` installs observer states keyed by
plain identity tokens through `installRootObserver` (no `AXObserver`, no trust needed) to check the root
event log's cap, cursor, routing, LRU eviction and change wait, observed through an injected
`RootChangeWaiter` so nothing sleeps. One check creates a real `AXObserver` and prints `SKIP:` if the
caller is refused. `native/macos/tests/image_encoding_tests.swift` downscales and JPEG-encodes in-memory bitmaps;
a noise bitmap must encode larger at quality 1.0 than at 0.1. `native/macos/tests/look_tests.swift` runs
`look` past ownership on a stored root ref for such a PID, with an injected owner and an in-memory
capture: root and scope-ref resolution, downscaled JPEG and frame-sized image spaces, the scale factor,
the truncated outline root, the stored look record and base-look ref transfer across eviction. The
protection walk and OCR reader are injected; `readText: always` exercises the masked pixels without invoking Vision.
`native/macos/tests/act_tests.swift` also drives `act` through its edge branches on the injected `ActWorld`:
stale look ids, a missing or half target, missing keys, text, start or action name, a refound cached
handle, a frameless ref, AX value, range and action refusals with their single refind retry, ref paste
focus evidence and the sheet-count window change. A twice-refused `setText` is `didnt` with
`ax_write_failed` under every policy, and its exact trace pins no post, lock, activation or hit test.
Successful AX reads, observer registration and real captures stay live-only.
Unexecuted live code stays in the denominator; this slice does not claim whole-file coverage. Upstream pulls are manual; the sync ledger and its mutation runner are retired.
The behavior suites they invoked remain under `test/`, including the async EPERM refusal regression.

`npm test -- test/platform-linux.test.mjs --coverage.enabled=false` uses disposable protocol children, not a native desktop helper. Its closed-stdin
fixture initializes stdout before closing fd `0` (lazy pipe initialization aborts Node 26.12 on Darwin),
acknowledges verified closure while alive, and requires real `EPIPE` rejection plus child cleanup.
The next request carries a 64 KiB payload so Bun also reaches an OS write failure instead of accepting
a small write into its buffer. A successful write callback is not proof of delivery; runtime command
deadlines and error propagation are unchanged. Build-script tests assert the active runtime's executable,
use numeric exit-code sentinels on Node/Bun, and require actual invalid CLI/symlink entries to exit `1`.

The harness root `publish.yml` owns releases; nested upstream workflows are dormant reference source.
Local helper builds and local signing remain unchanged. Source preparation is not activation.

Linux source-build cleanup gives its detached compiler group a bounded TERM/KILL budget. A successful
KILL syscall alone is not treated as success: setup fails if the group cannot be confirmed empty, and
keeps a fresh-probe-guarded exit-time KILL backstop while ownership remains signalable. Only ESRCH
proves quiescence; permission or unexpected syscall errors surface uncertainty and revoke signalling.

## Upstream

Fork of [`injaneity/pi-computer-use`](https://github.com/injaneity/pi-computer-use) (MIT). It is not kept in sync with upstream.

## Signing certificate setup

From this package directory, `make signing-cert OUTPUT_DIR=<output-dir>` still creates
`key.pem`, `cert.pem` and `id.p12` (default `./signing`) for the upstream self-signed release
workflow. Keep those files permanently; this does not guarantee persistent TCC grants.
The existing Node minimum, Bash and OpenSSL requirements are unchanged. The harness release
workflow does not invoke this command or import a signing identity.

`scripts/make-signing-cert.mjs` owns directory/config creation, OpenSSL arguments, failure
propagation and successful cleanup. Tests inject every external command and use disposable
files, never a real identity, Keychain, trust operation or credential prompt. Istanbul measures
that JS code on Node and Bun, enforced at zero misses by repository coverage accounting. The Makefile target replaces the shell compatibility launcher; the Bash `read -r -s` password fragment are explicitly **unmeasured shell**, not covered Node
logic. The latter preserves Bash's terminal editing, whitespace, EOF and interrupt semantics
without a new password-input dependency. Remaining shell work belongs to #695.

## macOS root targeting

Carried behavior notes for `@nredd/pi-computer-use`. Root targeting is now based on upstream PR #95.

### Target contract

- On macOS, `find_roots` rejects PIDs above `2147483647` before app discovery. Root discovery
  sends only positive integer PID filters in that range to the helper. A finite fractional,
  zero, negative or out-of-range discovery PID is rejected, no longer truncated (`42.8` used to
  become `42`); an absent, null or non-finite PID still means unfiltered discovery. Native PID arguments
  accept only integers from `1` through `2147483647`, not zero or negative values. `act` validates
  the PID before looking up the look. For `look`, an omitted or null PID is allowed; a supplied PID
  must match the OS-resolved owner before capture. Native `listRoots` retains unfiltered discovery
  for omitted, null or nonnumeric filters.
- A root target is `{ pid, windowId?, rootRef?, windowRef? }`. `windowId` is present only when
  positive. An unpaired root (no matching CG window) has no `windowId`, never `0`.
- `rootRef` and `windowRef` are the same native ref. Every macOS helper call (`look`,
  `focusWindow`, `axWaitFor`) goes through `normalizeTarget()` in `src/platform/macos/backend.ts`,
  which sends only `windowRef`.
- The helper treats only a missing or null `windowId` as absent. A supplied ID must be a positive
  unsigned 32-bit integer or the helper returns `invalid_args`. The PID is checked first, so a request
  with both an invalid PID and an invalid ID reports the PID error. A stale `windowRef` without an ID
  never falls back to the app's first window. With a valid ID it still pairs by ID.
- Looks remember their `windowRef`, so `act` resolves the root by ref for unpaired roots.

### Capture

- Paired root: semantic and visual observation work.
- Unpaired root: semantic works. Visual `observe_ui` fails with `root_not_capturable`; use `mode: semantic`. The `act_ui` successor capture downgrades to semantic automatically.
  No other window is ever captured in its place.

### Modality

`isModal` is true for: a sheet child, role `AXSheet`, or `AXModal == true`. When the app does not
report `AXModal` at all, a dialog-like role/subrole still counts. An explicit `AXModal == false`
wins: Fusion's BROWSER sidebar (subrole `AXDialog`, `AXModal=0`) is nonmodal.

`act_ui` acts on, and captures the successor of, the root its state belongs to; it does not retarget to
a foreground modal. If a confirmed modal is in front afterwards, the result ends with a `Note:` line
naming it. Other tools (`observe_ui` without a root, `wait_for`, `read_text`) may still prefer a
confirmed foreground modal, so they can disagree with `act_ui` about which root is current.

### Post-action outcomes

Terminal `act_ui` results say the action was delivered, or, when the settled outcome is `unknown` without a stop, say
`Delivery of the action is unknown` and not to replay the transaction. A transaction that stopped (`stoppedAt`, a
keyboard stop or an indeterminate step) never reads as delivered, in a terminal or a successor result: one stop
formatter opens with the stopped action and its refusal or error code (`unknown` unless a plain identifier), e.g.
`Stopped at action N (code); whether the transaction was delivered is unknown.`, or, after a timed-out or otherwise indeterminate action, `Action N timed out;
whether it was delivered is unknown.` (with its code, e.g. `ax_delivery_unknown`, when that is not `timeout`). It names
earlier actions that may have delivered input, keeps the root observation of a terminal result on its own line, and
gives the replay decision once. Only a first action refused with a code or `0` posted units, with no uncertain delivery
or unconfirmed release, says `nothing was posted, so a retry is safe`; an errorless `didnt` does not prove that, and
every other stop says not to replay the transaction (#1281). A helper's evidence reaches that text only in closed
forms: an unconfirmed release is named only as `keycode N` or `button N` (`N` from 1 to 255), a posted count or stop
index only as a bounded integer, a root change's words and ref only from their known sets; anything else reads
`unknown` or is left out. Titles and error messages are not closed forms; they are
[rendered on one line](#text-from-apps-pages-and-helpers) (#2057). On Windows, native or over WSL2, a stop also adds the
[fixed guidance](#windows-host-control-from-wsl2) of a refusal code that has one. A successor result of an unstopped transaction reads
`Executed N checked UI actions`. An abort during the follow-up observation of a stopped transaction throws the same stop
text with its `execution` trace. Root-change lines and `successors` name roots as [Ref lifecycle](#ref-lifecycle)
describes. The result is also:

- `target_closed`, `cause: replaced`, `successors: [...]`: source root gone and new window, dialog or sheet
  roots of the same pid appeared and are still live (menus and popovers do not count). The text names each
  successor with its `@r` ref and asks for `observe_ui` on it.
- `target_closed`, `cause: closed`: source root gone, nothing replaced it.
- `post_action_observation_failed` with code `root_stale`: the root is still listed but the helper answers
  `root_not_found` for its ref (matched on the error code, not the message). A failed probe stays generic. Rediscover with `find_roots`.
- The identity probe proves `target_closed` only from a complete listing: it asks for an authoritative
  listing, and a probe that fails leaves the outcome `post_action_observation_failed`, even after an
  empty listing. The Linux helper fails a PID-scoped listing that timed out. Every macOS `listRoots`
  reply carries `complete`, false when the `AXWindows` list, sheet sources (`AXSheets`, children and
  their roles) or a skipped window's size could not be read, or the list exceeds 128 windows, unless the
  process has exited. A failed size read is retried once unless the window's paired CG bounds already
  admit it, and the window is filtered on the retry's value. A partial listing still resolves the roots
  it names, e.g. an observed root among an app's first 128 windows, but a saved root only by its verified
  identity (native ref or window id), never by title or rank: `observe_ui` and `wait_for` fail with
  `inventory_incomplete` for a saved root the listing omits instead of binding a same-title window, and
  `observe_ui` without a root does the same for an omitted frontmost window. The macOS client fails an
  authoritative listing without `complete: true` with `inventory_incomplete` too, including a reply from
  an older external helper that has no `complete` field, and reads such a reply as partial.
  Native macOS `rootDelta` likewise reports `closed` only against a complete listing, and `appeared` or
  `focused` only after one. It matches a root across listings by its CG window id, or without one by
  kind, role, title and frame. A root whose key may differ from one listing to the next is left out of
  that comparison and makes its listing incomplete, so it never shows up as `closed` plus a new
  `appeared` root (#1287): one whose CG pairing read its title or frame unsuccessfully (a later
  successful read does not vouch for that pairing), and an unpaired one whose title, role, subrole,
  position or size read failed (a sheet without its own title takes its window's, read or not). Apart
  from that, a key two roots share is ambiguous: both are left out the same way, whether two unpaired
  roots read alike or two roots carry one CG window id. One rule keeps the pairing heuristic itself from
  deciding the comparison: a root claims a CG window when it scores 0 or more for it, or when its own
  pairing read failed (an unread title or frame could score anything), and a root is keyed by its CG
  window id only when it claims exactly one that no other root claims. Every claimant of a CG window two
  roots claim is left out, e.g. two sheets of equal geometry, or a window beside one whose pairing read
  failed, so neither the listing order nor an unread competitor can move an identity. Same-app windows
  stacked within a few points of each other can therefore report no `closed` or `appeared` change at
  all. Discovery and target resolution still list every such root. `focused` compares only read focus. The native helper
  payload carries a window's `isFocused`, `isMain` and `isMinimized` only when the AX reply is a
  `CFBoolean`; a failed, absent or non-boolean (e.g. numeric `0`) reply leaves the field out, never
  `false`, and an unpaired window whose minimized read was left out omits `isOnscreen` too. A sheet's
  `isMain` and `isMinimized` are constant `false`, not reads, and its `isFocused` is its window's read
  focus, as before: the native helper derives a sheet's flags unchanged, and selection, `find_roots`
  details and ref records show a sheet with its window's focus, not its own (unknown, not `false`, when
  that focus was unread). Only `rootDelta` uses a sheet's own `AXFocused`, kept apart as `ownFocus`. A root
  present in both listings reports `focused` only when its own focus read `false` before and `true`
  after (a window's `isFocused`, a sheet's `ownFocus`); unread focus on either side reports none
  (#1303), so a failed read can hide a real focus change but never invents one. A root new since a
  complete listing whose own focus reads `true` reports both `appeared` and `focused`. A popup menu's
  `isFocused` is stamped `true`, never read, so a new menu reports only `appeared`. The macOS TS client keeps an omitted or non-boolean flag `undefined` through `listRoots`, `find_roots` details
  (left out of the stored result) and restored ref records (#1314): ranking gives the not-minimized bonus only for an
  explicit boolean `false` and the focused, main and onscreen bonuses only for an explicit boolean `true` (a menu's
  stamped focus and a sheet's inherited focus count), `find_roots` orders a root by focus only when it is an explicit
  `true`, and a modal takes over the target only when it is explicitly onscreen, not explicitly minimized and in front
  by explicit focus or z-order. An unknown minimized state alone never costs such a modal the takeover. Every Windows `listRoots` reply likewise carries `complete`, and the Windows TS client applies the same partial-listing and `authoritative` `inventory_incomplete` rules as macOS.

### Ref lifecycle

Measured, not assumed:
- The helper stores native refs (`w<epoch>-<n>` roots, `e<epoch>-<n>` elements) without TTL or idle exit.
  Look records are capped at 8; element refs are evicted with their owning look, as described below.
  Window refs persist until their AX element dies or the helper restarts. The daemon does not exit when idle.
- Refs carry a per-process epoch, so a ref from before a helper restart never resolves; it used to be possible
  for `w3` from an old helper to name a different window in a new one.
- Helper restarts happen on reinstall and permission relaunch; a protocol or executable mismatch is refused, not restarted. The extension's `@rN`
  records survive them, so `@rN` can outlive its native ref: expect `root_not_found` / "stale", then rediscover
  with `find_roots`. Refs from earlier sessions, pids and state ids are stale.
- Root deltas in `act_ui` results carry helper-native refs until `normalizeRootDeltaRefs()` maps them, once per
  transaction, to the extension's `@rN` for the same root (registered from `listRoots` under the identity
  `find_roots` uses), so root-change lines and the successors a replaced-root result names show refs `observe_ui` accepts.
  An earlier mapper registered a placeholder record under a different identity, so
  a dialog got `@r2` in the action result and `@r3` from `find_roots`; `test/unpaired-act.test.mjs` guards this and fails
  on the old code. Verified live on Bambu's Open panel (delta `@r2` == `find_roots` `@r2`). A delta whose root is
  gone (`closed`), or that no listing names, reuses the existing record or shows no ref. For the refs the Windows helper sends, see
  [Windows root deltas](#windows-root-deltas).
- Element refs live as long as their look: the helper keeps 8 look records and drops a look's element refs when it
  ages out (or when the look fails before being recorded). Unowned element refs (one-off element queries) sit in a
  FIFO capped at 1024. Window refs are deduped per window and not evicted (bounded by the number of windows).
  An incremental look (`expand_ui` graft, `baseLookId`) inherits its base look's refs, since the grafted outline
  still uses them. Acting with a current look on a ref whose look aged out fails with `stale_ref`; acting with an
  aged-out look id fails with `stale_look`. Both live-checked in `test/macos-helper-live.test.mjs`, which also fails
  when the base-look transfer is disabled (checked).

### Helper lifecycle

The helper daemon outlives pi, so a reinstall alone leaves old code running. Two guards:
- `scripts/setup-helper.mjs` stops the running helper (`pkill -f '<bridge> serve'`) whenever it replaces or re-signs the bundle, and changes nothing inside the bundle until `pgrep` reports no match (exit 1). Each `pkill`/`pgrep` probe is killed after 1 s or 64 KiB of output. A probe error, timeout or overflow, or a helper still matched by 20 `pgrep` checks 100 ms apart (about 2 s; up to ~23 s if every probe runs to its deadline), refuses the replacement. A refusal is final for that run: setup does not fall back to a source build and retry. Its message ends with the repair: quit the helper, then run `node scripts/setup-helper.mjs --runtime`. npm `--postinstall` never stops a helper: when one is running, or `pgrep` fails, it warns and leaves the bundle as is
- Limit (#1285): `pgrep -f` matches the literal command line. A helper launched through a symlinked app path has a different one, so setup can miss it and replace its bundle while it runs. Matching the kernel's executable identity needs the shared lifecycle machinery in #1285
- Automatic setup (`--postinstall`, `--runtime`) with a `PI_COMPUTER_USE_HELPER_APP_PATH` override replaces only nothing or this helper's own bundle: the bundle, its parent directory, `Contents` and `Contents/Info.plist` must be real entries, not symlinks, and `plutil -extract CFBundleIdentifier raw -expect string -n` must print the plist's (XML or binary) `CFBundleIdentifier` as a string that is byte for byte `com.injaneity.pi-computer-use`; a dictionary keyed by that ID is refused. Anything else, or anything it cannot inspect, is refused and left untouched; the refusal says to remove that entry, or correct or unset the override, then run `node scripts/setup-helper.mjs --runtime`. It rechecks right before changing the bundle, and signing reuses the identity resolved before that recheck, so no `security` lookup runs between the recheck and `codesign`. An operator run without those flags keeps replacing the destination
- Limit (#1285): the identifier guard prevents accidental overwrites; it is not authentication and does not stop a hostile bundle. Only the destination's parent is checked for a symlink, and a concurrent retarget of a symlinked ancestor between the final check and the recursive removal is not closed: that needs a private quarantine rename under a trusted parent
- The macOS client checks the daemon build on every managed connection before sending anything else. The helper reports its compiled package version and SHA-256 of the Swift sources `build:native` compiles (line endings normalized; any other `.swift` file in the checkout is ignored). A different or missing build is refused with `stale_helper`; the client never reinstalls, restarts or stops it. `/computer-use` shows the last reported build, or the reported and expected build after a refusal; a malformed build string shows as `unrecognized`
- The client launches the daemon or runs setup only on positive absence: `ENOENT` or `ECONNREFUSED` before connecting. A resident that answers diagnostics slowly is retried for up to 8 s (4 s per probe) and never relaunched; once a probe timed out, a later absence is not proof either, only a verified reply is. A timeout past that budget, a malformed or non-object reply, a disconnect or a connect error such as `EACCES` fails closed with `helper_inconclusive`: nothing is launched or installed
- Concurrent callers of one `MacosHelperClient` share one daemon start, so a cold start launches the app (`open -n`) once, not once per caller. Production commands, the activity glow and permission checks all go through the `macosHelper` singleton; a second client instance has its own start. A caller's abort ends only its own wait; once every waiter has aborted, the start is aborted at once, attempting to send `SIGTERM` to a pending `open`, and a later caller, even one arriving in the same turn, begins a fresh one. A failed start is not reused either
- A synthetic `abort` event on a still-live caller signal does not abandon its shared start. A real abort still abandons it even when an earlier listener stops event propagation.
- Limit (#1285): nothing coordinates separate processes, and a cold start that outlasts the client's probe loop (30 probes 100 ms apart after `open`) reports the daemon unavailable, so the next command can launch it again if the helper still appears absent
- Limit (#1285): once LaunchServices accepts the launch, the helper may not have bound its socket yet, even before `open` exits. Sending `SIGTERM` to `open` is best effort and cannot retract that handoff. If every waiter aborts in that window and another caller arrives before the bind, it sees positive absence and runs a second `open -n`. The helper's own lock stops two daemons from serving, not two launches
- `PI_CU_SOCKET_PATH` can point to an externally managed socket. Its helper must speak the expected protocol, checked with `diagnostics` on every connection before its first command, the activity glow's included (`helper_protocol`); its build, path and age are not checked, and the client never installs, launches or restarts it. Each connection rechecks the override against the default socket, by name in the canonical directory and by inode, so an alias of the default socket gets the build check, and the protocol and executable checks. The override is classified before and at connect, and stays exempt only when both agree; the result is fixed at connect, so retargeting it while a reply is pending changes nothing. An override that cannot be inspected, or that vanished after the connection was made, also gets it
- After the build matches, every managed effect connection, including `desktop_screenshot`, `desktop_input` and activity glow, refuses with `helper_mismatch` when its protocol or executable path does not match, or when its mapped executable identity (`executableId`, device and inode) is missing, invalid or differs from the installed regular file at `HELPER_APP_EXECUTABLE_PATH`. `ensureProtocol()` also checks its diagnostics connection. This catches a same-build replacement that changes the inode without comparing timestamps. The check uses `diagnostics`, not socket peer attestation (#1285), and never stops or relaunches the daemon: quit it, and the next command launches the installed app
- Limit (#1429): an in-place executable overwrite can preserve the inode. The compiled build identity hashes source inputs, not the installed executable's bytes or the daemon's mapped image, so it cannot prove those images match; no same-inode detection is claimed

### Whole-desktop control

Both tools exist on macOS only, serialize behind one lock, and refuse when `headless` is true or
`desktop_control` is false (`PI_COMPUTER_USE_DESKTOP_CONTROL=0`). They are on by default.

`desktop_screenshot` captures a full display (cursor included, `display` 0 is main) and states the
image-to-point mapping. The display capture excludes blocked apps from the ScreenCaptureKit inventory,
including apps whose windows are off-screen when the inventory is fetched. An app that launches after
the fetch is not excluded from that capture. `desktop_input` posts
physical HID input in global points: `moveMouse`,
`click`, `scroll`, `drag`, `typeText`, `keypress`. It moves the real cursor and types into whatever has
focus, so verify with a screenshot. Input goes to the *frontmost app*: raising a window
inside a background app is not enough (`focusWindow` can report `focused` while another app is frontmost),
so call `activateApp` first.

Non-pointer actions on the same tool:
- `activateApp { app }`: bundle id, then display name, then executable name (`ambiguous_app` when two running apps
  share the winning name; paths are rejected). Launches the app when not running and fails with
  `activation_failed` unless it is frontmost within 5s; `app_not_found` when neither running nor installed. It runs
  `/usr/bin/open <bundle>` as a killable subprocess: AX `AXFrontmost` and `NSRunningApplication.activate` were
  refused from the background helper live (macOS 14+ cooperative activation), and an in-process
  `NSWorkspace.openApplication` hung in `_sandbox_extension_issue` and wedged the daemon. Unbundled executables
  get AX + `activate()` only.
- `readClipboard`: plain text only, capped at 100k characters (`truncated`); non-text gives `clipboard_empty`. The
  result is fenced in `<clipboard>` and labelled as data, since it can hold anything (including secrets) and is
  gated only by `desktop_control`.
- `writeClipboard { text }`: replaces the clipboard with plain text.

`scroll` takes [scroll deltas](#scroll-deltas) and follows macOS natural scrolling: `scrollY: -5` arrives as a positive delta. Prefer `act_ui` for controls reachable by ref. Helper commands:
`captureDisplay`, `desktopInput` (wire actions `type`/`key`). Needs Screen Recording and Accessibility.

### Tests

`npm test -- test/macos-observe-target.test.mjs --coverage.enabled=false`, `test/macos-native-pure.test.mjs` (links all five production Swift files into the headless assertion binary),
`test/act-outcomes.test.mjs`, `test/desktop-tools.test.mjs`, `test/unpaired-act.test.mjs` (stubbed backend: unpaired successor, delta refs, lock
scope). `PI_COMPUTER_USE_LIVE=1 npm test -- test/macos-helper-live.test.mjs --coverage.enabled=false` drives the real helper against an `NSAlert` fixture
(`windowElement`, `look`, `act`, `axWaitFor`, `desktopInput` parsing, `activateApp`, clipboard round trip with
restore, ref epoch across a restart, look-scoped ref eviction). See [Live suite](#live-suite).

#### Live suite

Owner-only, on an otherwise idle desktop: it manipulates fixture windows, apps and the clipboard. It starts
a helper on a private `cu-owned-*` socket, restarts it, and stops it in teardown; the shared daemon is never
restarted or stopped. Before any fixture runs it fails when the helper reports no Accessibility or Screen
Recording grant, or a locked screen. If `open` fails before any helper process is seen, teardown waits 30s and
then fails: the launch outcome is unknown, and the error has the `pgrep` to run.

The clipboard round trip holds every item and flavor in a separate fixture process and restores them, leaving
anything copied after the probe alone. A flavor it can't read is left for macOS to regenerate from the rest,
once a scratch pasteboard shows it does (e.g. the UTF-16 text derived from RTF); otherwise the run fails, naming
the flavor, before anything is written. The regenerated bytes of such a flavor can't be compared with the
original's: only that it is offered again. A copy made between the snapshot and the probe is overwritten by the
probe and fails the run. macOS may ask to let the terminal paste; refusing fails the run.

By default the helper is a direct child (the installed one unless `PI_COMPUTER_USE_HELPER_APP_PATH` is set), so
TCC attributes its requests to the launching terminal, which then needs both grants.

`PI_COMPUTER_USE_LIVE_LAUNCH=launchservices` opens the helper through LaunchServices instead, so its own grants
apply. It only opens a bundle outside `/Applications` and `~/Applications`, and fails when the running build
doesn't match this checkout.
Sign it with the identity of the granted helper (setup picks the same one by default), or the grants don't
carry over. From `packages/computer-use`:

```sh
dir="$(mktemp -d)"
npm run build:native
PI_COMPUTER_USE_HELPER_APP_PATH="$dir/pi-computer-use.app" node scripts/setup-helper.mjs --runtime
PI_COMPUTER_USE_LIVE=1 PI_COMPUTER_USE_LIVE_LAUNCH=launchservices \
  PI_COMPUTER_USE_HELPER_APP_PATH="$dir/pi-computer-use.app" \
  npm test -- test/macos-helper-live.test.mjs --coverage.enabled=false
pgrep -fl "$dir" || echo 'no helper left'
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister \
  -u "$dir/pi-computer-use.app"
rm -rf "$dir"
```

A run killed before teardown can leave the helper running: `pgrep -fl 'bridge serve --socket .*cu-owned-'`.

To check TCC, read the log right after the run (`--info --debug` entries don't last). Line shapes as seen on
macOS 27.3:

```sh
log="$(mktemp)"
/usr/bin/log show --info --debug --last 10m --predicate 'subsystem == "com.apple.TCC"' >"$log"
grep -F 'Handling access request' "$log" | grep -F 'Sub:{com.injaneity.pi-computer-use}'
grep -F 'AUTHREQ_PROMPTING' "$log" | grep -F 'com.injaneity.pi-computer-use'
```

`tccd` logs allowed requests too, so the bar is zero denials and prompts for the helper, not zero entries:
the first `grep` prints lines and every one says `Auth Right: Allowed`, the second prints nothing and no
permission dialog appears. No lines at all proves nothing. Then `rm "$log"`. `/usr/bin/log` because zsh has a
`log` builtin.

### Real GUI validation

Run 2026-10-07 against existing Fusion (pid 32012) and Bambu Studio (pid 65354), fork `v0.5.1-nredd.1`
(`2c3dd8b`). Gotcha: the helper process started before the rebuilt binary was installed kept running
the old code; the sidebar still showed `modal` until the helper was killed and respawned.

Worked:
- Fusion BROWSER sidebar (`AXDialog`, `AXModal=0`, pairing low/10): `modal` on 0.5.1, nonmodal on the fork.
  Semantic observe of it works.
- `act_ui` press on the main window while the sidebar was up: delivered to the main window and the
  returned state was the main window (`@r2`), not the sidebar. Used the already selected Py radio, no
  design change.
- Bambu Cmd+O raised an "unsaved changes" prompt (`dialog`, modal, exact pairing). Escape cancelled it.
  `act_ui` reported the source root closed with no successor (`cause: closed`) and no fabricated state.
- Stale and bogus refs (`@r16` after the dialog closed, `@r99`) fail with a clear "stale" / "not available
  in this session, call find_roots" error.

Observed, not fixed:
- observe on a root ref can return a different `@r` (`@r16` -> `@r17`). Root cause found later: action results
  printed helper-native refs; fixed by `normalizeRootDeltaRefs()` (see Ref lifecycle).

Not validated:
- An unpaired dialog (no `windowId`): none was available, every dialog seen paired. The `windowRef`
  forwarding and `root_not_capturable` paths are covered by unit tests only.
- `root_stale` and `cause: replaced` on a live app; ref expiry after long gaps (no TTL measured).
- Fusion batch (Py via SPACE, click console, type, RETURN) was not re-run.
- Bambu Cmd+I/Cmd+N dialogs.

#### Whole-desktop tools (live, 2026-10-07, two displays, unreleased build)

Worked:
- `captureDisplay` on both displays (main 2560x1080 at 0,0; second 1920x1080 at 341,-1080, i.e. negative y); bad display index -> `display_not_found`
- `desktopInput` `moveMouse` lands exactly, including negative y on the second display; the returned `mouse` is read back in the same top-left global space
- In a scratch TextEdit document: click, unicode typing, `return`, `cmd+a`, `delete`, triple-click, drag-select (selected text confirmed via AX), scroll
- Invalid actions and arguments fail with `invalid_args`

Bugs found by the live run and fixed:
- Returned `mouse` came from `NSEvent.mouseLocation` (bottom-left origin) and was read before the move settled; now `CGEvent(source: nil).location` after a short settle
- Drags posted one event per waypoint; they now interpolate (<=12pt steps) with click state set



#### Later live results (2026-10-07, final helper)

- Second display (global origin 341,-1080), via a probe window that logs the events it receives (`scripts/fixtures/event-probe.swift`): left,
  right and middle clicks, double click, unicode typing, `cmd+k` (command flag set) and scroll all arrive at the exact global
  coordinates sent, including negative y.
- Multi-waypoint drag selects text in TextEdit; a rejected drag leaves no button held.
- Real modal `NSAlert` (`scripts/fixtures/alert-app.swift`): ref-only observe works, visual gives `root_not_capturable`,
  `act` press by ref dismisses it; the `act_ui` dismissal reports `target_closed`. Opt-in script: `PI_COMPUTER_USE_LIVE=1 npm test -- test/macos-helper-live.test.mjs --coverage.enabled=false`.
  It fails when `windowElement` is mutated to always fall back to the first window (checked).
- Fusion with the sidebar up: Py radio via SPACE, then click console field + `print(1)` + RETURN in one batch; the console shows `1`.
- Bambu Cmd+I: `act_ui` reports `New root: dialog "Open" (modal)` and a `Note:` that a foreground modal is in front. Background-delivered Escape
  returned outcome `unknown` and did not dismiss the panel; physical Escape via `desktop_input` did, once Bambu was frontmost.
- `activateApp` TextEdit, cmd+n, `writeClipboard`, cmd+v: the scratch doc's AX value is the clipboard text (incl. `é`);
  closed without saving, clipboard restored. Driven by the helper only, no AppleScript (`osascript` from a terminal
  triggers an Automation prompt per target app).
- `activateApp` launched Calculator (not running) and switched Finder <-> TextEdit; unknown names -> `app_not_found`.
- `desktop_input` moves running concurrently with a background `act_ui` click on Fusion: both completed, no errors.
- No natural unpaired dialog was found (the alert and Open panel pair with `low`/`exact`). The unpaired path is covered by the ref-only live
  runs above and by `test/unpaired-act.test.mjs` (stubbed backend).

Notes: desktop tools and `act_ui` share one lock. An `act_ui` transaction takes it lazily at its first foreground
(physical HID) step (the `needsForeground`/current-focus case, the side-effect-free foreground retry, the
`foreground_required` fallback) and keeps it until the transaction ends, so a later step relying on focus set by an
earlier one is never interleaved with `desktop_input`. Transactions that stay background/pid/AX never take it. Lock order is window write lock, then
desktop lock; the desktop tools take only the desktop lock. A queued call that is aborted never runs.

## License

MIT, retaining upstream's copyright in `LICENSE`.


## Preserved documentation

The following source documents are retained verbatim as historical reference. Website commands,
relative website links and generated source paths below describe the retired upstream site, not
supported harness commands. Use the current install/build instructions above.

<!-- Preserved from CONTRIBUTING.md -->

# Contributing

Thanks for helping improve `pi-computer-use`.

## Before you start

Open an issue before starting work. Use it to agree on scope, validation, and any user-facing behavior changes.

## Setup

```bash
npm install
npm test
```

Run this checkout in Pi:

```bash
pi --no-extensions -e .
```

If you change native code, rebuild the helper:

```bash
npm run build:native
```

macOS permissions should normally be granted to:

```text
~/Applications/pi-computer-use.app
```

Existing writable system-wide installs remain at `/Applications/pi-computer-use.app`.

## Validation

Use the smallest check that proves the change:

- Documentation changes: run `npm run docs:check`, proofread changed files, and check touched links or commands.
- TypeScript or schema changes: run `npm test`; if the public tool definition changed, run `npm run docs:generate` first.
- Native helper changes: run `npm run build:native` and `npm test`.
- Behavior changes: run `cubench` against the registered extension tools.

The in-repo legacy benchmark harness was removed because it targeted old direct action tools. Use `cubench` for behavioral validation.

## Pull requests

A PR should include:

- the linked issue
- a short description of the user-facing change
- permission, browser, or strict AX impact if relevant
- validation results

Keep unrelated formatting out of the PR. Commit generated reference changes when their source definition changed so CI can verify that the two remain synchronized.

## AI-assisted work

If AI tools helped produce the PR, include the thread or transcript so reviewers can see the context.

## Releases

Release notes use [`notes/release-template.md`](./notes/release-template.md). Maintainers handle releases.


<!-- Preserved from docs/README.md -->

# Documentation website

This directory contains the Next.js and Fumadocs application used to render the pi-computer-use documentation website. The content, navigation, generated references, and visual system are maintained specifically for pi-computer-use.

## Run locally

From the harness repository root, enter the imported package and install the website dependencies once:

```bash
cd packages/computer-use
npm install --prefix docs
```

Run all remaining commands from `packages/computer-use`, not the harness repository root.
Start the preview:

```bash
npm run docs:dev
```

Open http://localhost:8080/docs.

Build and validate it with:

```bash
npm run docs:build
npm run docs:site:check
```

## Content model

Public content lives in `content/docs/` and follows Diátaxis:

- `tutorials/` teaches through a guided first success.
- `how-to-guides/` gives steps for one operational goal.
- `explanation/` builds understanding of architecture and tradeoffs, organized by runtime concern.
- `reference/` provides exact interface, configuration, and platform lookup, organized by implementation boundary.

Navigation opens only the active branch. Platform reference should expose concrete subsystems rather than hiding them in one page; for example, macOS separates Accessibility and AX, capture and OCR, actions and input delivery, and the complete implementation inventory.

Every page below `reference/` is generated. Exact tool schemas come from `../extensions/computer-use.ts`; behavioral reference prose is extracted from marked documentation blocks in the source file that owns the behavior; navigation and the codebase inventory are derived from generator metadata and the repository tree. `../scripts/docs-generators/reference-evidence.json` independently lists required source symbols. Run `npm run docs:generate` after changing code-owned reference documentation, and `npm run docs:check` to detect output or evidence drift.

## Visual system

The website uses the quiet systems language: near-black olive surfaces, warm off-white text, sparse amber and green signals, square geometry, technical mono labels, condensed display typography, and a restrained 12-column editorial rhythm. Structure and reading order take priority over decoration.

Theme implementation lives in `src/app/global.css`. Keep new components responsive, maintain 44px interaction targets, and respect reduced-motion preferences.


<!-- Preserved from docs/content/docs/explanation/action-pipeline.mdx -->

---
title: 'Action execution and evidence'
description: 'How intent is validated, grounded, delivered, checked, and converted into one immutable successor state.'
---

An action is not considered successful merely because an input API accepted it. The runtime separates intent, delivery, and evidence so uncertain effects remain explicit.

## Ownership by layer

[`src/actions.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/actions.ts) validates action shapes, normalizes intent, resolves targets, tracks dependent focus, and decides whether retry is safe. [`src/bridge.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/bridge.ts) validates state ownership, acquires the resource lane, and coordinates the transaction. The selected platform backend grounds coordinates and refs, performs preflight, delivers input, and gathers evidence.

```text
intent → state validation → resource lock → grounding → preflight → delivery → evidence → successor observation
```

## Dependent transactions

One `act_ui` call can contain several ordered steps when no intermediate observation is required. The transaction validates one base state, stays inside one resource lane, and stops at the first failed or invalidated step. Partial results identify the checked boundary, after which the caller must observe again.

Focus established by an editable click can carry into a following unscoped typing step. This dependency is transaction-local rather than a mutable global focus assumption.

## Delivery versus success

Backends report `worked`, `didnt`, or `unknown`. Read-back values, selection changes, focused-window changes, sheets, and root deltas can provide evidence. A posted pointer or keyboard event alone may remain unknown.

Optional `expect` conditions add semantic evidence such as text or a role appearing or disappearing. A failed postcondition changes the outcome to `didnt`; event delivery is not upgraded to success.

## Retry safety

A retry is allowed only when checked evidence shows that the earlier attempt had no effect and the next strategy is policy-compliant. Ambiguous pointer outcomes are not replayed because duplicate delivery could produce a second side effect.

Platform mechanisms differ. The macOS backend can use AX operations, background `CGEvent` delivery, or controlled foreground fallback; [Actions and input delivery](../reference/platforms/macos/actions.mdx) documents that strategy. Windows uses UIA and native input while preserving the same outcome contract.

## Successor state

After execution settles, the backend observes one final root state. The runtime stores that complete immutable successor and renders a compact diff only when identity confidence and change size make the diff trustworthy. Otherwise it returns a folded full view.


<!-- Preserved from docs/content/docs/explanation/architecture.mdx -->

---
title: 'Architecture'
description: 'How immutable UI state, resource scheduling, observations, and checked actions fit together.'
---

`pi-computer-use` exposes one state-scoped interface for desktop and browser UI:

```text
find roots → observe one root → search/expand/inspect its state → act from that state
```

The agent still sees a multi-root forest. `find_roots` returns stable root refs (`@rN`) for desktop windows, transient surfaces, and CDP pages. Observing one root produces an immutable element tree whose refs (`@eN`) belong only to that returned `stateId`. Progressive disclosure is unchanged: the first view lists actionable controls, while `search_ui`, `expand_ui`, and `inspect_ui` query the full stored tree.

## Runtime model

Every live request follows one path:

```text
load saved state → prepare actions → run → observe → save → show changes
```

The implementation keeps that ownership explicit:

| Module | Owns |
|---|---|
| `state.ts` | Saved UI states, request-local state, restoration, and serialization |
| `actions.ts` | Validation, normalization, target resolution, dependent focus, and safe retry eligibility |
| `bridge.ts` | Tool coordination and resource scheduling |
| `view.ts` | Stable public refs and full-versus-changes rendering |
| `outline.ts` | Parsing and querying complete UI trees |
| `platform/*` | OS observation, input mechanics, and native protocol translation |

```mermaid
flowchart TB
    A["Agent tool calls<br/>Pi may issue them concurrently"] --> C["State-scoped contract<br/>root @r / stateId / element @e"]
    C --> Q{"Cached or live?"}
    Q -->|"cached search / expand / inspect"| S["Bounded immutable state store"]
    Q -->|"observe / act / live read"| R["Resource scheduler"]
    R --> D1["desktop-pid:123 lane"]
    R --> D2["desktop-pid:456 lane"]
    R --> B1["cdp:page-A lane"]
    D1 --> P["Platform-neutral backend"]
    D2 --> P
    B1 --> Cdp["Target-keyed CDP connections"]
    P --> M["macOS AX/capture helper"]
    P --> W["Windows UIA/input helper"]
    P --> L["Linux AT-SPI2 helper"]
    M --> O["OS UI resources"]
    W --> O
    L --> O
    Cdp --> O
```

There is no session-wide current UI. Every call hydrates request-local state from `stateId`; unrelated calls cannot overwrite one another. Stored observations are immutable and bounded, so old refs either resolve to their exact observation or fail clearly after eviction.

The scheduler serializes live operations only when they address the same physical resource. Different desktop processes and different CDP targets can run concurrently. Cached outline queries bypass it entirely. Every resource has a monotonically increasing epoch. A mutating call must present the epoch captured by its state; if another write won the race, the stale call is rejected before dispatch.

Desktop scheduling is conservatively keyed by process rather than window because accessibility focus, menus, and physical input can cross window boundaries inside an app. CDP scheduling is keyed by page target. Global physical input remains mutex-protected in the native helper; semantic AX/UIA work can overlap where the platform permits it.

## Observation and progressive disclosure

`observe_ui` asks the selected backend for one look. A desktop look combines root identity, accessibility structure, optional image evidence, OCR boxes when required, and capture metadata. A browser look converts the CDP accessibility tree into the same serialized outline shape.

The bridge stores the complete observation and returns a compact control list; `detail: "outline"` and `expand_ui` render the folded tree. The state owns its refs:

```text
@r3 browser page
  state A (epoch 4)
    @e1 document
    @e7 button

@r8 desktop window
  state B (epoch 2)
    @e1 application
    @e12 text field
```

`search_ui` and ordinary inspection are pure cached queries. A live escalation such as OCR or a refreshed truncated region is epoch-checked and resource-scheduled. It cannot silently graft data across a concurrent mutation.

## Acting and batching

`act_ui` runs one dependent action list:

```ts
act_ui({
  stateId,
  actions: [
    { action: "setText", ref: "@e12", text: "hello" },
    { action: "press", ref: "@e18" },
  ],
})
```

Transactions may include a semantic postcondition:

```ts
act_ui({
  stateId,
  actions: [{ action: "press", ref: "@e9" }],
  expect: { text: "Saved", timeoutMs: 3000 }
})
```

With a postcondition, the backend waits for the requested text or role to
appear (or disappear with `gone: true`) before reporting success. It records
whether the condition was newly verified, already present before delivery, or
failed. A failed postcondition changes the execution outcome to `didnt`; event
delivery alone is never treated as semantic success.

One action is represented by an array of length one. A multi-action transaction is appropriate only when no intermediate observation is needed. The runtime validates one base state, acquires one resource lane, and sends the steps as one native helper transaction. The helper captures one pre-transaction root baseline, executes and verifies steps in order, and stops on the first failed or invalidated step, or the first step whose delivery is explicitly indeterminate (a timeout, `ax_delivery_unknown` or `evidence.deliveryUnknown`). Observation never settles such a step: its postcondition is skipped, its outcome stays `unknown`, and the successor and terminal text name it and say not to replay the transaction. Partial results include `stoppedAt`, so callers know the exact checked boundary and must re-observe before continuing. The helper performs one final root-delta settle and the bridge produces one final observation. There is no alternate sequential protocol. This is not a mechanism for parallel actions within one UI resource.

The bridge resolves model intent; the backend/helper owns grounding, preflight, delivery, and evidence. Accessibility capabilities choose an initial strategy but are not treated as proof that the intended result occurred. Editable-region clicks establish foreground focus for following unscoped keyboard steps in the same transaction. Raw coordinates are tied to the image-bearing state that produced them. Web-backed editable controls use atomic keyboard events and web-backed buttons use pointer events so application state receives normal input events rather than only a changed AX value. A helper result reports `worked`, `didnt`, or `unknown`, including evidence and shallow root changes where available. The [macOS implementation reference](../reference/platforms/macos/actions.mdx) documents that backend's exact Accessibility, web-control, and synthesized-event paths.

With `headless: true`, native desktop delivery must not activate or raise an application, change the user's focused window, move the global cursor, post synthesized input, or display the agent cursor or activity glow. See the [CDP exception](#input-delivery-safety-contract) for synthesized page events. On macOS, the helper rejects any action that would need synthesized pointer or keyboard input with `foreground_required`, and the bridge returns that error instead of retrying in the foreground ([macOS actions reference](../reference/platforms/macos/actions.mdx#headless-policy)). With `headless: false` (the default), credible semantic activation may begin in the background, editable clicks preserve the focus they establish for following unscoped keyboard input, and keyboard input may retry in the foreground only when the helper's `didnt` reports `evidence.postedUnits: 0`, proving the first attempt posted nothing (currently inactive: no backend emits that result). Focus-preserving native keyboard requests do not raise or re-focus the outer window between semantic activation and event delivery; canvas editors such as PowerPoint otherwise collapse an inner text editor back to placeholder selection. Ambiguous pointer outcomes are never replayed. On macOS, `cursor_overlay` schedules a visual, noninteractive overlay separately from action delivery for non-headless background pointer actions; foreground HID actions use only the physical cursor, and the overlay is currently main-display-only ([macOS implementation reference](../reference/platforms/macos/actions.mdx#agent-cursor-overlay)). With `activity_glow: true` (default `false`), non-headless macOS sessions hold a persistent helper connection that owns a click-through border on each screen until the agent run ends. The helper combines active connections and removes their state on disconnect.

The `headless` configuration option determines whether foreground execution is prohibited. Fallback-capable multi-action calls execute one checked action at a time, retain click-established focus, and stop on a checked `didnt` or an explicitly indeterminate delivery; strict-headless calls retain native transactional batching.

## Successor diffs

Complete observations remain immutable and bounded internally. The initial observation renders the compact control list. After a mutation, `view.ts` stabilizes public refs using confident native identities, saves the complete resulting state, and compares it with the base state. Small trustworthy results render `added`, `updated`, and `removed` nodes plus the next `stateId`. Root appearance, closure, and focus changes remain part of the run result.

Diff rendering falls back to the compact control list when the root identity changes, too few successor nodes can be matched confidently, or the change budget would make a patch less useful than the full view. Cached queries always operate on the complete stored state, never on a partially applied model-side tree.

## Browser support

Browser pages are roots, not a second agent-facing context hierarchy. `launch_browser` returns browser-page `@r` refs; `observe_ui` returns their normal outline and `stateId`. `read_text`, `wait_for`, `act_ui`, `navigate_browser`, and `evaluate_browser` derive the CDP target from that state. Internal CDP target identifiers never need to be copied between public tools.

## Native transports

The macOS socket server and Windows line protocol accept multiple in-flight requests and correlate responses by request id. macOS protects shared AX ref/look stores and the root-event sequence; Windows uses a fixed worker pool and initializes UIA per worker thread. Both platforms keep eight immutable native look records and serialize global synthesized input. Target focus, bounded occlusion preflight, and event delivery share that same critical section; another worker cannot change the foreground between validation and delivery. UIA-only Windows batches do not acquire the global input lock, while any batch that may fall back to pointer or keyboard delivery holds it for the complete transaction. Further event-delivery and occlusion details live in the [macOS implementation reference](../reference/platforms/macos/implementation.mdx) and [Windows bridge reference](../reference/platforms/windows.mdx).

The Linux helper is a local JSON-lines child process with correlated concurrent requests. It snapshots roots over AT-SPI2 and attempts semantic `Action`/`EditableText` delivery first. Each AT-SPI2 D-Bus request has a two-second deadline, and each snapshot one 10 s deadline across its scope and ancestry checks, traversal and final validation: past it the look or `wait_for` fails with `timeout`, never a partial tree whose validation did not run (#1349). The 10 s starts when the helper begins the snapshot, not when the request was sent, so time a request waits for a busy helper is extra; and a `wait_for` may start a poll just before its own polling deadline, so its last poll can end up to 10 s after that deadline. The helper validates numeric AT-SPI `GetRole` IDs. It treats password, invalid, unknown, extended, unrecognized and unavailable roles as secure and suppresses their accessible names, descriptions and text. A readable role whose `GetRoleName` contradicts it (`unknown`, `invalid` or `password text`, any case) is treated the same way, and text content is read only when the role name is also nonblank: an explicit `read_text` refuses a blank or failed role name, and a snapshot leaves that node's text empty and `truncated`. Snapshot and explicit text reads check the live numeric role and role name before `GetText` and discard the reply if either changes or cannot be confirmed afterward. Root discovery likewise rechecks each application and window role after reading its names and redacts them unless the same readable role is confirmed. These are separate calls: the recheck narrows the race but cannot catch a role that changes and switches back between checks. A protected node protects its subtree (#1233): a snapshot never reads the children of a node it protected (a password, unclassified or unavailable role, or a contradicting role name) or of a node whose `GetRoleName` is blank or fails, and marks that node `truncated` when it has any. A snapshot reads a child only while the node that listed it still reports both the numeric role and role name it was read with and the child's live `Parent` is the listing node; otherwise the child is unread (an inconsistent `GetChildren` edge is never an alternate route) (#1233, #1377, #1913). If the listing parent fails that role check, it is marked turned permanently for the snapshot so remaining queued descendants under it are skipped without reading; if only the child's live `Parent` disagrees or cannot be read (failed, timed out or `UnknownProperty`), only the edge is unread and the listing node is `truncated`. See the [security boundaries](#security-boundaries) for the protocol-11 upgrade caveat and non-atomic limits. Non-`TEXT` nodes with a nonblank readable role name recheck both role fields too (blank role names keep the numeric-only check, leaving text empty and `truncated`). Each nonblank readable node rechecks both role fields after `GetChildren` and `GetExtents`, and each child's immediate listing parent is rechecked with both role fields after reading the child's metadata, text, children and bounds. Before returning, bounded final validation re-reads surviving containers in BFS order, re-reads every surviving node's live `Parent` once (dropping any node that moved away from its listing node, or whose `Parent` can no longer be read, with its subtree and marking the listing node `truncated`), and re-reads surviving containers again in reverse order; any container whose role or role name changed, turned protected, failed or timed out is redacted to `[protected]`, `truncated`, and its whole subtree dropped. All checks stay inside the single 10 s snapshot deadline with no retry loop. A scoped look and a scoped `wait_for` refuse with `secure_text_unreadable` unless their scope node itself, a scope at the root included, has a readable numeric role and a nonblank, non-contradicting role name (a protected scope refuses instead of returning a redacted node; an unscoped look still redacts). Before and again after reading, a scoped look, a scoped `wait_for` and an explicit `read_text` also follow the live AT-SPI `Parent` links from their start node up to the look's root, at most 256 links, and refuse with `secure_text_unreadable` unless every node reached on the way, the root included, is on the root's bus connection with a readable numeric role and a nonblank, non-contradicting role name; for scoped snapshots, the exact `(node, role_id, role_name)` chain must match before and after, and `snapshot_within` also refuses if the scope node itself turned protected or changed role during traversal or final validation even if it reverted before the trailing check. A `GetRole`, `GetRoleName` or `Parent` read of the scope or an ancestor that fails or times out in the before or after ancestry check refuses with its own error (a transient role-read failure on the scope inside traversal or final validation that recovers before the trailing check still fails closed with `secure_text_unreadable`). Observations can return partial trees. The helper marks a node `truncated` when one of its interface, name, description or text reads timed out, when its role is unclassified or unavailable (a password role is secure but not unread), when a readable role's `GetRoleName` is blank or fails (`wait_for` matches role names, so a blank one cannot prove absence; a contradicting one redacts, see above), when a child is on another bus connection than the root (never read), when a protected node, or one whose role name is blank or failed, has children (never read), when a child's `GetChildren` edge could not be confirmed or the node turned protected during the snapshot (see above), when its live role could not be reconfirmed after a read, when `GetChildren` failed, or when the node or depth bound skipped one of its children. Other field errors still default to empty without the mark, and a failed geometry read never marks a node. The bridge reads a Linux node sent without the marker as `truncated` too. `wait_for` with `gone` cannot confirm absence from incomplete data. A PID-scoped root listing that times out fails instead of returning an empty inventory, so it never proves a window closed. A semantic action timeout means delivery is indeterminate: the helper does not fall back to physical input or retry, and the transaction stops at that step with outcome `unknown` and `stoppedAt`, whether the helper returned the step (a batch) or rejected a single `act` with code `timeout`. Later actions do not run, the completed prefix is kept, and a later postcondition, observed value or closed root does not change that outcome. `act_ui` names the timed-out action and says not to replay the transaction, and the returned state's note marks the region `acted here; delivery unknown (action N timed out)` for every later call on that state. On X11, EWMH enriches root identity/focus, XComposite (with `GetImage` fallback) supplies PNG capture, and non-headless policies may use serialized XTEST physical input. Strict headless/background policy blocks XTEST and focus. Wayland diagnostics only reads portal version and capability properties; no portal session, capture, or input path is implemented. The [Linux support guide](../how-to-guides/linux.mdx) lists the exact capability matrix.

Windows UIA extraction is bounded. When the native limit omits descendants, the nearest retained ancestors are marked `truncated`; `expand_ui` performs a scoped look and the helper carries forward the untouched refs into the new immutable look record. Windows root deltas combine an event journal with authoritative before/after snapshots. `SetWinEventHook` accelerates settling and retains short-lived root transitions, while snapshots remain the source of truth for persistent state.

## Preventing platform drift

Platform parity is defined by invariants, not matching source structure. Every helper reports an `architectureVersion` and the invariant set it implements. Startup fails closed if either helper omits a required invariant. The TypeScript backend interface and conformance check additionally require both platforms to expose the same observation, text ownership, batching, and lifecycle operations.

Changes to a native backend should therefore include three layers of evidence:

1. shared contract tests for request and response semantics;
2. target-native compilation and deterministic native unit tests;
3. the same black-box Cubench properties on an interactive host for that platform.

OS-specific mechanisms can differ—Accessibility, Core Graphics, ScreenCaptureKit, Vision, and AppKit on macOS; UIA and Windows capture/input APIs on Windows; AT-SPI2 plus optional X11 EWMH/XComposite/XTEST on Linux—but state ownership, bounds, progressive disclosure, transaction boundaries, and honest outcomes may not. The [macOS implementation reference](../reference/platforms/macos/implementation.mdx) records the current API choices, delivery policies, evidence boundaries, and known limits so this explanation does not duplicate platform claims. The agent-cursor overlay lives inside the existing helper because native action grounding owns the final screen point; keeping it there avoids a second coordinate transform or public cursor tool surface. The helper's socket server runs off the main thread while AppKit owns the main run loop, and the helper excludes its click-through overlay from root discovery. Cursor animation is observational: newer actions may supersede an in-flight path, but rendering never blocks action delivery or verification.

## Design constraints

- Preserve the multi-root forest and progressive disclosure.
- Make state ownership explicit; never depend on a mutable session-wide current UI.
- Reject stale writes before dispatch using resource epochs.
- Serialize by physical resource, not by tool name or whole session.
- Prefer platform semantics as the cheapest credible attempt, then trust verified outcomes over advertised capabilities.
- Preserve focus established by one transaction step for dependent keyboard steps.
- Store full immutable states and render the smallest trustworthy resulting view.
- Keep observation compact and expand locally.
- Let the backend/helper own action grounding and verification.
- Keep platform mechanisms behind the platform-neutral seam.
- Treat batching as one-resource transaction amortization, not a separate execution architecture.
- Fail closed when an action outcome is uncertain; a later call must observe again.


<!-- Preserved from docs/content/docs/explanation/index.mdx -->

---
title: 'Overview'
description: 'Understand why pi-computer-use uses immutable state, resource scheduling, progressive disclosure, and checked execution.'
---

Explanation pages build a mental model of the system. They answer why the runtime is structured this way; use [reference](/reference) when you need exact APIs, options, platform mechanisms, or limits.

## Start with the system view

- [Architecture](./architecture.mdx) — how the complete runtime fits together.

## Follow a runtime concern

- [State ownership and scheduling](./state-and-scheduling.mdx) — `state.ts`, resource epochs, concurrency, and stale-write rejection.
- [Observation and progressive disclosure](./observation-pipeline.mdx) — platform observations, `outline.ts`, immutable storage, folded views, and scoped expansion.
- [Action execution and evidence](./action-pipeline.mdx) — `actions.ts`, bridge coordination, native delivery, checked outcomes, and successor states.
- [Platform boundary](./platform-boundary.mdx) — how the shared runtime delegates to macOS, Windows, Linux, and browser backends without pretending their APIs are identical.

If your question names a concrete operating-system API—such as macOS AX, ScreenCaptureKit, or Windows UIA—go directly to [platform reference](/reference/platforms).


<!-- Preserved from docs/content/docs/explanation/observation-pipeline.mdx -->

---
title: 'Observation and progressive disclosure'
description: 'How platform observations become complete immutable trees, compact outlines, local queries, and image evidence.'
---

Observation separates what the runtime stores from what it initially shows the agent. The backend collects a complete bounded state, while the first response folds that state into a compact outline.

## Pipeline

```text
platform root → semantic tree + optional image → normalized outline → immutable state → folded response
```

The main ownership boundaries are:

- [`src/platform/`](https://github.com/injaneity/pi-computer-use/tree/main/src/platform) retrieves platform-specific roots, semantic structure, text, images, and native metadata;
- [`src/outline.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/outline.ts) parses and queries complete outline trees;
- [`src/state.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/state.ts) stores the immutable result;
- [`src/view.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/view.ts) produces stable public refs and compact renderings.

## Progressive disclosure

`observe_ui` returns enough ancestry and local detail to orient the agent without dumping every descendant. `search_ui`, `expand_ui`, and `inspect_ui` query the complete saved tree, so folding affects presentation rather than data ownership.

Most of those queries are pure and cached. A request that needs fresh OCR or recovery of a truncated region becomes a live, epoch-checked observation and produces a new state instead of mutating the old one.

## Semantic and visual evidence

Desktop observations can combine an accessibility tree with an optional image. Visual OCR boxes supplement sparse semantic trees but do not acquire native action capabilities. Browser observations normalize the CDP accessibility tree into the same agent-facing outline model.

On macOS, AX extraction and image capture are separate subsystems; use [Accessibility and AX](../reference/platforms/macos/accessibility.mdx) or [Capture and OCR](../reference/platforms/macos/capture.mdx) for exact behavior. Windows uses UI Automation extraction and its native capture path.

## Bounded completeness

A platform walk can stop at implementation limits. Rather than implying completeness, the nearest retained ancestor is marked `truncated`. Scoped expansion can then retrieve the missing region into a successor state while preserving unaffected identities where confidence allows.

Continue to [State ownership and scheduling](./state-and-scheduling.mdx) for concurrency rules or [Action execution and evidence](./action-pipeline.mdx) for mutation.


<!-- Preserved from docs/content/docs/explanation/platform-boundary.mdx -->

---
title: 'Platform boundary'
description: 'How the shared runtime delegates observation and input to macOS, Windows, Linux, and browser backends without hiding platform differences.'
---

The agent contract is shared, but operating-system mechanics are not forced into identical source structures. A platform-neutral seam keeps state ownership and outcomes consistent while allowing each backend to use credible native APIs.

## Shared contract

[`src/platform/types.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/types.ts) defines the backend operations consumed by the runtime. Shared TypeScript code owns public refs, state IDs, resource epochs, action intent, and result rendering. Backends own native root enumeration, observation, coordinate grounding, delivery, and platform evidence.

## macOS path

[`src/platform/macos/`](https://github.com/injaneity/pi-computer-use/tree/main/src/platform/macos) manages helper lifecycle, permissions, and protocol translation. [`native/macos/bridge.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift) integrates Accessibility, Core Graphics, ScreenCaptureKit, Vision, AppKit, and synthesized events.

The macOS reference is organized by those implementation subsystems:

- [Accessibility and AX](../reference/platforms/macos/accessibility.mdx)
- [Capture and OCR](../reference/platforms/macos/capture.mdx)
- [Actions and input delivery](../reference/platforms/macos/actions.mdx)
- [Complete implementation reference](../reference/platforms/macos/implementation.mdx)

## Windows path

[`src/platform/windows/`](https://github.com/injaneity/pi-computer-use/tree/main/src/platform/windows) translates the shared contract to the Windows native bridge. UI Automation provides semantic extraction and actions, while the helper owns Windows capture, input, event journals, and authoritative snapshots. Exact protocol behavior is in the [Windows bridge reference](../reference/platforms/windows.mdx).

## Linux path

[`src/platform/linux/`](https://github.com/injaneity/pi-computer-use/tree/main/src/platform/linux) translates the shared contract to the Rust helper in [`native/linux/bridge-rs/`](https://github.com/injaneity/pi-computer-use/tree/main/native/linux/bridge-rs). AT-SPI2 provides semantic extraction and actions on every session; X11 adds EWMH window metadata and focus, XComposite capture, and policy-gated XTEST input, while native Wayland stays semantic-only. The capability matrix is in the [Linux support guide](../how-to-guides/linux.mdx).

## Browser path

Browser pages are roots in the same multi-root forest. CDP accessibility trees become normal outlines, and page-target identity supplies the resource key. Browser tools derive the internal CDP target from public root or state ownership rather than asking the agent to manage protocol identifiers.

## Parity without pretending equivalence

Platform parity means preserving shared invariants: immutable states, bounded observations, honest truncation, checked transactions, resource ordering, and explicit uncertainty. It does not mean claiming that AX, UIA, and AT-SPI2 expose identical roles, actions, window identity, or capture behavior.


<!-- Preserved from docs/content/docs/explanation/state-and-scheduling.mdx -->

---
title: 'State ownership and scheduling'
description: 'Why observations are immutable, refs are state-owned, and live work is serialized by physical resource.'
---

The runtime has no session-wide “current UI.” That choice prevents one concurrent tool call from silently changing the meaning of refs used by another call.

## State ownership

[`src/state.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/state.ts) owns saved observations, request-local hydration, restoration, and bounded storage. An `@e` ref belongs to exactly one `stateId`; it is meaningful only inside that immutable observation. [`src/view.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/view.ts) assigns public refs and renders either a full view or a trustworthy successor diff.

Tool results in the Pi session file carry only `stateId` and `lookId`, never the outline. [`src/outline-store.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/outline-store.ts) writes each `observe_ui`/`act_ui` outline to `<agent dir>/cache/pi-computer-use/outlines/` (owner-only, newest 512 states across sessions), and session restore reads it back by `stateId`. A state whose entry was evicted is not restored, so using its `stateId` fails with the usual unavailable-or-evicted error and the root must be observed again. Sessions written before the store embedded the outline in `details.outline` and still restore from it.

This produces a simple rule: cached reading can reuse a state, but mutation must prove that the state still represents the resource epoch from which it was observed.

## Resource scheduling

[`src/bridge.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/bridge.ts) coordinates live work by physical resource rather than by tool name or whole session.

- desktop work is conservatively keyed by process because focus, menus, and input can cross windows inside one app;
- browser work is keyed by CDP page target;
- cached search, expansion, and ordinary inspection do not enter a live resource lane;
- global synthesized input remains serialized by the native helper.

Independent apps and browser pages can therefore progress concurrently, while operations that could interfere with one another remain ordered.

## Epoch checks

Each resource has a monotonically increasing epoch. A mutating call presents the epoch captured by its base state. If another mutation has already advanced the resource, the stale call is rejected before delivery and the caller must observe again.

This is stricter than checking whether a window still exists: the root may remain present while its actionable state has changed.

## Why immutable states matter

Immutability enables deterministic cached queries, explicit stale-state errors, safe parallelism across unrelated roots, and successor diffs that compare two complete observations. It also keeps recovery honest: the runtime never patches a partially trusted model-side tree and calls it current.

Continue to [Observation and progressive disclosure](./observation-pipeline.mdx) for how a complete state is built, or [Action execution and evidence](./action-pipeline.mdx) for how a state becomes a checked successor.


<!-- Preserved from docs/content/docs/how-to-guides/develop-and-validate.mdx -->

---
title: 'Develop and validate changes'
description: 'Repository layout, validation, native helper development, and release signing.'
---

Run package-relative commands below from `packages/computer-use`, not the harness root.
Use `npm run check` for the complete owned package gate (`npm test` below is its upstream test portion).

## Repository layout

```text
extensions/computer-use.ts       Public Pi tool registration
src/bridge.ts                    TypeScript runtime and tool implementation
src/actions.ts                   Action preparation and result reconciliation
src/runtime.ts                   Immutable state store and resource scheduler
src/state.ts                     Saved UI state ownership and restoration
src/view.ts                      Stable refs and resulting-state change views
src/outline.ts                   Outline parsing, folding, control lists, search, and ref mapping
src/outline-store.ts             Disk store of observation outlines, kept out of the session file
src/note.ts                      Disposable running-note generation
native/macos/src/bridge.swift        macOS helper for AX, capture, permissions, and input
native/macos/src/activity_glow.swift macOS activity indicator windows and client ownership
native/macos/tests/                  Headless Swift tests
native/windows/                 Windows backend/helper code when developing on Windows
native/linux/bridge-rs/         Linux AT-SPI2 helper (Rust)
scripts/build-native.mjs         macOS helper build script
scripts/setup-helper.mjs         macOS helper install script
test/*.test.mjs                  Vitest suites not yet moved to tests/ (#871), e.g. invariants
tests/*.test.ts                  Vitest suites, typechecked
tests/fixtures/, tests/support/  Shared fixtures and fakes (typechecked JS/TS; Python/Swift live fixtures)
scripts/                         Native builds, setup, signing and coverage
scripts/pi-cubench-agent.mjs     Cubench gateway adapter using registered Pi tools
```

`npm run typecheck` covers `src/` and every JS/TS file under `tests/` (suites, `tests/host/*.ts`, `tests/fixtures/*.mjs`, and `tests/support/*`). The legacy `test/*.test.mjs` suites (#871) are not typechecked; they import the typed fakes from `tests/support/` and the fixtures from `tests/fixtures/`, which is the only fixture location.

The public tool surface lives in `extensions/computer-use.ts`. Keep it small. Internal complexity belongs in `src/bridge.ts`, `src/outline.ts`, `src/note.ts`, and the native helper.

## Checks

Run all static checks (typecheck, docs, every Vitest suite under `test/` and `tests/`, then the repository gates):

```bash
npm run check
```

This runs TypeScript, generated documentation checks, tool-schema compatibility checks, architecture invariants, and native helper checks available on the current platform. After changing a tool definition or a source-owned `PI_DOCS_REFERENCE` block, run `npm run docs:generate` and commit the regenerated pages.

On macOS, the Swift invariants first prepare SDK imports in a private per-run module cache.
This is an explicit failing gate phase, not a skipped or cached source verdict: SDK compilation
has a 240s child deadline, identity probes have 10s each, and the setup hook has a 300s cap
including bounded process-group cleanup. Logs name the compiler, SDK, target, identity key,
cache path and preparation outcome. A failed preparation publishes no ready receipt and fails
the suite. The cache and receipt are removed after the file run, including on failure.

`INV-8` still has its 90s source-validation deadline; its compiler child has 65s plus bounded
cleanup. `INV-17` retains 50s, with 20s compilation and 5s binary execution budgets. Both reuse
only their own prepared SDK cache and recheck compiler-file/SDK-settings identity. Real invalid
Swift must fail even with a warm cache; concurrent valid/invalid compilations and a corrected
source at the same path guard against caching source verdicts. Each run still squats the retired
shared cache names as unwritable. There is no cross-run cache or shared gate lock. These checks
establish run separation and ordinary account ownership, not protection against malicious same-UID
filesystem changes. Compiler/SDK identity is a diagnostic consistency check, not artifact authentication.
The SDK orchestration fixtures run on macOS and Linux only: their executable POSIX shebangs,
UID ownership and process-group assertions are NOT RUN on native Windows (reported as skipped).
Real Swift invariants remain macOS-only; Linux fixtures do not establish native Swift behavior.

On macOS, rebuild the native helper after Swift changes:

```bash
npm run build:native
```

## Architecture rules

The runtime is state-scoped and outline-first:

- `observe_ui` returns a compact control list and running note; `detail: "outline"` returns the folded outline.
- `search_ui`, `expand_ui`, and `inspect_ui` provide progressive disclosure.
- Retained outline text is bounded by what the current snapshot can classify (#1234). A node is protected when it is a macOS secure text field, has the Linux `password text` or `unknown` role, carries the helper's `[protected]` marker, or has no role at all. Covered:
  - Protected node metadata: on parse and restore its title reads `[protected]` and its description, identifier, value and OCR text are dropped, so search, folds, diffs and serialized details never see them. Role, subrole, refs and geometry stay.
  - Scoped `expand_ui` grafts: when the scoped look contains a protected node, preserved children it did not confirm keep their refs and role but lose title, description, identifier, value and OCR text (`[redacted]`), and are marked `unconfirmed`. When it contains an unread (`truncated`) node, it keeps no cached node it did not reuse at all: the helper may have refused that very node (e.g. a Linux child whose live `Parent` edge is unconfirmed), and the reply does not say which, so its text and ref go (#1349). On Linux a scoped reply is the whole live subtree, so a graft never keeps a cached node it did not reuse, even from a complete reply: a child that moved under a protected container outside the scope is simply absent, and its text and ref go. On macOS and Windows the cost of a dropped node is more than one re-read: its old ref stops resolving, and repeating the look with the same node budget may omit it again, so rediscovering it may need a narrower scope or a higher `maxNodes`.
  - Refs a graft dropped are retired: within one `stateId` a later graft numbers new nodes after the highest ref ever issued (kept with the saved outline), never reusing a dropped ref for another element (#1349).
  - Running notes: `search_ui`, `expand_ui` and `inspect_ui` rebuild each node region's key and label from the node now at its ref, so a protected node reads `[protected]`, an unconfirmed one `[redacted]`, and a missing one is redacted. Root-listing and capture-pairing regions carry typed provenance and pass through. A legacy region without provenance is reclassified by its ref, or redacted.
  - OCR placement (#1263): on parse, restore and graft, an OCR `text` box on a readable node, or a readable `pictureOnly` node, that overlaps the rect of a protected, unconfirmed or unread (`truncated`) node is dropped, and the picture-only node reads `[protected]`. An unread `pictureOnly` node overlaps its own rect, so its title reads `[protected]` too. An unread node counts because a subtree the walk never read can hold a secure field anywhere in its rect. Every `pictureOnly` title is treated as OCR, including the macOS helper's synthetic `Menu` node for a `cgmenu:` root.
  - Geometry: a node or box rect is kept only when `x`, `y`, `w` and `h` are all finite numbers; a missing, `null`, `NaN` or non-number field makes it unknown instead of getting a zero origin, and a rect without positive area is unknown too. It fails closed: a protected, unconfirmed or unread node of unknown geometry drops every OCR box and picture-only title in the outline, and while the outline holds any such node, a box or picture-only node of unknown geometry is dropped too.
  - Stored format: `serializeOutline` stamps `formatVersion` (`OUTLINE_FORMAT_VERSION`, now `1`). An outline stored without it (or with another version) came from a writer that turned a missing rect origin into `0`, so restore cannot tell a real zero origin from an invented one: if it holds any protected, unconfirmed or unread node, every OCR box and picture-only title in it is dropped. A legacy outline with no such node restores unchanged.
  - Grafts: a scoped look's coordinates are not in the full look's space. A fresh target that is protected loses its cached full-look rect (unplaced, so the rule above drops all OCR until the next full look), and the target's own boxes lose theirs, so neither stale nor scoped coordinates are compared with full-look rects. A readable target keeps its cached rect for actions.
  - The one exception is Linux own-value text: the Linux backend tags a box `source: "value"` when its string equals the node's own AT-SPI value (the helper derives the box from it, not from pixels), and such a box enclosed by its readable node's rect under the unreadable ancestor stays. macOS Vision OCR attached to a readable node by its centre is never exempt, and a stored box without the tag is OCR. AX titles, descriptions and values of readable nodes are not OCR and stay.
  - The previous look's `image` a scoped `expand_ui` keeps is never attached to a result. Coordinate actions check only that its `jpegBase64` is nonempty (the bytes are not read) and that the point is inside its width and height; focused keyboard input uses its centre. Saved states hold the bytes in memory only; a state restored from the session has an empty `jpegBase64`, so coordinate actions there are refused until a fresh `observe_ui`.
- macOS window looks walk the full AX window before and after capture and mask the union of protected rectangles before JPEG or OCR. Every protected node seen in either walk must be present and protected in both walks and retain the same rectangle. Changed window, surrounding tree, protection state or protected geometry returns a semantic outline with `protected_ax_identity_changed`; an incomplete walk, unclassifiable node or unknown protected geometry returns `protected_ax_unconfirmed`. Neither reply includes pixels or runs OCR. The code appears as `details.imageReason` and in the tool text.
- Not covered:
  - On macOS and Windows, a scoped look with no protected or unread node keeps preserved, unconfirmed children as is.
  - Older `stateId`s: each answers `search_ui`, `expand_ui` and `inspect_ui` from its own snapshot, so a state taken while a node was readable still shows its label after a later look saw it protected (#1263). Revocation across retained states is #1279.
  - `@o` pages a state produced before a graft saw protection stay readable (#1279).
  - Session restore reads the outline saved by `observe_ui`/`act_ui`; a scoped graft is not persisted, so a restart restores the pre-graft text under the same `stateId` (#1279).
  - Windows password edits carry no protection signal on the wire, so none of the above triggers for them (#1263).
  - Sheet roots: the visual rebind checks only `AXWindows`, not sheets. A sheet look fails closed with `protected_ax_identity_changed` even when unchanged; use semantic mode.
  - **AX capture ABA limit (#1263):** Accessibility cannot detect a secure field that exists only between the two walks, a protected field that moves away and back to the same rectangle between walks, or a secure field AX has not exposed yet, e.g. a Chromium or Electron tree still building after the first `AXManualAccessibility` toggle on a non-browser app. Such fields are not masked. Masking also depends on accurate AX roles and geometry. Whole-display `desktop_screenshot` / `captureDisplay` performs NO secure-field masking. Use semantic mode when pixels must not leave the helper.
  - `read_text` reads live text from the helper, independent of retained outlines, and error `@o` pages are not tied to a state.
- `act_ui` is the state-scoped desktop action entrypoint. The carried macOS `desktop_input` tool is a separately gated physical fallback with a shared transaction lock.
- UI observations are immutable records; request-local hydration replaces global current state.
- Cached queries bypass scheduling; live work is ordered per physical resource.
- Browser pages and desktop surfaces share the `@r` root forest and `@e` outline contract.
- The helper owns grounding, preflight, execution, and verification.
- Removed direct tools such as `screenshot`, `click`, `set_text`, and `computer_actions` should not reappear as public extension tools.

Run invariants after architecture changes:

```bash
npm test -- test/invariants.test.mjs --coverage.enabled=false
```

Set `PI_CU_LIVE=1` only when you want live helper checks in addition to static checks.

## Cubench

`scripts/pi-cubench-agent.mjs` drives a headed Cubench Chromium window through the same registered Pi tools used by the extension. Cubench must launch its web driver headed (the current development tree accepts `CUBENCH_HEADLESS=0`):

```bash
CUBENCH_HEADLESS=0 node ../cubench/bin/cubench.mjs suite run \
  --suite ../cubench/suites/core.json \
  --agent "node --experimental-transform-types $PWD/scripts/pi-cubench-agent.mjs" \
  --driver web \
  --trials 3 \
  --label picu
```

The adapter uses Cubench only for the instruction and final oracle; UI observation and action go through `pi-computer-use`. Gateway action/observation counters therefore do not trigger Cubench interference hooks, so stale/reorder cases need a native-driver integration before their interference timing can be treated as benchmark evidence.

## Native platform helpers

On macOS, the helper installed for permissions is normally:

```text
~/Applications/pi-computer-use.app
```

Existing writable system-wide installs remain at `/Applications/pi-computer-use.app`. The macOS helper targets macOS 14 and links ApplicationServices, AppKit, ScreenCaptureKit, Foundation, SwiftUI, Vision, and ImageIO through the Swift sources and build scripts. The [macOS implementation reference](../reference/platforms/macos/implementation.mdx) records the exact platform behavior and Apple API citations; update it whenever the helper changes.

Local setup chooses a Developer ID identity when one is available, otherwise its managed local signing identity, and finally ad-hoc signing. The installer refuses to replace an existing helper with an ad-hoc rebuild unless `PI_COMPUTER_USE_ALLOW_ADHOC_UPDATE=1` is set. This is project safety policy, not a guarantee about permission retention ([setup-helper.mjs](https://github.com/injaneity/pi-computer-use/blob/main/scripts/setup-helper.mjs#L427)).

On Windows, development uses the Windows platform backend/helper and the active desktop session rather than the macOS app bundle.

On Linux, install Rust/Cargo and run `npm run build:linux`, `npm test -- test/platform-linux.test.mjs --coverage.enabled=false`, and `npm test -- test/async.test.mjs test/cleanup.test.mjs test/linux-build-scripts.test.mjs --coverage.enabled=false`. Live checks must run inside the target user's graphical D-Bus session. The helper installs to `~/.pi/agent/helpers/pi-computer-use/linux-bridge`.

For the source-level isolated X11 live suite, install Xvfb, xfwm4, the AT-SPI2 runtime, xfce4-appfinder, xfce4-terminal, `xprop` (x11-utils), `gdbus` (libglib2.0-bin) and Rust, then run `npm run test:linux-live`. The launcher builds its helper in a disposable target directory and uses an isolated home, journal and D-Bus session; it does not install a helper into the user's home. `CARGO_TARGET_DIR` can select a separate build directory for repeated runs. The suite recognizes Xvfb's listener both as a socket file under `/tmp/.X11-unix` and as the abstract `@/tmp/.X11-unix/X<n>` socket Xvfb binds alone when that directory is read-only (a WSLg tmpfs); ownership is verified against Xvfb's file descriptors in both forms.

The fixture starts its own Xvfb, requires its displayfd to confirm the selected display, refuses the inherited display and clears the inherited Wayland display. Before and after each input batch it checks that Xvfb is alive and owns the X11 listener. A failed post-check marks the batch uncertain and stops further input. These checks are not server authentication: a server can die or be replaced mid-batch, and the post-check cannot undo input already sent. The fixture waits for the window manager, an AT-SPI bus round trip and Xfconf activation before launching windows. This source-executor suite does not prove stock Pi, packed-package loading or WSLg behavior.

`npm run test:stock-pi-smoke` installs stock Pi (the workspace pin, currently 1.10.0) and the packed package into a disposable prefix. It builds the helper there and runs a credential-free synthetic provider against a private Xvfb and the GTK fixture `tests/fixtures/synthetic-app.py`. Linux x64 CI supplies the inspected archive in `TARBALL`. The command packs locally when you leave that variable unset.

Run `make install` at the repository root first. The smoke uses the workspace Python through uv. Missing ctypes or GTK3 exits 77 (NOT RUN). The fixture refuses any `DISPLAY` other than the private display passed in `PI_CU_FIXTURE_OWNED_DISPLAY` before GTK starts. The isolated Xvfb checks exercise only the owned Xvfb; use `npm run test:wslg-smoke` for opt-in live WSLg verification.

- Semantic (AT-SPI, `ax` delivery, `PI_COMPUTER_USE_HEADLESS=1`): discovery and a visual capture with nonzero dimensions, labels `Synthetic entry` and `Apply`, typing with `read_text` readback, a click on `Apply` showing `Applied: <text>`, and the listener guard around those two input batches.
- Physical (XTEST, `hid` delivery, `PI_COMPUTER_USE_HEADLESS=0`, foreground policy, window manager xfwm4, a fresh fixture): a coordinate click into the entry, unscoped `typeText` and a coordinate click on `Apply`, with the guard before and after both batches. The entry value (`read_text`) and the status label (a separate observation) are checked independently of the action result, which XTEST may report as `unknown`. Every step must report `delivery: hid` and `mechanism: xtest`.
- Safety: the fixture refuses a foreign display, the smoke's guard hooks latch after any failed check, and cleanup sends SIGTERM, then SIGKILL after a grace period, then verifies. "No survivors" covers the children the session spawned and processes executing the helper binary; the AT-SPI `dbus-daemon` and `at-spi2-registryd` started by the bus launcher, and the window manager's own helpers, are out of scope and not verified. A failed run prints the display, child states, X11 listeners and the tool log tail.

For opt-in live WSLg verification against stock Pi, run inside the live graphical session (`DISPLAY=:0` and `DBUS_SESSION_BUS_ADDRESS`):

```bash
PI_CU_WSLG_LIVE=1 npm run test:wslg-smoke
```

It installs exact stock Pi and the packed package into a disposable prefix, builds `linux-bridge`, and exercises `tests/fixtures/wslg-synthetic-app.py` (which refuses unapproved launches or non-`:0` displays before touching GTK) across discovery/X11 pairing, visual capture, AT-SPI `ax` delivery, `blocked_apps` refusal (`app_blocked`), headless and unfocused-target refusals (`foreground_required`), physical `hid/xtest` delivery, and cleanup. Missing approval or WSLg prerequisites exits 77 (`NOT RUN`).

## macOS release signing

Build both macOS architectures with `make bridge-all`. The macOS consumer checks the CPU type of each packed helper.
The [publication workflow](../../docs/releases.md) blocks this package until the deferred desktop coverage work is resolved.
For local signing use the existing keychain identity. Changing the identity can require renewed permissions.


<!-- Preserved from docs/content/docs/how-to-guides/index.mdx -->

---
title: 'Overview'
description: 'Task-focused procedures for operating and repairing pi-computer-use.'
---

How-to guides solve a specific operational problem without teaching the whole system.

- [Troubleshoot setup and runtime failures](./troubleshooting.mdx) — repair helper installation, permissions, capture, stale state, coordinates, and browser fallback.
- [Run on Linux](./linux.mdx) — set up the AT-SPI2 helper and check the X11, Wayland, headless, and security boundaries.
- [Develop and validate changes](./develop-and-validate.mdx) — run checks, preserve invariants, work on native helpers, and prepare signed macOS releases.

Use the [macOS implementation reference](/reference/platforms/macos) when a procedure depends on platform API behavior.


<a id="linux"></a>

<!-- Preserved from docs/content/docs/how-to-guides/linux.mdx -->

---
title: 'Run on Linux'
description: 'Set up the Linux AT-SPI2 helper and understand its X11, Wayland, headless, and security boundaries.'
---

Linux uses the same root/state/ref navigation architecture as macOS and Windows. Its per-user Rust helper uses AT-SPI2 semantics first. In an X11 session it can enrich those semantics with EWMH window state, X11 capture, and guarded XTEST physical input.

## Setup

Run Pi as the same user and inside the same graphical session as the target applications. The session needs a working D-Bus and AT-SPI2 accessibility bus, and applications must export useful accessibility interfaces. A normal install places the helper at:

```text
~/.pi/agent/helpers/pi-computer-use/linux-bridge
```

The npm package ships no Linux binary. It ships the locked Rust crate source (`native/linux/bridge-rs`: `Cargo.toml`, `Cargo.lock`, and explicitly listed Rust sources under `src/`), and building it is opt-in. On every Pi load an existing helper at that path is probed (`diagnostics`: protocol version 11, the shared architecture invariants and every required Linux feature in `features`) and used as-is when it passes, with no setup and no compiler. Protocol 11 carries the request deadline (`deadlineMs` and `budgetMs`, which every request must send, and `deadlineMonoMs` from a Linux client) (#1341) (protocol 10 made a protected AT-SPI node protect its descendants (#1233); protocol 9 confirmed a root's bus connection PID again after its `/proc/<pid>/exe` read; protocol 8 reported each `listRoots` root's `metadata.x11Pairing`, which discovery requires, and took `pids` to list several processes in one request; protocol 7 added `atspiLookRoot`, the exact look-root lookup `read_text` revalidates with; protocol 6 reported the executable-basename `appId` per root, protocol 5 marked the owed-release record and the point rechecks of the input safety contract): an older helper is rejected and replaced, never used. A missing, non-executable, wrong-architecture or stale helper is replaced by setup (a `prebuilt/linux/<arch>/linux-bridge`, if the install has one, else the source build) and probed again.

Every replacement helper is probed before it receives commands, including after a running helper exits. After a successful validation, respawns request static compatibility metadata without probing desktop services. A compatibility timeout discards the child without reinstalling: a stalled helper does not prove the installed binary is stale. Older helpers that ignore the metadata request may still stall; rebuild the helper to use this mode. When `exit` arrives before a replacement starts, replies already buffered on the old helper's stdout can drain before `close`. A stdin error such as `EPIPE` before `exit` instead discards that helper and may lose buffered replies; their outcome is unknown.

The client also requires `release-journal` on every helper child, including respawns: protocol-11 helpers without it are rejected before physical commands. It requires `pixel-wheel-v1` likewise: an older helper reads each scroll pixel as a wheel click (#2082). Rebuild the helper with the updated package; remove or rebuild any stale prebuilt first so setup does not reinstall it. The `snapshot-deadline` marker ships with protocol `11`. It marks the per-snapshot AT-SPI deadline (#1349) and helpers built from merged `main` with the marker also include the interpreter `blockAliases` (#1359); earlier branch builds can report the marker without them. A protocol-11 helper missing the marker is rejected and replaced too (#1352). Without `PI_COMPUTER_USE_ALLOW_BUILD=1` and with no prebuilt, setup cannot replace it: the error carries setup's `No Linux prebuilt helper found` and the rejection, `Linux helper lacks required features: ...` with the `PI_COMPUTER_USE_ALLOW_BUILD=1 node .../setup-helper.mjs --platform linux` rebuild command. Setup installs a `prebuilt/linux/<arch>/linux-bridge` before building from source even with `PI_COMPUTER_USE_ALLOW_BUILD=1`, so a stale prebuilt in a git checkout is reinstalled and fails validation again: remove it or rebuild it with `npm run build:linux`; the error names its path.

The source build needs `cargo` (Rust toolchain via [rustup](https://rustup.rs)) and a C linker (e.g. `build-essential`), and runs only when you opt in:

```bash
PI_COMPUTER_USE_ALLOW_BUILD=1 node <package>/scripts/setup-helper.mjs --platform linux
```

`<package>` is the installed `@nredd/pi-computer-use` directory. It runs `cargo build --locked --release` with its target directory in `${XDG_CACHE_HOME:-~/.cache}/pi-computer-use/linux-bridge-target` (the npm install may be read-only), then copies the binary to the helper path. Without the opt-in, a missing helper fails with an error naming that variable.

To upgrade a previously installed protocol-11 helper for the fail-closed `Parent` change (#1377), stop Pi and remove the installed helper. In a checkout, first remove `prebuilt/linux/<arch>/linux-bridge` or rebuild it with `npm run build:linux`, since setup copies a prebuilt before building from source. Run the command above from the updated package, then restart Pi. The `snapshot-deadline` marker does not verify the #1377 fix. Rebuilding the file does not replace a helper child already running in Pi. In-session setup keeps its existing 60s deadline, and a cold build can exceed it. Run the command above once outside Pi first; later Pi loads accept the installed helper. If the deadline is hit the error says so, and the next Pi load retries (cargo's incremental cache is kept). `PI_COMPUTER_USE_LINUX_HELPER_PATH` overrides the helper location with the same semantics.

The upstream [AT-SPI development guide](https://gnome.pages.gitlab.gnome.org/at-spi2-core/devel-docs/index.html) describes the accessibility stack. Containers, system services, `sudo`, and unrelated SSH sessions do not automatically inherit the graphical user's bus.

## WSL2 limits and WSLg

Under WSL2, Pi runs in the Linux guest and the Linux backend sees the guest's AT-SPI bus and WSLg (`DISPLAY=:0`). Windows host windows (a WebView2 or Electron client, for example) never appear there without the opt-in Windows host bridge. An isolated Xvfb result is not WSLg evidence; use `PI_CU_WSLG_LIVE=1 npm run test:wslg-smoke` on a live WSLg session to exercise WSLg directly.

Under WSLg, Weston's XWayland shell does not publish `_NET_CLIENT_LIST` or `_NET_CLIENT_LIST_STACKING`, so `linux-bridge` falls back to a bounded ICCCM `QueryTree` + `WM_STATE` traversal when both properties are empty. Linux GUI apps running on WSLg XWayland (`GDK_BACKEND=x11`, `DISPLAY=:0`) support X11 window pairing (`wmClass`, `windowId`), XComposite screenshots, AT-SPI `ax` actions, and guarded XTEST physical input; native Wayland apps (`GDK_BACKEND=wayland`, `WAYLAND_DISPLAY=wayland-0`) without `org.freedesktop.portal.Desktop` remain semantic AT-SPI-only (`screenshots: false`, `coordinateInput: false`). Keep `DISPLAY=:0` and `DBUS_SESSION_BUS_ADDRESS` set when running Pi from a non-WSLg shell (for example systemd or an SSH/daemon session).

WSL is detected from `WSL_DISTRO_NAME`, `WSL_INTEROP`, the `/proc/sys/fs/binfmt_misc/WSLInterop` entry or a `microsoft`/`wsl` string in `/proc/version`. When the guest has no windows to report, `find_roots` appends the explanation to its empty or filter-miss result and `observe_ui`, `act_ui` and `search_ui` fail with `No frontmost window was available. Running under WSL2: Windows host windows are not reachable from the WSL2 guest ...` instead of the bare message. The opt-in [Windows host transport](#windows-host-control-from-wsl2) selects a separate Windows backend and can be exercised live with `PI_CU_WSL_WINDOWS_LIVE=1 npm run test:wsl-windows-smoke`. Native Linux behavior and messages are unchanged.

## Cancellation checks

`npm test -- test/async.test.mjs test/cleanup.test.mjs test/linux-build-scripts.test.mjs --coverage.enabled=false` runs real POSIX process groups on macOS and Linux. Each fixture process publishes readiness only after installing its TERM handler. A test-only Node preload also observes the wrapper adding all three cancellation listeners and an exit listener before publishing a separate wrapper PID marker. Cancellation and exit-first release wait for leader, descendant and wrapper readiness; production handlers are never replaced or instrumented. The checks record injected group signals and require TERM followed by KILL after the grace period, plus dead descendants and an empty group. A TERM-responsive negative control must fail that same escalation assertion. The reaped-group guard requires TERM without a later exit-hook KILL. An injected `EPERM` probe has no real process to synchronize and must reject without any group signal.

Readiness and wrapper completion have bounded waits with explicit failures, rather than startup sleeps or elapsed-wrapper-time lower bounds. Signal timestamps are recorded immediately after successful syscalls in memory; the trace is flushed once on wrapper exit, after its cleanup exit hook. Failed signal attempts are retained separately so the reaped-group guard still detects forbidden exit-hook attempts. `npm test -- test/linux-native.test.mjs --coverage.enabled=false` uses the same observer for the actual packed-source setup process, waiting for its wrapper marker as well as the compiler and leader markers before TERM. Initial setup, missing-tool rejection, cancellation and native setup completion all use contextual bounded waits. Native setup gets 30 seconds for fixture cases and 15 minutes for the real cold source build, with a bounded cancellation fallback. Cargo tests and ARM64 checks each get 15 minutes, npm packing two minutes, extraction one minute and permission changes 30 seconds. These native build/packaging operations use the same contextual command runner, with capped TERM then KILL close waits of five seconds each; the setup CLI shares that bounded cleanup helper. Failed cleanup releases its pipes/handle and surfaces an error instead of hanging the check. Child signal registration gets 10 seconds and parent readiness gets 15 seconds, preserving captured output if preload startup or registration fails. The main fixture lifetime is 60 seconds so sequential 15-second readiness waits cannot cause its deliberate self-exit before cancellation; this does not relax the TERM/KILL grace or reap backstop. Final native cleanup attempts permission restoration and scratch removal independently and aggregates cleanup failures with any original check error, rather than masking it or skipping removal. Readiness, poll cadence, fixture lifetime and backstop budgets are named constants. Its cargo/build checks require Linux; Vitest reports them skipped elsewhere. The `test/linux-build-scripts.test.mjs` gate also runs unit checks for deferred readiness, contextual timeout/rejection behavior, the observer's post-registration marker, its explicit missing-handler deadline diagnostic, bounded external-command output/failure/timeout behavior and both failed and never-arriving close events.

The cold source build, cargo tests and alternate-target check each get 15 minutes because they compile dependencies in cold scratch caches and may share a loaded CI runner. Packing needs only two minutes: `npm pack --ignore-scripts` archives local files without compiler or network work. The complete live D-Bus session gets a five-minute overall budget covering desktop startup, assertions and inner teardown, then capped group TERM/KILL cleanup. Stream closure is not group quiescence: the shared cleanup helper independently probes the owned group until `ESRCH`, with separate five-second stream-close and group-probe caps after TERM and KILL. Once a leader has already exited, its former numeric PGID no longer proves ownership: cleanup is probe-only, never TERM/KILL, even if a probe sees a potentially recycled group. This applies to successful live sessions, completed failed commands and completed integration fixtures; regressions assert that success sends only signal `0` and that inherited pipes/handles are released when probe-only cleanup times out. Polling every 20ms avoids busy-spinning while promptly observing exit within the caps. One-second recurring fixture intervals only keep the leader and descendant alive until explicit cleanup; they are neither readiness delays nor finite lifetime backstops. Helper test cases use named, JSDoc-documented callbacks so formatting cannot attach their return/error contracts to the preceding test-name argument. The redirected-descendant failure fallback also refuses group signals after its leader exits. Native and build-script fixture cleanup retains only its direct setup/wrapper child: while it is live, that wrapper reaps its owned group; after either a failed or completed wrapper exits, cleanup releases handles without signalling its historical PID or PGID. Regressions assert both completed and failed fixtures send no later signal. Its redirected-descendant regression starts a TERM-responsive leader and a TERM-ignoring descendant with redirected stdio; leader closure must not skip group KILL. Readiness failures at *any* leader, compiler, descendant or wrapper marker retain captured output, as do native setup completion timeouts.

The synchronization audit covers package scripts and tests.
- Keep the named `DISPOSE_NO_RESTART_WINDOW_MS` and `FOREGROUND_BLOCKED_WINDOW_MS` negative-observation windows: they watch start/setup counters and completion/delivery markers after observable probe/fallback readiness, not elapsed time as a proxy for readiness.
- Use cooperative microtask yields for mock concurrent workloads and await their completion; do not inject fixed signing/installation latency. Register the CDP close listener before triggering shutdown, then await shutdown and close together so a close-deadline rejection is handled even while shutdown is pending. Live Linux checks poll accessible roots instead of sleeping before discovery or Terminal launch.
- Trigger integration lifecycle TERM escalation from the fixture's post-handler `ready` line, not a startup timer. Normal-exit leaders retain an IPC channel until their descendant acknowledges an installed lifetime timer; only then do they disconnect, unreference the child and exit. Remaining timers bound observable file/process/socket polls, fixture lifetime, requests or teardown. The slow diagnostics reply is deliberate fault injection, not a readiness guarantee.
- Keep the latency probe's injected stall and Python overhead probe's metric-sampling windows: they define the measured workload rather than synchronize startup or infer completion.

Production cleanup treats only `ESRCH` as proof of quiescence, and stops probing that ID immediately. Darwin answers `EPERM` to a probe or signal at a group whose every member is a zombie awaiting its parent's `wait` (measured: a lone zombie leader, no live member), so `EPERM` alone cannot tell a draining group from a credential boundary. On `EPERM` cleanup lists the group with `/bin/ps`: a non-empty all-zombie listing (every STAT starts with `Z`, so a niced `ZN` zombie counts), or a group whose listing at the start of cleanup showed members and is now empty (reaped between the syscall and `ps`), counts as still present and keeps probing to `ESRCH` without signalling. `EPERM` with a live member or a never-seen empty listing surfaces at once and revokes further signalling, because a spawned group can remain alive after credential changes. A `ps` that fails or exceeds its `PS_TIMEOUT_MS` bound decides nothing: no signal is sent while that `EPERM` is unexplained, and every probe re-lists until a listing explains it (draining, or a live member that surfaces the first `EPERM` at once). If none has by the end of the TERM/KILL budget, the first `EPERM` surfaces, so a real permission failure is never read as reaped. The 1.3s budget is capped from the start of cleanup; slow listings can overrun it by at most three `PS_TIMEOUT_MS` bounds. Unexpected syscall errors surface at once. A positive final probe after the bounded TERM/KILL budget rejects, so a zombie-only group that never drains is reported unreaped, never reaped. Until an empty or inconclusive probe, cleanup retains a fresh-probe-guarded exit-time KILL backstop; an exit-time `EPERM` no listing explains gets no KILL. The POSIX probe/signal race remains: these numeric IDs are not kernel ownership handles. A command failure stays first in an `AggregateError` when cleanup also fails. PID-less spawn failures release listeners without probing or signalling.

`test/cleanup.test.mjs` covers probe and signal `EPERM`/`EIO`, terminal `ESRCH`, zombie-only `EPERM` draining to `ESRCH`, `EPERM` with a live member, a never-seen empty listing, or listings that time out first and then explain it or never do, a real Darwin zombie-only group (drained, never drained, and reaped between `EPERM` and `ps`), invalid group IDs (including pgid 1, which would be the `kill(-1)` broadcast, rejected before any syscall, in `reapProcessGroup` and in `runCancellable` at close and at exit), slow listings held to the overall budget, PID-less spawn, cancellation rejection, persistent positive probes, primary-error preservation and the exit backstop. Injected syscalls never signal a real group. The real Darwin fixture is a `perl` holder whose zombie child leads its own group; the holder blocks until the test releases it or stdin closes. Readiness uses the production zombie rule within a 2s wall-clock budget, and real signals start only once `ps` shows the zombie leading its own group as the holder's child. A missed premise reports the last non-empty listing, the leader's `pid ppid pgid stat` row and any `ps` failures. The real tests also wrap the listing seam so that, if no listing succeeds within the budget, the test failure names the `ps` failures instead of a bare `EPERM`; production itself only surfaces the `EPERM`. The real descendant fixture deliberately suppresses one KILL and requires failed cleanup plus an exit-time retry; this is fault injection, not a claim that the kernel ignored SIGKILL. No privileged UID transition was run.

## Reproducing cancellation checks

These are recorded local macOS results, not guarantees that a future baseline run reproduces the same failure count:

| Revision | Loaded script failures |
| --- | --- |
| `f2255c1b86a89192a55d77b9f26b12c131fd0464` (original main) | 4/200 |
| `1e144407b8f6928c7d674d9fdf49cb3779afc9ba` | 0/200 |
| `25945870fc6709c07cb17ac3eafa9f918da95527` | 0/200 |
| `36e2001f8552a7882f40802f8703957a90f45912` | 0/200 |
| Current polish HEAD | Run the command below; final SHA/count is recorded in the PR body |

Run this Bash script with `REPO OUTPUT_DIR EXPECTED_SHA` on a clean checkout of either the baseline or the current HEAD. The same Node executable must be used for both (recorded runs used `v26.12.0`). No npm lifecycle script, live desktop test or production helper install is invoked by the loop:

```bash
#!/bin/bash
set -euo pipefail
repo=$1
out=$2
expected=$3
[[ "$(git -C "$repo" rev-parse HEAD)" == "$expected" ]]
[[ -z "$(git -C "$repo" status --porcelain)" ]]
mkdir -p "$out"
[[ ! -e "$out/progress" ]]
printf 'HEAD=%s\nnode=%s\n' "$expected" "$(node --version)" >"$out/metadata"
loads=()
trap 'kill "${loads[@]}" 2>/dev/null || true; wait "${loads[@]}" 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM
for i in 1 2 3 4; do yes >/dev/null & loads+=("$!"); done
failed=0
for ((i=1;i<=200;i++)); do
  if (cd "$repo/packages/computer-use" && node ../test-lib/src/run-vitest.ts node test/linux-build-scripts.test.mjs --coverage.enabled=false) >"$out/$i.log" 2>&1; then result=pass; else result=FAIL; failed=$((failed+1)); fi
  printf '%s %s failures=%s\n' "$i" "$result" "$failed" >>"$out/progress"
done
[[ "$(git -C "$repo" rev-parse HEAD)" == "$expected" ]]
[[ -z "$(git -C "$repo" status --porcelain)" ]]
printf 'failures=%s/200\n' "$failed" | tee "$out/result"
[[ "$failed" == 0 ]]
```

For example, after saving the script as `/tmp/stress-cancellation.sh`:

```bash
bash /tmp/stress-cancellation.sh /path/to/baseline /tmp/pr165-before f2255c1b86a89192a55d77b9f26b12c131fd0464
bash /tmp/stress-cancellation.sh "$PWD" /tmp/pr165-after "$(git rev-parse HEAD)"
```

The original baseline failed at iterations 6, 52, 115 and 174 with these raw assertion messages:

```text
AssertionError [ERR_ASSERTION]: leader-exits-first: wrapper returned after 13ms, before the 800ms TERM grace (no SIGKILL escalation?)
AssertionError [ERR_ASSERTION]: leader-exits-first: wrapper returned after 0ms, before the 800ms TERM grace (no SIGKILL escalation?)
AssertionError [ERR_ASSERTION]: leader-exits-first: wrapper returned after 15ms, before the 800ms TERM grace (no SIGKILL escalation?)
AssertionError [ERR_ASSERTION]: leader-exits-first: wrapper returned after 22ms, before the 800ms TERM grace (no SIGKILL escalation?)
```

Mutation controls change **only a disposable copy** of `scripts/setup-helper.mjs`; restore that copy between cases:

| Copied-production mutation | Required failing oracle |
| --- | --- |
| `quiesce(GROUP_TERM_GRACE_MS)` -> `quiesce(0)` | `SIGKILL preceded the TERM grace` |
| Replace `if (!signalGroup("SIGKILL")) return` with `return` | `expected TERM then KILL escalation` (TERM-only trace) |
| Replace `onExit` with an unconditional `kill(-child.pid, "SIGKILL")` | `expected TERM then KILL escalation` (extra exit-hook KILL attempt) |
| Built-in TERM-responsive descendant | The same escalation assertion must throw inside its negative-control test |

Prepare a runnable disposable copy, apply one mutation from the table, then run its check directly:

Use a disposable checkout, run `make install`, apply one mutation, then run
`make -C packages/computer-use check`. The corresponding assertion must fail.

The shared cleanup contract above addresses [#167](https://github.com/nredd/pi-harness/issues/167), [#168](https://github.com/nredd/pi-harness/issues/168) and [#180](https://github.com/nredd/pi-harness/issues/180). Production setup owns its continuously observed compiler group; check fixtures own only their live direct wrapper, not historical IDs read from marker files. Effective-UID-only setuid is not sufficient to reproduce POSIX permission loss: the receiving real/saved UID must also stop matching the sender.

## Capability matrix

| Capability | X11 | Wayland | Delivery |
| --- | --- | --- | --- |
| Discover accessible roots | Yes; EWMH enriches geometry, stacking, focus, and minimized state | Yes, when exported | AT-SPI2, plus EWMH on X11 |
| Press/click an actionable ref | Capability-gated | Capability-gated | AT-SPI `Action` |
| Replace editable text | Capability-gated | Capability-gated | AT-SPI `EditableText` |
| Read/wait on accessible text | Capability-gated | Capability-gated | AT-SPI `Text`/snapshots |
| Screenshot/visual observation | Yes | No | XComposite PNG; `GetImage` fallback may be stale or obscured |
| Coordinate pointer, keyboard, scroll, and drag | Non-headless only | No | XTEST after semantic delivery is unavailable/insufficient |
| Force focus | Non-headless only | No | EWMH `_NET_ACTIVE_WINDOW` |
| Managed Chromium pages | Yes | Yes | Loopback CDP |
| Open a URL | Yes | Yes | `xdg-open` |

“Capability-gated” means the target must export the corresponding AT-SPI interface. X11 physical fallback reports an `unknown` outcome unless later observation or a postcondition verifies the result. Capture prefers XComposite so covered windows can still be read; the `GetImage` fallback explicitly warns that pixels may be stale or obscured.

X11 scrolls take [`scrollX`/`scrollY`](#scroll-deltas). X11 has no pixel wheel unit: 100 pixels is one wheel click, rounded to nearest with halves away from zero and at least one click for a nonzero axis. A fully delivered scroll reports `evidence.postedWheel`, 120 per click, positive right and up.

## Background and headless guarantees

Linux always attempts AT-SPI semantics first. Semantic delivery does not request compositor focus or inject global input; background delivery is not invisible execution, because an application may still update its visible window.

With `headless: true` or the `ax_only`/`background` delivery policy, the helper never invokes XTEST or EWMH focus. Unsupported semantic input fails closed. With non-headless `default` or `foreground` policy on X11, actions may fall back to global XTEST input and focus may use EWMH. Those operations can move the real pointer, type into the focused application, and interfere with the user's session. Native Wayland has no such physical fallback.

Managed CDP actions also avoid desktop focus, but `launch_browser` normally starts a visible browser; this project's `headless` option is an input-delivery policy, not Chromium's `--headless` switch. When no `DISPLAY` or `WAYLAND_DISPLAY` is present (headless servers, containers, CI), `launch_browser` instead starts Chromium with `--headless=new --disable-gpu`, plus `--no-sandbox` when running as root, since there is no graphical session to attach a visible window to. Set `PI_COMPUTER_USE_MANAGED_BROWSER_HEADLESS=0` or `=1` to override this auto-detection in either direction.

## Wayland portal boundary

The standardized [ScreenCast portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html) can expose user-selected streams through PipeWire. The [RemoteDesktop portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html) can negotiate input devices and may return restore tokens when the desktop grants persistence. Starting a session normally invokes compositor-owned selection/consent, and backend support varies.

On Wayland, diagnostics performs only a read-only property probe and reports the RemoteDesktop and ScreenCast interface versions plus advertised device, source, and cursor-mode bitmasks. It does not create a portal request or session and cannot display a chooser.

There is no portal session, PipeWire frame, input dispatch, or restore-token implementation. Installing a portal backend therefore does not enable Wayland capture or input.

## Security boundaries

- The helper is a local stdin/stdout child process and opens no helper network listener.
- It can inspect applications exposed on the current user's AT-SPI bus; run only trusted agents and extensions in that session.
- The helper suppresses accessible names, descriptions and text values when AT-SPI reports a password role or cannot provide a recognized role. This depends on the application reporting its role correctly. The checks are **not atomic** with the name, `GetChildren`, `GetExtents`, or `GetText` reads. Root discovery protects each application and window by its own role. A protected node protects its subtree in snapshots, a scope must itself be readable, and reads that start below the root check the live ancestry before and after the read (#1233). See [Native transports](#native-transports) for the bounded recheck sequence (#1913). Snapshots use bounded rechecks rather than an AT-SPI event tripwire because `AtspiStateType` has no `protected` state, `object:property-change:accessible-role` signals lack gap detection and causal ordering with method replies, minimal or static-role providers may omit them or lack connection-scoped `RegisterEvent`, and `zbus` 4.4.0's `Connection::add_match` uses a non-overflowing `async_broadcast` channel (default 64) where `socket_reader` awaits `broadcast_direct`. Limits: snapshots are **not atomic**; bounded rechecks cannot detect a container or node that flips protected and back strictly between two consecutive checks or inside a single RPC, a container that turns protected after its pass-2 recheck or after `confirm_scope_chain` returns, a node whose `Parent` moves under a protected container and back between `edge_confirmed` and final validation's `parent_is`, or an ancestor two or more levels above the currently read node (or above `snapshot_within`'s `start`) that flips protected and back and recovers before final validation or the trailing ancestry check. Even an event tripwire could not make snapshots atomic because of event loss, signal-vs-reply reordering, and unsupported providers. A provider that does not implement `Parent` (`UnknownProperty`), or whose `Parent` disagrees with `GetChildren`, loses those children (unread), and the listing node is marked `truncated`, fail-closed (#1377). Each read child costs `GetRole` and `GetRoleName` on its parent both before and after reading plus two reads of its own `Parent` (one in traversal, one in final validation); each nonblank readable node adds `GetRoleName` when non-`TEXT` plus `GetRole` and `GetRoleName` after `GetChildren` and `GetExtents`; and each surviving container adds two `GetRole`/`GetRoleName` pairs in final validation. These checks are serial; the unchanged 10 s snapshot deadline bounds them, so neither rechecks nor failures extend it, and a provider that stalls fails the look with `timeout` rather than outlasting the client's 15 s request deadline, while a slow but healthy tree that needs more than 10 s fails the same way instead of returning partial (#1349). The snapshot deadline is the helper's own and separate from the request deadline (#1341), which gates only input; the helper reports it as `snapshot-deadline`, required with protocol `11` (#1352). Neither the fail-closed `Parent` change (#1377) nor the bounded recheck hardening (#1913) bumps the protocol: a previously installed protocol-11 helper can pass the startup probe and keep the old behavior. Stop Pi and remove the installed helper (`~/.pi/agent/helpers/pi-computer-use/linux-bridge`, or `PI_COMPUTER_USE_LINUX_HELPER_PATH`). In a checkout, remove `prebuilt/linux/<arch>/linux-bridge` or rebuild it with `npm run build:linux` before setup, which otherwise copies the prebuilt. Run `PI_COMPUTER_USE_ALLOW_BUILD=1 node <package>/scripts/setup-helper.mjs --platform linux` from the updated package, then restart Pi: replacing the file does not replace an already running helper child. The `snapshot-deadline` marker does not verify the #1377 or #1913 fixes.
- `blocked_apps` identity is the bus connection owner's `/proc/<pid>/exe`, bound via `GetConnectionCredentials` `ProcessFD` when the bus provides it (#1912). The helper verifies `/proc/self/fdinfo/<fd>` reports `Pid: == pid` both before and after reading `/proc/<pid>/{exe,cmdline,cgroup}`, refusing identity (and dropping block aliases) on a reaped (`-1`), foreign-namespace (`0`), wrong-PID, or non-pidfd descriptor without falling back; an unreadable or oversized `fdinfo` fails verification without falling back. Only when `GetConnectionCredentials` is unavailable (`UnknownMethod` / `NotSupported`) or omits `ProcessFD` does the helper fall back to rechecking `GetConnectionUnixProcessID` after the read (#1294). Lookup failures, timeouts, `NameHasNoOwner` (owner gone), and malformed credential fields fail closed without falling back. Before reading target credentials, the helper checks the bus-reported PID of its own unique connection against `getpid()`, failing `listRoots` and `atspiLookRoot` on mismatch or lookup failure (even on an empty registry) so namespace errors surface instead of silently dropping `pid: 0` roots. A PID-scoped listing reads `/proc` and verifies only the roots whose first-lookup PID it wants; the others are skipped before the read. Separate `/proc`, `fdinfo`, and D-Bus checks are **not atomic**. Residuals (#1912): `execve()` after connection keeps the same process instance and `ProcessFD`; without `ProcessFD`, a bus socket inherited by another process, delayed hangup processing, PID reuse before the read, or colliding numeric PIDs across namespaces can still pass; an `exe` that changes during the read under identical replies or a same-process `exec` goes unnoticed; interpreter-hosted apps identify the interpreter, and their script aliases plus Flatpak/Snap cgroup, path, and single-target launcher aliases are strictly block-only (never identify, admit, or unblock a root; `xdg-dbus-proxy`, `bwrap`, `flatpak`, `snap`, and `snap-confine` stay unidentified). `read_text` looks up the root's live identity before each read, which narrows but does not close that window: the check and the read are separate calls. The lookup identifies the root by bus name and object path; a toolkit that reuses an object path for a new window on the same connection passes it. No protocol bump or new required feature marker is added for #1912; rebuild previously installed protocol-11 helpers with `npm run build:linux` or `PI_COMPUTER_USE_ALLOW_BUILD=1 node <package>/scripts/setup-helper.mjs --platform linux` (after removing/rebuilding any stale `prebuilt/linux/<arch>/linux-bridge`) and restart Pi to pick up these checks. The landed literal ` (deleted)` behavior keeps interpreter argv aliases (the safe direction) without a `preserve-deleted-script-aliases` required helper marker (#1449).
- On X11, capture can read window pixels and non-headless physical fallback can control the global pointer/keyboard and request focus. These are broad desktop capabilities; strict headless/background policy blocks XTEST and focus, but does not make AT-SPI or requested X11 observation private.
- On Wayland, portal diagnostics are read-only; capture and input are not implemented.
- CDP is separate: its loopback TCP listener is unauthenticated, not UID-bound. Any local process that can reach the port, including another UID, can discover the websocket at `/json/version`, control pages and request cookies with `Storage.getCookies`. A random port and profile mode `0700` do not authenticate clients. `launch_browser` defaults to a fresh non-default temporary profile, matching modern Chrome's [remote-debugging security policy](https://developer.chrome.com/blog/remote-debugging-port), but opt-in `managed_browser_profile` exposes the reused profile's live sessions. Do not enable persistence on shared or untrusted hosts; a UID-bound pipe is not implemented.

## Browser discovery

`launch_browser` searches common Chrome/Chromium or Helium locations and `PATH`. For an AppImage or custom install, set an authoritative executable override:

```bash
PI_COMPUTER_USE_CHROME_EXECUTABLE=/absolute/path/to/chrome
PI_COMPUTER_USE_HELIUM_EXECUTABLE=/absolute/path/to/helium.AppImage
```

Manual CDP launches must use a non-default `--user-data-dir` together with `--remote-debugging-port`; set `PI_COMPUTER_USE_CDP_PORT` to that loopback port.


<!-- Preserved from docs/content/docs/how-to-guides/troubleshooting.mdx -->

---
title: 'Troubleshoot setup and runtime failures'
description: 'Repair helper installation, permissions, capture, stale state, and action delivery problems.'
---

Start with `/computer-use` in Pi to confirm the active configuration and its source. For macOS implementation details and Apple API citations, use the [macOS reference](../reference/platforms/macos/implementation.mdx).

macOS uses an installed helper app and TCC permissions. Windows uses the active desktop session. Linux uses a per-user helper and the graphical session's AT-SPI2 bus.

## Repair Linux accessibility

Run Pi as the same user and inside the same graphical session as the target apps. Check the bus with:

```bash
busctl --user get-property org.a11y.Bus /org/a11y/bus org.a11y.Bus Address
```

If it is missing, install or enable your distribution's AT-SPI2 services and restart the graphical login session.
This owned package ships locked Linux source, not a Linux binary. Install Cargo and a C linker
(e.g. `build-essential`), enter the installed `@nredd/pi-computer-use` package directory, and explicitly
opt in to its cache-targeted source build:

```bash
PI_COMPUTER_USE_ALLOW_BUILD=1 node scripts/setup-helper.mjs --platform linux --runtime
```

For source development use `npm run build:linux` followed by the same opt-in installer command.
The installer replaces the helper whenever the build output differs from the installed copy.
See the [Linux source-build guide](./linux.mdx) for prerequisites and the writable cache path.

AT-SPI semantic presses/clicks and editable-text replacement are attempted first on Linux. X11 also supports window capture plus non-headless EWMH focus and XTEST pointer/keyboard/scroll/drag fallback. Strict headless, `ax_only`, and `background` policies block XTEST/focus. Native Wayland remains semantic-only. Diagnostics may read portal version and capability properties, but never creates or starts a portal session. Interactive portal capture and input dispatch are disabled, so installing a portal backend alone does not enable them. The [Linux support guide](./linux.mdx) lists the full capability matrix.

## Windows windows are missing under WSL2

`find_roots` returns no roots, or `observe_ui` reports `No frontmost window was available. Running under WSL2: ...`, when the target is a Windows host app and opt-in host bridging is disabled. By default the WSL2 guest reaches only Linux/WSLg apps; to control Windows host apps over explicit stdio interop, configure `PI_COMPUTER_USE_WSL_HOST=1` per [Windows host control from WSL2](#windows-host-control-from-wsl2). See [Run on Linux](./linux.mdx) and nredd/pi-harness#668.

## Repair a missing macOS helper

The normal runtime requires this executable inside the resolved helper app:

```text
~/Applications/pi-computer-use.app/Contents/MacOS/bridge
```

Existing writable system-wide installs remain at `/Applications/pi-computer-use.app`. Set `PI_COMPUTER_USE_HELPER_APP_PATH` only when an explicit location is needed for development or testing.

A stale or unstamped managed helper is refused before desktop commands run; the client does not replace, restart or stop it. If the executable is missing (`ENOENT`), runtime startup runs setup only when nothing listens on the socket. An executable that exists but is not a runnable regular file (not executable, a directory, a dangling symlink, or behind `EACCES`) is refused, and setup is not run.

From the installed package root, explicitly repair a missing or stale helper with:

```bash
node scripts/setup-helper.mjs --runtime
```

Setup stops the old daemon only when it replaces or re-signs the bundle, and never under npm `--postinstall`. If it reports the app already current but the refusal persists, e.g. `helper_mismatch` for a daemon launched from a legacy path or before a same-build re-sign or reinstall, quit that daemon by hand; the next command launches the installed helper.

For source development, rebuild from this checkout first. Setup prefers an existing prebuilt payload over a source build, so setup alone can reinstall the same stale binary. Move any stale pre-signed `.app` out of this checkout’s `prebuilt/macos` directories before running the installer:

```bash
npm run build:native
node scripts/setup-helper.mjs --runtime
```

There is no `--force` installer option. If replacement is refused because only an ad-hoc signing identity is available, prefer a signed helper or managed local signing identity. Set `PI_COMPUTER_USE_ALLOW_ADHOC_UPDATE=1` only when intentionally replacing a development helper.

## Recover from a helper that disconnected mid-command

If the macOS helper crashes or drops its socket, or the Windows or Linux helper process exits, while a command is waiting for its reply, the command fails at once instead of after the command timeout. On macOS the error is a `HelperTransportError` and on Windows an `Error`, both with `code` `reply_lost` and the disconnect as `cause` (`cause.code` is `helper_disconnected`); on macOS a timeout, an abort, a malformed or non-object reply, or a socket error such as `ECONNRESET` after the command line was written is `reply_lost` too (the original error is `cause`, e.g. `cause.code` `helper_timeout` for the timeout), so `act_ui` stops that step as `unknown` instead of failing the call. A failure before the command line is written (the build probe), a write that fails outright (`EPIPE`) and any `diagnostics` failure, which the resident probe retries, keep `helper_timeout`, `helper_disconnected` or the plain abort; on Linux the message reads `Linux helper exited ...`. A reply the helper already wrote before exiting can still be delivered when its output drains; on Linux a stdin error before `exit` can instead discard buffered replies, as described in the Linux setup section above. The next command probes and relaunches or respawns the helper. Repeated disconnects point at a helper crash; check Console for `pi-computer-use` crash reports.

## Grant macOS permissions

Grant Accessibility and Screen Recording to the resolved `pi-computer-use.app`, normally `~/Applications/pi-computer-use.app`, then choose Recheck. Recheck restarts the helper before checking again. With an external `PI_CU_SOCKET_PATH` helper, Recheck only checks again: grant access to that helper and have its operator restart it first if needed.

The helper checks Accessibility with `AXIsProcessTrusted` and Screen Recording with Core Graphics preflight plus, only after a positive preflight, a ScreenCaptureKit content query ([macOS permissions reference](../reference/platforms/macos/accessibility.mdx#trust-and-permission)). System Settings labels can vary by macOS version, so identify the app by its name and path rather than relying on one pane label.

If setup reports `source.attribution: caller`, the bridge is not running as the installed helper app. Restart Pi and rerun setup so the client launches the installed bundle.

If permission checks still disagree after recheck, reset only this bundle's entries and grant them again:

```bash
tccutil reset Accessibility com.injaneity.pi-computer-use
tccutil reset ScreenCapture com.injaneity.pi-computer-use
```

A successful reset command only removes the stored decision; it does not grant permission.

## Fix an empty Accessibility outline

Confirm Accessibility is enabled for `pi-computer-use.app`, choose Recheck, and observe again. If one app alone remains sparse, inspect it in fused or visual mode because the target may expose little Accessibility data:

```ts
observe_ui({ root: "@r1", mode: "fused" })
```

The helper can only report attributes and actions exposed through the target's Accessibility tree. OCR can add visual text evidence, but OCR-only `pictureOnly` nodes are not semantic action targets.

## Fix a failed or black window capture

Confirm that:

- Screen Recording is enabled for `pi-computer-use.app`;
- the target still has an open window;
- the root has a Core Graphics window ID;
- the window wasn't closed between discovery and observation.

The helper captures with ScreenCaptureKit first and then tries `/usr/sbin/screencapture` for the same window ID. A successful permission readiness check does not guarantee that either method can capture every later window ([capture reference](../reference/platforms/macos/capture.mdx)).

If the target is ambiguous, find the exact root by app and window title, then observe it:

```ts
find_roots({ app: "TextEdit", text: "Untitled" })
observe_ui({ root: "@r1" })
```

## Handle strict headless rejection

`headless: true` permits only Accessibility actions on macOS. Coordinate targeting, Accessibility fallbacks that would need synthesized pointer input, every `typeText` and `keypress`, and web text replacement fail with `foreground_required` before the helper activates an app or posts events. The bridge does not retry them in the foreground.

Use a current semantic ref when the target exposes the required action. If the workflow genuinely needs synthesized events, run that action without strict headless mode and let the checked fallback policy decide whether foreground delivery is allowed.

## Recover from stale state or refs

A mutation must use the `stateId` that owns its refs and must still match the resource epoch. Use the successor state returned by `act_ui`. If another actor changed the app, the state was evicted, or the target identity is uncertain, call `observe_ui` and resolve the target again.

The native helper may reacquire an element from stored role, identifier, label, and geometry, but this is best effort and does not override epoch checks. A look node whose own fields were not all read, or whose role is empty, stores no such identity, so its stale ref fails as `stale_ref` instead of being reacquired.

## Recover from rejected coordinates

Coordinates are image pixels owned by one image-bearing state. Observe again if the window moved, resized, changed, or was replaced. Outline-only roots, including unmatched macOS menus, cannot accept coordinate actions.

## Enable browser JavaScript fallback on macOS

The macOS browser fallback uses `osascript` for supported browser-window operations. If the returned error specifically says that JavaScript through Apple Events is disabled, enable “Allow JavaScript from Apple Events” in that browser's developer settings and retry. This setting is only relevant when that fallback path reports the error.

## Enable browser windows

If browser roots are refused, run `/computer-use`. When `browser_use` is disabled, enable it in the project or global configuration:

```json
{
  "browser_use": true
}
```

If `launch_browser` cannot find the selected browser, set `PI_COMPUTER_USE_CHROME_EXECUTABLE` or `PI_COMPUTER_USE_HELIUM_EXECUTABLE` to an executable absolute path. A manual Chromium CDP launch needs both `--remote-debugging-port` and a non-default `--user-data-dir`.

## Use an interactive desktop

When macOS grants are missing, start Pi with its UI available so the setup selector can open System Settings and recheck. After permissions are granted, Pi can run noninteractively, but macOS automation still requires a logged-in graphical user session. On Windows, use an unlocked interactive desktop session. On Linux, run Pi inside the target user's graphical session.


<!-- Preserved from docs/content/docs/index.mdx -->

---
title: 'pi-computer-use documentation'
description: 'Learn the state-scoped model for observing and controlling macOS, Windows, and Linux interfaces from Pi.'
full: true
---

<section className="quiet-docs-intro">
  <div className="quiet-intro-copy">
    <span className="quiet-eyebrow"><span className="signal signal-live" /> technical documentation / pi extension</span>
    <h1>pi-computer-use</h1>
    <p>Learn how an agent discovers, reads, and operates real desktop software through immutable observations and checked actions.</p>
  </div>
  <aside className="quiet-learning-index" aria-label="What this documentation covers">
    <span>in this documentation</span>
    <ol>
      <li><b>01</b><p><strong>set up the runtime</strong>install the extension and grant platform access.</p></li>
      <li><b>02</b><p><strong>understand the model</strong>move from roots to observations to state-scoped actions.</p></li>
      <li><b>03</b><p><strong>operate reliably</strong>inspect exact contracts, limits, and recovery paths.</p></li>
    </ol>
  </aside>
</section>

<section className="quiet-start-panel">
  <div>
    <span>recommended first lesson</span>
    <h2>get one checked desktop action working</h2>
    <p>Install the extension, inspect a controllable root, create an immutable observation, and perform an action against that state.</p>
  </div>
  <a className="quiet-button quiet-button-primary" href="/docs/tutorials/getting-started">open the tutorial <span aria-hidden="true">→</span></a>
</section>

<section className="quiet-model-section">
  <div className="quiet-model-copy">
    <span>core concept / 01</span>
    <h2>the operating model</h2>
    <p>Every action refers to a saved observation. Acting produces a new state, so the agent never has to treat a stale screenshot as current truth.</p>
    <a href="/docs/explanation/architecture">read the architecture explanation →</a>
  </div>
  <div className="system-figure" aria-label="Find, observe, and act workflow">
    <div className="system-figure-label">state-scoped control loop</div>
    <div className="system-node system-node-source"><span>01</span><strong>find roots</strong><small>desktop / browser</small></div>
    <div className="system-connector"><i /></div>
    <div className="system-node system-node-active"><span>02</span><strong>observe</strong><small>immutable state s1</small></div>
    <div className="system-connector"><i /></div>
    <div className="system-node"><span>03</span><strong>act</strong><small>checked transition</small></div>
    <div className="system-return"><span>new state s2</span></div>
  </div>
</section>

<div className="quiet-section-heading">
  <span>browse the manual</span>
  <h2>choose by intent</h2>
</div>

<div className="quiet-route-grid">
  <a href="/docs/tutorials"><span>01 / learn</span><strong>tutorials</strong><p>follow a guided path from installation to a working action.</p></a>
  <a href="/docs/how-to-guides"><span>02 / do</span><strong>how-to guides</strong><p>solve setup, capture, permission, and runtime problems.</p></a>
  <a href="/docs/explanation"><span>03 / understand</span><strong>explanation</strong><p>understand immutable state, scheduling, and checked execution.</p></a>
  <a href="/docs/reference"><span>04 / look up</span><strong>reference</strong><p>inspect exact tools, configuration, platform APIs, and limits.</p></a>
</div>

<div className="quiet-status-line">
  <span><i className="signal signal-live" /> macos 14+</span>
  <span><i className="signal signal-live" /> windows interactive desktop</span>
  <span><i className="signal signal-live" /> linux at-spi2 session</span>
  <span><i className="signal signal-active" /> generated tool schemas</span>
</div>


<!-- Preserved from docs/content/docs/reference/agent/contract.mdx -->

---
title: 'Agent state and action contract'
description: 'Operating contract for refs, immutable state, progressive disclosure, actions, batching, browser roots, and parallel calls.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

The normal loop is:

1. Find a desktop or browser root.
2. Observe that root and retain its `stateId`.
3. Search, expand, or inspect that immutable state.
4. Act using the same `stateId` and its `@e` refs.

## Tool surface

| Tool | Purpose |
| --- | --- |
| `find_roots` | Return a bounded, ranked set of desktop and CDP browser-page roots. |
| `observe_ui` | Capture the current/frontmost root or one exact `@r` root and return a compact list of actionable `@e` controls plus `stateId`. |
| `search_ui` | Run a bounded, ranked query over the full cached outline. |
| `expand_ui` | Show local outline context for one ref. |
| `inspect_ui` | Show fields, rects, actions, and evidence for one ref. |
| `act_ui` | Perform checked actions and return the resulting saved state, showing its changes or a full view when needed. |
| `read_text` | Read fixed pages from state-owned `@e` text or immutable `@o` output. |
| `wait_for` | Wait for a precise, optionally scoped condition. |
| `launch_browser` | Start a managed CDP browser and return its observed page state. |
| `navigate_browser` | Navigate the browser page owned by a state. |
| `evaluate_browser` | Evaluate JavaScript in the browser page owned by a state. |

The exact registered descriptions, prompt guidance, parameters, enums, and constraints are generated from source in [the tool reference](./tools.mdx). This page owns the cross-tool operating contract and examples instead of duplicating those schemas.

## Refs and state

`find_roots` returns roots such as `@r1`. Every desktop window, transient surface, and CDP page participates in that same forest. `observe_ui` returns element refs such as `@e12` and a `stateId`.

Every tool that consumes an `@e` ref also requires its owning `stateId`. A state remains queryable while it is in the bounded store, but a mutation from an old resource epoch is rejected as stale. `act_ui` returns the next usable `stateId`; consume it directly instead of observing again. Observe again only after an uncertain external mutation or state eviction.

Truncated textual output receives an immutable session-local ref such as `@o1`. Continue it with `read_text({ ref: "@o1", offset })`; output refs don't use a UI state id. Tool-provided `@o` offsets are UTF-8 byte offsets, while `@e` text offsets count Unicode characters.

Nodes marked `pictureOnly` have visual evidence but no platform accessibility element. Semantic actions cannot target them. Coordinate actions are available only from a current image-bearing desktop state.

## Progressive disclosure

Use `observe_ui({ root: "@r1" })` for the compact first view. It lists actionable controls only; containers, static text, tooltips, geometry, and unlabeled non-text controls are omitted and counted:

```text
Controls (3 of 212 nodes, stateId S7, root @e1):
@e12 textarea "Message" = "draft" [focused]
@e18 button "Search the web"
@e27 link "New chat"
… 209 other nodes hidden, including 4 unlabeled controls. Use search_ui to find more; expand_ui({ stateId: "S7", ref: "@e1", depth: 2 }) or observe_ui detail "outline" for structure.
```

The focused control is always listed first, followed by controls inside an open sheet or dialog. If a root exposes no actionable controls, the response falls back to the folded outline and says so. Use `observe_ui({ root: "@r1", detail: "outline" })` to get the folded outline directly. Then query without another capture:

```ts
search_ui({ stateId, text: "Save" })
expand_ui({ stateId, ref: "@e7", depth: 3 })
inspect_ui({ stateId, ref: "@e12" })
```

`semantic` observation is cheapest, `fused` is the default, and `visual` forces visual text evidence. Search requires at least one of `text`, `role`, or `capability`. It ranks exact, prefix, and substring text before conservative fuzzy matches, returns a fixed top set with the total match count, and asks the caller to refine broad queries. Search can escalate OCR once when the original desktop look omitted it; that refresh is checked against the state's resource epoch. A desktop search with zero matches in an outline that has `truncated` (unread) nodes leads with `Inconclusive: no matches in the part of the outline that could be read; N nodes unread (...)` instead of a zero count; its details keep `totalMatches: 0` and add `inconclusive: true` and `unreadRefs`, the unread refs to `expand_ui`. Both fields are omitted when there is a match or nothing is unread. Likewise an empty `read_text` page from a `truncated` node returns `inconclusive: true` and says the text was not read.

## Acting and batching

The public action shape is always transactional:

```ts
act_ui({ stateId, actions: [{ action: "press", ref: "@e12" }] })
```

When an action has an observable completion signal, attach it to the same
transaction. Pi waits through the platform change-notification path and marks
the execution `didnt` with `postcondition_failed` if the application swallowed
the delivered event:

```js
act_ui({
  stateId,
  actions: [{ action: "press", ref: "@e12" }],
  expect: { text: "Archive completed", until: "present", timeoutMs: 3000 }
})
```

Verification reports `verified`, `preexisting`, `failed`, or `inconclusive`. A
preexisting condition means the requested end state holds, but is not evidence
that the action caused it. Use `ref` for one exact element or `scopeRef` for a
subtree; role-only conditions must be scoped, and value checks require an exact
`ref`.

An `absent` condition holds only on complete evidence. The helper must walk the
whole scope and read every field the condition tests (the macOS walk stops at
depth 12 and 2,000 nodes; the Windows UIA walk stops at depth 64, 200 nodes or 1.5s) and say so: the macOS and Windows clients read a `gone` reply
without the helper's `complete: true`, e.g. from an older external helper, as
incomplete. The successor observation, captured from the exact root the wait read
(its native ref or window id, never a same-title window and never a foreground
modal that opened meanwhile), must neither show the
condition nor mark a node `truncated` in the scope, above it or, unless the
scope is an exact `ref`, below it. An unread marker on a strict ancestor (or
`childrenUnread` on an unprotected exact `ref` scope whose own fields were read)
is exempted only with verified cross-look `nodeIdentity` and ancestor-chain
continuity (see [Exact-absence identity continuity](#exact-absence-identity-continuity-1906)).
Element refs are look-local, so a scope ref missing from the successor proves
nothing while the condition shows anywhere in it. A root closure proven from a
complete listing also settles it. Otherwise
`act_ui` reports the check `inconclusive` with `postcondition_inconclusive`,
keeping the delivery outcome from before the check (its message claims delivery
only when that outcome is `worked`), and `wait_for` returns `inconclusive: true`
instead of `gone`, with `unreadRefs` only when the successor has unread nodes
there. When the root of a claimed absence cannot be observed or resolved by that
identity afterward, `wait_for` returns `inconclusive: true` with `observationError` and no successor
state. A `wait_for` that timed out while the helper still saw the condition is a
failed wait (`found: false`, `timedOut: true`), not an inconclusive one, and a
failed successor observation after it, or after any presence wait, is an error.
Known gap: live looks stay `inconclusive` under an unread ancestor or an exact
`ref` scope whose own `AXChildren` read keeps failing on macOS (#1310, #1906);
see the native helper wire limits in
[Exact-absence identity continuity](#exact-absence-identity-continuity-1906).

Batch steps only when the second step does not need to inspect the result of the first:

```ts
act_ui({
  stateId,
  actions: [
    { action: "setText", ref: "@e18", text: "hello" },
    { action: "press", ref: "@e22" },
  ],
})
```

Steps run sequentially against one resource and retain helper checks. The native helper uses one root baseline and final settle for the transaction, and the bridge returns one final observation. If a transition can change the meaning of later refs or requires a decision, send one action, inspect the returned state, then continue.

Clicks into editable regions establish foreground focus for later keyboard steps in the same transaction. Omit `ref` from `typeText`, `paste` or `keypress` after such a click so input is sent to the editor established by that click. Windows needs no earlier click: the helper types only if the focused control is inside the observed window, and otherwise refuses with `focus_not_acquired`. Example:

```ts
act_ui({
  stateId,
  actions: [
    { action: "click", x: 420, y: 300 },
    { action: "typeText", text: "hello" },
  ],
  expect: { text: "hello" },
})
```

`secondaryAction` (`ref`, `name`) runs an accessibility action the element advertises, e.g. `AXShowMenu` to open a context menu; `inspect_ui` lists them. `selectText` (`ref`, `start`, `length`) sets the selection of a text element in UTF-16 units (`length` 0 places the caret). `paste` (`text`, optional `ref`) inserts through the pasteboard and cmd+v, then restores the previous clipboard, which suits input methods where per-key typing composes; like `typeText` it is refused in strict headless mode. These three are macOS-only and fail with `unsupported_command` elsewhere; browser (CDP) states do not support them.

The runtime prefers background semantics when they are credible and verifies the result. It escalates a helper's `foreground_required` refusal to foreground delivery automatically. Result-based keyboard resend, which escalates only failed keyboard input that provably posted nothing (`didnt` with `evidence.postedUnits: 0`), is currently inactive: no backend emits that result. Ambiguous pointer actions are never replayed blindly.

### Successor views

The initial `observe_ui` response is the compact control list; expand for structure. A normal `act_ui` response saves the complete resulting state but renders only its trustworthy changes:

```text
Successor diff (1 change, S1 → S2):
~ @e9 (@e1 > @e9) value="hello"
Use stateId S2 for subsequent actions and queries.
```

Confidently matched elements retain their model-facing refs across resulting states. New nodes receive new refs and removed nodes are named explicitly; a node missing under any surviving ancestor the successor could not read (`truncated`) is not reported as removed. A `search_ui` with zero matches in an outline with `truncated` nodes is `inconclusive` and lists them in `unreadRefs`. The runtime returns the compact control list instead when the root was replaced, identity confidence is low, or the change budget is too large. `search_ui`, `expand_ui`, and `inspect_ui` always query the complete saved state regardless of how it was rendered.

Coordinate fallback uses image pixels from the observed state:

```ts
act_ui({ stateId, actions: [{ action: "click", x: 420, y: 300 }] })
```

## Bounded output

Every model-visible textual result is limited to 48 KiB or 2,000 lines. Oversized results return a 16 KiB preview, focused-query guidance, and an immutable `@o` continuation. Discovery tools don't page through irrelevant matches: refine `find_roots` and `search_ui` instead. Continuation is intended for concrete long text, evaluation values, and diagnostics.

## Browser use

Browser-specific commands operate only on CDP browser-page states. `launch_browser` chooses the configured browser and debugging port internally and immediately returns an observed state:

```ts
const launched = launch_browser({ url: "https://example.com" })
act_ui({ stateId: launched.stateId, actions: [{ action: "press", ref: "@e7" }] })
navigate_browser({ stateId: returnedStateId, url: "https://openai.com" })
evaluate_browser({ stateId: returnedStateId, expression: "document.title" })
```

Browser states use the same outline, action, text, and condition contracts as desktop states. Native browser windows remain ordinary desktop UI; use `observe_ui` and `act_ui` rather than `navigate_browser` or `evaluate_browser` on them.

## Parallel calls

Pi may issue tool calls concurrently. Cached queries can overlap freely. Live work for different desktop processes or CDP pages can overlap; work for the same physical resource is ordered. Do not intentionally race two mutations derived from the same state: one wins and the other receives a stale-state error by design.

<details className="reference-provenance">
  <summary>source provenance</summary>
  <p>Generated from <a href="https://github.com/injaneity/pi-computer-use/blob/main/src/bridge.ts"><code>src/bridge.ts</code></a>. The evidence check requires <code>find_roots</code>, <code>observe_ui</code>, <code>act_ui</code>, <code>stateId</code>; external API citations remain independently maintained.</p>
</details>


<!-- Preserved from docs/content/docs/reference/agent/index.mdx -->

---
title: 'Agent reference'
description: 'Entry point for the public state/action contract and exact tool schemas.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

Use the [state and action contract](./contract.mdx) for refs, immutable observations, progressive disclosure, batching, browser roots, and concurrency. Use the [tool schema reference](./tools.mdx) for exact descriptions, parameters, enums, and constraints extracted from `extensions/computer-use.ts`.


<!-- Preserved from docs/content/docs/reference/agent/tools.mdx -->

---
title: 'Tool schema reference'
description: 'Exact Pi tool descriptions, guidance, parameters, enums, and constraints extracted from source.'
---

{/* This file is generated by scripts/docs-generators/generate-tool-reference.mjs. Do not edit it directly. */}

This reference is generated from the declared Pi tool definitions in [`extensions/computer-use.ts`](https://github.com/injaneity/pi-computer-use/blob/main/extensions/computer-use.ts). Tool descriptions, agent guidance, parameter descriptions, enum values, and array bounds therefore stay aligned with the interface shipped to agents. The desktop tools are registered on macOS only; documentation includes them on every build host.

## `find_roots`

Find a bounded, ranked set of controllable UI roots with refs, geometry, and focus state.

### agent guidance

Find a target root before observe_ui when needed.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `text` | `string` | no | Ranked app or title text |
| `app` | `string` | no | Exact normalized app name |
| `bundleId` | `string` | no | Exact bundle id |
| `pid` | `integer` | no | Exact positive process id minimum: `1`. |
| `kind` | `window` \| `menu` \| `sheet` \| `popover` \| `dialog` \| `browser_page` | no | Exact root kind |

## `observe_ui`

Capture the current/frontmost root or one exact @r root and return a compact list of actionable @e controls plus stateId.

### agent guidance

Primary UI observation tool. Follow with search_ui, expand_ui, inspect_ui, or act_ui.

- Use mode=semantic to skip OCR and images, visual to force them, and fused for automatic selection.
- Use @e outline refs from observe_ui/search_ui for act_ui; pictureOnly refs are coordinate-only and blocked by UI-tree-only policy.
- Use search_ui for unlisted controls; expand_ui on the root ref or detail=outline for structure.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `root` | `string` | no | Exact @r ref issued by find_roots |
| `mode` | `semantic` \| `visual` \| `fused` | no | Observation mode, default fused |
| `detail` | `compact` \| `outline` | no | compact (default) lists actionable refs; outline returns the folded tree |

## `search_ui`

Return a bounded, deterministically ranked search of the cached outline. At least one predicate is required.

### agent guidance

Find targets not shown in the compact observe_ui output; refine broad searches instead of paging matches.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `text` | `string` | no | Human-readable text or label |
| `role` | `string` | no | Exact normalized role, e.g. button |
| `capability` | `string` | no | Exact capability, e.g. press |
| `stateId` | `string` | yes | Required state id owning every @e ref used by this operation |

## `expand_ui`

Unfold bounded local outline context for one @e ref; use the root ref for full structure.

### agent guidance

Expand a specific ref instead of dumping unrelated UI.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `ref` | `string` | yes | — |
| `depth` | `number` | no | Subtree depth, default 3 minimum: `1`, maximum: `8`. |
| `stateId` | `string` | yes | Required state id owning every @e ref used by this operation |

## `inspect_ui`

Inspect one exact outline ref with fields, geometry, capabilities, and annotations.

### agent guidance

Use when a target's evidence or provenance matters.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `ref` | `string` | yes | — |
| `stateId` | `string` | yes | Required state id owning every @e ref used by this operation |

## `act_ui`

Perform one or more precisely targeted checked actions and return the successor state.

### agent guidance

Pass dependent click/type steps together and use expect for observable completion.

- After clicking an editable region, omit ref from typeText/keypress so input follows the established focus.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `stateId` | `string` | yes | Required state id owning every @e ref used by this operation |
| `expect` | object (ref: `string`, scopeRef: `string`, text: `string`, role: `string`, value: `string`, until: `present` \| `absent`, timeoutMs: `number`) | no | — |
| `expect.ref` | `string` | no | Specific @e ref to test |
| `expect.scopeRef` | `string` | no | Restrict matching to this @e subtree |
| `expect.text` | `string` | no | Text that must match |
| `expect.role` | `string` | no | Exact normalized role |
| `expect.value` | `string` | no | Exact normalized value; normally pair with ref |
| `expect.until` | `present` \| `absent` | no | Desired condition, default present |
| `expect.timeoutMs` | `number` | no | Maximum wait, default 10000ms minimum: `100`, maximum: `60000`. |
| `actions` | array of union | yes | — minItems: `1`, maxItems: `20`. |

#### action variants

| action | fields |
| --- | --- |
| `press` | `ref`: `string` (required) |
| `click` | `ref`: `string` (required); `button`: `left` \| `right` \| `middle` (optional); `clickCount`: `number` (optional) minimum: `1`, maximum: `3`. |
| `click` | `x`: `number` (required); `y`: `number` (required); `button`: `left` \| `right` \| `middle` (optional); `clickCount`: `number` (optional) minimum: `1`, maximum: `3`. |
| `setText` | `ref`: `string` (required); `text`: `string` (required) |
| `typeText` | `ref`: `string` (optional); `text`: `string` (required) |
| `paste` | `ref`: `string` (optional); `text`: `string` (required) |
| `keypress` | `ref`: `string` (optional); `keys`: array of `string` (required) minItems: `1`. |
| `secondaryAction` | `ref`: `string` (required); `name`: `string` (required) |
| `selectText` | `ref`: `string` (required); `start`: `integer` (required) minimum: `0`.; `length`: `integer` (optional) minimum: `0`. |
| `scroll` | `ref`: `string` (optional); `x`: `number` (optional); `y`: `number` (optional); `scrollX`: `number` (optional); `scrollY`: `number` (optional); see [scroll deltas](#scroll-deltas) |
| `drag` | `path`: array of object (x: `number`, y: `number`) (required) minItems: `2`. |
| `moveMouse` | `x`: `number` (required); `y`: `number` (required) |

## `read_text`

Read a fixed-size page from an @e UI ref or immutable @o truncated-output ref.

### agent guidance

Use @e with its stateId; @o continuation refs don't need stateId.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `ref` | `string` | yes | — |
| `offset` | `number` | no | — minimum: `0`. |
| `stateId` | `string` | no | Required state id owning every @e ref used by this operation |

## `wait_for`

Wait for one scoped UI condition and return the successor state.

### agent guidance

Use after asynchronous UI changes instead of polling observe_ui.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `ref` | `string` | no | Specific @e ref to test |
| `scopeRef` | `string` | no | Restrict matching to this @e subtree |
| `text` | `string` | no | Text that must match |
| `role` | `string` | no | Exact normalized role |
| `value` | `string` | no | Exact normalized value; normally pair with ref |
| `until` | `present` \| `absent` | no | Desired condition, default present |
| `timeoutMs` | `number` | no | Maximum wait, default 10000ms minimum: `100`, maximum: `60000`. |
| `stateId` | `string` | yes | Required state id owning every @e ref used by this operation |

## `launch_browser`

Launch the configured Pi-managed CDP browser and return an observed browser-page state.

### agent guidance

Use for browser work that needs a managed CDP context.

- Prefer curl through bash when the page is directly fetchable.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `url` | `string` | no | — |

## `navigate_browser`

Navigate an observed CDP browser-page state to an HTTP(S) URL.

### agent guidance

Native browser windows use act_ui; this tool is CDP-only.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `url` | `string` | yes | — |
| `stateId` | `string` | yes | Required state id owning every @e ref used by this operation |

## `evaluate_browser`

Evaluate targeted JavaScript in a CDP browser-page state; returned output is strictly bounded.

### agent guidance

Prefer observe/search/read; return selected fields, aggregates, or bounded slices.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `stateId` | `string` | yes | Required state id owning every @e ref used by this operation |
| `expression` | `string` | yes | — |

## `desktop_screenshot`

Capture a whole display (all apps, menu bar, cursor). Coordinates for desktop_input are global points; the result states the image-to-point mapping.

### agent guidance

Use for anything outside one app window; screenshot, act with desktop_input, screenshot again to verify.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `display` | `integer` | no | Display index, 0 is the main display minimum: `0`. |
| `maxDimension` | `integer` | no | — minimum: `200`, maximum: `4000`. |

## `desktop_input`

Physical mouse and keyboard input in global screen points, like a person at the keys. Moves the real cursor; keys and text go to the FRONTMOST app, so call activateApp first. Also reads/writes clipboard text.

### agent guidance

activateApp before typing or keys (input goes to the frontmost app); verify with desktop_screenshot; prefer act_ui for ref-targetable app controls.

On macOS, a drag returns `invalid_args` before any mouse event is sent when a coordinate is not finite or lies outside `[-1000000, 1000000]` global points (a policy cap far beyond any real display arrangement), or when its total length is not finite.

### parameters

| parameter | type | required | description and constraints |
| --- | --- | --- | --- |
| `action` | `moveMouse` \| `click` \| `scroll` \| `drag` \| `typeText` \| `keypress` \| `activateApp` \| `readClipboard` \| `writeClipboard` | yes | moveMouse/click/scroll need x,y; drag needs path; typeText/writeClipboard need text; keypress needs keys; activateApp needs app (launches it if not running); readClipboard returns clipboard text |
| `x` | `number` | no | Global point x |
| `y` | `number` | no | Global point y (negative above the main display is valid) |
| `button` | `left` \| `right` \| `middle` | no | — |
| `clickCount` | `integer` | no | — minimum: `1`, maximum: `3`. |
| `scrollX` | `integer` | no | See [scroll deltas](#scroll-deltas) |
| `scrollY` | `integer` | no | See [scroll deltas](#scroll-deltas) |
| `path` | array of object (x: `number`, y: `number`) | no | — minItems: `2`. |
| `text` | `string` | no | — |
| `keys` | array of `string` | no | — minItems: `1`. |
| `app` | `string` | no | App name or bundle id for activateApp |

<details className="reference-provenance">
  <summary>source provenance</summary>
  <p>Generated from all tool definitions in <a href="https://github.com/injaneity/pi-computer-use/blob/main/extensions/computer-use.ts"><code>extensions/computer-use.ts</code></a>, independent of the build host. Schema drift fails <code>npm run docs:check</code>.</p>
</details>


<!-- Preserved from docs/content/docs/reference/codebase.mdx -->

---
title: 'Codebase map'
description: 'Source-tree and repository command index.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

This inventory is generated directly from the repository tree and `package.json`.

## Runtime and native modules

### `extensions/`

- [`extensions/computer-use.ts`](https://github.com/injaneity/pi-computer-use/blob/main/extensions/computer-use.ts)

### `src/`

- [`src/actions.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/actions.ts)
- [`src/bridge.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/bridge.ts)
- [`src/cdp.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/cdp.ts)
- [`src/config.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/config.ts)
- [`src/contract.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/contract.ts)
- [`src/desktop.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/desktop.ts)
- [`src/find-params.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/find-params.ts)
- [`src/note.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/note.ts)
- [`src/outline-store.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/outline-store.ts)
- [`src/outline.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/outline.ts)
- [`src/output.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/output.ts)
- [`src/permissions.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/permissions.ts)
- [`src/root-selection.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/root-selection.ts)
- [`src/runtime.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/runtime.ts)
- [`src/state.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/state.ts)
- [`src/view.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/view.ts)

### `src/platform/macos/`

- [`src/platform/macos/backend.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/macos/backend.ts)
- [`src/platform/macos/browser.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/macos/browser.ts)
- [`src/platform/macos/helper-path.d.mts`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/macos/helper-path.d.mts)
- [`src/platform/macos/helper-path.mjs`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/macos/helper-path.mjs)
- [`src/platform/macos/helper.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/macos/helper.ts)
- [`src/platform/macos/permissions.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/macos/permissions.ts)

### `src/platform/windows/`

- [`src/platform/windows/backend.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/windows/backend.ts)
- [`src/platform/windows/helper.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/windows/helper.ts)

### `src/platform/linux/`

- [`src/platform/linux/backend.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/linux/backend.ts)
- [`src/platform/linux/helper.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/linux/helper.ts)
- [`src/platform/linux/wsl.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/linux/wsl.ts)

### `native/macos/`

- [`native/macos/activity_glow.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/activity_glow.swift)
- [`native/macos/agent_cursor.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/agent_cursor.swift)
- [`native/macos/agent_cursor_motion.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/agent_cursor_motion.swift)
- [`native/macos/agent_cursor_tests.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/agent_cursor_tests.swift)
- [`native/macos/bridge.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift)
- [`native/macos/cursor_motion_tests.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/cursor_motion_tests.swift)
- [`native/macos/headless_tests.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/headless_tests.swift)
- [`native/macos/helper_entry.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/helper_entry.swift)
- [`native/macos/ref_look_tests.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/ref_look_tests.swift)
- [`native/macos/request_framing_tests.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/request_framing_tests.swift)

### `native/windows/bridge-rs/src/`

- [`native/windows/bridge-rs/src/capture.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/windows/bridge-rs/src/capture.rs)
- [`native/windows/bridge-rs/src/error.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/windows/bridge-rs/src/error.rs)
- [`native/windows/bridge-rs/src/input.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/windows/bridge-rs/src/input.rs)
- [`native/windows/bridge-rs/src/lib.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/windows/bridge-rs/src/lib.rs)
- [`native/windows/bridge-rs/src/main.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/windows/bridge-rs/src/main.rs)
- [`native/windows/bridge-rs/src/protocol.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/windows/bridge-rs/src/protocol.rs)
- [`native/windows/bridge-rs/src/refs.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/windows/bridge-rs/src/refs.rs)
- [`native/windows/bridge-rs/src/state.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/windows/bridge-rs/src/state.rs)
- [`native/windows/bridge-rs/src/uia.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/windows/bridge-rs/src/uia.rs)
- [`native/windows/bridge-rs/src/window.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/windows/bridge-rs/src/window.rs)

### `native/linux/bridge-rs/src/`

- [`native/linux/bridge-rs/src/atspi.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/linux/bridge-rs/src/atspi.rs)
- [`native/linux/bridge-rs/src/error.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/linux/bridge-rs/src/error.rs)
- [`native/linux/bridge-rs/src/lib.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/linux/bridge-rs/src/lib.rs)
- [`native/linux/bridge-rs/src/main.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/linux/bridge-rs/src/main.rs)
- [`native/linux/bridge-rs/src/protocol.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/linux/bridge-rs/src/protocol.rs)
- [`native/linux/bridge-rs/src/state.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/linux/bridge-rs/src/state.rs)
- [`native/linux/bridge-rs/src/wayland.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/linux/bridge-rs/src/wayland.rs)
- [`native/linux/bridge-rs/src/x11.rs`](https://github.com/injaneity/pi-computer-use/blob/main/native/linux/bridge-rs/src/x11.rs)

### `scripts/docs-generators/`

- [`scripts/docs-generators/README.md`](https://github.com/injaneity/pi-computer-use/blob/main/scripts/docs-generators/README.md)
- [`scripts/docs-generators/config.json`](https://github.com/injaneity/pi-computer-use/blob/main/scripts/docs-generators/config.json)
- [`scripts/docs-generators/config.schema.json`](https://github.com/injaneity/pi-computer-use/blob/main/scripts/docs-generators/config.schema.json)
- [`scripts/docs-generators/generate-source-references.mjs`](https://github.com/injaneity/pi-computer-use/blob/main/scripts/docs-generators/generate-source-references.mjs)
- [`scripts/docs-generators/generate-tool-reference.mjs`](https://github.com/injaneity/pi-computer-use/blob/main/scripts/docs-generators/generate-tool-reference.mjs)
- [`scripts/docs-generators/reference-evidence.json`](https://github.com/injaneity/pi-computer-use/blob/main/scripts/docs-generators/reference-evidence.json)
- [`scripts/docs-generators/reference-evidence.schema.json`](https://github.com/injaneity/pi-computer-use/blob/main/scripts/docs-generators/reference-evidence.schema.json)

## Repository commands

- `npm run build:linux`
- `npm run build:native`
- `npm run build:windows`
- `npm run check`
- `npm run coverage:rust`
- `npm run coverage:swift`
- `npm run docs:build`
- `npm run docs:check`
- `npm run docs:dev`
- `npm run docs:generate`
- `npm run docs:site:check`
- `npm run postinstall`
- `npm run test`
- `npm run test:async`
- `npm run test:linux-live`
- `npm run typecheck`


<a id="preserved-configuration"></a>

<!-- Preserved from docs/content/docs/reference/configuration.mdx -->

---
title: 'Configuration'
description: 'Configuration files, options, environment variables, and browser support reference.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

Configuration controls browser access, blocked apps, strict accessibility execution, the macOS agent cursor, and the macOS activity glow.

## Files

Global config:

```text
~/.pi/agent/extensions/pi-computer-use.json
```

Project config:

```text
.pi/computer-use.json
```

Project config overrides global config, except `blocked_apps`, which a project file can only add to. Environment variables override both.

Example:

```json
{
  "browser_use": true,
  "managed_browser": "chrome",
  "headless": false,
  "cursor_overlay": true,
  "activity_glow": true,
  "blocked_apps": ["com.apple.Terminal", "com.1password.1password"]
}
```

Run `/computer-use` in Pi to show the active config and its source.

## Options

### `browser_use`

Default: `true`

When `false`, the extension refuses known browser windows. This is useful for projects that should not control browsers.

Known browser families include Safari, Chrome and Chromium-family browsers, Firefox, Arc, Brave, Edge, Vivaldi, and Helium.

On Linux a root is a browser only by its executable basename (`appId`): `chrome`, `google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser`, `msedge`, `microsoft-edge`, `microsoft-edge-stable`, `brave`, `brave-browser`, `vivaldi`, `vivaldi-bin`, `vivaldi-stable`, `opera`, `firefox`, `firefox-bin` or `firefox-esr`, matched case-insensitively. The app-controlled AT-SPI accessible name is never consulted, so renaming an app neither makes it a browser nor lets a browser escape `browser_use: false`. A browser whose executable has another basename is not recognized. If `browser_use` is turned off after a Linux browser was observed, `read_text` on that saved state still performs a live AT-SPI read because `revalidateLookRoot` checks `blocked_apps`, not `browser_use`. An unidentified root is refused by app policy regardless (#1295).

### `managed_browser`

Default: `"chrome"`

Selects `"helium"` or `"chrome"` for `launch_browser`. The debugging port is always allocated internally and isn't part of the model-facing contract.

### `managed_browser_profile`

Default: `null` (fresh temporary profile for every launch).

Only the **user-global** config may set this option; project config cannot. Set an absolute path (or `~/...`) to a dedicated, pre-created directory, for example `mkdir -m 700 ~/.pi/computer-use-profile` with `"managed_browser_profile": "~/.pi/computer-use-profile"`. Pi refuses the launch unless the directory:

- is a real directory owned by you with mode `0700`, with no symlink in any path component
- is outside every Git checkout
- is not your home directory, a browser's default data directory, a configuration root (`~/.config`, `XDG_CONFIG_HOME`, `CHROME_CONFIG_HOME`), or an ancestor or descendant of those
- has only ancestors owned by you or root that are not group or world writable, unless sticky

Checks read POSIX owner and mode bits only; extended ACLs are not inspected. Pi repairs nothing and never opens profile contents. Same-UID attackers are out of scope: another process running as you can modify your directories at any time. Native Windows persistent profiles are refused because POSIX modes do not establish an owner-only ACL; temporary profiles remain available.

**SECURITY: persistent mode trusts every local process that can reach Chromium's debugging port, including other UIDs.** CDP uses an unauthenticated loopback TCP listener, not a UID-bound pipe. A local client can discover its websocket through `/json/version`, control pages and request cookies with `Storage.getCookies`. Directory mode `0700` and Pi's lease protect the profile on disk, NOT this live endpoint. Do not enable persistence on shared or untrusted hosts; loopback and a random port do not provide authentication. A UID-bound transport is not implemented.

This directory holds **live credentials**, cookies and browsing history. Never commit, sync or share it. You may sign in manually once, then later launches reuse the profile. Pi does not import a personal browser profile or log in for you. Close other browsers using the directory first.

- Lease: Pi creates a `.pi-computer-use.lock` directory and refuses to launch if one exists.
- Chromium locks: Pi refuses any `SingletonLock`, `SingletonCookie` or `SingletonSocket` entry, including dangling symlinks, and never removes them or steals a lease.
- Shutdown: normal shutdown and failed launches stop the browser and release only Pi's own lease; Pi never deletes the profile. If the browser will not stop, shutdown still clears saved state and stored output and shuts down the platform backend before reporting the error. A failed launch keeps its readiness error primary, with a stop failure attached as its cause. If Pi cannot confirm the profile and lease are unchanged, it leaves the lease in place.
- Exit, crash or kill: on a normal Node `exit` Pi kills the browser and keeps the lease. If Pi itself is killed or crashes, that hook does not run: the browser may keep running, and the lease and Chromium locks remain. Verify that nothing is using the profile, then remove a stale lease with `rmdir <profile>/.pi-computer-use.lock`.
- Revocation: remove the profile directory to revoke local reuse; server-side sessions may need separate revocation.

### `headless`

Default: `false`

When `true`, actions must remain in the background. Raw pointer events, raw keyboard events, foreground focus fallback, cursor takeover, the agent cursor overlay, and the activity glow are blocked. On macOS, actions that would need synthesized pointer or keyboard input, including every `typeText`, `paste` and `keypress`, fail with `foreground_required` ([macOS reference](./platforms/macos/actions.mdx#headless-policy)). When `false` (the default), Pi prefers verified semantic activation when it is credible, preserves the focus established by editable clicks for dependent keyboard input, and may retry keyboard input in the foreground only when a background attempt reports it posted nothing (`evidence.postedUnits: 0`; currently inactive: no backend emits that result). Ambiguous pointer actions are never replayed blindly.

### `cursor_overlay`

Default: `true`

When `true`, macOS pointer actions enqueue a click-through agent cursor animation to the native grounded point during non-headless background delivery. Foreground actions that control the physical cursor don't display the overlay. The overlay doesn't move the system pointer, accept input, or delay the action. Set it to `false` for invisible automation. `headless: true` always suppresses it regardless of this setting ([macOS reference](./platforms/macos/actions.mdx#agent-cursor-overlay)).

### `activity_glow`

Default: `false`

When `true`, macOS displays a click-through pulsing border on every screen while a Pi agent is using one of the extension's tools. The border stays visible until the agent run ends. Each Pi session owns its indicator state, so one session cannot hide another session's active indicator. The helper removes a session's state if its connection closes unexpectedly.

The activity glow appears in user screen recordings. Single-window `observe_ui` captures exclude screen-edge overlays, but whole-display `desktop_screenshot` captures exclude only blocked apps and can include an already-active glow. Desktop tools do not activate the glow themselves; another tool or session may already have activated it. The glow is excluded from accessibility discovery. Other platforms ignore this setting, and `headless: true` always suppresses it ([macOS reference](./platforms/macos/implementation.mdx#activity-glow)).

### `blocked_apps`

Defaults and always-blocked entries are per OS. `blocked_apps` is one list of opaque strings, matched case-insensitively against the host identity: macOS bundle id, Windows executable basename (including `.exe`), or Linux executable basename (the `/proc/<pid>/exe` of the process owning the root's accessibility bus connection). Never use a display name, path, glob or regex. An unidentified Windows or Linux root is refused rather than matched. On Linux X11 a root whose `WM_CLASS` instance or class matches an entry is also blocked: `WM_CLASS` is app-settable, so it is a hint that can only block more, never admit, identify or unblock a root.

Windows defaults cover Windows Terminal, Command Prompt, Windows PowerShell, PowerShell, 1Password, Bitwarden, KeePass, KeePassXC and Credential UI Broker. Consent, Logon UI and LockApp are always blocked. Linux defaults cover common terminals (`gnome-terminal-server`, `kgx`, `ptyxis`, `konsole`, `xterm`, `uxterm`, `urxvt`, `alacritty`, `kitty`, `wezterm`, `wezterm-gui`, `foot`, `tilix`, `terminator`, `st`, `xfce4-terminal`, `mate-terminal`, `lxterminal`, `qterminal`, `terminology`, `ghostty`) and password managers (`keepassxc`, `keepass2`, `bitwarden`, `1password`, `enpass`, `seahorse`, `qtpass`, `kwalletmanager5`). pinentry executables, the GNOME and KDE polkit agents, `gcr-prompter` (the GNOME keyring prompt), `ksshaskpass` and `ssh-askpass` are always blocked. The AT-SPI accessible app name is app-controlled: it is never matched for `blocked_apps` or `browser_use` (#1295). A Linux root whose executable cannot be read (another user's or a non-dumpable process, an unknown PID, a window on another bus connection than its application entry, or a sandbox/proxy host such as `xdg-dbus-proxy`, `bwrap`, `flatpak`, `snap` or `snap-confine`) is unidentified and refused. Interpreter and multicall basenames (`python3`, `node`, `java`, `perl`, `ruby`, `electron`, `busybox`) identify the HOST, not the hosted app: blocking `python3` blocks every Python app. A hosted app can still be blocked by its own name (#1333): for an interpreter executable (`python`, `python3`, `python3.N`, `node`, `nodejs`, `java`, `gjs`, `gjs-console`, `perl`, `ruby`) the helper reads `/proc/<pid>/cmdline` (a regular file, at most 32 KiB) and takes the first argument after the options the interpreter runs: a script's basename plus its stem for `.py`, `.pyw`, `.pyz`, `.js`, `.mjs`, `.cjs`, `.jar` or `.java` (`python3 /opt/tool.py` -> `tool.py` and `tool`), a `python -m` module (`pkg.tool`), a `java -jar` jar (`app.jar`, `app`), a Java source file (`java Tool.java` or `java /opt/Tool.java` -> `Tool.java` and `Tool`), a Java main class (`org.example.Main`) or a `java -m` / `java --module=` module and class. For `perl` and `ruby`, including basenames with numeric suffixes such as `perl5.36.0` and `ruby3.1`, the first script token (optionally after `--`) supplies its basename and, for `.pl` and `.rb` respectively, its stem. The versioned executable basename stays `appId`. Any preceding option other than `--` stops the scan, including `-e`, `-E` and every `--name=value` form. These are block-only aliases like `WM_CLASS`: argv is app-controlled, so a matching entry blocks the root, but the alias never identifies, admits or unblocks it, and the interpreter stays its identity. Only that one token is kept, never the rest of argv, which can carry secrets. Anything not read whole is no alias: an unreadable `cmdline`, a target cut by the read cap, a non-UTF-8 token, an option the helper does not know (it could take the next token as its value), any `--name=value` option other than a known value option's inline form (e.g. `--require=x.js`, `--add-opens=a/b=ALL-UNNAMED`), `java --module=` and node `--inspect=` style forms (the next token could be the script or an app argument, which may be a secret), inline code (`-c`, `-e`, `--eval`, `--eval=`, `--print=`, `--command=`), stdin (`-`), a Java `@argfile`, or a name past 255 bytes or with a control character. Flatpak (`xdg-dbus-proxy`, `bwrap`, `flatpak`) and Snap (`snap`, `snap-confine`) sandbox hosts stay unidentified (`appId: null`) while emitting block-only aliases for their host basename (plus any literal ` (deleted)` name), validated Flatpak/Snap cgroup units (`app-flatpak-<id>-<n>.scope`, `flatpak-<id>-<n>.scope`, `app-flatpak-<id>.service`, `flatpak-<id>.service`, `app-flatpak-<id>@<instance>.service`, `flatpak-<id>@<instance>.service`, `snap.<pkg>.<app>-<uuid>.scope`, `snap.<pkg>.<app>.service`, `snap.<pkg>.hook.*`), `/snap/<pkg>/<rev>/` or `/var/lib/snapd/snap/<pkg>/<rev>/` executable paths, and single-target launcher tokens (`bwrap` command basename under an exact flag allowlist stopping at `--args` or unknown flags, `flatpak run <app-id>` without leading flags, and `snap-confine <snap.pkg.app>` without leading flags) (#1912). `xdg-dbus-proxy` and `snap` argv are never read, unrelated argv is never disclosed, and sandbox aliases never identify, admit or unblock a root. Other hosts (`electron`, shells such as `bash`, `busybox`) get no cmdline alias; a hosted app there is blocked by its own name only through a matching `WM_CLASS`. A process can rewrite its argv, so an alias names what the process reports, not what it runs. An `exe` link ending in ` (deleted)` reports the name without the suffix, and both names block. The suffix is ambiguous, so interpreter script aliases are also kept for an executable literally named `... (deleted)`. This can block an extra root, the safe direction.

The macOS default list covers password managers (`com.apple.Passwords`, `com.1password.1password`, `com.1password.1password7`, `com.agilebits.onepassword7`, `com.agilebits.onepassword-osx-helper`, `com.bitwarden.desktop`, `com.lastpass.LastPass`, `com.dashlane.dashlanephonefinal`, `org.keepassxc.keepassxc`), Keychain Access (`com.apple.keychainaccess`) and terminals (`com.apple.Terminal`, `com.googlecode.iterm2`, `net.kovidgoyal.kitty`, `com.mitchellh.ghostty`, `dev.warp.Warp-Stable`, `co.zeit.hyper`, `org.alacritty`, `com.github.wez.wezterm`).

The system authentication agents `com.apple.SecurityAgent`, `com.apple.loginwindow`, `com.apple.coreservices.uiagent`, `com.apple.ScreenSaver.Engine` and `com.apple.LocalAuthenticationRemoteService` (the macOS Touch ID/password prompt) are always blocked and cannot be removed by this option.

On macOS, Windows and Linux, `find_roots` marks matching roots `blocked`, and a known blocked root fails with `app_blocked` before helper calls. This is a guard against mistakes, not a sandbox: focus can change between a check and delivery. The helper-side checks below are macOS-only: keyboard delivery checks the frontmost app and probes AX key focus before every unit, so an app that takes key focus without becoming frontmost is refused before the next unit when AX reports it, and a failed or timed-out probe refuses the unit. `act_ui` coordinate input and HID typing are checked more narrowly than `desktop_input`:

- `observe_ui`, `act_ui` and every tool that resolves a root (e.g. `read_text`, `wait_for`) refuse a root owned by a blocked app. `act_ui` re-checks on every call, so adding an app to the list stops a state observed earlier.
- `desktop_input` refuses `activateApp` of a blocked app, refuses `typeText` and `keypress` while a blocked app is frontmost or holds key focus, and refuses `moveMouse`, `click`, `scroll` and `drag` whose pointer (or any drag path vertex) lands on a blocked app's window. Keyboard delivery checks the frontmost app and the request deadline before each key-down. It probes AX key focus (each probe bounded to 100 ms) before every key-down, with nothing cached between key-downs, and samples frontmost and the deadline again after each probe. An already posted key-down still gets its matching key-up without another check or activation. On a blocked-app or deadline stop, `evidence.postedUnits` counts key pairs posted in the interrupted action, not text insertion; `act_ui` keeps preceding transaction steps. Every failure after a posted prefix carries the count, including a failed event allocation, not only a refusal. A `keypress` sequence is resolved whole before its first key-down, so an unsupported key anywhere in it fails with `invalid_args` and nothing posted. Pi renders a failed tool call from its message alone, so a `desktop_input` keyboard stop restates the code and posted key-pair count in fixed wording per code (never the helper's message, the text or the keys), with a do-not-replay warning when any pair was posted, e.g. `desktop_input stopped (app_blocked): a blocked app was frontmost or held key focus, or key focus could not be read. 1 key pair posted. Do not replay this call; ...`. Do not replay the sequence automatically. The request deadline is carried in the helper's boot-relative clock: `diagnostics` reports `uptimeMs` (protocol `8`), and the client sends `keyboardDeadlineUptimeMs` = that `uptimeMs` + its own socket timeout - 250 ms - the time since the request started, so the deadline value sits at least 250 ms before the client gives up. `desktop_input` bounds it to 30 s, its client's fixed timeout. `act_ui` keeps it unbounded, because its timeout grows with the text (55 ms per character, one constant for serial and batched steps: 25 ms of key pacing plus 30 ms for the per-key AX key-focus probe, measured on TextEdit typing into a 630K-character document at 15-22 ms mean per key), so a long valid `typeText` is not cut mid-string. A missing deadline falls back to 30 s from receipt, and an `act_ui` transaction resolves its deadline once at entry, so later steps never get a fresh 30 s. A wall-clock step on either side cannot extend typing past the client's timeout; a helper that reports no usable `uptimeMs` gets no keyboard command (`helper_protocol`). An AX probe that fails or times out (any AX error but `kAXErrorNoValue`, e.g. `kAXErrorCannotComplete` at the 100 ms bound) refuses that key-down with `app_blocked`, since a hung blocked panel is a likely cause; a probe that reports no focused app at all (`kAXErrorNoValue`) falls back to the frontmost check. Focus can still change in the short gap between admission and the HID post. A slower editor can still pass the budget: each probe is bounded to 100 ms, not 30 (#1375). This is a guard against mistakes, not a sandbox. Clipboard actions are not input delivery and are not blocked.
- When a native `act_ui` batch reports a blocked-app or deadline stop without a stop index, the summary omits the action number rather than guessing.
- `act_ui` re-resolves and checks the target app for every action, so `secondaryAction` and `selectText` (AX-only) cannot reach a blocked app either. `act_ui` with HID delivery refuses a coordinate `click`, `moveMouse`, `scroll` or `drag` whose point (or any drag vertex) lands on a blocked app's window, after it has focused the target and run its occlusion preflight and right before it posts the event, so a blocked window that the target's own focus change uncovers is not a false refusal. Pid (background) delivery skips this pointer check: it targets one app and that app's root is already checked. HID `typeText`, `paste`, `keypress` and the web-content `setText` fallback (which types through `cmd+a` and keystrokes) wait up to 200 ms of wall time for the target to become frontmost and focused, then refuse a blocked focused app; if the target never takes focus the call fails with `focus_not_acquired`. With `preserveFocus` the focus is not moved or awaited and the current focus is checked at once. HID `typeText` and `keypress` use the same per-unit admission and AX probe as `desktop_input`; web `setText` rechecks after selection calls and before posting `cmd+a` or replacement text.
- `find_roots` still lists blocked roots, marked `blocked`, so the model learns why they cannot be used.

Only the user-global file can replace the list. A project `.pi/computer-use.json` is writable by the repository and by the agent itself, so its `blocked_apps` is only unioned into the effective list: it can add ids, never remove one, and `[]` there changes nothing. The environment is treated the same way, because a repository can set it too (`.envrc`, direnv, a launch script). The user-global list replaces the default, it does not extend it, so the explicit opt-out is a literal `"blocked_apps": []` in `~/.pi/agent/extensions/pi-computer-use.json`; copy the defaults and append to extend them.

A `blocked_apps` value that is not an array of non-blank strings (e.g. `[{"id": "..."}]`, `[123]`, `[" "]`) is a configuration error, not an opt-out: the previous list stays in force and `/computer-use` prints the error. Nonblank Windows and Linux JSON entries preserve whitespace; only case is ignored when matching. On Linux, remove unintended leading or trailing padding from existing entries: those entries no longer match their trimmed form. Session start and `/computer-use` warn when a Linux JSON entry has padding. The environment variable `PI_COMPUTER_USE_BLOCKED_APPS` trims each comma-separated entry before adding ids to the effective list; it never removes one, a blank value (empty, whitespace, only commas) is treated as unset, and there is no environment opt-out (`none` is just an id that matches nothing). Trust model: the environment and project config are additive only; the user-global file is the only place that can opt out, and `PI_CODING_AGENT_DIR` selects which file that is, so it must be controlled by the operator, not by a repository.

Known limits. This is a guard against mistakes, not a sandbox:

- Terminals embedded in an IDE (e.g. VS Code, JetBrains) belong to the IDE's bundle id, so they are not blocked unless you add the IDE.
- Password managers inside browsers (extensions, web vaults) do not get their own native identity. Blocking the browser in `blocked_apps` only affects native roots, not CDP. Set `browser_use` to `false` to disable CDP, including access via previously saved browser roots and states.
- The clipboard is not guarded: `desktop_input` `readClipboard` and `writeClipboard` work regardless of the list, and secrets copied from a blocked app stay readable.
- Outlines cached by an earlier `observe_ui` (`search_ui`, `expand_ui`, `inspect_ui` read the stored state) are not re-checked against a list that grew afterwards; `act_ui` and `read_text` are.
- Pointer input is checked against the window list and an accessibility hit test immediately before delivery; a window that appears or moves in the middle of delivery is not re-checked.

### Locked sessions

While the macOS session is locked (`CGSSessionScreenIsLocked`, or a session that is no longer on the console after a fast user switch) the helper refuses every command that reads or drives the UI (`look`, `act`, `actBatch`, `hitTest`, `axWaitFor`, `axReadText`, `focusedElement`, `focusWindow`, `setWindowFrame`, `captureDisplay`, `desktopInput`) with the coded error `screen_locked`. Discovery (`find_roots`) keeps working. This is not configurable.

## Environment variables

```bash
PI_COMPUTER_USE_BROWSER_USE=0
PI_COMPUTER_USE_BROWSER_USE=1
PI_COMPUTER_USE_MANAGED_BROWSER=helium
PI_COMPUTER_USE_MANAGED_BROWSER=chrome
PI_COMPUTER_USE_CHROME_EXECUTABLE=/absolute/path/to/chrome
PI_COMPUTER_USE_HELIUM_EXECUTABLE=/absolute/path/to/helium
PI_COMPUTER_USE_HEADLESS=0
PI_COMPUTER_USE_HEADLESS=1
PI_COMPUTER_USE_CURSOR_OVERLAY=0
PI_COMPUTER_USE_CURSOR_OVERLAY=1
PI_COMPUTER_USE_ACTIVITY_GLOW=0
PI_COMPUTER_USE_ACTIVITY_GLOW=1
PI_COMPUTER_USE_BLOCKED_APPS=com.apple.Terminal,com.example.Vault
PI_COMPUTER_USE_CDP_PORT=9222
PI_COMPUTER_USE_MANAGED_BROWSER_HEADLESS=0
PI_COMPUTER_USE_MANAGED_BROWSER_HEADLESS=1
```

`PI_COMPUTER_USE_HEADLESS=1` prohibits foreground fallback.

`launch_browser` searches common platform install locations and `PATH`. Use `PI_COMPUTER_USE_CHROME_EXECUTABLE` or `PI_COMPUTER_USE_HELIUM_EXECUTABLE` for an AppImage, portable install, or any non-standard location. An explicit override is authoritative and must name an executable file.

On Linux, `launch_browser` launches the managed browser headless (`--headless=new --disable-gpu`, plus `--no-sandbox` when running as root) when neither `DISPLAY` nor `WAYLAND_DISPLAY` is set, since there is no graphical session for a visible window. Set `PI_COMPUTER_USE_MANAGED_BROWSER_HEADLESS` to `0` or `1` to force the decision explicitly on any platform; without it macOS and Windows always run windowed, since they always have a desktop session.

## CDP browser support

`PI_COMPUTER_USE_CDP_PORT` enables Chrome DevTools Protocol support for Chromium-family browsers. Launch the browser with `--remote-debugging-port=<port>` and set this variable to the same port.

Use a dedicated, non-default profile with `--user-data-dir=<directory>`. Chrome 136 and later ignore remote-debugging switches for the default data directory as a security measure. Unless `managed_browser_profile` is set, `launch_browser` creates a private temporary CDP profile for each launch (a fresh owner-only directory under the system temp dir, removed when the browser exits or Pi quits) and binds discovery to a randomly allocated loopback port. An aborted launch waiting behind another managed-browser lifecycle step does not start a browser. Session shutdown waits for admitted launches to enter that lifecycle and stops their managed browser.

When CDP is active, discovered pages participate in the same root and state system as desktop UI. `launch_browser` configures CDP automatically and returns an observed page state with the executable path used. Browser observations flag `authentication_required` for obvious login titles, login URL paths or password fields; this heuristic can miss or over-flag and neither proves authentication nor authorizes entering credentials. `navigate_browser` and `evaluate_browser` accept only CDP browser-page states; native browser windows continue to use the normal desktop observe/act tools.

With the variable unset, CDP is inactive.

<details className="reference-provenance">
  <summary>source provenance</summary>
  <p>Generated from <a href="https://github.com/injaneity/pi-computer-use/blob/main/src/config.ts"><code>src/config.ts</code></a>. The evidence check requires <code>DEFAULT_CONFIG</code>, <code>browser_use</code>, <code>headless</code>, <code>cursor_overlay</code>, <code>activity_glow</code>; external API citations remain independently maintained.</p>
</details>


<!-- Preserved from docs/content/docs/reference/index.mdx -->

---
title: 'Overview'
description: 'Lookup map for agent APIs, configuration, platform implementations, and source ownership.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

Reference is generated from source-owned documentation blocks and checked evidence symbols. Choose the boundary you need to inspect.

## Agent interface

- [Agent overview](./agent/index.mdx)
- [State and action contract](./agent/contract.mdx)
- [Tool schemas](./agent/tools.mdx)

## Configuration

- [Configuration files, options, and environment](./configuration.mdx)

## Platform implementations

- [macOS subsystem index](./platforms/macos/index.mdx)
- [Windows bridge](./platforms/windows.mdx)
- [Linux support](../how-to-guides/linux.mdx)

## Source ownership

- [Codebase map](./codebase.mdx)


<!-- Preserved from docs/content/docs/reference/platforms/index.mdx -->

---
title: 'Platform reference'
description: 'Index of native macOS, Windows, and Linux implementation boundaries.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

## macOS

The macOS helper is indexed by native subsystem: [Accessibility and AX](./macos/accessibility.mdx), [Capture and OCR](./macos/capture.mdx), [Actions and input delivery](./macos/actions.mdx), [Root targeting](./macos/root-targeting.mdx), and the [complete implementation inventory](./macos/implementation.mdx).

## Windows

The [Windows bridge reference](./windows.mdx) covers UI Automation, capture, input, refs, state, protocol behavior, and constraints.

## Linux

The [Linux support guide](../../how-to-guides/linux.mdx) covers AT-SPI2 setup, the X11 and Wayland capability matrix, background and headless guarantees, and the portal boundary.


<!-- Preserved from docs/content/docs/reference/platforms/macos/accessibility.mdx -->

---
title: 'Accessibility and AX'
description: 'macOS Accessibility trust, root discovery, AX extraction, semantic operations, and limits reference.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

This page is the direct reference for macOS Accessibility, usually abbreviated AX. The implementation lives primarily in [`native/macos/bridge.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift); the TypeScript platform adapter lives in [`src/platform/macos/`](https://github.com/injaneity/pi-computer-use/tree/main/src/platform/macos).

## Trust and permission

The helper checks trust with [`AXIsProcessTrusted()`](https://developer.apple.com/documentation/applicationservices/1460720-axisprocesstrusted) and requests it with [`AXIsProcessTrustedWithOptions(_:)`](https://developer.apple.com/documentation/applicationservices/1459186-axisprocesstrustedwithoptions). Accessibility permission enables semantic UI observation and AX actions; it does not grant window image capture.

The grant must apply to the resolved helper app during normal operation. The helper is installed per user at `~/Applications/pi-computer-use.app` by default; existing writable system-wide installs remain at `/Applications/pi-computer-use.app`, and `PI_COMPUTER_USE_HELPER_APP_PATH` selects an explicit location for development or testing. Setup requests trust before opening System Settings and restarts the helper after recheck. Pane names and listing behavior vary by macOS release, so they are not part of the runtime contract.

## AX root discovery

Root discovery combines several APIs rather than treating AX as a window registry:

1. [`NSWorkspace.runningApplications`](https://developer.apple.com/documentation/appkit/nsworkspace/runningapplications) supplies process identity and frontmost state.
2. [`AXUIElementCreateApplication`](https://developer.apple.com/documentation/applicationservices/axuielement) creates an application-level AX element for each candidate process.
3. AX window attributes provide controllable windows, roles, frames, state, and child trees. When an app reports an empty `AXWindows` list, the helper falls back to its `AXMainWindow` and `AXFocusedWindow`.
4. Core Graphics window data is paired separately to provide capture IDs and visual ordering.

Windows, sheets, dialogs, popovers, and open menus can become roots. Menus use the `AXMenu` role when an AX element is available. A visually discovered menu without a matching AX element is returned as `pictureOnly`, so it cannot receive ref-targeted AX actions. An AX root without a matching Core Graphics window is unpaired; the [root targeting reference](./root-targeting.mdx) defines how such roots are addressed and observed.

## Tree extraction

An observation walks the selected AX subtree breadth-first. It reads available roles, subroles, identifiers, titles, descriptions, values, frames, focus state, supported actions, and settable attributes. The native walk stops at 2,000 nodes, 20 seconds after the root node was built, or 25 seconds after the look started (the client gives up at 33), whichever comes first; incomplete ancestors, and nodes whose children could not be read, are marked `truncated` rather than presented as complete.

The resulting outline preserves native semantics where they are available. It does not infer that every visible control has an AX node. Web views, custom drawing, games, and apps with incomplete accessibility implementations can expose sparse trees.

## Semantic operations

The helper prefers AX operations before synthesized input:

- press and eligible click actions call [`AXUIElementPerformAction`](https://developer.apple.com/documentation/applicationservices/1462091-axuielementperformaction) with `AXPress`;
- `setText` writes `AXValue` through [`AXUIElementSetAttributeValue`](https://developer.apple.com/documentation/applicationservices/1460434-axuielementsetattributevalue) and reads the value back; on the non-web path an accepted `AXValue` write that the readback does not confirm is `unknown`, and the bridge does not automatically resend it (a later explicit action may still write the field); a write is retried on the refound handle only after an error proving non-delivery. Ambiguous errors such as `cannotComplete` return `unknown` with `ax_delivery_unknown` and `evidence.deliveryUnknown`, without another write. A proven refusal is `didnt` with `ax_write_failed` and the `AXError`; the `act` step takes no input lock, activation, hit test or coordinate fallback, although a direct native `actBatch` can acquire its outer lock first;
- semantic scrolling walks the target and its ancestors for supported AX scroll actions;
- foreground coordinate delivery uses `AXUIElementCopyElementAtPosition` as an occlusion preflight.

An advertised AX action is a delivery capability, not proof of an application-level result. Action outcomes remain `worked`, `didnt`, or `unknown` based on read-back or observable state evidence.

## Strict headless behavior

`headless: true` maps native actions to the `ax_only` policy. AX press, `AXValue` writes outside web content, and semantic scrolling still run. Actions that would fall back to synthesized pointer input, every `typeText` and `keypress`, and web text replacement fail with `foreground_required` before the helper posts events or activates the target. The agent cursor overlay and activity glow are not shown.

## Common interpretation rules

- An empty outline usually indicates missing Accessibility trust, an inaccessible target, or an app that exposes no useful AX hierarchy.
- `truncated` means the bounded walk did not retrieve the complete descendant tree, or a node's own `AXRole`, `AXSubrole` or text attributes could not all be read (even when its children read as empty). A failed `AXRole` or `AXSubrole` read leaves the node's role and subrole empty and reads none of its text.
- `pictureOnly` means the element came from visual evidence and cannot be targeted by AX ref.
- A supported action describes what the element reports, not whether the app will honor it.
- AX frames and Core Graphics windows are paired heuristically; low-confidence pairing must not be treated as exact identity.

For the image side of an observation, continue to [Capture and OCR](./capture.mdx). For fallback delivery and checked outcomes, continue to [Actions and input delivery](./actions.mdx). The [complete implementation reference](./implementation.mdx) contains line-level source citations and current limits.

<details className="reference-provenance">
  <summary>source provenance</summary>
  <p>Generated from <a href="https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift"><code>native/macos/bridge.swift</code></a>. The evidence check requires <code>AXIsProcessTrustedWithOptions</code>, <code>AXUIElementCreateApplication</code>, <code>AXUIElementPerformAction</code>; external API citations remain independently maintained.</p>
</details>


<!-- Preserved from docs/content/docs/reference/platforms/macos/actions.mdx -->

---
title: 'Actions and input delivery'
description: 'AX delivery, synthesized event, foreground fallback, strict headless, and outcome evidence reference.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

Action delivery is divided between model-level coordination in [`src/bridge.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/bridge.ts) and native grounding, delivery, and verification in [`native/macos/bridge.swift`](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift).

## Delivery order

Ref-based actions prefer the least disruptive credible strategy:

1. use a supported semantic AX operation;
2. use background event delivery when semantic delivery is unavailable and policy permits it;
3. request foreground delivery only when the action requires focus or a checked background attempt proves it had no effect.

Coordinate clicks and focus-dependent steps can begin in the foreground. Ambiguous pointer outcomes are not replayed because repeating an uncertain click can duplicate a side effect.

Actions and the successor capture stay on the root the state belongs to; `act_ui` does not redirect to a foreground modal. A modal that appears afterwards is reported in `rootDelta` as `appeared`.

## AX delivery

Eligible presses use `AXPress`. A failed press is re-pressed on a refreshed element, or falls back to a pointer click, only after an error that proves it was not delivered (a dead element, or an action the element, API or app refused); `cannotComplete`, `failure` and any other error return `unknown` with `error.code` `ax_delivery_unknown` and `evidence.deliveryUnknown`, are never delivered again, and stop the transaction. Non-web text replacement writes `AXValue`; ambiguous write errors such as `cannotComplete` are `unknown` with `ax_delivery_unknown` and `evidence.deliveryUnknown`, are not retried, and stop the transaction. An accepted write is `worked` only when the readback matches, otherwise `unknown` with `evidence.deliveryUnknown`, not automatically resent in the foreground, and it stops the transaction (#1290). Web text replacement posts `cmd+a` (unless the selection write took) and the text; a readback that does not confirm the text is likewise `unknown` with `evidence.deliveryUnknown`, never `didnt` (#1281). Semantic scrolling searches the target and ancestor chain for AX scroll actions. These paths are described in [Accessibility and AX](./accessibility.mdx).

`secondaryAction` runs one named AX action (e.g. `AXShowMenu`) that the element currently advertises; the bridge validates the name against the `inspect_ui` actions, and the helper re-checks it live. `selectText` writes `AXSelectedTextRange` (UTF-16 units) and reads it back. Both are AX-only: they never fall back to coordinates and stay allowed in strict headless mode. `secondaryAction` reports `worked` only when a value, selection or window change is observed, otherwise `unknown` (an AX `cannotComplete` failure is also `unknown`, and only a dead element is retried); an opened menu appears in `rootDelta`. Both are implemented on macOS only; Linux and Windows fail them with `unsupported_command`.

## Synthesized delivery

Web-backed editable controls and controls without usable AX actions can require synthesized keyboard or pointer events. Background events use [`CGEvent.postToPid(_:)`](https://developer.apple.com/documentation/coregraphics/cgevent/posttopid%28_%3A%29). Foreground delivery activates and raises the target before posting at the [CG event tap](https://developer.apple.com/documentation/coregraphics/cgevent/post%28tap%3A%29).

`paste` writes the text to the general pasteboard, posts `cmd+v`, then restores every item of the previous clipboard, unless something else wrote to the clipboard in the meantime (`performed.clipboardRestored` says which). It is the robust path for input methods that compose per-key typing. Under HID delivery it waits for the target to take focus and checks for a blocked focused app before snapshotting the clipboard, again before publishing the temporary item, and after the layout lookup just before posting `cmd+v`. A refusal before publication leaves the clipboard untouched. `cmd+v` presses the key whose Command-modified output on the active keyboard layout is `v` (macOS resolves Command shortcuts through the layout's Command key map: key 9 on QWERTY, Russian, Greek and "Dvorak - QWERTY Command", another key on plain Dvorak), falling back to key 9, and `paste` fails with `layout_unsupported` only when the layout is unreadable; the lookup runs after the focus checks, inside the temporary clipboard, so that failure restores the clipboard. The temporary item carries the `org.nspasteboard.TransientType`, `AutoGeneratedType` and `ConcealedType` markers so clipboard history managers skip it, and is written current-host-only so Universal Clipboard and Handoff never sync it to other devices. The restore is host-only too, because the original may itself be a host-only secret; an item that had synced is not re-synced. If the helper is killed mid-paste the restore never runs and the pasted text stays on the clipboard. The clipboard is restored once the target's value changed or after a short deadline; a target slower than that can still read the restored clipboard and paste it, so a `paste` that observes no change reports `unknown` (with `performed.pasteDeadlineExpired`) and is never retried automatically.

A `drag` reserves its mouse-up event before sending input. If it cannot create that event, it reports `input_failed` without posting anything. Once the button goes down, the helper posts the reserved release on completion or at the last posted point if interrupted.

These are synthesized events, not physical hardware input. Before foreground coordinate delivery, the helper hit-tests the intended point with AX. An unrelated resolved element produces `occluded_target`; an unavailable or coarse result remains unknown rather than proving visibility.

## Headless policy

`headless: true` is a strict prohibition, not a preference. It maps the transaction to the native `ax_only` policy. The helper fails these actions with `foreground_required` before it posts events or activates the target:

- coordinate delivery: raw `x`/`y` targets, `moveMouse`, `drag`, and press, click or scroll requests whose Accessibility operation is unavailable or fails;
- `typeText`, `paste` and `keypress`, including ref-targeted requests;
- `setText` inside web content, which needs synthesized keyboard input.

The bridge returns that error instead of retrying in the foreground. `ax_only` actions never display the agent cursor overlay.

Without strict headless mode, ref-based work normally starts in the background and can escalate only through checked fallback rules.

## Outcome evidence

Native results distinguish:

- `worked`: observable evidence supports the intended effect;
- `didnt`: checked evidence supports that the intended effect did not occur;
- `unknown`: delivery happened, but available evidence cannot prove the application-level result.

Text writes and text entry can use read-back evidence. When every action of an `act_ui` transaction is a `setText` whose field shows its text in the successor observation, the outcome becomes `worked`, unless the transaction carries an explicit error (`app_blocked`, `input_deadline_expired`, `postcondition_failed`): a field that already held the text proves nothing about a refused delivery. Pointer actions often need value, selection, focused-window, sheet, or root-delta changes; a successfully posted event alone is not universal proof. When the source root disappears after delivery, the result reports `target_closed` with its cause, as described in the [root targeting reference](./root-targeting.mdx#post-action-outcomes).

## Agent cursor overlay

When `cursor_overlay` is enabled, non-headless pointer actions delivered in the background with `postToPid` schedule the noninteractive AppKit/SwiftUI agent cursor at the grounded point. Foreground actions that control the physical cursor don't display the overlay. The overlay ignores mouse events, cannot become key or main, and hides automatically. It is visual only and currently limited to the main display.

For state ownership, batching, and successor observations, use the generated [agent state and action contract](../../agent/contract.mdx). For line-level implementation citations and every current limit, use the [complete macOS implementation reference](./implementation.mdx).

<details className="reference-provenance">
  <summary>source provenance</summary>
  <p>Generated from <a href="https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift"><code>native/macos/bridge.swift</code></a>. The evidence check requires <code>postToPid</code>, <code>cghidEventTap</code>, <code>ax_only</code>, <code>AgentCursor</code>; external API citations remain independently maintained.</p>
</details>


<!-- Preserved from docs/content/docs/reference/platforms/macos/capture.mdx -->

---
title: 'Capture and OCR'
description: 'Screen Recording, Core Graphics pairing, ScreenCaptureKit, fallback capture, and Vision OCR reference.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

macOS image evidence is separate from Accessibility. A target can have a complete AX outline while capture fails, or a valid image while its AX tree is sparse.

## Screen Recording permission

The helper preflights Screen Recording with [`CGPreflightScreenCaptureAccess()`](https://developer.apple.com/documentation/coregraphics/cgpreflightscreencaptureaccess%28%29) and requests it with [`CGRequestScreenCaptureAccess()`](https://developer.apple.com/documentation/coregraphics/cgrequestscreencaptureaccess%28%29). It additionally requires a nonempty [`SCShareableContent`](https://developer.apple.com/documentation/screencapturekit/scshareablecontent) query before reporting capture readiness.

That content query is a project readiness check, not an Apple-defined permission-status API. Passing it does not guarantee that every later window capture will succeed.

## Window identity and pairing

[`CGWindowListCopyWindowInfo`](https://developer.apple.com/documentation/coregraphics/cgwindowlistcopywindowinfo%28_%3A_%3A%29) supplies window IDs, owner PIDs, bounds, layers, titles, onscreen state, and ordering candidates. AX windows do not expose the same project-owned identifier, so the helper pairs AX and Core Graphics windows using title, geometry, onscreen state, and one-to-one assignment.

Pairing metadata reports `exact`, `high`, or `low` confidence. A low-confidence match is useful evidence but is not guaranteed identity. A root with no matching Core Graphics window is unpaired and has no `windowId`.

## ScreenCaptureKit path

For a requested image, the helper:

1. retrieves the matching `SCWindow` from `SCShareableContent`;
2. creates an `SCContentFilter` for that desktop-independent window;
3. disables cursor rendering and ignores single-window shadows;
4. captures one frame with [`SCScreenshotManager.captureImage`](https://developer.apple.com/documentation/screencapturekit/scscreenshotmanager/captureimage%28contentfilter%3Aconfiguration%3Acompletionhandler%3A%29).

`SCScreenshotManager` requires macOS 14, which is why the helper's deployment target is macOS 14 or newer.

Before and after capturing, the helper walks the full AX window. It masks the union of protected rectangles before JPEG encoding and OCR. Every protected node seen in either walk must exist in both walks, remain protected, and retain the same rectangle; otherwise the helper withholds visual output. A changed identity or protected state or geometry withholds visual output with `protected_ax_identity_changed`. An incomplete or unclassifiable walk or unknown protected geometry withholds it with `protected_ax_unconfirmed`. The reply contains the semantic outline but no image or OCR.

Visual observation of an unpaired root fails with `root_not_capturable`; use semantic observation (`image: never`). No other window is captured in its place.

## Fallback capture

If ScreenCaptureKit times out or fails, the helper invokes `/usr/sbin/screencapture -x -o -l <window-id>` and reads an owner-only temporary PNG. This is a fallback implementation detail, not a guarantee that capture will work after a ScreenCaptureKit failure.

## OCR and picture-only nodes

Forced visual observation runs Vision's accurate [`VNRecognizeTextRequest`](https://developer.apple.com/documentation/vision/vnrecognizetextrequest), with language correction disabled. Nonduplicate recognized text boxes are attached to the outline.

OCR-derived nodes are marked `pictureOnly`. They can provide text and geometry evidence, but ref-targeted Accessibility actions are blocked because no corresponding AX element exists. A coordinate action can use visual evidence only when the saved observation includes the required image geometry.

## Failure boundaries

- A successful permission readiness check does not guarantee capture of every window.
- AX capture limits: a secure field present only between the walks cannot be detected. A protected field at the same rectangle in both walks can move away and back during capture, exposing its intermediate pixels. Secure fields AX has not exposed yet are not masked, e.g. a Chromium or Electron tree still building after the first `AXManualAccessibility` toggle on a non-browser app. AX roles and geometry must be accurate.
- Whole-display `desktop_screenshot` / `captureDisplay` performs no secure-field masking.
- Protected, remote, transient, or rapidly closing surfaces may not produce an image.
- AX-to-Core-Graphics pairing can be uncertain, and unpaired roots are never capturable.
- OCR recognizes pixels, not control semantics.
- Outline-only menu roots cannot be coordinate targets without image geometry.

For semantic UI structure, use [Accessibility and AX](./accessibility.mdx). For coordinate delivery and outcome evidence, use [Actions and input delivery](./actions.mdx).

<details className="reference-provenance">
  <summary>source provenance</summary>
  <p>Generated from <a href="https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift"><code>native/macos/bridge.swift</code></a>. The evidence check requires <code>CGPreflightScreenCaptureAccess</code>, <code>SCScreenshotManager.captureImage</code>, <code>VNRecognizeTextRequest</code>; external API citations remain independently maintained.</p>
</details>


<!-- Preserved from docs/content/docs/reference/platforms/macos/implementation.mdx -->

---
title: 'macOS implementation reference'
description: 'Source-backed macOS requirements, APIs, permissions, capture, actions, and current limits.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

This page describes the current macOS implementation, not an intended design. Apple links establish the platform API semantics; source links establish what this project actually does.

For focused lookup, use [Accessibility and AX](./accessibility.mdx), [Capture and OCR](./capture.mdx), [Actions and input delivery](./actions.mdx), or [Root targeting](./root-targeting.mdx). This complete page remains the source-backed inventory of requirements, helper behavior, and current limits.

## Support boundary

The helper requires macOS 14 or newer because it is compiled with a `14.0` deployment target and uses `SCScreenshotManager`, which Apple introduced in macOS 14 ([Apple: `SCScreenshotManager`](https://developer.apple.com/documentation/screencapturekit/scscreenshotmanager), [setup-helper.mjs](https://github.com/injaneity/pi-computer-use/blob/main/scripts/setup-helper.mjs#L46), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L3177)). Builds target Apple silicon and Intel (`arm64` and `x86_64`) ([setup-helper.mjs](https://github.com/injaneity/pi-computer-use/blob/main/scripts/setup-helper.mjs#L42)).

The normal runtime uses the per-user `~/Applications/pi-computer-use.app`; existing writable system-wide installs remain at `/Applications/pi-computer-use.app`, and `PI_COMPUTER_USE_HELPER_APP_PATH` selects an explicit location ([helper-path.mjs](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/macos/helper-path.mjs#L15)). The bundle identifier is `com.injaneity.pi-computer-use`, and the daemon listens on a Unix-domain socket below `~/Library/Caches/pi-computer-use/`. The TypeScript client launches the resolved app with `open -n -g <app> --args serve …` and communicates with its daemon over that socket ([helper.ts](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/macos/helper.ts#L19), [helper.ts](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/macos/helper.ts#L169)). The app is an `LSUIElement`, so it is packaged as an agent-style app rather than a normal Dock app ([setup-helper.mjs](https://github.com/injaneity/pi-computer-use/blob/main/scripts/setup-helper.mjs#L405)).

## Permissions

Two grants are required for the complete feature set:

- Accessibility is checked with `AXIsProcessTrusted()` and requested with `AXIsProcessTrustedWithOptions(_:)` ([Apple: `AXIsProcessTrusted`](https://developer.apple.com/documentation/applicationservices/1460720-axisprocesstrusted), [Apple: `AXIsProcessTrustedWithOptions`](https://developer.apple.com/documentation/applicationservices/1459186-axisprocesstrustedwithoptions), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L872)). It enables Accessibility API observation and actions.
- Screen Recording is preflighted and requested with `CGPreflightScreenCaptureAccess()` and `CGRequestScreenCaptureAccess()` ([Apple: preflight](https://developer.apple.com/documentation/coregraphics/cgpreflightscreencaptureaccess%28%29), [Apple: request](https://developer.apple.com/documentation/coregraphics/cgrequestscreencaptureaccess%28%29), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L872)). It enables window image capture.

Both `checkPermissions` and `registerPermissions` report the preflight grant as `screenRecording` and capture readiness as `screenRecordingCapturable`. Capture readiness additionally requires nonempty display content through `SCShareableContent`. Apple documents that API as retrieving matching displays, apps, and windows; the project uses it as an additional readiness check, not as an Apple-defined permission-status API ([Apple: `getExcludingDesktopWindows`](https://developer.apple.com/documentation/screencapturekit/scshareablecontent/getexcludingdesktopwindows%28_%3Aonscreenwindowsonly%3Acompletionhandler%3A%29), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L812)).

Setup invokes the request APIs before opening the relevant System Settings pane, then restarts the helper after the user chooses recheck ([permissions.ts](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/macos/permissions.ts#L82), [permissions.ts](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/macos/permissions.ts#L136)). The helper reports `source.attribution: helper-app` only when its executable path is inside the installed bundle and its parent PID is 1; every other launch reports `caller` ([bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L836)). This is a project launch diagnostic, not an Apple API statement about grant ownership.

The documentation does not promise a particular pane label, automatic listing behavior, or grant persistence across re-signing because those details are not stable API contracts.

## Root discovery

Discovery combines three sources:

1. `NSWorkspace.runningApplications` supplies running-process identity and frontmost state ([Apple: `runningApplications`](https://developer.apple.com/documentation/appkit/nsworkspace/runningapplications), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L951)).
2. `AXUIElementCreateApplication` plus Accessibility window attributes supplies controllable windows, roles, state, and element trees. An empty `AXWindows` list falls back to `AXMainWindow` and `AXFocusedWindow` ([Apple: `AXUIElement`](https://developer.apple.com/documentation/applicationservices/axuielement), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L1260)).
3. `CGWindowListCopyWindowInfo` supplies session window IDs, bounds, layers, owner PIDs, titles, onscreen state, and ordering candidates ([Apple: `CGWindowListCopyWindowInfo`](https://developer.apple.com/documentation/coregraphics/cgwindowlistcopywindowinfo%28_%3A_%3A%29), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L2936)).

Single-window lookups call `CGWindowListCreateDescriptionFromArray(_:)` for the requested window ID first and fall back to an all-window `CGWindowListCopyWindowInfo` query when that returns no match ([Apple: `CGWindowListCreateDescriptionFromArray`](https://developer.apple.com/documentation/coregraphics/cgwindowlistcreatedescriptionfromarray%28_%3A%29), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L3317)).

Accessibility windows and Core Graphics windows do not share one project-owned identifier, so the helper pairs them heuristically using title, frame geometry, onscreen state, and one-to-one assignment. The returned metadata exposes `exact`, `high`, or `low` pairing confidence instead of presenting every match as certain ([bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L3080)). Roots without a match are unpaired and omit `windowId`; the [root targeting reference](./root-targeting.mdx) defines how they are addressed. A failed title or frame read adds nothing to a pairing score, so it can neither pair a window nor cost it its match. A sheet carries a `windowId` only when it pairs with a CG window no window took, never its window's; and since one helper process never gives two roots one native ref, the client re-identifies a saved root by `windowId` only when the listed root's native ref is from another helper process, never in place of a different ref from the same one, and only as the same kind of root: a saved sheet never re-identifies as a window, nor a saved window as a sheet (a target restored from a session file carries no kind and keeps the `windowId` alone). `rootDelta` keys a paired root by its `windowId` and an unpaired one by kind, role, title and frame; a root whose pairing or identity reads failed, whose key another root shares, or whose CG window claim is not exclusive (it scores 0 or more for, or failed to read for, more than one CG window, or another root claims one of them), is excluded from that comparison and makes the listing incomplete, but it is not removed from discovery: it still resolves as a positive match.

Windows, sheets, dialogs, popovers, and open menus can become roots. Menus are identified by the Accessibility `AXMenu` role and Core Graphics popup-menu window level; a menu with no matching Accessibility element remains an outline-only, `pictureOnly` root ([bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L1232), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L3004)).

## Observation and capture

A look walks the target Accessibility subtree breadth-first and reads roles, subroles, identifiers, titles, descriptions, values, frames, focus, actions, and settable attributes. The walk stops at 2,000 nodes, 20 seconds after the root node was built, or 25 seconds after the look started (the client gives up at 33), whichever comes first, and marks incomplete ancestors, and nodes whose `AXChildren` read failed, as `truncated` ([`LookOutlineWorld.build` in bridge.swift](https://github.com/nredd/pi-harness/blob/main/packages/computer-use/native/macos/src/bridge.swift)).

When an image is requested, the helper:

1. retrieves the matching `SCWindow` from `SCShareableContent`;
2. builds an `SCContentFilter` for that desktop-independent window;
3. sets `showsCursor = false` and `ignoreShadowsSingleWindow = true`;
4. captures one frame with `SCScreenshotManager.captureImage` ([Apple: capture one image](https://developer.apple.com/documentation/screencapturekit/scscreenshotmanager/captureimage%28contentfilter%3Aconfiguration%3Acompletionhandler%3A%29), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L3202)).

If ScreenCaptureKit times out or fails, the helper tries `/usr/sbin/screencapture -x -o -l <window-id>` and reads the temporary PNG with owner-only file permissions ([bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L3277)). The fallback is an implementation detail, not a guarantee that capture succeeds when ScreenCaptureKit fails. Unpaired roots fail visual observation with `root_not_capturable` instead of capturing another window ([bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L1367)).

Forced visual text recognition uses Vision's accurate `VNRecognizeTextRequest`, disables language correction, and attaches nonduplicate text boxes to the Accessibility outline. Apple defines that request as finding and recognizing text in an image ([Apple: `VNRecognizeTextRequest`](https://developer.apple.com/documentation/vision/vnrecognizetextrequest), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L1637)). OCR-only nodes are marked `pictureOnly` and cannot receive ref-targeted Accessibility actions.

## Actions and delivery

The helper prefers Accessibility operations where the target exposes them:

- press and eligible click actions use `AXUIElementPerformAction` with `AXPress` ([Apple: `AXUIElementPerformAction`](https://developer.apple.com/documentation/applicationservices/1462091-axuielementperformaction), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L2079));
- `setText` writes `AXValue` and reads it back ([Apple: `AXUIElementSetAttributeValue`](https://developer.apple.com/documentation/applicationservices/1460434-axuielementsetattributevalue), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L2093));
- semantic scrolling walks the target and its ancestors looking for supported Accessibility scroll actions ([bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L2467)).

Web-backed editable controls and controls without a usable Accessibility action can require synthesized keyboard or pointer events. Background event delivery uses `CGEvent.postToPid(_:)`; foreground delivery activates and raises the target, then posts the synthesized event at `.cghidEventTap` ([Apple: `postToPid`](https://developer.apple.com/documentation/coregraphics/cgevent/posttopid%28_%3A%29), [Apple: `post(tap:)`](https://developer.apple.com/documentation/coregraphics/cgevent/post%28tap%3A%29), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L3362)). These are synthesized events; this documentation does not describe them as physical hardware input.

`headless: true` maps every native action to the `ax_only` policy. The helper rejects coordinate delivery, `typeText`, `keypress`, and web text replacement with `foreground_required` before posting synthesized events, and the bridge does not escalate that error ([bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L1922)). Without strict headless mode, ref-based actions normally start with background delivery; coordinate clicks and focus-dependent steps can start in foreground, while checked keyboard failures and explicit `foreground_required` errors can escalate there ([bridge.ts](https://github.com/injaneity/pi-computer-use/blob/main/src/bridge.ts#L1185), [bridge.ts](https://github.com/injaneity/pi-computer-use/blob/main/src/bridge.ts#L1208)).

Before foreground coordinate delivery, the helper uses `AXUIElementCopyElementAtPosition` to check whether the point resolves to the intended element or a related ancestor or descendant. An unrelated resolved element produces `occluded_target`; an unavailable or coarse hit test produces an unknown preflight rather than proof of visibility ([bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L2021), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L2440)).

Action results distinguish `worked`, `didnt`, and `unknown`. A successful API call or posted event is not universally treated as proof of application-level effect: value writes and text entry get read-back evidence, while pointer actions can remain unknown unless value, selection, focused-window, or sheet state changes ([bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L2079), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L2197)).

## Agent cursor overlay

When `cursor_overlay` is enabled, non-headless pointer-oriented actions delivered in the background with `postToPid` schedule the AppKit/SwiftUI `AgentCursor` overlay at the grounded point; foreground actions that control the physical cursor and `ax_only` actions don't display it ([bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L1982)). The overlay ignores mouse events, cannot become key or main, and hides after eight seconds ([Apple: `ignoresMouseEvents`](https://developer.apple.com/documentation/appkit/nswindow/ignoresmouseevents), [agent_cursor.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/agent_cursor.swift#L6)). It is visual only; action delivery remains in `bridge.swift`.

The current overlay is main-display-only because its frame is created from `NSScreen.main`. The helper excludes its own process from app discovery, but the overlay is not a supported target ([agent_cursor.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/agent_cursor.swift#L61), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L951)).

## Activity glow

`activity_glow` defaults to `false`. When it is enabled and `headless` is `false`, the extension sends `setActivityGlow` over a persistent helper connection when a computer-use tool starts and clears it when the agent run ends ([computer-use.ts](https://github.com/injaneity/pi-computer-use/blob/main/extensions/computer-use.ts#L207)). The helper's `ActivityGlowController` tracks active connections and shows the glow while any is active; a closed connection removes its state ([bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L485), [bridge.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift#L634), [activity_glow.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/activity_glow.swift#L74)). It creates one borderless window per `NSScreen`, rebuilt when screen parameters change. Each window ignores mouse events, is excluded from Accessibility, and sits at the screen-saver level ([activity_glow.swift](https://github.com/injaneity/pi-computer-use/blob/main/native/macos/activity_glow.swift#L130)).

## Current limits

- Accessibility completeness and supported actions depend on what the target app exposes; sparse or web-backed trees can require image evidence or foreground event delivery.
- Accessibility-to-Core-Graphics window pairing is heuristic, and callers must treat low-confidence pairing accordingly. Unpaired roots support semantic observation only.
- Raw coordinate targets require an image-bearing look; outline-only menu roots cannot be coordinate targets.
- ScreenCaptureKit readiness, capture, and the command-line screenshot fallback are separate checks, so one successful check does not guarantee every later window capture.
- The visual agent cursor only covers the main display.
- Strict headless mode rejects actions that need synthesized pointer or keyboard input, including every `typeText` and `keypress`.
- On Linux X11, a stalled X server can strand a press: a request stuck on its reply cannot release it. The helper exits 3 after 300 ms naming the registered press (0 when nothing is owed or registered and no journal problem remains), plus at most 200 ms to flush replies already queued (best effort: a blocked stdout is not waited out), inside the 750 ms SIGKILL grace; a compile-time assertion keeps both limits under the grace, and unit tests on a paused clock pin that exit wait's duration and its flush against a scripted stdout, so a timed wait added there fails them. The process test is a regression guard with a loose (4 s slack) wall-clock bound: in the `testing` build it makes the stdout writer hold every reply until that exit wait starts its flush, so it fails if the stuck path stops flushing, and it asserts exactly one `cancelled` reply, but its clock does not pin the waits; a delay added outside the exit wait, e.g. in the request loop, is caught only by that bound, and `tests/linux-kill-grace.test.ts` asserts the helper's `KILL_GRACE` equals `HELPER_TERMINATE_GRACE_MS` (#1342). Blocking X11 work (XTEST posts, capture, `focusWindow`, the `diagnostics` X11 probe) runs on Tokio's blocking pool, not the request workers, so that deadline, signals and stdin EOF still run with every request stuck on the X server, and a further request waiting for a worker is answered `cancelled` (#1261); at most eight requests run, so at most eight such threads stay stuck, plus the one X11 listing thread. The process test stands in for stuck X11 observation with a sleeping blocking call; no live X server run. Every request carries the client's deadline (protocol `11`), 250 ms before the client's own timeout (which must be 0 to 2147483647 ms, the longest Node timer; the client refuses any other before writing), as an absolute wall-clock `deadlineMs`, as the `budgetMs` left when it was written and, from a client on Linux, as `deadlineMonoMs` on `CLOCK_MONOTONIC` (what Node's `process.hrtime` and the helper both read). The helper takes the earliest: `deadlineMs` against its wall clock, `budgetMs` from the moment it read the line, `deadlineMonoMs` against its `CLOCK_MONOTONIC`; a request without `deadlineMs` and `budgetMs` is `invalid_request`. With `deadlineMonoMs` neither a wall-clock step nor time in the pipe moves the deadline later. Without it (another clock domain, an older or non-Node client) it is late only when both go wrong: a wall clock stepped back after the write and time in the pipe make it late by the smaller of the two, so past the client's own timeout only when both exceed the 250 ms margin. A `deadlineMonoMs` from a different clock can only make it earlier, refusing early. Past it the helper starts no action, batch, focus or browser launch and submits no XTEST press or motion, no `_NET_ACTIVE_WINDOW` activation and no AT-SPI `DoAction` or `SetTextContents`: it checks after the action lock, after each blocking target, point and key-state read, after the activation's own preparation, and after the AT-SPI proxy setup and the `NActions`/`GetName` reads, right before each submission, and refuses with `input_deadline_expired`. Releases are exempt: a key or button this request pressed is still released, and owed releases from earlier requests are still settled. Not covered: a post, activation or AT-SPI call already sent when the deadline passes still completes (the margin covers ordinary pipe and post latency, not an X server or provider that stalls inside the call itself), and the wait for the window manager after an activation is not rechecked (#1341). The process test drives the testing sink: a press whose post outlasts its deadline, scripted and on the real clock, is followed only by its release.

<details className="reference-provenance">
  <summary>source provenance</summary>
  <p>Generated from <a href="https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift"><code>native/macos/bridge.swift</code></a>. The evidence check requires <code>CGWindowListCopyWindowInfo</code>, <code>SCScreenshotManager.captureImage</code>, <code>AXUIElementSetAttributeValue</code>, <code>/usr/sbin/screencapture</code>; external API citations remain independently maintained.</p>
</details>


<!-- Preserved from docs/content/docs/reference/platforms/macos/index.mdx -->

---
title: 'macOS reference'
description: 'Routing map for macOS Accessibility, capture, input delivery, and complete implementation details.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

The macOS backend is split between [`src/platform/macos/`](https://github.com/injaneity/pi-computer-use/tree/main/src/platform/macos) and [`native/macos/`](https://github.com/injaneity/pi-computer-use/tree/main/native/macos).

| Question | Reference | Primary source |
|---|---|---|
| AX trust, roles, trees, attributes, actions, or sparse outlines | [Accessibility and AX](./accessibility.mdx) | `native/macos/src/bridge.swift` |
| Screen Recording, window images, pairing, or OCR | [Capture and OCR](./capture.mdx) | `native/macos/src/bridge.swift` |
| clicks, typing, scrolling, headless policy, or evidence | [Actions and input delivery](./actions.mdx) | `src/bridge.ts`, `native/macos/src/bridge.swift` |
| root targets, unpaired roots, modality, or post-action outcomes | [Root targeting](./root-targeting.mdx) | `src/platform/macos/backend.ts`, `native/macos/src/bridge.swift` |
| support boundary, helper behavior, and all limits | [Complete implementation reference](./implementation.mdx) | macOS adapter, helper, and setup sources |


<!-- Preserved from docs/content/docs/reference/platforms/macos/root-targeting.mdx -->

---
title: 'Root targeting'
description: 'macOS root target shape, unpaired roots, capture, modality, post-action outcomes, and ref lifecycle.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

These are the target, capture, modality, and post-action contracts the macOS path guarantees.

## Target contract

- A root target is `{ pid, windowId?, rootRef?, windowRef? }`. `windowId` is present only when positive. An unpaired root (no matching CG window) has no `windowId`, never `0`.
- `rootRef` and `windowRef` are the same native ref. Every macOS helper call (`look`, `focusWindow`, `axWaitFor`) goes through `normalizeTarget()` in [`src/platform/macos/backend.ts`](https://github.com/injaneity/pi-computer-use/blob/main/src/platform/macos/backend.ts), which sends only `windowRef`.
- For root targeting, the helper treats only a missing or null `windowId` as absent. All five request sites (`setWindowFrame`, `focusedElement`, `focusWindow`, `look`, `axWaitFor`) return `invalid_args` for a supplied ID that is not a positive unsigned 32-bit integer. The PID is validated first, so a request with both an invalid PID and an invalid ID reports `pid must be a positive 32-bit integer`. A `windowRef` that no longer resolves fails; it never falls back to the app's first window.
- Looks remember their `windowRef`, so `act` resolves the root by ref for unpaired roots.

## Capture

- Paired root: semantic and visual observation work.
- Unpaired root: semantic works. Visual fails with `root_not_capturable`; use `image: never`. No other window is ever captured in its place.

## Modality

`isModal` is true for: a sheet child, role `AXSheet`, or `AXModal == true`. When the app does not report `AXModal` at all, a dialog-like role/subrole still counts. An explicit `AXModal == false` wins: Fusion's BROWSER sidebar (subrole `AXDialog`, `AXModal=0`) is nonmodal.

`act_ui` no longer redirects to a foreground modal. Actions and the successor capture stay on the root the state belongs to; a modal that appears afterwards shows up in `rootDelta` as `appeared`. `observe_ui` without a root may still prefer a confirmed foreground modal.

## Post-action outcomes

Terminal `act_ui` results say the action was delivered, or say its delivery is unknown when the settled outcome is `unknown` without a stop (and not to replay it). A stopped transaction (`stoppedAt`, a keyboard stop or a timed-out or otherwise indeterminate action) is never called delivered, in a terminal or a successor result: its first line names the stopped action, its refusal or error code (`unknown` unless a plain identifier) and any actions that ran before it, the root observation follows on its own line, and the replay decision comes once. Only a first action refused with a code or `0` posted units says nothing was posted and a retry is safe; every other stop says not to replay the transaction (#1281). The result is also:

- `target_closed`, `cause: replaced`, `successors: [...]`: source root gone and new roots of the same pid appeared. The text names each successor with its `@r` ref and asks for `observe_ui` on it.
- `target_closed`, `cause: closed`: source root gone, nothing replaced it.
- `post_action_observation_failed` with code `root_stale`: root still listed or unknown but the ref no longer resolves. Rediscover with `find_roots`.
- The identity probe proves `target_closed` only from a complete listing: it asks for an authoritative
  listing, and a probe that fails leaves the outcome `post_action_observation_failed`, even after an
  empty listing. The Linux helper fails a PID-scoped listing that timed out. Every macOS `listRoots`
  reply carries `complete`, false when the `AXWindows` list, sheet sources (`AXSheets`, children and
  their roles) or a skipped window's size could not be read, or the list exceeds 128 windows, unless the
  process has exited. A failed size read is retried once unless the window's paired CG bounds already
  admit it, and the window is filtered on the retry's value. A partial listing still resolves the roots
  it names, e.g. an observed root among an app's first 128 windows, but a saved root only by its verified
  identity (native ref or window id), never by title or rank: `observe_ui` and `wait_for` fail with
  `inventory_incomplete` for a saved root the listing omits instead of binding a same-title window, and
  `observe_ui` without a root does the same for an omitted frontmost window. The macOS client fails an
  authoritative listing without `complete: true` with `inventory_incomplete` too, including a reply from
  an older external helper that has no `complete` field, and reads such a reply as partial.
  Native macOS `rootDelta` likewise reports `closed` only against a complete listing, and `appeared` or
  `focused` only after one. It matches a root across listings by its CG window id, or without one by
  kind, role, title and frame. A root whose key may differ from one listing to the next is left out of
  that comparison and makes its listing incomplete, so it never shows up as `closed` plus a new
  `appeared` root (#1287): one whose CG pairing read its title or frame unsuccessfully (a later
  successful read does not vouch for that pairing), and an unpaired one whose title, role, subrole,
  position or size read failed (a sheet without its own title takes its window's, read or not). Apart
  from that, a key two roots share is ambiguous: both are left out the same way, whether two unpaired
  roots read alike or two roots carry one CG window id. One rule keeps the pairing heuristic itself from
  deciding the comparison: a root claims a CG window when it scores 0 or more for it, or when its own
  pairing read failed (an unread title or frame could score anything), and a root is keyed by its CG
  window id only when it claims exactly one that no other root claims. Every claimant of a CG window two
  roots claim is left out, e.g. two sheets of equal geometry, or a window beside one whose pairing read
  failed, so neither the listing order nor an unread competitor can move an identity. Same-app windows
  stacked within a few points of each other can therefore report no `closed` or `appeared` change at
  all. Discovery and target resolution still list every such root. `focused` compares only read focus. The native helper
  payload carries a window's `isFocused`, `isMain` and `isMinimized` only when the AX reply is a
  `CFBoolean`; a failed, absent or non-boolean (e.g. numeric `0`) reply leaves the field out, never
  `false`, and an unpaired window whose minimized read was left out omits `isOnscreen` too. A sheet's
  `isMain` and `isMinimized` are constant `false`, not reads, and its `isFocused` is its window's read
  focus, as before: the native helper derives a sheet's flags unchanged, and selection, `find_roots`
  details and ref records show a sheet with its window's focus, not its own (unknown, not `false`, when
  that focus was unread). Only `rootDelta` uses a sheet's own `AXFocused`, kept apart as `ownFocus`. A root
  present in both listings reports `focused` only when its own focus read `false` before and `true`
  after (a window's `isFocused`, a sheet's `ownFocus`); unread focus on either side reports none
  (#1303), so a failed read can hide a real focus change but never invents one. A root new since a
  complete listing whose own focus reads `true` reports both `appeared` and `focused`. A popup menu's
  `isFocused` is stamped `true`, never read, so a new menu reports only `appeared`. The macOS TS client keeps an omitted or non-boolean flag `undefined` through `listRoots`, `find_roots` details
  (left out of the stored result) and restored ref records (#1314): ranking gives the not-minimized bonus only for an
  explicit boolean `false` and the focused, main and onscreen bonuses only for an explicit boolean `true` (a menu's
  stamped focus and a sheet's inherited focus count), `find_roots` orders a root by focus only when it is an explicit
  `true`, and a modal takes over the target only when it is explicitly onscreen, not explicitly minimized and in front
  by explicit focus or z-order. An unknown minimized state alone never costs such a modal the takeover. Every Windows `listRoots` reply likewise carries `complete`, and the Windows TS client applies the same partial-listing and `authoritative` `inventory_incomplete` rules as macOS.

## Ref lifecycle

Native refs live in the helper's `refStore` and are only valid while the helper process and the AX element live. Refs from earlier sessions, pids and state ids are stale: rediscover with `find_roots`.

## Tests

`npm run test:macos-target`, `test:macos-native` (links the real production Swift sources with a headless test entry), `test:act-outcomes`.

<details className="reference-provenance">
  <summary>source provenance</summary>
  <p>Generated from <a href="https://github.com/injaneity/pi-computer-use/blob/main/native/macos/bridge.swift"><code>native/macos/bridge.swift</code></a>. The evidence check requires <code>root_not_capturable</code>, <code>classifyModal</code>, <code>AXModal</code>, <code>refStore</code>; external API citations remain independently maintained.</p>
</details>


<!-- Preserved from docs/content/docs/reference/platforms/windows.mdx -->

---
title: 'Windows bridge reference'
description: 'Windows backend contract, UIA behavior, refs, actions, deltas, protocol, and constraints.'
---

{/* This file is generated by scripts/docs-generators/generate-source-references.mjs. Do not edit it directly. */}

`windows-bridge.exe` is the native helper for the root-forest Windows backend. It is spawned by the TypeScript helper client and speaks stdin/stdout JSON-lines protocol version **7**.

## Backend contract

The TypeScript Windows backend is intentionally stateless. It forwards root-forest seam calls to the Rust helper:

- `listRoots({ pid? })`: cheap HWND metadata only, plus `instanceUnavailable` when the window could not be bound to a verifiable instance, `notDrawn` (`"cloaked"` or `"zero_area"`, else `null`) when it puts nothing on screen, and `complete` indicating whether every visible window (or PID-scoped window) could be enumerated and read completely. `rootRef` is issued per HWND and instance tag. Roots do not fabricate pairing or sheet counts; HWND/class/style diagnostics live under `metadata` when useful.
- `look`: atomic observe result with `lookId`, outline, window payload (`rootRef`, `kind`, frame, scale), and optional image. Menu/outline-only roots omit `image`; coordinate acts against those roots fail with `coordinate_unavailable_for_root`.
- `act`: forwards the typed `PlatformActRequest` whole. The helper validates `lookId`, resolves refs from helper-owned look state, applies policy, executes, and returns honest outcome/evidence plus `performed.deltaSource` and shallow `rootDelta`.
- `uiaReadText` / `uiaWaitFor`: helper-side live UIA reads/polls. No TypeScript screenshot polling or module-level element state is used.

## Root metadata

Windows roots are top-level HWNDs:

- `#32768` class => `kind: "menu"`
- `#32770` class, or a window with an owner and `WS_EX_DLGMODALFRAME` => `kind: "dialog"`
- other windows with an owner => `kind: "popover"`
- other HWNDs => `kind: "window"`

The helper declares per-monitor-v2 DPI awareness at startup and reports `scaleFactor = GetDpiForWindow(hwnd) / 96`.

## Refs, actions, and deltas

Observed `@e` refs store UIA RuntimeId and AutomationId metadata. RuntimeId is authoritative; a reused AutomationId cannot revive a removed element. Ref-targeted actions resolve a live `IUIAutomationElement` first:

- `press`/`click`: `InvokePattern`, then `TogglePattern`, then `SelectionItemPattern`, then `ExpandCollapsePattern`, then LegacyIAccessible default action; successful pattern grounding reports `grounding: "description"`, `delivery: "ax"`. Coordinate fallback is blocked by `ax_only` and preflights occlusion with `ElementFromPoint`.
- `setText`: `ValuePattern.SetValue`, then `CurrentValue` read-back for nonpassword targets. Exact read-back is `worked`; a different value is `didnt` with the observed `evidence.value`, not a claim that nothing changed. Password writes return `unknown` without read-back or value evidence. A failed mutating/read-back API is uncertain and never replayed.
- `scroll`: `ScrollPattern` where exposed; wheel fallback is raw input and policy-gated.
- `typeText`, `keypress`, `drag`, `moveMouse`, and coordinate targets remain raw input and report `unknown` unless verified.

`readText` resolves the live element and reads TextPattern → ValuePattern → CurrentName. `waitFor` polls the live UIA subtree at about 150ms intervals and reports `complete: true` only when a `gone` walk finished without truncation or unread nodes (or `complete: false, incomplete: true` on an undecided timeout). Both require the admitted `pid` and `windowId`, and `waitFor` without `lookId` also requires the exact `rootRef`; each read and poll checks that the HWND is still the window instance that ref or the owning look was issued for (PID, process creation time and instance tag) before acquiring the UIA root, after acquiring it and after the walk, and returns `root_stale` otherwise.

Discovery uses a selected-subtree UIA event registration and a bounded raw-view walk (at most 200 nodes and 64 levels within a 1.5-second traversal budget), never provider-side `FindAll(Subtree)` or a global screen-reader setting change. UIA connections/transactions have 500-ms limits. Foreground `look` passes the admitted `WindowInstance` into `capture::screenshot` and `window::request_foreground` (`foreground_transition`), rechecking the instance before and after every restore/raise, transfer, hint, retry, and UIA read. A restore or raise posts no input, so failures after it are plain refusals unless the Alt hint was posted (`outcome_uncertain`, `reply_lost` in TypeScript). Coordinate fallback (`main.rs` `coordinate_fallback`) derives its points from a live UIA snapshot of the target, checks `ensure_point_owned` and `uia::occlusion_ok` (resampling `WindowInstance` after `ElementFromPoint` and `RuntimeId` hit-testing), revalidates before input, clears `resolvedPoint` after `focus_for_input` on keyboard/text actions, and binds `input::with_target` (`InputPolicy`) to `(HWND, WindowInstance)` so `input::post_input_on_sink` resamples `WindowInstance` directly before every `SetCursorPos`/`SendInput` post while unblocked cleanup releases (`MouseUp`, reverse `KeyUp`, `UnicodeUp`) remain guaranteed. Unit tests in `window::unit_tests`, `input::tests`, `main::tests`, and `tests/guard_tests.rs` cover these transition, resampling, cleanup, and fallback paths headlessly; Win32 handle/UIA/GDI/SendInput APIs themselves remain compile-checked off Windows and covered on Windows runners. A readable fixture label does not establish screen-reader-dependent discovery: the scoped event registration and bounded walk exist in source, but no rich-app run shows they surface labels that need a screen reader.

Open evidence (#983): no native wrong-desktop, wrong-session or integrity refusal evidence; no production post-activation freshness, stale-frame, DPI-scaled or negative-origin acceptance; no two-session input queueing evidence; no Windows run at this source or Windows ARM64/WSL2 desktop acceptance.

Window/session/desktop and mandatory-integrity checks precede mutation. Every single action delivery, including semantic UIA admission, takes a session-local named Win32 mutex, as do complete foreground batches. A five-second wait or abandoned owner refuses without replay. This kernel lease is not the WSL transport's persistent uncertain-delivery fence. Diagnostics advertise `fail-closed-live-target-v1`, `request-deadline-v1`, `read-only-session-diagnostics-v1`, and `effect-time-blocklist-v1`; protocol `7` (window-instance-bound roots, looks, owner-bound `uiaReadText`/`uiaWaitFor`, and `isPassword` protected-node outline signaling) and architecture `1`.

Root deltas are baselined at act time. The helper polls a cheap top-level HWND signature for early settle (`deltaSource: "win-poll"`), then takes short catch-up snapshots before returning the final full before/after diff. If no change is seen before the cap, it returns the full snapshot timeout path (`"snapshot"`).

## Protocol

Request envelope (`budgetMs` is the time left until the helper's deadline, required on requests that can post or write; see "Windows native helper safety"):

```json
{ "protocolVersion": 7, "id": "req_1", "cmd": "listRoots", "args": {} }
```

Response envelope:

```json
{ "protocolVersion": 7, "id": "req_1", "ok": true, "result": { } }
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

<details className="reference-provenance">
  <summary>source provenance</summary>
  <p>Generated from <a href="https://github.com/injaneity/pi-computer-use/blob/main/native/windows/bridge-rs/src/lib.rs"><code>native/windows/bridge-rs/src/lib.rs</code></a>. The evidence check requires <code>protocol</code>, <code>uia</code>, <code>capture</code>, <code>input</code>; external API citations remain independently maintained.</p>
</details>


<!-- Preserved from docs/content/docs/tutorials/getting-started.mdx -->

---
title: 'Get started with pi-computer-use'
description: 'Install the extension and complete a first checked desktop action.'
---

This tutorial installs the extension, verifies platform setup, and completes a first observation-and-action loop.

## 1. Install the extension

```bash
pi install npm:@nredd/pi-computer-use
```

Start Pi after installation. On macOS 14 or newer, the helper is installed per user by default; grant Accessibility and Screen Recording to `~/Applications/pi-computer-use.app` (existing writable system-wide installs remain at `/Applications/pi-computer-use.app`), then choose Recheck. The [macOS reference](../reference/platforms/macos/accessibility.mdx#trust-and-permission) documents the exact checks. Windows native sources remain in the repository, but Windows helpers and crate sources are not packed in this owned release; Windows runtime acceptance is NOT RUN. On Linux, run Pi inside the target user's graphical session with a working AT-SPI2 accessibility bus; the [Linux guide](../how-to-guides/linux.mdx) lists what X11 and Wayland support.

## 2. Check the active configuration

Run this command inside Pi:

```text
/computer-use
```

The response shows whether browser access, strict background execution, the macOS agent cursor, and the macOS activity glow are enabled, along with the source of each configuration file.

## 3. Ask the agent to inspect an app

Open a simple desktop app such as Calculator or TextEdit, then ask Pi:

```text
find the app's window, inspect its visible controls, and tell me what you can act on. don't change anything yet.
```

The agent first calls `find_roots`, then `observe_ui`. The observation returns a `stateId` and element refs such as `@e12`; those refs belong to that immutable state.

## 4. Ask for one checked action

Give the agent a small action with an observable result, for example:

```text
click the 7 button and verify that the display shows 7.
```

The agent acts from the observed `stateId` and attaches the expected result to `act_ui`. A successful action returns the next state, often as a compact diff. The agent should use that returned state directly rather than immediately observing again.

You now have a working desktop loop. Use the generated [agent state and action contract](../reference/agent/contract.mdx) for state, batching, browser, and fallback behavior, or the generated [tool schema reference](../reference/agent/tools.mdx) for exact parameters.


<!-- Preserved from docs/content/docs/tutorials/index.mdx -->

---
title: 'Overview'
description: 'Learn pi-computer-use through one guided end-to-end path.'
---

Tutorials teach by doing. Start here if the extension is not installed or you have not completed a checked desktop action.

- [Get started with pi-computer-use](./getting-started.mdx) — install the extension, verify setup, observe an app, and perform one checked action.

Once the first loop works, use [how-to guides](/how-to-guides) for a specific problem or [reference](/reference) for exact contracts.


<!-- Preserved from scripts/docs-generators/README.md -->

# Documentation generators

Every reader-facing reference page is generated so reference ownership stays with the code and repository structures it describes.

```bash
npm run docs:generate  # rewrite generated files
npm run docs:check     # fail on output, source-block, citation, or evidence drift
```

## Tool schemas

`generate-tool-reference.mjs` runs under `tsx`, calls the default export of `extensions/computer-use.ts` with a recording extension API, and renders the TypeBox schemas of every registered tool. It emits exact descriptions, agent guidance, parameters, required fields, constraints, and action variants without starting a Pi session or native helper.

## Source-owned behavioral references

`generate-source-references.mjs` extracts Markdown blocks delimited by:

```text
PI_DOCS_REFERENCE_BEGIN <page-key>
...
PI_DOCS_REFERENCE_END
```

The block lives in the source file that owns the behavior. `reference-evidence.json` independently maps each output to that source file, lists symbols that must still exist, and can require authored citation URLs. Generation fails when a block, source file, evidence symbol, or required citation disappears. External API citations remain explicitly maintained inside the source-owned block; the generator validates but does not invent them.

The same generator substitutes configuration defaults directly from `DEFAULT_CONFIG`, derives reference indexes and navigation metadata from its page map, and derives the codebase inventory from the repository tree and `package.json`.

## Ownership rules

- Never edit `docs/content/docs/reference/**/*.mdx` directly.
- Put exact interface and implementation behavior in a source-owned reference block.
- Put evidence symbols and source ownership in `reference-evidence.json`.
- Put conceptual rationale in `docs/content/docs/explanation/`.
- Put procedures in tutorials or how-to guides.
- Run generation and commit both source and generated output.


<!-- Preserved release template -->

<short one-liner of what the update is about>

## Features

- <feature summary, if any>

## Changelog

- <added|fixed|refactored|chore> <change summary> in `<commit>`

> <random quote from The Hitchhiker's Guide to the Galaxy>
