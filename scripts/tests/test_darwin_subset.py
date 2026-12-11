"""Test the Darwin TypeScript subset runner and its receipt verifier, with real files and a stubbed launcher.

References:
    https://vitest.dev/guide/reporters#json-reporter
"""

from __future__ import annotations

import copy
import json
import re
import runpy
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import darwin_subset as ds

SAMPLER = "resource_snapshot on the real host through the published sampler"
SCHEDULE = "installSchedule and transportWarning"
SHA = "a" * 40
RUN_ID = "4242"
SUBSET_GATE = ds.CHECK_TS_DARWIN_SUBSET
CELL = {
    "partial": True,
    "shards": [
        {
            "shard": "ts",
            "gates": SUBSET_GATE,
            "workspaces": (
                "packages/dev-tools packages/plan-mode packages/resource-sampler packages/session-kit"
            ),
        },
        {"shard": "subagents", "gates": SUBSET_GATE, "workspaces": "packages/subagents"},
        {"shard": "computer-use", "gates": "check-ts", "workspaces": "packages/computer-use"},
        {"shard": "python", "gates": "check-integration", "workspaces": ""},
    ],
}
CONCRETE = {
    "tests/sampler.test.ts": [
        "real local sampler samples the actual host twice with explicit platform semantics"
    ],
    "tests/darwin.test.ts": [
        "Darwin native identity and counters keeps failed PID metrics absent and accounts fixed native "
        "buffers within the shared cap"
    ],
    "tests/runtime.test.ts": [
        "actual sampler on {engine} measures host CPU from the second sample on, "
        "without stale runtime counters"
    ],
    "tests/resource/index.test.ts": [
        f"{SAMPLER} discovers a real child under its real parent in the full sample, "
        "matching an independent ps read",
        f"{SAMPLER} discovers the child in the reported window after the baseline scan loses its listing",
        f"{SAMPLER} discovers the child in the reported window after the second scan loses its listing",
    ],
    "tests/scenarios/nested-background-wake-e2e.test.ts": [
        "nested background wake e2e (real pi-mono, faux model) a general-purpose worker spawns a background "
        "code-reviewer, is woken with its transcript path, and reads it"
    ],
    "tests/background-wake.test.ts": [
        "createBackgroundWake waits for the next running child to settle, then for the rest"
    ],
    "tests/hermetic-dir.test.ts": ["canonicalizes hermetic roots before exposing paths or changing cwd"],
    "tests/package-resources.test.ts": [
        "resolveDeclaredPaths still resolves a package installed under a symlinked path"
    ],
    "tests/stats/schedule.test.ts": [
        f"{SCHEDULE} installs macOS LaunchAgent and preserves roots and harnesses on reinstall",
        f"{SCHEDULE} migrates with a stateful launchd manager and recovers disabled jobs",
    ],
}


def names(case: ds.Case, engine: str) -> list[str]:
    """Return concrete Vitest full names a real run would report for a case.

    Parameters:
        case (ds.Case): Reviewed case.
        engine (str): `node` or `bun`.

    Returns:
        list[str]: One full name per expected match.
    """
    label = "node v26.12.0" if engine == "node" else "bun 1.4.4"
    return [name.format(engine=label) for name in CONCRETE[case.file]]


def vitest_report(workspace: str, engine: str, status: str = "passed") -> dict[str, Any]:
    """Build a Vitest JSON report holding every case of a workspace plus an unrelated skipped test.

    Parameters:
        workspace (str): Subset workspace.
        engine (str): `node` or `bun`.
        status (str): Status of every matching assertion.

    Returns:
        dict[str, Any]: A decoded report.
    """
    results = [
        {
            "name": f"/work/{workspace}/{case.file}",
            "assertionResults": [{"fullName": name, "status": status} for name in names(case, engine)]
            + [{"fullName": "something unrelated", "status": "skipped"}],
        }
        for case in ds.CASES
        if case.workspace == workspace
    ]
    return {"testResults": results}


def receipt_for(shard: str, workspace: str, engine: str, **overrides: Any) -> dict[str, Any]:
    """Build the receipt a healthy shard writes, through the real evaluator.

    Parameters:
        shard (str): Planned shard.
        workspace (str): Subset workspace.
        engine (str): `node` or `bun`.
        **overrides (Any): Fields to replace.

    Returns:
        dict[str, Any]: A decoded receipt.
    """
    cases = [case for case in ds.CASES if case.workspace == workspace]
    receipt = {
        "schema": ds.SCHEMA,
        "kind": ds.RECEIPT_KIND,
        "partial": True,
        "sha": SHA,
        "os": "darwin",
        "arch": "arm64",
        "engine": engine,
        "engine_version": "v26.12.0" if engine == "node" else "1.4.4",
        "workspace": workspace,
        "shard": shard,
        "run_id": RUN_ID,
        "run_attempt": "1",
        "exit": 0,
        "cases": ds.evaluate(vitest_report(workspace, engine), cases),
    }
    return receipt | overrides


def write_all(directory: Path, attempt: str = "1", skip: tuple[str, str, str] | None = None) -> None:
    """Write one healthy receipt per planned `(shard, workspace, engine)`.

    Parameters:
        directory (Path): Receipt directory.
        attempt (str): Run attempt recorded in each.
        skip (tuple[str, str, str] | None): A key to leave out.
    """
    required, _ = ds.planned(CELL)
    for key in required:
        if key != skip:
            shard, workspace, engine = key
            path = directory / f"{shard}-{ds.workspace_name(workspace)}-{engine}.{attempt}.receipt.json"
            path.write_text(
                json.dumps(receipt_for(shard, workspace, engine, run_attempt=attempt)), encoding="utf-8"
            )


def verified(directory: Path, attempt: str = "1", cell: object = CELL) -> list[str]:
    """Verify a directory against the standard plan and return the problems.

    Parameters:
        directory (Path): Receipt directory.
        attempt (str): Current run attempt.
        cell (object): Planned cell.

    Returns:
        list[str]: Verification problems.
    """
    return ds.verify(directory, cell, SHA, RUN_ID, attempt)[0]


def test_every_reviewed_case_has_a_concrete_name_and_the_subset_covers_each_native_behavior() -> None:
    """Keep the manifest, its fixtures and the five behaviors the issue names in step."""
    assert {case.behavior for case in ds.CASES} == {
        "sampling",
        "child-discovery",
        "wake",
        "path-alias",
        "scheduling",
    }
    for case in ds.CASES:
        for engine in ds.ENGINES:
            found = names(case, engine)
            assert len(found) == case.expected
            assert all(re.fullmatch(case.full_name, name) for name in found)
    assert ds.SUBSET_WORKSPACES == (
        "packages/resource-sampler",
        "packages/dev-tools",
        "packages/subagents",
        "packages/session-kit",
    )
    assert ds.workspace_name("packages/todo") == "todo"
    assert ds.Case("b", "w", "f", "", "title").full_name == "title"


def test_pattern_for_is_a_loose_title_filter_the_evaluator_then_narrows() -> None:
    """Pass only titles to `-t`: Vitest joins suites with ` > `, the JSON `fullName` with a space."""
    cases = [case for case in ds.CASES if case.workspace == "packages/subagents"]
    pattern = ds.pattern_for(cases)
    assert " > " not in pattern
    for case in cases:
        for name in names(case, "node"):
            suite = re.match(case.suite, name) if case.suite else None
            title = name[suite.end() + 1 :] if suite else name
            vitest_name = f"{suite.group(0)} > {title}" if suite else title
            assert re.search(pattern, vitest_name), vitest_name
    assert not re.search(pattern, "createBackgroundWake > an unrelated title")


def test_evaluate_requires_exactly_the_expected_passing_assertions() -> None:
    """Fail a case that is skipped, missing, duplicated, failed or in the wrong file; ignore a non-report."""
    cases = [case for case in ds.CASES if case.workspace == "packages/subagents"]
    assert all(entry["ok"] for entry in ds.evaluate(vitest_report("packages/subagents", "node"), cases))
    for status in ("skipped", "pending", "todo", "failed"):
        found = ds.evaluate(vitest_report("packages/subagents", "node", status), cases)
        assert not any(entry["ok"] for entry in found), status
    report = vitest_report("packages/subagents", "node")
    removed = copy.deepcopy(report)
    removed["testResults"].pop(0)
    assert [entry["ok"] for entry in ds.evaluate(removed, cases)] == [False, True, True, True]
    doubled = copy.deepcopy(report)
    doubled["testResults"][0]["assertionResults"] *= 2
    assert next(iter(ds.evaluate(doubled, cases)))["ok"] is False
    elsewhere = copy.deepcopy(report)
    elsewhere["testResults"][0]["name"] = "/work/packages/other/tests/x.test.ts"
    assert next(iter(ds.evaluate(elsewhere, cases)))["ok"] is False
    for junk in (None, [], "text", {}):
        assert not any(entry["ok"] for entry in ds.evaluate(junk, cases))


def test_checkout_sha_reads_the_real_checkout_and_engine_version_the_real_runtime() -> None:
    """Resolve both observations from the machine, not from the environment."""
    assert re.fullmatch(r"[0-9a-f]{40}", ds.checkout_sha())
    assert ds.engine_version("node").startswith("v")


@pytest.mark.parametrize(
    "outcome",
    [OSError("missing"), subprocess.TimeoutExpired("bun", 1), subprocess.CompletedProcess([], 1, "x", "")],
)
def test_engine_version_is_empty_when_the_engine_is_missing_hung_or_failing(
    outcome: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Report no version rather than guessing one.

    Parameters:
        outcome (Any): Raised exception or failing completed process.
        monkeypatch (pytest.MonkeyPatch): Subprocess stub.
    """

    def fake(*args: object, **kwargs: object) -> subprocess.CompletedProcess[str]:
        """Raise or return the parametrized outcome in place of `subprocess.run`.

        Parameters:
            *args (object): Ignored command.
            **kwargs (object): Ignored options.

        Returns:
            subprocess.CompletedProcess[str]: The failing completed process.

        Raises:
            BaseException: The parametrized exception.
        """
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    monkeypatch.setattr(ds.subprocess, "run", fake)
    assert ds.engine_version("bun") == ""


class Launcher:
    """Stub for the Vitest launcher that writes a canned report to the requested output file."""

    def __init__(self, report: object, code: int | None = 0, write: bool = True) -> None:
        """Remember the canned behavior.

        Parameters:
            report (object): JSON-serializable report body.
            code (int | None): Exit status, or None to time out.
            write (bool): Whether to write the report file.
        """
        self.report, self.code, self.write = report, code, write
        self.calls: list[list[str]] = []

    def __call__(self, argv: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        """Record the invocation, write the report and return the canned status.

        Parameters:
            argv (list[str]): Launcher command.
            **kwargs (Any): Subprocess options.

        Returns:
            subprocess.CompletedProcess[str]: Canned result.

        Raises:
            subprocess.TimeoutExpired: The launcher was told to hang.
        """
        self.calls.append(argv)
        assert kwargs["timeout"] == ds.RUN_TIMEOUT_SECONDS
        if self.code is None:
            raise subprocess.TimeoutExpired(argv, 1)
        output = next(arg for arg in argv if arg.startswith("--outputFile=")).split("=", 1)[1]
        if self.write:
            Path(output).write_text(json.dumps(self.report), encoding="utf-8")
        return subprocess.CompletedProcess(argv, self.code)


@pytest.fixture
def stubbed(monkeypatch: pytest.MonkeyPatch) -> None:
    """Pin the observations a receipt records so tests are machine independent.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Stubs.
    """
    monkeypatch.setattr(ds, "checkout_sha", lambda: SHA)
    monkeypatch.setattr(ds, "engine_version", lambda engine: "v26.12.0" if engine == "node" else "1.4.4")
    monkeypatch.setattr(ds.platform, "machine", lambda: "arm64")
    monkeypatch.setattr(ds.sys, "platform", "darwin")


@pytest.mark.parametrize(
    ("report", "code", "write", "ok"),
    [
        (vitest_report("packages/subagents", "node"), 0, True, True),
        (vitest_report("packages/subagents", "node", "skipped"), 0, True, False),
        (vitest_report("packages/subagents", "node"), 1, True, False),
        (vitest_report("packages/subagents", "node"), None, True, False),
        ({}, 0, False, False),
    ],
)
def test_run_workspace_writes_a_receipt_and_reports_only_a_clean_run_as_ok(
    stubbed: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    report: object,
    code: int | None,
    write: bool,
    ok: bool,
) -> None:
    """Run the launcher with coverage off and a title filter; record the outcome either way.

    Parameters:
        stubbed (None): Pinned observations.
        monkeypatch (pytest.MonkeyPatch): Launcher stub.
        tmp_path (Path): Receipt directory.
        report (object): Canned report.
        code (int | None): Exit status or timeout.
        write (bool): Whether the report exists.
        ok (bool): Expected verdict.
    """
    launcher = Launcher(report, code, write)
    monkeypatch.setattr(ds.subprocess, "run", launcher)
    path, good = ds.run_workspace(
        "packages/subagents",
        "node",
        tmp_path,
        "subagents",
        {"GITHUB_RUN_ID": RUN_ID, "GITHUB_RUN_ATTEMPT": "2"},
    )
    assert good is ok
    (argv,) = launcher.calls
    assert argv[:3] == ["node", str(ds.REPO_ROOT / "scripts" / "run-vitest.ts"), "node"]
    assert "--coverage.enabled=false" in argv
    assert "--reporter=json" in argv
    assert argv[argv.index("-t") + 1] == ds.pattern_for(
        [c for c in ds.CASES if c.workspace == "packages/subagents"]
    )
    assert argv[-4:] == [
        "tests/scenarios/nested-background-wake-e2e.test.ts",
        "tests/background-wake.test.ts",
        "tests/hermetic-dir.test.ts",
        "tests/package-resources.test.ts",
    ]
    receipt = json.loads(path.read_text())
    assert (receipt["sha"], receipt["os"], receipt["arch"], receipt["shard"]) == (
        SHA,
        "darwin",
        "arm64",
        "subagents",
    )
    assert (receipt["run_id"], receipt["run_attempt"], receipt["exit"]) == (RUN_ID, "2", code)
    assert receipt["partial"] is True
    assert receipt["engine_version"] == "v26.12.0"
    assert (ds.check_receipt(receipt, SHA, RUN_ID) == []) is ok


def test_run_executes_every_subset_workspace_the_shard_owns_under_both_engines(
    stubbed: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Write one receipt per owned subset workspace and engine; leave unowned workspaces untouched.

    Parameters:
        stubbed (None): Pinned observations.
        monkeypatch (pytest.MonkeyPatch): Launcher stub.
        tmp_path (Path): Receipt directory.
        capsys (pytest.CaptureFixture[str]): Output.
    """
    reports = {ws: vitest_report(ws, "node") for ws in ds.SUBSET_WORKSPACES}

    def launcher(argv: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        """Write the canned report of the workspace the launcher runs in.

        Parameters:
            argv (list[str]): Launcher command.
            **kwargs (Any): Subprocess options, including `cwd`.

        Returns:
            subprocess.CompletedProcess[str]: A successful result.
        """
        cwd = Path(kwargs["cwd"]).relative_to(ds.REPO_ROOT).as_posix()
        output = next(arg for arg in argv if arg.startswith("--outputFile=")).split("=", 1)[1]
        Path(output).write_text(json.dumps(reports[cwd]), encoding="utf-8")
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(ds.subprocess, "run", launcher)
    out = tmp_path / "nested" / "receipts"
    owned = ["packages/dev-tools", "packages/plan-mode", "packages/resource-sampler"]
    assert ds.run(owned, out, "ts", {}) == 0
    assert sorted(p.name for p in out.glob("*.receipt.json")) == [
        f"ts-{name}-{engine}.receipt.json"
        for name in ("dev-tools", "resource-sampler")
        for engine in ("bun", "node")
    ]
    assert "FAILED" not in capsys.readouterr().out


def test_run_fails_when_a_case_fails_or_the_shard_owns_nothing(
    stubbed: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Never pass with nothing executed, and never hide one failing engine.

    Parameters:
        stubbed (None): Pinned observations.
        monkeypatch (pytest.MonkeyPatch): Launcher stub.
        tmp_path (Path): Receipt directory.
        capsys (pytest.CaptureFixture[str]): Output.
    """
    assert ds.run(["packages/plan-mode"], tmp_path, "ts", {}) == 1
    assert "::error title=Darwin subset empty::" in capsys.readouterr().out
    monkeypatch.setattr(
        ds.subprocess, "run", Launcher(vitest_report("packages/subagents", "node", "skipped"))
    )
    assert ds.run(["packages/subagents"], tmp_path, "subagents", {}) == 1
    assert capsys.readouterr().out.count("FAILED") == 2


def test_planned_derives_receipts_and_omissions_from_the_plan_alone() -> None:
    """Require a receipt per partial shard, subset workspace and engine; list the rest as NOT RUN."""
    required, omitted = ds.planned(CELL)
    assert list(required) == [
        (shard, workspace, engine)
        for shard, workspace in (
            ("ts", "packages/dev-tools"),
            ("ts", "packages/resource-sampler"),
            ("ts", "packages/session-kit"),
            ("subagents", "packages/subagents"),
        )
        for engine in ds.ENGINES
    ]
    assert omitted == ["packages/plan-mode"]
    for cell in (None, [], {}, CELL | {"partial": False}, CELL | {"partial": "true"}):
        assert ds.planned(cell) == ({}, [])


def test_a_complete_healthy_set_verifies(tmp_path: Path) -> None:
    """Accept exactly the planned receipts, and report the omitted workspaces.

    Parameters:
        tmp_path (Path): Receipt directory.
    """
    write_all(tmp_path)
    problems, omitted = ds.verify(tmp_path, CELL, SHA, RUN_ID, "1")
    assert (problems, omitted) == ([], ["packages/plan-mode"])


@pytest.mark.parametrize(
    ("mutation", "fragment"),
    [
        ({"sha": "b" * 40}, "sha is"),
        ({"run_id": "1"}, "run_id is"),
        ({"os": "linux"}, "os is 'linux'"),
        ({"partial": False}, "does not declare itself partial"),
        ({"exit": 1}, "Vitest exit 1"),
        ({"exit": None}, "Vitest exit None"),
        ({"engine_version": ""}, "engine version missing"),
        ({"engine_version": "26"}, "engine version missing"),
        ({"engine": "node", "engine_version": "v24.9.0"}, "predates native Darwin sampling"),
        ({"cases": []}, "recorded cases differ"),
        ({"schema": 2}, "not a darwin subset receipt"),
        ({"kind": "other"}, "not a darwin subset receipt"),
    ],
)
def test_a_receipt_with_the_wrong_identity_or_engine_fails(
    tmp_path: Path, mutation: dict[str, Any], fragment: str
) -> None:
    """Reject wrong SHA, run, OS, exit, engine and case list.

    Parameters:
        tmp_path (Path): Receipt directory.
        mutation (dict[str, Any]): Field overrides.
        fragment (str): Expected problem text.
    """
    write_all(tmp_path, skip=("ts", "packages/dev-tools", "node"))
    receipt = receipt_for("ts", "packages/dev-tools", "node") | mutation
    (tmp_path / "bad.receipt.json").write_text(json.dumps(receipt), encoding="utf-8")
    assert any(fragment in problem for problem in verified(tmp_path)), mutation


def test_an_old_bun_is_not_rejected_for_its_version_number(tmp_path: Path) -> None:
    """Only Node's major version gates native Darwin sampling; Bun carries its own native path.

    Parameters:
        tmp_path (Path): Receipt directory.
    """
    write_all(tmp_path, skip=("ts", "packages/dev-tools", "bun"))
    receipt = receipt_for("ts", "packages/dev-tools", "bun", engine_version="1.0.0")
    (tmp_path / "bun.receipt.json").write_text(json.dumps(receipt), encoding="utf-8")
    assert verified(tmp_path) == []


@pytest.mark.parametrize("status", ["skipped", "pending", "todo", "failed"])
def test_a_skipped_or_failed_case_inside_an_otherwise_valid_receipt_fails(
    tmp_path: Path, status: str
) -> None:
    """Recompute each verdict from the recorded assertions; a forged `ok` is not trusted.

    Parameters:
        tmp_path (Path): Receipt directory.
        status (str): Recorded assertion status.
    """
    write_all(tmp_path, skip=("ts", "packages/dev-tools", "node"))
    receipt = receipt_for("ts", "packages/dev-tools", "node")
    receipt["cases"][0]["matched"][0]["status"] = status
    receipt["cases"][0]["ok"] = True
    (tmp_path / "forged.receipt.json").write_text(json.dumps(receipt), encoding="utf-8")
    assert any("did not pass exactly 3 time(s)" in problem for problem in verified(tmp_path))


@pytest.mark.parametrize("edit", ["drop", "rename", "not-a-list"])
def test_a_receipt_whose_matched_assertions_do_not_fit_the_case_fails(tmp_path: Path, edit: str) -> None:
    """Reject missing, foreign-named and malformed matched lists.

    Parameters:
        tmp_path (Path): Receipt directory.
        edit (str): How the matched list is damaged.
    """
    write_all(tmp_path, skip=("ts", "packages/dev-tools", "node"))
    receipt = receipt_for("ts", "packages/dev-tools", "node")
    matched = receipt["cases"][0]["matched"]
    if edit == "drop":
        matched.pop()
    elif edit == "rename":
        matched[0]["name"] = "some other passing test"
    else:
        receipt["cases"][0]["matched"] = "three"
    (tmp_path / "bad.receipt.json").write_text(json.dumps(receipt), encoding="utf-8")
    assert any("did not pass exactly 3 time(s)" in problem for problem in verified(tmp_path))


def test_missing_duplicate_unplanned_and_unreadable_receipts_fail(tmp_path: Path) -> None:
    """Compare against the planned set in both directions.

    Parameters:
        tmp_path (Path): Receipt directory.
    """
    write_all(tmp_path, skip=("subagents", "packages/subagents", "bun"))
    (tmp_path / "dup.receipt.json").write_text(
        json.dumps(receipt_for("ts", "packages/dev-tools", "node")), encoding="utf-8"
    )
    (tmp_path / "wrong-shard.receipt.json").write_text(
        json.dumps(receipt_for("scripts", "packages/dev-tools", "node")), encoding="utf-8"
    )
    (tmp_path / "broken.receipt.json").write_text("{", encoding="utf-8")
    (tmp_path / "array.receipt.json").write_text("[]", encoding="utf-8")
    problems = verified(tmp_path)
    assert "missing receipt ('subagents', 'packages/subagents', 'bun')" in problems
    assert "duplicate receipt ('ts', 'packages/dev-tools', 'node')" in problems
    assert any("was not planned" in problem and "wrong-shard" in problem for problem in problems)
    assert "broken.receipt.json: unreadable" in problems
    assert "array.receipt.json: not an object" in problems


def test_nothing_planned_or_nothing_uploaded_fails(tmp_path: Path) -> None:
    """A partial cell with no receipts, or a plan that needs none, never verifies.

    Parameters:
        tmp_path (Path): Empty receipt directory.
    """
    assert len([p for p in verified(tmp_path) if p.startswith("missing receipt")]) == 8
    assert verified(tmp_path, cell={"partial": False}) == ["the plan requires no darwin subset receipts"]


def test_run_attempts_must_be_current_or_earlier_and_the_newest_decides(tmp_path: Path) -> None:
    """Accept a carried-over earlier attempt, prefer a later one, and refuse a future or malformed attempt.

    Parameters:
        tmp_path (Path): Receipt directory.
    """
    write_all(tmp_path, attempt="1")
    assert verified(tmp_path, attempt="2") == []
    failed = receipt_for("ts", "packages/dev-tools", "node", run_attempt="1", exit=1)
    (tmp_path / "stale.receipt.json").write_text(json.dumps(failed), encoding="utf-8")
    problems = verified(tmp_path, attempt="2")
    assert "stale.receipt.json: Vitest exit 1" in problems
    assert "duplicate receipt ('ts', 'packages/dev-tools', 'node')" in problems
    fixed = receipt_for("ts", "packages/dev-tools", "node", run_attempt="2")
    (tmp_path / "newer.receipt.json").write_text(json.dumps(fixed), encoding="utf-8")
    # The attempt-2 receipt beats both attempt-1 copies, including the failed one.
    assert not any("dev-tools" in p and "node" in p for p in verified(tmp_path, attempt="2"))
    for bad in ("3", "0", "x", "", "-1"):
        (tmp_path / "future.receipt.json").write_text(
            json.dumps(receipt_for("ts", "packages/dev-tools", "node", run_attempt=bad)), encoding="utf-8"
        )
        assert any("is not within 1..2" in p for p in verified(tmp_path, attempt="2")), bad


def test_malformed_recorded_cases_are_reported_not_raised(tmp_path: Path) -> None:
    """A receipt whose case rows are not objects fails verification instead of crashing the fan-in.

    Parameters:
        tmp_path (Path): Receipt directory.
    """
    write_all(tmp_path, skip=("ts", "packages/dev-tools", "node"))
    receipt = receipt_for("ts", "packages/dev-tools", "node", cases=[1])
    (tmp_path / "junk.receipt.json").write_text(json.dumps(receipt), encoding="utf-8")
    assert any("malformed receipt" in problem for problem in verified(tmp_path))


def test_summary_discloses_partial_evidence_and_what_did_not_run() -> None:
    """Name the PARTIAL status, the commit, the omissions and the full-evidence boundary."""
    text = ds.summary(CELL, ["packages/plan-mode", "packages/todo"], SHA, verified=True)
    assert "PARTIAL (ordinary main push)" in text
    assert SHA in text
    assert "8 Darwin subset receipts verified" in text
    assert "`packages/plan-mode`, `packages/todo`" in text
    assert "never a baseline or ratchet input" in text
    assert "FAILED verification" in ds.summary(CELL, [], SHA, verified=False)
    assert "including workspaces none" in ds.summary(CELL, [], SHA, verified=True)


def test_main_verifies_receipts_and_writes_the_job_summary(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Exit 0 for a healthy set, 1 with annotations for a broken one, and append to the step summary.

    Parameters:
        tmp_path (Path): Receipt directory.
        capsys (pytest.CaptureFixture[str]): Output.
    """
    write_all(tmp_path)
    step = tmp_path / "step-summary.md"
    argv = [
        "verify",
        "--receipts",
        str(tmp_path),
        "--plan-cell",
        json.dumps(CELL),
        "--sha",
        SHA,
        "--run-id",
        RUN_ID,
        "--run-attempt",
        "1",
    ]
    assert ds.main(argv, {"GITHUB_STEP_SUMMARY": str(step)}) == 0
    assert "PARTIAL" in step.read_text()
    assert "::error" not in capsys.readouterr().out
    assert ds.main([*argv[:-4], "--sha", "c" * 40, "--run-id", RUN_ID, "--run-attempt", "1"], {}) == 1
    out = capsys.readouterr().out
    assert "::error title=Darwin subset::" in out
    assert "FAILED verification" in out
    assert ds.main([*argv[:3], "--plan-cell", "not json", *argv[5:]], {}) == 1
    assert "::error title=Darwin subset plan::" in capsys.readouterr().out


def test_main_runs_a_shard_from_the_command_line(
    stubbed: None, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Parse `run` arguments and the process environment, then run the shard.

    Parameters:
        stubbed (None): Pinned observations.
        monkeypatch (pytest.MonkeyPatch): Launcher stub.
        tmp_path (Path): Receipt directory.
    """
    monkeypatch.setattr(ds.subprocess, "run", Launcher(vitest_report("packages/subagents", "node")))
    monkeypatch.setenv("GITHUB_RUN_ID", RUN_ID)
    args = ["run", "--out", str(tmp_path), "--shard", "subagents", "--workspaces", "packages/subagents"]
    assert ds.main(args) == 0
    assert json.loads(next(tmp_path.glob("*node.receipt.json")).read_text())["run_id"] == RUN_ID


def test_the_module_runs_as_a_script(tmp_path: Path) -> None:
    """Exit non-zero from the real entry point when the plan cell is not JSON.

    Parameters:
        tmp_path (Path): Receipt directory.
    """
    argv = ["darwin_subset.py", "verify", "--receipts", str(tmp_path), "--plan-cell", "{", "--sha", SHA]
    argv += ["--run-id", RUN_ID, "--run-attempt", "1"]
    old = sys.argv
    sys.argv = argv
    try:
        with pytest.raises(SystemExit) as stopped:
            runpy.run_path(str(Path(ds.__file__)), run_name="__main__")
    finally:
        sys.argv = old
    assert stopped.value.code == 1


def test_a_receipt_whose_matched_names_label_the_other_engine_fails(tmp_path: Path) -> None:
    """Tie the claimed engine to the runtime the executed test itself reported.

    Parameters:
        tmp_path (Path): Receipt directory.
    """
    write_all(tmp_path, skip=("ts", "packages/resource-sampler", "node"))
    receipt = receipt_for("ts", "packages/resource-sampler", "node")
    for case in receipt["cases"]:
        for matched in case["matched"]:
            matched["name"] = matched["name"].replace("node v26.12.0", "bun 1.4.4")
    (tmp_path / "wrong-engine.receipt.json").write_text(json.dumps(receipt), encoding="utf-8")
    assert any("did not pass exactly 1 time(s)" in problem for problem in verified(tmp_path))
