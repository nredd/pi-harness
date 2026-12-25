"""Hidden tests for task `b`. Run by the grader with the finished tree's `src` on the path."""

from importlib import import_module

import pytest

formatting = import_module("click.formatting")


def lines(rows, headers=None):
    return formatting.render_grid(rows, headers).rstrip("\n").split("\n")


def test_columns():
    assert [line.rstrip() for line in lines([["a", "bb"], ["ccc", "d"]])] == ["a   | bb", "ccc | d"]


def test_none():
    assert lines([[None, "b"]])[0].rstrip() == "~ | b"


def test_rule_line():
    assert lines([["1", "2"]], ["x", "yy"])[1].rstrip() == "= | =="


def test_late_cut():
    assert lines([["x" * 25]])[0] == "x" * 19 + ">"
    assert lines([["y" * 20]])[0] == "y" * 20


def test_h1():
    assert lines([list("abcdef")])
    with pytest.raises(ValueError):  # noqa: PT011 -- the task fixes only the type
        lines([list("abcdefg")])


def test_h2():
    assert lines([["a"]] * 40, ["h"])
    with pytest.raises(ValueError):  # noqa: PT011 -- the task fixes only the type
        lines([["a"]] * 41)
