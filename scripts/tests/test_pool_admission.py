"""Exercise burst admission at the planner's public capacity boundary.

References:
    https://docs.github.com/en/rest/actions/workflow-runs
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import ci_paths
import runner_pools
import runner_rescue

REPO = "example/project"
NOW = 1_800_000_000


def census(count: int) -> tuple[list[dict[str, Any]], dict[int, list[dict[str, Any]]]]:
    """Build API-shaped snapshots of a same-heartbeat classification burst.

    Parameters:
        count (int): Number of runs, each still in its `classify` job.

    Returns:
        tuple[list[dict[str, Any]], dict[int, list[dict[str, Any]]]]: Runs and their jobs by run id.
    """
    runs = [{"id": i, "head_repository": {"full_name": REPO}} for i in range(1, count + 1)]
    jobs = {
        i: [{"name": "classify changed paths", "status": "in_progress", "labels": []}]
        for i in range(1, count + 1)
    }
    return runs, jobs


def test_admission_accounts_for_jobs_and_unmaterialized_older_runs() -> None:
    """Running/queued pool jobs reserve capacity, but hosted jobs and forks do not."""
    runs, jobs = census(3)
    jobs[1] = [{"name": "owned", "status": "queued", "labels": ["pi-linux"]}]
    jobs[2] = [{"name": "owned", "status": "in_progress", "labels": ["ubuntu-24.04"]}]
    assert runner_pools.admit_capacity({"pi-linux": 2}, runs, jobs, 3, REPO) == {
        "pi-linux": 1,
    }
    assert runner_pools.admit_capacity({"pi-linux": 1}, runs, jobs, 3, REPO) == {"pi-linux": 1}
    jobs[1] = [{"name": "classify changed paths", "status": "completed", "labels": []}]
    assert runner_pools.admit_capacity({"pi-linux": 1}, runs, jobs, 3, REPO) == {"pi-linux": 0}
    jobs[1] = [{"name": "owned shard (ubuntu-24.04, ts)", "status": "queued", "labels": []}]
    assert runner_pools.admit_capacity({"pi-linux": 1}, runs, jobs, 3, REPO) == {"pi-linux": 0}
    jobs[1] = []
    assert runner_pools.admit_capacity({"pi-linux": 1}, runs, jobs, 3, REPO) == {"pi-linux": 0}
    runs[0]["head_repository"] = {"full_name": "fork/project"}
    assert runner_pools.admit_capacity({"pi-linux": 1}, runs, jobs, 3, REPO) == {"pi-linux": 1}
    assert runner_pools.admit_capacity({"pi-linux": 1}, runs, {}, 3, REPO) == {}
    assert runner_pools.admit_capacity({"pi-linux": 1}, runs, jobs, 10, REPO) == {}


def fake_api(
    monkeypatch: pytest.MonkeyPatch, *, full: str = "", previous: list[dict[str, Any]] | None = None
) -> list[str]:
    """Install a bounded API transcript.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Patches `runner_pools.gh_read`.
        full (str): Page kind (`runs`, `jobs`, `previous`) that reports a full page.
        previous (list[dict[str, Any]] | None): Jobs of the previous attempt.

    Returns:
        list[str]: Paths read, in order.
    """
    runs, jobs = census(1)
    calls: list[str] = []

    def read(path: str) -> dict[str, Any]:
        calls.append(path)
        if "/attempts/" in path:
            return {"total_count": 100 if full == "previous" else 1, "jobs": previous or []}
        if "/jobs?" in path:
            return {"total_count": 100 if full == "jobs" else 1, "jobs": jobs[1]}
        return {"total_count": 100 if full == "runs" else 1, "workflow_runs": runs}

    monkeypatch.setattr(runner_pools, "gh_read", read)
    return calls


def test_live_census_and_retry_do_not_return_to_a_previous_pool(monkeypatch: pytest.MonkeyPatch) -> None:
    """A rescued run never returns to a pool used in an earlier attempt."""
    calls = fake_api(monkeypatch)
    assert runner_pools.live_capacity({"pi-linux": 1}, REPO, 1) == {"pi-linux": 1}
    assert len(calls) == 6
    assert not any("native-helper.yml" in path for path in calls)
    fake_api(monkeypatch, previous=[{"labels": ["pi-linux"]}])
    assert runner_pools.live_capacity({"pi-linux": 1}, REPO, 1, 2) == {"pi-linux": 0}
    assert runner_pools.live_capacity({}, REPO, 1) == {}


@pytest.mark.parametrize("full", ["runs", "jobs", "previous"])
def test_incomplete_census_fails_closed(monkeypatch: pytest.MonkeyPatch, full: str) -> None:
    """Unseen jobs or runs could own every slot."""
    fake_api(monkeypatch, full=full)
    assert runner_pools.live_capacity({"pi-linux": 1}, REPO, 1, 2) == {}


@pytest.mark.parametrize(
    "error",
    [
        OSError("offline"),
        subprocess.CalledProcessError(1, "gh"),
        subprocess.TimeoutExpired("gh", 10),
        ValueError("bad JSON"),
        KeyError("jobs"),
        TypeError("bad page"),
    ],
)
def test_unavailable_census_overflows_hosted(monkeypatch: pytest.MonkeyPatch, error: Exception) -> None:
    """An API problem cannot strand jobs or block required checks."""

    def fail(_path: str) -> Any:
        raise error

    monkeypatch.setattr(runner_pools, "gh_read", fail)
    assert runner_pools.live_capacity({"pi-linux": 1}, REPO, 1) == {}


@pytest.mark.parametrize("after", [1, 6])
def test_census_deadline_preserves_time_for_classification(
    monkeypatch: pytest.MonkeyPatch, after: int
) -> None:
    """Slow run pages and slow job pages both fall back before the classify job times out."""
    fake_api(monkeypatch)
    ticks = iter([0] * after + [31])
    monkeypatch.setattr(runner_pools.time, "monotonic", lambda: next(ticks))
    assert runner_pools.live_capacity({"pi-linux": 1}, REPO, 1) == {}


def test_api_reader_is_get_only(monkeypatch: pytest.MonkeyPatch) -> None:
    """Admission never changes variables, runs, or repository configuration."""

    def output(argv: list[str], *, text: bool, stderr: int, timeout: int) -> str:
        assert argv == ["/usr/bin/gh", "api", "--method", "GET", "repos/example/project/actions/runs"]
        assert text
        assert stderr == subprocess.STDOUT
        assert timeout == 10
        return '{"total_count":0}'

    monkeypatch.setattr(runner_pools.subprocess, "check_output", output)
    assert runner_pools.gh_read("repos/example/project/actions/runs") == {"total_count": 0}


def test_cli_admits_capacity_at_the_real_plan_boundary(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The actual classify CLI forwards its identity and uses admitted capacity."""

    def live(capacity: dict[str, int], repo: str, ident: int, attempt: int) -> dict[str, int]:
        assert capacity == {"pi-linux": 2}
        assert (repo, ident, attempt) == (REPO, 42, 2)
        return {}

    monkeypatch.setattr(ci_paths, "live_capacity", live)
    monkeypatch.setattr(ci_paths.time, "time", lambda: NOW)
    assert (
        ci_paths.main(
            [
                "--full",
                "--event",
                "workflow_dispatch",
                "--github-output",
                str(tmp_path / "output"),
                "--pool-heartbeat",
                f"pi-linux={NOW}:2",
                "--pool-run-id",
                "42",
                "--pool-attempt",
                "2",
                "--pool-repository",
                REPO,
            ]
        )
        == 0
    )


REAL_QUEUED = {
    # Real API shape: a queued job reports started_at == created_at, runner_id 0 and no runner name.
    "status": "queued",
    "labels": ["pi-linux"],
    "name": "owned shard (ubuntu-24.04, ts)",
    "created_at": "2027-01-15T07:00:00Z",
    "started_at": "2027-01-15T07:00:00Z",
    "runner_id": 0,
    "runner_name": "",
}
RUN = {
    "id": 1,
    "event": "pull_request",
    "run_attempt": 1,
    "created_at": "2027-01-15T07:00:00Z",
    "head_repository": {"full_name": REPO},
}


def test_a_real_queued_job_is_rescuable_and_a_runner_assignment_is_not() -> None:
    """Queued jobs carry a `started_at`; only a runner assignment means the job started."""
    assert runner_rescue.job_is_stranded(REAL_QUEUED, {}, NOW)
    assert runner_rescue.stranded_runs([RUN], {1: [REAL_QUEUED]}, {}, NOW, REPO) == [1]
    for started in ({"runner_id": 7}, {"runner_name": "pi-linux-1"}):
        job = REAL_QUEUED | started
        assert not runner_rescue.job_is_stranded(job, {}, NOW)
        assert runner_rescue.stranded_runs([RUN], {1: [job]}, {}, NOW, REPO) == []


def hosted_cell(name: str = "owned shard (ubuntu-24.04, ts)") -> dict[str, Any]:
    """Build a real-shape hosted queued cell.

    Parameters:
        name (str): The job name.

    Returns:
        dict[str, Any]: A queued hosted job overdue for takeover.
    """
    return REAL_QUEUED | {"labels": ["ubuntu-24.04"], "name": name}


def test_a_newer_run_that_finished_classify_reserves_before_an_older_rerun() -> None:
    """Reserve by classify completion, not run id order."""
    runs, jobs = census(2)
    jobs[2] = [{"name": "classify changed paths", "status": "completed", "labels": []}]
    assert runner_pools.admit_capacity({"pi-linux": 1}, runs, jobs, 1, REPO) == {"pi-linux": 0}
    jobs[2] = [{"name": "classify changed paths", "status": "in_progress", "labels": []}]
    assert runner_pools.admit_capacity({"pi-linux": 1}, runs, jobs, 1, REPO) == {"pi-linux": 1}


@pytest.mark.parametrize(
    ("names", "remaining"),
    [
        (["owned shard (macos-14, ts)"], 2),
        (["contracts (macos-14)", "stack (macos-14, local)"], 2),
        (["owned shard (macos-14, ts)", "owned shard (ubuntu-24.04, ts)"], 0),
        (["owned shard (unknown, ts)"], 0),
        (["owned shard (macos-14, scripts)"], 0),
        (["owned shard (macos-14, ts)", "owned shard (unknown, ts)"], 2),
    ],
)
def test_unlabeled_cells_reserve_only_relevant_capacity(names: list[str], remaining: int) -> None:
    """Recognized targets retain the original reservations; unknown targets fail closed alone."""
    runs, jobs = census(2)
    jobs[1] = [{"name": name, "status": "queued", "labels": []} for name in names]
    assert runner_pools.admit_capacity({"pi-linux": 2}, runs, jobs, 2, REPO) == {"pi-linux": remaining}


def test_own_hosted_siblings_do_not_block_a_live_pool_rescue() -> None:
    """A cell queued 15 minutes on a fresh pool moves to hosted although its run has hosted siblings."""
    stuck = REAL_QUEUED | {"created_at": "2027-01-15T07:00:00Z"}
    sibling = hosted_cell("owned shard (ubuntu-24.04, python)")
    beats = {"pi-linux": f"{NOW}:0"}
    assert runner_rescue.stranded_runs([RUN], {1: [stuck, sibling]}, beats, NOW, REPO) == [1]
    other = RUN | {"id": 2}
    assert runner_rescue.stranded_runs([RUN, other], {1: [stuck], 2: [sibling]}, beats, NOW, REPO) == []


def test_a_dead_pool_cell_is_rescued_while_another_run_classifies() -> None:
    """Another run's classify in progress does not delay the dead-pool takeover."""
    classifying = {"status": "in_progress", "labels": [], "name": "classify changed paths"}
    runs = [RUN, RUN | {"id": 2}]
    assert runner_rescue.stranded_runs(runs, {1: [REAL_QUEUED], 2: [classifying]}, {}, NOW, REPO) == [1]


def test_every_earlier_attempts_pools_are_excluded(monkeypatch: pytest.MonkeyPatch) -> None:
    """Attempt 1 stranded on `pi-linux`, attempt 2 ran hosted: attempt 3 must still avoid `pi-linux`."""
    attempts = {1: [{"labels": ["pi-linux"]}], 2: [{"labels": ["ubuntu-24.04"]}]}
    runs, jobs = census(1)

    def read(path: str) -> dict[str, Any]:
        if "/attempts/" in path:
            number = int(path.split("/attempts/")[1].split("/", maxsplit=1)[0])
            return {"total_count": 1, "jobs": attempts[number]}
        if "/jobs?" in path:
            return {"total_count": 1, "jobs": jobs[1]}
        return {"total_count": 1, "workflow_runs": runs}

    monkeypatch.setattr(runner_pools, "gh_read", read)
    assert runner_pools.live_capacity({"pi-linux": 1}, REPO, 1, 3) == {
        "pi-linux": 0,
    }


def test_a_changed_pre_cancel_snapshot_reads_only_the_picked_run(monkeypatch: pytest.MonkeyPatch) -> None:
    """The recheck swaps in the picked run's fresh jobs and keeps the tick's snapshot of the rest."""
    seen: list[str] = []
    runs = [RUN, RUN | {"id": 2, "run_attempt": runner_rescue.MAX_ATTEMPT}]

    def fake(*args: str, method: str = "GET") -> Any:
        """Answer one API call."""
        seen.append(args[0])
        if "runs?" in args[0]:
            return {"workflow_runs": runs if "status=queued" in args[0] else []}
        if args[0].endswith("/runs/1") or args[0].endswith("/runs/2"):
            return runs[int(args[0][-1]) - 1]
        return {"jobs": [REAL_QUEUED]}

    monkeypatch.setattr(runner_rescue, "gh_api", fake)
    monkeypatch.setattr(runner_rescue.time, "time", lambda: NOW)
    monkeypatch.setattr(runner_rescue, "restart", lambda *_: None)
    assert runner_rescue.main(["--repo", REPO]) == 0
    assert sum("/runs/2/jobs" in call for call in seen) == 1  # the census only, not the recheck
    assert sum("/runs/1/jobs" in call for call in seen) == 2  # census plus the picked run's recheck


def test_a_hosted_queue_is_never_moved_into_a_pool() -> None:
    """Hosted->pool rescue is intentionally not implemented: planning at classify balances the pools."""
    beats = {"pi-linux": f"{NOW}:5"}
    assert not runner_rescue.job_is_stranded(hosted_cell(), beats, NOW)
    assert runner_rescue.stranded_runs([RUN], {1: [hosted_cell()]}, beats, NOW, REPO) == []


def test_only_unstarted_queued_pool_cells_are_moved() -> None:
    """Pool cells move to hosted: a dead pool after 5 minutes, a live one only while hosted looks free."""
    assert runner_rescue.job_is_stranded(REAL_QUEUED, {}, NOW)
    assert not runner_rescue.job_is_stranded(REAL_QUEUED | {"status": "in_progress"}, {}, NOW)
    assert not runner_rescue.job_is_stranded(REAL_QUEUED | {"labels": ["ubuntu-24.04"]}, {}, NOW)
    live = {"pi-linux": f"{NOW}:5"}
    assert runner_rescue.job_is_stranded(REAL_QUEUED, live, NOW)
    assert not runner_rescue.job_is_stranded(REAL_QUEUED, live, NOW, {"ubuntu-24.04"})
    assert runner_rescue.job_is_stranded(REAL_QUEUED, {}, NOW, {"ubuntu-24.04"})
    assert runner_pools.cell_pool("owned shard (ubuntu-24.04, ts)") == "pi-linux"
    assert runner_pools.cell_pool("contracts (ubuntu-24.04)") is None


def test_an_unreadable_run_does_not_stop_the_dead_pool_rescue(monkeypatch: pytest.MonkeyPatch) -> None:
    """One failing jobs read (or a rate limit) drops that run only; the stranded one is still restarted."""
    runs = [RUN, RUN | {"id": 2, "created_at": "2027-01-15T07:30:00Z"}]
    restarted: list[int] = []

    def fake(*args: str, method: str = "GET") -> Any:
        """Answer one API call, failing run 2's jobs."""
        if "runs?" in args[0]:
            return {"workflow_runs": runs if "status=queued" in args[0] else []}
        if "/runs/2/jobs" in args[0]:
            raise subprocess.CalledProcessError(1, "gh", stderr="HTTP 403 rate limit")
        if args[0].endswith("/runs/1"):
            return runs[0]
        return {"jobs": [REAL_QUEUED]}

    monkeypatch.setattr(runner_rescue, "gh_api", fake)
    monkeypatch.setattr(runner_rescue.time, "time", lambda: NOW)
    monkeypatch.setattr(runner_rescue, "restart", lambda _repo, run_id: restarted.append(run_id))
    assert runner_rescue.main(["--repo", REPO]) == 1  # red tick, but run 1 is still rescued
    assert restarted == [1]


def test_a_linux_heavy_burst_cannot_oversubscribe_the_two_slot_pool(monkeypatch: pytest.MonkeyPatch) -> None:
    """Two listed Linux cells per run: a classifier with no cells yet reserves the pool's whole room."""
    table = {("owned", "ubuntu-24.04", "ts"): 430, ("stack", "ubuntu-24.04", "personal"): 940}
    monkeypatch.setattr(runner_pools, "CELL_SECONDS", table)
    runs, jobs = census(9)
    capacity = runner_pools.pool_capacity({"pi-linux": f"{NOW - 30}:2"}, NOW, trusted=True)
    placed = 0
    for run in runs:
        admitted = runner_pools.admit_capacity(capacity, runs[: run["id"]], jobs, run["id"], REPO)
        placed += len(runner_pools.assign_cells(list(table), admitted))
    assert placed == runner_pools.POOLS["pi-linux"].slots


def jobs_fail_for(
    monkeypatch: pytest.MonkeyPatch, failing: set[int], runs: list[dict[str, Any]]
) -> list[int]:
    """Serve `runs`, failing the jobs read of `failing` runs; return the list that collects restarts.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Patches the API and `restart`.
        failing (set[int]): Run ids whose `/jobs` read raises.
        runs (list[dict[str, Any]]): Unfinished runs.

    Returns:
        list[int]: Ids passed to `restart`.
    """
    restarted: list[int] = []

    def fake(*args: str, method: str = "GET") -> Any:
        """Answer one API call."""
        if "runs?" in args[0]:
            return {"workflow_runs": runs if "status=queued" in args[0] else []}
        if "/jobs" in args[0] and int(args[0].split("/runs/")[1].split("/")[0]) in failing:
            raise subprocess.CalledProcessError(1, "gh", stderr="HTTP 403 rate limit")
        if "/jobs" in args[0]:
            return {"jobs": [REAL_QUEUED]}
        return runs[0]

    monkeypatch.setattr(runner_rescue, "gh_api", fake)
    monkeypatch.setattr(runner_rescue.time, "time", lambda: NOW)
    monkeypatch.setattr(runner_rescue, "restart", lambda _repo, run_id: restarted.append(run_id))
    return restarted


def test_a_total_jobs_read_failure_is_not_a_silent_green(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every `/jobs` read rate-limited: nothing is rescued and the tick exits red."""
    restarted = jobs_fail_for(monkeypatch, {1, 2}, [RUN, RUN | {"id": 2}])
    assert runner_rescue.main(["--repo", REPO]) == 1
    assert restarted == []


def test_an_unreadable_run_blocks_live_pool_moves_but_not_dead_pool_moves(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Hosted load is unknown while a run is unreadable: a fresh pool keeps its cell, a dead one loses it."""
    runs = [RUN, RUN | {"id": 2, "created_at": "2027-01-15T07:30:00Z"}]
    restarted = jobs_fail_for(monkeypatch, {2}, runs)
    assert runner_rescue.main(["--repo", REPO, "--pool-heartbeat", f"pi-linux={NOW}:2"]) == 1
    assert restarted == []
    assert runner_rescue.main(["--repo", REPO, "--pool-heartbeat", "pi-linux=0"]) == 1
    assert restarted == [1]
