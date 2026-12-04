"""Offline tests for the host acceptance transcript and stage orchestration."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import verify_host


@pytest.mark.parametrize("failed", verify_host.STAGES)
def test_named_stage_failure_never_prints_child_output(
    failed: str, capsys: pytest.CaptureFixture[str]
) -> None:
    """A failure stops the sequence and never copies private child diagnostics."""
    seen: list[str] = []

    def run(stage: str) -> bool:
        seen.append(stage)
        return stage != failed

    status = verify_host.report(
        {"system": "Linux", "machine": "aarch64", "wsl": "yes", "umask": "0022", "filesystem": "ext4"},
        run,
    )
    output = capsys.readouterr().out
    assert status == 1
    assert f"FAIL: {failed}" in output
    assert seen == list(verify_host.STAGES[: verify_host.STAGES.index(failed) + 1])
    assert "secret-host" not in output


def test_stage_exception_is_named_without_its_message(capsys: pytest.CaptureFixture[str]) -> None:
    """Exceptions from a step never expose their private diagnostics."""

    def fail(_: str) -> bool:
        raise OSError("/fixture/private secret-host")

    assert verify_host.report({}, fail) == 1
    output = capsys.readouterr().out
    assert "FAIL: setup" in output
    assert "private" not in output
    assert "secret-host" not in output


def test_facts_are_whitelisted_and_success_is_named(capsys: pytest.CaptureFixture[str]) -> None:
    """Untrusted facts cannot smuggle a hostname, home path, or newline into output."""
    status = verify_host.report(
        {
            "system": "Linux\nsecret-host",
            "machine": "/fixture/private",
            "wsl": "yes",
            "umask": "0022",
            "filesystem": "secret-host",
            "extra": "private",
        },
        lambda _: True,
    )
    output = capsys.readouterr().out
    assert status == 0
    assert "secret-host" not in output
    assert "/fixture/private" not in output
    assert "extra" not in output
    assert "system: unknown" in output
    assert "machine: unknown" in output
    assert "filesystem: unknown" in output
    for stage in verify_host.STAGES:
        assert f"PASS: {stage}" in output
