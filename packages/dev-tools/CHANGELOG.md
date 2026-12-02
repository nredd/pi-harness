# Changelog

## [Unreleased]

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

