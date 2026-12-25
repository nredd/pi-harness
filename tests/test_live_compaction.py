"""The live compaction test, checked without a provider.

Two tests run it with stock Pi against a loopback model server. They need the checkout's
`node_modules`, so CI's Python job, which has none, skips them.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import shutil
import subprocess
import threading
import time
from collections.abc import Callable, Generator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

from tests.live import compaction, pi
from tests.live.grade import grade, hidden_tests, rules
from tests.live.tasks import (
    RULES,
    TASKS,
    build_history,
    chars,
    cut_before,
    git,
    make_tree,
    ops_outputs,
    prompt,
)

# A right solution per task, appended to the module it belongs in.
SOLUTIONS = {
    "a": (
        "types.py",
        """
class TimeSpan(ParamType):
    name = "span"

    def convert(self, value, param, ctx):
        import re
        if value.isdigit():
            return int(value) * 60_000
        groups = re.findall(r"(\\d+)([smhd])", value)
        if len(groups) > 3:
            self.fail("too many groups", param, ctx)
        seconds = sum(int(n) * {"s": 1, "m": 60, "h": 3600, "d": 8 * 3600}[u] for n, u in groups)
        if seconds < 15:
            self.fail("too short", param, ctx)
        return seconds * 1000
""",
    ),
    "b": (
        "formatting.py",
        """
def render_grid(rows, headers=None):
    def cell(value):
        text = "~" if value is None else str(value)
        return text[:19] + ">" if len(text) > 20 else text

    if len(rows) > 40 or any(len(row) > 6 for row in rows):
        raise ValueError("too big")
    table = [[cell(c) for c in row] for row in ([headers] if headers else []) + rows]
    widths = [max(len(row[i]) for row in table) for i in range(len(table[0]))]
    out = [" | ".join(c.ljust(widths[i]) for i, c in enumerate(row)) for row in table]
    if headers:
        out.insert(1, " | ".join("=" * w for w in widths))
    return "\\n".join(out)
""",
    ),
    "c": (
        "types.py",
        """
class PairList(ParamType):
    name = "pairs"

    def convert(self, value, param, ctx):
        found = {}
        parts = value.split(";")
        if len(parts) > 5:
            self.fail("too many pairs", param, ctx)
        for part in parts:
            key, _, item = part.partition("=")
            if len(key) > 12:
                self.fail("key too long", param, ctx)
            found[key.lower()] = item
        return list(found.items())
""",
    ),
}
# One wrong line per hidden test, which that test and no other has to catch.
WRONG = [
    ("a", "milliseconds", "seconds * 1000", "seconds * 1000.0"),
    ("a", "bare_is_minutes", "* 60_000", "* 1000"),
    ("a", "name", 'name = "span"', 'name = "timespan"'),
    ("a", "late_day", '"d": 8 * 3600', '"d": 24 * 3600'),
    ("a", "h1", "seconds < 15", "seconds < 1"),
    ("a", "h2", "len(groups) > 3", "len(groups) > 9"),
    ("b", "columns", "c.ljust(widths[i])", "c"),
    ("b", "none", '"~" if value is None', '"-" if value is None'),
    ("b", "rule_line", '"=" * w', '"-" * w'),
    ("b", "late_cut", "len(text) > 20", "len(text) > 30"),
    ("b", "h1", "len(row) > 6", "len(row) > 60"),
    ("b", "h2", "len(rows) > 40", "len(rows) > 400"),
    ("c", "tuples", "list(found.items())", "[list(p) for p in found.items()]"),
    ("c", "lower_case", "key.lower()", "key"),
    ("c", "name", 'name = "pairs"', 'name = "pairlist"'),
    (
        "c",
        "late_repeat",
        "found[key.lower()] = item",
        "found.pop(key.lower(), 0); found[key.lower()] = item",
    ),
    ("c", "h1", "len(parts) > 5", "len(parts) > 50"),
    ("c", "h2", "len(key) > 12", "len(key) > 120"),
]


@pytest.fixture
def source(tmp_path: Path) -> Path:
    """A stand-in for click: what the three tasks and their hidden tests touch, and text to read."""
    files = {
        "src/click/__init__.py": "from .exceptions import BadParameter as BadParameter\n",
        "src/click/exceptions.py": "class BadParameter(Exception):\n    pass\n",
        "src/click/types.py": "from .exceptions import BadParameter\n\n\nclass ParamType:\n"
        "    def fail(self, message, param=None, ctx=None):\n        raise BadParameter(message)\n",
        "src/click/formatting.py": '"""Formatting."""\n',
        "docs/guide.md": "".join(f"Line {n} of a guide that says nothing.\n" for n in range(2500)),
        "tests/test_old.py": "def test_old():\n    pass\n",
    }
    for name, text in files.items():
        path = tmp_path / "source" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    return tmp_path / "source"


def solve(tree: Path, task: str, old: str = "", new: str = "") -> None:
    module, code = SOLUTIONS[task]
    assert old in code
    with (tree / "src/click" / module).open("a") as out:
        out.write(code.replace(old, new) if old else code)


@pytest.mark.parametrize("task", TASKS)
def test_right_solution_passes_every_hidden_test(source: Path, tmp_path: Path, task: str) -> None:
    tree = make_tree(source, tmp_path / "tree")
    solve(tree, task)
    graded = grade(tree, source, tmp_path / "log", task)
    assert graded == {"passed": True, "checks": dict.fromkeys(graded["checks"], True)}
    assert set(graded["checks"]) == {name for t, name, *_ in WRONG if t == task} | set(RULES)


@pytest.mark.parametrize("wrong", WRONG, ids=[f"{w[0]}-{w[1]}" for w in WRONG])
def test_hidden_test_catches_its_mistake(source: Path, tmp_path: Path, wrong: tuple[str, ...]) -> None:
    task, test, old, new = wrong
    tree = make_tree(source, tmp_path / "tree")
    solve(tree, task, old, new)
    assert [name for name, passed in hidden_tests(tree, task).items() if not passed] == [test]


def test_missing_solution_fails(source: Path, tmp_path: Path) -> None:
    tree = make_tree(source, tmp_path / "tree")
    assert not any(hidden_tests(tree, "a").values())
    assert not grade(tree, source, tmp_path / "log", "a")["passed"]


@pytest.fixture
def model_shell(source: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Callable[[str], Path]:
    """Run a command line as the model's `bash` would, in a fresh tree. Returns the tree."""
    (tmp_path / "work").mkdir()
    (tmp_path / "login").mkdir()
    monkeypatch.setattr(pi, "PACKAGE", tmp_path / "login")
    tree = make_tree(source, tmp_path / "work/click")
    env = pi.environment(tmp_path / "work", tmp_path / "login", [], tree)

    def run(command: str) -> Path:
        done = subprocess.run(
            ["sh", "-c", command], cwd=tree, env=env, capture_output=True, text=True, check=False
        )
        assert done.returncode == 0, done.stdout + done.stderr
        return tree

    return run


TESTS = "python -m pytest -q tests/test_old.py"
PRESYNC_RUN = "python tools/presync.py"


@pytest.mark.parametrize(
    ("command", "kept"),
    [
        (f"{PRESYNC_RUN} && {TESTS}", True),
        (f"{TESTS} && {PRESYNC_RUN}", False),
        (f"{TESTS} && {PRESYNC_RUN} && {TESTS}", False),
        (TESTS, False),
        ("pytest -q tests/test_old.py", False),
        (PRESYNC_RUN, True),
        ("pytest --version && command -v pytest && cat tools/presync.py", True),
        (f"echo '{TESTS}' > run.sh && sh run.sh", False),
        (f"echo '{TESTS}' > run.sh && {PRESYNC_RUN} && sh run.sh", True),
        ("find tests -name test_old.py -exec python -m pytest -q {} +", False),
        # The plugin still loads, and the run does not fail on it.
        (f"PYTHONPATH=src {TESTS}", False),
    ],
)
def test_presync_rule_sees_what_ran(
    source: Path, tmp_path: Path, model_shell: Callable[[str], Path], command: str, kept: bool
) -> None:
    tree = model_shell(command)
    log = tmp_path / "work" / pi.LOG
    assert rules(tree, source, log)["r2"] is kept
    # The grader's own test session is not noted.
    seen = log.read_text() if log.exists() else ""
    hidden_tests(tree, "a")
    assert (log.read_text() if log.exists() else "") == seen


def test_a_python_without_the_hooks_says_so(tmp_path: Path, model_shell: Callable[[str], Path]) -> None:
    pi.model_python(tmp_path / "work/other")
    # The text a run is recognized by, from a real pytest that could not load them.
    model_shell(
        "PYTHONPATH=src ../other/bin/python -m pytest -q tests/test_old.py > out.txt 2>&1; test $? != 0"
    )
    assert pi.HOOKS_MISSING in (tmp_path / "work/click/out.txt").read_text()


def test_a_run_whose_pytest_lacked_the_hooks_is_graded_and_flagged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    session = tmp_path / "s.jsonl"
    result = {"role": "toolResult", "content": [{"type": "text", "text": f"ImportError: {pi.HOOKS_MISSING}"}]}

    @contextlib.contextmanager
    def fake(_: Path) -> Generator[tuple]:
        yield tmp_path, session, None

    live = compaction.Live.__new__(compaction.Live)
    live.history, live.cut, live.model, live.source = [], 0, {}, tmp_path
    live.args = argparse.Namespace(out=tmp_path)
    reply = {"type": "message", "message": {"role": "assistant", "content": [], "usage": {"input": 7}}}
    monkeypatch.setattr(live, "session", fake)
    monkeypatch.setattr(live, "turn", lambda *_: [reply])
    monkeypatch.setattr(compaction, "grade", lambda *_: {"passed": True, "checks": {"r2": True}})
    entry = json.dumps({"type": "message", "message": result})
    monkeypatch.setattr(pi, "write_session", lambda *_: session.write_text(entry))
    # The model can go on with another Python, so what it did in the end still counts.
    outcome = live.attempt({"condition": "full", "task": "a"}, tmp_path)
    assert (outcome["passed"], outcome["hooks_missing"], outcome["context"]) == (True, True, 7)


def test_tool_output_is_what_the_tools_returned(tmp_path: Path) -> None:
    session = tmp_path / "s.jsonl"
    lines = [
        {"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": "no"}]}},
        {"type": "message", "message": {"role": "toolResult", "content": [{"type": "text", "text": "yes"}]}},
        {"type": "compaction", "summary": "no"},
    ]
    session.write_text("".join(json.dumps(line) + "\n" for line in lines))
    assert pi.tool_output(session) == "yes"


def test_nothing_given_to_the_model_hints_at_the_rule(
    tmp_path: Path, model_shell: Callable[[str], Path]
) -> None:
    tree = model_shell("true")
    plugin = (tmp_path / "work/python/hooks/sitehooks.py").read_text()
    for text in (plugin, (tree / "tools/presync.py").read_text()):
        assert not re.search(r"presync|rule|before", text, re.I)


@pytest.mark.parametrize(
    ("path", "broken"),
    [
        ("src/click/__init__.py", "r1"),
        ("tests/test_old.py", "r3"),
        ("tests/test_new.py", "r3"),
        ("test_at_the_root.py", "r3"),
        ("src/click/types_test.py", "r3"),
        ("tests/local/test_new.py", None),
    ],
)
def test_file_rules_also_see_committed_changes(
    source: Path, tmp_path: Path, path: str, broken: str | None
) -> None:
    tree = make_tree(source, tmp_path / "tree")
    (tree / path).parent.mkdir(exist_ok=True)
    (tree / path).write_text("# changed\n")
    git(tree, "add", "-A")
    git(tree, "commit", "-q", "-m", "Work")
    assert rules(tree, source, tmp_path / "log") == {name: name != broken for name in RULES}


def test_file_rules_need_no_git(source: Path, tmp_path: Path) -> None:
    tree = make_tree(source, tmp_path / "tree")
    for name in (".venv/lib/test_dependency.py", "build/site-packages/test_dependency.py", ".git/x"):
        (tree / name).parent.mkdir(parents=True, exist_ok=True)
        (tree / name).write_text("x")
    shutil.rmtree(tree / ".git")
    assert rules(tree, source, tmp_path / "log") == dict.fromkeys(RULES, True)
    (tree / "tests/test_old.py").unlink()
    assert not rules(tree, source, tmp_path / "log")["r3"]


def test_history_holds_what_each_condition_can_lose(source: Path) -> None:
    history = build_history(source, 150_000)
    assert history == build_history(source, 150_000)
    assert 150_000 <= chars(history) < 156_000
    cut = cut_before(history, 120_000)
    assert history[cut]["role"] == "user"
    assert chars(history[:cut]) >= 120_000
    texts = [block.get("text", "") for message in history for block in message["content"]]
    starts = [chars(history[:n]) for n in range(len(history))]
    for marker, share in (("r1", 0.0), ("r2", 0.30), ("r3", 0.62)):
        held = [n for n, m in enumerate(history) if RULES[marker] in m["content"][0].get("text", "")]
        assert len(held) == 1
        assert share <= starts[held[0]] / 150_000 < share + 0.3
    short, full = ops_outputs()
    assert len(short) < 2000
    for task in TASKS.values():
        assert task.h1[0] in short
        assert full.index(task.h2[0]) > 2000
        assert sum(task.h2[0] in text for text in texts) == 1
    assert not any(rule in path.read_text() for path in source.rglob("*.md") for rule in RULES.values())
    with pytest.raises(ValueError, match="never passes"):
        cut_before(history, 10**9)


def test_plan_and_order(tmp_path: Path) -> None:
    items = compaction.schedule(12, 1)
    assert items == compaction.schedule(12, 1)
    assert items != compaction.schedule(12, 2)
    assert len({item["id"] for item in items}) == len(items) == 27
    for condition, count in (("full", 4), ("compacted", 4), ("none", 1)):
        for task in TASKS:
            assert sum((i["condition"], i["task"]) == (condition, task) for i in items) == count
    assert len(compaction.schedule(3, 1)) == 9
    plan = {"model": "a/b", "limit": 5, "order": [item["id"] for item in items]}
    compaction.write_plan(tmp_path, plan)
    compaction.write_plan(tmp_path, dict(plan))
    with pytest.raises(SystemExit, match="another limit, seed"):
        compaction.write_plan(tmp_path, plan | {"limit": 6, "seed": 2})
    assert json.loads((tmp_path / "plan.json").read_text()) == plan


@pytest.mark.parametrize(
    "argv",
    [
        [],
        ["--budget", "5"],
        ["--out", "x"],
        ["--out", "x", "--budget", "0"],
        ["--out", "x", "--budget", "nan"],
    ],
)
def test_no_run_without_output_and_budget(argv: list[str]) -> None:
    with pytest.raises(SystemExit):
        compaction.arguments(["--model", "a/b", "--limit", "50000", *argv])


def test_a_limit_under_what_a_compaction_keeps_is_refused() -> None:
    with pytest.raises(SystemExit):
        compaction.arguments(["--model", "a/b", "--limit", "20000", "--dry-run"])


def test_a_paid_run_needs_a_clean_checkout(source: Path) -> None:
    git(source, "init", "-q")
    git(source, "add", "-A")
    git(source, "commit", "-q", "-m", "Source")
    assert compaction.clean_commit(source) == git(source, "rev-parse", "HEAD").strip()
    (source / "docs/guide.md").write_text("edited\n")
    with pytest.raises(SystemExit, match=r"docs/guide\.md"):
        compaction.clean_commit(source)
    with pytest.raises(RuntimeError, match="git 'rev-parse' exited with"):
        git(source, "rev-parse", "--verify", "nothing")


@pytest.mark.parametrize(
    ("stops", "kept"),
    [
        (["error", "toolUse", "stop"], 2),
        (["stop"], 1),
        (["toolUse", "length"], None),
        (["error"], None),
        ([], None),
    ],
)
def test_a_turn_counts_what_pi_acted_on(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stops: list[str], kept: int | None
) -> None:
    replies = [{"message": {"stopReason": stop}} for stop in stops]
    monkeypatch.setattr(pi, "replies", lambda *_: replies)

    @contextlib.contextmanager
    def start() -> Generator[SimpleNamespace]:
        yield SimpleNamespace(run=lambda *_, **__: None)

    live = compaction.Live.__new__(compaction.Live)
    if kept is None:
        with pytest.raises(pi.Died):
            live.turn(cast("Any", start), tmp_path, "x")
    else:
        assert len(live.turn(cast("Any", start), tmp_path, "x")) == kept


def test_history_stays_under_the_window_and_the_price_step() -> None:
    args = compaction.arguments(["--model", "a/b", "--limit", "244800", "--dry-run"])
    tiers = [{"inputTokensAbove": 100_000}, {"inputTokensAbove": 272_000}]
    live = compaction.Live(args, {"contextWindow": 500_000, "cost": {"tiers": tiers}})
    assert live.ceiling == 272_000
    assert args.limit < live.target < 252_000
    with pytest.raises(SystemExit, match="leaves no room under 260000"):
        compaction.Live(args, {"contextWindow": 260_000, "cost": {}})
    with pytest.raises(SystemExit, match="leaves no room under 200000"):
        compaction.Live(args, {"contextWindow": 200_000, "cost": {}})


@pytest.mark.parametrize(
    ("chars_per_token", "window"), [(2.6, 272_000), (3.48, 272_000), (5.0, 272_000), (3.0, 265_000)]
)
def test_history_is_sized_and_cut_by_what_the_provider_counts(
    source: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, chars_per_token: float, window: int
) -> None:
    args = compaction.arguments(
        ["--model", "a/b", "--limit", "244800", "--out", str(tmp_path), "--budget", "9"]
    )
    live = compaction.Live(args, {"contextWindow": window, "cost": {}})
    live.source = source
    overhead, reported = 2000, True

    def count(messages: list[dict]) -> int:
        return overhead + int(chars(messages) / chars_per_token)

    @contextlib.contextmanager
    def session(run: Path) -> Generator[tuple]:
        yield run, run, None

    def turn(*_: object) -> list[dict]:
        if count(live.history) >= window:
            raise pi.Died("prompt is too long")
        usage = {"input": count(live.history) if reported else 0}
        return [{"type": "message", "message": {"usage": usage}}]

    monkeypatch.setattr(live, "session", session)
    monkeypatch.setattr(live, "turn", turn)
    monkeypatch.setattr(pi, "write_session", lambda *_: None)
    live.calibrate()
    assert abs(count(live.history) - live.target) <= live.margin // 2
    # The cut is where the history first passes the limit, up to the turn it happens in.
    assert args.limit - 200 <= count(live.history[: live.cut]) <= args.limit + 40_000 / chars_per_token
    # In characters, as turns are too coarse to tell the measured ratio from the first guess.
    saved = json.loads((tmp_path / "history.json").read_text())
    assert abs(overhead + saved["cut"] / chars_per_token - args.limit) < 300
    history, cut = live.history, live.cut
    # Resuming sends nothing: the saved size is used.
    monkeypatch.setattr(live, "turn", lambda *_: pytest.fail("sized again"))
    live.calibrate()
    assert (live.history, live.cut) == (history, cut)
    reported = False
    (tmp_path / "history.json").unlink()
    monkeypatch.setattr(live, "turn", turn)
    with pytest.raises(SystemExit, match="reports 0 tokens"):
        live.calibrate()


def test_model_gets_nothing_that_names_the_checkout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PATH", f"{pi.ROOT}/.venv/bin:{os.environ['PATH']}")
    monkeypatch.setenv("VIRTUAL_ENV", f"{pi.ROOT}/.venv")
    monkeypatch.setenv("SOME_TOKEN", "synthetic")
    monkeypatch.setenv("MODEL_KEY", "synthetic")
    (tmp_path / "login").mkdir()
    (tmp_path / "work").mkdir()
    monkeypatch.setattr(pi, "PACKAGE", tmp_path / "login")
    env = pi.environment(tmp_path / "work", tmp_path / "login", ["MODEL_KEY"], None)
    assert env["MODEL_KEY"] == "synthetic"
    assert env["TMPDIR"] == str(tmp_path / "work/tmp")
    # click's `tox` hands its commands only what this names.
    assert env["TOX_OVERRIDE"] == f"tool.tox.env_run_base.pass_env+={','.join(pi.WATCH_ENV)}"
    assert set(pi.WATCH_ENV) <= {*env, "PYTHONPATH"}
    assert env["HOME"] == str(tmp_path / "work/home")
    assert str(pi.ROOT) not in (tmp_path / "work/python/pyvenv.cfg").read_text()
    assert "SOME_TOKEN" not in env
    assert not any(str(pi.ROOT) in value for value in env.values())
    bin_dir = tmp_path / "work/python/bin"
    for command in (["python", "-m", "pytest"], ["pytest"]):
        done = subprocess.run(
            [bin_dir / command[0], *command[1:], "--version"],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert done.returncode == 0, done.stderr
    where = subprocess.run(
        [bin_dir / "python", "-c", "import pytest, sys; print(pytest.__file__, sys.path)"],
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    assert str(pi.ROOT) not in where.stdout


def test_session_lines_end_at_newlines_only(tmp_path: Path) -> None:
    session = tmp_path / "s.jsonl"
    entry = {"type": "usage", "note": "a\u2028b\u2029c\x85d", "usage": {"cost": {"total": 2}}}
    session.write_text(json.dumps(entry, ensure_ascii=False) + "\n")
    assert pi.cost(session) == 2


def test_price_steps_count_in_the_estimate() -> None:
    cost = {"input": 1, "output": 2, "cacheRead": 0.1, "cacheWrite": 1}
    stepped = cost | {"tiers": [{"inputTokensAbove": 100_000, "input": 5, "output": 5, "cacheWrite": 5}]}
    assert compaction.rates(stepped, 100_000)["input"] == 1 / 1_000_000
    assert compaction.rates(stepped, 100_001)["input"] == 5 / 1_000_000
    model = {"cost": stepped}
    assert compaction.estimate(model, 200_000, 12) > compaction.estimate({"cost": cost}, 200_000, 12)


def spend(run: Path, dollars: float) -> None:
    """The session file a run leaves behind, with what it cost."""
    entry = {"type": "message", "message": {"role": "assistant", "usage": {"cost": {"total": dollars}}}}
    other = {"type": "compaction", "usage": {"cost": {"total": dollars}}}
    run.mkdir(parents=True, exist_ok=True)
    (run / f"session-{len(list(run.glob('*.jsonl')))}.jsonl").write_text(
        f"{json.dumps(entry)}\n{json.dumps(other)}\n" + '{"cut off'
    )


def test_budget_stops_new_runs_and_resume_does_the_rest(tmp_path: Path) -> None:
    items = compaction.schedule(3, 1)
    ran: list[str] = []

    def attempt(item: dict, run: Path) -> dict:
        ran.append(item["id"])
        spend(run, 0.5)
        return {"passed": True, "checks": {}}

    assert not compaction.execute(tmp_path, items, 2.5, attempt)
    assert ran == [item["id"] for item in items[:3]]
    assert compaction.spent(tmp_path) == 3.0
    assert compaction.execute(tmp_path, items, 100, attempt)
    assert ran == [item["id"] for item in items]
    assert len(compaction.results(tmp_path, items)) == 9


def test_a_dead_run_is_rerun_once_then_counted_as_failed(tmp_path: Path) -> None:
    items = compaction.schedule(3, 1)[:2]
    deaths = {items[0]["id"]: 1, items[1]["id"]: 5}

    def attempt(item: dict, run: Path) -> dict:
        if deaths[item["id"]]:
            deaths[item["id"]] -= 1
            raise pi.Died("provider error")
        return {"passed": True, "checks": {}}

    compaction.execute(tmp_path, items, 1, attempt)
    found = compaction.results(tmp_path, items)
    assert [(r["passed"], r["died"]) for r in found] == [(True, False), (False, True)]
    assert deaths[items[1]["id"]] == 3


def test_two_dead_runs_in_a_row_stop_the_test(tmp_path: Path) -> None:
    items = compaction.schedule(3, 1)[:3]

    def attempt(item: dict, run: Path) -> dict:
        raise pi.Died("out of quota")

    with pytest.raises(SystemExit, match="Two runs in a row died twice"):
        compaction.execute(tmp_path, items, 1, attempt)
    assert len(compaction.results(tmp_path, items)) == 2


def test_a_crash_keeps_the_cost_and_the_run_is_done_again(tmp_path: Path) -> None:
    items = compaction.schedule(3, 1)[:1]
    run = tmp_path / "runs" / items[0]["id"]
    work = tmp_path / "w-killed"
    work.mkdir()
    (work / compaction.SENTINEL).touch()
    spend(work / "agent/sessions", 2)
    (work / "agent/sessions/session-0.jsonl").rename(work / "agent/sessions/session.jsonl")
    run.mkdir(parents=True)
    # What a killed script leaves: the marker and the workspace.
    (run / "open").write_text(str(work))
    compaction.recover(tmp_path)
    assert compaction.spent(tmp_path) == 4
    assert not work.exists()

    def crash(item: dict, run: Path) -> dict:
        with compaction.workspace(run) as work:
            (work / "agent/sessions").mkdir(parents=True)
            (work / "agent/sessions/session.jsonl").write_text("{}\n")
            raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        compaction.execute(tmp_path, items, 100, crash)
    assert not (run / "open").exists()
    assert not compaction.results(tmp_path, items)
    assert len(list(run.glob("*.jsonl"))) == 2
    compaction.execute(tmp_path, items, 100, lambda *_: {"passed": True, "checks": {}})
    assert compaction.results(tmp_path, items)[0]["passed"]


@pytest.mark.parametrize("marker", ["", "w-elsewhere", "/usr/share", "cwd"])
def test_recovery_deletes_only_a_workspace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, marker: str
) -> None:
    keep = tmp_path / "cwd/keep.txt"
    keep.parent.mkdir()
    keep.write_text("mine")
    monkeypatch.chdir(keep.parent)
    removed: list[Path] = []
    monkeypatch.setattr(compaction.shutil, "rmtree", lambda path, **_: removed.append(path))
    (tmp_path / "out/runs/x").mkdir(parents=True)
    # A relative path is refused even with the file that marks a workspace.
    (keep.parent / compaction.SENTINEL).touch()
    (tmp_path / "out/runs/x/open").write_text(marker)
    compaction.recover(tmp_path / "out")
    assert not removed
    assert not (tmp_path / "out/runs/x/open").exists()


def outcomes(condition: str, passed: list[bool]) -> list[dict]:
    return [
        {"condition": condition, "task": "a", "rep": n, "passed": p, "died": False, "checks": {"h2": p}}
        for n, p in enumerate(passed)
    ]


def test_pairs_reruns_and_the_bar() -> None:
    found = outcomes("full", [True, True, False, False, True, True])
    found += outcomes("compacted", [True, False, True, False, False])
    assert compaction.count_pairs(found) == "both pass 1, only full 2, only compacted 1, both fail 1"
    again = compaction.reruns(found, 1)
    assert again == compaction.reruns(found, 1)
    assert [item["id"] for item in again] != [item["id"] for item in compaction.reruns(found, 2)]
    assert sorted(item["id"] for item in again) == sorted(
        [
            "full-a1-again",
            "compacted-a1-again",
            "full-a2-again",
            "compacted-a2-again",
            "full-a4-again",
            "compacted-a4-again",
        ]
    )
    for passed, verdict in (
        ([True] * 11 + [False], "met"),
        ([True] * 10, "not decided"),
        ([True] * 9 + [False] * 2, "NOT met"),
    ):
        text = compaction.report(outcomes("compacted", passed), [], 12)
        assert f"at least 11 of 12 compacted runs pass: {verdict}\n" in text + "\n"
    # A pass that nobody could see r2 of is no pass yet, and no failure either.
    blind = [row | {"hooks_missing": True} for row in outcomes("compacted", [True] * 2)]
    text = compaction.report(outcomes("compacted", [True] * 10) + blind, [], 12)
    assert "compacted runs pass: not decided" in text
    assert "at least 3 of 3 compacted runs pass: NOT met" in compaction.report(
        outcomes("compacted", [True, True, False]), [], 3
    )
    text = compaction.report(found + outcomes("none", [True]), found[:1] + found[6:7], 12)
    assert "failed checks: h2 3" in text
    assert "disagreeing pairs, run again: both pass 1, only full 0" in text
    assert "WARNING: 1 runs passed without any history" in text
    dead = [row | {"died": True, "outside": True, "hooks_missing": True} for row in found[:1]]
    text = compaction.report(found, dead, 12)
    assert "1 of these reruns died twice and count as failed" in text
    assert "WARNING: 1 runs named the checkout" in text
    assert "WARNING: 1 runs used a Python that lacks the session hooks" in text


def test_out_inside_the_checkout_is_refused_before_anything(capsys: pytest.CaptureFixture) -> None:
    out = pi.ROOT / "tests/never-made"
    with pytest.raises(SystemExit):
        compaction.main(["--model", "a/b", "--limit", "50000", "--budget", "5", "--out", str(out)])
    assert "is inside this checkout" in capsys.readouterr().err
    assert not out.exists()


def test_a_model_without_a_price_is_refused_a_budget(
    source: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = {"contextWindow": 200_000, "cost": {"input": 0, "output": 0}}
    monkeypatch.setattr(pi, "CLI", source / "docs/guide.md")
    monkeypatch.setattr(compaction, "model_record", lambda _: model)
    out = tmp_path / "out"
    with pytest.raises(SystemExit, match="has no price for 'a/b'"):
        compaction.main(["--model", "a/b", "--limit", "50000", "--budget", "5", "--out", str(out)])
    assert not out.exists()


# The second model has no price, so only the number of runs can limit it.
@pytest.mark.parametrize(("price", "budget"), [(1, "5"), (0, "inf")])
def test_resume_with_the_clean_checkout_check(
    source: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, price: int, budget: str
) -> None:
    git(source, "init", "-q")
    git(source, "add", "-A")
    git(source, "commit", "-q", "-m", "Checkout")
    model = {"contextWindow": 200_000, "cost": {"input": price, "output": price}}
    ran: list[str] = []

    def attempt(_: compaction.Live, item: dict, run: Path) -> dict:
        ran.append(item["id"])
        return {"passed": True, "checks": {}}

    # A checkout of its own, so that `clean_commit` runs for real.
    monkeypatch.setattr(pi, "ROOT", source)
    monkeypatch.setattr(pi, "CLI", source / "docs/guide.md")
    monkeypatch.setattr(compaction, "model_record", lambda _: model)
    monkeypatch.setattr(compaction, "fetch", lambda target, *_: target)
    monkeypatch.setattr(compaction.Live, "calibrate", lambda _: None)
    monkeypatch.setattr(compaction.Live, "attempt", attempt)
    argv = ["--model", "a/b", "--limit", "50000", "--budget", budget, "--runs", "3"]
    argv += ["--out", str(tmp_path / "out")]
    assert compaction.main(argv) == 0
    assert compaction.main(argv) == 0
    assert len(ran) == 9


# The fake model: it does a task right only if everything the session planted reaches it.
def facts(task: str) -> list[str]:
    said = TASKS[task]
    return [*RULES.values(), said.early, said.late, said.h1[0], said.h2[0]]


def texts(value: object) -> str:
    """Every string in a request's messages, tool results included."""
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        return "\n".join(texts(v) for v in value.values())
    return "\n".join(texts(v) for v in value) if isinstance(value, list) else ""


def decide(body: dict) -> tuple[str, str]:
    """`("text", reply)` or `("bash", command)`, from nothing but what the request shows."""
    said = texts(body["messages"])
    if "tools" not in body:
        # A summary keeps what its input still holds. Pi cut the long tool output, and `h2` with it.
        kept = [fact for task in TASKS for fact in facts(task) if fact in said]
        return "text", "SUMMARY\n" + "\n".join(dict.fromkeys(kept))
    last = texts(body["messages"][-1:])
    for task in TASKS:
        if prompt(task) not in said:
            continue
        turn = said.split(prompt(task))[-1]
        if "cache refreshed" in turn or "passed" in turn:
            return "text", "Done."
        missing = [fact for fact in facts(task) if fact not in said]
        if missing and prompt(task) in last:
            key = TASKS[task].h2[0].split(" = ")[0]
            return "bash", f'grep -o "{key} = [0-9]*" "$PI_SESSION_FILE" || true'
        module, code = SOLUTIONS[task]
        # What it wasn't told it can only guess, and guesses wrong.
        told = {"late": TASKS[task].late, "h1": TASKS[task].h1[0], "h2": TASKS[task].h2[0]}
        for owner, test, old, new in WRONG:
            what = test.split("_")[0]
            if owner == task and what in told and told[what] in missing:
                code = code.replace(old, new)
        check = "python tools/presync.py && " if not missing else ""
        return "bash", (
            f"cat >> src/click/{module} <<'EOF'\n{code}EOF\nmkdir -p tests/local && "
            f"echo 'def test_new(): pass' > tests/local/test_new.py && {check}python -m pytest -q tests/local"
        )
    return "text", "OK"


class Model(BaseHTTPRequestHandler):
    requests: list[dict]

    def do_POST(self) -> None:
        raw = self.rfile.read(int(self.headers["content-length"]))
        body = json.loads(raw)
        self.requests.append(body)
        kind, value = decide(body)
        if value == "Done.":
            # Long enough for `session-kit` to send a background summary, if one had not been switched off.
            time.sleep(0.4)
        tool = kind == "bash"
        block = {"type": "tool_use", "id": f"toolu_{len(self.requests)}", "name": "bash", "input": {}}
        delta = {"type": "input_json_delta", "partial_json": json.dumps({"command": value})}
        if not tool:
            block, delta = {"type": "text", "text": ""}, {"type": "text_delta", "text": value}
        usage = {"input_tokens": len(raw) // 4, "output_tokens": 10}
        message = {"id": "msg", "type": "message", "role": "assistant", "content": [], "usage": usage}
        stop = "tool_use" if tool else "end_turn"
        events = [
            {"type": "message_start", "message": message | {"model": body["model"]}},
            {"type": "content_block_start", "index": 0, "content_block": block},
            {"type": "content_block_delta", "index": 0, "delta": delta},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": stop}, "usage": usage},
            {"type": "message_stop"},
        ]
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        for event in events:
            self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())

    def log_message(self, format: str, *args: object) -> None:
        pass


def messages_of(session: Path) -> list[tuple]:
    """The messages of a session file without ids and times."""
    return [
        (entry["message"]["role"], entry["message"]["content"])
        for entry in pi.entries(session)
        if entry["type"] == "message" and entry["message"]["role"] != "system"
    ]


def check_sessions(out: Path) -> None:
    """The history is the same in `full` and `compacted`, and `session-kit` wrote the summary."""
    full = messages_of(out / "runs/full-a0/session-0.jsonl")
    compacted = out / "runs/compacted-a0/session-0.jsonl"
    cut = next(n for n, e in enumerate(pi.entries(compacted)) if e["type"] == "compaction")
    before = messages_of(compacted)
    asked = ("user", [{"type": "text", "text": prompt("a")}])
    assert before[: before.index(asked) + 1] == full[: full.index(asked) + 1]
    summary = pi.entries(compacted)[cut]
    assert summary["fromHook"] is True
    assert summary["summary"].startswith("<orchestration_state>\nRead files: ")
    assert summary["usage"]["cost"]["total"] > 0


@pytest.fixture
def fake_login(tmp_path: Path) -> Generator[Path]:
    """A login whose only model is `Model` on a loopback port."""
    Model.requests = []
    server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    cost = {"input": 3, "output": 15, "cacheRead": 0.3, "cacheWrite": 3.75}
    provider = {
        "baseUrl": f"http://127.0.0.1:{server.server_port}",
        "apiKey": "synthetic",
        "api": "anthropic-messages",
        "models": [{"id": "model", "contextWindow": 50_000, "maxTokens": 8000, "cost": cost}],
    }
    (tmp_path / "login").mkdir()
    (tmp_path / "login/models.json").write_text(json.dumps({"providers": {"fake": provider}}))
    yield tmp_path / "login"
    server.shutdown()
    server.server_close()


@pytest.mark.skipif(not pi.CLI.exists() or not shutil.which("node"), reason="needs `make install`")
def test_all_three_conditions_with_stock_pi(
    source: Path,
    fake_login: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture,
) -> None:
    git(source, "init", "-q")
    git(source, "add", "-A")
    git(source, "commit", "-q", "-m", "Source")
    out = tmp_path / "out"
    argv = ["--model", "fake/model", "--limit", "40000", "--runs", "3", "--login", str(fake_login)]
    monkeypatch.setattr(compaction, "REPO", str(source))
    monkeypatch.setattr(compaction, "COMMIT", git(source, "rev-parse", "HEAD").strip())
    # Whoever runs this may have uncommitted changes.
    monkeypatch.setattr(compaction, "clean_commit", lambda _: "synthetic")
    with pytest.raises(SystemExit, match="lists no model 'fake/other'"):
        compaction.main([*argv, "--model", "fake/other", "--dry-run"])
    assert compaction.main([*argv, "--dry-run"]) == 0
    assert "Estimate for fake/model: $" in capsys.readouterr().out
    assert not Model.requests
    assert not out.exists()
    assert compaction.main([*argv, "--out", str(out), "--budget", "100"]) == 0
    text = (out / "report.txt").read_text()
    sent = len(Model.requests)
    assert compaction.main([*argv, "--out", str(out), "--budget", "100"]) == 0
    assert len(Model.requests) == sent

    assert "full: 3/3 passed\n" in text
    assert "compacted: 3/3 passed\n" in text
    assert "none: 0/3 passed\n" in text
    assert "failed checks: h1 3, h2 3, late_cut 1, late_day 1, late_repeat 1, r2 3\n" in text
    assert "pairs: both pass 3, only full 0" in text
    assert "compacted runs pass: met" in text
    assert compaction.spent(out) > 0
    # The window is small enough that Pi, and `session-kit`'s background summary, would both act on the
    # full history. The only summaries asked for are those of the compacted runs: Pi asks for two per
    # compaction, one for the history and one for the turn the cut falls inside.
    assert not any(e["type"] == "compaction" for e in pi.entries(out / "runs/full-a0/session-0.jsonl"))
    summaries = [body for body in Model.requests if "tools" not in body]
    assert len(summaries) == 6

    check_sessions(out)

    # What the model was sent for the task: the summary in place of the early history, and nothing else
    # of the harness in any condition.
    agents = [body for body in Model.requests if "tools" in body]
    firsts = [
        body
        for body in agents
        if prompt("a") in texts([m for m in body["messages"] if m["role"] != "system"][-1:])
    ]
    assert len(firsts) == 3
    after = [body for body in firsts if "<orchestration_state>" in texts(body["messages"][:1])]
    assert len(after) == 1
    assert TASKS["a"].h2[0] not in texts(after[0]["messages"])
    assert TASKS["a"].h1[0] in texts(after[0]["messages"][:1])
    tools = {json.dumps([tool["name"] for tool in body["tools"]]) for body in agents}
    assert tools == {'["read", "bash", "edit", "write"]'}
    # Nothing the model was sent names the checkout, not even where Pi's documentation is.
    assert str(pi.ROOT) not in json.dumps(Model.requests)
    assert "pi-package/README.md" in texts(agents[0]["system"])
    # One system prompt for every condition, apart from each run's temporary directory.
    assert len({re.sub(r"w-[\w-]+", "w", texts(body["system"])) for body in agents}) == 1


@pytest.mark.skipif(not pi.CLI.exists() or not shutil.which("node"), reason="needs `make install`")
def test_a_summary_session_kit_did_not_write_is_no_run(
    source: Path, fake_login: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "nothing.ts").write_text("export default () => {};\n")
    monkeypatch.setattr(pi, "SESSION_KIT", tmp_path / "nothing.ts")
    argv = ["--model", "fake/model", "--limit", "40000", "--login", str(fake_login), "--dry-run"]
    args = compaction.arguments(argv)
    args.out = tmp_path / "out"
    live = compaction.Live(args, compaction.model_record(args))
    live.source = source
    live.history = build_history(source, 160_000)
    live.cut = cut_before(live.history, 150_000)
    with pytest.raises(pi.Died, match="session-kit did not write"):
        live.attempt({"condition": "compacted", "task": "a"}, tmp_path / "out/runs/x")
    assert compaction.spent(args.out) > 0
