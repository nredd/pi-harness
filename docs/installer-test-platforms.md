# Installer transaction test platforms

`tests/integration/tests/runtime_fixtures.py::model_supported_platform` selects a logical, non-WSL Linux/x86_64 installation for synthetic transaction and authenticated-graph fixtures. The shared `Harness` and bounded child-process fixtures apply it explicitly. This keeps transaction tests usable on an ARM64/WSL development host without bypassing the real `require_unix_runtime()` call.

Platform-contract tests override those seams explicitly. A separate regression still requires the production guard to reject Linux/aarch64. Changing that guard (full installs) requires actual artifact/runtime evidence and is outside this fixture correction. Packages-only on Linux aarch64 is a separate contract: `test_installer_selection_reaches_a_graph_on_every_supported_host` models Darwin/arm64, Linux/x86_64 and Linux/aarch64 against the committed locks, and `.github/workflows/runtime-graph.yml` replays the source locks and probes graph selection natively on arm64. That is runtime-graph acceptance, not a published-snapshot `--packages-only` install, which waits for a promotion that carries the `linux-arm64` graph.

Checks:
- Model an ARM64/WSL pytest host, construct the transaction harness, and require the synthetic transaction to pass on its explicit Linux/x86_64 model.
- Invoke the real runtime guard for Linux/aarch64 and require rejection of a full install. `--packages-only` is admitted there in its own transaction namespace; see the platform section of `docs/install.md`.
- Require malformed-SHA refusal to name the malformed SHA, rather than accidentally pass on an earlier unsupported-host refusal.
- Require `install.select_runtime` to reach a graph for each packages-only platform and `pi-verify-host` to fail its `runtime-graph` stage where none exists.
- Run the complete integration suite with its existing coverage floor. Fixture success is not native ARM64 installer acceptance; the `Runtime graph` workflow is for the graph only.
