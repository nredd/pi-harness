# Scripts

`make check-scripts-python` runs the Python scripts gate, including 100% line and branch
coverage. Native-lint unit tests use fake executables in temporary isolated tool prefixes.

Real-tool smoke tests use worktree-local `.native-lint`, never `PATH`. Run
`make install-lint-tools` to install the pinned tools. If a required executable is absent,
its smoke tests name the missing tool and skip only when both `CI` and `GITHUB_ACTIONS`
are unset. The Windows bootstrap receipt smoke test needs only `pwsh`.
`make check-native-lint` always requires the pinned tools and fails if they are absent.
