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


def test_both_loops_hand_the_repo_variable_to_the_measured_script() -> None:
    """Linux and macOS pass `vars.SMOKE_EXTRA_TARGETS` to `ci_runner_smoke.py` with their own connector."""
    for job, connector in (("pi-linux", "tcp"), ("pi-macos", "nc")):
        step = private_step(job)
        assert "SMOKE_EXTRA_TARGETS: ${{ vars.SMOKE_EXTRA_TARGETS }}" in step, job
        assert f"run: python3 scripts/ci_runner_smoke.py networks --connector {connector}\n" in step, job


def test_owner_home_probe_comes_from_a_repo_variable() -> None:
    """The home probe reads `vars.SMOKE_OWNER_HOME` and runs the measured script."""
    block = job_block("pi-macos")
    assert "SMOKE_OWNER_HOME: ${{ vars.SMOKE_OWNER_HOME }}" in block
    assert "run: python3 scripts/ci_runner_smoke.py home\n" in block


def test_no_step_keeps_inline_probe_logic() -> None:
    """Keep the workflow to argv wiring: no multi-line probe block and no checkout with credentials."""
    text = WORKFLOW.read_text(encoding="utf-8")
    assert "/dev/tcp" not in text
    assert "nc -z" not in text
    assert text.count("persist-credentials: false") == 2
    for job in ("pi-linux", "pi-macos"):
        assert "actions/checkout@" in job_block(job), job
