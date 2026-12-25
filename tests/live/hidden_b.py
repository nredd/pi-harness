"""Hidden tests for task `b`. Run by the grader with the finished tree's `src` on the path."""

from __future__ import annotations

from importlib import import_module

formatting = import_module("click.formatting")


def lines(rows: list, headers: list | None = None) -> list[str]:
    """The finished renderer's lines."""
    return formatting.render_grid(rows, headers).rstrip("\n").split("\n")


def refuses(rows: list) -> bool:
    """The renderer raises `ValueError` for these rows."""
    try:
        lines(rows)
    except ValueError:
        return True
    return False


def test_columns() -> None:
    assert [line.rstrip() for line in lines([["a", "bb"], ["ccc", "d"]])] == ["a   | bb", "ccc | d"]


def test_none() -> None:
    assert lines([[None, "b"]])[0].rstrip() == "~ | b"


def test_rule_line() -> None:
    assert lines([["1", "2"]], ["x", "yy"])[1].rstrip() == "= | =="


def test_late_cut() -> None:
    assert lines([["x" * 25]])[0] == "x" * 19 + ">"
    assert lines([["y" * 20]])[0] == "y" * 20


def test_h1() -> None:
    assert lines([list("abcdef")])
    assert refuses([list("abcdefg")])


def test_h2() -> None:
    assert lines([["a"]] * 40, ["h"])
    assert refuses([["a"]] * 41)
