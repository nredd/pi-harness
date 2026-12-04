"""Time-to-first-token benchmark with a faux provider."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from harness.bench import check_against_baseline, measure
from harness.headless import run_headless

if TYPE_CHECKING:
    from harness.sandbox import Sandbox

pytestmark = pytest.mark.bench

ECHO_SCRIPT = {"providers": {"faux": {"models": ["main"], "steps": [{"text": "OK"}]}}}


def test_time_to_first_token(sandbox: Sandbox) -> None:
    """Process start to the first streamed assistant update, headless."""

    def sample() -> float:
        result = run_headless(sandbox, ECHO_SCRIPT, ["hi"], persist_session=False)
        assert "message_update" in result.first_event_s, result.transcript()
        return result.first_event_s["message_update"]

    check_against_baseline("ttft_s", measure(sample))
