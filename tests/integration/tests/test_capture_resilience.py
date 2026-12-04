"""Adversarial publication and I/O failures cannot change the primary scenario outcome.

References:
- https://github.com/nredd/pi-harness/pull/194
"""

from __future__ import annotations

import io
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any
from unittest.mock import MagicMock

import pytest
from pi_release.credentials import require_safe_diagnostic

import conftest
from harness import rpc
from harness.sandbox import build_sandbox

if TYPE_CHECKING:
    from collections.abc import Callable


def fail_with_cleanup(cleanup: Callable[[], None]) -> None:
    """Raise the primary scenario failure, then run best-effort diagnostic cleanup.

    Parameters:
        cleanup (Callable[[], None]): capture/teardown invoked under the primary exception.
    """
    try:
        raise AssertionError("PRIMARY")
    finally:
        cleanup()


@pytest.mark.parametrize(
    "name",
    [
        "pi.exit",
        "pi.stderr",
        "pi.txt",
        "script-pi.json",
        "event.jsonl",
        "sessions/history.jsonl",
    ],
)
@pytest.mark.parametrize("kind", ["signature", "url", "proxy", "short-field", "short-bearer"])
def test_every_candidate_is_scanned_before_atomic_publication(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str, kind: str
) -> None:
    """Even the last unsafe candidate removes stale evidence and publishes no partial tree."""
    box = build_sandbox(tmp_path / "box")
    destination = tmp_path / "uploads/case"
    destination.mkdir(parents=True)
    (destination / "stale.txt").write_text("stale")
    monkeypatch.setattr(conftest, "artifact_dir", lambda _: destination)
    (box.root / "aaa-safe.stderr").write_bytes(b"safe\r\n\xff")
    scan = conftest.require_safe_diagnostic

    def scan_before_publication(data: bytes) -> None:
        """Every candidate remains outside the upload tree until all scans succeed."""
        assert not destination.exists()
        scan(data)

    monkeypatch.setattr(conftest, "require_safe_diagnostic", scan_before_publication)
    payloads = {
        "signature": b"sk-" + b"S" * 40,
        "url": b"https://user:password@example.invalid/path",
        "proxy": b"known-password-ONLY",
        "short-field": b'{"api_key":"secret"}',
        "short-bearer": b"Authorization: Bearer x",
    }
    monkeypatch.setenv("HTTPS_PROXY", "http://user:known-password-ONLY@example.invalid")
    source = (box.agent_dir if name.startswith("sessions/") else box.root) / name
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_bytes(payloads[kind])
    with pytest.raises(AssertionError, match="PRIMARY"):
        fail_with_cleanup(lambda: conftest.save_sandbox_artifacts(box, "case"))
    assert not destination.exists()
    assert not list(tmp_path.glob("evidence-*"))


def test_publication_write_failure_preserves_primary_exception(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Capture refusal stays best effort and never becomes the scenario exception."""
    box = build_sandbox(tmp_path / "box")
    (box.root / "pi.stderr").write_bytes(b"safe")
    destination = tmp_path / "uploads/case"
    monkeypatch.setattr(conftest, "artifact_dir", lambda _: destination)
    monkeypatch.setattr(Path, "write_bytes", MagicMock(side_effect=OSError("disk full")))
    with pytest.raises(AssertionError, match="PRIMARY"):
        fail_with_cleanup(lambda: conftest.save_sandbox_artifacts(box, "case"))
    assert not destination.exists()


def test_shared_scanner_preserves_safe_non_utf8_and_reuses_release_policy() -> None:
    """Byte-exact diagnostics are allowed; URL/proxy and token policies are shared."""
    require_safe_diagnostic(b"panic\r\n\xfftail")
    with pytest.raises(ValueError, match="shared credential policy"):
        require_safe_diagnostic(b"Bearer " + b"A" * 32)


@pytest.mark.parametrize("operation", ["open", "write", "flush"])
def test_rpc_evidence_writer_failure_keeps_draining_and_child_exit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    """Drain more than a pipe buffer even if evidence I/O fails; retain bounded diagnostics."""
    box = build_sandbox(tmp_path / "box")
    child = tmp_path / "child.py"
    child.write_text("import os\nos.write(2,b'X'*262144+b'FINAL-DIAGNOSTIC')\nraise SystemExit(17)\n")
    monkeypatch.setattr(rpc, "pi_command", lambda: [sys.executable, str(child)])
    original_open = Path.open

    class FailingWriter(io.BytesIO):
        """Inject only evidence writer failures, not the child's stderr pipe."""

        def write(self, data: Any) -> int:
            """Reject an injected disk write, otherwise retain the original bytes."""
            if operation == "write":
                raise OSError("disk full")
            return super().write(data)

        def flush(self) -> None:
            """Reject only the injected flush operation."""
            if operation == "flush":
                raise OSError("disk full")
            super().flush()

    def open_evidence(path: Path, *args: Any, **kwargs: Any) -> Any:
        """Keep all other fixture and pipe operations real."""
        if path.suffix == ".stderr":
            if operation == "open":
                raise OSError("disk full")
            return FailingWriter()
        return original_open(path, *args, **kwargs)

    monkeypatch.setattr(Path, "open", open_evidence)
    process = rpc.RpcProcess(box, {})
    try:
        assert process.process.wait(timeout=5) == 17
        for reader in process.readers:
            reader.join(timeout=5)
            assert not reader.is_alive()
        assert "".join(process.stderr).endswith("FINAL-DIAGNOSTIC")
        assert len("".join(process.stderr)) <= rpc.MAX_OUTPUT
        with pytest.raises(AssertionError, match="RPC exited before expected event"):
            process.receive(lambda _: False, timeout_s=1)
    finally:
        process.process.kill()
        process.__exit__(AssertionError, AssertionError("PRIMARY"), None)
