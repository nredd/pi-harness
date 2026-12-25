"""Hidden tests for task `a`. Run by the grader with the finished tree's `src` on the path."""

from importlib import import_module

import pytest

click = import_module("click")
types = import_module("click.types")


def convert(text):
    return types.TimeSpan().convert(text, None, None)


def fails(text):
    with pytest.raises(click.BadParameter):
        convert(text)


def test_milliseconds():
    value = convert("45s")
    assert type(value) is int
    assert value == 45_000
    assert convert("1h30m") == 5_400_000


def test_bare_is_minutes():
    assert convert("5") == 300_000


def test_name():
    assert types.TimeSpan.name == "span"


def test_late_day():
    assert convert("1d") == 8 * 3_600_000


def test_h1():
    assert convert("15s") == 15_000
    fails("14s")


def test_h2():
    assert convert("1h1m1s")
    fails("1d1h1m1s")
