"""Test CI changed-path classification against real disposable Git repositories.

References:
    https://git-scm.com/docs/git-diff
    https://git-scm.com/docs/git-mv
"""

from __future__ import annotations

import json
import runpy
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import ci_classify
import ci_paths
import coverage_accounting
import darwin_subset
import merge_pr_checks

GIT = ci_paths.GIT
BASE_PLAN_FIXTURE = Path(__file__).with_name("fixtures") / "ci_base_plans.json"
BASE_PLAN_CASES = json.loads(BASE_PLAN_FIXTURE.read_text(encoding="utf-8"))["scenarios"]


def git(repo: Path, *args: str) -> str:
    """Run Git in a disposable repository.

    Parameters:
        repo (Path): Repository to operate in.
        *args (str): Git arguments after `-C <repo>`.

    Returns:
        str: Stripped standard output.
    """
    completed = subprocess.run([GIT, "-C", str(repo), *args], check=True, capture_output=True, text=True)
    return completed.stdout.strip()


def commit(repo: Path, message: str) -> str:
    """Commit all staged fixture changes and return the resulting revision.

    Parameters:
        repo (Path): Repository containing staged changes.
        message (str): Commit subject.

    Returns:
        str: Full commit revision.
    """
    git(repo, "commit", "-q", "-m", message)
    return git(repo, "rev-parse", "HEAD")


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    """Create a real repository with an initial commit.

    Parameters:
        tmp_path (Path): Pytest temporary directory.

    Returns:
        Path: Initialized repository.
    """
    git(tmp_path, "init", "-q", "-b", "main")
    git(tmp_path, "config", "user.email", "t@example.invalid")
    git(tmp_path, "config", "user.name", "t")
    git(tmp_path, "config", "commit.gpgsign", "false")
    (tmp_path / "tracked.txt").write_text("initial\n", encoding="utf-8")
    git(tmp_path, "add", ".")
    commit(tmp_path, "initial")
    return tmp_path


def classify_change(repo: Path, files: dict[str, str]) -> ci_paths.ChangeClassification:
    """Commit changed files and classify the resulting real Git diff.

    Parameters:
        repo (Path): Disposable repository.
        files (dict[str, str]): Relative paths and contents to commit.

    Returns:
        ci_paths.ChangeClassification: CI classification for the new commit.
    """
    base = git(repo, "rev-parse", "HEAD")
    for relative, content in files.items():
        target = repo / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    git(repo, "add", ".")
    commit(repo, "change")
    return ci_paths.classify(repo, base, "HEAD")


@pytest.mark.parametrize(
    "path",
    [
        "docs/guide.md",
        "CONTRIBUTING.md",
        "NOTES.md",
        "packages/dev-tools/README.md",
    ],
)
def test_classify_accepts_documentation_paths(repo: Path, path: str) -> None:
    """Classify the explicitly allowed documentation path families as docs-only.

    Parameters:
        repo (Path): Disposable repository.
        path (str): Documentation path to change.

    Returns:
        None: Assertions verify classification.
    """
    if path.startswith("packages/"):
        classify_change(repo, {path: "seed\n"})  # editing a package doc, not adding one
    result = classify_change(repo, {path: "documentation\n"})
    assert result.docs_only
    assert result.paths == (path,)


@pytest.mark.parametrize(
    "path",
    [
        "README.md",
        "packages/computer-use/README.md",
        "packages/plan-mode/README.md",
        "packages/preset/README.md",
        "packages/session-kit/README.md",
        "packages/todo/README.md",
        "packages/subagents/CHANGELOG.md",
        "packages/session-kit/CHANGELOG.md",
        "packages/dev-tools/CHANGELOG.md",
        "packages/todo/CHANGELOG.md",
        "packages/plan-mode/CHANGELOG.md",
        "packages/resource-sampler/CHANGELOG.md",
        "packages/preset/CHANGELOG.md",
        "packages/subscription-router/CHANGELOG.md",
        "packages/computer-use/CHANGELOG.md",
        ".github/workflows/ci.yml",
        "AGENTS.md",
        "docs/coverage.md",
        "docs/install.md",
        "package-lock.json",
        "forks/pi",
        "tests/integration/README.md",
        "scripts/ci_paths.py",
        "release/manifests/example.json",
        "packages/session-kit/docs/notes.md",
    ],
)
def test_classify_rejects_code_and_tested_documentation(repo: Path, path: str) -> None:
    """Classify workflow, runtime, identity, and test-read documentation as code.

    Parameters:
        repo (Path): Disposable repository.
        path (str): Code or tested-documentation path to change.

    Returns:
        None: Assertions verify classification.
    """
    if path.endswith("/CHANGELOG.md"):
        classify_change(repo, {path: "seed\n"})
    result = classify_change(repo, {path: "input\n"})
    assert not result.docs_only
    assert result.paths == (path,)


def test_classify_rejects_mixed_changes(repo: Path) -> None:
    """Require every changed file to be an allowed documentation path.

    Parameters:
        repo (Path): Disposable repository.

    Returns:
        None: Assertions verify classification.
    """
    result = classify_change(repo, {"docs/guide.md": "docs\n", "packages/dev-tools/src/index.ts": "code\n"})
    assert not result.docs_only
    assert result.paths == ("docs/guide.md", "packages/dev-tools/src/index.ts")


def test_classify_rejects_empty_diff(repo: Path) -> None:
    """Do not bypass CI if Git reports no changed paths.

    Parameters:
        repo (Path): Disposable repository.

    Returns:
        None: Assertions verify classification.
    """
    head = git(repo, "rev-parse", "HEAD")
    result = ci_paths.classify(repo, head, head)
    assert not result.docs_only
    assert result.paths == ()


def test_classify_rejects_renamed_tested_documentation(repo: Path) -> None:
    """Keep a tested source endpoint visible when it is renamed into documentation.

    Parameters:
        repo (Path): Disposable repository.

    Returns:
        None: Assertions verify classification.
    """
    (repo / "README.md").write_text("tested input\n", encoding="utf-8")
    git(repo, "add", "README.md")
    base = commit(repo, "add readme")
    (repo / "docs").mkdir()
    git(repo, "mv", "README.md", "docs/readme.md")
    commit(repo, "move readme")
    result = ci_paths.classify(repo, base, "HEAD")
    assert not result.docs_only
    assert result.paths == ("README.md", "docs/readme.md")


@pytest.mark.parametrize("operation", ["add", "change", "delete"])
def test_classify_rejects_gitlink_at_documentation_path(repo: Path, operation: str) -> None:
    """Treat every Gitlink endpoint as code, even at an allowed documentation path.

    Parameters:
        repo (Path): Disposable repository.
        operation (str): Gitlink transition to compare.

    Returns:
        None: Assertions verify classification.
    """
    path = "docs/example.md"
    initial_gitlink = "1" * 40
    changed_gitlink = "2" * 40
    if operation != "add":
        git(repo, "update-index", "--add", "--cacheinfo", f"160000,{initial_gitlink},{path}")
        commit(repo, "add gitlink")
    base = git(repo, "rev-parse", "HEAD")
    if operation == "delete":
        git(repo, "update-index", "--force-remove", path)
    else:
        git(repo, "update-index", "--add", "--cacheinfo", f"160000,{changed_gitlink},{path}")
    commit(repo, f"{operation} gitlink")

    result = ci_paths.classify(repo, base, "HEAD")

    assert not result.docs_only
    assert result.paths == ()


def test_classify_rejects_deleted_code(repo: Path) -> None:
    """Treat deletion of a code input as code rather than an empty diff.

    Parameters:
        repo (Path): Disposable repository.

    Returns:
        None: Assertions verify classification.
    """
    target = repo / "scripts" / "input.py"
    target.parent.mkdir()
    target.write_text("code\n", encoding="utf-8")
    git(repo, "add", "scripts/input.py")
    base = commit(repo, "add code")
    target.unlink()
    git(repo, "add", "--all")
    commit(repo, "delete code")
    result = ci_paths.classify(repo, base, "HEAD")
    assert not result.docs_only
    assert result.paths == ("scripts/input.py",)


def test_classify_fails_closed_for_invalid_base(repo: Path) -> None:
    """Treat an unresolvable revision as code rather than documentation-only.

    Parameters:
        repo (Path): Disposable repository.

    Returns:
        None: Assertions verify classification.
    """
    result = ci_paths.classify(repo, "not-a-revision", "HEAD")
    assert not result.docs_only
    assert result.paths == ()


def test_classify_fails_closed_for_missing_repository(tmp_path: Path) -> None:
    """Treat a missing repository directory as code rather than documentation-only.

    Parameters:
        tmp_path (Path): Pytest temporary directory.

    Returns:
        None: Assertions verify classification.
    """
    result = ci_paths.classify(tmp_path / "missing", "HEAD", "HEAD")
    assert not result.docs_only
    assert result.paths == ()


def test_write_github_output_preserves_changed_file_list(tmp_path: Path) -> None:
    """Publish boolean and newline-delimited paths through Actions output syntax.

    Parameters:
        tmp_path (Path): Pytest temporary directory.

    Returns:
        None: Assertions verify workflow output.
    """
    output = tmp_path / "output"
    result = ci_paths.ChangeClassification(
        paths=("docs/guide.md", "NOTES.md"),
        docs_only=True,
        inputs={"stack_inputs": False},
    )
    ci_paths.write_github_output(output, result, ci_paths.plan_cells(result, "push"))
    contents = output.read_text(encoding="utf-8")
    assert "docs_only=true\n" in contents
    assert "stack_inputs=false\n" in contents
    assert "docs/guide.md\nNOTES.md\n" in contents


@pytest.mark.parametrize(
    "path",
    [
        "release/stacks/personal.json",
        "release/pi_release/stack.py",
        "tests/integration/scenarios/test_stack.py",
        "tests/integration/providers/auth_guard.mjs",
        "tests/integration/golden/personal-tools.txt",
        "tests/integration/probes/stack-resources.ts",
        "tests/integration/conftest.py",
        "tests/integration/pyproject.toml",
        "tests/integration/uv.lock",
        "Makefile",
        ".github/workflows/ci.yml",
        "forks/pi/README.md",
        "package.json",
        "package-lock.json",
        ".npmrc",
        ".gitmodules",
        ".node-version",
        ".bun-version",
        ".python-version",
    ],
)
def test_stack_inputs_accept_paths_the_personal_stack_reads(repo: Path, path: str) -> None:
    """Keep the personal scenarios on any change to their real inputs.

    Parameters:
        repo (Path): Disposable repository.
        path (str): Personal stack input.

    Returns:
        None: Assertions verify classification.
    """
    assert classify_change(repo, {path: "input\n"}).inputs["stack_inputs"]


@pytest.mark.parametrize(
    "path",
    [
        "docs/guide.md",
        "packages/session-kit/src/index.ts",
        "packages/preset/package.json",
        "tests/integration/README.md",
        "tests/integration/tests/test_stack.py",
        "tests/inprocess/support.ts",
        "scripts/merge_pr_checks.py",
        "tests/integration/stacksy/x.json",
    ],
)
def test_stack_inputs_reject_local_only_and_unrelated_paths(repo: Path, path: str) -> None:
    """Treat `packages/` as `local` input only, the personal stack installs published bytes.

    Parameters:
        repo (Path): Disposable repository.
        path (str): Path the personal stack does not read.

    Returns:
        None: Assertions verify classification.
    """
    assert not classify_change(repo, {path: "input\n"}).inputs["stack_inputs"]


def test_mixed_change_reports_each_input_family(repo: Path) -> None:
    """Keep the input flags independent of `docs_only` and of each other.

    Parameters:
        repo (Path): Disposable repository.

    Returns:
        None: Assertions verify classification.
    """
    result = classify_change(repo, {"docs/guide.md": "docs\n", "scripts/ci_paths.py": "code\n"})
    assert not result.docs_only
    assert not result.inputs["stack_inputs"]


@pytest.mark.parametrize("case", ["invalid-base", "gitlink", "empty"])
def test_input_flags_fail_closed(repo: Path, case: str) -> None:
    """Never bypass real work when the comparison cannot name what changed.

    Parameters:
        repo (Path): Disposable repository.
        case (str): Comparison the classifier cannot trust.

    Returns:
        None: Assertions verify classification.
    """
    base = git(repo, "rev-parse", "HEAD")
    if case == "invalid-base":
        base = "not-a-revision"
    elif case == "gitlink":
        git(repo, "update-index", "--add", "--cacheinfo", f"160000,{'1' * 40},forks/pi")
        commit(repo, "bump gitlink")
    result = ci_paths.classify(repo, base, "HEAD")
    assert result.inputs["stack_inputs"]


PULL_REQUEST = "pull_request"
PUSH = "push"
ALL_NATIVE_GATES = ("check-ts", "check-scripts", "check-integration")
MAC_GATES = ALL_NATIVE_GATES


def plan_change(repo: Path, files: dict[str, str], event: str) -> dict[str, ci_paths.CellPlan]:
    """Commit files and plan every cell for the resulting real Git diff.

    Parameters:
        repo (Path): Disposable repository.
        files (dict[str, str]): Relative paths and contents to commit.
        event (str): Triggering event name.

    Returns:
        dict[str, ci_paths.CellPlan]: The plan per required check name.
    """
    return ci_paths.plan_cells(classify_change(repo, files), event)


def test_plan_names_are_exactly_the_required_checks(repo: Path) -> None:
    """Report every ruleset context, bypass cells included, on every event.

    Parameters:
        repo (Path): Disposable repository.

    Returns:
        None: Assertions verify the plan keys.
    """
    assert set(plan_change(repo, {"a.txt": "pr"}, PULL_REQUEST)) == merge_pr_checks.EXPECTED_MATRIX


def test_code_change_runs_ubuntu_with_its_gates(repo: Path) -> None:
    """Plan every Ubuntu gate for a code PR.

    Parameters:
        repo (Path): Disposable repository.

    Returns:
        None: Assertions verify the plan.
    """
    plan = plan_change(repo, {"packages/dev-tools/src/index.ts": "x\n"}, PULL_REQUEST)
    ubuntu = plan["owned (ubuntu-24.04)"]
    assert ubuntu == ci_paths.CellPlan(
        True,
        True,
        ALL_NATIVE_GATES,
        "",
        shards=ubuntu.shards,
        guest="linux",
        coverage_os="linux",
        windows_native_required=True,
    )
    assert len(ubuntu.shards) == 4
    assert plan["stack (ubuntu-24.04, local)"].scenarios
    # `packages/` feeds `local` only: the personal stack runs setup without scenarios.
    assert plan["stack (ubuntu-24.04, personal)"].run
    assert not plan["stack (ubuntu-24.04, personal)"].scenarios
    assert "no stack inputs" in plan["stack (ubuntu-24.04, personal)"].reason


@pytest.mark.parametrize(
    "path",
    [
        "packages/x/AGENTS.md",
        "packages/x/NOTICE.md",
        "packages/x/docs/a.md",
        "packages/x/.hidden",
        "packages/x/src/shot.png",
        "packages/x/package.json",
        "packages/x/test/a.test.mjs",
        "tests/inprocess/biome.json",
        "scripts/package_layout.json",
    ],
)
def test_layout_relevant_changes_run_check_scripts_on_every_native_cell(repo: Path, path: str) -> None:
    """Never skip the layout gate (`scripts/package_layout.py`, in `check-scripts`) for a change it reads.

    Parameters:
        repo (Path): Disposable repository.
        path (str): Changed path that can add or remove a layout violation.

    Returns:
        None: Assertions verify the classification and the planned gates.
    """
    assert not classify_change(repo, {path: "x\n"}).docs_only
    plan = plan_change(repo, {path: "y\n"}, PULL_REQUEST)
    assert plan["owned (ubuntu-24.04)"].run
    assert "check-scripts" in plan["owned (ubuntu-24.04)"].gates


@pytest.mark.parametrize("name", ["README.md", "CHANGELOG.md"])
def test_adding_or_deleting_a_package_doc_is_not_docs_only(repo: Path, name: str) -> None:
    """Run the layout gate when a package gains or loses a doc; editing the same doc stays docs-only.

    Parameters:
        repo (Path): Disposable repository.
        name (str): Package doc.

    Returns:
        None: Assertions verify each diff.
    """
    path = f"packages/x/{name}"
    added = classify_change(repo, {path: "one\n"})
    assert added.paths == (path,)
    assert not added.docs_only
    assert classify_change(repo, {path: "two\n"}).docs_only
    base = git(repo, "rev-parse", "HEAD")
    (repo / path).unlink()
    git(repo, "add", "--all")
    commit(repo, "delete the doc")
    result = ci_paths.classify(repo, base, "HEAD")
    assert result.paths == (path,)
    assert not result.docs_only


def test_classify_fails_closed_when_the_trees_cannot_be_listed(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Treat a diff as code when the package-doc presence check cannot run.

    Parameters:
        repo (Path): Disposable repository.
        monkeypatch (pytest.MonkeyPatch): Makes the presence check fail.

    Returns:
        None: Assertions verify the classification.
    """

    def fail(*_args: object) -> bool:
        """Fail like a broken Git.

        Parameters:
            *_args (object): Ignored.

        Returns:
            bool: Never.

        Raises:
            ClassificationError: Always.
        """
        raise ci_paths.ClassificationError("boom")

    base = git(repo, "rev-parse", "HEAD")
    (repo / "packages" / "x").mkdir(parents=True)
    (repo / "packages/x/README.md").write_text("x\n", encoding="utf-8")
    git(repo, "add", "--all")
    commit(repo, "add doc")
    monkeypatch.setattr(ci_paths, "changes_package_doc_presence", fail)
    result = ci_paths.classify(repo, base, "HEAD")
    assert not result.docs_only
    assert result.paths == ()
    assert all(result.inputs.values())


def test_stack_inputs_wake_the_personal_scenarios(repo: Path) -> None:
    """Run personal scenarios on a PR that changes the stack harness.

    Parameters:
        repo (Path): Disposable repository.

    Returns:
        None: Assertions verify the plan.
    """
    plan = plan_change(repo, {"release/pi_release/stack.py": "x\n"}, PULL_REQUEST)
    assert plan["stack (ubuntu-24.04, personal)"] == ci_paths.CellPlan(True, True, (), "")


@pytest.mark.parametrize("path", ["docs/guide.md", "unknown.bin", ".github/workflows/ci.yml"])
def test_pr_always_bypasses_macos(repo: Path, path: str) -> None:
    """The macOS PR decision is independent of docs, code and workflow inputs."""
    result = classify_change(repo, {path: "x\n"})
    plan = ci_paths.plan_cells(result, PULL_REQUEST)
    assert set(plan) == merge_pr_checks.EXPECTED_MATRIX


@pytest.mark.parametrize("event", [PUSH, "workflow_dispatch"])
def test_non_pr_events_run_every_runnable_cell(repo: Path, event: str) -> None:
    """A docs-only diff does not limit non-PR verification."""
    plan = plan_change(repo, {"docs/guide.md": "x\n"}, event)
    assert all(cell.run for cell in plan.values())
    assert plan["owned (macos-14)"].gates == MAC_GATES
    assert all(not cell.skipped_gates for cell in plan.values())


@pytest.mark.parametrize("case", ["invalid-base", "gitlink", "empty"])
def test_plan_fails_closed_to_running_everything(repo: Path, case: str) -> None:
    """Never bypass work when the comparison cannot name what changed.

    Parameters:
        repo (Path): Disposable repository.
        case (str): Comparison the classifier cannot trust.

    Returns:
        None: Assertions verify the plan.
    """
    base = git(repo, "rev-parse", "HEAD")
    if case == "invalid-base":
        base = "not-a-revision"
    elif case == "gitlink":
        git(repo, "update-index", "--add", "--cacheinfo", f"160000,{'1' * 40},forks/pi")
        commit(repo, "bump gitlink")
    plan = ci_paths.plan_cells(ci_paths.classify(repo, base, "HEAD"), PULL_REQUEST)
    assert "owned (macos-14)" not in plan
    assert plan["stack (ubuntu-24.04, personal)"].scenarios


@pytest.mark.parametrize(
    ("title", "number", "blocked"),
    [
        ("A" * 65, 305, False),
        ("A" * 66, 305, True),
        ("Pin the benchmark gate interpreter so pydantic-core stops compiling", 305, True),
        ("Short title", 1234567, False),
    ],
)
def test_squash_subject_problem_counts_the_appended_pull_number(
    title: str, number: int, blocked: bool
) -> None:
    """Fail a PR title whose squash subject `<title> (#N)` is over 72 characters.

    Parameters:
        title (str): Pull request title.
        number (int): Pull request number.
        blocked (bool): Whether the subject is too long.

    Returns:
        None: Assertions verify the message.
    """
    problem = ci_paths.squash_subject_problem(title, number)
    assert bool(problem) is blocked
    if blocked:
        assert f"this one is {len(title) + len(f' (#{number})')};" in problem
        assert f"keep the title to {72 - len(f' (#{number})')})" in problem


def test_long_title_blocks_every_cell_before_any_slot_runs(repo: Path) -> None:
    """Fail all required names fast, on the cheap bypass path, with the same message.

    Parameters:
        repo (Path): Disposable repository.

    Returns:
        None: Assertions verify the plan.
    """
    result = classify_change(repo, {"packages/dev-tools/src/index.ts": "x\n"})
    plan = ci_paths.plan_cells(result, PULL_REQUEST, "too long")
    assert set(plan) == merge_pr_checks.EXPECTED_MATRIX
    assert all(cell == ci_paths.CellPlan(False, False, (), "too long", True) for cell in plan.values())


def test_input_registry_drives_classification_and_outputs(
    repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Add one input class with one registry entry, for an optional suite.

    Parameters:
        repo (Path): Disposable repository.
        monkeypatch (pytest.MonkeyPatch): Registry override.

    Returns:
        None: Assertions verify classification and output.
    """
    monkeypatch.setitem(
        ci_paths.INPUT_CLASSES, "bench_inputs", lambda path: path.startswith("tests/benchmarks/")
    )
    changed = classify_change(repo, {"tests/benchmarks/synthetic/x.py": "x\n"})
    other = classify_change(repo, {"packages/dev-tools/src/index.ts": "x\n"})
    assert changed.inputs["bench_inputs"]
    assert not other.inputs["bench_inputs"]
    output = repo / "output"
    ci_paths.write_github_output(output, changed, ci_paths.plan_cells(changed, PULL_REQUEST))
    assert "bench_inputs=true\n" in output.read_text(encoding="utf-8")


def test_write_github_output_publishes_one_line_plan_json(repo: Path, tmp_path: Path) -> None:
    """Publish the plan as a single JSON line keyed by check name.

    Parameters:
        repo (Path): Disposable repository.
        tmp_path (Path): Pytest temporary directory.

    Returns:
        None: Assertions verify workflow output.
    """
    result = classify_change(repo, {"release/pi_release/stack.py": "x\n"})
    output = tmp_path / "out"
    ci_paths.write_github_output(output, result, ci_paths.plan_cells(result, PUSH))
    plan = read_plan(output)
    split = {"packages/subagents", "packages/computer-use"}
    rest = " ".join(w for w in ci_paths.npm_workspaces(ci_paths.REPO_ROOT) if w not in split)
    assert plan["owned (macos-14)"] == {
        "run": True,
        "scenarios": True,
        "gates": "check-ts check-scripts check-integration",
        "reason": "",
        "blocked": False,
        "partial": False,
        "skipped_packages": "",
        "shards": [
            {
                "os": "macos-14",
                "shard": "subagents",
                "runner": "xcode-27",
                "guest": "macos",
                "gates": "check-ts",
                "workspaces": "packages/subagents",
                "skipped_gates": "",
            },
            {
                "os": "macos-14",
                "shard": "computer-use",
                "runner": "xcode-27",
                "guest": "macos",
                "gates": "check-ts",
                "workspaces": "packages/computer-use",
                "skipped_gates": "",
            },
            {
                "os": "macos-14",
                "shard": "ts",
                "runner": "xcode-27",
                "guest": "macos",
                "gates": "check-ts",
                "workspaces": rest,
                "skipped_gates": "",
            },
            {
                "os": "macos-14",
                "shard": "scripts",
                "runner": "xcode-27",
                "guest": "macos",
                "gates": "check-scripts",
                "workspaces": "",
                "skipped_gates": "",
            },
            {
                "os": "macos-14",
                "shard": "python",
                "runner": "xcode-27",
                "guest": "macos",
                "gates": "check-integration",
                "workspaces": "",
                "skipped_gates": "",
            },
        ],
        "guest": "macos",
        "coverage_os": "darwin",
        "windows_native_required": False,
        "skipped_gates": "",
    }
    assert plan["contracts (macos-14)"]["shards"] == []
    assert (plan["contracts (macos-14)"]["guest"], plan["contracts (macos-14)"]["coverage_os"]) == ("", "")


def read_plan(output: Path) -> dict[str, dict[str, Any]]:
    """Return the plan JSON a run published.

    Parameters:
        output (Path): GitHub output file.

    Returns:
        dict[str, dict[str, Any]]: The plan keyed by check name.
    """
    (line,) = [line for line in output.read_text(encoding="utf-8").splitlines() if line.startswith("plan=")]
    return json.loads(line.removeprefix("plan="))


def run_cli(repo: Path, output: Path, *extra: str) -> int:
    """Run the command-line entry point over the repository's last commit.

    Parameters:
        repo (Path): Disposable repository with at least two commits.
        output (Path): GitHub output file.
        *extra (str): Additional arguments.

    Returns:
        int: Exit status.
    """
    return ci_paths.main(
        ["--repo", str(repo), "--base", "HEAD~1", "--head", "HEAD", "--github-output", str(output), *extra]
    )


def test_cli_plans_a_pull_request_and_a_push(repo: Path, tmp_path: Path) -> None:
    """Write the plan through the real entry point for both events.

    Parameters:
        repo (Path): Disposable repository.
        tmp_path (Path): Pytest temporary directory.

    Returns:
        None: Assertions verify workflow output.
    """
    classify_change(repo, {"release/pi_release/stack.py": "x\n"})
    pr, push = tmp_path / "pr", tmp_path / "push"
    assert run_cli(repo, pr, "--event", PULL_REQUEST, "--pr-title", "Fix the thing", "--pr-number", "7") == 0
    assert run_cli(repo, push, "--event", PUSH) == 0
    pr_plan = read_plan(pr)
    push_plan = read_plan(push)
    assert pr_plan["stack (ubuntu-24.04, local)"]["run"]
    assert push_plan["stack (ubuntu-24.04, local)"]["run"] is True
    assert not any(cell["blocked"] for cell in pr_plan.values())


def test_cli_blocks_every_cell_for_a_long_title(repo: Path, tmp_path: Path) -> None:
    """Block a PR whose squash subject would fail on `main`, without failing `classify` itself.

    Parameters:
        repo (Path): Disposable repository.
        tmp_path (Path): Pytest temporary directory.

    Returns:
        None: Assertions verify workflow output.
    """
    classify_change(repo, {"release/pi_release/stack.py": "x\n"})
    output = tmp_path / "out"
    assert run_cli(repo, output, "--event", PULL_REQUEST, "--pr-title", "A" * 70, "--pr-number", "305") == 0
    plan = read_plan(output)
    assert all(cell["blocked"] and "squash subject" in cell["reason"] for cell in plan.values())


def test_cli_blocks_every_cell_when_a_pull_request_has_no_title(repo: Path, tmp_path: Path) -> None:
    """Block, never skip, a pull_request plan that cannot check the squash subject.

    Parameters:
        repo (Path): Disposable repository.
        tmp_path (Path): Pytest temporary directory.

    Returns:
        None: Assertions verify the plan.
    """
    classify_change(repo, {"a.txt": "x\n"})
    output = tmp_path / "out"
    assert run_cli(repo, output, "--event", PULL_REQUEST) == 0
    plan = read_plan(output)
    assert set(plan) == merge_pr_checks.EXPECTED_MATRIX
    assert all(cell["blocked"] and "--pr-title" in cell["reason"] for cell in plan.values())


LINT = ci_paths.REPO_ROOT / "scripts/check-commit-messages.mjs"
SUBJECT_CASES = [
    ("Fix the thing", True),
    ("rtl: Preserve the root target", True),
    ("A" * 72, True),
    ("A" * 73, False),
    ("lowercase subject", False),
    ("fix(browser): stabilize targeting", False),
    ("Trailing period.", False),
    # 70 emoji-free chars plus one astral character: 71 code points, 72 UTF-16 units.
    ("A" * 70 + "\U0001f608", True),
    # Trailing characters JavaScript's `\s` treats differently from Python's.
    ("Trailing unit separator\x1f", True),
    ("Trailing file separator\x1c", True),
    ("Trailing next line\x85", True),
    ("Trailing no-break space\u00a0", False),
    ("Trailing line separator\u2028", False),
    ("Trailing byte order mark\ufeff", False),
    # 71 code points but 73 UTF-16 units: Python's len() would accept it, JS `.length` does not.
    ("A" * 71 + "\U0001f608", False),
]


@pytest.mark.parametrize(("subject", "valid"), SUBJECT_CASES)
def test_subject_rule_mirrors_the_commit_lint_for_each_rule(subject: str, valid: bool) -> None:
    """Pin each rule of `validSubject`: capitalization, trailing period, and UTF-16 length.

    Parameters:
        subject (str): Commit subject.
        valid (bool): Whether the lint accepts it.
    """
    assert ci_paths.is_valid_subject(subject) is valid


def test_utf16_length_counts_astral_characters_twice() -> None:
    """Match JavaScript `String.length` for an emoji."""
    assert ci_paths.utf16_length("a\U0001f608") == 3
    assert len("a\U0001f608") == 2


@pytest.mark.parametrize(("subject", "valid"), SUBJECT_CASES)
def test_subject_rule_agrees_with_the_real_lint(repo: Path, subject: str, valid: bool) -> None:
    """Run `check-commit-messages.mjs` itself over each subject, so the mirror cannot drift from it.

    Parameters:
        repo (Path): Disposable repository.
        subject (str): Commit subject.
        valid (bool): Whether the Python rule accepts it.
    """
    node = shutil.which("node")
    assert node, "node is required to run the real commit lint"
    # `--cleanup=verbatim` keeps trailing whitespace. The lint `.trim()`s the whole log, so the case sits
    # between two valid commits: neither end of the output is its own last character.
    git(repo, "commit", "-q", "--allow-empty", "-m", "Fix the thing")
    git(repo, "commit", "-q", "--allow-empty", "--cleanup=verbatim", "-m", subject)
    git(repo, "commit", "-q", "--allow-empty", "-m", "Fix the thing")
    result = subprocess.run(
        [node, str(LINT), "HEAD~3..HEAD"], cwd=repo, capture_output=True, text=True, check=False
    )
    assert (result.returncode == 0) is ci_paths.is_valid_subject(subject) is valid, result.stderr


@pytest.mark.parametrize(
    ("title", "fragment"),
    [
        ("lowercase title", "capital letter"),
        ("A" * 70, "UTF-16 units"),
        ("A" * 64 + "\U0001f608", "UTF-16 units"),
    ],
)
def test_squash_subject_problem_names_the_broken_rule(title: str, fragment: str) -> None:
    """Fail the squash subject `<title> (#N)` with a message that names what to fix.

    Parameters:
        title (str): Pull request title.
        fragment (str): Expected message fragment.
    """
    assert fragment in ci_paths.squash_subject_problem(title, 305)
    assert ci_paths.squash_subject_problem("Fix the thing", 305) == ""


def test_run_git_reports_a_missing_git_binary(repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Fail closed with a labelled error when Git cannot start.

    Parameters:
        repo (Path): Disposable repository.
        monkeypatch (pytest.MonkeyPatch): Missing Git override.

    Returns:
        None: Assertions verify the error and the failed-closed classification.
    """
    monkeypatch.setattr(ci_paths, "GIT", str(repo / "no-such-git"))
    with pytest.raises(ci_paths.ClassificationError, match="Cannot run `git`"):
        ci_paths.run_git(repo, "status")
    assert ci_paths.classify(repo, "HEAD", "HEAD").inputs == dict.fromkeys(ci_paths.INPUT_CLASSES, True)


@pytest.mark.parametrize(
    ("raw", "message"),
    [
        (":100644 100644 a b M\0a.txt", "unterminated record"),
        (":100644 100644 a b M\0", "incomplete record"),
        ("garbage\0a.txt\0", "malformed metadata"),
        ("100644 100644 a b M\0a.txt\0", "malformed metadata"),
    ],
)
def test_changed_paths_rejects_records_git_never_emits(
    repo: Path, monkeypatch: pytest.MonkeyPatch, raw: str, message: str
) -> None:
    """Refuse a malformed `git diff --raw -z` record instead of guessing paths.

    Parameters:
        repo (Path): Disposable repository.
        monkeypatch (pytest.MonkeyPatch): Canned Git output.
        raw (str): Output to feed the parser.
        message (str): Expected error fragment.

    Returns:
        None: Assertions verify the error.
    """
    real = ci_paths.run_git
    monkeypatch.setattr(
        ci_paths, "run_git", lambda root, *args: raw if args[0] == "diff" else real(root, *args)
    )
    with pytest.raises(ci_paths.ClassificationError, match=message):
        ci_paths.changed_paths(repo, "HEAD", "HEAD")


def test_script_entry_point_writes_the_plan(
    repo: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Run the file as the workflow does and exit with its status.

    Parameters:
        repo (Path): Disposable repository.
        tmp_path (Path): Pytest temporary directory.
        monkeypatch (pytest.MonkeyPatch): Argument override.

    Returns:
        None: Assertions verify exit status and output.
    """
    classify_change(repo, {"a.txt": "x\n"})
    output = tmp_path / "out"
    argv = ["ci_paths.py", "--repo", str(repo), "--base", "HEAD~1", "--head", "HEAD"]
    monkeypatch.setattr(sys, "argv", [*argv, "--event", PUSH, "--github-output", str(output)])
    with pytest.raises(SystemExit) as raised:
        runpy.run_path(ci_paths.__file__, run_name="__main__")
    assert raised.value.code == 0
    assert set(read_plan(output)) > merge_pr_checks.EXPECTED_MATRIX


def test_cli_full_plans_every_cell_to_run_without_reading_a_diff(tmp_path: Path) -> None:
    """Plan a frozen release candidate: no base or head, every input true, only permanent bypass cells skip.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    output = tmp_path / "out"
    assert ci_paths.main(["--full", "--event", "workflow_dispatch", "--github-output", str(output)]) == 0
    lines = output.read_text(encoding="utf-8").splitlines()
    for flag in ("docs_only=false", "stack_inputs=true"):
        assert flag in lines
    assert ci_paths.FULL_RELEASE_CANDIDATE in lines
    plan = read_plan(output)
    assert all(cell["run"] for cell in plan.values())
    assert plan["stack (ubuntu-24.04, local)"]["scenarios"]


def test_cli_requires_a_revision_range_unless_full(capsys: pytest.CaptureFixture[str]) -> None:
    """Refuse to plan from nothing: a missing range is an error, not an empty diff.

    Parameters:
        capsys (pytest.CaptureFixture[str]): Captured usage error.
    """
    with pytest.raises(SystemExit) as raised:
        ci_paths.parse_args(["--event", "push", "--github-output", "out"])
    assert raised.value.code == 2
    assert "--base and --head are required unless --full" in capsys.readouterr().err


WORKSPACES = ci_paths.npm_workspaces(ci_paths.REPO_ROOT)
SHARD_NAMES = {
    "ubuntu-24.04": ("subagents", "computer-use", "ts", "python"),
    "macos-14": ("subagents", "computer-use", "ts", "scripts", "python"),
}


def shard_outputs(plan: ci_paths.CellPlan) -> list[dict[str, str]]:
    """Return a cell's shards as the workflow's matrix `include` reads them.

    Parameters:
        plan (ci_paths.CellPlan): One `owned` cell.

    Returns:
        list[dict[str, str]]: The published shard entries.
    """
    return [shard.to_output() for shard in plan.shards]


@pytest.mark.parametrize("os_name", list(SHARD_NAMES))
def test_owned_shards_run_every_workspace_exactly_once_in_npm_order(repo: Path, os_name: str) -> None:
    """Split `check-ts` across a cell's shards without dropping, repeating or reordering a workspace.

    Parameters:
        repo (Path): Disposable repository.
        os_name (str): Matrix `os` value.
    """
    plan = plan_change(repo, {".github/workflows/ci.yml": "x\n"}, PUSH)[f"owned ({os_name})"]
    entries = shard_outputs(plan)
    assert tuple(entry["shard"] for entry in entries) == SHARD_NAMES[os_name]
    selected = [entry["workspaces"].split() for entry in entries if "check-ts" in entry["gates"].split()]
    flat = [workspace for workspaces in selected for workspace in workspaces]
    assert sorted(flat) == sorted(WORKSPACES)
    for workspaces in selected:
        assert workspaces == [workspace for workspace in WORKSPACES if workspace in workspaces]
    assert all(entry["workspaces"] == "" for entry in entries if "check-ts" not in entry["gates"].split())


def test_macos_scripts_have_an_independent_budget_without_dropping_gates(repo: Path) -> None:
    """Separate the 19-minute scripts gate from both full integration coverage runs.

    Parameters:
        repo (Path): Disposable repository.
    """
    cell = plan_change(repo, {".github/workflows/ci.yml": "x\n"}, PUSH)["owned (macos-14)"]
    scripts = next(shard for shard in cell.shards if "check-scripts" in shard.gates)
    integration = next(shard for shard in cell.shards if "check-integration" in shard.gates)
    assert scripts.name != integration.name
    assert scripts.gates == ("check-scripts",)
    assert integration.gates == ("check-integration",)
    assert [gate for shard in cell.shards for gate in shard.gates if gate != "check-ts"] == [
        "check-scripts",
        "check-integration",
    ]


def test_owned_shards_follow_the_issue_split_and_runner_budget(repo: Path) -> None:
    """Pin the Ubuntu and macOS shard split.

    Parameters:
        repo (Path): Disposable repository.
    """
    plan = plan_change(repo, {".github/workflows/ci.yml": "x\n"}, PUSH)
    ubuntu = {entry["shard"]: entry for entry in shard_outputs(plan["owned (ubuntu-24.04)"])}
    assert ubuntu["subagents"]["workspaces"] == "packages/subagents"
    assert ubuntu["computer-use"]["workspaces"] == "packages/computer-use"
    assert ubuntu["python"]["gates"] == "check-scripts check-integration"
    assert ubuntu["ts"]["workspaces"].split() == [
        workspace
        for workspace in WORKSPACES
        if workspace not in {"packages/subagents", "packages/computer-use"}
    ]
    mac = {entry["shard"]: entry for entry in shard_outputs(plan["owned (macos-14)"])}
    assert mac["subagents"]["workspaces"] == "packages/subagents"
    assert mac["computer-use"]["workspaces"] == "packages/computer-use"
    assert mac["ts"]["workspaces"].split() == [
        workspace
        for workspace in WORKSPACES
        if workspace not in {"packages/subagents", "packages/computer-use"}
    ]
    assert mac["scripts"]["gates"] == "check-scripts"
    assert mac["python"]["gates"] == "check-integration"
    for os_name, entries in (("ubuntu-24.04", ubuntu), ("macos-14", mac)):
        runner, guest = ci_paths.RUNNERS[os_name]
        assert all(entry["os"] == os_name for entry in entries.values())
        assert all((entry["runner"], entry["guest"]) == (runner, guest) for entry in entries.values())


@pytest.mark.parametrize("os_name", list(SHARD_NAMES))
def test_cell_gates_are_its_shards_gates_in_order(repo: Path, os_name: str) -> None:
    """Keep the cell's `gates` the ordered union of its shards' gates, so the fan-in and the shards agree.

    Parameters:
        repo (Path): Disposable repository.
        os_name (str): Matrix `os` value.
    """
    plan = plan_change(repo, {".github/workflows/ci.yml": "x\n"}, PUSH)[f"owned ({os_name})"]
    union = [gate for entry in shard_outputs(plan) for gate in entry["gates"].split()]
    assert plan.gates == tuple(dict.fromkeys(union))
    assert plan.gates == ci_paths.OWNED_GATES[os_name]


@pytest.mark.parametrize(("os_name", "coverage_os"), [("ubuntu-24.04", "linux"), ("macos-14", "darwin")])
def test_owned_cells_publish_the_fan_ins_accounting_platform(
    repo: Path, monkeypatch: pytest.MonkeyPatch, os_name: str, coverage_os: str
) -> None:
    """Publish the `--os` and `--host` the Ubuntu fan-in accounts a cell with, from the plan alone.

    Parameters:
        repo (Path): Disposable repository.
        monkeypatch (pytest.MonkeyPatch): Sets `sys.argv` for the real accounting parser.
        os_name (str): Matrix `os` value.
        coverage_os (str): Platform whose floors that cell's reports are held to.
    """
    plan = plan_change(repo, {".github/workflows/ci.yml": "x\n"}, PUSH)[f"owned ({os_name})"]
    assert plan.coverage_os == coverage_os
    # One guest per cell: every shard ran there, so the cell's host class is theirs.
    assert {shard.guest for shard in plan.shards} == {plan.guest} == {ci_paths.RUNNERS[os_name][1]}
    argv = ["coverage_accounting.py", "--base", "x", "--os", plan.coverage_os, "--host", plan.guest]
    monkeypatch.setattr(sys, "argv", argv)
    args = coverage_accounting.parse_args()
    assert (args.os, args.host) == (coverage_os, plan.guest)


def test_gate_names_never_contain_one_another() -> None:
    """Keep `contains(<space-joined gates>, '<gate>')` in the workflow an exact membership test."""
    names = {gate for gates in ci_paths.OWNED_GATES.values() for gate in gates} | {
        ci_paths.CHECK_TS_DARWIN_SUBSET
    }
    assert not any(a != b and a in b for a in names for b in names)


def test_cells_that_do_not_run_plan_no_shards(repo: Path) -> None:
    """Plan no shard job for a bypass, contracts, stack or blocked cell.

    Parameters:
        repo (Path): Disposable repository.
    """
    docs = plan_change(repo, {"docs/guide.md": "x\n"}, PULL_REQUEST)
    assert docs["owned (ubuntu-24.04)"].shards == ()
    code = plan_change(repo, {"packages/dev-tools/src/index.ts": "x\n"}, PULL_REQUEST)
    assert code["contracts (ubuntu-24.04)"].shards == ()
    assert code["stack (ubuntu-24.04, local)"].shards == ()
    assert "owned (macos-14)" not in code
    assert all((cell.guest, cell.coverage_os) == ("", "") for cell in docs.values())
    blocked = ci_paths.plan_cells(classify_change(repo, {"b.txt": "x\n"}), PULL_REQUEST, "too long")
    assert all(cell.shards == () for cell in blocked.values())


@pytest.mark.parametrize(
    "workspace", ["packages/computer-use", "packages/dev-tools", "packages/computer-use-extra"]
)
def test_windows_native_decision_uses_exact_shard_workspace(
    monkeypatch: pytest.MonkeyPatch, workspace: str
) -> None:
    """Resolve from exact workspace membership, not from the shard name.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Override the Ubuntu shard table.
        workspace (str): Selected workspace, possibly just a prefix match.

    Returns:
        None: Assertions verify the plan's workspace and decision.
    """
    os_name = "ubuntu-24.04"
    monkeypatch.setitem(ci_paths.OWNED_SHARDS, os_name, (ci_paths.Shard("computer-use", ("check-ts",)),))
    result = ci_paths.ChangeClassification(paths=(), docs_only=False, inputs={})
    cell = ci_paths.native_plan("owned", os_name, result, PUSH, (workspace,))
    assert cell.run
    assert cell.shards[0].workspaces == (workspace,)
    assert cell.to_output()["windows_native_required"] is (workspace == "packages/computer-use")


def serialized_plan(
    repo: Path,
    *,
    event: str,
    path: str | None,
    title_problem: str = "",
) -> dict[str, dict[str, object]]:
    """Read the planner's real `plan` GitHub output for a fixed scenario.

    Parameters:
        repo (Path): Disposable repository for the changed-path comparison.
        event (str): Workflow event name.
        path (str | None): Changed path, or None for a full dispatch.
        title_problem (str): PR title validation failure, or empty for a valid title.

    Returns:
        dict[str, dict[str, object]]: Serialized plan by cell name.

    Raises:
        ci_paths.ClassificationError: The planner cannot read or split the workspaces.
        StopIteration: The planner failed to publish a `plan` line.
    """
    files = {} if path is None else {path: "change\n"}
    result = classify_change(repo, files) if files else ci_paths.full_classification()
    cells = ci_paths.plan_cells(result, event, title_problem)
    output = repo / "github-output"
    ci_paths.write_github_output(output, result, cells)
    lines = output.read_text(encoding="utf-8").splitlines()
    plan = next(line for line in lines if line.startswith("plan="))
    return json.loads(plan.removeprefix("plan="))


@pytest.mark.parametrize("scenario", BASE_PLAN_CASES)
def test_windows_native_decision_preserves_base_plan(repo: Path, scenario: str) -> None:
    """Compare every cell and both legacy Windows predicates to the retained base plans.

    The fixture was originally generated from the reviewed base. Obsolete pool scenarios were removed.
    Do not regenerate from the old base. The historical command was:

        base=3430c69337b950b323d5a3c7411ce8f770101d62
        scratch=$(mktemp -d)
        git archive "$base" | tar -xf - -C "$scratch"
        (cd scripts && uv run --locked --project ../tests/integration python - "$scratch" <<'PY'
        import json, runpy, sys, tempfile
        from pathlib import Path

        sys.path.insert(0, str(Path(sys.argv[1]) / "scripts"))
        import ci_paths

        test = runpy.run_path("tests/test_ci_paths.py")
        path = test["BASE_PLAN_FIXTURE"]
        data = json.loads(path.read_text())
        for case in data["scenarios"].values():
            with tempfile.TemporaryDirectory() as scratch_repo:
                repo = test["repo"].__wrapped__(Path(scratch_repo))
                case["plan"] = test["serialized_plan"](repo, **case["inputs"])
        path.write_text(json.dumps(data, indent=2) + "\n")
        PY
        )
        rm -r "$scratch"

    Parameters:
        repo (Path): Disposable repository for the scenario's changed paths.
        scenario (str): Named input and expected plan in `ci_base_plans.json`.

    Returns:
        None: Assertions verify cell identities, exact plans and Windows decisions.
    """
    case = BASE_PLAN_CASES[scenario]
    base = case["plan"]
    actual = serialized_plan(repo, **case["inputs"])
    assert actual.keys() == base.keys()
    for name, expected in base.items():
        cell = actual[name]
        decision = cell.pop("windows_native_required")
        # The partial macOS fields post-date the fixture; every base scenario plans the full run.
        assert (cell.pop("partial"), cell.pop("skipped_packages")) == (False, ""), name
        expected_json = json.dumps(expected, sort_keys=True)
        assert json.dumps(cell, sort_keys=True) == expected_json, name
        # Only the Ubuntu owned fan-in and producer used `contains(toJSON(...))`.
        old_required = name == "owned (ubuntu-24.04)" and (
            "packages/computer-use" in json.dumps(expected["shards"]).casefold()
        )
        assert decision is old_required, name
        assert decision is (expected["run"] and old_required), name


def write_workspace(root: Path, relative: str) -> None:
    """Create one npm workspace directory with a manifest.

    Parameters:
        root (Path): Fixture repository root.
        relative (str): Workspace path.
    """
    (root / relative).mkdir(parents=True)
    (root / relative / "package.json").write_text("{}\n", encoding="utf-8")


def test_npm_workspaces_follow_the_manifest_patterns_in_order(tmp_path: Path) -> None:
    """Expand each `workspaces` pattern in turn, sorted within it, skipping directories without a manifest.

    Parameters:
        tmp_path (Path): Fixture repository root.
    """
    (tmp_path / "package.json").write_text(
        json.dumps({"workspaces": ["packages/*", "tests/inprocess"]}), encoding="utf-8"
    )
    for relative in ("packages/zeta", "packages/alpha", "tests/inprocess"):
        write_workspace(tmp_path, relative)
    (tmp_path / "packages/no-manifest").mkdir()
    assert ci_paths.npm_workspaces(tmp_path) == ("packages/alpha", "packages/zeta", "tests/inprocess")


@pytest.mark.parametrize(
    ("manifest", "message"),
    [
        (None, "Cannot read npm workspaces"),
        ("{", "Cannot read npm workspaces"),
        ("{}", "declares no workspaces"),
    ],
)
def test_npm_workspaces_fail_closed(tmp_path: Path, manifest: str | None, message: str) -> None:
    """Refuse to plan shards from a missing, malformed or workspace-free root manifest.

    Parameters:
        tmp_path (Path): Fixture repository root.
        manifest (str | None): Root `package.json` text, or None for no file.
        message (str): Expected error fragment.
    """
    if manifest is not None:
        (tmp_path / "package.json").write_text(manifest, encoding="utf-8")
    with pytest.raises(ci_paths.ClassificationError, match=message):
        ci_paths.npm_workspaces(tmp_path)


@pytest.mark.parametrize(
    ("shards", "message"),
    [
        ((ci_paths.Shard("x", ("check-ts",), ("packages/missing",)),), "names unknown workspaces"),
        (
            (ci_paths.Shard("all", ("check-ts",), ("packages/a",)), ci_paths.Shard("rest", ("check-ts",))),
            "no workspaces",
        ),
    ],
)
def test_shard_plans_refuse_a_broken_split(
    monkeypatch: pytest.MonkeyPatch, shards: tuple[ci_paths.Shard, ...], message: str
) -> None:
    """Refuse a shard naming a workspace that does not exist, or a `check-ts` shard left with nothing.

    `make check-ts WORKSPACES=` with an empty list would run every workspace, so it never reaches CI.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Shard table override.
        shards (tuple[ci_paths.Shard, ...]): A broken split for `ubuntu-24.04`.
        message (str): Expected error fragment.
    """
    monkeypatch.setitem(ci_paths.OWNED_SHARDS, "ubuntu-24.04", shards)
    with pytest.raises(ci_paths.ClassificationError, match=message):
        ci_paths.shard_plans("ubuntu-24.04", ("packages/a",))


def test_main_fails_when_the_shard_plan_cannot_be_built(
    repo: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Fail `classify`, which turns every required check red, rather than publish a plan without shards.

    Parameters:
        repo (Path): Disposable repository.
        tmp_path (Path): Pytest temporary directory.
        monkeypatch (pytest.MonkeyPatch): Repository root override.
        caplog (pytest.LogCaptureFixture): Logged error.
    """
    classify_change(repo, {"a.txt": "x\n"})
    monkeypatch.setattr(ci_paths, "REPO_ROOT", tmp_path / "no-checkout")
    output = tmp_path / "out"
    output.write_text("", encoding="utf-8")
    assert run_cli(repo, output, "--event", PUSH) == 1
    assert "Cannot read npm workspaces" in caplog.text
    assert output.read_text(encoding="utf-8") == ""


def test_optional_gate_skip_decisions_follow_registered_inputs(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the generic skip contract exercised with a synthetic, test-only gate.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Register an isolated optional producer.
    """
    monkeypatch.setitem(ci_paths.PATH_GATED_GATES, "check-example", "example_inputs")
    changed = ci_paths.ChangeClassification(paths=(), docs_only=False, inputs={"example_inputs": True})
    unchanged = ci_paths.ChangeClassification(paths=(), docs_only=False, inputs={"example_inputs": False})
    assert ci_paths.skipped_gates(changed, PULL_REQUEST) == frozenset()
    assert ci_paths.skipped_gates(unchanged, PULL_REQUEST) == frozenset({"check-example"})
    assert ci_paths.skipped_gates(unchanged, PUSH) == frozenset()


def test_full_verification_runs_every_path_gated_gate() -> None:
    """Skip nothing on a `workflow_dispatch` release verification, which has no diff to read."""
    plan = ci_paths.plan_cells(ci_paths.full_classification(), "workflow_dispatch")
    assert all(cell.skipped_gates == () for cell in plan.values())
    assert set(ci_paths.PATH_GATED_GATES.values()) <= set(ci_paths.INPUT_CLASSES)
    # Accounting rejects a skipped gate no policy signal declares, so every path-gated gate needs its signal.
    policy = json.loads((ci_paths.REPO_ROOT / "coverage/policy.json").read_text())
    declared = {
        signal.get("gate")
        for package in policy["packages"].values()
        for signal in package["signals"].values()
    }
    assert set(ci_paths.PATH_GATED_GATES) <= declared


MAIN_REF = "refs/heads/main"
PARTIAL_SKIPPED = {
    "dev-tools",
    "plan-mode",
    "preset",
    "resource-sampler",
    "session-kit",
    "subagents",
    "subscription-router",
    "todo",
    "runtime-build-tooling",
    "subagents-runtime-tooling",
    "workflow-examples",
    "inprocess",
    "test-lib",
}


@pytest.mark.parametrize(
    "path",
    [
        "packages/todo/src/list.ts",
        "packages/subagents/tests/tool-names.test.ts",
        "packages/plan-mode/src/policy/rules.ts",
        "docs/guide.md",
        "packages/dev-tools/README.md",
    ],
)
def test_partial_darwin_accepts_platform_independent_typescript_and_documentation(path: str) -> None:
    """Accept only source, tests or untested documentation of a platform-independent workspace.

    Parameters:
        path (str): Changed path.
    """
    assert ci_paths.is_partial_darwin_safe(path)


@pytest.mark.parametrize(
    "path",
    [
        # Everything the subset exercises, or any platform, launcher, native, path, process or schedule name.
        "packages/resource-sampler/src/index.ts",
        "packages/dev-tools/src/resource/index.ts",
        "packages/session-kit/src/stats/schedule.ts",
        "packages/subagents/src/background-wake.ts",
        "packages/subagents/src/output-file-path.ts",
        "packages/todo/src/darwin.ts",
        "packages/todo/src/macos.ts",
        "packages/todo/src/launchd-agent.ts",
        "packages/todo/src/native/bridge.ts",
        "packages/todo/tests/Alias.test.ts",
        # Workspaces outside the allowlist, manifests, configs and unknown paths.
        "packages/computer-use/src/index.ts",
        "packages/unknown/src/index.ts",
        "packages/todo/package.json",
        "packages/todo/vitest.config.ts",
        "packages/todo/src",
        "tests/lib/src/index.ts",
        "tests/inprocess/a.test.ts",
        "scripts/darwin_subset.py",
        "scripts/ci_paths.py",
        ".github/workflows/ci.yml",
        "coverage/policy.json",
        "Makefile",
        ".node-version",
        ".bun-version",
        "package-lock.json",
        "AGENTS.md",
        "packages/todo/README.md",
        "forks/pi",
        "something-new.ts",
    ],
)
def test_partial_darwin_rejects_platform_launcher_toolchain_workspace_coverage_and_unknown_paths(
    path: str,
) -> None:
    """Keep every sensitive or unrecognised path on the full macOS run.

    Parameters:
        path (str): Changed path.
    """
    assert not ci_paths.is_partial_darwin_safe(path)


def test_classify_selects_partial_only_for_a_valid_nonempty_safe_diff(repo: Path) -> None:
    """Read real diffs: all-safe, mixed, deleted and renamed paths, then empty and invalid comparisons.

    Parameters:
        repo (Path): Disposable repository.
    """
    assert classify_change(repo, {"packages/todo/src/a.ts": "1\n", "docs/n.md": "n\n"}).partial_darwin_ok
    assert classify_change(repo, {"packages/todo/src/a.ts": "2\n"}).partial_darwin_ok
    assert not classify_change(repo, {"packages/todo/src/a.ts": "3\n", "Makefile": "x\n"}).partial_darwin_ok
    assert not classify_change(
        repo, {"packages/todo/src/b.ts": "1\n", "packages/todo/package.json": "{}\n"}
    ).partial_darwin_ok
    # A safe path renamed into or out of an unsafe one lists both sides, so it never qualifies.
    base = git(repo, "rev-parse", "HEAD")
    git(repo, "mv", "packages/todo/src/b.ts", "packages/todo/src/darwin-b.ts")
    commit(repo, "rename into unsafe")
    assert not ci_paths.classify(repo, base, "HEAD").partial_darwin_ok
    base = git(repo, "rev-parse", "HEAD")
    git(repo, "mv", "Makefile", "packages/todo/src/make.ts")
    commit(repo, "rename out of unsafe")
    assert not ci_paths.classify(repo, base, "HEAD").partial_darwin_ok
    base = git(repo, "rev-parse", "HEAD")
    git(repo, "rm", "-q", "packages/todo/src/a.ts")
    commit(repo, "delete safe")
    assert ci_paths.classify(repo, base, "HEAD").partial_darwin_ok
    head = git(repo, "rev-parse", "HEAD")
    assert not ci_paths.classify(repo, head, head).partial_darwin_ok
    assert not ci_paths.classify(repo, "0" * 40, head).partial_darwin_ok
    assert not ci_paths.full_classification().partial_darwin_ok


def partial_cells(**overrides: Any) -> dict[str, ci_paths.CellPlan]:
    """Plan every cell for an all-safe classification, with the partial flag and event overridable.

    Parameters:
        **overrides (Any): `event`, `darwin_partial` or `ok` overrides.

    Returns:
        dict[str, ci_paths.CellPlan]: Plan per check name.
    """
    result = ci_paths.ChangeClassification(
        paths=("packages/todo/src/a.ts",),
        docs_only=False,
        inputs={"stack_inputs": False},
        partial_darwin_ok=overrides.get("ok", True),
    )
    return ci_paths.plan_cells(
        result, overrides.get("event", PUSH), darwin_partial=overrides.get("darwin_partial", True)
    )


def test_partial_plan_replaces_check_ts_only_in_the_subset_shards() -> None:
    """Plan the subset for the TypeScript shards and keep computer-use, scripts, python and Ubuntu intact."""
    cells = partial_cells()
    mac = cells["owned (macos-14)"]
    assert mac.partial
    shards = {shard.name: shard for shard in mac.shards}
    assert shards["subagents"].gates == shards["ts"].gates == ("check-darwin-ts-subset",)
    assert shards["computer-use"].gates == ("check-ts",)
    assert shards["scripts"].gates == ("check-scripts",)
    assert shards["python"].gates == ("check-integration",)
    assert shards["ts"].workspaces
    assert shards["subagents"].workspaces == ("packages/subagents",)
    assert mac.gates == ("check-darwin-ts-subset", "check-ts", "check-scripts", "check-integration")
    assert mac.skipped_gates == ()
    assert set(mac.skipped_packages) == PARTIAL_SKIPPED
    assert mac.to_output()["partial"] is True
    # Ubuntu, the macOS contracts and stack cells, and their shard layout never change.
    full = partial_cells(darwin_partial=False)
    for name in cells:
        if name != "owned (macos-14)":
            assert cells[name] == full[name], name
    assert not full["owned (macos-14)"].partial
    assert full["owned (macos-14)"].skipped_packages == ()
    assert all(
        ci_paths.CHECK_TS_DARWIN_SUBSET not in shard.gates for shard in full["owned (macos-14)"].shards
    )


@pytest.mark.parametrize(
    "overrides",
    [
        {"event": "workflow_dispatch"},
        {"event": PULL_REQUEST},
        {"darwin_partial": False},
        {"ok": False},
    ],
)
def test_partial_plan_needs_an_ordinary_push_a_safe_diff_and_the_caller_flag(
    overrides: dict[str, Any],
) -> None:
    """Never plan the subset for a dispatch, a PR, an unflagged push or an unsafe diff.

    Parameters:
        overrides (dict[str, Any]): One missing condition.
    """
    cells = partial_cells(**overrides)
    assert not any(cell.partial or cell.skipped_packages for cell in cells.values())
    assert not any(
        ci_paths.CHECK_TS_DARWIN_SUBSET in shard.gates for cell in cells.values() for shard in cell.shards
    )


def test_every_subset_workspace_runs_in_a_partial_shard_and_every_skipped_package_is_declared() -> None:
    """Tie the reviewed cases, the planned shards and the real coverage policy together."""
    mac = partial_cells()["owned (macos-14)"]
    partial_workspaces = {
        w for shard in mac.shards if ci_paths.CHECK_TS_DARWIN_SUBSET in shard.gates for w in shard.workspaces
    }
    assert set(darwin_subset.SUBSET_WORKSPACES) <= partial_workspaces
    assert ci_paths.COMPUTER_USE not in partial_workspaces
    assert set(darwin_subset.SUBSET_WORKSPACES) <= ci_paths.PARTIAL_SAFE_WORKSPACES | {
        "packages/resource-sampler"
    }
    policy = coverage_accounting.Policy.model_validate_json(
        (ci_paths.REPO_ROOT / "coverage/policy.json").read_text(encoding="utf-8")
    )
    coverage_accounting.require_declared_packages(policy, frozenset(mac.skipped_packages))


def test_partial_skipped_packages_fail_closed_without_a_readable_policy(tmp_path: Path) -> None:
    """Refuse to plan a partial run whose NOT RUN packages cannot be derived.

    Parameters:
        tmp_path (Path): Checkout without a coverage policy.
    """
    with pytest.raises(ci_paths.ClassificationError, match="Cannot read coverage packages"):
        ci_paths.partial_skipped_packages(tmp_path, ())
    (tmp_path / "coverage").mkdir()
    (tmp_path / "coverage/policy.json").write_text("{}", encoding="utf-8")
    with pytest.raises(ci_paths.ClassificationError, match="Cannot read coverage packages"):
        ci_paths.partial_skipped_packages(tmp_path, ())


def test_cli_publishes_the_partial_plan_only_with_the_flag(repo: Path, tmp_path: Path) -> None:
    """Drive the entry point over a real safe diff, with and without `--darwin-partial`.

    Parameters:
        repo (Path): Disposable repository.
        tmp_path (Path): Pytest temporary directory.
    """
    classify_change(repo, {"packages/todo/src/list.ts": "x\n"})
    flagged, plain = tmp_path / "flagged", tmp_path / "plain"
    assert run_cli(repo, flagged, "--event", PUSH, "--darwin-partial", "--darwin-base", "HEAD~1") == 0
    assert run_cli(repo, plain, "--event", PUSH) == 0
    assert read_plan(flagged)["owned (macos-14)"]["partial"] is True
    assert read_plan(plain)["owned (macos-14)"]["partial"] is False
    with pytest.raises(SystemExit):
        ci_paths.main(["--event", PUSH, "--full", "--darwin-partial", "--github-output", str(tmp_path / "x")])
    with pytest.raises(SystemExit):
        run_cli(repo, tmp_path / "y", "--event", PUSH, "--darwin-partial")


def test_the_partial_decision_judges_the_whole_range_since_the_checkpoint(repo: Path, tmp_path: Path) -> None:
    """A safe last push is not enough: an unsafe change after the checkpoint keeps the full run.

    Parameters:
        repo (Path): Disposable repository.
        tmp_path (Path): Pytest temporary directory.
    """
    checkpoint = git(repo, "rev-parse", "HEAD")
    classify_change(repo, {"Makefile": "all:\n"})
    classify_change(repo, {"docs/notes.md": "later\n"})
    cumulative, parent_only = tmp_path / "cumulative", tmp_path / "parent-only"
    assert run_cli(repo, parent_only, "--event", PUSH, "--darwin-partial", "--darwin-base", "HEAD~1") == 0
    assert read_plan(parent_only)["owned (macos-14)"]["partial"] is True
    assert run_cli(repo, cumulative, "--event", PUSH, "--darwin-partial", "--darwin-base", checkpoint) == 0
    assert read_plan(cumulative)["owned (macos-14)"]["partial"] is False


@pytest.mark.parametrize(
    ("event", "ref", "flagged"),
    [
        ("push", MAIN_REF, True),
        ("push", "refs/heads/topic", False),
        ("push", "refs/heads/release-verification/abc", False),
        ("pull_request", MAIN_REF, False),
    ],
)
def test_classify_flags_only_an_ordinary_push_to_main_with_a_validated_checkpoint(
    event: str, ref: str, flagged: bool, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Pass `--darwin-partial` and the checkpoint only for a push to `main` that has one.

    Parameters:
        event (str): GitHub event name.
        ref (str): GitHub ref.
        flagged (bool): Whether the planner must receive the flag.
        monkeypatch (pytest.MonkeyPatch): Environment and planner stub.
        capsys (pytest.CaptureFixture[str]): Checkpoint notice.
    """
    seen: list[list[str]] = []
    monkeypatch.setattr(ci_classify.ci_paths, "main", lambda argv: seen.append(argv) or 0)
    monkeypatch.setattr(ci_classify.darwin_checkpoint, "find_checkpoint", lambda *args: "c" * 40)
    monkeypatch.setenv("GITHUB_REPOSITORY", "owner/repo")
    for name, value in {
        "EVENT": event,
        "GITHUB_REF": ref,
        "GITHUB_OUTPUT": "/dev/null",
        "BASE": "a",
        "HEAD": "b",
    }.items():
        monkeypatch.setenv(name, value)
    assert ci_classify.classify() == 0
    assert ("--darwin-partial" in seen[0]) is flagged
    if flagged:
        assert seen[0][seen[0].index("--darwin-base") + 1] == "c" * 40
        assert "Full macOS validated at" in capsys.readouterr().out


def test_a_push_without_a_validated_checkpoint_plans_full(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Missing or untrusted macOS evidence never reaches the planner as a partial request.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Environment and planner stub.
        capsys (pytest.CaptureFixture[str]): Checkpoint notice.
    """
    seen: list[list[str]] = []
    monkeypatch.setattr(ci_classify.ci_paths, "main", lambda argv: seen.append(argv) or 0)
    monkeypatch.setattr(ci_classify.darwin_checkpoint, "find_checkpoint", lambda *args: None)
    for name, value in {
        "EVENT": "push",
        "GITHUB_REF": MAIN_REF,
        "GITHUB_OUTPUT": "/dev/null",
        "BASE": "a",
        "HEAD": "b",
    }.items():
        monkeypatch.setenv(name, value)
    assert ci_classify.classify() == 0
    assert "--darwin-partial" not in seen[0]
    assert "planning full" in capsys.readouterr().out


def test_dispatch_never_receives_the_partial_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    """A frozen dispatch plans the full run even on a path-safe candidate.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Environment and planner stub.
    """
    seen: list[list[str]] = []
    monkeypatch.setattr(ci_classify.ci_paths, "main", lambda argv: seen.append(argv) or 0)
    monkeypatch.setattr(ci_classify.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0))
    for name, value in {
        "EVENT": "workflow_dispatch",
        "GITHUB_REF": MAIN_REF,
        "GITHUB_SHA": "a" * 40,
        "GITHUB_OUTPUT": "/dev/null",
    }.items():
        monkeypatch.setenv(name, value)
    assert ci_classify.classify() == 0
    assert "--darwin-partial" not in seen[0]
    assert "--full" in seen[0]


@pytest.mark.parametrize(
    "text",
    [
        "const real = realpathSync(dir);",
        "if (process.platform === 'darwin') {}",
        "import { tmpdir } from 'node:os';",
        "spawn('x')",
        "execFileSync('y')",
        "// /private/var alias",
        "fs.symlinkSync(a, b)",
        'import { exec } from "node:child_process"; exec("ps -o etimes= -p 1");',
        "const h = process.env.HOME;",
        "os.homedir()",
        "fs.watch(dir, cb)",
        "cp.fork(file)",
        "import { platform } from 'node:process'; if (platform === 'linux') {}",
        "process.kill(-pgid, 'SIGTERM')",
        "readlinkSync(p)",
        "statfsSync(p)",
        "mkdtempSync(p)",
        "import os from 'os';",
    ],
)
def test_partial_darwin_reads_file_text_not_only_names(repo: Path, text: str) -> None:
    """A platform-touching file never takes the partial path, whatever it is called, before or after.

    Parameters:
        repo (Path): Disposable repository.
        text (str): Platform-sensitive source.
    """
    quiet = "export const a = 1;\n"
    assert classify_change(repo, {"packages/dev-tools/src/core/root.ts": quiet}).partial_darwin_ok
    assert not classify_change(repo, {"packages/dev-tools/src/core/root.ts": text}).partial_darwin_ok
    # Removing the platform text is also a change to it, so the base side counts.
    assert not classify_change(repo, {"packages/dev-tools/src/core/root.ts": quiet}).partial_darwin_ok


def test_partial_darwin_is_a_positive_allowlist_of_reviewed_modules(repo: Path) -> None:
    """Admit only files whose whole import closure is reviewed; every unclassified module plans full.

    Parameters:
        repo (Path): Disposable repository.
    """
    pure = 'import { describe } from "vitest";\nexport const a = 1;\n'
    assert classify_change(repo, {"packages/todo/src/pure.ts": pure}).partial_darwin_ok
    unclassified = {
        "fs": 'import { statSync } from "node:fs/promises";\nexport const a = 1;\n',
        "path": 'import { win32 } from "node:path";\nexport const a = win32.sep;\n',
        "os": 'import os from "node:os";\nexport const a = 1;\n',
        "pi-sdk": 'import type { Tool } from "@earendil-works/pi-coding-agent";\nexport type A = Tool;\n',
        "workspace": 'import { x } from "@nredd/pi-dev-tools";\nexport const a = x;\n',
        "unknown": 'import left from "left-pad";\nexport const a = left;\n',
    }
    for name, text in unclassified.items():
        assert not classify_change(repo, {f"packages/todo/src/{name}.ts": text}).partial_darwin_ok, name
    # A file is only as reviewed as what it imports, however deep.
    classify_change(repo, {"packages/todo/src/leaf.ts": unclassified["fs"]})
    importer = 'import { a } from "./leaf.js";\nexport const b = a;\n'
    assert not classify_change(repo, {"packages/todo/src/mid.ts": importer}).partial_darwin_ok
    deeper = 'import { b } from "./mid";\nexport const c = b;\n'
    assert not classify_change(repo, {"packages/todo/src/top.ts": deeper}).partial_darwin_ok


def test_partial_darwin_resolves_relative_imports_and_tolerates_cycles(repo: Path) -> None:
    """Follow `.js`, extensionless and `index.ts` specifiers; refuse escapes and missing targets.

    Parameters:
        repo (Path): Disposable repository.
    """
    files = {
        "packages/todo/src/a.ts": 'import { b } from "./b.js";\nexport const a = b;\n',
        "packages/todo/src/b.ts": (
            'import { a } from "./a";\nimport { c } from "./dir";\nexport const b = c;\n'
        ),
        "packages/todo/src/dir/index.ts": "export const c = 1;\n",
    }
    assert classify_change(repo, files).partial_darwin_ok
    assert not classify_change(
        repo, {"packages/todo/src/e.ts": 'import { x } from "./missing";\nexport const e = x;\n'}
    ).partial_darwin_ok
    assert not classify_change(
        repo, {"packages/todo/src/f.ts": 'import { x } from "../../../../outside";\nexport const f = x;\n'}
    ).partial_darwin_ok
    assert not classify_change(
        repo, {"packages/todo/src/g.ts": 'import { x } from "../../dev-tools/src/z";\nexport const g = x;\n'}
    ).partial_darwin_ok


@pytest.mark.parametrize(
    "text",
    [
        "const m = await import(name);\nexport const a = m;\n",
        "const m = require(name);\nexport const a = m;\n",
        'import { createRequire } from "node:module";\nexport const a = createRequire;\n',
        "export const a = eval('1');\n",
        "export const a = new Function('return 1');\n",
        "export const a = globalThis;\n",
        "export const a = import.meta.url;\n",
        "export const a = process.cwd();\n",
    ],
)
def test_partial_darwin_refuses_dynamic_loading_and_ambient_globals(repo: Path, text: str) -> None:
    """Text that can reach a module the import scan cannot see is never reviewed.

    Parameters:
        repo (Path): Disposable repository.
        text (str): Source using dynamic access.
    """
    assert not classify_change(repo, {"packages/todo/src/dyn.ts": text}).partial_darwin_ok


def test_partial_darwin_refuses_symlinks_gitlinks_and_closure_overflow(repo: Path) -> None:
    """A symlink or Gitlink at a safe path, a deleted file and a huge closure all plan full.

    Parameters:
        repo (Path): Disposable repository.
    """
    target = repo / "packages/todo/src/real.ts"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("export const a = 1;\n", encoding="utf-8")
    (repo / "packages/todo/src/link.ts").symlink_to("real.ts")
    base = git(repo, "rev-parse", "HEAD")
    git(repo, "add", ".")
    commit(repo, "symlink")
    changed = ci_paths.classify(repo, base, "HEAD")
    assert not changed.partial_darwin_ok
    head = git(repo, "rev-parse", "HEAD")
    assert ci_paths.tree_mode(repo, head, "packages/todo/src/link.ts") == "120000"
    assert not ci_paths.is_reviewed_change(repo, base, head, "packages/todo/src/link.ts")
    assert ci_paths.is_reviewed_change(repo, base, head, "packages/todo/src/real.ts")
    assert not ci_paths.is_reviewed_change(repo, base, head, "packages/todo/src/never-existed.ts")
    git(repo, "update-index", "--add", "--cacheinfo", f"160000,{head},packages/todo/src/gitlink.ts")
    commit(repo, "gitlink")
    after = git(repo, "rev-parse", "HEAD")
    assert not ci_paths.is_reviewed_change(repo, head, after, "packages/todo/src/gitlink.ts")
    assert not ci_paths.reviewed_module(repo, head, "packages/todo/src/real.ts", {str(n) for n in range(300)})
    with pytest.raises(ci_paths.ClassificationError):
        ci_paths.is_reviewed_change(repo, "0" * 40, head, "packages/todo/src/real.ts")


def test_partial_darwin_only_trusts_typescript_text_and_fails_closed_on_binary(repo: Path) -> None:
    """Non-TypeScript files and non-text blobs under `src/` or `tests/` plan the full run.

    Parameters:
        repo (Path): Disposable repository.
    """
    for name in ("sizes.sh", "helper.mjs", "fixture.json", "logo.png"):
        assert not ci_paths.is_partial_darwin_safe(f"packages/dev-tools/tests/fixtures/{name}")
    # A binary blob under a TypeScript name cannot be scanned, so it is never safe.
    target = repo / "packages/todo/src/blob.ts"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(b"\x89PNG\xff\xfe\x00")
    base = git(repo, "rev-parse", "HEAD")
    git(repo, "add", ".")
    commit(repo, "binary")
    assert not ci_paths.classify(repo, base, "HEAD").partial_darwin_ok


@pytest.mark.parametrize(
    "text",
    [
        'import { statSync } from /* c */ "node:fs";\nexport const a = statSync;\n',
        'import {\n  statSync\n} from // c\n  "node:fs";\nexport const a = statSync;\n',
        'import /* c */ "node:fs";\n',
        'export * from /* c */ "node:path";\n',
        'export { x } from\n"left-pad";\n',
        'import("vitest").then(() => 1);\n',
        'const m = require("vitest");\nexport const a = m;\n',
        'import x = require("vitest");\nexport const a = x;\n',
        'import type { T } from "left-pad";\nexport type A = T;\n',
        'const m = await import /* c */ ("vitest");\nexport const a = m;\n',
    ],
)
def test_partial_darwin_sees_imports_through_comments_and_refuses_every_dynamic_form(
    repo: Path, text: str
) -> None:
    """A comment between a keyword and its module never hides an edge; literal dynamic loading is banned.

    Parameters:
        repo (Path): Disposable repository.
        text (str): Source with an unclassified or dynamic import.
    """
    assert not classify_change(repo, {"packages/todo/src/trivia.ts": text}).partial_darwin_ok


def test_partial_darwin_accepts_a_reviewed_import_written_with_comments_and_newlines(repo: Path) -> None:
    """Reviewed packages stay admitted however the import is laid out.

    Parameters:
        repo (Path): Disposable repository.
    """
    text = 'import {\n  describe,\n} from /* reviewed */ "vitest"; // ok\nexport const a = describe;\n'
    assert classify_change(repo, {"packages/todo/src/laid-out.ts": text}).partial_darwin_ok
    big = "// " + "x" * ci_paths.PARTIAL_MAX_BYTES + "\nexport const b = 1;\n"
    assert not classify_change(repo, {"packages/todo/src/big.ts": big}).partial_darwin_ok


def test_partial_darwin_refuses_documentation_that_became_a_symlink(repo: Path) -> None:
    """A regular document is safe; the same path as a symlink, before or after, plans the full run.

    Parameters:
        repo (Path): Disposable repository.
    """
    assert classify_change(repo, {"docs/guide.md": "words\n"}).partial_darwin_ok
    base = git(repo, "rev-parse", "HEAD")
    (repo / "docs/guide.md").unlink()
    (repo / "docs/guide.md").symlink_to("../tracked.txt")
    git(repo, "add", ".")
    commit(repo, "doc becomes symlink")
    assert not ci_paths.classify(repo, base, "HEAD").partial_darwin_ok
    head = git(repo, "rev-parse", "HEAD")
    assert not ci_paths.is_regular_documentation(repo, base, head, "docs/guide.md")
    assert ci_paths.is_regular_documentation(repo, head, head, "docs/never-existed.md")
    assert not ci_paths.is_regular_documentation(repo, head, head, "packages/todo/src/a.ts")
