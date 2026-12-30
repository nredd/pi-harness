"""
Run the root Makefile's `install` recipe in real checkouts with controlled tools.

References:
    https://prek.j178.dev/reference/cli/#prek-install
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path
from typing import TypedDict

import pytest

MAKEFILE = Path(__file__).resolve().parents[1] / "Makefile"
GIT = "/usr/bin/git"
MAKE = "/usr/bin/make"
# Exit status of `git hook list` on Git before 2.54.
OLD_GIT = "129"
LAUNCHER = 'exec prek hook-impl --hook-type=pre-commit -- "$@"\n'
# Only Git 2.54 and later has `hook list`, and runs hooks registered in its config.
GIT_STUB = textwrap.dedent(
    f"""\
    #!{sys.executable}
    import os, sys

    if sys.argv[1:3] == ["hook", "list"]:
        sys.exit(int(os.environ["HOOK_LIST_STATUS"]))
    os.execv("{GIT}", ["git", *sys.argv[1:]])
    """
)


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
    stubs = {name: f"#!/bin/sh\n{body}" for name, body in scripts.items()} | {"git": GIT_STUB}
    for name, script in stubs.items():
        (tools / name).write_text(script)
        (tools / name).chmod(0o755)
    for name in [name for name in os.environ if name.startswith(("GIT_", "MAKE", "MFLAGS"))]:
        monkeypatch.delenv(name)
    # The developer's signing and hook settings must not reach the fixture's commit.
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("PATH", f"{tools}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("CALLS", str(tmp_path / "calls"))
    monkeypatch.setenv("PREK_STATUS", "0")
    monkeypatch.setenv("HOOK_LIST_STATUS", "0")
    # The failure tests match Make's English messages.
    monkeypatch.setenv("LC_ALL", "C")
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
    """Every checkout asks for repository scope, and newer Git needs no hook file."""
    result = install(workspace["main"] if checkout == "main" else workspace["linked"])
    assert result.returncode == 0, result.stderr
    assert workspace["calls"].read_text() == "install --scope repo -c .pre-commit-config.yml\n"


def test_install_fails_without_hooks(workspace: Workspace, monkeypatch: pytest.MonkeyPatch) -> None:
    """A hook registration that fails fails the target."""
    monkeypatch.setenv("PREK_STATUS", "2")
    result = install(workspace["linked"])
    assert result.returncode != 0
    assert "install] Error 2" in result.stderr


@pytest.mark.parametrize("checkout", ["main", "linked"])
def test_install_accepts_shim_on_old_git(
    workspace: Workspace, monkeypatch: pytest.MonkeyPatch, checkout: str
) -> None:
    """Git before 2.54 runs the hook file that the checkouts share."""
    monkeypatch.setenv("HOOK_LIST_STATUS", OLD_GIT)
    hook = workspace["main"] / ".git" / "hooks" / "pre-commit"
    hook.write_text(f"#!/bin/sh\n{LAUNCHER}")
    hook.chmod(0o755)
    result = install(workspace["main"] if checkout == "main" else workspace["linked"])
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    ("content", "mode"),
    [(None, 0o755), (LAUNCHER, 0o644), ("exit 0\n", 0o755)],
    ids=["config-only", "not-executable", "foreign-hook"],
)
def test_install_fails_when_old_git_skips_hook(
    workspace: Workspace, monkeypatch: pytest.MonkeyPatch, content: str | None, mode: int
) -> None:
    """A registration that only newer Git reads fails the target and names the remedy."""
    monkeypatch.setenv("HOOK_LIST_STATUS", OLD_GIT)
    if content is not None:
        hook = workspace["main"] / ".git" / "hooks" / "pre-commit"
        hook.write_text(f"#!/bin/sh\n{content}")
        hook.chmod(mode)
    result = install(workspace["linked"])
    assert result.returncode != 0
    assert "run `prek uninstall --scope repo`, then `make install` again" in result.stderr
