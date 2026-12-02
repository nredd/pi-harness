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


def test_linux_loop_append_extra_targets_from_a_repo_variable() -> None:
    """Linux adds `vars.SMOKE_EXTRA_TARGETS` (space separated) after the neutral targets."""
    for job in ("pi-linux",):
        step = private_step(job)
        assert "SMOKE_EXTRA_TARGETS: ${{ vars.SMOKE_EXTRA_TARGETS }}" in step, job
        assert re.search(r"for target in [^\n]*\$SMOKE_EXTRA_TARGETS; do", step), job
        assert re.search(r'-z "\$\{?SMOKE_EXTRA_TARGETS\}?"', step), job
        assert "note:" in step, job


def test_malformed_extra_target_fails_loudly() -> None:
    """Each target is validated as `host:port` and a bad entry fails the job instead of reading as blocked."""
    for job in ("pi-linux",):
        step = private_step(job)
        assert re.search(r'\[\[ "\$target" =~ \^\[[^\]]+\]\+:\[0-9\]\+\$ \]\]', step), job
        assert "::error::malformed target" in step, job
