# Changelog

All notable changes to `@nredd/pi-computer-use` are documented here.

## [Unreleased]

- Test macOS helper executable and installed app designated requirements across upgrades using a disposable signing identity (#1541).
- Run the opt-in Linux X11 desktop scenario in path-gated Ubuntu native-helper CI, including real XTEST journal, token and reconnect-binding checks with a seeded restart debt (#1456).
- Typecheck ten `tests/` suites and the owned-helper fixture; remaining suites still need migration (#1374).

### Fixed

- Refuse X11 input when the shared runtime lock is unavailable or the server identity token is lost or unwitnessed; preserve the downgrade marker on journal scan errors (#1432).
- Key Linux X11 release-debt records by the server's screen-0 instance token while retaining the per-home lock and legacy-debt refusal. A version 2 marker at `release-debt.json` makes older helpers refuse while server-keyed debt exists, and a per-server lock under `/run/user/<uid>` serializes one server across homes when that directory exists. Live two-server contention and recovery are deferred to #1456 (#1432).
- Mask protected rects seen in either AX walk around a macOS window capture before JPEG or OCR. Changed identity, protected state or geometry, or unconfirmed protection returns a text-only outline with `protected_ax_identity_changed` or `protected_ax_unconfirmed`. Sheet roots fail closed because visual rebinding only inventories `AXWindows`. AX capture limits: AX cannot detect a secure field that exists only between walks, a field that moves away and back to the same rectangle between walks, or a secure field the AX tree has not exposed yet, e.g. during Chromium or Electron tree initialization. Whole-display `desktop_screenshot` / `captureDisplay` does not mask secure fields (#1263).

## [0.8.0] - 2026-12-02

- Test X11 shutdown during journal publication by counting cleanup work instead of measuring wall-clock time (#1545).

- Move the entry to `src/index.ts`, retire the inherited website/media/workflows, preserve prose, and build native payloads instead of committing them (#870).
- Tests: move the five `managed-browser-*` suites from `test/*.test.mjs` to `tests/*.test.ts`, unchanged apart from fixture paths and type-only `let` annotations (#871). The five moved suites (`managed-browser-headless`, `managed-browser-launch`, `managed-browser-observe`, `managed-browser-profile`, and `managed-browser-stuck`) are not yet in the `tsconfig.json` `include` (#1374); the separately added `managed-browser-profile-config` and `managed-browser-profile-stuck` suites are included.
- Tests: delete the unused `guard::deliver_to_live_target` and point the Windows live-target guard cases at `validate_live_target` and `deliver_path`, the functions `coordinate_fallback` calls; the README states what they cover (#1386).

### Fixed

- On macOS, report ambiguous non-web `AXValue` write errors as `unknown` without retrying; retry only errors proving non-delivery. A direct native `actBatch` may acquire its outer input lock before a refused `setText` step (#1420).
- Check the installed macOS executable identity on every managed effect connection, including whole-desktop commands and the activity glow. Same-inode overwrites remain undetected (#1429).
- Validate respawned Linux helpers with static compatibility metadata without waiting for desktop diagnostics (#1455).
- Keep headless tests from launching the macOS helper, skip ScreenCaptureKit after a denied Screen Recording preflight, and report the preflight grant as `screenRecording` in both permission replies (#1532).
- On macOS and Windows, a command whose reply is lost after the write rejects with `reply_lost`, as on Linux, instead of a plain error: on macOS a timeout, abort, disconnect, malformed or non-object reply, or socket error such as `ECONNRESET` after the command line was written (the original error is `cause`, e.g. `helper_timeout`, `helper_disconnected` or `helper_malformed`); on Windows an abort or a helper exit (`cause.code` `helper_disconnected`). A macOS `act` or `actBatch` or a Windows `act` that loses its reply now stops `act_ui` as `unknown` with `stoppedAt`, the completed prefix and the do-not-replay text, instead of failing the call. A failure before the write (the macOS build probe, an abort before a Windows send), a `diagnostics` command (still `helper_timeout` for the resident probe retry) and a proven write error (`EPIPE` on the write) stay as they were. Code that matched `helper_disconnected` on `error.code` must read `error.cause.code` (#1379).
- On macOS, a look node whose `AXRole` or `AXSubrole` read fails now reports an empty role and subrole (which the client treats as protected) and reads none of its text, so a secure field is not emitted; an absent subrole is unaffected. A node whose own-field reads failed is `truncated` even when its children read as empty or within budget, and stores no refind snapshot, so its stale ref fails as `stale_ref` instead of being refound onto an unrelated element; a node with an empty role (every read absent, e.g. a destroyed element) stores none either (#1425).
- On Linux, preserve nonblank `blocked_apps` JSON entries byte for byte, as on Windows, so an exact entry such as `tool.rb ` can match a script alias with trailing whitespace. Existing padded entries no longer match their trimmed form: session start and `/computer-use` warn about them, so remove the padding. This reverses the earlier suggestion that a literal `... (deleted)` executable name should not yield interpreter script aliases: the argv aliases are kept for it, since a false positive only blocks an extra app (the safe direction). The helper is unchanged: no protocol or required-feature change, no helper replacement needed. Adds regression tests for literal and genuinely deleted interpreter targets (#1449).
- Require the Linux helper's `release-journal` capability before physical input, including after respawn; rebuild or replace an older protocol-11 helper that lacks it (#1256).
- On Linux X11, persist owed releases before pressing a key or button and persist delivery-unknown before posting its release. Refuse foreign or unreadable journals, keep exit status 3, and require manual recovery on restart instead of clearing debt while an old press might still be queued (#1256).
- On Linux X11, probe the release journal directory for writability once per action instead of per unit, drop a probe from pointer motions (they owe no release and change no record) and intern the target-recheck atoms once per XTEST connection, so a typed character costs two journal publishes instead of about nine fsyncs and a SIGTERM mid-type no longer waits behind probes; opening the journal lock now removes `.probe-*` and `.stage-*` files another pid left behind. `focusWindow` keeps opening an XTEST connection and the journal lock, and the README says so (#1256).
- Annotate read-only UI observation tools (`find_roots`, `observe_ui`, `search_ui`, `expand_ui`, `inspect_ui`, `read_text`, `wait_for`) with `readOnlyHint: true` and side-effectful or whole-display tools (`act_ui`, `desktop_input`, `desktop_screenshot`, `launch_browser`, `navigate_browser`, `evaluate_browser`) with `readOnlyHint: false` so Plan mode admits observation by default while keeping mutations and screenshots opt-in (#1476).
- On Linux, a snapshot no longer reads a child whose provider replies `UnknownProperty` to `Parent`: its `GetChildren` edge cannot be confirmed, so the child is unread and its listing node `truncated`, the same as for a failed `Parent` read. An app none of whose accessibles implement `Parent` now returns only its root node, `truncated` when it lists children. This does not bump the helper protocol: a previously installed protocol-11 helper that reports `snapshot-deadline` can keep the old behavior: the marker does not verify this fix. Stop Pi and remove the installed helper; in a checkout, remove `prebuilt/linux/<arch>/linux-bridge` or rebuild it with `npm run build:linux` before running setup, which otherwise copies the prebuilt. Run setup from the updated package and restart Pi to replace any running child (#1377).
- On Linux, add block-only `cmdline` aliases for `perl` and `ruby`, including numeric versions such as `perl5.36.0` and `ruby3.1`: the first script token gives its basename and, for `.pl` and `.rb` respectively, its stem. Stop at any preceding option other than `--`, including `-e`, `-E` and `--name=value`. The executable basename stays `appId`; no protocol change (#1362).
- On macOS, concurrent callers of one `MacosHelperClient`, which in production means everything going through the `macosHelper` singleton (commands, the activity glow, permission checks), share one helper start, so a cold start no longer runs `open -n` once per caller and starts one helper instance per caller. A caller's abort ends only its own wait; the shared start is aborted, killing a pending `open`, as soon as the last waiter aborts, so a caller arriving in the same turn starts afresh instead of joining it. A failed start is not reused, and the probe loop's sleeps no longer leave an abort listener behind per probe. Separate processes, a cold start that outlasts the client's probe loop, and a caller arriving after every waiter aborted once `open` exited but before the helper bound its socket can still launch twice; tracked in #1285 (#1235).
- On Windows, a helper command that gets no reply by its client deadline rejects with code `reply_lost` instead of a bare error (message unchanged); it means only that no reply arrived, so delivery is unknown. A timed-out per-step `act` stops the `act_ui` transaction at that step as `unknown` with `stoppedAt`, keeping the completed prefix and the do-not-replay text, and a timed-out strict-headless `actBatch` is `unknown` with no step index, instead of failing the call and dropping what already ran. Read-only commands that time out stay observation failures. A stdin write that fails with `EPIPE` (a helper that closed its pipe) now rejects only that command instead of also raising an unhandled stream `error` that could end the host process (#1190).
- Budget `act_ui` text at 55 ms per character instead of 25 ms, one shared constant for the serial and batched transport timeouts, so the macOS AX key-focus probe a key-down may run fits: measured on TextEdit typing into a 630K-character document, the probe took 15-22 ms per key on average, p90 23-58 ms (#1375).
- On Linux, carry the client's request deadline to the helper (`deadlineMs` and `budgetMs`, 250 ms before the client's own timeout, plus `deadlineMonoMs` on `CLOCK_MONOTONIC` from a client on Linux; the helper takes the earliest) and check it after the action lock, after every blocking X11 target, point and key-state read, after the AT-SPI preparatory reads, and right before each XTEST press or motion, `_NET_ACTIVE_WINDOW` activation and AT-SPI `DoAction` or `SetTextContents`; past it the request is refused with `input_deadline_expired`, while releases it owes still go out. A submission already in flight when the deadline passes still completes, and the wait after an activation is not rechecked. Without `deadlineMonoMs`, a wall clock stepped back while the request waits in the pipe makes the deadline late by the smaller of the two. The client refuses a timeout outside 0 to 2147483647 ms, which Node's timer cannot wait, before writing. Bump the Linux helper protocol to `11` so an older helper is replaced (#1341).
- On Linux, require `diagnostics.features` to include `snapshot-deadline`, which ships with protocol `11` and the request deadline; builds from merged `main` also include interpreter `blockAliases`, but earlier branch builds can have the marker without them. A missing or malformed list counts as lacking every feature. Even a protocol-11 helper without the marker is rejected and replaced. If validation still fails after setup, the error gives the source-build command and names the stale `prebuilt/linux/<arch>/linux-bridge` to remove or rebuild with `npm run build:linux` (#1352).
- On macOS, report a non-web `setText` whose `AXValue` write is refused on the cached and the refound handle as `didnt` with `ax_write_failed` and the `AXError`, like `selectText`, instead of falling through to coordinate delivery, which has no `setText` form: the default HID policy no longer takes the input lock, activates and raises the target and hit-tests it before throwing `occluded_target` or `invalid_args`, and `ax_only` and `background` no longer misreport it as `foreground_required` or `invalid_args` (#1365).
- On Linux, classify a root as a browser for `browser_use` and Chrome-family handling by its executable basename (`appId`) instead of the app-controlled AT-SPI accessible name, so a renamed app neither turns into a browser nor lets a browser escape `browser_use: false`; an unidentified root is no browser and stays refused by app policy. `ComputerUsePlatformBackend.isBrowserApp` and `isChromeFamilyApp` take the app identity (`appName`, `appId`, `bundleId`); macOS and Windows classify as before. Add the real executable names `msedge`, `vivaldi-bin` and `firefox-bin` (#1295).
- Sync the configuration reference block in `src/config.ts` with its `README.md` copy: it lacked `com.apple.LocalAuthenticationRemoteService` among the always-blocked macOS agents, the keyboard admission, AX probe cadence, request deadline and `evidence.postedUnits` text, the stop-index note, and the current `headless`, Linux interpreter-alias, Windows entry and browser password-manager wording. A test keeps both copies identical (rendering `{{config-default:<key>}}` from the config defaults) and requires every `ALWAYS_BLOCKED_BUNDLE_IDS` entry in the reference (#1380).
- Correct the Windows helper reference in `native/windows/bridge-rs/src/lib.rs`, which still named protocol `5` after the bump to `6` and lacked the window-instance binding of `listRoots`, `uiaReadText` and `uiaWaitFor`, and restore its discovery bounds (200 nodes, 64 levels, 1.5 s), live-target fallback and input-lease paragraphs to the `README.md` copy. A test keeps both copies identical, requires a stable phrase from each restored discovery, coordinate-fallback and input-lease paragraph, and checks the reference's four current protocol citations (the bold prose version, both envelope examples and the diagnostics sentence) against the helper and client protocol (#983).
- On Linux, block an interpreter-hosted app by its own script or module name (#1333). For a root whose executable is `python`, `python3`, `python3.N`, `node`, `nodejs`, `java`, `gjs` or `gjs-console`, the helper reads `/proc/<pid>/cmdline` (a regular file, at most 32 KiB, in the same window as the `exe` read, before the bus PID recheck) and reports the first argument the interpreter runs as block-only `blockAliases`: a script basename plus its stem for known script extensions, a Java source file (`Tool.java` -> `Tool.java` and `Tool`), a `python -m`, `java -m` or `java --module=` module, a `java -jar` jar, or a Java main class. argv is app-controlled, so an alias can only add a block: it never identifies, admits or unblocks a root, and the interpreter stays the `appId`. Only that token is kept, never other argv. A failed read, a target cut by the read cap, a non-UTF-8 token, an unknown option, any `--name=value` option other than a known value option's inline form, `java --module=`, or the small Node allowlist (`--inspect=`, `--inspect-brk=`, `--inspect-port=`, `--max-old-space-size=`, `--stack-size=`: the value is inline, so the next token really is the target) (the next token could otherwise be an app argument), inline code, stdin, a Java `@argfile`, or a name past 255 bytes or with a control character yields no alias. Merged-main builds with the required `snapshot-deadline` marker (#1352) include the aliases, but earlier branch builds can carry the marker without them; the marker attests only to the snapshot deadline. `electron`, shells, `busybox`, Flatpak and Snap hosts get no alias (sandbox identity: #1443). Process binding (pidfd) and PID namespace detection remain open (#1333).
- On Linux, as on macOS and Windows, `find_roots` lists a blocked or unidentified root marked `blocked`, and a later `observe_ui`, `read_text` or `wait_for` on a root known to be blocked refuses with `app_blocked` before helper readiness or any helper command. Name Linux in the `blocked_apps` reference, and pin that order with a test that compares the whole helper call log before and after the refusals (#1179).
- On macOS, HID keyboard delivery (`desktop_input` `typeText`/`keypress` and HID `act` keyboard steps) probes AX key focus before every key-down instead of reusing a probe for up to eight units or 64 ms while the frontmost app is unchanged, so a blocked non-activating app that takes key focus without becoming frontmost is refused with `app_blocked` before the next key-down. A failed or timed-out AX probe (any AX error but `kAXErrorNoValue`) now refuses that key-down with `app_blocked` (fails closed, `postedUnits` counts the pairs already posted); only a probe that reports no focused app at all falls back to the frontmost check. Each probe stays bounded to 100 ms against the request deadline, and the `desktop_input` stop text for `app_blocked` now also names an unreadable key focus. No helper protocol bump: the helper build identity hashes the Swift sources, so a helper built before this change reports stale (#1173).
- On Linux, a helper exiting past a request stuck at its 300 ms exit deadline, e.g. with every worker stalled on the X server, gives replies already queued, such as the `cancelled` reply of a request that never started, at most 200 ms to be written before it exits, instead of exiting without waiting for the stdout writer. Still best effort: a blocked stdout is not waited out, so the helper's own waits on that path total at most 500 ms, inside the client's 750 ms grace. A compile-time assertion keeps both limits inside the grace, and paused-clock unit tests pin that exit wait's duration, so a timed wait added there fails deterministically instead of passing a loose wall-clock bound; a test keeps the helper's grace equal to `HELPER_TERMINATE_GRACE_MS`. Unchanged, as before: a helper whose requests all finish still waits for its stdout writer without a limit, so a blocked stdout there holds it until the client's SIGKILL (#1342).
- On Linux, bound each AT-SPI snapshot (a look, a scoped look, each `wait_for` poll) by one 10 s helper-side deadline across its scope and ancestry checks, traversal and final validation, so serial `Parent` checks that stall on many children answer `timeout` before the client's 15 s deadline instead of keeping the request slot busy after the caller gave up; a snapshot past it never returns a partial tree. The deadline starts when the helper begins the snapshot, not at request submission, and is separate from the request deadline above (#1341), which gates only input; the helper advertises it as `snapshot-deadline`, required with protocol `11` (#1352). A scoped `expand_ui` graft whose look marks any node `truncated` no longer keeps cached nodes the look did not reuse, and on Linux, where a scoped reply is the whole live subtree, a graft never keeps one, so the text and ref of a child the helper refused, or one that moved under a protected container outside the scope, never come back from cache. A later graft in the same state numbers new nodes after the highest ref ever issued, kept with the saved outline, so a dropped ref is never reissued to another element (#1349).
- On Linux, a protected AT-SPI node protects its descendants instead of only itself. A snapshot no longer reads the children of a node it protected (password, unclassified or unavailable role, or a contradicting role name) or whose role name is blank or failed, and marks that node `truncated` when it has any. It reads a child only while its listing parent keeps its readable role and the child's live `Parent` is that parent (a failed or timed-out `Parent` does not confirm it; the original exception for a provider without `Parent` keeping its `GetChildren` edges is superseded by #1377), and before returning re-reads every container's role and every node's live `Parent` once, redacting a container that turned protected and dropping its subtree, and dropping a node that moved away from its listing parent. A scoped look and a scoped `wait_for` refuse a protected or unconfirmed scope, a scope at the root included, with `secure_text_unreadable` instead of returning a redacted node. A scoped look, a scoped `wait_for` and an explicit `read_text` follow the live `Parent` links from their start node up to the look's root (at most 256) before and after reading, and refuse with `secure_text_unreadable` unless every node on the way is on the root's bus connection with a readable role and role name, discarding what was read meanwhile; a failed or timed-out `Parent` or role read keeps its own error. Bump the Linux helper protocol to `10` so an older helper is replaced (#1233).
- On Linux, count a root's `/proc/<pid>/exe` read as its `blocked_apps` identity only when its unique bus connection still reports the same PID after the read. That rejects a reused PID only once the bus has already dropped the owner's connection; it does not establish process identity: a bus socket another process inherited, or a bus answering before it processes the owner's hangup, still returns the old PID, and an `exe` that changed before the read under two equal replies goes unnoticed (#1333). A recheck the bus answers with `NameHasNoOwner` (owner gone) fails like the first lookup, a changed PID leaves the root unidentified, and a recheck that fails otherwise or times out leaves the owner unknown: an unscoped `listRoots` lists the root unidentified, a PID-scoped one that wants its PID fails, and `atspiLookRoot` fails. The read and recheck run only for roots a PID-scoped `listRoots` wants (an unwanted app is skipped after its first lookup, as before), for every root of an unscoped one and for `atspiLookRoot`. Document that the helper must share the bus daemon's PID namespace (not detected, #1333). Bump the Linux helper protocol to `9` so an older helper is replaced (#1294).
- On macOS, keep an omitted or non-boolean `isFocused`, `isMain`, `isMinimized` or `isOnscreen` unknown (`undefined`) instead of `false` through `listRoots`, `find_roots` details and restored ref records. A `"true"` or `1` is no longer coerced. Ranking awards the not-minimized bonus only for an explicit boolean `false` and the other bonuses only for an explicit `true` (a menu's stamped focus and a sheet's inherited focus count); a modal still needs an explicit `isOnscreen: true` to take over the target, only an explicit `isMinimized: true` disqualifies it, an unknown `isMinimized` alone never costs it the takeover, and unknown focus puts it in front only by z-order. `find_roots` no longer skips its focus ordering when one root's focus is unknown (#1314).
- On Linux, run blocking X11 work (XTEST posts, capture, `focusWindow`, the `diagnostics` X11 probe) on Tokio's blocking pool instead of the request workers, so with every request stuck on a stalled X server, SIGTERM, SIGINT, stdin EOF and the 300 ms exit deadline still run and the helper exits 3 naming the registered press inside the client's 750 ms grace instead of being SIGKILLed without a report; stdin EOF also ends the wait of a request queued for a busy worker, which is answered `cancelled`. A blocking call Tokio cancelled is an internal error, not a second panic (#1261). `listRoots` reads AT-SPI applications four at a time instead of one after another, so a filtered `find_roots` over several slow apps waits out about one slow read per four apps instead of one per app. That reduces the accumulated latency but does not bound it: more than four slow apps still add up, e.g. 40 apps at 1.7 s each pass the 15 s client deadline. Roots keep registry order, every app read finishes before the reply, and a PID-scoped request with any failed app read, a panicked read included, fails with the first such app's error in registry order (#1320).
- On Linux, refuse a root in discovery when its X11 class evidence is incomplete instead of admitting it on its executable alone: `listRoots` reads the X11 window listing through the same 2 s deadline and single listing slot as `atspiLookRoot` and reports each root's `metadata.x11Pairing`. A listing that errors, passes its deadline (rechecked once the request holds the slot and once the reply is read), or has any failed X11 request to enumerate, pair or classify windows (a dropped connection or X11 error on the atoms, client list, active window, or a window's geometry, position, state, PID, title or `WM_CLASS`, or a `WM_CLASS` not read whole) is `unavailable` as a whole, and a root with any status other than `paired`, `ambiguous`, `unpaired` or `absent` is listed without `appId`, so `find_roots` marks it `unidentified` and `observe_ui` and actions refuse it with `app_blocked`. A property the X server reports missing stays absent; a present 32-bit property (e.g. `_NET_WM_PID`) of another type or format or not read whole fails the listing instead of reading as absent. XTEST target checks now refuse a window whose `_NET_WM_STATE` or active-window read fails instead of reading it as empty. A filtered `find_roots` lists every matched app in one `listRoots` request (`pids`) and one X11 listing rather than one per app. Concurrent listings wait their turn within the deadline instead of failing. Bump the Linux helper protocol to `8` (#1311).
- On macOS, the native helper payload carries a window's `isFocused`, `isMain` and `isMinimized` only when the AX reply is a `CFBoolean`: a failed, absent or non-boolean (e.g. numeric `0`) reply leaves the field out instead of reading `false`, and an unpaired window whose minimized read was left out omits `isOnscreen`. A sheet's `isMain`/`isMinimized` stay constant `false` and its `isFocused` stays its window's focus, so how the native helper derives a sheet's flags is unchanged (the TS client now shows a sheet whose window's focus was unread as unknown, not `false`); its own `AXFocused` read is kept apart as `ownFocus` for `rootDelta` only. For a root present in both listings, native `rootDelta` reports `focused` only when its own focus read `false` before and `true` after, so a failed, numeric or window-inherited focus read no longer reports a focus change that never happened; a root new since a complete listing whose own focus reads `true` still reports both `appeared` and `focused`, and a new popup menu, whose focus is stamped rather than read, reports only `appeared`. (#1303).
- Drop OCR text and picture-only titles that overlap a protected, unconfirmed or unread (`truncated`) node's rect on parse, restore and scoped graft; a redacted picture-only node reads `[protected]`. Rects need finite `x`, `y`, `w` and `h` (no zero origin is invented). Fail closed: such a node of unknown geometry drops every OCR box and picture-only title in the outline, and while it holds one, a box of unknown geometry is dropped too. A graft whose fresh target is protected unplaces it and clears its own box rects instead of reusing the cached full-look rect. Only Linux own-value text (`source: "value"`, equal to the node's value) stays inside a protected ancestor. An unread picture-only node's own title reads `[protected]`. Stored outlines carry `formatVersion`; restoring one without it fails closed, dropping all OCR text and picture-only titles when it holds any unreadable node. Older `stateId`s still answer from their own snapshot (#1279); Windows `isPassword` and macOS pixel masking remain native work (#1263).
- On Linux, revalidate `read_text` against the AT-SPI bus name and object path the owning look retains instead of its `@w` inventory handle, so reading an app after observing another no longer fails with `root_stale`; the helper's new `atspiLookRoot` reads only the registry and that root's own application, a timed-out lookup is `inventory_incomplete` rather than absence, and the X11 window id no longer gates the AT-SPI read. Pair X11 `WM_CLASS` only when no other window of the PID ranks equally; a tie attributes no class but reports every tied class as a block-only alias, and is `x11Pairing: ambiguous` even when no tied window has a class. The lookup ranks the X11 pairing against the root's live AT-SPI name and extents, never the look's saved frame, bounds the X11 listing at 2 s, refuses the read with `inventory_incomplete` when an X display's listing fails or times out (`x11Pairing: unavailable`) while a missing X display (`absent`) still reads, runs one X11 listing at a time so a stalled X server cannot accumulate threads, and a client deadline with no reply is also `inventory_incomplete`; a malformed reply without a valid PID is an error. Bump the Linux helper protocol to `7` (#1300).
- On Linux, refuse strict headless (`ax_only`) physical fallback and focus with `foreground_required` on X11, Wayland and with no graphical session, after request-shape validation but before any look, target or root lookup or AT-SPI connection for physical-only requests, instead of `coordinate_blocked` or `capability_deferred` (#1298).
- On macOS, mark a look node `truncated` when its `AXChildren` read failed instead of reading it as a leaf, so `search_ui`, the successor diff and `wait_for` absence corroboration treat its subtree as unread; the root node's own reads no longer spend the walk's 20 s budget, and the walk still stops 25 s after the look started, so a slow root returns a truncated outline before the client's 33 s abort. Native `rootDelta` leaves out a root whose key may differ between listings and marks that listing incomplete: one whose CG pairing read its title or frame unsuccessfully (a failed read now adds no score and no penalty, and a later successful read does not vouch for the pairing), an unpaired one whose title, role, subrole, position or size read failed (a sheet only when it took its window's unread title), and roots sharing one key. A sheet carries a `windowId` only when it pairs with a CG window of its own, and the client no longer re-identifies a saved root by a `windowId` another root of the same helper process carries under a different native ref, nor after a helper restart by one a root of the other kind carries (sheet versus window), so a closed sheet is not reported live as its window. One rule keeps the pairing heuristic from deciding `rootDelta`: a root is keyed by its CG window id only when it claims exactly one CG window (scores 0 or more for it, or failed to read its pairing) that no other root claims; every claimant of a contested CG window is left out, so the listing order and an unread competitor no longer move an identity. A live root no longer shows up as `closed` plus a new `appeared` root, and two roots with one key no longer crash the helper (#1287).
- Never call a stopped `act_ui` transaction delivered or `Executed`: one stop formatter, shared by terminal, successor and aborted-observation results, names the stopped action and its literal refusal or error code for every `stoppedAt`, keyboard stop and indeterminate step, keeps a terminal result's root observation on its own line, and gives one replay decision: only a first action refused with a code or `0` posted units says nothing was posted and a retry is safe, every other stop says not to replay. A serial `didnt` stop keeps the error its step returned, and an abort during the follow-up observation keeps the stop text and trace for every stop, not only keyboard stops (#1281).
- On macOS, report an accepted `AXValue` write whose readback is stale or failed as `unknown` with `evidence.deliveryUnknown` in every policy, instead of `foreground_required` (which the bridge resent as a second write) or `didnt` (#1290).
- On macOS, report web `setText` replacement text whose readback is stale or failed as `unknown` with `evidence.deliveryUnknown`, not `didnt`: the text was posted, so a stopped transaction never reads it as not delivered (#1281).
- Enforce `blocked_apps` on Linux by executable basename: the helper reports each root's `appId` from `/proc/<pid>/exe` of the process owning its AT-SPI bus connection, never the app-controlled accessible name, and roots whose executable cannot be read (another user's or a non-dumpable process, an unknown PID, a Flatpak app behind `xdg-dbus-proxy`) are refused as unidentified. Only the root's own unique bus connection is attributed: a window on another connection than its application entry, or behind a well-known name, is unidentified, and a snapshot never reads a descendant on another connection. A saved identity never stands in for a failed live lookup, and `read_text` re-lists the exact root that owns the look and refuses it when it is gone, unidentified, blocked or its executable changed. X11 `WM_CLASS` (instance or class) and the literal ` (deleted)` `exe` link name can only add a block, never admit a root. Linux defaults now cover more terminals and password managers, and `gcr-prompter`, `ksshaskpass` and `ssh-askpass` are always blocked. Bump the Linux helper protocol to `6` so an older helper is replaced (#1180).
- On Linux, read text content only when the live role name also confirms the readable numeric role: a literal `unknown`, `invalid` or `password text` role name protects the node, and an explicit `read_text` refuses a blank or failed role name. Text is dropped when the role name changes during `GetText`, not only the numeric role (#1189).
- On Linux, refuse physical input after a helper killed by a signal only when a physical write to that helper itself was attempted (a request that fails to serialize is never written and does not count; one still awaiting its reply does), so an observe-only helper dying after an earlier one took input no longer latches the session-long refusal; start each client disposal's bounded exit wait when disposal begins, so concurrent resets overlap their 1,750 ms waits instead of stacking them (#1262).
- Require complete evidence before an `absent` condition holds. The macOS `waitFor` walk reports a failed child or field read, a node below its depth limit (`waitForMaxDepth`) or a node budget cut (`waitForMaxNodes`) as undecided and never answers `gone` from it; a timed-out undecided wait returns `incomplete`, and a `gone` reply carries `complete: true`, without which the macOS client reads it as incomplete. `wait_for` reports that, or a helper `gone` the successor observation of the waited root does not corroborate (still shown, a `truncated` node in, above or below the scope, or a scope ref that did not carry over while the condition shows elsewhere), as `inconclusive`, with `unreadRefs` when the successor has unread nodes there and `observationError` when the root could not be observed afterward; `act_ui` reports it as verification `inconclusive` with `postcondition_inconclusive`, keeping the delivery outcome from before the check. This also covers the Windows UIA wait, which still answers `gone` from a truncated walk. Every macOS `listRoots` reply carries `complete`, false when `AXWindows`, sheet or size reads failed (a failed size read is retried once, unless usable paired CG bounds already admit the window, and filtered on the retry's value) or the app has more than 128 windows, unless the process exited; a partial listing still resolves the roots it names, but a saved or frontmost root only by its verified identity (native ref or window id), never by title or rank, so `observe_ui` and `wait_for` fail with `inventory_incomplete` instead of binding a same-title window; the closure probe asks for an authoritative listing, which the client fails with `inventory_incomplete` without `complete: true`. A `wait_for` absence is corroborated only from the exact root the wait read. Terminal `act_ui` text says delivery is unknown, and not to replay, when the settled outcome is `unknown`. Native `rootDelta` reports `closed` only against a complete listing (#1242, #1243).
- On macOS, report an `AXPress` that fails with `cannotComplete`, `failure` or any other error that does not prove non-delivery as `unknown` (`ax_delivery_unknown`) instead of pressing a refreshed element or clicking again, and report posted `typeText` as `worked` only when two successful readbacks differ, otherwise `unknown` with `evidence.deliveryUnknown` (never `didnt`, never a fabricated empty value). Either indeterminate result stops the serial executor and the native batch, skips the postcondition, keeps the outcome `unknown` through observation, and names the action with a do-not-replay warning in successor and terminal text. The bridge resends background keyboard input in the foreground only when the helper's `didnt` reports `evidence.postedUnits: 0`; no backend emits that today, so result-based keyboard resend is inactive (the `foreground_required` retry is unchanged) (#1240, #1241).
- On macOS, refuse a matching-build helper daemon whose protocol or executable path does not match the installed helper (`helper_mismatch`) instead of shutting it down and relaunching it; the daemon's start time is no longer compared with the installed binary's `ctime`. `setup-helper.mjs` changes a bundle only after `pgrep` reports no running helper: `pkill`/`pgrep` errors, timeouts (1 s) and output overflows (64 KiB), and a helper that outlives `pkill`, refuse the replacement with a repair command, and a refusal never falls back to a source build. npm `--postinstall` never stops a running helper, re-signing in place stops it first and signs with the identity resolved before its final recheck, and automatic setup replaces an existing `PI_COMPUTER_USE_HELPER_APP_PATH` destination only when neither it nor its parent is a symlink and `plutil -expect string` reads its `CFBundleIdentifier` as exactly `com.injaneity.pi-computer-use` (#1235, #1211).
- Stop echoing outline text after a node turns protected or unclassified, for what the current snapshot can classify: keep only role, refs, geometry and the `[protected]` marker for protected nodes on parse and restore; redact the text and identifier of unconfirmed children kept by a scoped graft that saw a protected node; rebuild note regions from the current node at their ref, with typed provenance instead of key prefixes. Older `stateId`s still answer from their own snapshot, `@o` pages from before a graft stay readable and a restart restores pre-graft text; Windows password edits and screenshot/OCR masking remain open (#1234, #1263, #1279).
- On Linux, latch a helper's exit status 3 on `exit`, recheck it right before each physical write, hold physical commands until a discarded helper's exit status is known, surface it as a warning at session shutdown (also on stderr on `/quit` or without a UI), hold a reset client's physical writes until its predecessor's disposal settles, refuse physical input after a helper killed by a signal once physical input was sent, and cap stderr at 8,192 bytes. The helper refuses any action, focus or browser launch admitted after shutdown began, checks again at each semantic mutation, rechecks shutdown right before sending `_NET_ACTIVE_WINDOW`, and names a press stuck on a stalled X11 reply at exit, taking one snapshot of owed releases and registered presses. A refusal thrown after a delivered step, and any stopped transaction, stay `unknown` (#1183).
- On Linux X11, attempt every owed key and button release on refusal, failure, panic or shutdown; a release that cannot be confirmed is reported and blocks further physical input until a later request confirms it, within that helper process (not under SIGKILL, OOM, a crash or `panic = "abort"`; persisting it is #1256). An exiting helper tries a bounded settlement and exits with status 3 while releases stay owed; one submitted when the wait ends is named delivery-unknown. After status 3 the client refuses further physical input for the session with `input_unsafe`, naming the owed inputs from the helper's bounded stderr. Horizontal scroll buttons, which core pointer state cannot show, settle only by a confirmed release post, and a release is ambiguous from submission, so a panic never resends it. Refuse pressing an input that is already down, recheck the pointer point before every motion and button press, drag start included (`occluded_target` when covered), reject unsupported characters before typing starts, and report a stop after posted or unconfirmed input as `unknown` with `evidence.deliveredUnits` instead of `didnt`; a stopped batch stays `unknown` once an earlier step ran, and so does an `act_ui` transaction whose later step is refused as `didnt`, with `stoppedAt` and no postcondition upgrade. The helper drains on SIGTERM, SIGINT or stdin EOF, even with every request worker busy, answering queued actions, semantic ones included, with `cancelled`, and the client waits 750 ms before SIGKILL; a lost helper reply is `unknown` (`reply_lost`), and `act_ui` stops there, including for a strict-headless batch, and keeps a partial stop through a later root closure, an abort of the follow-up observation, or a matching observed value. XTEST sequencing runs headless against a recording sink. Bump the Linux helper protocol to `5` so an installed helper from before these fixes fails the version check and is replaced (#1181, #1182, #1183).
- On macOS, restate a `desktop_input` keyboard stop's code and posted key-pair count in fixed wording (never the helper's message), with a do-not-replay warning; report the posted key-pair count on every keyboard failure after a posted prefix, and reject a `keypress` sequence with an unsupported key before posting any of it; keep an explicit delivery error from being promoted to `worked` by observed `setText` values; carry the keyboard deadline in the helper's boot-relative clock instead of a wall-clock stamp (macOS helper protocol `8`), bounded to 30 s for `desktop_input` only and resolved once per `act_ui` transaction; inject activation, settle wait and the final HID post into the production input sink so headless tests cover its ordering (#1198).
- On macOS, stamp every pointer event (moves, clicks, drag steps and wheel) from a monotonic clock when posted, so a drag's reserved mouse-up no longer carries a timestamp from before its mouse-down (#1174).
- Keep a timed-out action's outcome `unknown` through postconditions, observed values and root closure, and say so instead of claiming delivery. A single act rejected with code `timeout` or a returned timed-out step now stops the transaction with `stoppedAt`, keeps the completed prefix, says not to replay it, and records `delivery unknown` in the saved state's note. A failed identity probe after an empty listing no longer proves `target_closed`. Mark unread Linux AT-SPI2 nodes `truncated`, read a Linux node without the marker as unread, fail PID-scoped root listings that time out, keep scoped looks that stay unread `truncated`, suppress removals under any unread surviving ancestor, lead zero `search_ui` matches in an incomplete outline with `Inconclusive` plus `inconclusive` and `unreadRefs`, and report an empty `read_text` page from an unread node as `inconclusive`. macOS and Windows native gaps are tracked in #1240, #1241, #1242 and #1243 (refs #1190).
- Reject out-of-range macOS drag paths before HID lock, focus or event allocation, and return `invalid_args` for malformed window IDs in all five native request sites (#1173).
- Refuse a managed macOS helper when its mapped executable and the installed executable have different file identities, even if their build stamps match. Do not compare timestamps or restart the helper (#1293).
- Always block the macOS Touch ID/password prompt hosted by `com.apple.LocalAuthenticationRemoteService` (#688).
- Refuse stale managed macOS helpers, including older helpers with no build stamp, without reinstalling, restarting or stopping them. Show the reported build and, on refusal, the expected build in `/computer-use`. Launch the daemon or run setup only when the socket provably has no listener; inconclusive or slow probes never launch. A probe that timed out after connecting is never proof of absence. Check an external helper's protocol on every connection, classifying the socket before and at connect, and recheck an external helper's permissions without restarting it. The build stamp hashes only the Swift sources `build:native` compiles (#1211).
- Validate numeric AT-SPI roles and suppress Linux text, titles and descriptions for protected, unclassified or unavailable roles; discard text or root names if the live role changes during a read (#1189).
- Scope Windows look IDs to one helper lifetime and require `read_text` to match the owning window and PID (#1206).
- Recheck the Windows window owner before every `wait_for` or `act_ui` postcondition poll and report `root_stale` when ownership is lost. Text reads and wait polls also recheck it after acquiring the UIA root and after the walk, and a scoped wait refuses a look from another root (#1207).
- Bind Windows roots and looks to a window instance (owning PID, process creation time and a helper window-property tag). Root refs are issued per instance, and namespaced per helper lifetime, so a replacement window reusing the exact HWND and PID, even across a helper restart, gets a new `@r` and the old one, its looks, waits, focus and ref actions fail with `root_stale` instead of reaching the replacement. Ref actions validate the exact UIA element they deliver to, a failed live call reports a replaced window as `root_stale`, post-action closure probes and outline reuse match the instance's native ref rather than the HWND, and unverifiable roots are listed `unbound` and refused. The tag detects non-adversarial replacement only; see the README limits (#1231).
- Bump the Windows helper protocol to `6` so a client and helper from before owner-bound reads and waits (`5`) or instance-bound roots (`6`) fail the version check instead of silently keeping PID/HWND-only checks (#1206, #1207, #1231).
- Reject invalid macOS PIDs before discovery, look lookup or capture, and refuse observations whose supplied PID disagrees with the native root owner (#1209).
- On macOS, root identities truncate frame coordinates toward zero without trapping: a NaN, infinite or out-of-range coordinate reads as 0 instead of terminating the helper (#645).
- Mark blocked Windows apps in `find_roots` and refuse their roots by executable basename before observation or control; document the cross-OS input contract and the pending Linux identity fix (#1179).
- On macOS, admit HID keys after activation, check the frontmost app on every unit, bound AX focus probes, and stop posting at the request deadline without dropping key-up events. Report posted key pairs and keep completed transaction steps when delivery is interrupted (#1173).
- Bound Linux AT-SPI2 D-Bus requests, refuse text reads when the role is unknown, and do not confirm absence from incomplete snapshots. A timed-out semantic action has an unknown outcome and is not retried (#1167).
- On macOS, recheck blocked apps before publishing a paste, reject out-of-range PIDs before any batch action runs, and reserve drag mouse-up before sending input so an allocation failure reports `input_failed` without leaving the button held (#1164).

### Removed

- `UPSTREAM.md` is no longer shipped or maintained. `docs/macos-root-targeting.md` moved into the README.

### Added

- Release staging (`npm_release.py native-check`) and release verification (`verify`) run each packed macOS helper in isolation (stdio mode, private `HOME`, no installed helper or desktop involved) and require its `diagnostics` to report the build identity and architecture expected from the packed sources, failing closed on no answer, a timeout, a nonzero exit, another identity or a host that cannot execute the architecture (`x64` on Apple silicon needs Rosetta 2, unverified on the CI images) (#1394).
- Headless Swift tests cover root ranking and kinds, CG window-list candidates and owners (layer, size, popup and on-screen filters, the 128 cap), AX/CG pairing scores, confidence and one-to-one assignment, look rect scaling and clamping, OCR duplicate filtering and placement, and root identities and appeared/closed/focused snapshot deltas, from synthetic window lists, detached look trees and fabricated root snapshots. Delete four unreferenced `bridge.swift` helpers (#645).
- Headless Swift tests drive macOS `act` and `actBatch` edge branches on the injected `ActWorld`: stale look ids, missing targets, keys, text, selection start and AX action names, a refound cached handle, a frameless ref, refused `AXValue`, `AXSelectedTextRange` and AX action writes with their single refind retry, ref paste focus evidence and sheet-count window changes. A twice-refused `setText` is pinned only to post nothing and leave the value under every policy. Test-only; the refused-`setText` fallback's focus steal and error code are tracked in #1365 (#645).
- Headless Swift tests run a macOS `look` past ownership to a stored look on a root ref no process answers, with an injected window owner and in-memory capture: AX root and scope-ref resolution, downscaled JPEG and frame-sized image spaces, the scale factor, the truncated outline root, the look record and base-look ref transfer across eviction. `Bridge.lookRecord(for:)` is no longer `private`; runtime behavior is unchanged (#645).
- Headless Swift tests cover the macOS AX element accessors on handles no process answers (failed string, size, child and sheet reads stay failed and incomplete, never an authoritative absence; element payloads, identity, ancestry and `CGSize`/element decoding), the root AX event log (64-event cap, inclusive cursor, per-observer routing, LRU eviction, change generation and the bounded change wait through an injected `RootChangeWaiter`) on token-keyed states installed via the locked `installRootObserver`, so no `AXObserver` or AX trust is needed, and screenshot downscaling and JPEG encoding (quality reaches the encoder) on in-memory bitmaps (#645).
- Headless Swift tests drive `Bridge.handleRequest` through request admission for discovery, focus, frame, wait, text-read, look, hit-test and desktop-input commands: argument checks, absent PIDs, stale refs and look ids, CG-only menu looks and look-record eviction. Capture and input go through stubs that fail the test if reached; clipboard, permission-pane and activation cases stop at argument checks or on names no app can hold. Runtime behavior is unchanged (#645).
- Add tests for Linux X11 root matching and window metadata using synthetic snapshots without a display server (nredd/pi-harness#696).
- Run the full JS/TS runtime suite on Bun with an independent Istanbul signal, enforced at zero uncovered lines, functions, branches and statements on macOS and Linux (#645). Unlike the Node signal it applies no per-file Vitest thresholds.
- Gate actual AppKit cursor overlay lifecycle behind exact `PI_COMPUTER_USE_LIVE=1`; default invariants retain motion, compiler and fake gate-refusal assertions and report the live check as `NOT RUN`. Source mutation controls never execute the unsafe fixture (nredd/pi-harness#819).
- Headless Swift tests cover the macOS agent cursor dart geometry and an offscreen `ImageRenderer` render of `AgentCursorView` without creating a window. They pin the 8 s `AgentCursor.idleHideDelay` and check, through an injected sleep, that the idle-hide scheduler passes its delay, fires once and never fires after cancellation; the default `Task.sleep` runs only with a zero delay. `agentCursorShape`, `AgentCursor.idleHideScheduler(after:sleep:)` and `AgentCursorView(renderer:)` are no longer `private`; runtime behavior is unchanged (#645).
- Deterministic finite-input tests close the five remaining cursor-motion LLVM regions and ten pure-key/selection policy regions in `bridge.swift`. Numerical safeguards stay intact; no live desktop input, capture or TCC runs (nredd/pi-harness#810, #645).
- Native Windows x64 compiler/test/LLVM CI producer with raw reports, source-hash metadata and deterministic input-policy/null-capture refusal controls. ARM64 and live desktop acceptance remain separate; absent native branch/statement counters remain unmeasured (nredd/pi-harness#696).

- Real-source Swift ref ownership and look payload assertions cover transfer guards, exact lookup, FIFO snapshot eviction, optional fields and recursive child order without AX queries. Window equality, destination ownership, optional flags and child order have executable mutation controls. Distinct handles use an owned non-GUI child PID, reaped before assertions; a source-level guard rejects AX queries/actions. Runtime behavior is unchanged (nredd/pi-harness#769).

- `test:async` measures the complete verification-only `scripts/check-async.mjs` at zero uncovered lines/functions/branches/statements with deterministic safety-path tests and retained real child-process checks, independently of runtime caps. Missing selected-host reports fail accounting; the other verification scripts remain unmeasured (nredd/pi-harness#759).
- `coverage:swift` links complete production Swift sources into a headless test binary and preserves per-file LLVM/profile evidence in hosted macOS CI. The new native signal is report-only, not a 100% claim; thin live adapters remain documented exceptions and all unexecuted source stays visible (nredd/pi-harness#757).

- `blocked_apps` config (and `PI_COMPUTER_USE_BLOCKED_APPS`): `observe_ui`, `act_ui` and `desktop_input` fail closed with `app_blocked` for apps on a bundle-id list that defaults to password managers, Keychain Access and terminals. System authentication agents (`com.apple.SecurityAgent`, `com.apple.loginwindow`, `com.apple.coreservices.uiagent`, `com.apple.ScreenSaver.Engine`) are always blocked. `desktop_input` refuses `activateApp` of a blocked app, keys while one is frontmost and pointer input that lands on one, checked by the helper immediately before delivery. `find_roots` marks blocked roots `blocked`. Opt out with `"blocked_apps": []` in the user-global file only; project config and the environment variable only add ids. Keys are also refused while the focused (not just frontmost) app is blocked, and coordinate `act_ui` checks the target point like `desktop_input`. The helper also refuses UI commands with `screen_locked` while the macOS session is locked (nredd/pi-harness#646).
- `act_ui` `secondaryAction` (runs a named AX action such as `AXShowMenu` that the element advertises, validated against `inspect_ui`), `selectText` (sets `AXSelectedTextRange`, UTF-16 `start`/`length`, read back) and `paste` (inserts through the pasteboard and `cmd+v`, then restores the previous clipboard unless something else wrote to it; the item is marked transient, auto-generated and concealed for clipboard history managers and written (and the clipboard restored) current-host-only so Universal Clipboard never syncs a pasted or host-only item, `cmd+v` presses the layout's Command-map key for `v` (key 9 on Russian, Greek and "Dvorak - QWERTY Command") or fails with `layout_unsupported` when the layout is unreadable, a helper killed mid-paste leaves the pasted text on the clipboard, and a paste that observes no change is `unknown` and never retried). `paste` is refused under strict headless mode and, under HID delivery, refuses a blocked focused app before touching the clipboard and again right before `cmd+v`, like `typeText`; `secondaryAction` and `selectText` are AX-only. macOS only: Linux and Windows fail them with `unsupported_command`. Not yet verified on a live Mac (nredd/pi-harness#647).

### Changed

- Port deterministic `make-signing-cert.sh` setup to measured `scripts/make-signing-cert.mjs` with injected commands and disposable-file tests. Preserve the documented shell command and existing Bash/OpenSSL dependencies; the launcher and silent-password shell fragment remain unmeasured (nredd/pi-harness#803).
- Delete the unreachable `currentTargetOrThrow` missing-window guard after tracing all public callers; absent observations still fail at the capture boundary and browser states stay on CDP. Ratchet TypeScript aggregate and per-file `bridge.ts` L/F/B/S thresholds to zero (nredd/pi-harness#755).
- `StateStore`, `ResourceScheduler`, the output store and `stabilizeRefs` drop dead arms (the empty-key eviction guard, never-rejecting `tail` catches, a fresh-ref collision loop); an empty restored `stateId` no longer disables `StateStore` eviction (it used to stop the loop and let the store grow unbounded); otherwise behavior is unchanged. `extensions/computer-use.ts`, `desktop.ts` and the pure modules are covered on every OS through the `process.platform` seam (nredd/pi-harness#703, #645).
- `sync-patches.json` patches, `files`, `UPSTREAM.md` rows and `check-sync-reverts.mjs` cases are sorted (enforced by `test/sync-ledger.test.mjs`), each patch names its `UPSTREAM.md` `rows`, and `npm run check` runs `check-upstream-sync.mjs` against the pinned upstream commit when `PI_CU_UPSTREAM_SYNC=1` (CI on Linux); 14 previously undeclared drifted paths are now declared (nredd/pi-harness#720).
- `LinuxHelperClient` drops unreachable guards (an already-aborted check in `runProcess`, whose only caller passes a fresh signal, a redundant re-check in `process()` and identity checks on single-flight promises) and shares one settle handler per promise; behavior is unchanged (nredd/pi-harness#713, #645).
- `scripts/setup-helper.mjs` exports `main(argv, deps)` (host seams injected, `import.meta` entry guard only at top level) so it is measured in process. CLI behavior is unchanged; two unreachable arms (a non-darwin check in the local signing path, a duplicate bundle-name check in archive search) are gone (nredd/pi-harness#704, #645).

### Fixed

- Prevent cyclic macOS AX descendants from repeating in snapshots when macOS returns fresh handles for the same element (#1123).
- `desktop_screenshot` now excludes blocked apps that are running with only off-screen windows from the capture; an app that launches after the inventory is fetched is still not excluded (#688).
- Fail the Windows GUI fixture and native-helper job when an interactive desktop is unavailable, including session 0. Remove headless success handling; retain separate mixed-DPI/negative-monitor `NOT RUN` evidence. Keep the kernel-abandonment fixture Windows-only with a non-test entry point for portable all-target builds (#1038).

- Return native Windows text mismatch evidence as `didnt`, skip password value read-back, and serialize single semantic actions with checked physical input. Replace the kernel-abandonment test's environment toggle with a separate crash fixture (#983).

- Native Windows capture is uncertain only after a real transition, accepts uniform light windows and identical active/inactive frames, refuses keyboard input aimed at coordinates, and stops on malformed UIA RuntimeIds (#983).

- Hash nested Rust fixture sources recursively instead of reading `tests/fixtures` as a file in native coverage; retain all locked/source inputs without changing coverage selection (#983).

- Reject malformed native Windows text, button, key and scroll params before mutation; prove caller-resolved path isolation through the real helper with a valid owned drag (#983).

- Rebuild native Windows input without caller `resolved*` fields, admit every drag vertex against current ownership, and forbid implicit action restore/foreground. Preserve UIA focus uncertainty and propagate all hit/ancestor identity failures (#983).

- Preserve native Windows uncertainty after post-delivery observation or value-read-back mismatch, and let active physical input clean up before bounded terminal exit. Exercise actual helper NDJSON in the disposable GUI fixture; require explicit browser `appName` and document `preserveFocus` foreground refusal (#983).
- Retain available native Windows failed-build diagnostics without masking the original error (#983).

- Refuse Windows ref-coordinate input when current UIA identity, bounds, hit testing or desktop/session permissions cannot be verified. Never substitute cached coordinates or reused AutomationIds. Add scoped discovery, bounded fresh selected-window capture, idempotent restore and a cross-process physical-input mutex; advertise guarded-helper capability without changing protocol `4`. Add disposable native Windows fixture/build artifacts, with real WSL and multi-monitor acceptance still outstanding (#983, refs #673).

- Settle the fake-helper socket self-test when a connection closes before reply, so restart polling can retry rather than wait on an unresolved request (nredd/pi-harness#835).

- Windows helper commands now reject promptly with `Operation aborted.` for post-write cancellation, clear the pending request, timer and listener on every completion/write-error path, and ignore late replies. This cancels the local wait, not native work already sent (nredd/pi-harness#750).
- Browser `act_ui` rejects ref-only `moveMouse` with `invalid_args` instead of sending absent coordinates to CDP; use explicit `x`/`y`. Empty browser `keypress` rejection now carries `invalid_args`. Both fail before any batch delivery or epoch change; desktop behavior is unchanged (nredd/pi-harness#748).
- Linux and Windows helper `command()` and macOS `daemonCommand()` now reject at once with `Operation aborted.` when the `AbortSignal` is already aborted, instead of sending the request to the helper and waiting out the command timeout (an abort event never re-fires for a signal that is already aborted). Linux and Windows also re-check after the install check and helper start, so a signal aborted during startup sends nothing (nredd/pi-harness#735).
- Browser `act_ui` rejects a `keypress` with no `keys` (missing, empty or not an array) with "keypress.keys must contain at least one key." before the write epoch advances, like desktop states; it used to report success without sending a key (nredd/pi-harness#748, keypress half).
- A macOS helper that drops the socket mid-command (crash, restart) now rejects the command at once with a `HelperTransportError` coded `helper_disconnected`, instead of stalling for the full command timeout (15 s by default, longer for `axWaitFor`) and reporting a timeout. A late `close` after a reply, timeout, abort or error cannot settle the command twice. The Windows helper had the same gap (an exited helper left requests pending until their timeout) and now rejects them with the same code when its process closes; Linux rejected pending requests on process `exit`, which can fire while stdout still holds a complete reply (a command that succeeded was reported as failed); it now fails them on `close`, after stdout is drained, and still forgets the child on `exit` so the next command respawns. Linux and Windows also frame each helper process's stdout with its own line buffer, so a dead helper's partial line can no longer be glued onto its successor's first reply (nredd/pi-harness#725).
- `search_ui` and `expand_ui` on a browser state no longer escalate to desktop OCR or a scoped look, which failed with "No current controlled window"; they return the cached outline result. Desktop `wait_for` with an empty or whitespace `stateId` returns the coded "No observation state is available" error instead of a raw `TypeError` (nredd/pi-harness#722).
- `observe_ui` folded summaries pluralize unnamed-role children correctly: `1 nodes` / `2 nodess` -> `1 node` / `2 nodes` (nredd/pi-harness#702).
- Linux under WSL2 (detected from `WSL_DISTRO_NAME`, `WSL_INTEROP` or `/proc/version`): `find_roots` with no (or no matching) roots and `observe_ui`/`act_ui`/`search_ui` with no frontmost window now say that Windows host windows are not reachable from the WSL2 guest and name nredd/pi-harness#668, instead of the bare "No roots"/"No frontmost window" text. Native Linux messages are unchanged. No Windows bridge is added (nredd/pi-harness#672).
- macOS wheel scrolling (`desktop_input` and the `act_ui` wheel fallback) now scrolls right for positive `scrollX`, matching the AX scroll-bar path and `scrollY`; it scrolled left before. The wheel mapping is the pure `scrollWheelCounts`, revert-proved; it clamps deltas to the `Int32` range so an extreme `scrollX`/`scrollY` no longer traps the helper. Linux and Windows were already correct. Upstream injaneity/pi-computer-use has the same bug (nredd/pi-harness#650).
- `act_ui` validates every action before the write epoch advances, so a rejected request (e.g. `keypress` without `ref`, or `typeText`/`keypress` under strict headless on macOS) no longer stales the `stateId`, and a batch that fails this validation at a later step delivers nothing (upstream injaneity/pi-computer-use#112, nredd/pi-harness#637).
- macOS `typeText` types punctuation and letters correctly on non-US keyboard layouts and input methods: a physical US key code is used only when the active layout produces that exact character (upstream #113).
- macOS `act_ui` `scroll` moves SwiftUI/AppKit scroll areas by writing their `AXScrollBar` value instead of reporting success with no movement. The bar is written only for the target's own scroll area (or one an AX hit test resolves to), so inner wheel-scrollable regions still use the wheel (the hit test queries the target's own app, so covered windows work), and with both `scrollX` and `scrollY` an unwritten axis is carried on rather than reported as handled. A write the app accepts but has not yet applied is never doubled by the wheel and reports `unknown`; if the wheel leg for the remaining axis then fails, the act reports `unknown` with the bar evidence and the error instead of throwing, so a retry cannot scroll the written axis twice (upstream #114).
- Linux `launch_browser` starts the managed browser headless when no `DISPLAY` or `WAYLAND_DISPLAY` is set, instead of timing out waiting for CDP; `PI_COMPUTER_USE_MANAGED_BROWSER_HEADLESS=0|1` overrides, and `--no-sandbox` is added only for root (upstream #104).

### Changed

- Removed the `PI_COMPUTER_USE_DELIVERY_POLICY` / `PI_COMPUTER_USE_EVENT_DELIVERY` reader and its docs: no `act_ui` path consulted it (`helperAct` always passes its own policy), so it never changed delivery. `observe_ui` no longer resolves a numeric window id or a text query as `root`: `RootSelector` is a string and only an exact `@rN` ref was ever reachable through the schema. Direct callers that pass a non-string `root` now get the exact-`@rN` error instead of a window-id lookup (nredd/pi-harness#709, Refs #645).
- `observe_ui`, `act_ui`, `wait_for`, `navigate_browser`, `evaluate_browser` and `launch_browser` no longer put the full serialized outline in `details.outline`, so it stops landing in every Pi session file. Measured on a synthetic 2801-node tree: `observe_ui` details 1,305,024 -> 4,422 bytes per result. Desktop outlines move to `<agent dir>/cache/pi-computer-use/outlines/` keyed by `stateId` (owner-only files, newest 512 kept); session restore reads them back, still restores sessions written with the inline outline, and skips a state whose entry was evicted so its `stateId` reports the unavailable-or-evicted error (upstream injaneity/pi-computer-use#115, nredd/pi-harness#648).
- A `launch_browser` aborted while waiting its turn no longer starts a browser. Tool-path launches enter the managed-browser lifecycle before session shutdown drains readiness, without holding the readiness queue for the rest of the tool call (nredd/pi-harness#543).
- Linux: helper stdin errors reject in-flight requests and stop the failed helper instead of causing an uncaught stream exception (nredd/pi-harness#561).
- `launch_browser` gives the managed browser a private `fs.mkdtemp` profile dir (`pi-<browser>-cdp-XXXXXX`), removed when the browser exits, instead of the fixed `os.tmpdir()/pi-<browser>-cdp-<port>`. On a host with several accounts sharing `/tmp`, another account could own that name, so the launch failed waiting for CDP, or pre-seed it with a planted profile. Session shutdown now waits up to 5s for the managed browser to exit (then SIGKILLs it) and removes the profile before returning, and an `exit` hook kills the browser and removes the profile on a hard exit, so quitting Pi no longer leaves the profile and its cookies behind. Removal failures log under `NODE_DEBUG=pi-computer-use` (nredd/pi-harness#508).
- `launch_browser` now stops the previous managed browser on relaunch, and its own browser when the CDP wait fails or is aborted, the same way session shutdown does (SIGTERM, then SIGKILL after 5s) and removes the profile dir before returning, so a browser that ignores SIGTERM no longer keeps running with its profile until Pi exits. The profile dir is created only after the previous browser is stopped, and a failed `spawn` attempts to remove the new profile dir before rethrowing. Launches and session shutdown now take turns on the managed browser: a concurrent `launch_browser` stops the browser the earlier one started, and shutdown waits for a launch in flight and then stops the browser it started, so neither leaves a browser running with its profile until Pi exits (nredd/pi-harness#523).
- macOS: `scripts/build-native.mjs`, `scripts/setup-helper.mjs` and the INV-8/INV-17 `swiftc` invariants give `swiftc` a private `fs.mkdtemp` module cache, removed after use, instead of a fixed `os.tmpdir()` name. On a host with several accounts sharing `/tmp`, the first account owned the fixed dir and every other build failed with `Permission denied`. Each helper build now starts with a cold module cache (nredd/pi-harness#506).
- Tests: the `node:test` files and the non-live `check-*.mjs` assertion suites now run under Vitest from `test/` (`npm test`, through the repository launcher and home guard), with a report-only Istanbul coverage signal. Repository gates (`check-commit-messages`, `check-sync-reverts`, `check-upstream-sync`, `check-package-assets`, `check-docs*`) stay CLIs, and the `test:*` scripts keep their names. `npm test` no longer runs `typecheck`, `docs:check`, `test:linux-native` or `test:macos-live`; they still run under `npm run check` (nredd/pi-harness#347).
- Tests: `check-linux-native`, `check-macos-helper-live` and `check-windows-build-scripts` are now `test/linux-native.test.mjs`, `test/macos-helper-live.test.mjs` and `test/windows-build-scripts.test.mjs`, with the same platform and opt-in gates, and `npm test` collects them (`windows-build-scripts` stays opt-in behind `PI_CU_WINDOWS_SCRIPTS=1`, set by `test:windows-scripts`) (so `npm run check` no longer chains `test:linux-native` or `test:macos-live`). The live Linux scenario moved to `test/linux-live.test.mjs`; `check-linux-live.mjs` now only starts the D-Bus session and runs it there. `test:macos-live` drives its own helper instance on the test home's socket instead of restarting the shared daemon (nredd/pi-harness#347).
- Prepare `0.6.0` from upstream main `67e9e2f77643f84605b738a3198048a88e92190e`, retaining all desktop tools and Linux support. `observe_ui` now defaults to compact controls (`detail: "outline"` restores structure); opt-in macOS activity glow and upstream Linux/Windows fixes are included. See `UPSTREAM.md` for carried patches, checks, signing decisions, and rollback.
- Linux: the package now ships the locked `native/linux/bridge-rs` crate source for the opt-in `PI_COMPUTER_USE_ALLOW_BUILD=1` build (`cargo build --locked` into `${XDG_CACHE_HOME:-~/.cache}/pi-computer-use/linux-bridge-target`). An existing helper is probed (protocol 4, architecture invariants) and accepted without setup; a stale or broken one is replaced and re-probed. Fixes a setup failure on every Pi load (nredd/pi-harness#140).


## [0.1.7]


<!-- Preserved release notes -->

# v0.1.7 — The Stealth Frontier Update

## User-facing value proposition

People of Pi: `pi-computer-use` remains ahead of Codex computer use. v0.1.7 adds Pi-only wins:
- AX-first `scroll`, `keypress`, and `drag`
- Safari/Chrome URL entry without raw Enter
- `/computer-use` browser + stealth config
- frontier AX benchmarks

## Changelog

### AX-first execution improvements

- Collapsed more Accessibility behavior into the existing tools, so agents keep using normal actions instead of choosing between AX-specific and coordinate/vision-specific tools.
- `scroll` now tries AX scrolling by ref or hit-tested point before falling back to pointer scrolling.
- `keypress` now tries semantic AX actions before raw keyboard input:
  - Enter/Return: AX confirm or press
  - Escape/Esc: AX cancel
  - Space/Spacebar: AX press
- `keypress` can now map Enter/Escape to likely default/cancel buttons in the current window when the focused element does not expose a semantic action.
- `drag` can now adjust AX controls that expose increment/decrement actions, while preserving pointer drag fallback in default mode.
- AX target hints now include additional capabilities such as `scroll` and `adjust`.

### Browser stealth improvements

- Browser address-field workflows now have an AX-first fast path using the normal tool sequence:
  - `keypress({ keys: ["Command+L"] })`
  - `type_text({ text })`
  - `keypress({ keys: ["Enter"] })`
- For Safari and Chromium-family browsers, the pending address is opened without raw Enter fallback when possible.
- Browser address SOTA benchmark cases now pass as stealth-compatible for Safari and Google Chrome in the local validation run.

### User-visible safety config

- Added simple user/project config files:
  - `~/.pi/agent/extensions/pi-computer-use.json`
  - `.pi/computer-use.json`
- Added `browser_use` config to allow or block browser control.
- Added `stealth_mode` config to require background-safe AX execution.
- Added `/computer-use` command to show effective config and config sources.
- Added environment overrides:
  - `PI_COMPUTER_USE_BROWSER_USE=0|1`
  - `PI_COMPUTER_USE_STEALTH_MODE=0|1`
  - `PI_COMPUTER_USE_STEALTH=1`
  - `PI_COMPUTER_USE_STRICT_AX=1`

### Robustness and diagnostics

- Added stale AX-ref recovery for `click(ref)`, `set_text(ref)`, and `scroll(ref)` using refreshed role/label/capability/position matching.
- Added structured image fallback reasons in tool result details, including fallback recovery, sparse AX coverage, unlabeled targets, duplicated labels, and browser wait verification.
- Shortened post-action settle delays for AX-only operations to make stealth mode more responsive.
- Tightened browser address pending-state handling so pending address text is scoped to the originating browser pid/window.

### Benchmark and QA

- Promoted `benchmarks/qa.ts` into a SOTA/Pareto-frontier benchmark rather than only a regression smoke test.
- Added frontier capability probes for:
  - AX scroll refs
  - AX adjustable refs
  - browser address AX workflows
- Split core regression gates from frontier capability metrics:
  - `coreAxOnlyRatio`
  - `coreVisionFallbackRatio`
  - `capabilityTotal`
  - `capabilityExecuted`
  - `capabilityPassRatio`
  - `capabilityStealthRatio`
- Strict browser bootstrap refusal is now treated as an expected skip, not a benchmark failure.
- Removed the legacy manual QA script so the benchmark is the single QA authority.

### Cleanup

- Removed stale native AX helper paths that were no longer called.
- Removed legacy manual QA script and README references to manual QA snapshots.

## Validation snapshot

Default benchmark:

```json
{
  "executed": 22,
  "passed": 22,
  "failed": 0,
  "coreAxOnlyRatio": 0.85,
  "coreVisionFallbackRatio": 0.15,
  "stealthCompatibleRatio": 0.682,
  "capabilityTotal": 12,
  "capabilityExecuted": 2,
  "capabilityPassRatio": 1,
  "capabilityStealthRatio": 1
}
```

Strict/stealth benchmark:

```json
{
  "executed": 10,
  "passed": 10,
  "failed": 0,
  "axOnlyRatio": 1,
  "coreAxOnlyRatio": 1,
  "visionFallbackRatio": 0,
  "coreVisionFallbackRatio": 0,
  "stealthCompatibleRatio": 1
}
```

Notable frontier cases:

```text
Safari-sota-address-ax         PASS  variant=stealth stealthCompatible=true
Google Chrome-sota-address-ax  PASS  variant=stealth stealthCompatible=true
```

## Known benchmark fixture gaps

- AX scroll and AX adjustment are implemented, but the current local app matrix did not expose suitable scroll/adjust refs during validation.
- A future native benchmark fixture should add deterministic scrollable, adjustable, and popup/menu controls.



## [0.2.0]


<!-- Preserved release notes -->

# v0.2.0 — The Confidence Release

v0.2.0 focuses on reliability, release safety, and function-schema compatibility.

## Highlights

- Fixes the `drag` function schema error reported by function-call validators:
  - `Invalid schema for function 'drag': [{'type': 'number'}, {'type': 'number'}] is not of type 'object', 'boolean'`
- Removes tuple-style `drag.path` points from the public tool schemas so generated JSON Schema no longer emits array-form `items`.
- Adds strict TypeScript checking via `npm run typecheck`.
- Adds a schema compatibility regression check via `npm run test:schema`.
- Adds `npm test` as the combined local verification command.
- Adds GitHub Actions CI to run checks on pushes and pull requests.

## Tool schema change

`drag.path` should now be provided as object points:

```json
{
  "path": [
    { "x": 10, "y": 20 },
    { "x": 100, "y": 200 }
  ]
}
```

Tuple-style points such as `[10, 20]` are no longer advertised in the tool schema because they can produce JSON Schema that some function-call providers reject.

## Validation

Validated locally with:

```bash
npm test
```

which runs:

```bash
npm run typecheck
npm run test:schema
```



## [0.2.1]


<!-- Preserved release notes -->

# v0.2.1 — the window update

## Changelog

### App and window discovery

- Added `list_apps()` so agents can inspect running apps before choosing a target.
- Added `list_windows({ app | bundleId | pid })` so agents can inspect controllable windows, titles, ids, geometry, and focus/visibility flags.
- `list_windows` now returns model-facing window refs such as `@w1`.
- Window discovery results include enough context for the model to choose the intended target without guessing from partial titles.

### Explicit window targeting

- `screenshot` now accepts explicit window targets:
  - `screenshot({ window: "@w1" })`
  - `screenshot({ window: 12345 })`
- Action tools now accept the same optional `window` selector, for example:
  - `click({ window: "@w1", ref: "@e1" })`
  - `keypress({ window: "@w1", keys: ["Enter"] })`
- Batched actions can be scoped to a top-level `window`, and per-action window mismatches are rejected with clear guidance.
- Tool results now include `target.windowRef` where available.

### State safety and stale-target guidance

- Replaced the public `captureId` field with `stateId`.
- Action tools that depend on the latest inspected state now accept `stateId` for stale-state validation.
- Tool result details now expose `capture.stateId` instead of `capture.captureId`.
- Stale state errors now point the model toward refreshing the correct window, e.g. `screenshot({ window: "@w1" })`.
- Stale AX-ref errors now explain that refs are scoped to the latest state and should be refreshed with `screenshot`.

### Window layout and visual control

- Added `arrange_window` for deterministic layouts before interaction.
- `arrange_window` supports presets:
  - `center_large`
  - `left_half`
  - `right_half`
  - `top_half`
  - `bottom_half`
- `arrange_window` also supports explicit frames with `x`, `y`, `width`, and `height` in screen points.
- Added native helper support for setting a target window frame through Accessibility.
- Added screenshot attachment control through `image: "auto" | "always" | "never"`.

### Multi-agent and multi-window safety groundwork

- Added per-window write queues so writes targeting the same window are serialized internally.
- This reduces the chance of conflicting writes when multiple flows target the same `@w` ref.
- Current Pi execution still keeps a global runtime lock around helper readiness/shared state, so this is groundwork rather than full parallel multi-window execution.

### Scroll diagnostics and recovery

- Scroll failures now preserve the best available AX failure reason.
- Strict AX scroll failures include the AX reason when one is available.
- Coordinate fallback errors now provide clearer recovery guidance when an AX scroll path is unavailable.

### Docs, benchmark, and cleanup

- Updated README, usage docs, troubleshooting docs, and the computer-use skill for the new discovery/window/state workflow.
- Updated the benchmark harness to use `stateId` instead of the removed `captureId` field.
- Removed stale public `captureId` schemas and examples.
- Bumped package version to `0.2.1`.

## Validation snapshot

Default benchmark:

```json
{
  "executed": 9,
  "passed": 9,
  "failed": 0,
  "coreAxOnlyRatio": 1,
  "coreVisionFallbackRatio": 0,
  "axExecutionRatio": 1,
  "stealthCompatibleRatio": 1,
  "avgLatencyMs": 442,
  "avgNavigationLatencyMs": 519,
  "avgTargetingLatencyMs": 288,
  "batchPassRatio": 1
}
```

Configured benchmark gates passed:

```text
coreAxOnlyRatio       1 >= 0.8
avgLatencyMs          442ms <= 7500ms
avgTargetingLatencyMs 288ms <= 4000ms
```

Notable cases:

```text
Finder-targeting            PASS  variant=stealth stealthCompatible=true
Reminders-targeting         PASS  variant=stealth stealthCompatible=true
Helium-targeting            PASS  variant=stealth stealthCompatible=true
Helium-sota-address-ax      PASS  variant=stealth stealthCompatible=true
```

## Known follow-ups

- Per-window write queues are in place, but Pi tool execution still uses a global runtime lock around helper readiness and shared state. A future release can split read-only discovery/screenshot paths from write paths to unlock more true parallel multi-window execution.
- `image` mode is currently stored in runtime state during a tool call. This is safe with current sequential execution, but should become strictly per-call state before relaxing the global runtime lock.
- AX scroll and AX adjustment are implemented, but the current local benchmark app matrix did not expose suitable scroll/adjust refs during validation.



## [0.2.2]


<!-- Preserved release notes -->

Direct browser navigation and more reliable browser/window automation.

## Features

- Added `navigate_browser` to open a URL or search string directly in a targeted browser window.

## Changelog

- Added `navigate_browser` tool registration, docs, skill guidance, and bridge execution in `0e0111d`.
- Fixed browser window targeting by using native window refs across AX, mouse, scroll, drag, arrange, and capture paths in `0e0111d`.
- Fixed browser navigation stability with direct AppleScript-backed location opening in `0e0111d`.
- Fixed browser Apple Events JavaScript failures by surfacing a model-readable “Allow JavaScript from Apple Events” hint in `c53ba0b`.
- Fixed README Pi install/remove tag syntax from `#v0.2.1` to `@v0.2.1` in `41df92d`.
- Chore release notes by removing the old v0.2.1 proposition section in `485ac98`.

> “Don’t Panic.”



## [0.2.3]


<!-- Preserved release notes -->

Stronger AX-only semantic targeting and smoother macOS setup recovery.

## Features

- Added richer AX extraction diagnostics for inspecting semantic target coverage against the underlying AX tree.
- Added SSH-aware setup handling to guide remote sessions toward the GUI helper path when macOS permissions cannot apply to SSH-spawned helpers.

## Resolved issues

- Resolved [#10](https://github.com/injaneity/pi-computer-use/issues/10), where SSH-launched helpers could not satisfy macOS Accessibility/Screen Recording checks despite manual grants, by detecting SSH sessions and routing setup through the GUI helper path.
- Resolved [#9](https://github.com/injaneity/pi-computer-use/issues/9) with clearer setup and recovery guidance for Screen Recording and Accessibility permission grants.

## Changelog

- Added model benchmark matrix artifacts and reporting in `273aedf`.
- Added improved permission-granting setup UX in `dae7a24`.
- Added SSH connection detection that launches the GUI helper instead of relying on the SSH helper in `17c1eb7`.
- Fixed sparse AX target fallback so strong semantic text targets can remain image-free in `e38e6c8`.
- Fixed Firefox and other browser address-bar targeting by treating `AXComboBox` as a browser text field in `e38e6c8`.
- Refactored native AX target diagnostics, scoring, and text-input classification in `e38e6c8`.
- Chore improved setup onboarding copy in `5c01578`.

> “Time is an illusion. Lunchtime doubly so.”



## [0.2.4]


<!-- Preserved release notes -->

Pi namespace migration release.

## Changelog

- Bumped `pi-computer-use` to `0.2.4`.
- Updated Pi SDK peer dependencies and imports from `@mariozechner/*` to `@earendil-works/*`.
- Updated README install examples and Pi package links for the new release.

> “Mostly harmless.”



## [0.2.5]


<!-- Preserved release notes -->

macOS 12 compatibility release for the native helper.

## Changelog

- Added separate native helper variants: a macOS 14+ modern helper with ScreenCaptureKit and a macOS 12+ legacy helper using CGWindow/screencapture capture paths.
- Updated helper setup to select the appropriate helper variant automatically by macOS version, with `PI_COMPUTER_USE_HELPER_VARIANT=modern|legacy|auto` for troubleshooting.
- Rebuilt and packaged variant-specific arm64 and x64 helper prebuilts.
- Removed the bundled `computer-use` skill so model behavior is driven by tool descriptions, schemas, and helper feedback rather than packaged skill instructions.
- Updated helper build and development docs for variant builds.

> “The knack lies in learning how to throw yourself at the ground and miss.”



## [0.3.0]


<!-- Preserved release notes -->

Optional CDP acceleration and codebase cleanup release.

## Features

- Optional Chrome DevTools Protocol backend for Chromium-family browsers: set `PI_COMPUTER_USE_CDP_PORT` to a browser's `--remote-debugging-port` to get event-driven `navigate_browser` and browser console output piggybacked on tool results, with no change to the tool surface.

## Changelog

- Added the opt-in CDP backend with window-aware tab matching and console/exception capture.
- Hardened native bridge safeguards and tightened CDP and input guard cleanup.
- Removed the orphaned isolated-browser-window bootstrap path and dead activation plumbing from the bridge, and collapsed duplicated tool executor layers (~500 lines removed with no behavior change).
- Fixed the published package image path, which still pointed at `assets/img.jpg` after the file moved to `assets/reference/`.
- Untracked a committed local session transcript and cleaned up stale `.gitignore` entries.
- Aligned docs and tool prompt guidelines with the removed browser bootstrap behavior.

> "He felt that his whole life was some kind of dream and he sometimes wondered whose it was and whether they were enjoying it."



## [0.3.2]


<!-- Preserved release notes -->

Context-aware browser and desktop control release with leaner snapshots and stronger recovery tools.

## Features

- Context-first browser/desktop snapshots with explicit `browser_page` and `desktop_window` contexts, managed CDP browser launch, browser JavaScript evaluation, and browser-backed click/set_text/scroll/navigation.
- Source-classified macOS AX targets distinguish desktop AX, browser chrome AX, and web-content AX so chrome-only browser trees trigger recovery instead of looking like useful document content.
- Scoped desktop AX snapshots, paginated `read_text`, `wait_for`, action `responseMode: "confirmation"`, and reduced fallback screenshots improve token efficiency and recovery loops.

## Changelog

- added context discovery, CDP snapshots/actions, and managed browser contexts in `0811299`.
- added browser/web-content AX source classification and browser-chrome-only diagnostics in `9d4b54d`.
- added scoped AX tree snapshots and stronger model guidance for focused inspection in `0811299`.
- added paginated/cached text extraction for desktop AX and browser contexts in `b446664`.
- added compact AX text previews to prevent long target values from bloating tool results in `c8fa6f3`.
- added `wait_for` for desktop AX and browser-context condition polling in `97a764f`.
- added reduced automatic screenshot payloads with preserved coordinate scaling in `1435dd9`.
- fixed ScreenCaptureKit helper builds so the deprecated `CGWindowListCreateImage` fallback is not compiled into the modern helper in `644b473`.
- chore updated CI audit to omit auto-installed peer dependencies so release checks focus on this package's production dependency surface in `11b1f50`.

> "Time is an illusion. Lunchtime doubly so."



## [0.4.0]


<!-- Preserved release notes -->

Stable helper permissions and rebuilt observe/act architecture release.

## Features

- Reworked the computer-use flow around atomic `observe` snapshots, searchable folded outlines, scoped inspection, and helper-owned `act` transactions.
- Moved macOS permission attribution to the canonical `/Applications/pi-computer-use.app` helper identity so Accessibility and Screen Recording grants attach to the right app.
- Improved input delivery, grounding, helper-side preflight, execution feedback, and permission recovery guidance.
- Added signed helper release packaging so installs can preserve macOS TCC grants across helper updates.

## Changelog

- added the rewritten computer-use look and act architecture in `c3b1da6`.
- refactored helper app permissioning around the canonical signed app identity in `ed1098e`.
- added improved input delivery and grounding in `d4f4fac`.
- consolidated architecture documentation in `c44a6a6`.
- simplified the computer-use introduction in `d45aabf`.
- hardened CI checks and split the npm audit workflow in `25d85ff`.
- added release staging for the signed helper before npm publication in `f1b22be`.
- moved release publishing through npm trusted publishing in `d6ebbf0`.
- chore prepared the v0.4.0 release in `606a621`.

> "Don't Panic."



## [0.4.1]


<!-- Preserved release notes -->

Root-forest desktop control architecture release.

## Features

- Reworked the public desktop flow around root refs, atomic observe snapshots, searchable folded outlines, scoped inspection, and typed helper-owned act transactions.
- Added root delta reporting and adaptive settling so helpers can report appeared, closed, and focused roots without extra bridge-side sleeps.
- Hardened macOS root handling for sheets, dialogs, menus, focused windows, transient root identity, and snapshot-authoritative delta settling.
- Preserved stable macOS helper permissions across rebuilds and releases by avoiding unnecessary helper app replacement.

## Changelog

- fixed release workflow commit validation, changelog generation, and dependency metadata in `9b4e2ee` and `ee81b3d`.
- split the platform backend seam and made observe/act result contracts explicit in `6d4d393`, `f42d47b`, `b497ab8`, `4e342fd`, and `fd76ef4`.
- added the cubench Pi client for behavioral benchmarking in `42a9cb9`.
- moved macOS permission handling behind the platform seam and restored permission constraints in `5ae0945` and `26376f3`.
- removed the ignored `set_text` method parameter in `03822a7`.
- refactored the desktop targeting model from windows to roots in `b1ae46e`.
- completed the root-forest platform seam and macOS helper behavior in `deb29fc`.
- preserved helper TCC grants when the signing identity is unchanged in `2c42013`.
- fixed macOS transient root identity and sheet discovery in `212b74c` and `4c8da3a`.
- added AXObserver-driven root deltas with snapshot fallback in `f179eea`.
- optimized settle behavior when helpers report their own delta source in `d3ae90f`.
- fixed macOS root deltas to use snapshot-authoritative CG-poll early exit in `022a280`.
- chore prepared the v0.4.1 release.

> "The ships hung in the sky in much the same way that bricks don't."



## [0.4.2]


<!-- Preserved release notes -->

Windows root-forest bridge and release-pipeline support.

## Features

- Added first-class Windows support: a Rust UIA bridge, TypeScript Windows backend/helper integration, root-forest observation, screenshot capture, UIA grounding, act dispatch, and scoped root deltas.
- Added Windows native build and install flow, including `build-native.mjs --platform windows`, postinstall prebuilt installation, optional source-build fallback, and release-pipeline injection of `prebuilt/windows/windows-bridge.exe`.
- Kept the platform seam neutral while aligning macOS and Windows around `find_roots`, `observe_ui`, and `act_ui` root-forest contracts.
- Expanded Windows documentation, troubleshooting, development notes, and README coverage.

## Changelog

- refactored platform contracts and call sites for a platform-neutral root-forest seam across `src/platform/*`, `src/bridge.ts`, `src/contract.ts`, and `extensions/computer-use.ts` in `ec6395c`.
- fixed CI invariants for the simplified seam and bounded macOS semantic-tree walking in `ebfc888` and `4cf8b41`.
- renamed public tools from `find`, `observe`, and `act` to `find_roots`, `observe_ui`, and `act_ui` across extension schemas, docs, and bridge code in `41b6f5b`.
- added the Windows Rust bridge crate, protocol/state/ref tests, UIA traversal, capture, input dispatch, and window helpers under `native/windows/bridge-rs` in `8f429f3`, `c903522`, and `c04bb4f`.
- wired Windows backend selection, helper spawning, setup/install behavior, build scripts, and static platform checks in `96664eb`, `0c9ec73`, `84743d5`, and `2f3f47b`.
- fixed Windows UIA occlusion, ancestor comparison, delta scoping, ref lookup performance, seam annotations, and grounding metadata in `d8d7b41`, `174ad69`, and `495b4be`.
- documented Windows root-forest acceptance, live UIA acceptance, configuration, troubleshooting, and README support in `b34f987`, `8e8ed9b`, and `3984f04`.
- updated release validation and packaging so docs/perf commits are accepted, Rust build artifacts stay out of npm, and the release pipeline publishes `windows-bridge.exe` alongside macOS helper assets in `c563352`, `8877f00`, and `2f3f47b`.

> "Don't Panic."



## [0.4.3]


<!-- Preserved release notes -->

Simpler diff-first computer use with parallel tasks, a ghost cursor, and more reliable batched actions.

## Features

- Added a configurable native ghost cursor so agents can show pointer movement without taking over the user's physical cursor.
- Added diff-first resulting views with stable references, explicit full-view fallbacks, and immutable resource-keyed state.
- Added parallel native transports and resource-keyed scheduling so independent roots can progress concurrently.
- Consolidated action preparation, execution, verification, and batching behind one agent-facing contract.

## Changelog

- added the macOS ghost cursor overlay with headless-safe configuration and native cursor ownership.
- refactored observation state into focused action, state, and view modules while removing superseded compatibility paths.
- added diff-first resulting views and authoritative post-action reconciliation for exact text entry.
- improved web and coordinate action reliability by foregrounding only when pointer focus is required.
- aligned strict headless behavior across macOS and Windows with accessibility-only initial actions.
- added runtime, architecture-invariant, platform, packaging, and Cubench regression coverage.

> "Time is an illusion. Lunchtime doubly so."



## [0.5.0]


<!-- Preserved release notes -->

Linux computer use, safer native actions, and tighter state and output boundaries.

## Features

- Added Linux desktop support through AT-SPI2, with X11 window discovery, capture, focus, and guarded XTEST input.
- Added native Linux x64 and arm64 helpers to npm and GitHub release artifacts.
- Added Linux-aware managed browser discovery with explicit Chrome and Helium executable overrides.
- Added pull-request CI for Linux x64 tests, linting, formatting, and builds, plus native arm64 builds.

## Changelog

- added background-first semantic Linux observation, action, text reading, waiting, and progressive disclosure.
- added X11 window correlation, background capture, coordinate grounding, and foreground-only physical input fallback.
- documented the semantic-only native Wayland boundary and read-only portal capability diagnostics.
- improved post-action handling when an action closes its source root before a successor observation can be captured.
- hardened root identity resolution, bounded tool output, JSON-safe wait details, serialized native boundaries, and macOS helper installation.
- tightened the macOS ghost cursor lifecycle so it remains background-only and does not linger while idle.
- updated build dependencies and GitHub Actions while removing unused bridge symbols.

> "The future is already here — it's just not evenly distributed."



## [0.5.1]


<!-- Preserved release notes -->

Windows helper packaging verification and release reliability.

## Features

- Added npm package verification for macOS, Windows, and Linux native helpers before publication.

## Changelog

- prevented releases from publishing when the Windows helper is absent from the npm tarball.
- updated the development lockfile for the latest Pi dependency version.

> "A release should verify the files it ships."
