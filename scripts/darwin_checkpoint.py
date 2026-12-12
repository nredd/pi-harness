"""Find the newest first-parent ancestor of a push whose full macOS TypeScript run is validated.

A partial macOS run on an ordinary `main` push is defensible only when every change since the last full
Darwin measurement is also path-safe. Judging a push against its immediate parent alone lets a partial
successor cancel or replace an unmeasured full run, so `ci_classify.py` judges the cumulative range from the
checkpoint this module returns, and plans the full run when no checkpoint can be validated.

Evidence is read from the public run history of this repository with no token (the API is anonymous for a
public repository), so no privilege is added. Every fetch failure, rate limit, unexpected shape, missing run,
cancelled run, partial run or run of another workflow, event, branch or repository counts as untrusted.

References:
    https://docs.github.com/en/rest/actions/workflow-runs
    https://docs.github.com/en/rest/actions/workflow-jobs
"""

from __future__ import annotations

import json
import re
import subprocess
import time
import urllib.parse
import urllib.request
from collections.abc import Callable
from http.client import HTTPException
from pathlib import Path

import ci_paths

API = "https://api.github.com"
WORKFLOW_FILE = "ci.yml"
MAX_ANCESTORS = 25
MAX_BYTES = 4_000_000
TIMEOUT_SECONDS = 20
LOOKUP_SECONDS = 90
JOBS_PER_PAGE = 100
OWNED_SHARD = "owned shard (macos-14, {shard})"
FAN_IN = "owned (macos-14)"
GATE_STEP = "Owned gate {gate} ("
SHA = re.compile(r"[0-9a-f]{40}")
REPOSITORY = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")

Fetch = Callable[[str], object]


def fetch_json(url: str) -> object:
    """Read one anonymous GitHub API document with a size and time bound.

    Parameters:
        url (str): An `https://api.github.com/` URL.

    Returns:
        object: The decoded JSON body.

    Raises:
        ValueError: The URL is not the GitHub API over HTTPS, or the body is too large or not JSON.
        OSError: The request failed (network, HTTP error, rate limit).
    """
    if not url.startswith(f"{API}/"):
        raise ValueError(f"Refusing a non-API URL: '{url}'")
    request = urllib.request.Request(
        url, headers={"Accept": "application/vnd.github+json", "User-Agent": "pi-harness-ci"}
    )
    with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
        body = response.read(MAX_BYTES + 1)
    if len(body) > MAX_BYTES:
        raise ValueError("GitHub API response is too large")
    return json.loads(body)


def first_parents(repo: Path, tip: str) -> list[str]:
    """List a push's first-parent ancestors, newest first.

    Parameters:
        repo (Path): Git working tree with history.
        tip (str): Previous tip of `main`.

    Returns:
        list[str]: Up to `MAX_ANCESTORS` full commit IDs, starting at `tip`; empty when Git cannot list them.
    """
    done = subprocess.run(
        [ci_paths.GIT, "-C", str(repo), "rev-list", "--first-parent", f"--max-count={MAX_ANCESTORS}", tip],
        check=False,
        capture_output=True,
        text=True,
    )
    shas = done.stdout.split()
    return shas if done.returncode == 0 and all(SHA.fullmatch(sha) for sha in shas) else []


def completed_main_pushes(listing: object, repository: str) -> dict[str, dict[str, object]]:
    """Index this repository's completed `main` push runs of `ci.yml` by commit.

    Parameters:
        listing (object): Decoded workflow-run listing.
        repository (str): `owner/name` the runs must belong to.

    Returns:
        dict[str, dict[str, object]]: The newest qualifying run per head SHA. Rows of another event, branch,
            repository, workflow file or state, and malformed rows, are dropped.
    """
    rows = listing.get("workflow_runs") if isinstance(listing, dict) else None
    runs: dict[str, dict[str, object]] = {}
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        repo = row.get("repository")
        head_repo = row.get("head_repository")
        sha = row.get("head_sha")
        if (
            row.get("event") == "push"
            and row.get("head_branch") == "main"
            and row.get("status") == "completed"
            and str(row.get("path", "")).startswith(f".github/workflows/{WORKFLOW_FILE}")
            and isinstance(repo, dict)
            and repo.get("full_name") == repository
            and isinstance(head_repo, dict)
            and head_repo.get("full_name") == repository
            and isinstance(sha, str)
            and SHA.fullmatch(sha)
            and isinstance(row.get("id"), int)
            and isinstance(row.get("run_attempt"), int)
        ):
            runs.setdefault(sha, row)
    return runs


def is_ancestor(repo: Path, ancestor: str, descendant: str) -> bool:
    """Return whether Git proves one commit is an ancestor of another.

    Parameters:
        repo (Path): Git working tree with history.
        ancestor (str): Candidate ancestor.
        descendant (str): Commit being tested.

    Returns:
        bool: True only for an exit status of 0; an unknown object or any error is False.
    """
    done = subprocess.run(
        [ci_paths.GIT, "-C", str(repo), "merge-base", "--is-ancestor", ancestor, descendant],
        check=False,
        capture_output=True,
    )
    return done.returncode == 0


def step_succeeded(job: dict[str, object], gate: str) -> bool:
    """Return whether a job ran and passed one `Owned gate <gate>` step.

    Parameters:
        job (dict[str, object]): A decoded job.
        gate (str): Make target.

    Returns:
        bool: Whether exactly one such step exists and succeeded.
    """
    steps = job.get("steps")
    prefix = GATE_STEP.format(gate=gate)
    named = (
        [step for step in steps if isinstance(step, dict) and str(step.get("name", "")).startswith(prefix)]
        if isinstance(steps, list)
        else []
    )
    return len(named) == 1 and named[0].get("conclusion") == "success"


def bound_to(job: dict[str, object], sha: str, run_id: int, attempt: int) -> bool:
    """Return whether a job row identifies the exact commit, run and attempt being certified.

    Parameters:
        job (dict[str, object]): A decoded job.
        sha (str): Commit of the run.
        run_id (int): Workflow run ID.
        attempt (int): Run attempt.

    Returns:
        bool: Whether the job is a completed job of that run attempt for that commit.
    """
    return (
        job.get("head_sha") == sha
        and job.get("run_id") == run_id
        and job.get("run_attempt") == attempt
        and job.get("status") == "completed"
    )


def full_macos_succeeded(jobs: object, sha: str, run_id: int, attempt: int) -> bool:
    """Return whether a run's jobs prove every planned full macOS gate passed.

    Parameters:
        jobs (object): Decoded job listing for one run attempt.
        sha (str): Commit of the run the jobs must belong to.
        run_id (int): Workflow run ID the jobs must belong to.
        attempt (int): Run attempt the jobs must belong to.

    Returns:
        bool: True only when every macOS owned shard job succeeded and passed each gate `OWNED_SHARDS` lists
            for it (so a subset-only shard fails for its missing `check-ts`), and the macOS fan-in succeeded.
    """
    rows = jobs.get("jobs") if isinstance(jobs, dict) else None
    if not isinstance(rows, list) or not isinstance(jobs, dict) or jobs.get("total_count") != len(rows):
        return False
    by_name: dict[str, list[dict[str, object]]] = {}
    for row in rows:
        if isinstance(row, dict):
            by_name.setdefault(str(row.get("name")), []).append(row)
    for shard in ci_paths.OWNED_SHARDS["macos-14"]:
        found = by_name.get(OWNED_SHARD.format(shard=shard.name), [])
        if len(found) != 1 or found[0].get("conclusion") != "success":
            return False
        if not bound_to(found[0], sha, run_id, attempt):
            return False
        if not all(step_succeeded(found[0], gate) for gate in shard.gates):
            return False
    fan_in = by_name.get(FAN_IN, [])
    return (
        len(fan_in) == 1
        and fan_in[0].get("conclusion") == "success"
        and bound_to(fan_in[0], sha, run_id, attempt)
    )


def find_checkpoint(
    repo: Path,
    before: str,
    head: str,
    repository: str,
    *,
    fetch: Fetch = fetch_json,
    clock: Callable[[], float] = time.monotonic,
) -> str | None:
    """Return the newest first-parent ancestor with a validated full macOS run, or None.

    Parameters:
        repo (Path): Git working tree with history.
        before (str): The previous tip of `main` (`github.event.before`).
        head (str): The commit under test; the checkpoint must be its ancestor, which a non-fast-forward
            update does not guarantee.
        repository (str): `owner/name` of this repository.
        fetch (Fetch): Anonymous JSON reader, replaceable in tests.
        clock (Callable[[], float]): Monotonic clock bounding the whole lookup.

    Returns:
        str | None: The checkpoint commit, or None when any evidence is missing or untrusted so the caller
            plans the full run.
    """
    if not REPOSITORY.fullmatch(repository):
        return None
    shas = first_parents(repo, before)
    if not shas:
        return None
    deadline = clock() + LOOKUP_SECONDS
    query = urllib.parse.urlencode(
        {"branch": "main", "event": "push", "status": "completed", "per_page": 100}
    )
    try:
        listing = fetch(f"{API}/repos/{repository}/actions/workflows/{WORKFLOW_FILE}/runs?{query}")
        runs = completed_main_pushes(listing, repository)
        for sha in shas:
            run = runs.get(sha)
            if run is None:
                continue
            if clock() > deadline:
                return None
            jobs = fetch(
                f"{API}/repos/{repository}/actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs"
                f"?per_page={JOBS_PER_PAGE}"
            )
            if full_macos_succeeded(jobs, sha, int(str(run["id"])), int(str(run["run_attempt"]))):
                return sha if is_ancestor(repo, sha, head) else None
    except (OSError, ValueError, HTTPException):
        return None
    return None
