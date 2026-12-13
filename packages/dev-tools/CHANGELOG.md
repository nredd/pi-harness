# Changelog

## [Unreleased]

### Changed
- Correct the README for stock Pi `1.9.0`: name the one exact registry runtime dependency (`@nredd/pi-resource-sampler`, not bundled), call Plan mode the `@nredd/pi-plan-mode` extension, and state that the stock session-fixture run is unverified until a hosted stock run.

## [0.10.0] - 2026-12-07

### Added
- Add read-only `js_test`, a Vitest runner for read-only agents analogous to `py_test`: runs the project's own `node_modules/vitest` under `node` (default) or `bun` by argv only (never `npx`, an install or an npm script, so a package `pretest` is not run and the result says so), coverage off, disposable `HOME` and `TMPDIR`, states `passed`, `failed`, `no-tests`, `error`, failures only, bounded output; Plan admits it by its `READ_ONLY` annotation, and no agent is granted it yet ([#1675](https://github.com/nredd/pi-harness/issues/1675)).


### Changed
- Cover child stdin errors deterministically with a test-only fixture and Node/Bun coverage hits. No runtime change ([#1667](https://github.com/nredd/pi-harness/issues/1667)).
- Lead `resource_snapshot` memory with used and available (macOS App + Wired + Compressed from the sampler, Linux total minus `MemAvailable`) and the macOS `kern.memorystatus_vm_pressure_level`; drop `parseMacAvailable`, the `vm_stat` and `memory_pressure -Q` spawns, the `free pages` headline and the `run` test seam ([#1674](https://github.com/nredd/pi-harness/issues/1674)).
- Pin published `@nredd/pi-resource-sampler@0.3.0` exactly (was `0.2.1`), so `resource_snapshot` reports the macOS memory categories, swap and pressure level the sampler now provides, and macOS host memory now runs under the sampler's own budget so a busy process scan no longer blanks it, at the cost of up to 1 s more per scan (worst case about 23 s) ([#1701](https://github.com/nredd/pi-harness/issues/1701)).

## [0.9.0] - 2026-12-02

### Added
- Add read-only GitHub tools `gh_issue_view`, `gh_issue_list`, `gh_pr_view`, `gh_pr_list`, `gh_pr_diff`, `gh_pr_checks`, `gh_run_view` and a GET-only `gh_api`, annotated read-only for Plan mode, with no mutation path, token redaction, bounded output and a rate-limit reset hint instead of retries ([#1512](https://github.com/nredd/pi-harness/issues/1512)).


### Changed
- Move the tests to `tests/` and every non-test file (tool host, wrapper fixture, child-process programs, diagnostics) into `tests/fixtures/`; `src/resource/index.ts` is now covered by `tests/resource/index.test.ts`. No runtime change ([#877](https://github.com/nredd/pi-harness/issues/877))
- Test against the pinned core `v1.3.0-nredd.13` release tarballs. ([#1041](https://github.com/nredd/pi-harness/issues/1041))


### Fixed
- Remove test scratch directories when the owning test or suite finishes ([#1064](https://github.com/nredd/pi-harness/issues/1064)).
- Resolve the merge pre-commit shim runtime at commit time, falling back to the `node` on PATH and naming a stale startup path ([#1421](https://github.com/nredd/pi-harness/issues/1421)).
- Reject duplicate `vm_stat` page-size headers rather than report an ambiguous available-memory estimate ([#1470](https://github.com/nredd/pi-harness/issues/1470)).

