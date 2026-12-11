"""Run and verify the native Darwin TypeScript subset that ordinary main pushes use instead of every suite.

An ordinary push to `main` whose diff `ci_paths.is_partial_darwin_safe` accepts runs
`check-darwin-ts-subset` on the macOS TypeScript shards. Each shard runs the reviewed `CASES` under both Node
and Bun with the repository's isolated Vitest launcher and coverage disabled, then writes one receipt per
workspace and engine. The macOS fan-in verifies the receipts against the independently planned shards before
it reports success.

The result is PARTIAL evidence, never a full pass: the omitted suites report NOT RUN, the artifact is named
`coverage-partial-macos-14` so no full Darwin baseline or ratchet can read it, and frozen candidates plus
every dispatch keep the full `check-ts` run. Linux executions are never substituted.

References:
    https://vitest.dev/guide/reporters#json-reporter
    https://docs.github.com/en/actions/reference/workflows-and-actions/variables
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import subprocess
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from ci_paths import CHECK_TS_DARWIN_SUBSET

REPO_ROOT = Path(__file__).resolve().parents[1]
GIT = "/usr/bin/git"
SCHEMA = 1
RECEIPT_KIND = "darwin-ts-subset"
ENGINES = ("node", "bun")
DARWIN = "darwin"
RUN_TIMEOUT_SECONDS = 1200
VERSION_TIMEOUT_SECONDS = 30
# Node before 26 has no native Darwin process reads, so the sampler cases would test a fallback instead.
MIN_NODE_MAJOR = 26
VERSION_PATTERN = re.compile(r"v?(\d+)\.(\d+)\.(\d+)")
ENGINE_LABEL = re.compile(r"\b(node|bun) v?\d")


@dataclass(frozen=True)
class Case:
    """One native Darwin assertion that must run and pass.

    Parameters:
        behavior (str): Native behavior the case pins, for the receipt and summary.
        workspace (str): npm workspace path relative to the repository root.
        file (str): Test file relative to the workspace.
        suite (str): Regular expression for the enclosing `describe` titles joined by spaces, as Vitest's JSON
            `fullName` spells them; empty for a top-level test. It may span the engine version.
        name (str): Regular expression the test's own title must match.
        expected (int): Exact number of assertions the case must match in the file.
    """

    behavior: str
    workspace: str
    file: str
    suite: str
    name: str
    expected: int = 1

    @property
    def full_name(self) -> str:
        """Return the expression the whole JSON `fullName` must match.

        Returns:
            str: Suite and title joined by one space, or the title alone.
        """
        return f"{self.suite} {self.name}" if self.suite else self.name


CASES = (
    Case(
        "sampling",
        "packages/resource-sampler",
        "tests/sampler.test.ts",
        "real local sampler",
        "samples the actual host twice with explicit platform semantics",
    ),
    Case(
        "sampling",
        "packages/resource-sampler",
        "tests/darwin.test.ts",
        "Darwin native identity and counters",
        "keeps failed PID metrics absent and accounts fixed native buffers within the shared cap",
    ),
    Case(
        "sampling",
        "packages/resource-sampler",
        "tests/runtime.test.ts",
        r"actual sampler on (?:node|bun) v?[0-9.]+",
        "measures host CPU from the second sample on, without stale runtime counters",
    ),
    Case(
        "child-discovery",
        "packages/dev-tools",
        "tests/resource/index.test.ts",
        "resource_snapshot on the real host through the published sampler",
        r"(?:discovers a real child under its real parent in the full sample, matching an independent ps read"
        r"|discovers the child in the reported window after the (?:baseline|second) scan loses its listing)",
        expected=3,
    ),
    Case(
        "wake",
        "packages/subagents",
        "tests/scenarios/nested-background-wake-e2e.test.ts",
        r"nested background wake e2e \(real pi-mono, faux model\)",
        "a general-purpose worker spawns a background code-reviewer, is woken with its transcript path, "
        "and reads it",
    ),
    Case(
        "wake",
        "packages/subagents",
        "tests/background-wake.test.ts",
        "createBackgroundWake",
        "waits for the next running child to settle, then for the rest",
    ),
    Case(
        "path-alias",
        "packages/subagents",
        "tests/hermetic-dir.test.ts",
        "",
        "canonicalizes hermetic roots before exposing paths or changing cwd",
    ),
    Case(
        "path-alias",
        "packages/subagents",
        "tests/package-resources.test.ts",
        "resolveDeclaredPaths",
        "still resolves a package installed under a symlinked path",
    ),
    Case(
        "scheduling",
        "packages/session-kit",
        "tests/stats/schedule.test.ts",
        "installSchedule and transportWarning",
        r"(?:installs macOS LaunchAgent and preserves roots and harnesses on reinstall"
        r"|migrates with a stateful launchd manager and recovers disabled jobs)",
        expected=2,
    ),
)
SUBSET_WORKSPACES = tuple(dict.fromkeys(case.workspace for case in CASES))


def workspace_name(workspace: str) -> str:
    """Return a workspace's directory name.

    Parameters:
        workspace (str): npm workspace path.

    Returns:
        str: Its last path component.
    """
    return workspace.rsplit("/", 1)[-1]


def checkout_sha() -> str:
    """Return the checked-out commit, never an environment claim.

    Returns:
        str: Full `HEAD` object name.

    Raises:
        subprocess.CalledProcessError: Git cannot resolve `HEAD`.
    """
    done = subprocess.run(
        [GIT, "-C", str(REPO_ROOT), "rev-parse", "HEAD"], check=True, capture_output=True, text=True
    )
    return done.stdout.strip()


def engine_version(engine: str) -> str:
    """Return the engine version the shard's launcher will find first on `PATH`.

    Parameters:
        engine (str): `node` or `bun`.

    Returns:
        str: The reported version, or an empty string when the engine is missing or silent.
    """
    try:
        done = subprocess.run(
            [engine, "--version"],
            check=False,
            capture_output=True,
            text=True,
            timeout=VERSION_TIMEOUT_SECONDS,
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return done.stdout.strip() if done.returncode == 0 else ""


def pattern_for(cases: Sequence[Case]) -> str:
    """Join case titles into the loose `-t` filter a workspace run passes to Vitest.

    Vitest matches `-t` against suite and title joined by ` > `, not the space its JSON `fullName` uses, so
    the filter only narrows by title; `evaluate` then matches the exact full name.

    Parameters:
        cases (Sequence[Case]): One workspace's cases.

    Returns:
        str: An alternation of titles anchored at the end.
    """
    return "(?:" + "|".join(f"(?:{case.name})$" for case in cases) + ")"


def evaluate(report: object, cases: Sequence[Case]) -> list[dict[str, object]]:
    """Match each case against a Vitest JSON report and name every assertion it found.

    Parameters:
        report (object): Decoded Vitest JSON report.
        cases (Sequence[Case]): Cases to find.

    Returns:
        list[dict[str, object]]: One entry per case with its behavior, file, expression, matched assertions
            as `{name, status}` and the verdict `ok`. A case is ok only with exactly `expected` matches, all
            `passed`; a skipped, pending, todo or missing assertion is never ok.
    """
    results = report.get("testResults", []) if isinstance(report, dict) else []
    found: list[dict[str, object]] = []
    for case in cases:
        matched = [
            {"name": str(item.get("fullName")), "status": str(item.get("status"))}
            for result in results
            if str(result.get("name", "")).endswith(f"/{case.workspace}/{case.file}")
            for item in result.get("assertionResults", [])
            if re.fullmatch(case.full_name, str(item.get("fullName")))
        ]
        ok = len(matched) == case.expected and all(entry["status"] == "passed" for entry in matched)
        found.append(
            {
                "behavior": case.behavior,
                "file": case.file,
                "name": case.full_name,
                "matched": matched,
                "ok": ok,
            }
        )
    return found


def run_workspace(
    workspace: str, engine: str, out: Path, shard: str, env: dict[str, str]
) -> tuple[Path, bool]:
    """Run one workspace's cases under one engine and write its receipt.

    Parameters:
        workspace (str): A subset workspace.
        engine (str): `node` or `bun`.
        out (Path): Receipt directory.
        shard (str): Planned shard name.
        env (dict[str, str]): Runner environment (`GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT` are recorded).

    Returns:
        tuple[Path, bool]: The receipt path and whether Vitest and every case succeeded.
    """
    cases = [case for case in CASES if case.workspace == workspace]
    stem = f"{shard}-{workspace_name(workspace)}-{engine}"
    raw = out / f"{stem}.vitest.json"
    argv = [
        "node",
        str(REPO_ROOT / "scripts" / "run-vitest.ts"),
        engine,
        "--coverage.enabled=false",
        "--reporter=json",
        f"--outputFile={raw}",
        "-t",
        pattern_for(cases),
        *dict.fromkeys(case.file for case in cases),
    ]
    try:
        done = subprocess.run(
            argv, check=False, cwd=REPO_ROOT / workspace, env=env, timeout=RUN_TIMEOUT_SECONDS
        )
        status: int | None = done.returncode
    except subprocess.TimeoutExpired:
        status = None
    try:
        report: object = json.loads(raw.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        report = None
    found = evaluate(report, cases)
    receipt = {
        "schema": SCHEMA,
        "kind": RECEIPT_KIND,
        "partial": True,
        "sha": checkout_sha(),
        "os": sys.platform,
        "arch": platform.machine(),
        "engine": engine,
        "engine_version": engine_version(engine),
        "workspace": workspace,
        "shard": shard,
        "run_id": env.get("GITHUB_RUN_ID", ""),
        "run_attempt": env.get("GITHUB_RUN_ATTEMPT", ""),
        "exit": status,
        "cases": found,
    }
    path = out / f"{stem}.receipt.json"
    path.write_text(json.dumps(receipt, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return path, status == 0 and all(entry["ok"] for entry in found)


def run(workspaces: Sequence[str], out: Path, shard: str, env: dict[str, str]) -> int:
    """Run every subset workspace a shard owns under both engines.

    Parameters:
        workspaces (Sequence[str]): Workspaces the plan gave the shard.
        out (Path): Receipt directory, created if missing.
        shard (str): Planned shard name.
        env (dict[str, str]): Environment for the launcher and receipts.

    Returns:
        int: 0 when every case passed on both engines, else 1. A shard that owns no subset workspace fails
            rather than passing with nothing executed.
    """
    chosen = [workspace for workspace in SUBSET_WORKSPACES if workspace in workspaces]
    if not chosen:
        sys.stdout.write(f"::error title=Darwin subset empty::Shard '{shard}' owns no subset workspace\n")
        return 1
    out.mkdir(parents=True, exist_ok=True)
    failed = 0
    for workspace in chosen:
        for engine in ENGINES:
            path, ok = run_workspace(workspace, engine, out, shard, env)
            sys.stdout.write(f"{'ok' if ok else 'FAILED'}: {path.name}\n")
            failed += not ok
    return int(failed > 0)


def planned(cell: object) -> tuple[dict[tuple[str, str, str], None], list[str]]:
    """Derive the receipts a partial macOS cell must produce, and the workspaces it leaves NOT RUN.

    Parameters:
        cell (object): The decoded `owned (macos-14)` plan entry.

    Returns:
        tuple[dict[tuple[str, str, str], None], list[str]]: Ordered required `(shard, workspace, engine)`
            keys, and the planned partial-shard workspaces no case covers. An unplanned or non-partial cell
            has no requirement.
    """
    required: dict[tuple[str, str, str], None] = {}
    omitted: list[str] = []
    shards = cell.get("shards", []) if isinstance(cell, dict) and cell.get("partial") is True else []
    for shard in shards:
        if CHECK_TS_DARWIN_SUBSET not in str(shard.get("gates", "")).split():
            continue
        for workspace in str(shard.get("workspaces", "")).split():
            if workspace in SUBSET_WORKSPACES:
                required.update(dict.fromkeys((str(shard["shard"]), workspace, engine) for engine in ENGINES))
            else:
                omitted.append(workspace)
    return required, omitted


def labelled_other_engine(name: str, engine: str) -> bool:
    """Return whether a test name carries a runtime label that is not the receipt's engine.

    Parameters:
        name (str): Matched Vitest full name.
        engine (str): The engine the receipt claims.

    Returns:
        bool: True for `node v26...` under a Bun receipt or `bun 1.4...` under a Node one.
    """
    label = ENGINE_LABEL.search(name)
    return label is not None and label[1] != engine


def check_receipt(receipt: object, sha: str, run_id: str) -> list[str]:
    """Validate one receipt's identity and every case it recorded.

    Parameters:
        receipt (object): Decoded receipt.
        sha (str): Exact commit the run tested.
        run_id (str): Expected workflow run ID.

    Returns:
        list[str]: Problems; empty when the receipt proves every case ran and passed on Darwin.
    """
    if (
        not isinstance(receipt, dict)
        or receipt.get("kind") != RECEIPT_KIND
        or receipt.get("schema") != SCHEMA
    ):
        return ["not a darwin subset receipt"]
    problems = []
    for key, want in (("sha", sha), ("run_id", run_id), ("os", DARWIN)):
        if receipt.get(key) != want:
            problems.append(f"{key} is {receipt.get(key)!r}, expected {want!r}")
    if receipt.get("partial") is not True:
        problems.append("receipt does not declare itself partial")
    if receipt.get("exit") != 0:
        problems.append(f"Vitest exit {receipt.get('exit')!r}")
    version = VERSION_PATTERN.fullmatch(str(receipt.get("engine_version")))
    if version is None:
        problems.append("engine version missing")
    elif receipt.get("engine") == "node" and int(version[1]) < MIN_NODE_MAJOR:
        problems.append(f"node '{receipt.get('engine_version')}' predates native Darwin sampling")
    workspace = str(receipt.get("workspace"))
    engine = receipt.get("engine")
    wanted = [case for case in CASES if case.workspace == workspace]
    recorded = receipt.get("cases")
    if not isinstance(recorded, list) or [(c.get("file"), c.get("name")) for c in recorded] != [
        (case.file, case.full_name) for case in wanted
    ]:
        return [*problems, "recorded cases differ from the reviewed subset"]
    for case, entry in zip(wanted, recorded, strict=True):
        # Recompute the verdict from the matched assertions; the receipt's own `ok` is not trusted.
        matched = entry.get("matched")
        names = [m.get("name") for m in matched] if isinstance(matched, list) else []
        if (
            not isinstance(matched, list)
            or len(matched) != case.expected
            or any(m.get("status") != "passed" for m in matched)
            or any(re.fullmatch(case.full_name, str(name)) is None for name in names)
            or any(labelled_other_engine(str(name), str(engine)) for name in names)
        ):
            problems.append(
                f"case did not pass exactly {case.expected} time(s): {case.file} {case.full_name}"
            )
    return problems


def verify(directory: Path, cell: object, sha: str, run_id: str, attempt: str) -> tuple[list[str], list[str]]:
    """Compare every downloaded receipt with the independently planned set.

    A rerun repeats only failed shards, so a carried-over shard keeps its earlier attempt's receipt. Per
    planned key the highest attempt up to the current one decides; a later attempt supersedes an earlier
    failure, and the fan-in separately requires every shard job of this attempt to have succeeded.

    Parameters:
        directory (Path): Root of the downloaded shard artifacts, searched recursively.
        cell (object): Decoded `owned (macos-14)` plan entry.
        sha (str): Exact commit the run tested.
        run_id (str): Expected workflow run ID.
        attempt (str): Current run attempt.

    Returns:
        tuple[list[str], list[str]]: Problems (missing, duplicate, unexpected, future-attempt or failing
            receipts), and the workspaces reported NOT RUN.
    """
    required, omitted = planned(cell)
    problems: list[str] = [] if required else ["the plan requires no darwin subset receipts"]
    newest: dict[tuple[str, str, str], list[tuple[int, str, object]]] = {}
    for path in sorted(directory.rglob("*.receipt.json")):
        try:
            receipt = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            problems.append(f"{path.name}: unreadable")
            continue
        if not isinstance(receipt, dict):
            problems.append(f"{path.name}: not an object")
            continue
        key = (str(receipt.get("shard")), str(receipt.get("workspace")), str(receipt.get("engine")))
        got = str(receipt.get("run_attempt"))
        if key not in required:
            problems.append(f"{path.name}: receipt for {key} was not planned")
        elif not got.isdecimal() or not 1 <= int(got) <= int(attempt):
            problems.append(f"{path.name}: run attempt {got!r} is not within 1..{attempt}")
        else:
            newest.setdefault(key, []).append((int(got), path.name, receipt))
    for key in required:
        entries = newest.get(key, [])
        top = [entry for entry in entries if entry[0] == max((e[0] for e in entries), default=0)]
        if not top:
            problems.append(f"missing receipt {key}")
            continue
        if len(top) > 1:
            problems.append(f"duplicate receipt {key}")
        for _, name, receipt in top:
            try:
                found = check_receipt(receipt, sha, run_id)
            except (AttributeError, TypeError):
                found = ["malformed receipt"]
            problems.extend(f"{name}: {problem}" for problem in found)
    return problems, omitted


def summary(cell: object, omitted: Sequence[str], sha: str, *, verified: bool) -> str:
    """Render the PARTIAL disclosure for the job summary.

    Parameters:
        cell (object): Decoded `owned (macos-14)` plan entry.
        omitted (Sequence[str]): Workspaces whose suites were not run.
        sha (str): Tested commit.
        verified (bool): Whether every planned receipt verified.

    Returns:
        str: Markdown naming what ran and what did not.
    """
    required, _ = planned(cell)
    behaviors = ", ".join(sorted({case.behavior for case in CASES}))
    skipped = ", ".join(f"`{workspace}`" for workspace in omitted) or "none"
    outcome = (
        f"{len(required)} Darwin subset receipts verified"
        if verified
        else "Darwin subset FAILED verification"
    )
    return (
        "### macOS TypeScript: PARTIAL (ordinary main push)\n\n"
        f"Commit `{sha}`: {outcome} (Node and Bun; {behaviors}).\n\n"
        f"NOT RUN on macOS: the full TypeScript suites and their coverage, including workspaces {skipped}. "
        "This is not full Darwin evidence and never a baseline or ratchet input; frozen candidates and "
        "dispatches run the full `check-ts`. A previous push whose macOS run was cancelled or failed is not "
        "re-measured by this partial run.\n"
    )


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse the command line.

    Parameters:
        argv (Sequence[str] | None): Arguments, or `sys.argv` when omitted.

    Returns:
        argparse.Namespace: Parsed arguments.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    runner = commands.add_parser("run", help="Run the subset for one shard")
    runner.add_argument("--out", type=Path, required=True)
    runner.add_argument("--shard", required=True)
    runner.add_argument("--workspaces", nargs="+", required=True)
    checker = commands.add_parser("verify", help="Verify downloaded receipts against the plan")
    checker.add_argument("--receipts", type=Path, required=True)
    checker.add_argument("--plan-cell", required=True, help="JSON of the `owned (macos-14)` plan entry")
    checker.add_argument("--sha", required=True)
    checker.add_argument("--run-id", required=True)
    checker.add_argument("--run-attempt", required=True)
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None, env: dict[str, str] | None = None) -> int:
    """Run or verify the subset.

    Parameters:
        argv (Sequence[str] | None): Arguments, or `sys.argv` when omitted.
        env (dict[str, str] | None): Environment, or `os.environ` when omitted.

    Returns:
        int: Process exit status.
    """
    args = parse_args(argv)
    env = dict(os.environ) if env is None else env
    if args.command == "run":
        return run(args.workspaces, args.out, args.shard, env)
    try:
        cell = json.loads(args.plan_cell)
    except ValueError:
        sys.stdout.write("::error title=Darwin subset plan::The plan cell is not JSON\n")
        return 1
    problems, omitted = verify(args.receipts, cell, args.sha, args.run_id, args.run_attempt)
    for problem in problems:
        sys.stdout.write(f"::error title=Darwin subset::{problem}\n")
    text = summary(cell, omitted, args.sha, verified=not problems)
    sys.stdout.write(text)
    if env.get("GITHUB_STEP_SUMMARY"):
        with Path(env["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as handle:
            handle.write(f"\n{text}")
    return int(bool(problems))


if __name__ == "__main__":
    sys.exit(main())
