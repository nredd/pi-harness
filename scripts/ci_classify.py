"""Wire the CI classify job to the planner and publish its summary.

References:
- https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands
- https://git-scm.com/docs/git-merge-base
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

import ci_paths
import darwin_checkpoint


def classify() -> int:
    """Publish the plan for the current event, rejecting unfrozen dispatch inputs.

    Returns:
        int: Planner or ancestry-check exit status.
    """
    env = os.environ
    event = env["EVENT"]
    args = [
        "--event",
        event,
        "--github-output",
        env["GITHUB_OUTPUT"],
    ]
    if event != "workflow_dispatch":
        base, head = env.get("BASE"), env.get("HEAD")
        if not base or not head:
            missing = ", ".join(f"`{name}`" for name, value in (("BASE", base), ("HEAD", head)) if not value)
            sys.stderr.write(f"Missing required CI environment variable(s): {missing}\n")
            return 1
        # Only an ordinary push to `main` may take the partial Darwin TypeScript path; a push to any other ref
        # (and every PR and dispatch) keeps the full plan.
        if event == "push" and env.get("GITHUB_REF") == "refs/heads/main":
            repository = env.get("GITHUB_REPOSITORY", "")
            checkpoint = darwin_checkpoint.find_checkpoint(ci_paths.REPO_ROOT, base, head, repository)
            if checkpoint:
                args += ["--darwin-partial", "--darwin-base", checkpoint]
                sys.stdout.write(f"::notice title=macOS checkpoint::Full macOS validated at {checkpoint}\n")
            else:
                sys.stdout.write(
                    "::notice title=macOS checkpoint::No validated full macOS run, planning full\n"
                )
        return ci_paths.main(
            [
                *args,
                "--base",
                base,
                "--head",
                head,
                f"--pr-title={env.get('PR_TITLE', '')}",
                "--pr-number",
                env.get("PR_NUMBER") or "0",
            ]
        )
    sha = env["GITHUB_SHA"]
    if env["GITHUB_REF"] not in {"refs/heads/main", f"refs/heads/release-verification/{sha}"}:
        sys.stderr.write("Full verification requires main or an exact frozen candidate ref\n")
        return 1
    result = subprocess.run([ci_paths.GIT, "merge-base", "--is-ancestor", sha, "origin/main"], check=False)
    if result.returncode:
        return result.returncode
    return ci_paths.main([*args, "--full"])


def report() -> None:
    """Write the changed-path classification and benchmark disclosure to the runner."""
    env = os.environ
    docs, stack = env["DOCS_ONLY"], env["STACK_INPUTS"]
    macos_skip = (
        "macOS PR skip: macOS cells are not in the PR matrix.\n\n"
        if env["GITHUB_EVENT_NAME"] == "pull_request"
        else ""
    )
    bench = "CI schedules no runner meeting the quiet-host admission policy. This is not a pass."
    sys.stdout.write(
        f"Changed-path classification: docs-only={docs} stack-inputs={stack}\n"
        f"::notice title=bench not run::{bench}\n"
    )
    with Path(env["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as summary:
        summary.write(
            "### CI path classification\n\n"
            f"Docs-only: `{docs}`\n\nStack inputs: `{stack}`\n\n{macos_skip}"
            f"Changed files:\n```text\n{env['CHANGED_FILES']}\n```\n\n"
            "### bench: NOT RUN\n"
            f"{bench}\n"
        )


def main() -> int:
    """Run the requested classify job step.

    Returns:
        int: Process exit status.
    """
    parser = argparse.ArgumentParser(description="Plan CI jobs or report their path classification")
    parser.add_argument("step", choices=("plan", "report"))
    if parser.parse_args().step == "plan":
        return classify()
    report()
    return 0


if __name__ == "__main__":
    sys.exit(main())
