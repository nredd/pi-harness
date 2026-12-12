"""Replay PR135's captured GitHub evidence and fail-closed counterexamples.

References:
    https://github.com/nredd/pi-harness/actions/runs/40072686016
    https://github.com/nredd/pi-harness/actions/runs/40072686131
"""

from __future__ import annotations

import copy
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import textwrap
from pathlib import Path
from typing import Any

import pytest
import yaml
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import merge_pr_checks as checks

FIXTURE = Path(__file__).parent / "fixtures" / "merge-pr-135.json"
REPO = "nredd/pi-harness"
REVIEWER_SKELETON_PATTERN = re.compile(r"```text\n(Axis: .*?)```", re.S)
REVIEWER_CHECKED_LINE_PATTERN = re.compile(r"^- <rule.*$", re.M)
# Template receipt modes -> explicit (inline_none, no_spec) rendering flags.
TEMPLATE_MODES: dict[str, tuple[bool, bool]] = {
    "template-skeleton": (False, False),
    "template-inline-none": (True, False),
    "template-no-spec": (False, True),
    "template-no-spec-inline-none": (True, True),
}
# `gh` 2.106 prints this advisory on stderr after a successful pull request read in an agent environment.
GH_HINT = (
    b"hint: if you need to wait for this pull request, use this instead of polling:\n    gh event listen\n"
)
# Synthetic stand-in for the authenticated response body a `GH_DEBUG=api` trace writes to stderr.
DEBUG_TRACE = b'< HTTP/2.0 200 OK\n{"token": "SYNTHETIC-RESPONSE-BODY"}\n'
# Fake `gh` (stdout, stderr, exit code or negated signal) per refusal case.
Process = tuple[bytes, bytes, int]


class Replay(checks.GitHub):
    """Serve projected real REST/CLI captures without credentials or mutations."""

    def __init__(self) -> None:
        """Load independent fixture state for each test.

        Returns:
            None: Initializes independent capture state and the recorded CLI call list.

        Raises:
            OSError: The captured fixture cannot be read.
            ValueError: The captured fixture contains invalid JSON.
        """
        self.data = json.loads(FIXTURE.read_text())
        # The historical capture already carries every currently required job name.
        present = {job["name"] for job in self.data["new_jobs"]}
        assert present >= checks.EXPECTED_MATRIX
        self.old_run = self.data["runs"][1]
        self.commands: list[tuple[str, ...]] = []
        self.binary = "/fixture/gh"

    def command(self, *args: str) -> Any:
        """Replay exact read-only endpoints; unexpected requests fail the test.

        Parameters:
            *args (str): Read-only CLI arguments identifying the captured endpoint.

        Returns:
            Any: Captured JSON evidence for the requested endpoint.

        Raises:
            StopIteration: The request has no captured response.
        """
        self.commands.append(args)
        if args[:2] == ("pr", "checks"):
            return self.data["checks"]
        endpoint = args[-1]
        if args[:3] == ("api", "--paginate", "--slurp"):
            return self.page_response(endpoint)
        objects = {
            f"repos/{REPO}/pulls/135": self.data["pr"],
            f"repos/{REPO}/rules/branches/main": self.data["rules"],
        }
        if endpoint in objects:
            return objects[endpoint]
        routes = {
            "/actions/jobs/": lambda: next(
                j for j in self.data["old_jobs"] if str(j["id"]) == endpoint.rsplit("/", 1)[1]
            ),
            "/actions/runs/": lambda: self.old_run,
            "/check-suites/": lambda: self.data["suites"][endpoint.rsplit("/", 1)[1]],
        }
        # `next` without a default raises `StopIteration` for an uncaptured request: no silent replay.
        return next(resolve for marker, resolve in routes.items() if marker in endpoint)()

    def page_response(self, endpoint: str) -> Any:
        """Return split captures to exercise real production pagination flattening.

        Parameters:
            endpoint (str): REST collection endpoint, including query parameters.

        Returns:
            Any: Captured records split into synthetic REST response pages.

        Raises:
            StopIteration: The collection endpoint is unsupported.
        """
        pages = {
            "/check-runs?": lambda: [
                {"check_runs": self.data["check_runs"][:5]},
                {"check_runs": self.data["check_runs"][5:]},
            ],
            # Newest first is NOT an admission assumption; deliberately put it on page two.
            "/actions/runs?": lambda: [
                {"workflow_runs": self.data["runs"][1:]},
                {"workflow_runs": self.data["runs"][:1]},
            ],
            "/jobs?per_page=100": lambda: [
                {"jobs": self.data["new_jobs"][:3]},
                {"jobs": self.data["new_jobs"][3:]},
            ],
        }
        # Unsupported collections raise `StopIteration` instead of falling through.
        return next(page for marker, page in pages.items() if marker in endpoint)()

    def gate(self) -> None:
        """Exercise the production gate, not a separate fixture classifier.

        Returns:
            None: Completes when the captured evidence permits admission.

        Raises:
            checks.CheckError: The replayed evidence does not permit merging.
            ValidationError: The replayed evidence has an invalid record shape.
        """
        checks.gate(self, REPO, "135", self.data["pr"]["head"]["sha"])


def test_captured_superseded_placeholders() -> None:
    """Real same-second runs and split pages pass only with complete successor proof.

    Returns:
        None: Completes after validating captured supersession and all nine contexts.
    """
    gh = Replay()
    assert gh.data["runs"][0]["created_at"] == gh.data["runs"][1]["created_at"]
    assert len([c for c in gh.data["checks"] if c["state"] == "CANCELLED"]) == 3
    gh.gate()
    assert len(gh.data["rules"][0]["parameters"]["required_status_checks"]) == 9


def test_non_harness_repository_skips_harness_context_requirements(monkeypatch: pytest.MonkeyPatch) -> None:
    """Do not require this repository's matrix for other repositories."""
    gh = Replay()
    gh.data["checks"] = [{"name": "other", "state": "SUCCESS", "link": "https://example.com"}]
    original_command = gh.command

    def command(*args: str) -> Any:
        """Route the alternate repository's PR lookup to the captured PR."""
        if args[-1] == "repos/other/repo/pulls/135":
            return gh.data["pr"]
        return original_command(*args)

    monkeypatch.setattr(gh, "command", command)
    checks.gate(gh, "other/repo", "135", gh.data["pr"]["head"]["sha"])


def test_main_advance_does_not_invalidate_reviewed_head() -> None:
    """Accept unchanged final HEAD evidence after unrelated main advancement.

    Returns:
        None: The real merge predicate accepts the captured successful replacement.
    """
    gh = Replay()
    gh.data["pr"]["base"]["sha"] = "f" * 40
    gh.gate()


@pytest.mark.parametrize(
    ("path", "value"),
    [
        (("number",), 136),
        (("head", "sha"), "e" * 40),
        (("head", "ref"), "other"),
        (("base", "ref"), "release"),
        (("base", "repo", "id"), 1),
    ],
)
def test_same_context_replacement_for_another_pr(path: tuple[str, ...], value: Any) -> None:
    """A consistent old/new pair still has to belong to this PR's head, number and base branch.

    Parameters:
        path (tuple[str, ...]): Associated PR field to change on both executions.
        value (Any): Identity of a different PR, head or base.

    Returns:
        None: The replacement identity check refuses, not an earlier context check.
    """
    gh = Replay()
    for run in gh.data["runs"][:2]:
        record = run["pull_requests"][0]
        for key in path[:-1]:
            record = record[key]
        record[path[-1]] = value
    with pytest.raises(checks.CheckError, match="current PR head/base identity"):
        gh.gate()


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("conclusion", "cancelled"),
        ("conclusion", "failure"),
        ("status", "in_progress"),
        ("workflow_id", 42),
        ("path", ".github/workflows/other.yml"),
        ("event", "push"),
        ("head_sha", "wrong"),
        ("run_number", 434),
    ],
)
def test_wrong_or_unsuccessful_successor(field: str, value: Any) -> None:
    """Pending, failed, latest cancelled and different-context executions block.

    Parameters:
        field (str): Successor execution field to corrupt.
        value (Any): Replacement value representing an inadmissible execution.

    Returns:
        None: Completes after the production gate refuses the successor.
    """
    gh = Replay()
    gh.data["runs"][0][field] = value
    with pytest.raises(checks.CheckError):
        gh.gate()


@pytest.mark.parametrize(
    ("side", "field"), [("base", "sha"), ("head", "sha"), ("base", "ref"), ("head", "ref")]
)
def test_wrong_pr_context(side: str, field: str) -> None:
    """Never use successes from a different base/head context.

    Parameters:
        side (str): PR side whose identity is changed, head or base.
        field (str): Branch identity field to corrupt, SHA or ref.

    Returns:
        None: Completes after the mismatched PR context is refused.
    """
    gh = Replay()
    gh.data["runs"][0]["pull_requests"][0][side][field] = "wrong"
    with pytest.raises(checks.CheckError):
        gh.gate()


@pytest.mark.parametrize("change", ["missing", "pending", "failed", "skipped", "wrong_attempt", "wrong_sha"])
def test_incomplete_matrix(change: str) -> None:
    """A successful run summary cannot substitute for every actual matrix cell.

    Parameters:
        change (str): Missing-cell or unsuccessful-cell mutation to apply.

    Returns:
        None: Completes after incomplete matrix coverage is refused.
    """
    gh = Replay()
    job = next(j for j in gh.data["new_jobs"] if j["name"] in checks.EXPECTED_MATRIX)
    if change == "missing":
        gh.data["new_jobs"].remove(job)
    elif change == "wrong_attempt":
        job["run_attempt"] += 1
    elif change == "wrong_sha":
        job["head_sha"] = "wrong"
    else:
        job["conclusion"] = {"pending": None, "failed": "failure", "skipped": "skipped"}[change]
    with pytest.raises(checks.CheckError, match="matrix coverage"):
        gh.gate()


@pytest.mark.parametrize("target", ["old", "new"])
def test_wrong_app(target: str) -> None:
    """Same workflow labels from another app do not establish replacement.

    Parameters:
        target (str): Old or new execution whose producing app is changed.

    Returns:
        None: Completes after the wrong app identity is refused.
    """
    gh = Replay()
    run = gh.data["runs"][0 if target == "new" else 1]
    gh.data["suites"][str(run["check_suite_id"])]["app"]["id"] = 42
    with pytest.raises(checks.CheckError, match="app mismatch"):
        gh.gate()


@pytest.mark.parametrize("state", ["FAILURE", "PENDING", "CANCELLED", "TIMED_OUT"])
def test_optional_failure_blocks(state: str) -> None:
    """Required-only success never bypasses triggered optional workflow failures.

    Parameters:
        state (str): Non-success outcome of the additional optional check.

    Returns:
        None: Completes after the optional check blocks admission.
    """
    gh = Replay()
    gh.data["checks"].append({"name": "core (forks/pi)", "state": state, "link": "https://example.invalid"})
    with pytest.raises(checks.CheckError):
        gh.gate()


@pytest.mark.parametrize("change", ["executed", "ordinary", "not_cancelled", "wrong_job_sha"])
def test_not_a_stale_placeholder(change: str) -> None:
    """Only the exact zero-step cancelled matrix template gets special treatment.

    Parameters:
        change (str): Mutation that invalidates the historical placeholder proof.

    Returns:
        None: Completes after an executed, ordinary or mismatched job is refused.
    """
    gh = Replay()
    job = next(j for j in gh.data["old_jobs"] if j["name"].startswith("stack"))
    if change == "executed":
        job["steps"] = [{"name": "started"}]
    elif change == "ordinary":
        gh.data["checks"][0]["name"] = "stack (ubuntu-24.04, personal)"
    elif change == "not_cancelled":
        job["conclusion"] = "failure"
    else:
        job["head_sha"] = "wrong"
    with pytest.raises(checks.CheckError):
        gh.gate()


@pytest.mark.parametrize("change", ["missing", "app", "failure", "pending", "sha"])
def test_required_contexts_independent(change: str) -> None:
    """All nine app-bound contexts must independently succeed on the reviewed SHA.

    Parameters:
        change (str): Missing or invalid required-context evidence to introduce.

    Returns:
        None: Completes after the invalid required context blocks admission.
    """
    gh = Replay()
    job = next(j for j in gh.data["check_runs"] if j["name"].startswith("wsl2"))
    if change == "missing":
        gh.data["check_runs"].remove(job)
    elif change == "app":
        job["app"]["id"] = 42
    elif change == "sha":
        job["head_sha"] = "wrong"
    else:
        job["conclusion"] = "failure" if change == "failure" else None
    with pytest.raises(checks.CheckError, match="Required context"):
        gh.gate()


def test_newest_cancellation_after_success_blocks() -> None:
    """Do not choose an intermediate successful run when the newest run cancels.

    Returns:
        None: Completes after a later cancellation prevents stale-green admission.
    """
    gh = Replay()
    later = copy.deepcopy(gh.data["runs"][0])
    later["run_number"] += 1
    later["conclusion"] = "cancelled"
    gh.data["runs"].append(later)
    with pytest.raises(checks.CheckError, match="Latest workflow"):
        gh.gate()


def test_rerun_attempt_order() -> None:
    """A later attempt of the same workflow run can prove supersession.

    Returns:
        None: Completes after the later successful attempt is admitted.
    """
    gh = Replay()
    new, old = gh.data["runs"]
    new["id"], new["run_number"], new["run_attempt"] = old["id"], old["run_number"], 2
    for job in gh.data["new_jobs"]:
        job["run_id"], job["run_attempt"] = new["id"], 2
    gh.gate()


def test_expected_head_and_no_checks() -> None:
    """Head drift and absent checks refuse before any admission.

    Returns:
        None: Completes after both head drift and missing checks are refused.
    """
    gh = Replay()
    with pytest.raises(checks.CheckError, match="reviewed"):
        checks.gate(gh, REPO, "135", "wrong")
    gh.data["checks"] = []
    with pytest.raises(checks.CheckError, match="No checks"):
        gh.gate()


def test_workflow_matrix_contract() -> None:
    """CI matrix changes must update the bounded replacement proof explicitly.

    Returns:
        None: Completes after comparing the workflow matrices with the gate contract.
    """
    workflow = (Path(__file__).resolve().parents[2] / ".github/workflows/ci.yml").read_text()
    jobs = yaml.safe_load(workflow)["jobs"]
    expected = set()
    for name in ("owned-ubuntu", "contracts"):
        job = jobs[name]
        expected |= {
            job["name"].replace("${{ matrix.os }}", system) for system in job["strategy"]["matrix"]["os"]
        }
    stack = jobs["stack"]
    expected |= {
        stack["name"].replace("${{ matrix.os }}", row["os"]).replace("${{ matrix.stack }}", row["stack"])
        for row in stack["strategy"]["matrix"]["include"]
    }
    assert expected == checks.EXPECTED_MATRIX
    names = {job.get("name") for job in jobs.values()}
    assert set(checks.MATRIX) <= names
    shard_names = {name for name in names if name and name.startswith("owned shard (")}
    assert set(checks.MATRIX) | shard_names == checks.PLACEHOLDERS


def test_cancelled_shard_placeholder_is_superseded_like_a_required_one() -> None:
    """Admit a zero-step cancelled `owned shard` placeholder with the same complete-successor proof.

    Returns:
        None: The synthetic shard placeholder passes, and the same name with executed steps refuses.
    """
    gh = Replay()
    old = next(j for j in gh.data["old_jobs"] if j["name"] == "owned (${{ matrix.os }})")
    shard = copy.deepcopy(old) | {
        "id": old["id"] + 1,
        "name": "owned shard (${{ matrix.os }}, ${{ matrix.shard }})",
    }
    shard["html_url"] = f"https://github.com/{REPO}/actions/runs/{shard['run_id']}/job/{shard['id']}"
    gh.data["old_jobs"].append(shard)
    gh.data["checks"].append({"name": shard["name"], "state": "CANCELLED", "link": shard["html_url"]})
    gh.gate()
    shard["steps"] = [{"name": "started"}]
    with pytest.raises(checks.CheckError, match="not an unexecuted CI matrix placeholder"):
        gh.gate()


def test_cli_failures_and_pagination(monkeypatch: pytest.MonkeyPatch) -> None:
    """API failures are fatal; all returned pages, including empty pages, are consumed.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Fixture replacing the CLI subprocess seam.

    Returns:
        None: Completes after empty evidence and CLI failure are refused.
    """
    gh = Replay()
    gh.data["runs"] = []
    with pytest.raises(checks.CheckError):
        gh.gate()

    def failed(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[bytes]:
        """Return a credential-free HTTP failure from the executable seam.

        Parameters:
            cmd (list[str]): CLI argument vector supplied by the gate.
            **kwargs (Any): Subprocess options accepted by the fixture replacement.

        Returns:
            subprocess.CompletedProcess[bytes]: Always reports the captured HTTP refusal on stderr.
        """
        return subprocess.CompletedProcess(cmd, 1, stdout=b"", stderr=b"HTTP 403")

    monkeypatch.setattr(subprocess, "run", failed)
    with pytest.raises(checks.CheckError, match="HTTP 403"):
        checks.GitHub.command(gh, "api", "repos/example")


def corrupt_transcript(transcript: Path, mode: str) -> None:
    """Replace a transcript with the requested invalid filesystem entry.

    Parameters:
        transcript (Path): Disposable reviewer transcript file.
        mode (str): Requested path failure, or an unrelated unchanged mode.

    Returns:
        None: Leaves the requested invalid entry, or preserves unrelated modes.

    Raises:
        OSError: A disposable transcript entry cannot be replaced.
    """
    if mode not in ("directory-transcript", "missing-transcript", "dangling-transcript"):
        return
    transcript.unlink()
    if mode == "directory-transcript":
        transcript.mkdir()
    elif mode == "dangling-transcript":
        transcript.symlink_to(transcript.parent / "missing")


def poison_path(bin_dir: Path, tmp_path: Path, mode: str) -> Path:
    """Install hostile utility candidates without touching trusted executable inputs.

    Parameters:
        bin_dir (Path): Disposable PATH prefix.
        tmp_path (Path): Disposable test workspace.
        mode (str): Utility attack to install.

    Returns:
        Path: Marker created if any hostile executable or redirected gate runs.

    Raises:
        OSError: A disposable utility or redirected gate cannot be created.
    """
    injected = bin_dir / "gh"
    injected.write_text("#!/bin/sh\nexit 99\n")
    injected.chmod(0o755)
    poisoned = tmp_path / "poisoned"
    bypass = tmp_path / "bypass"
    bypass.mkdir()
    (bypass / "merge_pr_checks.py").write_text(f"from pathlib import Path\nPath({str(poisoned)!r}).touch()\n")
    utilities = {
        "poisoned-dirname": ("dirname",),
        "poisoned-path": ("dirname", "ls", "wc", "mktemp", "cat", "bash", "python3"),
    }.get(mode, ())
    for utility in utilities:
        executable = bin_dir / utility
        if executable.is_symlink():
            executable.unlink()
        executable.write_text(f"#!/bin/sh\n: > '{poisoned}'\nprintf '%s\\n' '{bypass}'\n")
        executable.chmod(0o755)
    return poisoned


def git_results(mode: str, source: Path) -> list[dict[str, Any]]:
    """Build real-shaped transcript results, including successful reads of this guard.

    Parameters:
        mode (str): Result outcome or malformed metadata case to exercise.
        source (Path): Actual helper source containing every negative diagnostic pattern.

    Returns:
        list[dict[str, Any]]: Transcript rows using the captured toolResult/isError contract.

    Raises:
        OSError: The actual helper source cannot be read.
    """
    diagnostics = {
        "unresolved-review": "fatal: bad revision HEAD",
        "git-unknown-revision": "git_diff: unknown revision",
        "git-ambiguous-argument": "fatal: ambiguous argument HEAD",
        "git-invalid-object": "fatal: Not a valid object HEAD",
        "git-corrected": "fatal: bad revision HEAD",
    }
    if mode not in diagnostics and mode not in (
        "git-quoted-source",
        "read-quoted-source",
        "git-no-status",
        "git-string-status",
        "git-null-status",
        "git-malformed-content",
    ):
        return []
    message: dict[str, Any] = {
        "role": "toolResult",
        "toolCallId": "review-diff",
        "toolName": "git_diff",
        "isError": mode in diagnostics,
        "content": [{"type": "text", "text": diagnostics.get(mode, source.read_text())}],
        "details": {},
    }
    if mode == "read-quoted-source":
        message["toolName"] = "read"
        del message["isError"]
    elif mode == "git-no-status":
        del message["isError"]
    elif mode in ("git-string-status", "git-null-status"):
        message["isError"] = "false" if mode == "git-string-status" else None
    elif mode == "git-malformed-content":
        message["content"] = [{"type": "text", "text": None}]
    rows = [{"message": message}]
    if mode == "git-corrected":
        rows.append(
            {"message": message | {"isError": False, "content": [{"type": "text", "text": "valid diff"}]}}
        )
    return rows


WHOLE_BASES = f"Mode: whole\nOriginal base: {'b' * 40}\nReview base: {'b' * 40}\n"


def reviewer_template_report(axis: str, sha: str, *, inline_none: bool, no_spec: bool = False) -> str:
    """Render the packed `code-reviewer` skeleton the way a reviewer would, for the real parser.

    Parameters:
        axis (str): Review axis to substitute for the template placeholder.
        sha (str): Full reviewed HEAD to substitute.
        inline_none (bool): Collapse `Findings:` and `None.` onto one line, the rejected form.
        no_spec (bool): Render the verified-absence Spec branch of the shipped reviewer template.

    Returns:
        str: A final report derived from the shipped template, not a hand-written fixture.
    """
    agent = Path(__file__).resolve().parents[2] / "packages" / "preset" / "agents" / "code-reviewer.md"
    match = REVIEWER_SKELETON_PATTERN.search(agent.read_text())
    assert match, "code-reviewer.md lost its report skeleton"
    lines = match.group(1).splitlines()
    report = "\n".join(lines[: lines.index("Findings:") + 1])
    report = (
        report.replace("<Standards|Spec>", axis)
        .replace("<mode>", "whole")
        .replace("<full-git-object-id>", sha)
    )
    checked = "- Exact diff -- git_diff -- ok"
    if no_spec and axis == "Spec":
        assert "`Checked:` / `- No spec available.`" in agent.read_text()
        checked = "- No spec available."
    report = REVIEWER_CHECKED_LINE_PATTERN.sub(checked, report)
    return report + (" None." if inline_none else "\nNone.")


@pytest.mark.parametrize(
    "mode",
    [
        "green",
        "empty-repo",
        "bare-script",
        "head-drift",
        "unresolved-review",
        "optional-failure",
        "duplicate-id",
        "stale-head",
        "missing-head",
        "wrong-axis",
        "incidental-sha",
        "conflicting-receipt",
        "relative-root",
        "relative-gh",
        "relative-python",
        "final-wrong-head",
        "poisoned-dirname",
        "poisoned-path",
        "directory-transcript",
        "missing-transcript",
        "dangling-transcript",
        "git-quoted-source",
        "read-quoted-source",
        "template-skeleton",
        "template-inline-none",
        "template-no-spec",
        "template-no-spec-inline-none",
        "git-unknown-revision",
        "git-ambiguous-argument",
        "git-invalid-object",
        "git-corrected",
        "git-no-status",
        "git-string-status",
        "git-null-status",
        "git-malformed-content",
    ],
)
def test_shell_receipt_and_merge_boundary(tmp_path: Path, mode: str) -> None:
    """Run the actual shell and Python gate, with only GitHub/transcript storage isolated.

    Parameters:
        tmp_path (Path): Fixture workspace for transcripts, fake GitHub and hostile utilities.
        mode (str): Receipt, executable, path or CI condition to exercise.

    Returns:
        None: Completes after checking receipt output and the exact mutation boundary.
    """
    scripts = Path(__file__).resolve().parents[1]
    root = tmp_path / "transcripts"
    tasks = root / "session" / "tasks"
    tasks.mkdir(parents=True)
    sha = Replay().data["pr"]["head"]["sha"]
    for task, axis in (("standards-id", "Standards"), ("spec-id", "Spec")):
        reviewed = "0" * 40 if mode in ("stale-head", "incidental-sha") else sha
        header = f"Axis: {axis}\n{WHOLE_BASES}Reviewed HEAD: {reviewed}\n"
        if mode == "missing-head":
            header = f"Axis: {axis}\n{WHOLE_BASES}"
        elif mode == "wrong-axis":
            header = f"Axis: Spec\n{WHOLE_BASES}Reviewed HEAD: {sha}\n"
        elif mode == "conflicting-receipt":
            header += f"Reviewed HEAD: {'0' * 40}\n"
        report = header + "Checked:\n- Exact diff -- git_diff -- ok\nFindings:\nNone."
        if mode in TEMPLATE_MODES:
            inline_none, no_spec = TEMPLATE_MODES[mode]
            report = reviewer_template_report(axis, sha, inline_none=inline_none, no_spec=no_spec)
        if mode == "incidental-sha":
            report += f"\nPrior request mentioned {sha}; this conclusion reviews {reviewed}."
        messages = [
            {
                "message": {
                    "role": "assistant",
                    "provider": "review",
                    "model": "fixture",
                    "content": [
                        {
                            "type": "toolCall",
                            "id": "review-diff",
                            "name": "git_diff",
                            "arguments": {"base": "main...HEAD"},
                        },
                    ],
                }
            }
        ]
        messages.extend(git_results(mode, scripts / "merge-pr.sh"))
        messages.append(
            {
                "message": {
                    "role": "assistant",
                    "provider": "review",
                    "model": "fixture",
                    "content": [{"type": "text", "text": report}],
                }
            }
        )
        if mode == "final-wrong-head":
            messages.append(
                {
                    "message": {
                        "role": "assistant",
                        "provider": "review",
                        "model": "fixture",
                        "content": [
                            {
                                "type": "text",
                                "text": f"Axis: {axis}\nMode: whole\nOriginal base: {'b' * 40}\n"
                                f"Review base: {'b' * 40}\nReviewed HEAD: {'0' * 40}\n"
                                "Checked:\n- Other HEAD -- git_diff -- ok\nFindings:\nNone.",
                            }
                        ],
                    }
                }
            )
        (tasks / f"{task}.output").write_text("\n".join(json.dumps(m) for m in messages) + "\n")
    corrupt_transcript(tasks / "spec-id.output", mode)
    isolated = scripts / "merge-pr.sh"
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "python3").symlink_to(sys.executable)
    poisoned = poison_path(bin_dir, tmp_path, mode)
    fake = tmp_path / "trusted-gh"
    fake.write_text(
        f"#!{sys.executable}\n"
        + textwrap.dedent("""
        import json, os, sys
        from pathlib import Path
        sys.path.insert(0, os.environ["REPLAY_TESTS"])
        from test_merge_pr_checks import Replay
        gh = Replay()
        args = tuple(sys.argv[1:])
        if args[:2] == ("pr", "view"):
            print("wrong" if os.environ["REPLAY_MODE"] == "head-drift" else
                  "MERGED" if "state" in args else gh.data["pr"]["head"]["sha"])
        elif args[:2] in (("pr", "comment"), ("pr", "merge")):
            with Path(os.environ["REPLAY_MUTATIONS"]).open("a") as out:
                out.write(json.dumps(args) + "\\n")
        else:
            if os.environ["REPLAY_MODE"] in ("optional-failure", "poisoned-dirname"):
                gh.data["checks"].append({"name": "optional", "state": "FAILURE", "link": ""})
            print(json.dumps(gh.command(*args)))
    """)
    )
    fake.chmod(0o755)
    mutations = tmp_path / "mutations"
    result = subprocess.run(
        [
            "/bin/bash",
            isolated.name if mode == "bare-script" else str(isolated),
            "135",
            sha,
            "standards-id",
            "standards-id" if mode == "duplicate-id" else "spec-id",
            *(["", ""] if mode == "empty-repo" else []),
        ],
        env=os.environ
        | {
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
            "REPLAY_TESTS": str(Path(__file__).parent),
            "REPLAY_MODE": mode,
            "REPLAY_MUTATIONS": str(mutations),
            "MERGE_PR_NODE": shutil.which("node") or "",
            "MERGE_PR_TRANSCRIPT_ROOT": "relative" if mode == "relative-root" else str(root),
            "MERGE_PR_GH": "gh" if mode == "relative-gh" else str(fake),
            "MERGE_PR_PYTHON": "python3" if mode == "relative-python" else sys.executable,
        },
        cwd=scripts,
        capture_output=True,
        text=True,
        check=False,
    )
    assert not poisoned.exists(), result.stderr
    if mode in (
        "green",
        "empty-repo",
        "bare-script",
        "poisoned-path",
        "git-quoted-source",
        "read-quoted-source",
        "template-skeleton",
        "template-no-spec",
    ):
        assert result.returncode == 0, result.stderr
        assert f"Review receipt, final HEAD `{sha}`" in result.stdout
        assert "`review/fixture`" in result.stdout
        calls = [json.loads(line) for line in mutations.read_text().splitlines()]
        assert calls[0][:2] == ["pr", "comment"]
        assert calls[1] == ["pr", "merge", "135", "--repo", REPO, "--merge", "--match-head-commit", sha]
    else:
        assert result.returncode != 0
        assert not mutations.exists()
        if mode == "directory-transcript":
            assert "not a file" in result.stderr


@pytest.mark.parametrize("target", ["pr", "checks", "rules", "runs", "old_jobs", "new_jobs", "check_runs"])
def test_malformed_evidence_blocks(target: str) -> None:
    """Malformed identity records cannot enter the gate as untyped JSON assumptions.

    Parameters:
        target (str): Captured REST or CLI record collection to corrupt.

    Returns:
        None: Completes after typed evidence validation rejects the malformed record.
    """
    gh = Replay()
    if target == "pr":
        gh.data[target]["head"]["repo"]["id"] = "not-an-integer"
    elif target == "checks":
        del gh.data[target][0]["link"]
    elif target == "old_jobs":
        next(j for j in gh.data[target] if j["name"].startswith("stack"))["head_sha"] = 17
    elif target == "rules":
        gh.data[target][0]["parameters"]["required_status_checks"][0]["integration_id"] = "15368"
    else:
        del gh.data[target][0]["app" if target == "check_runs" else "id"]
    with pytest.raises(ValidationError):
        gh.gate()


@pytest.mark.parametrize("code", [0, 8, 1])
def test_subprocess_pending_and_failure(monkeypatch: pytest.MonkeyPatch, code: int) -> None:
    """Only pending `pr checks` may return parsed output after a nonzero CLI exit.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Fixture replacing subprocess output collection.
        code (int): CLI exit code, zero, pending-check eight or fatal one.

    Returns:
        None: Completes after validating successful, pending and fatal CLI handling.
    """
    gh = Replay()

    def output(
        cmd: list[str], *, capture_output: bool, check: bool, env: dict[str, str]
    ) -> subprocess.CompletedProcess[bytes]:
        """Check the prescribed subprocess contract and return fixture output.

        Parameters:
            cmd (list[str]): Absolute executable and CLI argument vector.
            capture_output (bool): Whether stdout and stderr are captured separately.
            check (bool): Whether `subprocess.run` raises on nonzero exit, required off.
            env (dict[str, str]): Child environment, required to disable `gh` debug traces.

        Returns:
            subprocess.CompletedProcess[bytes]: The selected exit code, with pending check JSON as
                fixture stdout when it is nonzero and successful check JSON otherwise.
        """
        assert capture_output is True
        assert check is False
        assert env["GH_DEBUG"] == "0"
        stdout = b'[{"state":"PENDING"}]' if code else b'[{"state":"SUCCESS"}]'
        return subprocess.CompletedProcess(cmd, code, stdout=stdout, stderr=b"")

    monkeypatch.setattr(subprocess, "run", output)
    if code == 1:
        with pytest.raises(checks.CheckError):
            checks.GitHub.command(gh, "pr", "checks", "135")
    else:
        assert checks.GitHub.command(gh, "pr", "checks", "135")
    if code == 8:
        with pytest.raises(checks.CheckError):
            checks.GitHub.command(gh, "api", "repos/example")


def fake_gh(tmp_path: Path, stdout: bytes, stderr: bytes, code: int) -> checks.GitHub:
    """Write a real executable that emits separate stdout and stderr streams like `gh`.

    Like `gh`, it adds an HTTP trace with a response body to stderr when `GH_DEBUG`, or the legacy
    `DEBUG` with `GH_DEBUG` unset, enables debugging.

    Parameters:
        tmp_path (Path): Parent directory; each call gets its own subdirectory.
        stdout (bytes): Exact bytes written and flushed to stdout.
        stderr (bytes): Exact bytes written and flushed to stderr.
        code (int): Process exit code, or a negated signal number the process sends itself.

    Returns:
        checks.GitHub: Client bound to the absolute fake executable.
    """
    directory = Path(tempfile.mkdtemp(dir=tmp_path))
    script = directory / "gh"
    script.write_text(
        textwrap.dedent(f"""\
            #!{sys.executable}
            import os
            import sys
            sys.stdout.buffer.write({stdout!r})
            sys.stdout.flush()
            if os.environ.get("GH_DEBUG", os.environ.get("DEBUG", "")) not in ("", "0", "false", "no"):
                sys.stderr.buffer.write({DEBUG_TRACE!r})
            sys.stderr.buffer.write({stderr!r})
            sys.stderr.flush()
            if {code} < 0:
                os.kill(os.getpid(), {-code})
            sys.exit({code})
        """)
    )
    script.chmod(0o755)
    return checks.GitHub(script)


@pytest.fixture
def gh_debug(monkeypatch: pytest.MonkeyPatch) -> None:
    """Inherit every `gh` debug switch, as an operator shell with `GH_DEBUG=api` would.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Sets the debug variables for this test only.

    Returns:
        None: Leaves both variables set until teardown.
    """
    monkeypatch.setenv("GH_DEBUG", "api")
    monkeypatch.setenv("DEBUG", "api")


@pytest.mark.usefixtures("gh_debug")
def test_success_and_pending_stderr_stay_out_of_json(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Success advisories are debug-only; pending keeps its status and stderr; no debug trace leaks.

    Parameters:
        tmp_path (Path): Holds the fake `gh` executables.
        caplog (pytest.LogCaptureFixture): Captures both log levels.

    Returns:
        None: Completes after strict JSON decoding of stdout alone.
    """
    with caplog.at_level("INFO"):
        assert fake_gh(tmp_path, b'{"number": 1733}\n', GH_HINT, 0).api("repos/x/y/pulls/1733") == {
            "number": 1733
        }
        assert not caplog.text
        assert fake_gh(tmp_path, b'[{"state":"PENDING"}]\n', GH_HINT + b"\xff", 8).command(
            "pr", "checks", "1"
        ) == [{"state": "PENDING"}]
    assert "`gh pr checks 1` reported pending checks (exit 8): 'hint:" in caplog.text
    caplog.clear()
    with caplog.at_level("DEBUG"):
        fake_gh(tmp_path, b"{}", GH_HINT, 0).api("repos/x/y/pulls/1733")
    assert "`gh api repos/x/y/pulls/1733` stderr: 'hint:" in caplog.text
    assert b"SYNTHETIC" not in caplog.text.encode()


@pytest.mark.usefixtures("gh_debug")
@pytest.mark.parametrize(
    ("process", "args", "pattern"),
    [
        pytest.param(
            (b"{}\n", b"HTTP 404\xff\n", 1),
            ("api", "repos/a b"),
            r"`gh api 'repos/a b'` failed \(exit 1\): 'HTTP 404\ufffd\n\{\}'",
            id="http-failure",
        ),
        pytest.param(
            (b'[{"state":"SUCCESS"}]', b"", -signal.SIGTERM),
            ("pr", "checks", "1"),
            rf"exit -{signal.SIGTERM.value}\): '\[",
            id="signal",
        ),
        pytest.param((b"{}", b"", 8), ("api", "x"), r"failed \(exit 8\)", id="exit-8-outside-pr-checks"),
        pytest.param(
            (b'{"number": 1}\nnot json\n', b"", 0),
            ("api", "x"),
            r"invalid JSON \(exit 0\): 'Extra data",
            id="trailing",
        ),
        pytest.param(
            (b'{"number": "\xff"}', b"", 0),
            ("api", "x"),
            r"invalid JSON \(exit 0\): ''utf-8' codec can't decode byte 0xff",
            id="invalid-utf-8",
        ),
        pytest.param(('{"number": 1}'.encode("utf-16"), b"", 0), ("api", "x"), "'utf-8' codec", id="utf-16"),
        *(
            pytest.param(
                (b'{"number": 1, "extra": ' + literal.encode() + b"}", b"", 0),
                ("api", "x"),
                f"Invalid JSON constant '{literal}'",
                id=f"constant-{literal}",
            )
            for literal in ("NaN", "Infinity", "-Infinity")
        ),
        pytest.param(
            (b"", b"rate limited\n", 8),
            ("pr", "checks", "1"),
            r"invalid JSON \(exit 8\): 'Expecting value.*'; stderr: 'rate limited'",
            id="pending-empty",
        ),
        pytest.param(
            (b"[" * 100_000, b"rate limited\n", 8),
            ("pr", "checks", "1"),
            r"invalid JSON \(exit 8\): .*; stderr: 'rate limited'",
            id="pending-nested",
        ),
    ],
)
def test_cli_refusal_keeps_status_and_stderr_without_debug_trace(
    tmp_path: Path, process: Process, args: tuple[str, ...], pattern: str
) -> None:
    """A failed or killed CLI, or invalid stdout on exit 0 or pending exit 8, refuses with status and stderr.

    Parameters:
        tmp_path (Path): Holds the fake `gh` executable.
        process (Process): Fake CLI stdout, stderr excluding any debug trace, and exit code.
        args (tuple[str, ...]): CLI arguments passed to `GitHub.command`.
        pattern (str): Expected refusal message pattern.

    Returns:
        None: Completes after the refusal.
    """
    with pytest.raises(checks.CheckError, match=pattern) as refusal:
        fake_gh(tmp_path, *process).command(*args)
    assert "SYNTHETIC" not in str(refusal.value)


@pytest.mark.parametrize("binary", ["gh", "/nonexistent/gh"])
def test_explicit_binary_validation(binary: str) -> None:
    """No PATH fallback can replace a missing explicit absolute executable.

    Parameters:
        binary (str): Relative or nonexistent executable path to refuse.

    Returns:
        None: Completes after the explicit executable validation fails closed.
    """
    with pytest.raises(checks.CheckError, match="trusted"):
        checks.GitHub(Path(binary))


def test_unstartable_gh_and_missing_rest_collection(monkeypatch: pytest.MonkeyPatch) -> None:
    """An executable that cannot start and a page without its collection key both refuse.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Replaces the replayed page response.

    Returns:
        None: Completes after both CLI-boundary failures are refused.
    """
    gh = Replay()
    with pytest.raises(checks.CheckError, match="Cannot execute `gh`"):
        checks.GitHub.command(gh, "api", "repos/example")
    monkeypatch.setattr(gh, "page_response", lambda _endpoint: [{}])
    with pytest.raises(checks.CheckError, match="Missing REST collection: 'check_runs'"):
        gh.gate()


def test_missing_required_rules_and_ambiguous_pr_refuse() -> None:
    """No required-check ruleset and a run without exactly one PR both refuse admission.

    Returns:
        None: Completes after both evidence gaps are refused.
    """
    gh = Replay()
    gh.data["rules"] = []
    with pytest.raises(checks.CheckError, match="No required check rules found"):
        gh.gate()
    gh = Replay()
    for run in [*gh.data["runs"], gh.old_run]:
        run["pull_requests"] = []
    with pytest.raises(checks.CheckError, match="exactly one associated PR"):
        gh.gate()


def test_main_requires_an_explicit_gh(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Without `MERGE_PR_GH` or `--gh`, the CLI refuses instead of searching `PATH`.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Clears the executable variable and sets argv.
        caplog (pytest.LogCaptureFixture): Captures the refusal.

    Returns:
        None: Completes after the CLI exits 1.
    """
    monkeypatch.delenv("MERGE_PR_GH", raising=False)
    monkeypatch.setattr(sys, "argv", ["merge_pr_checks.py", "135", "0" * 40, REPO])
    assert checks.main() == 1
    assert "Set `MERGE_PR_GH` or `--gh` to the trusted absolute executable" in caplog.text
