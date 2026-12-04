"""Exercise host facts and setup errors without touching host configuration."""

from __future__ import annotations

import plistlib
import runpy
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import verify_host


@pytest.mark.parametrize(
    ("system", "release", "response", "expected", "wsl"),
    [
        ("Linux", "5.15.0-microsoft-standard-wsl2", "ext4\n", "ext4", "2"),
        ("Linux", "4.4.0-microsoft", "ext4\n", "ext4", "1"),
        ("Linux", "unknown-microsoft-kernel", "ext4\n", "ext4", "unknown"),
        ("Linux", "generic", "overlayfs\n", "overlayfs", "no"),
        ("Darwin", "generic", plistlib.dumps({"FilesystemType": "apfs"}).decode(), "apfs", "no"),
        ("Darwin", "generic", "invalid", "unknown", "no"),
        ("Other", "generic", "", "unknown", "unknown"),
    ],
)
def test_facts(
    system: str, release: str, response: str, expected: str, wsl: str, *, monkeypatch: pytest.MonkeyPatch
) -> None:
    """File system parsing and WSL detection accept only a local command result."""
    monkeypatch.setattr(verify_host.platform, "system", lambda: system)
    monkeypatch.setattr(verify_host.platform, "release", lambda: release)
    monkeypatch.setattr(verify_host.platform, "machine", lambda: "arm64")
    monkeypatch.setattr(verify_host.shutil, "which", lambda _: "/fixture/tool")
    monkeypatch.setattr(verify_host, "mountpoint", lambda _path, _env: "/")
    monkeypatch.setattr(
        verify_host,
        "execute",
        lambda argv, **_: subprocess.CompletedProcess(argv, 1 if system == "Other" else 0, response, ""),
    )
    facts = verify_host.facts({"HOME": "/private/home"})
    assert facts["filesystem"] == expected
    assert facts["wsl"] == wsl


def test_darwin_probes_mount_not_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """diskutil receives a mount point, not an ordinary home directory."""
    monkeypatch.setattr(verify_host.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(verify_host.shutil, "which", lambda _: "/fixture/diskutil")
    monkeypatch.setattr(verify_host, "mountpoint", lambda _path, _env: "/System/Volumes/Data")
    calls: list[list[str]] = []

    def execute(argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        calls.append(argv)
        return subprocess.CompletedProcess(argv, 0, plistlib.dumps({"FilesystemType": "apfs"}).decode(), "")

    monkeypatch.setattr(verify_host, "execute", execute)
    assert verify_host.facts({"HOME": str(tmp_path)})["filesystem"] == "apfs"
    assert calls[0][-1] == "/System/Volumes/Data"


@pytest.mark.parametrize(
    ("output", "status", "expected"),
    [
        (
            "Filesystem 1024-blocks Used Available Capacity Mounted on\n"
            "/dev/disk 1 1 0 100% /System/Volumes/Data\n",
            0,
            "/System/Volumes/Data",
        ),
        ("bad", 0, None),
        ("bad", 1, None),
    ],
)
def test_mountpoint(output: str, status: int, expected: str | None, monkeypatch: pytest.MonkeyPatch) -> None:
    """The df volume is used, and malformed results fail closed."""
    monkeypatch.setattr(verify_host.shutil, "which", lambda _: "/fixture/df")
    monkeypatch.setattr(
        verify_host, "execute", lambda argv, **_: subprocess.CompletedProcess(argv, status, output, "")
    )
    assert verify_host.mountpoint("/private/home", {}) == expected


def test_mountpoint_missing_tool(monkeypatch: pytest.MonkeyPatch) -> None:
    """A missing df cannot produce a filesystem fact."""
    monkeypatch.setattr(verify_host.shutil, "which", lambda _: None)
    assert verify_host.mountpoint("/private/home", {}) is None


def test_facts_without_tool_or_home(monkeypatch: pytest.MonkeyPatch) -> None:
    """Missing host-probe inputs are reported as unknown."""
    monkeypatch.setattr(verify_host.shutil, "which", lambda _: None)
    assert verify_host.facts({})["filesystem"] == "unknown"


def test_execute_missing_binary(tmp_path: Path) -> None:
    """An unavailable command is a failure, not an exception with a private path."""
    assert verify_host.execute([str(tmp_path / "missing")], env={}, cwd=tmp_path) is None


def test_main_missing_dependencies(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Missing dependencies fail the named source step without a traceback."""
    monkeypatch.setattr(verify_host.shutil, "which", lambda _: None)
    monkeypatch.setattr(verify_host, "facts", lambda _: {})
    assert verify_host.main() == 1
    assert "FAIL: setup" in capsys.readouterr().out


def test_entrypoint_catches_setup_errors(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Setup exceptions never disclose their messages."""

    def fail() -> str:
        raise OSError("secret-host")

    monkeypatch.setattr(verify_host.platform, "system", fail)
    with pytest.raises(SystemExit) as exc:
        runpy.run_path(str(Path(verify_host.__file__)), run_name="__main__")
    assert exc.value.code == 1
    assert capsys.readouterr().out == "FAIL: setup\n"


def test_entrypoint_failure_status(monkeypatch: pytest.MonkeyPatch) -> None:
    """The CLI returns the source failure status."""
    monkeypatch.setattr(verify_host.shutil, "which", lambda _: None)
    with pytest.raises(SystemExit) as exc:
        runpy.run_path(str(Path(verify_host.__file__)), run_name="__main__")
    assert exc.value.code == 1


def test_main_failed_temp(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    """A failed revision and scratch allocation fail closed."""
    monkeypatch.setattr(verify_host.shutil, "which", lambda name: name)
    monkeypatch.setattr(verify_host, "facts", lambda _: {})
    monkeypatch.setattr(verify_host, "execute", lambda *args, **kwargs: None)
    assert verify_host.main() == 1
    assert "FAIL: setup" in capsys.readouterr().out


def test_cleanup_failure_is_named(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """A cleanup error does not disclose scratch paths."""
    monkeypatch.setattr(verify_host.shutil, "which", lambda name: name)
    monkeypatch.setattr(verify_host, "facts", lambda _: {})

    def execute(argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        output = str(tmp_path) if argv[0] == "mktemp" else "a" * 40
        return subprocess.CompletedProcess(argv, 0, output, "")

    def fail(_: Path) -> None:
        raise OSError("secret-host")

    monkeypatch.setattr(verify_host, "execute", execute)
    monkeypatch.setattr(verify_host.shutil, "rmtree", fail)
    assert verify_host.main() == 1
    output = capsys.readouterr().out
    assert "FAIL: cleanup" in output
    assert "secret-host" not in output
