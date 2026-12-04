"""Failure evidence survives teardown without copying credentials or changing verdicts.

References:
- https://github.com/nredd/pi-harness/pull/155
- https://github.com/nredd/pi-harness/pull/178
"""

from __future__ import annotations

import subprocess
import sys
from typing import TYPE_CHECKING, Any

import pytest

import conftest
from harness import rpc
from harness.sandbox import build_sandbox
from scenarios import test_startup as startup

if TYPE_CHECKING:
    from pathlib import Path

RAW_STDERR = b"native panic\r\n\xffraw-tail\n"


def test_artifact_allowlist_preserves_named_evidence_not_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Copy named evidence artifacts without allowing arbitrary JSON or recursive HOME copies."""
    box = build_sandbox(tmp_path / "box")
    destination = tmp_path / "saved"
    destination.mkdir()
    monkeypatch.setattr(conftest, "artifact_dir", lambda _: destination)
    for name in ("pi.ansi", "startup-rpc.stderr"):
        (box.root / name).write_bytes(RAW_STDERR)
    (box.root / "private.json").write_text("DO-NOT-COPY")
    (box.agent_dir / "auth.json").write_text("DO-NOT-COPY")
    conftest.save_sandbox_artifacts(box, "fake-case")
    assert {path.name for path in destination.iterdir()} == {"pi.ansi", "startup-rpc.stderr"}
    assert (destination / "startup-rpc.stderr").read_bytes() == RAW_STDERR


@pytest.mark.parametrize(("timed_out", "exit_code"), [(False, 17), (False, 0), (True, 17)])
def test_startup_process_preserves_raw_stderr_and_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, timed_out: bool, exit_code: int
) -> None:
    """Exercise the original scenario's abnormal exit/timeout path, not a substitute runner."""
    box = build_sandbox(tmp_path / "box")
    child = tmp_path / "child.py"
    child.write_text(
        "import os,time\n"
        f"print({startup.MESSAGE!r},flush=True)\n"
        f"os.write(2, {RAW_STDERR!r})\n"
        + ("time.sleep(60)\n" if timed_out else f"raise SystemExit({exit_code})\n")
    )
    monkeypatch.setattr(startup, "pi_command", lambda: [sys.executable, str(child)])
    run = subprocess.run
    codes: list[int] = []

    def short_run(args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        """Shorten only the synthetic child's deadline, never the production scenario."""
        kwargs["timeout"] = 0.5
        result = run(args, **kwargs)
        codes.append(result.returncode)
        return result

    monkeypatch.setattr(startup.subprocess, "run", short_run)
    if timed_out:
        with pytest.raises(subprocess.TimeoutExpired):
            startup.test_fatal_startup_modes(box, "rpc", "session_start", False)
    elif exit_code:
        with pytest.raises(AssertionError, match="native panic"):
            startup.test_fatal_startup_modes(box, "rpc", "session_start", False)
        assert codes == [17]
    else:
        # Mutation control: changing only exit 17 -> 0 must remove the primary failure.
        startup.test_fatal_startup_modes(box, "rpc", "session_start", False)
        assert codes == [0]
    assert (box.root / "startup-rpc.stderr").read_bytes() == RAW_STDERR


@pytest.mark.parametrize("timed_out", [False, True])
def test_rpc_driver_preserves_raw_stderr_on_timeout_or_eof(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, timed_out: bool
) -> None:
    """Concurrent stderr draining retains original bytes even when receive fails."""
    box = build_sandbox(tmp_path / "box")
    child = tmp_path / "child.py"
    child.write_text(
        "import os,time\n"
        f"os.write(2, {RAW_STDERR!r})\n" + ("time.sleep(60)\n" if timed_out else "raise SystemExit(17)\n")
    )
    monkeypatch.setattr(rpc, "pi_command", lambda: [sys.executable, str(child)])
    process = rpc.RpcProcess(box, {})
    message = "deadline" if timed_out else "exited"
    try:
        with pytest.raises(AssertionError, match=message):
            process.receive(lambda _: False, timeout_s=0.5)
    finally:
        process.process.kill()
        process.__exit__(AssertionError, AssertionError("original failure"), None)
    assert process.stderr_path.read_bytes() == RAW_STDERR


def test_rpc_eof_timeout_carries_child_stderr(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A session that ignores EOF reports its own stderr (e.g. a Bun crash banner), not just argv."""
    box = build_sandbox(tmp_path / "box")
    child = tmp_path / "child.py"
    child.write_text(
        f"import os,sys,time\nos.write(2, {RAW_STDERR!r})\nsys.stdin.readline()\ntime.sleep(60)\n"
    )
    monkeypatch.setattr(rpc, "pi_command", lambda: [sys.executable, str(child)])
    monkeypatch.setattr(rpc, "EOF_EXIT_TIMEOUT_S", 0.5)
    process = rpc.RpcProcess(box, {})
    process.send({"type": "get_state"})
    with pytest.raises(TimeoutError, match="native panic"):
        process.__exit__(None, None, None)
    assert process.process.returncode is not None
    assert process.stderr_path.read_bytes() == RAW_STDERR


def test_rpc_eof_timeout_keeps_the_original_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A session that ignores EOF is killed, but the in-flight exception is not replaced."""
    box = build_sandbox(tmp_path / "box")
    child = tmp_path / "child.py"
    child.write_text("import sys,time\nsys.stdin.readline()\ntime.sleep(60)\n")
    monkeypatch.setattr(rpc, "pi_command", lambda: [sys.executable, str(child)])
    monkeypatch.setattr(rpc, "EOF_EXIT_TIMEOUT_S", 0.5)
    process = rpc.RpcProcess(box, {})
    process.send({"type": "get_state"})
    original = AssertionError("original failure")
    process.__exit__(AssertionError, original, None)
    assert process.process.returncode is not None
    assert process.process.returncode != 0
