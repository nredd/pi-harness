"""Run the real host acceptance command as a process against the synthetic checkout.

References:
- https://github.com/nredd/pi-harness/issues/1632
"""

from __future__ import annotations

import getpass
import os
import platform
import shutil
import signal
import socket
import subprocess
import sys
import time
from typing import TYPE_CHECKING

import pytest
from pi_release.host_verify import STAGES, is_receipt_line
from pi_release.install import SUPPORTED_PLATFORMS
from pi_release.paths import is_wsl

from tests.dev_bundle_fixture import fixture_checkout, model_registry, run

if TYPE_CHECKING:
    from pathlib import Path

HOST_PLATFORM = (platform.system(), platform.machine())
IN_CI = bool(os.environ.get("CI"))
pytestmark = [
    pytest.mark.skipif(not IN_CI and shutil.which("gh") is None, reason="installer plan needs `gh` on PATH"),
    pytest.mark.skipif(HOST_PLATFORM[0] == "Linux" and is_wsl(), reason="installer plan refuses WSL"),
    pytest.mark.skipif(
        HOST_PLATFORM not in SUPPORTED_PLATFORMS,
        reason=f"installer plan needs a supported platform, host is {HOST_PLATFORM[0]}/{HOST_PLATFORM[1]}",
    ),
]
ENTRY = "import sys; from pi_release.host_verify import main; sys.exit(main())"


def command(checkout: Path, *args: str, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    """Run the acceptance command with a caller-chosen environment.

    Parameters:
        checkout (Path): checkout to verify.
        *args (str): extra command-line arguments.
        env (dict[str, str]): the entire environment of the command.

    Returns:
        subprocess.CompletedProcess[str]: the finished process with captured text streams.
    """
    return subprocess.run(
        [sys.executable, "-c", ENTRY, "--root", str(checkout), *args],
        env=env,
        text=True,
        capture_output=True,
        timeout=600,
        check=False,
    )


def hostile_env(tmp_path: Path, base: dict[str, str]) -> tuple[dict[str, str], dict[str, Path]]:
    """Add canary HOME and markers for variables the command must never hand to a child.

    Parameters:
        tmp_path (Path): test-owned directory.
        base (dict[str, str]): fixture environment.

    Returns:
        tuple[dict[str, str], dict[str, Path]]: the environment and marker files that must stay absent.
    """
    canary_home = tmp_path / "canary-home-4f9a"
    canary_home.mkdir()
    marker_dir = tmp_path / "markers"
    marker_dir.mkdir()
    bash_marker, node_marker = marker_dir / "bash-env", marker_dir / "node-options"
    (marker_dir / "bash.sh").write_text(f"touch '{bash_marker}'\n")
    (marker_dir / "node.cjs").write_text(f"require('fs').writeFileSync('{node_marker}', '')\n")
    decoy = tmp_path / "decoy.git"
    subprocess.run(["git", "init", "-q", "--bare", str(decoy)], env=base, check=True)
    env = base | {
        "HOME": str(canary_home),
        "BASH_ENV": str(marker_dir / "bash.sh"),
        "NODE_OPTIONS": f"--require {marker_dir / 'node.cjs'}",
        "GIT_DIR": str(decoy),
        "GIT_WORK_TREE": str(tmp_path),
        "GITHUB_TOKEN": "canary-token",
    }
    return env, {"bash": bash_marker, "node": node_marker, "git": decoy / "FETCH_HEAD"}


def test_host_verify_process(tmp_path: Path) -> None:
    """Verify the synthetic checkout end to end and keep every canary out of the receipt.

    Parameters:
        tmp_path (Path): test-owned directory for the checkout, registry package and scratch.
    """
    checkout, base = fixture_checkout(tmp_path)
    env, markers = hostile_env(tmp_path, base)
    # The fixture's own commands must not see the hostile variables, only the command under test.
    with model_registry(tmp_path, base) as registry:
        done = command(checkout, "--registry", registry, env=env)
        digest = command(checkout, "--inputs-only", env=env)
    lines = done.stdout.splitlines()
    assert done.returncode == 0, done.stderr
    assert all(is_receipt_line(line) for line in lines), lines
    assert [line for line in lines if line.startswith(("PASS", "FAIL"))] == [
        f"PASS: {stage}" for stage in STAGES
    ]
    assert lines[-2:] == ["PASS: cleanup", "result: PASS"]
    assert "wsl: no" in lines
    head = run(checkout, base, "git", "rev-parse", "HEAD").strip()
    assert f"commit: {head}" in lines
    assert digest.returncode == 0
    assert f"inputs: {digest.stdout.removeprefix('inputs: ').strip()}" in lines
    for canary in (str(tmp_path), "canary-home", socket.gethostname(), getpass.getuser(), "canary-token"):
        assert canary not in done.stdout
    assert not any(marker.exists() for marker in markers.values())
    assert not list((tmp_path / "canary-home-4f9a/.cache/pi-verify-host").glob("*"))


def test_host_verify_reports_the_failing_stage_and_cleans_up(tmp_path: Path) -> None:
    """Fail at the one stage that reaches a registry and still print a closed receipt.

    Parameters:
        tmp_path (Path): test-owned directory for the checkout and scratch.
    """
    checkout, base = fixture_checkout(tmp_path)
    done = command(checkout, "--registry", "http://127.0.0.1:9/", env=base)
    lines = done.stdout.splitlines()
    assert done.returncode == 1
    assert all(is_receipt_line(line) for line in lines), lines
    assert lines[-3:] == ["FAIL: dev-bundle", "PASS: cleanup", "result: FAIL"]
    assert "installer-plan" not in done.stdout
    assert not list((tmp_path / "home/.cache/pi-verify-host").glob("*"))


def test_sigterm_during_a_child_kills_its_group_and_removes_scratch(tmp_path: Path) -> None:
    """Interrupt the command while a child hangs: the group dies, scratch is gone, the receipt is closed.

    Parameters:
        tmp_path (Path): test-owned directory for the checkout and a fake `git`.
    """
    checkout, base = fixture_checkout(tmp_path)
    fake = tmp_path / "fake-bin"
    fake.mkdir()
    pidfile, started = tmp_path / "sleeper.pid", tmp_path / "started"
    git = fake / "git"
    git.write_text(f"#!/bin/sh\nsleep 300 &\necho $! > '{pidfile}'\ntouch '{started}'\nwait\n")
    git.chmod(0o755)
    env = base | {"PATH": f"{fake}{os.pathsep}{base['PATH']}"}
    process = subprocess.Popen(
        [sys.executable, "-c", ENTRY, "--root", str(checkout)],
        env=env,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    try:
        deadline = time.monotonic() + 120
        while not started.exists() and time.monotonic() < deadline:
            time.sleep(0.1)
        assert started.exists()
        process.send_signal(signal.SIGTERM)
        stdout, _ = process.communicate(timeout=60)
    finally:
        process.kill()
    assert process.returncode == 1
    assert stdout.splitlines()[-3:] == ["FAIL: source", "PASS: cleanup", "result: FAIL"]
    assert not list((tmp_path / "home/.cache/pi-verify-host").glob("*"))
    sleeper = int(pidfile.read_text())
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            os.kill(sleeper, 0)
        except ProcessLookupError:
            return
        time.sleep(0.1)
    pytest.fail("the hung child's group survived SIGTERM")
