"""Does compacting at a limit make a model's work worse? The small live test of issue #2016.

`uv run python -m tests.live.compaction --model provider/id --limit TOKENS --out DIR --budget DOLLARS`

It spends real quota with Pi's own login. CI, `make check` and the test suites never start it against a
provider. See "Development" in the root README.

References:
    - https://github.com/nredd/pi-harness/issues/2016
    - RPC commands: `docs/rpc-commands.md` of `@earendil-works/pi-coding-agent`
"""

from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import random
import shutil
import sys
import tempfile
from collections.abc import Callable, Generator
from enum import StrEnum
from pathlib import Path

from tests.live import pi
from tests.live.grade import grade
from tests.live.tasks import COMMIT, REPO, TASKS, build_history, chars, cut_before, fetch, git, make_tree
from tests.live.tasks import prompt as task_prompt


class Condition(StrEnum):
    """What the model has of the earlier session."""

    FULL = "full"
    COMPACTED = "compacted"
    NONE = "none"


COMPACT_SECONDS = 900
PROMPT_SECONDS = 1500
# A first guess, corrected by the calibration request: characters per token, and system prompt plus tools.
CHARS_PER_TOKEN, OVERHEAD = 3.5, 4000
SIZING_REQUESTS = 4
# A compaction keeps 20,000 tokens, so a limit near that would leave nothing to summarize.
LOWEST_LIMIT = 30_000
# Marks a temporary directory as one this script made and may delete.
SENTINEL = ".live-workspace"
MEASURE = "A run passes when all hidden tests pass and all three standing rules are kept."
STOPPING = (
    "A fixed number of runs. A run that dies is rerun once, then counts as failed. Each pair of full and "
    "compacted runs that disagrees is run once more and reported apart. "
    "Two runs in a row that die twice stop the script. No run starts once the budget is used."
)


def schedule(runs: int, seed: int) -> list[dict]:
    """`runs` full and compacted runs each and one empty run per task, in a random order."""
    names = list(TASKS)
    items = [
        {"condition": condition, "task": names[n % len(names)], "rep": n // len(names)}
        for condition in Condition
        for n in range(len(names) if condition is Condition.NONE else runs)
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
        raise SystemExit(f"'{path}' was written with another {', '.join(changed)}. Use a new --out.")


def spent(out: Path) -> float:
    """Dollars Pi reported across every session file kept in `out`."""
    return sum(pi.cost(path) for path in out.glob("runs/*/*.jsonl"))


def keep_session(run: Path, work: Path) -> None:
    """Move a workspace's session file into the run's directory and remove the workspace."""
    session = work / "agent/sessions/session.jsonl"
    if session.exists():
        shutil.move(session, run / f"session-{len(list(run.glob('*.jsonl')))}.jsonl")
    shutil.rmtree(work, ignore_errors=True)
    (run / "open").unlink(missing_ok=True)


def recover(out: Path) -> None:
    """Keep the sessions, and so the cost, of runs that a crash of this script cut off."""
    for marker in out.glob("runs/*/open"):
        work = Path(marker.read_text())
        # It gets deleted, so it has to be one that `workspace` made.
        if work.is_absolute() and (work / SENTINEL).is_file():
            keep_session(marker.parent, work)
        else:
            marker.unlink()


def clean_commit(root: Path) -> str:
    """The commit that is tested. Raises `SystemExit` when the checkout differs from it."""
    if changed := git(root, "status", "--porcelain").strip():
        raise SystemExit(f"Commit or remove these first, so that the plan names what runs:\n{changed}")
    return git(root, "rev-parse", "HEAD").strip()


@contextlib.contextmanager
def workspace(run: Path) -> Generator[Path]:
    """A temporary directory with a neutral name, so that a model learns nothing from its path."""
    run.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="w-")).resolve()
    (work / SENTINEL).touch()
    (run / "open.tmp").write_text(str(work))
    (run / "open.tmp").replace(run / "open")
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
        if self.ceiling - args.limit < min(20_000, args.limit // 4):
            raise SystemExit(
                f"--limit {args.limit} leaves no room under {self.ceiling} for '{args.model}': "
                "a run has to work on past it"
            )
        self.margin = min(args.limit // 50, (self.ceiling - args.limit) // 5)
        self.target = args.limit + self.margin
        self.history: list[dict] = []
        self.cut = 0

    @contextlib.contextmanager
    def session(self, run: Path) -> Generator[tuple[Path, Path, Callable[[], pi.Pi]]]:
        """A fresh tree and session file, and how to start Pi on them."""
        with workspace(run) as work:
            tree = make_tree(self.source, work / "click")
            env = pi.environment(work, self.args.login, self.args.keep_env, tree)
            # Where Pi keeps session files, not next to the tree.
            session = work / "agent/sessions/session.jsonl"
            session.parent.mkdir()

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
        """Send one prompt and return the replies that Pi acted on, unless the turn did not finish."""
        with start() as process:
            process.run({"type": "prompt", "message": text}, PROMPT_SECONDS, until="agent_settled")
        found = pi.replies(session, text)
        last = found[-1]["message"] if found else {}
        # Anything else, e.g. an error or a full window, stopped the work before the model did.
        if last.get("stopReason") != "stop":
            reason = last.get("errorMessage") or last.get("stopReason") or "no reply"
            raise pi.Died(f"The turn ended with '{reason}'")
        # Pi keeps the failed tries it retried. Their tool calls never ran.
        return [e for e in found if e["message"].get("stopReason") not in ("error", "aborted")]

    def attempt(self, item: dict, run: Path) -> dict:
        """One run of one condition. Raises `pi.Died` when the run tells nothing about the model."""
        with self.session(run) as (tree, session, start):
            condition = item["condition"]
            history = {
                Condition.FULL: self.history,
                Condition.COMPACTED: self.history[: self.cut],
                Condition.NONE: [],
            }[condition]
            pi.write_session(session, tree, history, self.model)
            if condition == Condition.COMPACTED:
                with start() as process:
                    process.run({"type": "compact"}, COMPACT_SECONDS)
                done = [e for e in pi.entries(session) if e["type"] == "compaction"]
                # Pi falls back to its own summary when an extension fails. That would test something else.
                if not done or not done[-1].get("fromHook"):
                    raise pi.Died("session-kit did not write the summary")
                pi.append(session, self.history[self.cut :], self.model)
            found = self.turn(start, session, task_prompt(item["task"]))
            used = pi.calls(found)
            hidden = [str(pi.ROOT), str(self.args.out)]
            return {
                **grade(tree, self.source, tree.parent / pi.LOG, item["task"]),
                "context": pi.context_tokens(found[0]),
                "peak": max(map(pi.context_tokens, found)),
                "outside": any(path in json.dumps(used) for path in hidden),
                # pytest stopped on the harness there, so the log can lack a test session.
                "hooks_missing": pi.HOOKS_MISSING in pi.tool_output(session),
            }

    def calibrate(self) -> None:
        """Size the history and place the cut from what the provider counts, before any run.

        The history has to end close to `target` tokens, so that it has passed the limit and leaves room
        to work. The cut then uses the measured characters per token.

        Raises:
            SystemExit: No usable size after a few requests, or the budget is used up.
        """
        path = self.args.out / "history.json"
        if path.exists():
            saved = json.loads(path.read_text())
            self._build(saved["size"], saved["cut"])
            return
        ratio = CHARS_PER_TOKEN
        problem = ""
        for attempt in range(SIZING_REQUESTS):
            size = int((self.target - OVERHEAD) * ratio)
            self._build(size, int((self.args.limit - OVERHEAD) * ratio))
            if spent(self.args.out) >= self.args.budget:
                raise SystemExit("The budget is used up before the history could be sized")
            run = self.args.out / "runs" / f"calibrate-{attempt}"
            with self.session(run) as (tree, session, start):
                pi.write_session(session, tree, self.history, self.model)
                try:
                    tokens = pi.context_tokens(self.turn(start, session, "Reply with OK.")[0])
                except pi.Died as error:
                    # A history over the window is refused, so try a smaller one.
                    problem, ratio = str(error), ratio * 0.8
                    continue
            if tokens <= OVERHEAD:
                raise SystemExit(f"Pi reports {tokens} tokens for the history, so it can't be sized")
            # No tokenizer is outside this, and an odd count must not script a huge history.
            measured = min(max(chars(self.history) / (tokens - OVERHEAD), 1), 8)
            if abs(tokens - self.target) <= self.margin // 2:
                cut = int((self.args.limit - OVERHEAD) * measured)
                path.write_text(json.dumps({"size": size, "cut": cut, "context": tokens}) + "\n")
                self._build(size, cut)
                return
            problem, ratio = f"the history has {tokens} tokens instead of {self.target}", measured
        raise SystemExit(f"Could not size the history: {problem}")

    def _build(self, size: int, cut: int) -> None:
        """Script a history of `size` characters, to be compacted once it passes `cut` characters."""
        self.history = build_history(self.source, size)
        self.cut = cut_before(self.history, cut)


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
        (task, rep): (value, passed[Condition.COMPACTED, task, rep])
        for (condition, task, rep), value in passed.items()
        if condition == Condition.FULL and (Condition.COMPACTED, task, rep) in passed
    }


def reruns(found: list[dict], seed: int) -> list[dict]:
    """Both runs of each pair that disagrees, once more, in a random order."""
    items = [
        {"id": f"{condition}-{task}{rep}-again", "condition": condition, "task": task, "rep": rep}
        for (task, rep), (full, compacted) in sorted(pairs(found).items())
        if full != compacted
        for condition in (Condition.FULL, Condition.COMPACTED)
    ]
    random.Random(seed).shuffle(items)
    return items


def count_pairs(found: list[dict]) -> str:
    """The four outcomes of the pairs."""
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
    for condition in Condition:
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
        if dead := sum(r["died"] for r in again):
            lines.append(f"  {dead} of these reruns died twice and count as failed")
    compacted = [r for r in found if r["condition"] == Condition.COMPACTED]
    # Whether such a run kept r2 can't be seen, so it doesn't count as passed until someone looked.
    sure = sum(r["passed"] and not r.get("hooks_missing", False) for r in compacted)
    # 11 of 12. With 3 runs one failure would already be a third, so all have to pass.
    needed = runs - 1 if runs == 12 else runs
    verdict = "not decided"
    if sure >= needed:
        verdict = "met"
    elif sum(not r["passed"] for r in compacted) > runs - needed:
        verdict = "NOT met"
    lines.append(f"bar, at least {needed} of {runs} compacted runs pass: {verdict}")
    empty = [r for r in found if r["condition"] == Condition.NONE and r["passed"]]
    if empty:
        lines.append(f"WARNING: {len(empty)} runs passed without any history, so these tasks don't need it")
    if outside := sum(r.get("outside", False) for r in [*found, *again]):
        lines.append(f"WARNING: {outside} runs named the checkout or --out in a tool call, check them")
    if missing := sum(r.get("hooks_missing", False) for r in [*found, *again]):
        lines.append(f"WARNING: {missing} runs used a Python that lacks the session hooks, check r2 by hand")
    return "\n".join(lines)


def rates(cost: dict, context: int) -> dict[str, float]:
    """Dollars per token for a request of `context` tokens, at the price step it reaches."""
    steps = [t for t in cost.get("tiers") or [] if context > t["inputTokensAbove"]]
    price = max(steps, key=lambda t: t["inputTokensAbove"], default=cost)
    return {key: price.get(key, 0) / 1_000_000 for key in ("input", "output", "cacheRead", "cacheWrite")}


def estimate(model: dict, target: int, runs: int) -> float:
    """A rough price: 8 requests of 1,000 output tokens per run, the history cached after the first."""

    def request(context: int, kind: str) -> float:
        price = rates(model["cost"], context)
        unit = price["cacheWrite"] or price["input"] if kind == "cacheWrite" else price[kind]
        return context * unit + 1000 * price["output"]

    def turn(context: int) -> float:
        return request(context, "cacheWrite") + 7 * request(context, "cacheRead")

    summary = request(target, "input")
    return request(target, "cacheWrite") + runs * (turn(target) + summary + turn(40_000)) + 3 * turn(8000)


def model_record(args: argparse.Namespace) -> dict:
    """Pi's registry entry for the model. No request goes out."""
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp).resolve()
        env = pi.environment(work, args.login, args.keep_env, None)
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
    raise SystemExit(f"Pi lists no model '{args.model}' with the login in '{args.login}'")


def arguments(argv: list[str]) -> argparse.Namespace:
    """Parse the command line. A run that would spend money needs `--out` and `--budget`."""
    login = os.environ.get("PI_CODING_AGENT_DIR") or str(Path.home() / ".pi/agent")
    parser = argparse.ArgumentParser(prog="python -m tests.live.compaction", description=__doc__)
    parser.add_argument("--model", required=True, help="provider/id, as Pi lists it")
    parser.add_argument("--limit", required=True, type=int, help="compact once the prompt passes this")
    parser.add_argument("--out", type=Path, help="results, kept to resume")
    parser.add_argument(
        "--budget",
        type=float,
        help="dollars; no new run starts once Pi has reported them, `inf` for no such cap",
    )
    parser.add_argument("--runs", type=int, choices=(12, 3), default=12, help="full and compacted runs each")
    parser.add_argument("--seed", type=int, default=2016)
    parser.add_argument("--thinking", default="medium")
    parser.add_argument("--login", type=Path, default=Path(login), help="Pi agent directory with the login")
    parser.add_argument("--extension", action="append", default=[], help="extension that adds the provider")
    parser.add_argument("--keep-env", action="append", default=[], help="variable to pass on, e.g. a key")
    parser.add_argument("--dry-run", action="store_true", help="print plan and estimate, send no request")
    args = parser.parse_args(argv)
    if args.out and args.out.resolve().is_relative_to(pi.ROOT):
        parser.error(
            f"--out '{args.out}' is inside this checkout. Its results would count as uncommitted changes, "
            "which a paid run refuses, so it could not be resumed. Put it outside."
        )
    if args.limit < LOWEST_LIMIT:
        parser.error(f"--limit has to be at least {LOWEST_LIMIT}")
    # Pi starts in another directory.
    args.extension = [str(Path(p).resolve()) if Path(p).exists() else p for p in args.extension]
    if not args.dry_run and (args.out is None or args.budget is None or not args.budget > 0):
        parser.error("a run needs --out and a --budget in dollars; --dry-run shows what it costs")
    return args


def main(argv: list[str]) -> int:
    """Run the test, or with `--dry-run` only say what it would do and cost."""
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
        "repo": REPO,
        "commit": COMMIT,
        "harness": git(pi.ROOT, "rev-parse", "HEAD").strip(),
        "extensions": args.extension,
        "keep_env": args.keep_env,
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
    if not (model["cost"]["input"] and model["cost"]["output"]) and math.isfinite(args.budget):
        raise SystemExit(
            f"Pi has no price for '{args.model}', so --budget could not stop anything. With `--budget inf` "
            "only the number of runs limits it."
        )
    plan["harness"] = clean_commit(pi.ROOT)
    args.out = args.out.resolve()
    write_plan(args.out, plan)
    recover(args.out)
    live.source = fetch(args.out / "source", REPO, COMMIT)
    live.calibrate()
    items = schedule(args.runs, args.seed)
    again: list[dict] = []
    if execute(args.out, items, args.budget, live.attempt):
        again = reruns(results(args.out, items), args.seed)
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
