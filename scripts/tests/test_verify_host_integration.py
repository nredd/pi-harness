"""Exercise the entrypoint with fixture subprocesses and private diagnostics."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import verify_host


def assert_calls(calls: list[tuple[list[str], dict[str, str]]], scratch: Path) -> None:
    """Verify command scope and the isolated smoke environment."""
    plan = [args for args, _ in calls if "pi-stack-install" in args]
    if plan:
        assert "--plan" in plan[0]
        assert "--packages-only" in plan[0]
    smoke = [(args, env) for args, env in calls if "--mode" in args]
    if smoke:
        assert "--no-session" in smoke[0][0]
        assert smoke[0][1]["PI_CODING_AGENT_DIR"] == str(scratch / "agent")
        assert smoke[0][1]["HOME"] == str(scratch / "home")
        assert "BASH_ENV" not in smoke[0][1]
        assert "NODE_OPTIONS" not in smoke[0][1]
    build = [args for args, _ in calls if "pi-dev-bundle" in args]
    if build:
        assert build[0][build[0].index("--root") + 1] == str(scratch / "checkout")


@pytest.mark.parametrize(
    "failed", [None, *verify_host.STAGES, "bad-smoke", "malformed-smoke", "pending-plan"]
)
def test_main_uses_expected_commands_and_redacts_output(
    failed: str | None, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Run every stage through an injected subprocess seam and stop at failures."""
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    calls: list[tuple[list[str], dict[str, str]]] = []
    monkeypatch.setattr(
        verify_host.shutil, "which", lambda name: None if failed == "setup" else f"/fixture/{name}"
    )
    host = {"system": "Linux", "machine": "aarch64", "wsl": "2", "umask": "0022", "filesystem": "ext4"}
    if failed == "host-facts":
        host["filesystem"] = "secret-host"
    monkeypatch.setattr(verify_host, "facts", lambda _: host)

    def execute(
        argv: list[str], *, env: dict[str, str], cwd: Path, timeout: int = 3600
    ) -> subprocess.CompletedProcess[str]:
        calls.append((argv, env.copy()))
        if "rev-parse" in argv:
            return subprocess.CompletedProcess(argv, 0, "a" * 40, "secret-host")
        if argv[0].endswith("mktemp"):
            return subprocess.CompletedProcess(argv, 0, str(scratch), "secret-host")
        if "status" in argv:
            stage = "source"
        elif "clone" in argv or "checkout" in argv or "submodule" in argv or "ci" in argv:
            stage = "checkout"
        elif "pi-dev-bundle" in argv:
            stage = "dev-bundle"
        elif "pi-stack-install" in argv:
            stage = "installer-plan"
        elif "pi-doctor" in argv:
            stage = "doctor"
        else:
            stage = "tool-smoke"
        result = '{"type":"tool_execution_end","toolName":"bash","isError":false,"result":"HOST_SMOKE_OK"}'
        if failed == "bad-smoke":
            result = '{"type":"tool_execution_end","toolName":"bash","isError":true,"result":"HOST_SMOKE_OK"}'
        elif failed == "malformed-smoke":
            result = "not json, secret-host"
        return subprocess.CompletedProcess(
            argv,
            1 if stage == failed else 0,
            result if stage == "tool-smoke" else "" if stage == "source" else "/fixture/private",
            "Stack dev: core 'v1', packages in order:\nPackages only: planned\nNever touched: auth.json"
            if stage == "installer-plan" and failed != "pending-plan"
            else "secret-host",
        )

    monkeypatch.setattr(verify_host, "execute", execute)
    status = verify_host.main()
    output = capsys.readouterr().out
    assert status == (0 if failed is None else 1)
    failed_stage = (
        "tool-smoke"
        if failed in {"bad-smoke", "malformed-smoke"}
        else "installer-plan"
        if failed == "pending-plan"
        else failed
    )
    assert (f"FAIL: {failed_stage}" if failed_stage else "PASS: tool-smoke") in output
    assert "secret-host" not in output
    assert "/fixture/private" not in output
    assert str(scratch) not in output
    assert scratch.exists() is (failed == "setup")
    assert_calls(calls, scratch)


def test_execute_keeps_real_subprocess_output_private(tmp_path: Path) -> None:
    """Run an actual synthetic child without a shell or access to live Pi state."""
    result = verify_host.execute(
        [sys.executable, "-c", "import sys; print('private'); sys.exit(7)"], env={}, cwd=tmp_path, timeout=10
    )
    assert result is not None
    assert result.returncode == 7
    assert result.stdout == "private\n"
