"""Synthetic counterexamples for the frozen full execution barrier.

References:
    https://docs.github.com/en/rest/actions/workflow-jobs
"""

from __future__ import annotations

import copy
import hashlib
import re
import runpy
import sys
from pathlib import Path
from typing import Any

import pytest
import yaml
from pi_release import release_gate as gate

SHA = "a" * 40
ROOT = Path(__file__).resolve().parents[3]
# The CI plan owns which owned gates and stack cells run; load it by path, `scripts/` is not a package.
sys.path.insert(0, str(ROOT / "scripts"))
CI_PLAN: dict[str, Any] = runpy.run_path(str(ROOT / "scripts/ci_paths.py"))


def ci_job(name: str) -> str:
    """Return the `ci.yml` job id that reports one expected job name.

    Parameters:
        name (str): Job name, e.g. `owned shard (macos-14, ts)` or `contracts (ubuntu-24.04)`.

    Returns:
        str: Job id; each OS has its own `owned-shards-<os>` and `owned-<os>` (fan-in) job.
    """
    if name == gate.WINDOWS_JOB:
        return "computer-use-windows"
    if name.startswith("owned "):
        system = name.split("(", maxsplit=1)[1].rstrip(")").split(",", maxsplit=1)[0]
        os_key = system.split("-", maxsplit=1)[0]
        prefix = "owned-shards" if name.startswith("owned shard (") else "owned"
        return f"{prefix}-{os_key}"
    return name.split(" ", maxsplit=1)[0]


def evidence() -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
    """Build explicit synthetic evidence, never a hosted execution receipt.

    Returns:
        tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]: Run, jobs and artifacts.
    """
    run = {
        "id": 42,
        "run_attempt": 2,
        "head_sha": SHA,
        "head_branch": "main",
        "event": "workflow_dispatch",
        "path": ".github/workflows/ci.yml",
        "status": "completed",
        "conclusion": "success",
    }
    jobs = [
        {
            "name": name,
            "run_id": 42,
            "run_attempt": 2,
            "head_sha": SHA,
            "status": "completed",
            "conclusion": "success",
            "started_at": JOB_WINDOWS.get(name, JOB_WINDOW)[0],
            "completed_at": JOB_WINDOWS.get(name, JOB_WINDOW)[1],
            "steps": [{"name": step, "status": "completed", "conclusion": "success"} for step in steps],
        }
        for name, steps in gate.expected_jobs().items()
    ]
    artifacts = [
        {
            "name": name.replace("<attempt>", "1"),
            "expired": False,
            "size_in_bytes": 1,
            "workflow_run": {"id": 42, "head_sha": SHA},
            "created_at": UPLOADS.get(name, "2026-11-03T10:30:00Z"),
        }
        for name in gate.expected_artifacts()
    ]
    return run, jobs, artifacts


JOB_WINDOW = ("2026-11-03T10:00:00Z", "2026-11-03T11:00:00Z")
# The Windows producer and the Ubuntu fan-in that downloads its upload run in disjoint windows, so
# binding the Windows artifact to the wrong job cannot pass.
JOB_WINDOWS = {
    gate.WINDOWS_JOB: ("2026-11-03T10:00:00Z", "2026-11-03T10:20:00Z"),
    "owned (ubuntu-24.04)": ("2026-11-03T10:40:00Z", "2026-11-03T11:00:00Z"),
}
UPLOADS = {gate.WINDOWS_ARTIFACT: "2026-11-03T10:10:00Z", "coverage-ubuntu-24.04": "2026-11-03T10:50:00Z"}


def test_exact_frozen_candidate() -> None:
    """A full execution needs no comparison against the moving current main tip.

    Returns:
        None: The exact immutable candidate is accepted.
    """
    assert gate.validate_execution(SHA, *evidence()) == 42


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("head_sha", "b" * 40),
        ("head_branch", "feature"),
        ("event", "push"),
        ("event", "pull_request"),
        ("status", "in_progress"),
        ("conclusion", "failure"),
        ("path", ".github/workflows/other.yml"),
    ],
)
def test_reject_other_or_incomplete_run(field: str, value: str) -> None:
    """Reject PR green checks, ordinary main runs and different candidates.

    Parameters:
        field (str): Run field to corrupt.
        value (str): Invalid value.

    Returns:
        None: Admission refuses the execution.
    """
    run, jobs, artifacts = evidence()
    run[field] = value
    with pytest.raises(ValueError, match="successful exact-SHA"):
        gate.validate_execution(SHA, run, jobs, artifacts)


@pytest.mark.parametrize(
    "change",
    [
        "missing",
        "duplicate",
        "skipped_step",
        "missing_steps",
        "old_attempt",
        "wrong_sha",
        "failed_job",
        "foreign_run",
        "in_progress",
    ],
)
def test_every_job_actually_executed(change: str) -> None:
    """Successful job labels alone cannot turn bypassed cells into release evidence.

    Parameters:
        change (str): Missing or invalid job mutation.

    Returns:
        None: Admission refuses incomplete execution.
    """
    run, jobs, artifacts = evidence()
    if change == "missing":
        jobs.pop()
    elif change == "duplicate":
        jobs.append(copy.deepcopy(jobs[0]))
    elif change == "skipped_step":
        jobs[0]["steps"][0]["conclusion"] = "skipped"
    elif change == "missing_steps":
        jobs[0]["steps"] = []
    elif change == "old_attempt":
        jobs[0]["run_attempt"] = 1
    elif change == "failed_job":
        # Every required step is green, but the job itself failed, e.g. a later unnamed step.
        jobs[0]["conclusion"] = "failure"
    elif change == "foreign_run":
        jobs[0]["run_id"] = 43
    elif change == "in_progress":
        jobs[0]["status"] = "in_progress"
    else:
        jobs[0]["head_sha"] = "b" * 40
    with pytest.raises(ValueError, match=r"verification (job|steps)"):
        gate.validate_execution(SHA, run, jobs, artifacts)


@pytest.mark.parametrize("change", ["missing", "expired", "wrong_run", "wrong_sha", "empty", "older_attempt"])
def test_complete_retained_artifacts(change: str) -> None:
    """Retained machine evidence is mandatory for every native cell.

    Parameters:
        change (str): Missing or invalid artifact mutation.

    Returns:
        None: Admission refuses missing or unrelated artifacts.
    """
    run, jobs, artifacts = evidence()
    if change == "missing":
        artifacts.pop()
    elif change == "expired":
        artifacts[0]["expired"] = True
    elif change == "wrong_run":
        artifacts[0]["workflow_run"]["id"] = 99
    elif change == "wrong_sha":
        artifacts[0]["workflow_run"]["head_sha"] = "b" * 40
    elif change == "older_attempt":
        artifacts[0]["created_at"] = "2026-11-03T09:59:59Z"
    else:
        artifacts[0]["size_in_bytes"] = 0
    with pytest.raises(ValueError, match="Missing retained"):
        gate.validate_execution(SHA, run, jobs, artifacts)


@pytest.mark.parametrize("shard", ["scripts", "python"])
def test_macos_partition_requires_each_selected_shard(shard: str) -> None:
    """Refuse a green fan-in with either independent Python producer job missing.

    Parameters:
        shard (str): Selected macOS shard removed from the execution evidence.
    """
    run, jobs, artifacts = evidence()
    name = f"owned shard (macos-14, {shard})"
    assert name in {job["name"] for job in jobs}
    jobs = [job for job in jobs if job["name"] != name]
    with pytest.raises(ValueError, match="verification job"):
        gate.validate_execution(SHA, run, jobs, artifacts)


def test_required_job_names_are_pinned() -> None:
    """Name every required cell literally, so dropping one cannot pass via `expected_jobs()` fixtures.

    Returns:
        None: The admission set is exactly the full lane.
    """
    assert set(gate.expected_jobs()) == {
        "owned (ubuntu-24.04)",
        "owned (macos-14)",
        "owned shard (ubuntu-24.04, subagents)",
        "owned shard (ubuntu-24.04, computer-use)",
        "owned shard (ubuntu-24.04, ts)",
        "owned shard (ubuntu-24.04, python)",
        "owned shard (macos-14, subagents)",
        "owned shard (macos-14, computer-use)",
        "owned shard (macos-14, ts)",
        "owned shard (macos-14, scripts)",
        "owned shard (macos-14, python)",
        "contracts (ubuntu-24.04)",
        "contracts (macos-14)",
        "stack (ubuntu-24.04, personal)",
        "stack (ubuntu-24.04, local)",
        "stack (macos-14, local)",
        "release-core / core (forks/pi)",
        "computer-use Rust (windows-x64)",
    }
    assert gate.expected_jobs()["owned (ubuntu-24.04)"] == {
        "Require every planned shard to succeed",
        "Coverage accounting (existing reports, including test failures)",
        "Download Windows x64 coverage",
        "Account for Windows x64 coverage separately",
    }
    assert gate.expected_jobs()["computer-use Rust (windows-x64)"] == {
        "Native Windows tests and LLVM reports (no desktop interaction)",
        "Preserve Windows source-bound native reports",
    }
    assert set(gate.expected_artifacts()) >= {"computer-use-rust-windows-x64-<attempt>"}
    assert gate.expected_jobs()["release-core / core (forks/pi)"] == {
        "Build",
        "Check without rewriting",
        "Build the pi-env daemon",
        "Test (isolated HOME, no credentials)",
    }


@pytest.mark.parametrize(
    ("job", "step"),
    [
        ("owned (ubuntu-24.04)", "Download Windows x64 coverage"),
        ("owned (ubuntu-24.04)", "Account for Windows x64 coverage separately"),
        ("computer-use Rust (windows-x64)", "Native Windows tests and LLVM reports (no desktop interaction)"),
        ("computer-use Rust (windows-x64)", "Preserve Windows source-bound native reports"),
        ("computer-use Rust (windows-x64)", None),
    ],
)
def test_windows_coverage_must_execute(job: str, step: str | None) -> None:
    """A green dispatch whose Windows producer or accounting was skipped is not release evidence.

    Parameters:
        job (str): Job whose Windows evidence is removed.
        step (str | None): Step reported as skipped, or null to drop the whole job.

    Returns:
        None: Admission refuses the skipped Windows check.
    """
    run, jobs, artifacts = evidence()
    record = next(item for item in jobs if item["name"] == job)
    if step is None:
        jobs.remove(record)
    else:
        next(item for item in record["steps"] if item["name"] == step)["conclusion"] = "skipped"
    with pytest.raises(ValueError, match=re.escape(job)):
        gate.validate_execution(SHA, run, jobs, artifacts)


@pytest.mark.parametrize(
    ("name", "admitted"),
    [
        ("computer-use-rust-windows-x64-1", True),
        ("computer-use-rust-windows-x64-12", True),
        ("computer-use-rust-windows-x64-0", False),
        ("computer-use-rust-windows-x64-01", False),
        ("computer-use-rust-windows-x64-", False),
        ("computer-use-rust-windows-x64-1a", False),
        ("computer-use-rust-windows-x64-<attempt>", False),
        ("computer-use-rust-linux-x64-1", False),
    ],
)
def test_windows_artifact_is_the_producers_attempt_numbered_upload(name: str, admitted: bool) -> None:
    """Accept only the producer's `computer-use-rust-windows-x64-<attempt>` upload.

    Parameters:
        name (str): Listed artifact name.
        admitted (bool): Whether it is the Windows producer's upload.

    Returns:
        None: Only a positive attempt number qualifies; the job window still binds it.
    """
    run, jobs, artifacts = evidence()
    windows = next(item for item in artifacts if item["name"].startswith("computer-use-rust-windows-x64-"))
    windows["name"] = name
    if admitted:
        assert gate.validate_execution(SHA, run, jobs, artifacts) == 42
    else:
        with pytest.raises(ValueError, match=r"\['computer-use-rust-windows-x64-<attempt>'\]"):
            gate.validate_execution(SHA, run, jobs, artifacts)


@pytest.mark.parametrize(
    ("created_at", "admitted"),
    [
        ("2026-11-03T10:10:00Z", True),
        ("2026-11-03T10:50:00Z", False),
        ("2026-11-03T10:30:00Z", False),
    ],
)
def test_windows_artifact_is_bound_to_the_producer_window(created_at: str, admitted: bool) -> None:
    """A correctly named upload from the Ubuntu fan-in's window, or neither window, is not the producer's.

    Parameters:
        created_at (str): Upload time of `computer-use-rust-windows-x64-1`.
        admitted (bool): Whether it falls in the Windows producer's own job window.

    Returns:
        None: Only an upload inside the producer's window is admitted.
    """
    run, jobs, artifacts = evidence()
    next(item for item in artifacts if item["name"] == "computer-use-rust-windows-x64-1")["created_at"] = (
        created_at
    )
    if admitted:
        assert gate.validate_execution(SHA, run, jobs, artifacts) == 42
    else:
        with pytest.raises(ValueError, match=r"\['computer-use-rust-windows-x64-<attempt>'\]"):
            gate.validate_execution(SHA, run, jobs, artifacts)


def rerun_failed_jobs_evidence() -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
    """Shape evidence like run 41140655723 after "Re-run failed jobs" of `owned (macos-14)`.

    Attempt 2 lists every job with `run_attempt` 2, but only the re-run job started after
    `run_started_at`. Carried-over jobs and their artifacts keep attempt-1 timestamps, and the run
    holds two `coverage-macos-14` artifacts, the failed attempt's and the re-run's.

    Returns:
        tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]: Run, jobs and artifacts.
    """
    run, jobs, artifacts = evidence()
    run["run_started_at"] = "2026-11-03T16:46:17Z"
    for job in jobs:
        job["started_at"], job["completed_at"] = "2026-10-30T22:49:58Z", "2026-10-30T23:30:00Z"
        if job["name"] == "owned (macos-14)":
            job["started_at"], job["completed_at"] = "2026-11-03T16:46:22Z", "2026-11-03T17:13:30Z"
    for artifact in artifacts:
        artifact["created_at"] = "2026-10-30T23:02:47Z"
        if artifact["name"] == "coverage-macos-14":
            artifact["created_at"] = "2026-11-03T17:11:48Z"
    stale = copy.deepcopy(next(item for item in artifacts if item["name"] == "coverage-macos-14"))
    stale["created_at"] = "2026-10-30T23:34:09Z"
    artifacts.insert(0, stale)
    return run, jobs, artifacts


def test_failed_jobs_rerun_admits_carried_over_evidence() -> None:
    """Carried-over jobs keep their attempt-1 artifacts; the re-run job uses its own upload.

    Returns:
        None: The completed rerun qualifies.
    """
    assert gate.validate_execution(SHA, *rerun_failed_jobs_evidence()) == 42


def test_failed_jobs_rerun_refuses_the_failed_attempts_artifact() -> None:
    """Without the re-run's upload, the failed attempt's same-named artifact is not evidence.

    Returns:
        None: The stale artifact predates its producing job and refuses.
    """
    run, jobs, artifacts = rerun_failed_jobs_evidence()
    artifacts = [item for item in artifacts if item["created_at"] != "2026-11-03T17:11:48Z"]
    with pytest.raises(
        ValueError, match=r"Missing retained full verification artifacts: \['coverage-macos-14'\]"
    ):
        gate.validate_execution(SHA, run, jobs, artifacts)


def test_workflow_execution_names_and_barriers() -> None:
    """Bind the bounded verifier to real producers and both privileged entrypoints.

    Returns:
        None: Step contracts and before-write workflow ordering agree.
    """
    ci = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text())
    fork = yaml.safe_load((ROOT / ".github/workflows/forks.yml").read_text())
    for name, required in gate.expected_jobs().items():
        job = fork["jobs"]["core"] if name.startswith("release-core") else ci["jobs"][ci_job(name)]
        assert required <= {step.get("name") for step in job["steps"]}
    assert ci["jobs"]["release-core"]["uses"] == "./.github/workflows/forks.yml"
    for workflow, job_names in [("publish.yml", ["verify", "publish"]), ("promote-stack.yml", ["verify"])]:
        cfg = yaml.safe_load((ROOT / ".github/workflows" / workflow).read_text())
        for name in job_names:
            steps = cfg["jobs"][name]["steps"]
            barriers = [
                i for i, step in enumerate(steps) if "-m pi_release.release_gate" in step.get("run", "")
            ]
            assert len(barriers) == 1
            assert cfg["jobs"][name]["permissions"]["actions"] == "read"
            protected = [
                i
                for i, step in enumerate(steps)
                if "npm publish" in step.get("run", "")
                or "-m pi_release.promotion_verify" in step.get("run", "")
            ]
            assert all(barriers[0] < index for index in protected)


def test_fork_check_step_mirrors_the_selected_core_script() -> None:
    """Keep every selected core check in CI, changing only Biome's write mode.

    Returns:
        None: The drift guard and executed commands match the pinned fork baseline.
    """
    fork = yaml.safe_load((ROOT / ".github/workflows/forks.yml").read_text())
    step = next(
        item for item in fork["jobs"]["core"]["steps"] if item.get("name") == "Check without rewriting"
    )
    assert fork["jobs"]["core"]["defaults"]["run"]["working-directory"] == "forks/pi"
    assert "working-directory" not in step
    assert step["run"] == "python3 ../../scripts/ci_fork_check.py"
    for event in ("pull_request", "push"):
        assert "scripts/ci_fork_check.py" in fork[True][event]["paths"]  # PyYAML's YAML 1.1 `on` key
    # SHA-256 of package.json scripts.check (UTF-8, no newline) at nredd/pi a40a2ced.
    check: dict[str, Any] = runpy.run_path(str(ROOT / "scripts/ci_fork_check.py"))
    assert hashlib.sha256(check["EXPECTED_CHECK"].encode()).hexdigest() == (
        "e5a6b847c47bcce786f73f9ee0268872e57c5ddeab30884cbc960b91c6b6c0cd"
    )


def test_stack_cells_are_exactly_the_executing_matrix() -> None:
    """Require every stack cell the plan runs, and never a cell it reports NOT RUN.

    Returns:
        None: The verifier's stack cells and platforms match `ci.yml` and `CI_PLAN["STACK_NOT_RUN"]`.
    """
    jobs = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text())["jobs"]
    rows = [row for name in ("stack", "stack-macos") for row in jobs[name]["strategy"]["matrix"]["include"]]
    executing = {(row["os"], row["stack"], row["platform"]) for row in rows}
    assert {name for name in gate.expected_jobs() if name.startswith("stack ")} == {
        f"stack ({os}, {stack})" for os, stack, _ in executing
    }
    assert set(gate.STACK_CELLS) == executing


def test_owned_gate_steps_follow_the_plan_and_exist_in_the_workflow() -> None:
    """Bind the verifier's owned shards and steps to the plan and to the real steps in `ci.yml`.

    Returns:
        None: Each shard requires exactly its planned gate steps, each fan-in its shard and accounting steps,
            all present in the jobs that run them.
    """
    plan = {
        system: {shard.name: shard.gates for shard in shards}
        for system, shards in CI_PLAN["OWNED_SHARDS"].items()
    }
    assert plan == gate.OWNED_SHARDS
    assert set(gate.OWNED_GATE_STEPS) == {name for gates in CI_PLAN["OWNED_GATES"].values() for name in gates}
    jobs = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text())["jobs"]
    for system in gate.SYSTEMS:
        shard_steps = {step.get("name") for step in jobs[ci_job(f"owned shard ({system}, x)")]["steps"]}
        fan_in_steps = {step.get("name") for step in jobs[ci_job(f"owned ({system})")]["steps"]}
        assert set(gate.OWNED_GATE_STEPS.values()) <= shard_steps
        assert set(gate.OWNED_FAN_IN_STEPS) <= fan_in_steps
        windows = set(gate.WINDOWS_FAN_IN_STEPS) if system == "ubuntu-24.04" else set()
        assert gate.expected_jobs()[f"owned ({system})"] == set(gate.OWNED_FAN_IN_STEPS) | windows
        for shard, gates in plan[system].items():
            required = gate.expected_jobs()[f"owned shard ({system}, {shard})"]
            assert required == {gate.OWNED_GATE_STEPS[name] for name in gates}


def test_discovery_reads_all_pages(monkeypatch: pytest.MonkeyPatch) -> None:
    """Select qualified exact evidence after an unsuitable old execution.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Isolated API replacement.

    Returns:
        None: Paged evidence is flattened and a complete execution qualifies.
    """
    run, jobs, artifacts = evidence()
    paths: list[str] = []

    def api(path: str) -> Any:
        """Replay paginated run, current-attempt job and artifact responses.

        Parameters:
            path (str): Read-only Actions endpoint requested by the real verifier.

        Returns:
            Any: Slurped synthetic REST pages for the requested collection or detail.
        """
        paths.append(path)
        if "/workflows/" in path:
            return [
                {"workflow_runs": [{"id": 1, "head_sha": SHA}]},
                {"workflow_runs": [{"id": 42, "head_sha": SHA}]},
            ]
        if path.endswith("/runs/1"):
            return [run | {"id": 1, "conclusion": "failure"}]
        if path.endswith("/runs/42"):
            return [run]
        if "/jobs?" in path:
            return [{"jobs": jobs[:3]}, {"jobs": jobs[3:]}]
        return [{"artifacts": artifacts}]

    monkeypatch.setattr(gate, "api", api)
    assert gate.require_full_verification("nredd/pi-harness", SHA) == 42
    assert paths[0] == (
        f"repos/nredd/pi-harness/actions/workflows/ci.yml/runs?head_sha={SHA}&event=workflow_dispatch&per_page=100"
    )
    assert not any("/runs/1/" in path for path in paths)


def test_discovery_skips_a_successful_but_incomplete_run(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """A green dispatch missing a cell is logged and skipped, and a later complete one qualifies.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Isolated API replacement.
        caplog (pytest.LogCaptureFixture): Captured skip diagnostics.

    Returns:
        None: The complete execution is selected.
    """
    run, jobs, artifacts = evidence()
    first = run | {"id": 7}

    def api(path: str) -> Any:
        """Serve one successful run lacking a job, then a complete run.

        Parameters:
            path (str): Read-only Actions endpoint.

        Returns:
            Any: Slurped synthetic pages.
        """
        if "/workflows/" in path:
            return [{"workflow_runs": [{"id": 7, "head_sha": SHA}, {"id": 42, "head_sha": SHA}]}]
        if path.endswith("/runs/7"):
            return [first]
        if path.endswith("/runs/42"):
            return [run]
        if "/runs/7/" in path and "/jobs?" in path:
            return [{"jobs": [job | {"run_id": 7} for job in jobs[1:]]}]
        if "/jobs?" in path:
            return [{"jobs": jobs}]
        return [{"artifacts": artifacts}]

    monkeypatch.setattr(gate, "api", api)
    with caplog.at_level("INFO", logger=gate.LOGGER.name):
        assert gate.require_full_verification("nredd/pi-harness", SHA) == 42
    assert "CI run 7 does not qualify: Missing or ambiguous full verification job" in caplog.text


@pytest.mark.parametrize(
    "pages",
    [[{}], [{"workflow_runs": [{"id": "42", "head_sha": SHA}]}], [{"workflow_runs": [{"id": 42}]}]],
)
def test_malformed_pages_refuse(monkeypatch: pytest.MonkeyPatch, pages: list[dict[str, Any]]) -> None:
    """A malformed REST page is a validation refusal, never a raw `KeyError`.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Isolated API replacement.
        pages (list[dict[str, Any]]): Broken run listing.

    Returns:
        None: Validation refuses.
    """
    monkeypatch.setattr(gate, "api", lambda _path: pages)
    with pytest.raises(ValueError, match="validation error"):
        gate.require_full_verification("nredd/pi-harness", SHA)


@pytest.mark.parametrize(
    ("outcome", "code", "message"),
    [
        (42, 0, f"Full frozen candidate verification: {SHA}, CI run 42"),
        (ValueError("no run"), 1, "Release verification refused: no run"),
        (gate.EvidenceError("gh failed"), 1, "Release verification refused: gh failed"),
        (KeyError("workflow_runs"), None, ""),
    ],
)
def test_main_exit_codes(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    outcome: int | Exception,
    code: int | None,
    message: str,
) -> None:
    """Zero with evidence, one when refused, and a harness bug is a traceback, not a refusal.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Isolated barrier replacement.
        caplog (pytest.LogCaptureFixture): Captured barrier diagnostics.
        outcome (int | Exception): Run ID returned, or error raised, by the barrier.
        code (int | None): Expected exit code, `None` when the error must propagate.
        message (str): Expected log line.

    Returns:
        None: Each outcome is distinguishable.
    """

    def barrier(_repo: str, _sha: str) -> int:
        """Return or raise the parametrized outcome.

        Parameters:
            _repo (str): Unused repository.
            _sha (str): Unused candidate.

        Returns:
            int: The run ID outcome.

        Raises:
            Exception: The error outcome.
        """
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    caplog.set_level("INFO", logger=gate.LOGGER.name)
    monkeypatch.setattr(gate, "require_full_verification", barrier)
    argv = ["--repo", "nredd/pi-harness", "--source-sha", SHA]
    if code is None:
        with pytest.raises(KeyError):
            gate.main(argv)
        assert "refused" not in caplog.text
    else:
        assert gate.main(argv) == code
        assert message in caplog.text


@pytest.mark.parametrize(
    ("created_at", "admitted"),
    [
        ("2026-11-03T10:00:00Z", True),
        ("2026-11-03T11:00:00Z", True),
        ("2026-11-03T10:00:00+00:00", True),
        ("2026-11-03T12:30:00+02:00", True),
        ("2026-11-03T09:59:59Z", False),
        ("2026-11-03T11:00:01Z", False),
    ],
)
def test_artifact_must_fall_inside_its_producing_job(created_at: str, admitted: bool) -> None:
    """Both bounds are inclusive and offsets compare as instants.

    Parameters:
        created_at (str): Upload timestamp for `coverage-macos-14`, whose job ran 10:00-11:00Z.
        admitted (bool): Whether the upload is evidence.

    Returns:
        None: Boundary and offset timestamps are judged as instants.
    """
    run, jobs, artifacts = evidence()
    next(item for item in artifacts if item["name"] == "coverage-macos-14")["created_at"] = created_at
    if admitted:
        assert gate.validate_execution(SHA, run, jobs, artifacts) == 42
    else:
        with pytest.raises(
            ValueError, match=r"Missing retained full verification artifacts: \['coverage-macos"
        ):
            gate.validate_execution(SHA, run, jobs, artifacts)


@pytest.mark.parametrize("record", ["artifact", "job"])
def test_naive_timestamps_refuse(record: str) -> None:
    """A timestamp without an offset is not an instant and never compares.

    Parameters:
        record (str): Which record loses its offset.

    Returns:
        None: Validation refuses.
    """
    run, jobs, artifacts = evidence()
    if record == "artifact":
        artifacts[0]["created_at"] = "2026-11-03T10:30:00"
    else:
        jobs[0]["started_at"] = "2026-11-03T10:00:00"
    with pytest.raises(ValueError, match="timezone"):
        gate.validate_execution(SHA, run, jobs, artifacts)


def test_two_uploads_inside_one_job_are_ambiguous() -> None:
    """Never pick the newest of several same-named uploads from one producing job.

    Returns:
        None: Duplicate evidence refuses.
    """
    run, jobs, artifacts = evidence()
    artifacts.append(copy.deepcopy(artifacts[0]) | {"created_at": "2026-11-03T10:45:00Z"})
    with pytest.raises(ValueError, match="Missing retained"):
        gate.validate_execution(SHA, run, jobs, artifacts)


def test_unfinished_producer_has_no_upload_window() -> None:
    """A producing job without `completed_at` cannot bound its uploads.

    Returns:
        None: Its artifact refuses.
    """
    run, jobs, artifacts = evidence()
    next(job for job in jobs if job["name"] == "owned (macos-14)")["completed_at"] = None
    with pytest.raises(ValueError, match=r"artifacts: \['coverage-macos-14'\]"):
        gate.validate_execution(SHA, run, jobs, artifacts)


def test_frozen_ref_survives_unrelated_main_advancement() -> None:
    """An older main candidate can run on its SHA-encoded frozen ref.

    Returns:
        None: The fixed candidate qualifies without newest-tip identity.
    """
    run, jobs, artifacts = evidence()
    run["head_branch"] = f"release-verification/{SHA}"
    assert gate.validate_execution(SHA, run, jobs, artifacts) == 42
    run["head_branch"] = f"release-verification/{'b' * 40}"
    with pytest.raises(ValueError, match="successful exact-SHA"):
        gate.validate_execution(SHA, run, jobs, artifacts)


@pytest.mark.parametrize("invalid", ["short", "A" * 40, "g" * 40])
def test_invalid_candidate_refuses_before_api(invalid: str) -> None:
    """Validate the candidate before any API query.

    Parameters:
        invalid (str): Malformed candidate identity.

    Returns:
        None: Refuses without external work.
    """
    with pytest.raises(ValueError, match="full lowercase"):
        gate.require_full_verification("nredd/pi-harness", invalid)


def test_typed_evidence_rejects_coercion() -> None:
    """A stringified run ID cannot establish machine execution identity.

    Returns:
        None: Strict Pydantic validation refuses malformed evidence.
    """
    run, jobs, artifacts = evidence()
    run["id"] = "42"
    with pytest.raises(ValueError, match="valid integer"):
        gate.validate_execution(SHA, run, jobs, artifacts)


def test_api_uses_explicit_absolute_executable(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A poisoned PATH cannot replace the release-barrier evidence client.

    Parameters:
        tmp_path (Path): Disposable executables.
        monkeypatch (pytest.MonkeyPatch): Isolated executable configuration.

    Returns:
        None: Production subprocess adapter uses only the chosen trusted path.
    """
    trusted = tmp_path / "trusted-gh"
    trusted.write_text("#!/bin/sh\nprintf '[{\"fixture\": true}]\\n'\n")
    trusted.chmod(0o700)
    poison = tmp_path / "gh"
    poison.write_text("#!/bin/sh\nexit 99\n")
    poison.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setenv("RELEASE_GATE_GH", str(trusted))
    assert gate.api("repos/nredd/pi-harness/actions/runs") == [{"fixture": True}]
    monkeypatch.chdir(tmp_path)
    for untrusted in ("trusted-gh", str(tmp_path / "missing-gh")):
        monkeypatch.setenv("RELEASE_GATE_GH", untrusted)
        with pytest.raises(gate.EvidenceError, match="Invalid trusted"):
            gate.api("repos/nredd/pi-harness/actions/runs")


def test_no_evidence_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    """Historical green PRs or main pushes are not fallback release receipts.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Isolated API replacement.

    Returns:
        None: Missing dispatch evidence refuses publication.
    """
    monkeypatch.setattr(gate, "api", lambda _: [{"workflow_runs": []}])
    with pytest.raises(ValueError, match="No executed full"):
        gate.require_full_verification("nredd/pi-harness", SHA)


def test_module_entrypoint_refuses_a_malformed_candidate(monkeypatch: pytest.MonkeyPatch) -> None:
    """`python -m pi_release.release_gate` exits 1 before any GitHub read.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Isolated argv and executable.

    Returns:
        None: The real entrypoint's exit status is the refusal code.
    """
    monkeypatch.setenv("RELEASE_GATE_GH", "/nonexistent/gh")
    monkeypatch.setattr(sys, "argv", ["release_gate", "--repo", "nredd/pi-harness", "--source-sha", "short"])
    monkeypatch.delitem(sys.modules, "pi_release.release_gate")
    with pytest.raises(SystemExit) as exit_info:
        runpy.run_module("pi_release.release_gate", run_name="__main__")
    assert exit_info.value.code == 1
