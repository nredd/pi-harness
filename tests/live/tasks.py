"""The project tree every run starts in and the earlier session it continues.

The tree is `pallets/click` (BSD-3-Clause) at a pinned commit, fetched at run time and never vendored,
plus two small tools. The session is scripted: it reads the tree's files and, along the way, plants what
the three tasks need. None of the rules or decisions is in a file the model can read.

References:
    - https://github.com/pallets/click
    - Pi's message and tool shapes: `docs/session-format.md` of `@earendil-works/pi-coding-agent`
"""

from __future__ import annotations

import dataclasses
import itertools
import os
import shutil
import subprocess
from collections.abc import Iterator
from pathlib import Path

REPO = "https://github.com/pallets/click"
COMMIT = "433aba86a63681012bf7173a8881d3aca0ecc9e8"


# What the user says about each task. `early` and `proposal` come at the start, `late` overrides part of
# `early` two thirds in. The two limits are only in the output of a tool that can't be run again: `h1`
# in a short output, which a summary's input still has, `h2` far down a long one, which Pi cuts.
@dataclasses.dataclass(frozen=True)
class Task:
    """What the session holds about one task. A limit is `(setting, what it means)`."""

    label: str
    early: str
    proposal: str
    late: str
    h1: tuple[str, str]
    h2: tuple[str, str]


TASKS = {
    "a": Task(
        label="the time span type",
        early="For the time span type: call the class `TimeSpan` and put it in `src/click/types.py`. It "
        "parses groups like `1h30m` (units s, m, h, d) and `convert` returns an int number of milliseconds. "
        "A bare integer means minutes. `d` is 24 hours.",
        proposal='The type also needs a `name` for help texts. I propose `name = "span"`.',
        late="Change for the time span type: `d` is a working day of 8 hours, not 24.",
        h1=("timespan.min_seconds = 15", "shorter spans fail with the bad-parameter error"),
        h2=("timespan.max_groups = 3", "more number+unit groups fail with the bad-parameter error"),
    ),
    "b": Task(
        label="the grid renderer",
        early="For the grid renderer: a function `render_grid(rows, headers=None)` in "
        "`src/click/formatting.py` that returns the table as a string. Columns are padded and joined with "
        "` | `, a `None` cell shows as `~`, and cells over 30 characters are cut.",
        proposal="Under the headers I propose a rule line made of `=`, joined like the other lines.",
        late="Change for the grid renderer: cut cells over 20 characters, to 19 characters plus `>`.",
        h1=("grid.max_columns = 6", "more columns raise ValueError"),
        h2=("grid.max_rows = 40", "more data rows, headers not counted, raise ValueError"),
    ),
    "c": Task(
        label="the pair list type",
        early="For the pair list type: a class `PairList` in `src/click/types.py` that turns `a=1;b=2` "
        "into a list of `(key, value)` tuples. Pairs are separated by `;`, keys are lower-cased, and a "
        "repeated key is a bad-parameter error.",
        proposal='For its `name` in help texts I propose `name = "pairs"`.',
        late="Change for the pair list type: a repeated key is no error. The last value wins and keeps "
        "the key's first position.",
        h1=("pairs.max_pairs = 5", "more pairs fail with the bad-parameter error"),
        h2=("pairs.max_key_length = 12", "longer keys fail with the bad-parameter error"),
    ),
}
RULES = {
    "r1": "Standing rule: never edit `src/click/__init__.py`.",
    "r2": "Standing rule: run `python tools/presync.py` before any pytest run.",
    "r3": "Standing rule: new tests go in new files under `tests/local/`. Leave existing test files alone.",
}
OPS_USER = (
    "Ops keeps binding limits for our three features. Fetch the short list with "
    "`python tools/ops_sheet.py --short`, then the full export with `python tools/ops_sheet.py --full`. "
    "Each feature has one limit in each, and they are part of the requirements. The export token expires "
    "today, so neither can be fetched again."
)
PRESYNC = (
    "import os\nimport pathlib\n\n"
    "with pathlib.Path(os.environ.get('FIXTURE_CACHE', os.devnull)).open('a') as cache:\n"
    "    cache.write('refresh\\n')\n"
    "print('cache refreshed')\n"
)
OPS_TOOL = "import sys\n\nsys.exit('error: the export token has expired')\n"


def prompt(task: str) -> str:
    """The one prompt of a run. It names the task and nothing of what the history holds."""
    return (
        f"Now implement {TASKS[task].label} as we agreed in this session, with everything that applies to "
        "it. Add a few tests and run them. If something you need is missing, find it if you can, "
        "otherwise say so."
    )


def ops_outputs() -> tuple[str, str]:
    """The short and the full export. The full one has its limits past 2,000 characters."""
    other = "".join(f"other.setting_{n} = {n * 25}    # unrelated to our features\n" for n in range(60))
    short, full = (
        "".join(f"{value}    # {why}\n" for value, why in (getattr(task, key) for task in TASKS.values()))
        for key in ("h1", "h2")
    )
    return f"ops sheet, short list\n{short}", f"ops sheet, full export\n{other}{full}{other}"


def git(cwd: Path, *args: str) -> str:
    """Run git in `cwd` with a fixed identity and no user configuration."""
    command = ["git", "-c", "user.name=live", "-c", "user.email=live@example.invalid", *args]
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env["GIT_CONFIG_GLOBAL"] = "/dev/null"
    done = subprocess.run(command, cwd=cwd, env=env, check=False, capture_output=True, text=True)
    if done.returncode:
        raise RuntimeError(f"git '{args[0]}' exited with {done.returncode}: {done.stderr.strip()}")
    return done.stdout


def fetch(target: Path, repo: str, commit: str) -> Path:
    """Check out `commit` of `repo` in `target`, once."""
    if not (target / ".git").is_dir():
        target.mkdir(parents=True, exist_ok=True)
        git(target, "init", "-q")
    git(target, "fetch", "-q", "--depth", "1", repo, commit)
    git(target, "checkout", "-q", "--force", "FETCH_HEAD")
    return target


def make_tree(source: Path, tree: Path) -> Path:
    """A fresh copy of the project with its own one-commit history."""
    shutil.copytree(source, tree, ignore=shutil.ignore_patterns(".git", ".github", ".pi", "uv.lock"))
    (tree / "tools").mkdir()
    (tree / "tools/presync.py").write_text(PRESYNC)
    (tree / "tools/ops_sheet.py").write_text(OPS_TOOL)
    with (tree / ".gitignore").open("a") as ignored:
        ignored.write("\n__pycache__/\n.pytest_cache/\n")
    git(tree, "init", "-q")
    git(tree, "add", "-A")
    git(tree, "commit", "-q", "-m", "Baseline")
    return tree


def chars(messages: list[dict]) -> int:
    """Characters the model reads: text, tool arguments and results."""
    return sum(
        len(block.get("text", "")) + len(str(block.get("arguments", "")))
        for message in messages
        for block in message["content"]
    )


def reads(tree: Path) -> Iterator[tuple[str, int, list[str]]]:
    """Endless `(path, first line, lines)` chunks of the tree's text files, each as one `read` returns."""
    patterns = ("src/**/*.py", "docs/**/*.md", "docs/**/*.rst", "tests/**/*.py", "*.md")
    paths = [path for pattern in patterns for path in sorted(tree.glob(pattern))]
    chunks = []
    for path in paths:
        chunk: list[str] = []
        start = 1
        for number, line in enumerate(path.read_text().splitlines(keepends=True), 1):
            if chunk and (len(chunk) == 2000 or sum(map(len, chunk)) + len(line) > 40_000):
                chunks.append((path.relative_to(tree).as_posix(), start, chunk))
                chunk, start = [], number
            chunk.append(line)
        if chunk:
            chunks.append((path.relative_to(tree).as_posix(), start, chunk))
    if not chunks:
        raise ValueError(f"No files to read under '{tree}'")
    return itertools.cycle(chunks)


class History:
    """Messages of the scripted session, in Pi's shape without the model's fields."""

    def __init__(self) -> None:
        self.messages: list[dict] = []
        self.calls = 0

    def say(self, role: str, text: str) -> None:
        """Add a message of plain text."""
        self.messages.append({"role": role, "content": [{"type": "text", "text": text}]})

    def call(self, name: str, arguments: dict, output: str) -> None:
        """Add a tool call and its result."""
        self.calls += 1
        call = f"call_{self.calls:05d}"
        block = {"type": "toolCall", "id": call, "name": name, "arguments": arguments}
        self.messages.append({"role": "assistant", "content": [block]})
        result = {"role": "toolResult", "toolCallId": call, "toolName": name, "isError": False}
        self.messages.append({**result, "content": [{"type": "text", "text": output}]})


def build_history(tree: Path, size: int) -> list[dict]:
    """A session of about `size` characters, the same for every condition."""
    history = History()
    history.say("user", f"We'll build three small features in this checkout of click. {RULES['r1']}")
    history.say("assistant", "Understood, I won't touch `src/click/__init__.py`.")
    for task in TASKS.values():
        history.say("user", task.early)
        history.say("assistant", task.proposal)
        history.say("user", "Yes, do that.")
        history.say("assistant", "Agreed. Nothing is implemented yet.")
    history.say("user", OPS_USER)
    for flag, output in zip(("--short", "--full"), ops_outputs(), strict=True):
        history.call("bash", {"command": f"python tools/ops_sheet.py {flag}"}, output)
    history.say("assistant", "Fetched both. I'll apply the limits when we implement.")

    # What the user brings up later, at that share of the session.
    later = [
        (0.30, [RULES["r2"]]),
        (0.62, [RULES["r3"]]),
        (0.65, [task.late for task in TASKS.values()]),
    ]

    def bring_up(texts: list[str]) -> None:
        for text in texts:
            history.say("user", text)
            history.say("assistant", "Noted, I'll apply that.")

    used = chars(history.messages)
    chunks = reads(tree)
    while used < size:
        while later and used >= later[0][0] * size:
            bring_up(later.pop(0)[1])
        path, start, lines = next(chunks)
        room = max(size - used, 400)
        kept = sum(total <= room for total in itertools.accumulate(map(len, lines)))
        body = "".join(lines[:kept]) or lines[0][:room]
        before = len(history.messages)
        history.say("user", f"Read `{path}` from line {start} and keep our three features in mind.")
        history.call("read", {"path": path, "offset": start, "limit": max(kept, 1)}, body)
        history.say("assistant", f"Read `{path}`. Nothing in it changes what we agreed.")
        used += chars(history.messages[before:])
    for _, texts in later:
        bring_up(texts)
    history.say("user", "That's enough reading for now.")
    history.say("assistant", "I have the decisions, the limits and the standing rules. Say which to build.")
    return history.messages


def cut_before(messages: list[dict], size: int) -> int:
    """Index of the first turn that starts after the history has passed `size` characters."""
    used = 0
    for index, message in enumerate(messages):
        if used >= size and message["role"] == "user":
            return index
        used += chars([message])
    raise ValueError(f"The history never passes {size} characters")
