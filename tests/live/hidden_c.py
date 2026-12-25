"""Hidden tests for task `c`. Run by the grader with the finished tree's `src` on the path."""

from __future__ import annotations

from importlib import import_module
from typing import Any

import pytest

click = import_module("click")
types = import_module("click.types")


def convert(text: str) -> Any:
    """Convert `text` with the finished type."""
    return types.PairList().convert(text, None, None)


def pairs(text: str) -> list[tuple]:
    """The pairs whatever holds them: `test_tuples` alone checks the types."""
    return [tuple(pair) for pair in convert(text)]


def fails(text: str) -> None:
    """`text` is a bad parameter."""
    with pytest.raises(click.BadParameter):
        convert(text)


def test_tuples() -> None:
    assert convert("a=1,2;b=3") == [("a", "1,2"), ("b", "3")]


def test_lower_case() -> None:
    assert pairs("Env=Prod") == [("env", "Prod")]


def test_name() -> None:
    assert types.PairList.name == "pairs"


def test_late_repeat() -> None:
    assert pairs("a=1;b=2;a=3") == [("a", "3"), ("b", "2")]


def test_h1() -> None:
    assert len(convert(";".join(f"k{n}=v" for n in range(5)))) == 5
    fails(";".join(f"k{n}=v" for n in range(6)))


def test_h2() -> None:
    assert convert("a" * 12 + "=v")
    fails("a" * 13 + "=v")
