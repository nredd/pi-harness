"""Test the validated full-macOS checkpoint search against real Git history and a fake anonymous API.

References:
    https://docs.github.com/en/rest/actions/workflow-runs
"""

from __future__ import annotations

import io
import json
import subprocess
import sys
import urllib.request
from collections.abc import Callable
from http.client import IncompleteRead
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import ci_paths
import darwin_checkpoint as dc

REPOSITORY = "owner/repo"


def git(repo: Path, *args: str) -> str:
    """Run Git in a disposable repository.

    Parameters:
        repo (Path): Repository.
        *args (str): Git arguments.

    Returns:
        str: Stripped standard output.
    """
    done = subprocess.run([ci_paths.GIT, "-C", str(repo), *args], check=True, capture_output=True, text=True)
    return done.stdout.strip()


@pytest.fixture
def history(tmp_path: Path) -> list[str]:
    """Create a repository with five commits and return them oldest first.

    Parameters:
        tmp_path (Path): Pytest temporary directory.

    Returns:
        list[str]: Full commit IDs, oldest first.
    """
    git(tmp_path, "init", "-q", "-b", "main")
    git(tmp_path, "config", "user.email", "t@example.invalid")
    git(tmp_path, "config", "user.name", "t")
    git(tmp_path, "config", "commit.gpgsign", "false")
    shas = []
    for number in range(5):
        (tmp_path / "f.txt").write_text(f"{number}\n", encoding="utf-8")
        git(tmp_path, "add", ".")
        git(tmp_path, "commit", "-q", "-m", f"c{number}")
        shas.append(git(tmp_path, "rev-parse", "HEAD"))
    return shas


SHA = "a" * 40
RUN_ID = 77
ATTEMPT = 1


def job(name: str, conclusion: str = "success", gates: tuple[str, ...] = ()) -> dict[str, Any]:
    """Build one job with a passing `Owned gate` step per gate.

    Parameters:
        name (str): Job name.
        conclusion (str): Job conclusion.
        gates (tuple[str, ...]): Gates whose steps pass.

    Returns:
        dict[str, Any]: A decoded job.
    """
    steps = [{"name": f"Owned gate {gate} (description)", "conclusion": "success"} for gate in gates]
    return {
        "name": name,
        "conclusion": conclusion,
        "status": "completed",
        "head_sha": SHA,
        "run_id": RUN_ID,
        "run_attempt": ATTEMPT,
        "steps": steps,
    }


def full_jobs(sha: str = SHA, run_id: int = RUN_ID, attempt: int = ATTEMPT) -> dict[str, Any]:
    """Build the job listing of a fully successful macOS run.

    Parameters:
        sha (str): Commit the jobs claim to belong to.
        run_id (int): Run the jobs claim to belong to.
        attempt (int): Attempt the jobs claim to belong to.

    Returns:
        dict[str, Any]: A decoded job listing.
    """
    rows = [
        job(f"owned shard (macos-14, {shard.name})", gates=shard.gates)
        for shard in ci_paths.OWNED_SHARDS["macos-14"]
    ]
    rows.append(job("owned (macos-14)"))
    for row in rows:
        row.update(head_sha=sha, run_id=run_id, run_attempt=attempt)
    return {"total_count": len(rows), "jobs": rows}


def run_row(sha: str, run_id: Any, **overrides: Any) -> dict[str, Any]:
    """Build a completed `main` push run row of this repository.

    Parameters:
        sha (str): Head commit.
        run_id (Any): Run ID.
        **overrides (Any): Fields to replace.

    Returns:
        dict[str, Any]: A decoded run row.
    """
    row = {
        "id": run_id,
        "run_attempt": 1,
        "head_sha": sha,
        "head_branch": "main",
        "event": "push",
        "status": "completed",
        "path": ".github/workflows/ci.yml@refs/heads/main",
        "repository": {"full_name": REPOSITORY},
        "head_repository": {"full_name": REPOSITORY},
    }
    return row | overrides


class Api:
    """Fake anonymous GitHub API serving one run listing and per-run job listings."""

    def __init__(self, rows: list[Any], jobs: dict[int, Any] | None = None) -> None:
        """Remember the canned documents.

        Parameters:
            rows (list[Any]): Rows of the workflow-run listing.
            jobs (dict[int, Any] | None): Job listing per run ID.
        """
        self.rows, self.jobs = rows, jobs or {}
        self.urls: list[str] = []

    def __call__(self, url: str) -> object:
        """Serve a URL.

        Parameters:
            url (str): Requested API URL.

        Returns:
            object: The canned document.

        Raises:
            OSError: A job listing was requested for an unknown run.
        """
        self.urls.append(url)
        if "/runs?" in url:
            return {"workflow_runs": self.rows}
        run_id = int(url.split("/runs/", 1)[1].split("/", 1)[0])
        if run_id not in self.jobs:
            raise OSError("rate limited")
        return self.jobs[run_id]


def test_the_newest_ancestor_with_a_validated_full_run_is_the_checkpoint(
    tmp_path: Path, history: list[str]
) -> None:
    """Skip a failed, a partial and an unrun ancestor, and stop at the first full success.

    Parameters:
        tmp_path (Path): Repository root.
        history (list[str]): Commits, oldest first.
    """
    c0, c1, _, c3, c4 = history
    partial = full_jobs(c4, 14)
    partial["jobs"][2] = job("owned shard (macos-14, ts)", gates=("check-darwin-ts-subset",))
    partial["jobs"][2].update(head_sha=c4, run_id=14)
    failed = full_jobs(c3, 13)
    failed["jobs"][-1]["conclusion"] = "failure"
    api = Api(
        [run_row(c4, 14), run_row(c3, 13), run_row(c1, 11), run_row(c0, 10)],
        {14: partial, 13: failed, 11: full_jobs(c1, 11), 10: full_jobs(c0, 10)},
    )
    assert dc.find_checkpoint(tmp_path, c4, c4, REPOSITORY, fetch=api) == c1
    assert [url.split("/runs/")[1].split("/")[0] for url in api.urls[1:]] == ["14", "13", "11"]
    assert "/attempts/1/jobs" in api.urls[1]


def test_a_checkpoint_must_be_an_ancestor_of_the_commit_under_test(
    tmp_path: Path, history: list[str]
) -> None:
    """A non-fast-forward update whose head does not contain the checkpoint plans full.

    Parameters:
        tmp_path (Path): Repository root.
        history (list[str]): Commits, oldest first.
    """
    tip = history[-1]
    git(tmp_path, "checkout", "-q", "-b", "side", history[1])
    (tmp_path / "side.txt").write_text("x\n", encoding="utf-8")
    git(tmp_path, "add", ".")
    git(tmp_path, "commit", "-q", "-m", "side")
    side = git(tmp_path, "rev-parse", "HEAD")
    api = Api([run_row(history[2], 12)], {12: full_jobs(history[2], 12)})
    assert dc.find_checkpoint(tmp_path, tip, tip, REPOSITORY, fetch=api) == history[2]
    assert dc.find_checkpoint(tmp_path, tip, side, REPOSITORY, fetch=api) is None
    assert not dc.is_ancestor(tmp_path, tip, "0" * 40)


def test_job_rows_must_identify_the_run_they_certify(tmp_path: Path, history: list[str]) -> None:
    """Rows of another commit, run, attempt or an unfinished job never certify a checkpoint.

    Parameters:
        tmp_path (Path): Repository root.
        history (list[str]): Commits, oldest first.
    """
    head = history[-1]
    for field, wrong in (
        ("head_sha", "b" * 40),
        ("run_id", 99),
        ("run_attempt", 2),
        ("status", "in_progress"),
    ):
        jobs = full_jobs(head, 5)
        jobs["jobs"][0][field] = wrong
        api = Api([run_row(head, 5)], {5: jobs})
        assert dc.find_checkpoint(tmp_path, head, head, REPOSITORY, fetch=api) is None, field
    fan_in = full_jobs(head, 5)
    fan_in["jobs"][-1]["run_id"] = 99
    assert (
        dc.find_checkpoint(tmp_path, head, head, REPOSITORY, fetch=Api([run_row(head, 5)], {5: fan_in}))
        is None
    )
    assert (
        dc.find_checkpoint(
            tmp_path, head, head, REPOSITORY, fetch=Api([run_row(head, 5)], {5: full_jobs(head, 5)})
        )
        == head
    )


def test_a_broken_response_or_a_slow_lookup_plans_full_instead_of_failing(
    tmp_path: Path, history: list[str]
) -> None:
    """A truncated body, an HTTP-library error or an exhausted deadline fall back to full.

    Parameters:
        tmp_path (Path): Repository root.
        history (list[str]): Commits, oldest first.
    """
    head = history[-1]

    def truncated(url: str) -> object:
        """Fail like a chunked response cut short.

        Parameters:
            url (str): Ignored.

        Raises:
            IncompleteRead: Always.
        """
        raise IncompleteRead(b"partial")

    assert dc.find_checkpoint(tmp_path, head, head, REPOSITORY, fetch=truncated) is None
    ticks = iter([0.0, dc.LOOKUP_SECONDS + 1.0])
    api = Api([run_row(head, 5)], {5: full_jobs(head, 5)})
    slow = dc.find_checkpoint(tmp_path, head, head, REPOSITORY, fetch=api, clock=lambda: next(ticks))
    assert slow is None
    assert len(api.urls) == 1


def test_no_checkpoint_when_evidence_is_missing_or_untrusted(tmp_path: Path, history: list[str]) -> None:
    """Every doubt returns None, so the caller plans the full run.

    Parameters:
        tmp_path (Path): Repository root.
        history (list[str]): Commits, oldest first.
    """
    head = history[-1]
    assert dc.find_checkpoint(tmp_path, head, head, REPOSITORY, fetch=Api([])) is None
    assert (
        dc.find_checkpoint(
            tmp_path, head, head, "not a repository", fetch=Api([run_row(head, 1)], {1: full_jobs(head, 1)})
        )
        is None
    )
    assert dc.find_checkpoint(tmp_path, "0" * 40, head, REPOSITORY, fetch=Api([])) is None
    assert dc.find_checkpoint(tmp_path, head, head, REPOSITORY, fetch=Api([run_row(head, 1)])) is None
    bad_rows: list[Any] = [
        run_row(head, 1, event="pull_request"),
        run_row(head, 1, head_branch="topic"),
        run_row(head, 1, status="in_progress"),
        run_row(head, 1, path=".github/workflows/other.yml@refs/heads/main"),
        run_row(head, 1, repository={"full_name": "fork/repo"}),
        run_row(head, 1, head_repository={"full_name": "fork/repo"}),
        run_row(head, 1, repository="owner/repo"),
        run_row(head, 1, head_repository=None),
        run_row("abc", 1),
        run_row(head, "1"),
        run_row(head, 1, run_attempt="1"),
        "junk",
    ]
    for row in bad_rows:
        assert (
            dc.find_checkpoint(tmp_path, head, head, REPOSITORY, fetch=Api([row], {1: full_jobs(head, 1)}))
            is None
        ), row
    assert dc.completed_main_pushes([], REPOSITORY) == {}
    assert dc.completed_main_pushes({"workflow_runs": "x"}, REPOSITORY) == {}


@pytest.mark.parametrize(
    "mutate",
    [
        lambda jobs: jobs.update(total_count=99),
        lambda jobs: jobs["jobs"].pop(),
        lambda jobs: jobs["jobs"].pop(0),
        lambda jobs: jobs["jobs"].append(dict(jobs["jobs"][0])),
        lambda jobs: jobs["jobs"][0].update(conclusion="cancelled"),
        lambda jobs: jobs["jobs"][1].update(steps=[]),
        lambda jobs: jobs["jobs"][1].update(steps="none"),
        lambda jobs: jobs["jobs"][1]["steps"][0].update(conclusion="skipped"),
        lambda jobs: jobs["jobs"][1]["steps"].append(dict(jobs["jobs"][1]["steps"][0])),
        lambda jobs: jobs["jobs"].append("junk"),
        lambda jobs: jobs["jobs"][-1].update(conclusion="skipped"),
    ],
)
def test_a_run_is_full_only_when_every_planned_macos_gate_and_the_fan_in_passed(
    mutate: Callable[[dict[str, Any]], object],
) -> None:
    """Fail on a missing, duplicated, cancelled or unexecuted shard, gate step or fan-in.

    Parameters:
        mutate (Callable[[dict[str, Any]], object]): Damage applied to a healthy listing.
    """
    healthy = full_jobs()
    assert dc.full_macos_succeeded(healthy, SHA, RUN_ID, ATTEMPT)
    # A stray non-object row is ignored only when the count still matches, never counted as a job.
    healthy["jobs"].append("junk")
    healthy["total_count"] += 1
    assert dc.full_macos_succeeded(healthy, SHA, RUN_ID, ATTEMPT)
    damaged = full_jobs()
    mutate(damaged)
    assert not dc.full_macos_succeeded(damaged, SHA, RUN_ID, ATTEMPT)
    for junk in (None, [], {"jobs": "x"}):
        assert not dc.full_macos_succeeded(junk, SHA, RUN_ID, ATTEMPT)


def test_first_parents_is_bounded_and_empty_for_an_unreadable_tip(tmp_path: Path, history: list[str]) -> None:
    """List newest-first up to the bound; an unknown tip lists nothing.

    Parameters:
        tmp_path (Path): Repository root.
        history (list[str]): Commits, oldest first.
    """
    assert dc.first_parents(tmp_path, history[-1]) == list(reversed(history))
    assert dc.first_parents(tmp_path, "0" * 40) == []


def test_fetch_json_pins_the_api_host_bounds_the_body_and_sends_no_credentials(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Refuse other URLs and oversized or non-JSON bodies; send anonymous requests only.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): `urlopen` stub.
    """
    seen: list[urllib.request.Request] = []
    body = {"ok": True}

    def urlopen(request: urllib.request.Request, timeout: float) -> io.BytesIO:
        """Return the canned body for a request.

        Parameters:
            request (urllib.request.Request): The request.
            timeout (float): Its timeout.

        Returns:
            io.BytesIO: The body.
        """
        seen.append(request)
        assert timeout == dc.TIMEOUT_SECONDS
        return io.BytesIO(json.dumps(body).encode())

    monkeypatch.setattr(dc.urllib.request, "urlopen", urlopen)
    assert dc.fetch_json(f"{dc.API}/repos/owner/repo") == body
    assert not {key.lower() for key in seen[0].headers} & {"authorization", "cookie"}
    with pytest.raises(ValueError, match="non-API URL"):
        dc.fetch_json("https://example.com/x")
    with pytest.raises(ValueError, match="non-API URL"):
        dc.fetch_json("http://api.github.com/x")
    monkeypatch.setattr(dc, "MAX_BYTES", 5)
    with pytest.raises(ValueError, match="too large"):
        dc.fetch_json(f"{dc.API}/x")
    monkeypatch.setattr(dc, "MAX_BYTES", 1000)
    monkeypatch.setattr(dc.urllib.request, "urlopen", lambda *a, **k: io.BytesIO(b"not json"))
    with pytest.raises(ValueError, match="Expecting value"):
        dc.fetch_json(f"{dc.API}/x")
