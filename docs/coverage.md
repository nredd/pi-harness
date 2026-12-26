# Coverage

[The accountant](../scripts/coverage.py) is the single place that decides whether coverage passes. Producers collect evidence on their own hosts. The GitHub `Coverage` job runs once on Linux x64. Every OS, engine and report is checked independently. A failing test or consumer remains a separate failed package check. On macOS one check covers every package, and its error line names the failed ones.

## Reading a result

A pass means every measured line, statement, function and branch has zero misses for each required JavaScript or TypeScript report. Python requires branch collection and zero missed statements and branches. The checker compares integer counts, so a rounded 100% cannot hide one miss.

The table in the job summary identifies each package and host, its verified signals and line counts. A same-repository PR also receives one updated summary comment. Computer-use retains its zero-miss JavaScript and async checks. Native Linux Rust and macOS Swift measurements are advisory while desktop coverage is incomplete. They must still contain the expected sources and, for Linux Rust, matching source-bound metadata.

### Windows Rust producer exclusion and historical LCOV reconciliation (`#1919`)

Before commit `097a1c82` (`#1761`), CI ran a `computer-use Rust (windows-x64)` job on `windows-2025` (MSVC) executing `node packages/computer-use/scripts/rust-coverage.mjs --crate windows --output packages/computer-use/coverage/native-windows` and uploading `computer-use-rust-windows-x64-<attempt>`. The retired `coverage/policy.json` and `scripts/coverage_accounting.py` validated paired `lcov.info` and `coverage.json` exports with `max_uncovered` set to `2899` lines / `311` functions (uncovered regions `4659` and `4656`, uncapped) across hosted main runs `45204703192` and `45210838089`. Its `mapped_totals` table across 13 `native/windows/bridge-rs/src/` files summed to `5735` lines / `675` functions after `#1386` refreshed `guard.rs` and `lib.rs` (PR runs `46789447287` and `46797573350`), while the prose note in that file still carried an earlier `5181` lines / `619` functions figure from main run `45009970545`.

Commit `097a1c82` retired the `windows-2025` CI job, `coverage/policy.json`, and `scripts/coverage_accounting.py`, replacing them with `scripts/coverage.py` over `linux-x64`, `linux-arm64`, and `macos-arm64`. By `794b2c2c`, 10 files under `packages/computer-use/native/windows/bridge-rs/src/` had changed (`+4426/-1031` lines) relative to `097a1c82~1`, so those historical hosted Windows LCOV receipts no longer reflect current source.

Owner decision (`#1919`): the Windows Rust coverage producer is **excluded** from CI and coverage accounting. CI has no Windows runner, and WSL2 runs locally as `linux` (`process.platform === "linux"`), which is not a separate CI target or Windows receipt. `packages/computer-use/scripts/rust-coverage.mjs --crate windows` remains available strictly for opt-in manual runs on native Windows hosts and refuses non-`win32` platforms.

### Native denominators, stale-accounting guards, and live-OS limits

For `linux-x64`, `scripts/coverage.py` validates `native-linux/metadata.json` (`crate: "linux"`, `platform: "linux"`, `arch: "x64"`, `tool: "cargo-llvm-cov <major>.<minor>.<patch>"`, and `sourceHashes` matching `Cargo.toml`, `Cargo.lock`, `src/`, and `tests/`, rejecting symlinks, special files, and missing input directories) before accepting `native-linux/coverage.json` (requiring a single `data` entry and the complete `src/` file set, omitting only declaration-only `lib.rs`). See [packages/computer-use/README.md](../packages/computer-use/README.md#checks-and-release) for `coverage:rust` CLI mechanics. For `macos-arm64` it requires `swift/summary.json` to list exactly the files in `packages/computer-use/native/macos/src/`; the headless tests in `native/macos/tests/` are not counted. `scripts/coverage.py` rejects unsupported host arguments (explaining the Windows exclusion for `windows-*`/`win32` targets) and rejects unexpected `native-*` or `swift` entries (such as a stale `native-windows/` file/directory or a `native-linux/` report on `linux-arm64`).

Prior to `097a1c82`, the retired `computer-use-linux-native` reference recorded `727` uncovered lines / `106` functions / `1245` regions on `ubuntu-24.04` runs `45225473086` and `45229504804` (`x11.rs` grew `+238/-1` by `794b2c2c`). Deterministic seams and fakes cover pure policy, protocol, state, journal validation, AT-SPI peer interactions, and Windows guard/ref/protocol logic; the remaining uncovered Rust code is dominated by thin live-OS adapters:

- Linux (`native/linux/bridge-rs/src/`): live `x11rb` X11/XComposite/XTEST/window calls and `#[ignore]` `live_x11_journal` in `x11.rs`, live session D-Bus/AT-SPI connections in `atspi.rs`, live session XDG Desktop Portal D-Bus connections in `wayland.rs`, process/signal/display wiring in `main.rs`, and root-only/filesystem error branches in `x11/release_journal.rs`.
- Windows (`native/windows/bridge-rs/src/`): `#[cfg(windows)]` Win32/UIA/GDI/`SendInput`/WTS/`CreateMutexW` adapters in `capture.rs`, `desktop.rs`, `input.rs`, `uia.rs`, `window.rs`, and `main.rs`.

Do not treat local Linux/WSL2 measurements or `x86_64-pc-windows-gnu` cross-compile checks as hosted CI or native Windows coverage receipts.

| Producer | Evidence |
| --- | --- |
| Every package | Separate Vitest Node and Bun JSON summaries with LCOV for inspection |
| plan-mode and subagents | Build helpers exercised during real runtime builds. Plan-mode measures the shared builder. |
| preset | JS/TS unit and host specialist surface tests in both engines |
| computer-use | Async checks, the stock Pi launcher and the Python GTK fixture. Native reports come from Linux x64 LLVM (`coverage.json` plus source-hashed `metadata.json`) and macOS headless Swift. Windows Rust is excluded (`#1919`). |
| Integration (pinned) | Workspace Vitest configurations on Node and Bun. Both engines also start a real stock Pi session. |
| Scripts | The package checker, coverage accountant, installer and doctor, measured by pytest with coverage.py |

`Integration (latest)` runs the same tests against npm's current Pi release. It is an independent
compatibility check. Only the pinned installation supplies the Integration report for coverage. `Context efficiency` runs
its fleet in child processes and supplies no report.

The accountant compares the checkout’s JS and TS sources with the files present in each report.
Vitest instruments the full workspace source tree, apart from declarations and the separately
measured runtime builder. Istanbul omits types and re-exports with no executable statements.
V8 can return zero counters for these same modules. Only the named modules in `DECLARATIVE`
may disappear or have all-zero counters. Their executable statements are still checked.
The suite checks its own Vitest configuration too. Vitest automatically excludes its active
configuration and setup entry from instrumentation. The setup calls the measured test-lib home guard.

## Reproduction

After `make install`, run `make check`. For a targeted investigation run the package's `check`, look at `packages/<name>/coverage/<signal>/lcov.info`, then rerun `make check-coverage` with all package, Integration and Scripts reports present. Use `make clean` before rebuilding if diagnosing stale local output.

Hosted artifacts are named with the package, host, run ID, attempt and tested commit. The macOS job checks every package and puts all their reports into one artifact, without a package in its name. To replay a PR run, use a clean checkout of that head and substitute its actual identifiers.

```sh
uv sync
gh run download "$RUN" --pattern "reports-*-$RUN-$ATTEMPT-$SHA" --dir artifacts
REPORT_ID="$RUN-$ATTEMPT-$SHA" uv run --no-sync python -m scripts.coverage linux-x64
```

For a full run add the macOS reports with `gh run download "$RUN" --name "macos-arm64-$RUN-$ATTEMPT-$SHA" --dir artifacts` and append `linux-arm64 macos-arm64` to the command. Use an empty `artifacts/` directory for each replay. Missing or unexpected producers, missing engines, mismatched source sets, duplicate source identities, inconsistent totals and partial counters fail the check. Rerun the whole workflow to produce a fresh, complete set for a new attempt. `artifacts/coverage.md` records the result even on failure.
