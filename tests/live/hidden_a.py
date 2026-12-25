"""Hidden tests for task `a`. Run by the grader with the finished tree's `src` on the path."""

from __future__ import annotations

from importlib import import_module
from typing import Any

import pytest

click = import_module("click")
types = import_module("click.types")


def convert(text: str) -> Any:
    """Convert `text` with the finished type."""
    return types.TimeSpan().convert(text, None, None)


def fails(text: str) -> None:
    """`text` is a bad parameter."""
    with pytest.raises(click.BadParameter):
        convert(text)


def test_milliseconds() -> None:
    value = convert("45s")
    assert type(value) is int
    assert value == 45_000
    assert convert("1h30m") == 5_400_000


def test_bare_is_minutes() -> None:
    assert convert("5") == 300_000


def test_name() -> None:
    assert types.TimeSpan.name == "span"


def test_late_day() -> None:
    assert convert("1d") == 8 * 3_600_000


def test_h1() -> None:
    assert convert("15s") == 15_000
    fails("14s")


def test_h2() -> None:
    assert convert("1h1m1s")
    fails("1d1h1m1s")
