# Coverage

[The accountant](../scripts/coverage.py) is the single place that decides whether coverage passes. Producers collect evidence on their own hosts. The GitHub `Coverage` job runs once on Linux x64. Every OS, engine and report is checked independently. A failing test or consumer remains a separate failed package check.

## Reading a result

A pass means every measured line, statement, function and branch has zero misses for each required JavaScript or TypeScript report. Python requires branch collection and zero missed statements and branches. The checker compares integer counts, so a rounded 100% cannot hide one miss.

The table in the job summary identifies each package and host, its verified signals and line counts. A same-repository PR also receives one updated summary comment. Computer-use retains its zero-miss JavaScript and async checks. Native Linux Rust and macOS Swift measurements are advisory while desktop coverage is incomplete. They must still contain the expected sources. There is no Windows or separate WSL2 producer (WSL2 runs locally as `linux` and is not a separate CI target).

| Producer | Evidence |
| --- | --- |
| Every package | Separate Vitest Node and Bun JSON summaries with LCOV for inspection |
| plan-mode and subagents | Build helpers exercised during real runtime builds. Plan-mode measures the shared builder. |
| subagents | Workflow examples on Node and Bun |
| preset | JS/TS unit and host specialist surface tests in both engines |
| computer-use | Async checks, the stock Pi launcher and the Python GTK fixture. Native reports come from Linux x64 LLVM and macOS headless Swift. |
| Integration (pinned) | Workspace Vitest configurations on Node and Bun. Both engines also start a real stock Pi session. |
| Scripts | The package checker, coverage accountant, installer and doctor, measured by pytest with coverage.py |

`Integration (latest)` runs the same tests against npm's current Pi release. It is an independent
compatibility check. Only the pinned installation supplies the Integration report for coverage.

The accountant compares the checkout’s JS and TS sources with the files present in each report.
Vitest instruments the full workspace source tree, apart from declarations and the separately
measured runtime builder. Istanbul omits types and re-exports with no executable statements.
V8 can return zero counters for these same modules. Only the named modules in `DECLARATIVE`
may disappear or have all-zero counters. Their executable statements are still checked.
The suite checks its own Vitest configuration too. Vitest automatically excludes its active
configuration and setup entry from instrumentation. The setup calls the measured test-lib home guard.

## Reproduction

After `make install`, run `make check`. For a targeted investigation run the package's `check`, look at `packages/<name>/coverage/<signal>/lcov.info`, then rerun `make check-coverage` with all package, Integration and Scripts reports present. Use `make clean` before rebuilding if diagnosing stale local output.

Hosted artifacts are named with the package, host, run ID, attempt and tested commit. To replay a PR run, use a clean checkout of that head and substitute its actual identifiers.

```sh
uv sync
gh run download "$RUN" --pattern "reports-*-$RUN-$ATTEMPT-$SHA" --dir artifacts
REPORT_ID="$RUN-$ATTEMPT-$SHA" uv run --no-sync python -m scripts.coverage linux-x64
```

For a full run append `linux-arm64 macos-arm64` to the command. Use an empty `artifacts/` directory for each replay. Missing or unexpected producers, missing engines, mismatched source sets, duplicate source identities, inconsistent totals and partial counters fail the check. Rerun the whole workflow to produce a fresh, complete set for a new attempt. `artifacts/coverage.md` records the result even on failure.
