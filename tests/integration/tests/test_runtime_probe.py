"""Host selection of the promoted runtime graph, the step `--packages-only` runs after attestation.

References:
- https://github.com/nredd/pi-harness/issues/1710
"""

from __future__ import annotations

import runpy
import sys
from pathlib import Path

import pytest
from pi_release import install, runtime_probe
from pi_release.runtime_lock import SOURCE_LOCK, DependencyGraph, RuntimeLockError, RuntimeLocks
from pi_release.stack import Stack

from tests.runtime_fixtures import model_supported_platform

ROOT = Path(__file__).parents[3]
SHA = "a" * 40
HOSTS = [
    ("Darwin", "arm64"),
    ("Linux", "x86_64"),
    ("Linux", "aarch64"),
    ("Linux", "arm64"),
]


def promoted_asset() -> tuple[DependencyGraph, Stack]:
    """Build the promoted `dependency-graph.json` shape from the committed source locks.

    Returns:
        tuple[DependencyGraph, Stack]: the asset parsed as the installer parses it, and its stack.

    Raises:
        OSError: a committed source file cannot be read.
        ValueError: a committed source file fails validation.
    """
    stack = Stack.model_validate_json((ROOT / runtime_probe.STACK_FILE).read_bytes())
    runtime = RuntimeLocks.model_validate_json((ROOT / SOURCE_LOCK).read_bytes())
    asset = DependencyGraph(schema_version=1, source_sha=SHA, runtime=runtime)
    return DependencyGraph.model_validate_json(asset.model_dump_json()), stack


@pytest.mark.parametrize(("system", "machine"), HOSTS)
def test_installer_selection_reaches_a_graph_on_every_supported_host(
    monkeypatch: pytest.MonkeyPatch, system: str, machine: str
) -> None:
    """Regression: Linux/aarch64 had no graph, so the stack install refused it with exit 3."""
    model_supported_platform(monkeypatch, system, machine)
    graph, stack = promoted_asset()
    selected = install.select_runtime(graph, stack, SHA)
    assert set(selected) == {"core", "agent"}
    assert all(item.lock["packages"] for item in selected.values())


def test_installer_still_selects_original_targets_from_a_historical_asset(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A published two-platform asset keeps working on macOS arm64 and Linux x86-64, not on arm64 Linux."""
    graph, stack = promoted_asset()
    platforms = {key: value for key, value in graph.runtime.platforms.items() if key != "linux-arm64"}
    historical = DependencyGraph(
        schema_version=1,
        source_sha=SHA,
        runtime=RuntimeLocks(schema_version=1, stack_sha256=graph.runtime.stack_sha256, platforms=platforms),
    )
    for system, machine in (("Darwin", "arm64"), ("Linux", "x86_64")):
        model_supported_platform(monkeypatch, system, machine)
        assert set(install.select_runtime(historical, stack, SHA)) == {"core", "agent"}
    model_supported_platform(monkeypatch, "Linux", "aarch64")
    with pytest.raises(RuntimeLockError, match="No authenticated runtime graph for this platform"):
        install.select_runtime(historical, stack, SHA)


def test_installer_selection_refuses_a_foreign_source_and_an_unsupported_cpu(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The pinned source must match, and a CPU without a graph fails with the installer's message."""
    graph, stack = promoted_asset()
    model_supported_platform(monkeypatch, "Linux", "aarch64")
    with pytest.raises(RuntimeLockError, match="source SHA differs"):
        install.select_runtime(graph, stack, "b" * 40)
    model_supported_platform(monkeypatch, "Linux", "riscv64")
    with pytest.raises(RuntimeLockError, match="No authenticated runtime graph for this platform"):
        install.select_runtime(graph, stack, SHA)


@pytest.mark.parametrize(("system", "machine"), HOSTS)
def test_probe_reports_graphs_and_exits_zero(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], system: str, machine: str
) -> None:
    """The probe prints exactly the success line `pi-verify-host` looks for."""
    model_supported_platform(monkeypatch, system, machine)
    assert runtime_probe.main(["--root", str(ROOT), "--source-sha", SHA]) == 0
    assert capsys.readouterr().out == "runtime-graph: ok\n"


def test_probe_fails_on_a_host_without_a_graph(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], caplog: pytest.LogCaptureFixture
) -> None:
    """Acceptance must fail where the installer would, instead of passing on the dev-bundle plan."""
    model_supported_platform(monkeypatch, "Linux", "riscv64")
    assert runtime_probe.main(["--root", str(ROOT), "--source-sha", SHA]) == 1
    assert capsys.readouterr().out == ""
    assert "No runtime graph on this host: No authenticated runtime graph" in caplog.text


def test_probe_fails_on_a_missing_checkout(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    """An unreadable source file is a probe failure, not a traceback."""
    assert runtime_probe.main(["--root", str(tmp_path), "--source-sha", SHA]) == 1
    assert "No runtime graph on this host" in caplog.text


def test_probe_counts_locked_packages(monkeypatch: pytest.MonkeyPatch) -> None:
    """Counts exclude the root entry and cover both installation roots."""
    model_supported_platform(monkeypatch, "Linux", "aarch64")
    counts = runtime_probe.probe(ROOT, SHA)
    assert set(counts) == {"agent", "core"}
    assert all(count > 0 for count in counts.values())


@pytest.mark.parametrize(
    ("system", "glibc", "message"),
    [
        ("Linux", False, "unsupported libc: only glibc Linux is supported"),
        ("Linux", True, None),
        ("Darwin", False, None),
    ],
)
@pytest.mark.parametrize("packages_only", [True, False])
def test_preflight_refuses_musl_linux_with_a_clear_message(
    system: str, glibc: bool, message: str | None, packages_only: bool
) -> None:
    """musl (Alpine) is refused up front in every mode; glibc and macOS are unaffected."""
    machine = "x86_64" if system == "Linux" else "arm64"
    args = (system, machine, lambda name: f"/bin/{name}")
    if message is None:
        assert install.preflight(*args, wsl=False, packages_only=packages_only, glibc=glibc)
        return
    with pytest.raises(install.UnsupportedError, match=message):
        install.preflight(*args, wsl=False, packages_only=packages_only, glibc=glibc)


@pytest.mark.parametrize(
    ("system", "confstr", "expected"),
    [
        ("linux", "glibc 2.39", True),
        ("linux", "", False),
        ("linux", OSError("EINVAL"), False),
        ("linux", ValueError("unknown"), False),
        ("darwin", ValueError("unknown"), True),
    ],
)
def test_is_glibc_detects_by_the_c_library_not_the_distro(
    monkeypatch: pytest.MonkeyPatch, system: str, confstr: object, expected: bool
) -> None:
    """`CS_GNU_LIBC_VERSION` identifies glibc on any distro; musl lacks it; macOS is exempt."""

    def fake(name: str) -> str:
        """Model `os.confstr`.

        Parameters:
            name (str): configuration name.

        Returns:
            str: the modeled value.

        Raises:
            BaseException: the modeled failure.
        """
        assert name == "CS_GNU_LIBC_VERSION"
        if isinstance(confstr, BaseException):
            raise confstr
        assert isinstance(confstr, str)
        return confstr

    monkeypatch.setattr(install.sys, "platform", system)
    monkeypatch.setattr(install.os, "confstr", fake)
    assert install.is_glibc() is expected


def test_module_entry_point_exits_with_the_probe_status(monkeypatch: pytest.MonkeyPatch) -> None:
    """`python -m pi_release.runtime_probe` (the CI cells' command) exits with `main`'s status."""
    model_supported_platform(monkeypatch, "Linux", "aarch64")
    monkeypatch.setattr(sys, "argv", ["runtime_probe", "--root", str(ROOT), "--source-sha", SHA])
    monkeypatch.delitem(sys.modules, "pi_release.runtime_probe")
    with pytest.raises(SystemExit) as caught:
        runpy.run_module("pi_release.runtime_probe", run_name="__main__")
    assert caught.value.code == 0
