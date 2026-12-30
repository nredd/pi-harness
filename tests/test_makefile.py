"""
Run the root Makefile's `install` recipe in real checkouts with controlled tools.

References:
    https://prek.j178.dev/reference/cli/#prek-install
"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path
from typing import TypedDict

import pytest

MAKEFILE = Path(__file__).resolve().parents[1] / "Makefile"
GIT = "/usr/bin/git"
MAKE = "/usr/bin/make"


class Workspace(TypedDict):
    """A repository with two checkouts, and the log of the calls to prek."""

    main: Path
    linked: Path
    calls: Path


@pytest.fixture
def workspace(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Workspace:
    """
    Build a repository with a linked worktree and stand-ins for the installing tools.

    Parameters:
        tmp_path: Path
        monkeypatch: pytest.MonkeyPatch

    Returns:
        Workspace: the `main` and `linked` checkouts and the `calls` log of prek
    """
    tools = tmp_path / "tools"
    tools.mkdir()
    scripts = {"npm": "", "uv": "", "prek": 'echo "$*" >> "$CALLS"\nexit "$PREK_STATUS"\n'}
    for name, body in scripts.items():
        (tools / name).write_text(f"#!/bin/sh\n{body}")
        (tools / name).chmod(0o755)
    for name in [name for name in os.environ if name.startswith(("GIT_", "MAKE", "MFLAGS"))]:
        monkeypatch.delenv(name)
    # The developer's signing and hook settings must not reach the fixture's commit.
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("PATH", f"{tools}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("CALLS", str(tmp_path / "calls"))
    monkeypatch.setenv("PREK_STATUS", "0")
    main = tmp_path / "main"
    linked = tmp_path / "linked"
    main.mkdir()
    shutil.copy(MAKEFILE, main)
    git = [GIT, "-C", str(main), "-c", "user.name=t", "-c", "user.email=t@t.invalid"]
    subprocess.run([*git, "init", "-q"], check=True)
    subprocess.run([*git, "add", "Makefile"], check=True)
    subprocess.run([*git, "commit", "-qm", "init"], check=True)
    subprocess.run([*git, "worktree", "add", "-q", str(linked)], check=True)
    return {"main": main, "linked": linked, "calls": tmp_path / "calls"}


def install(checkout: Path) -> subprocess.CompletedProcess[str]:
    """
    Run `make install` in a checkout.

    Parameters:
        checkout: Path

    Returns:
        subprocess.CompletedProcess[str]: exit status and output of Make
    """
    return subprocess.run([MAKE, "install"], check=False, cwd=checkout, capture_output=True, text=True)


@pytest.mark.parametrize("checkout", ["main", "linked"])
def test_install_registers_hooks(workspace: Workspace, checkout: str) -> None:
    """Every checkout asks for repository scope, whatever the Git version."""
    result = install(workspace["main"] if checkout == "main" else workspace["linked"])
    assert result.returncode == 0, result.stderr
    assert workspace["calls"].read_text() == "install --scope repo -c .pre-commit-config.yml\n"


def test_install_fails_without_hooks(workspace: Workspace, monkeypatch: pytest.MonkeyPatch) -> None:
    """A hook registration that fails fails the target."""
    monkeypatch.setenv("PREK_STATUS", "2")
    result = install(workspace["linked"])
    assert result.returncode != 0
    assert "install] Error 2" in result.stderr
