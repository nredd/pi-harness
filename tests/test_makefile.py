"""Run the root Makefile's `install` recipe in real checkouts with controlled tools."""

from __future__ import annotations

import os
import shutil
import subprocess
import textwrap
from pathlib import Path

import pytest

MAKEFILE = Path(__file__).resolve().parents[1] / "Makefile"

# prek's scope rule: without `--scope`, a linked worktree gets worktree scope, which
# older Git can't register. https://github.com/j178/prek/blob/v0.6.2/crates/prek/src/cli/install/mod.rs
PREK = textwrap.dedent(
    """\
    #!/bin/sh
    echo "$*" >> "$CALLS"
    [ -z "$PREK_BROKEN" ] || exit 2
    case "$*" in *"--scope repo"*) exit 0 ;; esac
    common="$(cd "$(git rev-parse --git-common-dir)" && pwd -P)"
    [ "$(git rev-parse --absolute-git-dir)" = "$common" ] && exit 0
    [ "$GIT_MINOR" -ge 54 ] || exit 2
    """
)


@pytest.fixture
def checkouts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Path]:
    """
    Build a repository with a linked worktree and stand-ins for the installing tools.

    Parameters:
        tmp_path: Path
        monkeypatch: pytest.MonkeyPatch

    Returns:
        dict[str, Path]: the `main` and `linked` checkouts and the `calls` log of prek
    """
    tools = tmp_path / "tools"
    tools.mkdir()
    for name, script in {"npm": "#!/bin/sh\n", "uv": "#!/bin/sh\n", "prek": PREK}.items():
        (tools / name).write_text(script)
        (tools / name).chmod(0o755)
    for name in [name for name in os.environ if name.startswith(("GIT_", "MAKE", "MFLAGS"))]:
        monkeypatch.delenv(name)
    monkeypatch.setenv("PATH", f"{tools}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("CALLS", str(tmp_path / "calls"))
    monkeypatch.setenv("PREK_BROKEN", "")
    main = tmp_path.resolve() / "main"
    linked = tmp_path.resolve() / "linked"
    main.mkdir()
    shutil.copy(MAKEFILE, main)
    git = ["git", "-C", str(main), "-c", "user.name=t", "-c", "user.email=t@t.invalid"]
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
    return subprocess.run(["make", "install"], check=False, cwd=checkout, capture_output=True, text=True)


@pytest.mark.parametrize("git_minor", ["53", "54"])
@pytest.mark.parametrize("checkout", ["main", "linked"])
def test_install_registers_hooks(
    checkouts: dict[str, Path], monkeypatch: pytest.MonkeyPatch, checkout: str, git_minor: str
) -> None:
    """Hooks register for the whole repository from any checkout, on either side of Git 2.54."""
    monkeypatch.setenv("GIT_MINOR", git_minor)
    result = install(checkouts[checkout])
    assert result.returncode == 0, result.stderr
    assert checkouts["calls"].read_text() == "install --scope repo -c .pre-commit-config.yml\n"


@pytest.mark.parametrize("checkout", ["main", "linked"])
def test_install_fails_without_hooks(
    checkouts: dict[str, Path], monkeypatch: pytest.MonkeyPatch, checkout: str
) -> None:
    """A hook registration that fails fails the target."""
    monkeypatch.setenv("PREK_BROKEN", "1")
    result = install(checkouts[checkout])
    assert result.returncode != 0
    assert "install] Error 2" in result.stderr
