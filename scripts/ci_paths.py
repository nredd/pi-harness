"""Plan every CI cell from a Git diff: what runs, which gates, and why a cell reports NOT RUN.

`classify` reads the diff, `plan_cells` turns the classification into one decision per required check
name, and `write_github_output` publishes both. The workflow only consumes the plan with step-level `if`
conditions, so every run/skip rule is testable here over real diffs.

To add an input class (a set of paths that wakes some cell), add one `is_*_input` predicate, one
`INPUT_CLASSES` entry, and the rule in `plan_cells` that reads `ChangeClassification.inputs`.

References:
    https://git-scm.com/docs/git-diff
    https://git-scm.com/docs/git-rev-parse
    https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/passing-information-between-jobs
    https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/evaluate-expressions-in-workflows-and-actions
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import logging
import posixpath
import re
import subprocess
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

from changelog_fragments import PACKAGES as FRAGMENT_PACKAGES

LOGGER = logging.getLogger(__name__)

GIT = "/usr/bin/git"
REPO_ROOT = Path(__file__).resolve().parents[1]
TESTED_DOCUMENTATION = frozenset(
    {
        "AGENTS.md",
        "README.md",
        "docs/coverage.md",
        "docs/install.md",
        "packages/computer-use/README.md",
        "packages/plan-mode/README.md",
        "packages/preset/README.md",
        "packages/session-kit/README.md",
        "packages/todo/README.md",
        # Enrolled changelogs are inputs to `check-changelog-fragments`, even without fragment edits.
        *(f"{package}/CHANGELOG.md" for package in FRAGMENT_PACKAGES),
    }
)
# Tool pins and root manifests read by both the WSL bootstrap and the stack job.
TOOLCHAIN_INPUTS = frozenset(
    {"Makefile", "package.json", ".npmrc", ".gitmodules", ".node-version", ".bun-version", ".python-version"}
)
STACK_INPUT_FILES = TOOLCHAIN_INPUTS | {
    "package-lock.json",
    "tests/integration/conftest.py",
    "tests/integration/pyproject.toml",
    "tests/integration/uv.lock",
    "release/pyproject.toml",
    "release/uv.lock",
}
# `packages/` is absent on purpose: `pi_release.stack` maps those paths into `local` only.
STACK_INPUT_PREFIXES = (
    ".github/",
    "forks/",
    "tests/integration/golden/",
    "tests/integration/harness/",
    "tests/integration/probes/",
    "tests/integration/providers/",
    "tests/integration/scenarios/",
    "release/",
)
# A TypeScript file whose base or head text mentions any of these touches platform behavior (path aliases
# such as macOS `/var` -> `/private/var`, process or scheduler boundaries) however it is named, so it never
# takes the partial path. The reviewed subset cannot be assumed to cover it.
PARTIAL_PLATFORM_CONTENT = re.compile(
    r"realpath|readlink|statfs|mkdtemp|process\.platform|os\.platform|\bplatform\b|process\.kill|node:process"
    r"|node:os|[\"']os[\"']|tmpdir|homedir|\bHOME\b|child_process|spawn|\bfork\(|\bexec\w*\(|\bwatch\w*\("
    r"|launchctl|launchd|darwin|macos|libproc|symlink|/private/",
    re.IGNORECASE,
)
# Positive allowlist of what a reviewed module may import. Anything else (`node:fs`, `node:path`, `node:os`,
# child processes, the Pi SDK, workspace packages, unknown packages) is unclassified and plans the full run.
PARTIAL_REVIEWED_PACKAGES = frozenset({"vitest", "typebox", "typebox/value"})
PARTIAL_REVIEWED_BUILTINS = frozenset({"node:assert", "node:assert/strict", "node:util", "node:events"})
# Whitespace and comments may separate a keyword from its module string (`from /* x */ "node:fs"`).
_TRIVIA = r"(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\n]*(?:\n|$))*"
PARTIAL_IMPORT = re.compile(rf"""(?:\bfrom|\bimport){_TRIVIA}["']([^"']+)["']""")
# Every loading form the import scan cannot follow is refused outright, including literal `import("x")`.
PARTIAL_DYNAMIC_ACCESS = re.compile(
    rf"""\b(?:import|require){_TRIVIA}\(|createRequire|\beval\s*\(|new\s+Function|\bprocess\b|globalThis|import\.meta"""
)
PARTIAL_MAX_BYTES = 262_144
PARTIAL_CLOSURE_LIMIT = 200
EVENT_PULL_REQUEST = "pull_request"
EVENT_PUSH = "push"
# GitHub squashes a PR to `<title> (#N)`; `main` lints that subject (`check-commit-messages.mjs`).
SQUASH_SUBJECT_LIMIT = 72
CHECK_TS = "check-ts"
# The macOS TypeScript gate of a partial ordinary-main run: `scripts/darwin_subset.py` runs the reviewed
# native Darwin cases instead of every suite. It never stands in for `check-ts` on frozen candidates or
# dispatches.
CHECK_TS_DARWIN_SUBSET = "check-darwin-ts-subset"
COMPUTER_USE = "packages/computer-use"
# Workspaces whose platform-independent TypeScript needs no full native Darwin run on an ordinary push;
# `scripts/darwin_subset.py` owns the cases that measure the Darwin behavior.
PARTIAL_SAFE_WORKSPACES = frozenset(
    f"packages/{name}"
    for name in (
        "dev-tools",
        "plan-mode",
        "preset",
        "session-kit",
        "subagents",
        "subscription-router",
        "todo",
    )
)
# Positive allowlist for a partial push: a changed file is safe only inside `src/` or `tests/` of a safe
# workspace and outside anything the subset exercises or that touches the platform, a launcher, a native
# binding or a path/process/scheduling boundary. Everything else (manifests, configs, workflows, toolchain
# pins, coverage policy, the subset itself, unknown paths) selects the full macOS run.
PARTIAL_SAFE_PATH = re.compile(
    r"packages/(?:"
    + "|".join(sorted(re.escape(w.split("/")[1]) for w in PARTIAL_SAFE_WORKSPACES))
    + r")/(?:src|tests)/.+\.(?:ts|mts|cts|tsx)"
)
PARTIAL_PLATFORM_PATH = re.compile(
    r"darwin|macos|mac-|launchd|launch|native|ffi|libproc|platform|sampler|resource|schedul|wake|alias|"
    r"child|process|spawn|path|symlink|tmp|temp|home|env|monitor|stats|worktree|hermetic",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class Shard:
    """One parallel job of an `owned` cell; the cell's required check is a fan-in over its shards.

    Parameters:
        name (str): Job suffix, `owned shard (<os>, <name>)`.
        gates (tuple[str, ...]): Make targets the shard runs, one workflow step each.
        workspaces (tuple[str, ...]): npm workspaces its `check-ts` runs. Empty means every workspace no other
            shard of the same cell names, so a new workspace lands in a shard without editing this table.
    """

    name: str
    gates: tuple[str, ...]
    workspaces: tuple[str, ...] = ()


# Shard units and timings are in #350 and .github/workflows/ci.yml.
OWNED_SHARDS: dict[str, tuple[Shard, ...]] = {
    "ubuntu-24.04": (
        Shard("subagents", (CHECK_TS,), ("packages/subagents",)),
        Shard("computer-use", (CHECK_TS,), (COMPUTER_USE,)),
        Shard("ts", (CHECK_TS,)),
        Shard("python", ("check-scripts", "check-integration")),
    ),
    "macos-14": (
        Shard("subagents", (CHECK_TS,), ("packages/subagents",)),
        Shard("computer-use", (CHECK_TS,), (COMPUTER_USE,)),
        Shard("ts", (CHECK_TS,)),
        # CI 44008954118: scripts took 19m01s before two full coverage suites and the JS producers.
        # Give scripts its own unchanged 30-minute job budget; keep the integration recipe intact.
        Shard("scripts", ("check-scripts",)),
        Shard("python", ("check-integration",)),
    ),
}
OWNED_GATES = {
    os_name: tuple(dict.fromkeys(gate for shard in shards for gate in shard.gates))
    for os_name, shards in OWNED_SHARDS.items()
}
HOSTED_MACOS = "xcode-27"
# Runner label and execution guest per OS, as the `contracts` matrix spells them (a test pins the two).
RUNNERS = {
    "ubuntu-24.04": ("ubuntu-24.04", "linux"),
    "macos-14": (HOSTED_MACOS, "macos"),
}
# The platform whose coverage floors account a cell's reports (`coverage_accounting.py --os`); the fan-in
# runs on Ubuntu, so it cannot read its own `sys.platform`.
COVERAGE_OS = {"ubuntu-24.04": "linux", "macos-14": "darwin"}
STACKS = {"ubuntu-24.04": ("personal", "local"), "macos-14": ("local",)}
# NOT RUN reasons; the reporter appends "This is not a pass." to each.
NOT_RUN = {
    "docs_only": "Skipped because the change is docs-only.",
    "personal_without_inputs": (
        "This pull request changes no stack inputs; the personal stack installs published packages, "
        "so its scenarios cannot change. Setup still runs."
    ),
}
# JavaScript's `\s` (ECMAScript WhiteSpace + LineTerminator), not Python's: Python adds \x1c-\x1f and \x85 and
# omits U+FEFF. `check-commit-messages.mjs` `validSubject`: optional `area: ` prefix, a capital, no trailing
# period.
JS_WHITESPACE = "\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
SUBJECT_PATTERN = re.compile(rf"(?:[a-z][a-z0-9-]*: )?[A-Z][^\n]*[^.{JS_WHITESPACE}]")
# Gates a pull request skips when it changes none of their `INPUT_CLASSES` inputs. Every push runs them, which
# still catches runner and image drift. The shard steps and the fan-in's coverage accounting both read the
# plan's `skipped_gates`, so a skipped producer's signal reports NOT RUN instead of a missing report.
PATH_GATED_GATES: dict[str, str] = {}
FULL_RELEASE_CANDIDATE = "Full frozen release candidate"


class ClassificationError(RuntimeError):
    """A repository precondition or Git comparison failed."""


@dataclass(frozen=True)
class ChangeClassification:
    """The paths changed by a comparison and their CI classification.

    Parameters:
        paths (tuple[str, ...]): Changed paths relative to the repository root.
        docs_only (bool): Whether every changed path is safe documentation.
        inputs (Mapping[str, bool]): Per `INPUT_CLASSES` name, whether a change reaches that work.
        partial_darwin_ok (bool): Whether a valid, non-empty comparison changed only paths that
            `is_partial_darwin_safe` accepts, so an ordinary main push may run the Darwin TypeScript subset.
    """

    paths: tuple[str, ...]
    docs_only: bool
    inputs: Mapping[str, bool]
    partial_darwin_ok: bool = False


@dataclass(frozen=True)
class ShardPlan:
    """One shard job of a running `owned` cell, as its matrix entry.

    Parameters:
        os (str): Matrix `os` value of the cell.
        name (str): Shard name.
        runner (str): Runner label.
        guest (str): Execution guest, `linux` or `macos`.
        gates (tuple[str, ...]): Make targets, one workflow step each.
        workspaces (tuple[str, ...]): npm workspaces its `check-ts` runs, in npm workspace order.
        skipped_gates (tuple[str, ...]): Its `PATH_GATED_GATES` this run reports NOT RUN.
    """

    os: str
    name: str
    runner: str
    guest: str
    gates: tuple[str, ...]
    workspaces: tuple[str, ...]
    skipped_gates: tuple[str, ...] = ()

    def to_output(self) -> dict[str, str]:
        """Return the matrix `include` entry the shard job reads.

        Returns:
            dict[str, str]: Strings only; gates, workspaces and skipped gates are space-joined.
        """
        return {
            "os": self.os,
            "shard": self.name,
            "runner": self.runner,
            "guest": self.guest,
            "gates": " ".join(self.gates),
            "workspaces": " ".join(self.workspaces),
            "skipped_gates": " ".join(self.skipped_gates),
        }


@dataclass(frozen=True)
class CellPlan:
    """What one required check name does on this run.

    Parameters:
        run (bool): Whether the cell does real work. False reports NOT RUN from a cheap bypass runner.
        scenarios (bool): Whether the cell's scenario steps run (the personal stack can run setup only).
        gates (tuple[str, ...]): Make targets an `owned` cell runs across its shards.
        reason (str): Why work is skipped, empty when everything the cell owns runs.
        blocked (bool): Whether the cell must fail with `reason` (an invalid PR title).
        shards (tuple[ShardPlan, ...]): The shard jobs a running `owned` cell fans in, else empty.
        guest (str): A running `owned` cell's CI host class (`coverage_accounting.py --host`), else empty.
        coverage_os (str): A running `owned` cell's coverage platform (`coverage_accounting.py --os`), else
            empty.
        windows_native_required (bool): Whether the Ubuntu owned shards select `packages/computer-use`
            and the fan-in needs a successful native Windows producer.
        skipped_gates (tuple[str, ...]): Planned `gates` this run skips (`coverage_accounting.py
            --skipped-gates`).
        partial (bool): Whether this macOS cell runs the Darwin TypeScript subset instead of the full
            TypeScript suites. Only an ordinary main push can set it.
        skipped_packages (tuple[str, ...]): Coverage packages the partial run reports NOT RUN
            (`coverage_accounting.py --skipped-packages`).
    """

    run: bool
    scenarios: bool
    gates: tuple[str, ...]
    reason: str
    blocked: bool = False
    shards: tuple[ShardPlan, ...] = ()
    guest: str = ""
    coverage_os: str = ""
    windows_native_required: bool = False
    skipped_gates: tuple[str, ...] = ()
    partial: bool = False
    skipped_packages: tuple[str, ...] = ()

    def to_output(self) -> dict[str, object]:
        """Return the JSON-ready form the workflow reads with `fromJSON`.

        Returns:
            dict[str, object]: Booleans, the space-joined gates, the reason, the block flag, the shard
                matrix entries, native Windows producer decision and fan-in accounting inputs.
        """
        output: dict[str, object] = {
            "run": self.run,
            "scenarios": self.scenarios,
            "gates": " ".join(self.gates),
            "reason": self.reason,
            "blocked": self.blocked,
            "shards": [shard.to_output() for shard in self.shards],
            "guest": self.guest,
            "coverage_os": self.coverage_os,
            "windows_native_required": self.windows_native_required,
            "skipped_gates": " ".join(self.skipped_gates),
            "partial": self.partial,
            "skipped_packages": " ".join(self.skipped_packages),
        }
        return output


def run_git(repo: Path, *args: str) -> str:
    """Run Git in a repository and return standard output.

    Parameters:
        repo (Path): Existing repository directory.
        *args (str): Arguments after `git -C <repo>`.

    Returns:
        str: Captured Git standard output.

    Raises:
        ClassificationError: Git cannot start or exits unsuccessfully.
    """
    try:
        completed = subprocess.run([GIT, "-C", str(repo), *args], check=False, capture_output=True, text=True)
    except OSError as e:
        raise ClassificationError(f"Cannot run `git` in '{repo}': {e}") from e
    if completed.returncode != 0:
        raise ClassificationError(f"`git {' '.join(args)}` failed in '{repo}': {completed.stderr.strip()}")
    return completed.stdout


def repo_root(start: Path) -> Path:
    """Return the resolved top-level directory containing a repository path.

    Parameters:
        start (Path): Existing directory inside the repository.

    Returns:
        Path: Resolved repository top-level directory.

    Raises:
        ClassificationError: `start` is missing, not a directory, or outside a Git work tree.
    """
    if not start.is_dir():
        raise ClassificationError(f"Not a directory: '{start}'")
    return Path(run_git(start, "rev-parse", "--show-toplevel").strip()).resolve()


def changed_paths(repo: Path, base: str, head: str) -> tuple[str, ...]:
    """Return all tracked paths changed between two Git revisions.

    Parameters:
        repo (Path): Existing Git working tree.
        base (str): Earlier Git revision.
        head (str): Later Git revision.

    Returns:
        tuple[str, ...]: Sorted, duplicate-free paths relative to `repo`.

    Raises:
        ClassificationError: The repository or revisions cannot be compared, or a Gitlink changed.
    """
    root = repo_root(repo)
    output = run_git(root, "diff", "--raw", "--no-renames", "-z", "--diff-filter=ACDMRTUXB", base, head)
    fields = output.split("\0")
    if fields[-1]:
        raise ClassificationError("`git diff --raw -z` returned an unterminated record")
    entries = fields[:-1]
    if len(entries) % 2:
        raise ClassificationError("`git diff --raw -z` returned an incomplete record")

    paths: set[str] = set()
    for metadata, path in zip(entries[::2], entries[1::2], strict=True):
        parts = metadata.split()
        if len(parts) != 5 or not parts[0].startswith(":"):
            raise ClassificationError(f"`git diff --raw -z` returned malformed metadata: '{metadata}'")
        old_mode, new_mode = parts[0][1:], parts[1]
        if old_mode == "160000" or new_mode == "160000":
            raise ClassificationError(f"Gitlink changed at '{path}'")
        paths.add(path)
    return tuple(sorted(paths))


def is_documentation_path(path: str) -> bool:
    """Return whether one changed path is safe to bypass expensive CI.

    Parameters:
        path (str): Git-relative path with POSIX separators.

    Returns:
        bool: Whether the path is documentation that no repository test reads as input.
    """
    if path in TESTED_DOCUMENTATION:
        return False
    if path.startswith("docs/") and path.endswith(".md"):
        return True
    if "/" not in path and path.endswith(".md"):
        return True
    parts = path.split("/")
    return len(parts) == 3 and parts[0] == "packages" and parts[2] in {"README.md", "CHANGELOG.md"}


def changes_package_doc_presence(repo: Path, paths: tuple[str, ...], base: str, head: str) -> bool:
    """Return whether a changed `packages/<name>/README.md` or `CHANGELOG.md` was added or deleted.

    An untested package doc edit is docs-only, but adding or deleting one changes which required files a
    package has, which `scripts/package_layout.py` gates, so that diff must run `check-scripts`.

    Parameters:
        repo (Path): Existing Git working tree.
        paths (tuple[str, ...]): Changed paths.
        base (str): Earlier Git revision.
        head (str): Later Git revision.

    Returns:
        bool: Whether any changed package doc is absent at `base` or at `head`.

    Raises:
        ClassificationError: Git cannot list a revision.
    """
    docs = [path for path in paths if path.startswith("packages/") and is_documentation_path(path)]
    if not docs:
        return False
    at_base, at_head = (
        set(run_git(repo, "ls-tree", "--name-only", "-z", rev, "--", *docs).split("\0"))
        for rev in (base, head)
    )
    return any(path not in at_base or path not in at_head for path in docs)


def is_stack_input(path: str) -> bool:
    """Return whether one changed path reaches the personal stack scenarios.

    Parameters:
        path (str): Git-relative path with POSIX separators.

    Returns:
        bool: Whether a PR changing the path must run the personal stack steps.
    """
    return path in STACK_INPUT_FILES or path.startswith(STACK_INPUT_PREFIXES)


def tree_mode(repo: Path, revision: str, path: str) -> str:
    """Return a path's Git file mode at a revision.

    Parameters:
        repo (Path): Existing Git working tree.
        revision (str): Git revision.
        path (str): Repository-relative path.

    Returns:
        str: The octal mode (`100644`, `120000`, `160000`, ...), or an empty string when absent.

    Raises:
        ClassificationError: Git cannot read the revision.
    """
    fields = run_git(repo, "ls-tree", revision, "--", path).split(maxsplit=1)
    return fields[0] if fields else ""


def resolve_relative_import(repo: Path, revision: str, importer: str, specifier: str) -> str | None:
    """Resolve a relative TypeScript import to a tracked file at a revision.

    Parameters:
        repo (Path): Existing Git working tree.
        revision (str): Git revision.
        importer (str): Repository-relative path of the importing file.
        specifier (str): Relative module specifier.

    Returns:
        str | None: The tracked target, or None when it escapes the repository or does not exist.

    Raises:
        ClassificationError: Git cannot read the revision.
    """
    target = posixpath.normpath(posixpath.join(posixpath.dirname(importer), specifier))
    if target.startswith(".."):
        return None
    stem = target.removesuffix(".js").removesuffix(".mjs")
    for candidate in (target, f"{stem}.ts", f"{target}.ts", f"{target}/index.ts"):
        if tree_mode(repo, revision, candidate) not in {"", "040000"}:
            return candidate
    return None


def reviewed_blob(repo: Path, revision: str, path: str) -> str | None:
    """Read a file's text when it is a regular, safely named, platform-term-free TypeScript blob.

    Parameters:
        repo (Path): Existing Git working tree.
        revision (str): Git revision.
        path (str): Repository-relative file.

    Returns:
        str | None: The text, or None for a symlink, Gitlink, missing or non-text file, a path outside the
            safe workspaces or with a platform name, and text with a platform term or dynamic access.

    Raises:
        ClassificationError: Git cannot read the revision.
    """
    if tree_mode(repo, revision, path) != "100644" or not is_partial_source_path(path):
        return None
    try:
        text = run_git(repo, "show", f"{revision}:{path}")
    except UnicodeDecodeError:
        return None
    if len(text) > PARTIAL_MAX_BYTES or PARTIAL_PLATFORM_CONTENT.search(text):
        return None
    return None if PARTIAL_DYNAMIC_ACCESS.search(text) else text


def reviewed_module(repo: Path, revision: str, path: str, seen: set[str]) -> bool:
    """Return whether a file and everything it imports is a positively reviewed platform-independent module.

    The review is an allowlist, never a search for danger: the file must be a regular blob under a safe
    workspace's `src/` or `tests/`, import only `PARTIAL_REVIEWED_PACKAGES`, `PARTIAL_REVIEWED_BUILTINS` or
    relative modules that pass the same rules, and use no dynamic loading, `process`, `globalThis` or
    `import.meta`. Filesystem, path, OS, child-process and every other unclassified module fails.

    Parameters:
        repo (Path): Existing Git working tree.
        revision (str): Git revision to read.
        path (str): Repository-relative file.
        seen (set[str]): Files already visited in this closure; a cycle is fine, a huge closure is not.

    Returns:
        bool: Whether the whole import closure is reviewed.

    Raises:
        ClassificationError: Git cannot read the revision.
    """
    if path in seen:
        return True
    seen.add(path)
    blob = reviewed_blob(repo, revision, path) if len(seen) <= PARTIAL_CLOSURE_LIMIT else None
    if blob is None:
        return False
    for specifier in PARTIAL_IMPORT.findall(blob):
        if specifier.startswith("."):
            target = resolve_relative_import(repo, revision, path, specifier)
            if target is None or not reviewed_module(repo, revision, target, seen):
                return False
        elif specifier not in PARTIAL_REVIEWED_PACKAGES | PARTIAL_REVIEWED_BUILTINS:
            return False
    return True


def is_reviewed_change(repo: Path, base: str, head: str, path: str) -> bool:
    """Return whether a changed TypeScript file is reviewed platform-independent code on both sides.

    Parameters:
        repo (Path): Existing Git working tree.
        base (str): Earlier Git revision.
        head (str): Later Git revision.
        path (str): Changed path.

    Returns:
        bool: Whether the file passes `reviewed_module` at every revision where it exists. A symlink, a
            Gitlink, an unclassified import or a file absent from both revisions is never reviewed.

    Raises:
        ClassificationError: Git cannot read a revision.
    """
    present = [revision for revision in (base, head) if tree_mode(repo, revision, path)]
    return bool(present) and all(reviewed_module(repo, revision, path, set()) for revision in present)


def is_partial_source_path(path: str) -> bool:
    """Return whether a path is TypeScript source or tests of a safe workspace with no platform name.

    Parameters:
        path (str): Git-relative path with POSIX separators.

    Returns:
        bool: Whether the path is a candidate for the reviewed-module check. The one owner of this rule.
    """
    return PARTIAL_SAFE_PATH.fullmatch(path) is not None and PARTIAL_PLATFORM_PATH.search(path) is None


def is_regular_documentation(repo: Path, base: str, head: str, path: str) -> bool:
    """Return whether a changed documentation path is a regular file at every revision where it exists.

    Parameters:
        repo (Path): Existing Git working tree.
        base (str): Earlier Git revision.
        head (str): Later Git revision.
        path (str): Changed path.

    Returns:
        bool: Whether it is documentation and never a symlink or Gitlink on either side.

    Raises:
        ClassificationError: Git cannot read a revision.
    """
    modes = {tree_mode(repo, revision, path) for revision in (base, head)} - {""}
    return is_documentation_path(path) and modes <= {"100644"}


def is_partial_darwin_safe(path: str) -> bool:
    """Return whether one changed path may leave the macOS TypeScript suites to the reviewed subset.

    Parameters:
        path (str): Git-relative path with POSIX separators.

    Returns:
        bool: Safe documentation, or TypeScript source or tests of a platform-independent workspace
            that no platform, launcher, native, path, process or scheduling name touches.
    """
    return is_documentation_path(path) or is_partial_source_path(path)


# One entry per class of paths that wakes optional work; `ChangeClassification.inputs` and the published
# outputs follow this mapping.
INPUT_CLASSES: dict[str, Callable[[str], bool]] = {
    "stack_inputs": is_stack_input,
}


def full_classification() -> ChangeClassification:
    """Return the classification of a run that has no diff to read: everything is an input.

    Returns:
        ChangeClassification: Not docs-only, every input true, a single label for the changed files.
    """
    return ChangeClassification(
        paths=(FULL_RELEASE_CANDIDATE,), docs_only=False, inputs=dict.fromkeys(INPUT_CLASSES, True)
    )


def classify(repo: Path, base: str, head: str) -> ChangeClassification:
    """Classify a real Git diff conservatively, failing closed on errors.

    Parameters:
        repo (Path): Existing Git working tree.
        base (str): Earlier Git revision.
        head (str): Later Git revision.

    Returns:
        ChangeClassification: Changed paths, whether all are safe documentation paths, and which
            conditional work they reach. An unreadable or empty comparison reaches everything.
    """
    try:
        paths = changed_paths(repo, base, head)
    except ClassificationError as e:
        LOGGER.error(f"Failed to classify changed paths: {e}")
        return ChangeClassification(paths=(), docs_only=False, inputs=dict.fromkeys(INPUT_CLASSES, True))
    try:
        docs_only = (
            bool(paths)
            and all(map(is_documentation_path, paths))
            and not changes_package_doc_presence(repo, paths, base, head)
        )
        partial_ok = bool(paths) and all(
            is_regular_documentation(repo, base, head, path)
            or (is_partial_source_path(path) and is_reviewed_change(repo, base, head, path))
            for path in paths
        )
    except ClassificationError as e:
        LOGGER.error(f"Failed to classify changed paths: {e}")
        return ChangeClassification(paths=(), docs_only=False, inputs=dict.fromkeys(INPUT_CLASSES, True))
    return ChangeClassification(
        paths=paths,
        docs_only=docs_only,
        inputs={name: not paths or any(map(predicate, paths)) for name, predicate in INPUT_CLASSES.items()},
        partial_darwin_ok=partial_ok,
    )


def utf16_length(text: str) -> int:
    """Return the length JavaScript's `String.length` reports, in UTF-16 code units.

    Parameters:
        text (str): Any text.

    Returns:
        int: UTF-16 code units, so an astral character such as an emoji counts twice.
    """
    return len(text.encode("utf-16-le")) // 2


def is_valid_subject(subject: str) -> bool:
    """Mirror `validSubject` in `scripts/check-commit-messages.mjs`.

    Parameters:
        subject (str): Commit subject.

    Returns:
        bool: At most 72 UTF-16 units, a capital first letter after an optional `area: ` prefix, and no
            trailing period or whitespace. A test runs the real lint over the same cases.
    """
    return utf16_length(subject) <= SQUASH_SUBJECT_LIMIT and SUBJECT_PATTERN.fullmatch(subject) is not None


def squash_subject_problem(title: str, number: int) -> str:
    """Return why a PR title would fail the squash-subject lint on `main`, or an empty string.

    Parameters:
        title (str): Pull request title.
        number (int): Pull request number GitHub appends as ` (#N)`.

    Returns:
        str: A fix-it message when `<title> (#N)` fails the lint, else an empty string.
    """
    subject = f"{title} (#{number})"
    if is_valid_subject(subject):
        return ""
    length = utf16_length(subject)
    room = SQUASH_SUBJECT_LIMIT - utf16_length(f" (#{number})")
    return (
        f"The squash subject '{subject}' fails the commit lint on main: it must be at most "
        f"{SQUASH_SUBJECT_LIMIT} UTF-16 units (this one is {length}; keep the title to {room}), start with a "
        "capital letter after an optional `area: ` prefix, and not end in a period."
    )


def skipped(reason: str) -> CellPlan:
    """Return the plan for a cell that only reports NOT RUN.

    Parameters:
        reason (str): Why nothing runs.

    Returns:
        CellPlan: A bypass cell.
    """
    return CellPlan(run=False, scenarios=False, gates=(), reason=reason)


def npm_workspaces(root: Path) -> tuple[str, ...]:
    """Return the npm workspaces in the order `npm run <script> --workspaces` visits them.

    Parameters:
        root (Path): Repository root holding the root `package.json`.

    Returns:
        tuple[str, ...]: Workspace paths relative to `root`, pattern by pattern, sorted within each pattern.

    Raises:
        ClassificationError: The manifest is missing or malformed, or no workspace directory exists.
    """
    manifest = root / "package.json"
    try:
        patterns = json.loads(manifest.read_text(encoding="utf-8")).get("workspaces", [])
    except (OSError, json.JSONDecodeError) as e:
        raise ClassificationError(f"Cannot read npm workspaces from '{manifest}': {e}") from e
    found = tuple(
        path.relative_to(root).as_posix()
        for pattern in patterns
        for path in sorted(root.glob(pattern))
        if (path / "package.json").is_file()
    )
    if not found:
        raise ClassificationError(f"'{manifest}' declares no workspaces")
    return found


def skipped_gates(result: ChangeClassification, event: str) -> frozenset[str]:
    """Return the `PATH_GATED_GATES` this run skips: a PR that changes none of a gate's inputs.

    Parameters:
        result (ChangeClassification): Diff classification.
        event (str): Triggering event name.

    Returns:
        frozenset[str]: Make targets to report NOT RUN wherever a cell plans them.
    """
    if event != EVENT_PULL_REQUEST:
        return frozenset()
    return frozenset(gate for gate, inputs in PATH_GATED_GATES.items() if not result.inputs[inputs])


def shard_plans(
    os_name: str,
    workspaces: tuple[str, ...],
    path_gated: frozenset[str] = frozenset(),
    *,
    partial: bool = False,
) -> tuple[ShardPlan, ...]:
    """Expand an `owned` cell's `OWNED_SHARDS` entry into its shard jobs.

    Parameters:
        os_name (str): Matrix `os` value.
        workspaces (tuple[str, ...]): Every npm workspace, in npm order.
        path_gated (frozenset[str]): Path-gated gates this run skips.
        partial (bool): Replace `check-ts` with the Darwin subset gate in every shard except the one that
            owns `packages/computer-use`, whose native Swift and desktop checks always run in full.

    Returns:
        tuple[ShardPlan, ...]: One entry per shard; a `check-ts` shard naming no workspaces takes the rest.

    Raises:
        ClassificationError: A shard names a workspace that does not exist, or a `check-ts` shard has none to
            run (`make check-ts WORKSPACES=` with an empty list would run them all).
    """
    shards = OWNED_SHARDS[os_name]
    named = {workspace for shard in shards for workspace in shard.workspaces}
    unknown = named.difference(workspaces)
    if unknown:
        raise ClassificationError(f"owned ({os_name}) names unknown workspaces: {sorted(unknown)}")
    runner, guest = RUNNERS[os_name]
    plans = []
    for shard in shards:
        chosen = set(shard.workspaces) if shard.workspaces else set(workspaces) - named
        selected = tuple(workspace for workspace in workspaces if workspace in chosen)
        if CHECK_TS in shard.gates and not selected:
            raise ClassificationError(
                f"owned shard ({os_name}, {shard.name}) runs check-ts with no workspaces"
            )
        gates = shard.gates
        if partial and CHECK_TS in gates and COMPUTER_USE not in selected:
            gates = tuple(CHECK_TS_DARWIN_SUBSET if gate == CHECK_TS else gate for gate in gates)
        plans.append(
            ShardPlan(
                os_name,
                shard.name,
                runner,
                guest,
                gates,
                selected if CHECK_TS in shard.gates else (),
                tuple(gate for gate in shard.gates if gate in path_gated),
            )
        )
    return tuple(plans)


def partial_skipped_packages(root: Path, shards: tuple[ShardPlan, ...]) -> tuple[str, ...]:
    """Return the coverage packages a partial macOS run reports NOT RUN.

    Parameters:
        root (Path): Checkout holding `coverage/policy.json`.
        shards (tuple[ShardPlan, ...]): The cell's planned shards.

    Returns:
        tuple[str, ...]: Policy packages whose every signal is ungated and read from a workspace that only
            runs the subset. Gated, computer-use, scripts and integration signals keep their full accounting.

    Raises:
        ClassificationError: The policy cannot be read.
    """
    partial = tuple(
        workspace
        for shard in shards
        if CHECK_TS_DARWIN_SUBSET in shard.gates
        for workspace in shard.workspaces
    )
    try:
        packages = json.loads((root / "coverage" / "policy.json").read_text(encoding="utf-8"))["packages"]
    except (OSError, json.JSONDecodeError, KeyError) as e:
        raise ClassificationError(f"Cannot read coverage packages from '{root}': {e}") from e
    skipped = []
    for name, package in packages.items():
        signals = package.get("signals") or {}
        reports = [
            Path(package["root"], signal["report"]).as_posix().removeprefix("./")
            for signal in signals.values()
        ]
        if (
            signals
            and not any(signal.get("gate") for signal in signals.values())
            and all(any(report.startswith(f"{ws}/") for ws in partial) for report in reports)
        ):
            skipped.append(name)
    return tuple(skipped)


def pr_bypass(result: ChangeClassification, event: str) -> CellPlan | None:
    """Return the PR bypass shared by runnable owned, contracts and stack cells.

    Parameters:
        result (ChangeClassification): Diff classification.
        event (str): Triggering event name.

    Returns:
        CellPlan | None: Reporting-only plan when bypassed, otherwise None.
    """
    if event != EVENT_PULL_REQUEST:
        return None
    if result.docs_only:
        return skipped(NOT_RUN["docs_only"])
    return None


def native_plan(
    job: str,
    os_name: str,
    result: ChangeClassification,
    event: str,
    workspaces: tuple[str, ...],
    *,
    partial: bool = False,
) -> CellPlan:
    """Plan an `owned` or `contracts` cell.

    Parameters:
        job (str): Workflow job name, `owned` or `contracts`.
        os_name (str): Matrix `os` value.
        result (ChangeClassification): Diff classification.
        event (str): Triggering event name.
        workspaces (tuple[str, ...]): Every npm workspace, for the `owned` shards.
        partial (bool): Run the Darwin TypeScript subset in this macOS `owned` cell.

    Returns:
        CellPlan: Whether the cell runs and, for `owned`, which gates on which shards.
    """
    if bypass := pr_bypass(result, event):
        return bypass
    if job != "owned":
        return CellPlan(run=True, scenarios=True, gates=(), reason="")
    path_gated = skipped_gates(result, event)
    shards = shard_plans(os_name, workspaces, path_gated, partial=partial)
    return CellPlan(
        run=True,
        scenarios=True,
        gates=tuple(dict.fromkeys(gate for shard in shards for gate in shard.gates)),
        reason="",
        shards=shards,
        guest=RUNNERS[os_name][1],
        coverage_os=COVERAGE_OS[os_name],
        windows_native_required=os_name == "ubuntu-24.04"
        and any(COMPUTER_USE in shard.workspaces for shard in shards),
        skipped_gates=tuple(gate for gate in OWNED_GATES[os_name] if gate in path_gated),
        partial=partial,
        skipped_packages=partial_skipped_packages(REPO_ROOT, shards) if partial else (),
    )


def stack_plan(stack: str, result: ChangeClassification, event: str) -> CellPlan:
    """Plan a `stack` cell.

    Parameters:
        stack (str): Matrix `stack` value.
        result (ChangeClassification): Diff classification.
        event (str): Triggering event name.

    Returns:
        CellPlan: Whether the cell runs and whether its scenario steps run.
    """
    if bypass := pr_bypass(result, event):
        return bypass
    if event == EVENT_PULL_REQUEST and stack == "personal" and not result.inputs["stack_inputs"]:
        return CellPlan(run=True, scenarios=False, gates=(), reason=NOT_RUN["personal_without_inputs"])
    return CellPlan(run=True, scenarios=True, gates=(), reason="")


def plan_cells(
    result: ChangeClassification,
    event: str,
    title_problem: str = "",
    darwin_partial: bool = False,
) -> dict[str, CellPlan]:
    """Plan every required check name, so each one keeps reporting.

    Parameters:
        result (ChangeClassification): Diff classification.
        event (str): Triggering event name.
        title_problem (str): A PR title failure; it blocks every cell before any slot does real work.
        darwin_partial (bool): The caller verified an ordinary `main` push. Only then may a classification
            that `partial_darwin_ok` run the macOS Darwin TypeScript subset; dispatches never do.

    Returns:
        dict[str, CellPlan]: One plan per active cell, keyed by the check name.

    Raises:
        ClassificationError: The checkout's npm workspaces cannot be read or split into shards.
    """
    # The checkout under test, which the shard jobs check out too, not the `--repo` the diff is read from.
    workspaces = npm_workspaces(REPO_ROOT)
    partial = darwin_partial and event == EVENT_PUSH and result.partial_darwin_ok
    cells: dict[str, CellPlan] = {}
    for os_name in OWNED_SHARDS:
        if event == EVENT_PULL_REQUEST and os_name != "ubuntu-24.04":
            continue
        cells[f"owned ({os_name})"] = native_plan(
            "owned", os_name, result, event, workspaces, partial=partial and os_name == "macos-14"
        )
        cells[f"contracts ({os_name})"] = native_plan("contracts", os_name, result, event, workspaces)
        for stack in STACKS[os_name]:
            cells[f"stack ({os_name}, {stack})"] = stack_plan(stack, result, event)
    if title_problem:
        blocked = CellPlan(run=False, scenarios=False, gates=(), reason=title_problem, blocked=True)
        return dict.fromkeys(cells, blocked)
    return cells


def write_github_output(path: Path, result: ChangeClassification, cells: Mapping[str, CellPlan]) -> None:
    """Append the classification and the cell plan to a GitHub Actions output file.

    Parameters:
        path (Path): Existing GitHub Actions output file.
        result (ChangeClassification): Classification to publish.
        cells (Mapping[str, CellPlan]): Per check name plan to publish as one JSON line.

    Returns:
        None: The function appends workflow output.
    """
    delimiter = f"CI_PATHS_{uuid.uuid4().hex}"
    changed = "\n".join(result.paths)
    plan = {name: cell.to_output() for name, cell in cells.items()}
    with path.open("a", encoding="utf-8") as output:
        output.write(f"docs_only={str(result.docs_only).lower()}\n")
        for name, value in result.inputs.items():
            output.write(f"{name}={str(value).lower()}\n")
        output.write(f"plan={json.dumps(plan, sort_keys=True, separators=(',', ':'))}\n")
        output.write(f"changed_files<<{delimiter}\n{changed}\n{delimiter}\n")


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    """Parse command-line arguments.

    Parameters:
        argv (list[str] | None): Arguments, or `sys.argv` when omitted.

    Returns:
        argparse.Namespace: Parsed arguments.
    """
    parser = argparse.ArgumentParser(description="Plan CI cells from changed paths")
    parser.add_argument("--repo", type=Path, default=REPO_ROOT)
    parser.add_argument("--base")
    parser.add_argument("--head")
    parser.add_argument(
        "--darwin-base",
        help="Newest validated full-macOS ancestor; the partial decision judges the whole range from it",
    )
    parser.add_argument("--full", action="store_true", help="No diff to read: run every cell for real")
    parser.add_argument(
        "--darwin-partial",
        action="store_true",
        help="Ordinary main push: a path-safe diff may run the Darwin TypeScript subset (never with --full)",
    )
    parser.add_argument("--event", required=True, help="GitHub event name, e.g. pull_request or push")
    parser.add_argument("--pr-title", default="", help="Pull request title, checked as the squash subject")
    parser.add_argument("--pr-number", type=int, default=0, help="Pull request number")
    parser.add_argument("--github-output", type=Path, required=True)
    args = parser.parse_args(argv)
    if not (args.full or (args.base and args.head)):
        parser.error("--base and --head are required unless --full is given")
    if args.full and args.darwin_partial:
        parser.error("--darwin-partial reads a diff and cannot combine with --full")
    if args.darwin_partial and not args.darwin_base:
        parser.error("--darwin-partial needs --darwin-base, the validated full-macOS checkpoint")
    return args


def main(argv: list[str] | None = None) -> int:
    """Classify a diff, plan the cells and publish workflow outputs.

    Parameters:
        argv (list[str] | None): Arguments, or `sys.argv` when omitted.

    Returns:
        int: Process exit status.
    """
    args = parse_args(argv)
    problem = ""
    if args.event == EVENT_PULL_REQUEST:
        # Block the cells rather than exit non-zero: a missing title must not skip the one rule only this
        # module checks. (Any `classify` failure is separately turned red by every job.)
        problem = (
            squash_subject_problem(args.pr_title, args.pr_number)
            if args.pr_title and args.pr_number
            else "A pull_request plan needs --pr-title and --pr-number to check the squash subject."
        )
    result = full_classification() if args.full else classify(args.repo, args.base, args.head)
    if args.darwin_partial:
        # Judge the whole range since the last validated full macOS run, not just this push, so a partial
        # successor can never stand in for an unmeasured earlier change.
        cumulative = classify(args.repo, args.darwin_base, args.head)
        result = dataclasses.replace(
            result, partial_darwin_ok=result.partial_darwin_ok and cumulative.partial_darwin_ok
        )
    try:
        cells = plan_cells(result, args.event, problem, args.darwin_partial)
    except ClassificationError as e:
        # A failed `classify` turns every required check red; a plan without shards would skip real work.
        LOGGER.error(f"Failed to plan the CI cells: {e}")
        return 1
    write_github_output(args.github_output, result, cells)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
