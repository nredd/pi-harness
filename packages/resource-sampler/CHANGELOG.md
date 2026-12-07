# Changelog

## [Unreleased]

## [0.3.0] - 2026-12-05

### Changed
- Make `memory.usage` the one macOS memory accounting: add `appBytes`, `wiredBytes`, `compressedBytes`, `cachedBytes` and `freePagesBytes` from the same `vm_stat` read as `usedBytes`, and a `memory.pressureLevel` (`normal`/`warn`/`critical`) from `kern.memorystatus_vm_pressure_level`, read with swap in one `sysctl` ([#1674](https://github.com/nredd/pi-harness/issues/1674)).


### Fixed
- Run Darwin host memory (`vm_stat`, `sysctl vm.swapusage`) under its own `maxMemoryDurationMs` budget (default 1000ms) before the process scan, so a loaded host no longer starves it of the 250ms scan window or the scan of its own ([#1673](https://github.com/nredd/pi-harness/issues/1673)).

## [0.2.2] - 2026-12-02

- Move tests from `test/` to `tests/` and add this changelog (#878).
- Update the packaged `README.md`; the sampler source is unchanged.
