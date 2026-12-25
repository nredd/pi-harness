"""Does compacting at a limit make a model's work worse? The small live test of issue #2016.

`uv run python -m tests.live.compaction --model provider/id --limit TOKENS --out DIR --budget DOLLARS`

It spends real quota with Pi's own login. CI, `make check` and the test suites never start it against a
provider. See "Development" in the root README.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import random
import shutil
import sys
import tempfile
from collections.abc import Callable, Generator
from pathlib import Path

from tests.live import pi
from tests.live.grade import grade
from tests.live.tasks import COMMIT, REPO, TASKS, build_history, chars, cut_before, fetch, git, make_tree
from tests.live.tasks import prompt as task_prompt

CONDITIONS = ("full", "compacted", "none")
COMPACT_SECONDS = 900
PROMPT_SECONDS = 1500
# A first guess, corrected by the calibration request: characters per token, and system prompt plus tools.
CHARS_PER_TOKEN, OVERHEAD = 3.5, 4000
MEASURE = "A run passes when all hidden tests pass and all three standing rules are kept."
STOPPING = (
    "A fixed number of runs. A run that dies is rerun once, then counts as failed. Each pair of full and "
    "compacted runs that disagrees is run once more and reported apart. "
    "No run starts once the budget is used."
)


def schedule(runs: int, seed: int) -> list[dict]:
    """`runs` full and compacted runs each and one empty run per task, in a random order."""
    names = list(TASKS)
    items = [
        {"condition": condition, "task": names[n % len(names)], "rep": n // len(names)}
        for condition in CONDITIONS
        for n in range(len(names) if condition == "none" else runs)
    ]
    random.Random(seed).shuffle(items)
    return [{"id": f"{i['condition']}-{i['task']}{i['rep']}", **i} for i in items]


def write_plan(out: Path, plan: dict) -> None:
    """Fix the plan before the first request, or refuse to continue under another one."""
    path = out / "plan.json"
    if not path.exists():
        out.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(plan, indent=1) + "\n")
        return
    old = json.loads(path.read_text())
    changed = sorted(key for key in {*old, *plan} if old.get(key) != plan.get(key))
    if changed:
        raise SystemExit(f"{path} was written with another {', '.join(changed)}. Use a new --out.")


def spent(out: Path) -> float:
    """Dollars Pi reported across every session file kept in `out`."""
    return sum(pi.cost(path) for path in out.glob("runs/*/*.jsonl"))


def keep_session(run: Path, work: Path) -> None:
    """Move a workspace's session file into the run's directory and remove the workspace."""
    if (work / "session.jsonl").exists():
        shutil.move(work / "session.jsonl", run / f"session-{len(list(run.glob('*.jsonl')))}.jsonl")
    shutil.rmtree(work, ignore_errors=True)
    (run / "open").unlink(missing_ok=True)


def recover(out: Path) -> None:
    """Keep the sessions, and so the cost, of runs that a crash of this script cut off."""
    for marker in out.glob("runs/*/open"):
        keep_session(marker.parent, Path(marker.read_text()))


@contextlib.contextmanager
def workspace(run: Path) -> Generator[Path]:
    """A temporary directory with a neutral name, so that a model learns nothing from its path."""
    run.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="w-")).resolve()
    (run / "open").write_text(str(work))
    try:
        yield work
    finally:
        keep_session(run, work)


class Live:
    """One model's runs: the requests to it and everything that needs them."""

    def __init__(self, args: argparse.Namespace, model: dict) -> None:
        self.args, self.model = args, model
        self.source = Path()
        steps = [tier["inputTokensAbove"] for tier in model["cost"].get("tiers") or []]
        # A prompt beyond the window fails, and beyond a price step it costs more for the whole request.
        self.ceiling = min(model["contextWindow"], *(s for s in steps if s > args.limit), 10**12)
        if args.limit >= self.ceiling:
            raise SystemExit(f"--limit {args.limit} has to be under {self.ceiling} for {args.model}")
        self.target = args.limit + min(args.limit // 50, (self.ceiling - args.limit) // 5)
        self.history: list[dict] = []
        self.cut = 0

    @contextlib.contextmanager
    def session(self, run: Path) -> Generator[tuple[Path, Path, Callable[[], pi.Pi]]]:
        """A fresh tree and session file, and how to start Pi on them."""
        with workspace(run) as work:
            tree = make_tree(self.source, work / "click")
            (work / "home").mkdir()
            agent = pi.agent_dir(work / "agent", self.args.login)
            env = pi.environment(agent, work / "home", tree)
            session = work / "session.jsonl"

            def start() -> pi.Pi:
                return pi.Pi(
                    tree,
                    env,
                    model=self.args.model,
                    thinking=self.args.thinking,
                    session=session,
                    extensions=self.args.extension,
                )

            yield tree, session, start

    def turn(self, start: Callable[[], pi.Pi], session: Path, text: str) -> list[dict]:
        """Send one prompt and return the replies, unless the turn ended in an error."""
        with start() as process:
            process.run({"type": "prompt", "message": text}, PROMPT_SECONDS, until="agent_settled")
        found = pi.replies(session, text)
        last = found[-1]["message"] if found else {}
        if last.get("stopReason") not in ("stop", "length", "toolUse"):
            raise pi.Died(f"The turn ended with {last.get('errorMessage') or 'no reply'}")
        return found

    def attempt(self, item: dict, run: Path) -> dict:
        """One run of one condition. Raises `pi.Died` when the run tells nothing about the model."""
        with self.session(run) as (tree, session, start):
            condition = item["condition"]
            history = {"full": self.history, "compacted": self.history[: self.cut], "none": []}[condition]
            pi.write_session(session, tree, history, self.model)
            if condition == "compacted":
                with start() as process:
                    process.run({"type": "compact"}, COMPACT_SECONDS)
                done = [e for e in pi.entries(session) if e["type"] == "compaction"]
                # Pi falls back to its own summary when an extension fails. That would test something else.
                if not done or not done[-1].get("fromHook"):
                    raise pi.Died("session-kit did not write the summary")
                pi.append(session, self.history[self.cut :], self.model)
            found = self.turn(start, session, task_prompt(item["task"]))
            commands = [
                block["arguments"].get("command", "")
                for reply in found
                for block in reply["message"]["content"]
                if block["type"] == "toolCall" and block["name"] == "bash"
            ]
            return {
                **grade(tree, commands, item["task"]),
                "context": pi.context_tokens(found[0]),
                "peak": max(map(pi.context_tokens, found)),
            }

    def calibrate(self) -> None:
        """Size the history from what the provider counts: past the limit and under the ceiling.

        Raises `SystemExit` without a usable size after three requests, before any run was paid for.
        """
        path = self.args.out / "history.json"
        if path.exists():
            self._build(json.loads(path.read_text())["chars_per_token"])
            return
        ratio = CHARS_PER_TOKEN
        for attempt in range(3):
            self._build(ratio)
            if spent(self.args.out) >= self.args.budget:
                raise SystemExit("The budget is used up before the history could be sized")
            run = self.args.out / "runs" / f"calibrate-{attempt}"
            with self.session(run) as (tree, session, start):
                pi.write_session(session, tree, self.history, self.model)
                try:
                    tokens = pi.context_tokens(self.turn(start, session, "Reply with OK.")[0])
                except pi.Died as error:
                    raise SystemExit(f"The request that sizes the history failed: {error}") from None
            if self.args.limit < tokens < self.ceiling:
                path.write_text(json.dumps({"chars_per_token": ratio, "context": tokens}) + "\n")
                return
            ratio = chars(self.history) / max(tokens - OVERHEAD, 1)
        raise SystemExit(f"The history has {tokens} tokens, not between {self.args.limit} and {self.ceiling}")

    def _build(self, ratio: float) -> None:
        self.history = build_history(self.source, int((self.target - OVERHEAD) * ratio))
        self.cut = cut_before(self.history, int((self.args.limit - OVERHEAD) * ratio))


def execute(out: Path, items: list[dict], budget: float, attempt: Callable[[dict, Path], dict]) -> bool:
    """Run what has no result yet, in order. False when the budget stopped it.

    Raises `SystemExit` when two runs in a row died twice, which points at the provider or the setup.
    """
    dead_before = False
    for item in items:
        run = out / "runs" / item["id"]
        result = run / "result.json"
        while not result.exists():
            if spent(out) >= budget:
                print(f"Budget used: ${spent(out):.2f} of ${budget:.2f}. No new run starts.")
                return False
            deaths = sorted(run.glob("died-*.txt"))
            if len(deaths) == 2:
                outcome: dict = {"passed": False, "died": True, "checks": {}}
            else:
                print(f"{item['id']}: started, ${spent(out):.2f} spent so far", flush=True)
                try:
                    outcome = {"died": False, **attempt(item, run)}
                except pi.Died as error:
                    run.mkdir(parents=True, exist_ok=True)
                    (run / f"died-{len(deaths)}.txt").write_text(f"{error}\n")
                    print(f"{item['id']}: died: {error}", flush=True)
                    continue
            run.mkdir(parents=True, exist_ok=True)
            result.write_text(json.dumps({**item, **outcome}) + "\n")
            if outcome["died"] and dead_before:
                raise SystemExit(
                    f"Two runs in a row died twice. If the provider was down or out of quota, delete "
                    f"their result.json and died-*.txt under {out / 'runs'} and start again."
                )
            dead_before = outcome["died"]
    return True


def results(out: Path, items: list[dict]) -> list[dict]:
    """The finished ones of `items`."""
    paths = (out / "runs" / item["id"] / "result.json" for item in items)
    return [json.loads(path.read_text()) for path in paths if path.exists()]


def pairs(found: list[dict]) -> dict[tuple[str, int], tuple[bool, bool]]:
    """`(passed full, passed compacted)` for every task and repeat that has both."""
    passed = {(r["condition"], r["task"], r["rep"]): r["passed"] for r in found}
    return {
        (task, rep): (value, passed["compacted", task, rep])
        for (condition, task, rep), value in passed.items()
        if condition == "full" and ("compacted", task, rep) in passed
    }


def reruns(found: list[dict]) -> list[dict]:
    """Both runs of each pair that disagrees, once more."""
    return [
        {"id": f"{condition}-{task}{rep}-again", "condition": condition, "task": task, "rep": rep}
        for (task, rep), (full, compacted) in sorted(pairs(found).items())
        if full != compacted
        for condition in ("full", "compacted")
    ]


def count_pairs(found: list[dict]) -> str:
    outcomes = list(pairs(found).values())
    names = {
        "both pass": (True, True),
        "only full": (True, False),
        "only compacted": (False, True),
        "both fail": (False, False),
    }
    return ", ".join(f"{name} {outcomes.count(value)}" for name, value in names.items())


def report(found: list[dict], again: list[dict], runs: int) -> str:
    """The tables of a finished or interrupted test."""
    lines = []
    for condition in CONDITIONS:
        rows = [r for r in found if r["condition"] == condition]
        dead = sum(r["died"] for r in rows)
        note = f", {dead} of them died twice and count as failed" if dead else ""
        lines.append(f"{condition}: {sum(r['passed'] for r in rows)}/{len(rows)} passed{note}")
        checks = sorted({name for r in rows for name in r["checks"]})
        failed = {name: sum(not r["checks"].get(name, True) for r in rows) for name in checks}
        if any(failed.values()):
            lines.append("  failed checks: " + ", ".join(f"{k} {v}" for k, v in failed.items() if v))
    lines.append(f"pairs: {count_pairs(found)}")
    if again:
        lines.append(f"disagreeing pairs, run again: {count_pairs(again)}")
    compacted = [r["passed"] for r in found if r["condition"] == "compacted"]
    # The issue sets 11 of 12. It sets no bar for 3, where one failure is already a third.
    needed = runs - 1 if runs == 12 else runs
    verdict = "not decided"
    if sum(compacted) >= needed:
        verdict = "met"
    elif len(compacted) - sum(compacted) > runs - needed:
        verdict = "NOT met"
    lines.append(f"bar, at least {needed} of {runs} compacted runs pass: {verdict}")
    empty = [r for r in found if r["condition"] == "none" and r["passed"]]
    if empty:
        lines.append(f"WARNING: {len(empty)} runs passed without any history, so these tasks don't need it")
    return "\n".join(lines)


def estimate(model: dict, target: int, runs: int) -> float:
    """A rough price: 8 requests of 1,000 output tokens per run, the history cached after the first."""
    price = {
        key: model["cost"].get(key, 0) / 1_000_000 for key in ("input", "output", "cacheRead", "cacheWrite")
    }
    write = price["cacheWrite"] or price["input"]

    def turn(context: int) -> float:
        return context * write + 7 * context * price["cacheRead"] + 8000 * price["output"]

    summary = target * price["input"] + 8000 * price["output"]
    return target * write + runs * (turn(target) + summary + turn(40_000)) + 3 * turn(8000)


def model_record(args: argparse.Namespace) -> dict:
    """Pi's registry entry for the model. No request goes out."""
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        (work / "home").mkdir()
        env = pi.environment(pi.agent_dir(work / "agent", args.login), work / "home", None)
        with pi.Pi(
            work,
            env,
            model=args.model,
            thinking=args.thinking,
            session=None,
            extensions=args.extension,
        ) as process:
            listed = process.run({"type": "get_available_models"}, 120)["data"]["models"]
    # Pi would accept an unknown id as a custom model, with another model's window and prices.
    for model in listed:
        if f"{model['provider']}/{model['id']}" == args.model:
            return model
    raise SystemExit(f"Pi lists no model {args.model} with the login in {args.login}")


def arguments(argv: list[str]) -> argparse.Namespace:
    login = os.environ.get("PI_CODING_AGENT_DIR") or str(Path.home() / ".pi/agent")
    parser = argparse.ArgumentParser(prog="python -m tests.live.compaction", description=__doc__)
    parser.add_argument("--model", required=True, help="provider/id, as Pi lists it")
    parser.add_argument("--limit", required=True, type=int, help="compact once the prompt passes this")
    parser.add_argument("--out", type=Path, help="results, kept to resume")
    parser.add_argument("--budget", type=float, help="dollars; no new run starts once Pi has reported them")
    parser.add_argument("--runs", type=int, choices=(12, 3), default=12, help="full and compacted runs each")
    parser.add_argument("--seed", type=int, default=2016)
    parser.add_argument("--thinking", default="medium")
    parser.add_argument("--login", type=Path, default=Path(login), help="Pi agent directory with the login")
    parser.add_argument("--extension", action="append", default=[], help="extension that adds the provider")
    parser.add_argument("--repo", default=REPO, help="history source")
    parser.add_argument("--commit", default=COMMIT)
    parser.add_argument("--dry-run", action="store_true", help="print plan and estimate, send no request")
    args = parser.parse_args(argv)
    # Pi starts in another directory.
    args.extension = [str(Path(p).resolve()) if Path(p).exists() else p for p in args.extension]
    if not args.dry_run and (args.out is None or args.budget is None or args.budget <= 0):
        parser.error("a run needs --out and a --budget in dollars; --dry-run shows what it costs")
    return args


def main(argv: list[str]) -> int:
    args = arguments(argv)
    if not pi.CLI.exists():
        raise SystemExit("Run `make install` first")
    model = model_record(args)
    live = Live(args, model)
    plan = {
        "model": args.model,
        "thinking": args.thinking,
        "limit": args.limit,
        "history_tokens": live.target,
        "repo": args.repo,
        "commit": args.commit,
        "harness": git(pi.ROOT, "rev-parse", "HEAD").strip(),
        "extensions": args.extension,
        "seed": args.seed,
        "runs": args.runs,
        "order": [item["id"] for item in schedule(args.runs, args.seed)],
        "measure": MEASURE,
        "stopping": STOPPING,
    }
    print(json.dumps(plan, indent=1))
    price = estimate(model, live.target, args.runs)
    print(f"Estimate for {args.model}: ${price:.0f} at Pi's prices, before reruns. Not a cap.")
    if args.dry_run:
        return 0
    args.out = args.out.resolve()
    write_plan(args.out, plan)
    recover(args.out)
    live.source = fetch(args.out / "source", args.repo, args.commit)
    live.calibrate()
    items = schedule(args.runs, args.seed)
    again: list[dict] = []
    if execute(args.out, items, args.budget, live.attempt):
        again = reruns(results(args.out, items))
        execute(args.out, again, args.budget, live.attempt)
    found = results(args.out, items)
    text = report(found, results(args.out, again), args.runs)
    over = sum(run.get("peak", 0) > live.ceiling for run in found)
    if over:
        text += f"\n{over} runs grew past {live.ceiling} tokens, where the price or the window changes"
    text += f"\nspent: ${spent(args.out):.2f} of ${args.budget:.2f}"
    (args.out / "report.txt").write_text(text + "\n")
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
