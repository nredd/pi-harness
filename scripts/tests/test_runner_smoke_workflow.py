"""Pin how `runner-smoke.yml` keeps host-specific probes and paths out of the repository."""

from __future__ import annotations

import re
from pathlib import Path

WORKFLOW = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "runner-smoke.yml"


def job_block(job: str) -> str:
    """Return the text of one top-level job in the workflow."""
    text = WORKFLOW.read_text(encoding="utf-8")
    match = re.search(rf"^  {re.escape(job)}:\n(.*?)(?=^  \S|\Z)", text, re.DOTALL | re.MULTILINE)
    assert match, job
    return match.group(1)


def private_step(job: str) -> str:
    """Return the `Private networks unreachable` step of a job."""
    block = job_block(job)
    match = re.search(
        r"- name: Private networks unreachable\n(.*?)(?=^      - name:|\Z)", block, re.DOTALL | re.MULTILINE
    )
    assert match, job
    return match.group(1)


def test_linux_loop_hands_the_repo_variable_to_the_measured_script() -> None:
    """Linux passes `vars.SMOKE_EXTRA_TARGETS` to `ci_runner_smoke.py`, checked out without credentials."""
    block = job_block("pi-linux")
    step = private_step("pi-linux")
    assert "SMOKE_EXTRA_TARGETS: ${{ vars.SMOKE_EXTRA_TARGETS }}" in step
    assert "run: python3 scripts/ci_runner_smoke.py\n" in step
    assert "/dev/tcp" not in block
    assert "actions/checkout@" in block
    assert "persist-credentials: false" in block


def test_macos_loop_keeps_its_inline_probe_for_the_hosted_move() -> None:
    """The `pi-macos` job is untouched here (#1533 moves it); its loop still appends the repo variable."""
    step = private_step("pi-macos")
    assert "SMOKE_EXTRA_TARGETS: ${{ vars.SMOKE_EXTRA_TARGETS }}" in step
    assert re.search(r"for target in [^\n]*\$SMOKE_EXTRA_TARGETS; do", step)
    assert "::error::malformed target" in step
    assert re.search(r'\[\[ "\$target" =~ \^\[[^\]]+\]\+:\[0-9\]\+\$ \]\]', step)


def test_owner_home_probe_comes_from_a_repo_variable() -> None:
    """The home-directory probe reads `vars.SMOKE_OWNER_HOME` and skips with a note when unset."""
    block = job_block("pi-macos")
    assert "SMOKE_OWNER_HOME: ${{ vars.SMOKE_OWNER_HOME }}" in block
    assert re.search(r'ls "\$SMOKE_OWNER_HOME"', block)
    assert re.search(r'-z "\$\{?SMOKE_OWNER_HOME\}?"', block)


def test_missing_owner_home_fails_loudly() -> None:
    """A set but nonexistent `SMOKE_OWNER_HOME` is an error, not a pass."""
    block = job_block("pi-macos")
    assert re.search(r'\[ ! -d "\$SMOKE_OWNER_HOME" \]', block)
    assert "::error::SMOKE_OWNER_HOME is not a directory" in block
