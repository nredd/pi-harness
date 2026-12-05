"""Report JSON Lines sweep verdicts or handback checks without modifying the worktree.

References:
- https://git-scm.com/docs/git-worktree
- https://git-scm.com/docs/gitrepository-layout
- https://cli.github.com/manual/gh_pr_list
"""

from __future__ import annotations

import argparse
import errno
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import time
from collections.abc import Callable
from contextlib import ExitStack
from contextvars import ContextVar
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import NamedTuple
from urllib.parse import urlsplit

GIT_LOCATIONS = ("/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git")
BIN_DIRS = (
    Path("/usr/bin"),
    Path("/opt/homebrew/bin"),
    Path("/usr/local/bin"),
    Path("/usr/sbin"),
)
CHILD_ENV = ("HOME", "LANG", "LC_ALL", "TMPDIR")
GH_ENV = (
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_HOST",
    "GH_CONFIG_DIR",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
)
CHILD_OVERRIDES = {
    "git": {
        "GIT_NO_LAZY_FETCH": "1",
        "GIT_ALLOW_PROTOCOL": "",
        "GIT_NO_REPLACE_OBJECTS": "1",
        "GIT_TERMINAL_PROMPT": "0",
    },
    "gh": {"GH_PROMPT_DISABLED": "1"},
    "lsof": {},
}
GIT_BINARY: ContextVar[Path | None] = ContextVar("GIT_BINARY", default=None)
TIMEOUT = 30
MAX_TREE_ENTRIES = 100_000
MAX_CONTENT_BYTES = 1 << 29
QUIET_SECONDS = 3600
INCOMPLETE_SCAN_ROOT = "incomplete scan root scan"
UNKNOWN_SCOPE = "cannot establish a complete external borrower scope"
STATUS_NOT_COLLECTED = "status not collected: `git status` was not run"
INCOMPLETE_CONTENT_SCAN = "incomplete tracked content scan"
# Ignored paths a rebuild restores; any other ignored path (e.g. `.env`) keeps.
REGENERABLE_DIRS = frozenset(
    (
        b"node_modules",
        b".venv",
        b"__pycache__",
        b"dist",
        b"coverage",
        b".native-lint",
        b"prebuilt",
        b".ruff_cache",
        b".pytest_cache",
        b".ty_cache",
    )
)
REGENERABLE_PATHS = frozenset(
    (b"tests/integration/artifacts", b"coverage/summary.json")
)
REGENERABLE_FILES = re.compile(rb"\.coverage(?:\..+)?")
GITLINK = b"160000 "
SHARED_REFS = (b"refs/heads/", b"refs/remotes/", b"refs/tags/")
METADATA_NAMES = frozenset((".git", "objects", "info", "alternates", "commondir"))
GITDIR_CHILDREN = frozenset(("modules", "worktrees"))
POINTER_BYTES = 4096
ALTERNATES_BYTES = 1 << 20
SPACE = b" \t\n\r\f\v"
ALTERNATES, GITDIR, COMMONDIR, CORE_WORKTREE = (
    "alternates",
    "gitdir",
    "commondir",
    "core.worktree",
)
# Link kind -> (candidate anchors a target must not lie within, keep message).
LINK_RULES = {
    ALTERNATES: (("path", "admin", "objects"), "another checkout borrows objects via"),
    GITDIR: (
        ("path", "admin", "common"),
        "another checkout's gitdir file points into the candidate or store:",
    ),
    COMMONDIR: (
        ("path", "admin", "common"),
        "another checkout's commondir points into the candidate or store:",
    ),
    CORE_WORKTREE: (
        ("path", "admin"),
        "another checkout's core.worktree points into the candidate:",
    ),
}
CHUNK = 1 << 20
HASHES = {b"sha1": ("sha1", 40), b"sha256": ("sha256", 64)}
STAGE = re.compile(rb"(100644|100755|120000) ([a-f0-9]+) 0\t(.+)", re.DOTALL)
TREE_BLOB = re.compile(rb"(100644|100755|120000) blob ([a-f0-9]+)\t(.+)", re.DOTALL)
PR_FIELDS = "headRefName,headRepository,headRepositoryOwner,headRefOid,state,url"
OPERATIONS = (
    "rebase-apply",
    "rebase-merge",
    "sequencer",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
)
SOURCE = re.compile(
    r"^(?:[a-z+]+://)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/]([^/]+)/([^/]+?)(?:\.git)?/?$"
)
GIT_VERSION = re.compile(
    rb"git version ([0-9]{1,3})\.([0-9]{1,3})\.[0-9]+(?: \([^\r\n]+\))?\n?"
)
EOL_HEADER = re.compile(rb"i/([^ ]*) +w/([^ ]*) +attr/[^\t]*")
OID = re.compile(rb"(?:[a-f0-9]{40}|[a-f0-9]{64})")
REFLOG = re.compile(
    rb"([a-f0-9]+) ([a-f0-9]+) [^\n\0<>]+ <[^\n\0<>]*> [0-9]+ [+-][0-9]{4}(?:\t[^\n\0]*)?"
)
REPO_ENV = {
    "GIT_DIR",
    "GIT_COMMON_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_SHALLOW_FILE",
    "GIT_CONFIG",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "GIT_REPLACE_REF_BASE",
    "GIT_GRAFT_FILE",
    "GIT_QUARANTINE_PATH",
}


class KeepError(Exception):
    """A failed or unverifiable safety check."""


class Keeps(KeepError):
    """A keep whose later, independent reasons follow the first."""

    def __init__(self, first: str, later: tuple[str, ...]) -> None:
        """Record the first reason and the ones to append.

        Parameters:
            first: str, Reason reported first.
            later: tuple[str, ...], Further reasons, in order.
        Returns:
            None.
        Raises:
            None.
        """
        super().__init__(first)
        self.later = later


SCAN_ERRORS = (
    KeepError,
    OSError,
    ValueError,
    KeyError,
    TypeError,
    AttributeError,
    RuntimeError,
)


@lru_cache(maxsize=16)
def binary(locations: tuple[str, ...], label: str) -> Path:
    """Resolve an executable from explicit absolute candidate locations.

    Parameters:
        locations: tuple[str, ...], Candidate executable paths.
        label: str, Name to use in diagnostics.
    Returns:
        Path: Resolved executable
    Raises:
        KeepError: No trusted executable is available.
    """
    for location in locations:
        path = Path(location)
        if path.is_absolute() and path.is_file() and os.access(path, os.X_OK):
            return path.resolve(strict=True)
    raise KeepError(f"missing trusted executable for `{label}`")


def out(
    executable: Path,
    label: str,
    *args: str,
    tool: str = "lsof",
    data: bytes = b"",
    missing: int = 0,
    silent: bool = False,
) -> bytes:
    """Run a bounded command; diagnostics or unexpected exit codes require keeping.

    Parameters:
        executable: Path, Absolute executable path.
        label: str, Name to use in diagnostics.
        args: str, Positional command arguments.
        tool: str, Environment policy for Git, gh or lsof.
        data: bytes, Raw evidence or input bytes.
        missing: int, Additional accepted exit status.
        silent: bool, Require empty standard output.
    Returns:
        bytes: Command stdout
    Raises:
        KeepError: The command times out, fails or emits diagnostics.
    """
    path_entries = os.environ.get("PATH", "").split(os.pathsep)
    child_path = [entry for entry in path_entries if Path(entry).is_absolute()]
    allowed = CHILD_ENV + (GH_ENV if tool == "gh" else ())
    env = {key: os.environ[key] for key in allowed if key in os.environ}
    env["PATH"] = os.pathsep.join(child_path or map(str, BIN_DIRS))
    env.update(CHILD_OVERRIDES[tool])
    try:
        done = subprocess.run(
            [str(executable), *args],
            input=data,
            capture_output=True,
            check=False,
            timeout=TIMEOUT,
            env=env,
        )
    except subprocess.TimeoutExpired as exc:
        raise KeepError(f"`{label}` timed out") from exc
    if done.stderr or done.returncode not in (0, missing) or (silent and done.stdout):
        raise KeepError(
            f"`{label}` failed ({done.returncode}): {done.stderr!r}"
            + (f" {done.stdout!r}" if silent else "")
        )
    return done.stdout


def git(
    path: Path, *args: str, data: bytes = b"", missing: int = 0, silent: bool = False
) -> bytes:
    """Run local Git reads without optional writes or configured helpers.

    The fixed builtins read refs, config, worktree inventory, the raw index and the
    stash reflog; prune is dry-run only. Attribute and EOL queries do not run filters, the
    reflog is read directly, and remote get-url only resolves config. The only diff
    is a cached `diff-index` of object IDs. No status, worktree diff, textconv,
    signature checks or submodule commands run. Transport (even
    for a missing promisor object) and paging are disabled; Git never needs
    SSH, credentials or askpass. Only the explicit gh PR queries use the network.

    Parameters:
        path: Path, Candidate checkout.
        args: str, Positional command arguments.
        data: bytes, Raw evidence or input bytes.
        missing: int, Additional accepted exit status.
        silent: bool, Require empty standard output.
    Returns:
        bytes: Git stdout
    Raises:
        KeepError: Git cannot establish the requested evidence.
    """
    # The version gate makes this a boolean, not a hook command.
    return out(
        GIT_BINARY.get() or binary(GIT_LOCATIONS, "git"),
        "git " + " ".join(args[:2]),
        "--no-optional-locks",
        "--no-pager",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        "-C",
        str(path),
        *args,
        tool="git",
        data=data,
        missing=missing,
        silent=silent,
    )


def present(path: Path) -> bool:
    """Count dangling symlinks as present; only ENOENT proves absence.

    Parameters:
        path: Path, Path being checked or reported.
    Returns:
        bool: Whether the directory entry exists
    Raises:
        KeepError: Absence cannot be established.
    """
    try:
        path.lstat()
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            return False
        raise KeepError(f"cannot stat {str(path)!r}: {exc}") from exc
    return True


def inside(path: Path, root: Path) -> bool:
    """Test containment of already resolved paths.

    Parameters:
        path: Path, Path being checked or reported.
        root: Path, Resolved containment root.
    Returns:
        bool: Whether the path lies within the root
    Raises:
        None.
    """
    return path == root or root in path.parents


def config(path: Path, key: str, *opts: str) -> str:
    """Read a single effective setting, allowing Git's missing-key status.

    Parameters:
        path: Path, Path being checked or reported.
        key: str, Configuration key.
        opts: str, Additional scan or command options.
    Returns:
        str: Effective configuration value, or empty if absent
    Raises:
        KeepError: Git cannot read the value.
    """
    value = git(path, "config", *opts, "--get", key, missing=1).decode()
    return value[:-1]


def inventory(repo: Path) -> list[tuple[Path, list[bytes]]]:
    """Read NUL-delimited worktree metadata without interpreting path characters.

    Parameters:
        repo: Path, Repository owning the worktrees.
    Returns:
        list[tuple[Path, list[bytes]]]: Validated worktree paths and records
    Raises:
        KeepError: Git cannot produce a valid inventory.
    """
    # Git reports the storage format from extensions.objectFormat, defaulting to SHA-1.
    _, oid_width = object_format(repo)
    return parse_inventory(
        git(repo, "worktree", "list", "--porcelain", "-z"), oid_width
    )


def object_format(path: Path) -> tuple[str, int]:
    """Read the repository object hash algorithm and its hexadecimal width.

    Parameters:
        path: Path, Repository or checkout.
    Returns:
        tuple[str, int]: `hashlib` algorithm name and object ID width
    Raises:
        KeepError: Git cannot report the storage format.
        KeyError: The storage format is not supported.
    """
    return HASHES[git(path, "rev-parse", "--show-object-format").strip()]


def parse_inventory(data: bytes, oid_width: int) -> list[tuple[Path, list[bytes]]]:
    """Validate every record before allowing any candidate.

    Parameters:
        data: bytes, Raw evidence or input bytes.
        oid_width: int, Hexadecimal width of a storage object ID.
    Returns:
        list[tuple[Path, list[bytes]]]: Validated worktree paths and records
    Raises:
        KeepError: A record is incomplete, duplicate or malformed.
    """
    if not data.endswith(b"\0\0"):
        raise KeepError("incomplete worktree inventory")
    records = []
    seen = set()
    for record in data[:-2].split(b"\0\0"):
        location, *fields = record.split(b"\0")
        path = Path(os.fsdecode(location[9:]))
        if (
            not location.startswith(b"worktree ")
            or not path.is_absolute()
            or path in seen
        ):
            raise KeepError("invalid worktree inventory path")
        validate_fields(fields, oid_width)
        seen.add(path)
        records.append((path, fields))
    return records


def validate_fields(fields: list[bytes], oid_width: int) -> None:
    """Require documented porcelain fields in their published order.

    Parameters:
        fields: list[bytes], Porcelain fields for one record.
        oid_width: int, Hexadecimal width of a storage object ID.
    Returns:
        None.
    Raises:
        KeepError: The evidence is unsafe or incomplete.
    """
    core = fields[:1] if fields[:1] == [b"bare"] else fields[:2]
    if core != [b"bare"] and (
        len(core) != 2
        or not core[0].startswith(b"HEAD ")
        or not OID.fullmatch(core[0][5:])
        or len(core[0][5:]) != oid_width
        or not (
            core[1] == b"detached"
            or (core[1].startswith(b"branch refs/heads/") and len(core[1]) > 18)
        )
    ):
        raise KeepError("invalid worktree inventory identity")
    if any(byte in core[-1] for byte in (b"\n", b"\r", b"\0")):
        raise KeepError("invalid worktree inventory ref-name separator")
    try:
        core[-1].decode("utf-8")
    except UnicodeDecodeError as exc:
        raise KeepError("invalid worktree inventory branch encoding") from exc
    tags = [field.partition(b" ")[0] for field in fields[len(core) :]]
    if tags not in ([], [b"locked"], [b"prunable"], [b"locked", b"prunable"]):
        raise KeepError("unknown or duplicate worktree inventory field")


def check_admin(
    repo: Path, common: Path, records: list[tuple[Path, list[bytes]]]
) -> None:
    """Keep globally when pruning could orphan an admin dir or Git reports prune output.

    Parameters:
        repo: Path, Repository owning the worktrees.
        common: Path, Common Git metadata directory.
        records: list[tuple[Path, list[bytes]]], Original worktree inventory.
    Returns:
        None.
    Raises:
        KeepError: The evidence is unsafe or incomplete.
    """
    for path, fields in records:
        if any(
            field == b"prunable" or field.startswith(b"prunable ") for field in fields
        ):
            raise KeepError(f"Git reports {str(path)!r} prunable")
    root = common / "worktrees"
    if present(root):
        for admin in sorted(root.iterdir()):
            gitdir = os.fsdecode((admin / "gitdir").read_bytes().rstrip(b"\n"))
            if not gitdir:
                raise KeepError(f"admin dir {str(admin)!r} has an empty gitdir")
            dotgit = admin / gitdir
            target = dotgit.read_bytes().rstrip(b"\n")
            if (
                not target.startswith(b"gitdir: ")
                or (dotgit.parent / os.fsdecode(target[8:])).resolve()
                != admin.resolve()
            ):
                raise KeepError(f"admin dir {str(admin)!r} has no matching `.git` file")
    git(repo, "worktree", "prune", "--dry-run", "--verbose", silent=True)


@dataclass
class Processes:
    """Process working directories, read once per scan and shared by every candidate.

    Deliberately mutable: `resolved` fills `cwds` on first use, so a scan whose
    candidates all keep earlier never runs `lsof`, and one outcome serves them all.
    """

    lsof: Path
    cwds: list[Path] | KeepError | None = None

    def resolved(self) -> list[Path]:
        """Snapshot the working directories on first use, then reuse the outcome.

        Parameters:
            None.
        Returns:
            list[Path]: Resolved working directories of visible processes
        Raises:
            KeepError: The snapshot is unusable, now and for every later candidate.
        """
        if self.cwds is None:
            try:
                self.cwds = snapshot(self.lsof)
            except SCAN_ERRORS as exc:
                self.cwds = exc if isinstance(exc, KeepError) else KeepError(str(exc))
        if isinstance(self.cwds, KeepError):
            raise self.cwds
        return self.cwds


def snapshot(lsof: Path) -> list[Path]:
    """Read every visible process's working directory with one `lsof` call.

    Parameters:
        lsof: Path, Absolute process snapshot command.
    Returns:
        list[Path]: Resolved working directories
    Raises:
        KeepError: `lsof` fails or reports no working directory at all.
    """
    cwd_fields = out(lsof, "lsof cwd", "-d", "cwd", "-F0n").split(b"\0")
    cwd_paths = [
        field[1:]
        for item in cwd_fields
        if (field := item.lstrip(b"\n")).startswith(b"n/")
    ]
    if not cwd_paths:
        raise KeepError("no process cwd evidence")
    return [Path(os.fsdecode(cwd)).resolve() for cwd in cwd_paths]


def check_activity(
    path: Path, admin: Path, holds: set[Path], now: float, processes: Processes
) -> None:
    """Hold known owned work, active process cwd paths and recently touched worktrees.

    Parameters:
        path: Path, Candidate checkout.
        admin: Path, Candidate metadata directory.
        holds: set[Path], Known ownership and retention holds.
        now: float, Scan start time in epoch seconds.
        processes: Processes, Scan-wide process working directories.
    Returns:
        None.
    Raises:
        KeepError: The evidence is unsafe or incomplete.
    """
    if path in holds:
        raise KeepError("recorded owner or retained task-created directory")
    if inside(Path.cwd().resolve(), path):
        raise KeepError("current directory is inside worktree")
    if any(inside(cwd, path) for cwd in processes.resolved()):
        raise KeepError("a process has its cwd inside")
    for marker in (path, admin / "HEAD", admin / "index", admin / "logs" / "HEAD"):
        if present(marker) and marker.stat().st_mtime >= now - QUIET_SECONDS:
            raise KeepError("recent activity (less than one hour of quiet)")


def gitlinks(path: Path) -> list[Path]:
    """Locate gitlinks even if the superproject config ignores submodule status.

    Parameters:
        path: Path, Path being checked or reported.
    Returns:
        list[Path].
    Raises:
        KeepError: The evidence is unsafe or incomplete.
    """
    return [where for where, _ in gitlink_entries(path)]


def gitlink_entries(path: Path) -> list[tuple[Path, bytes]]:
    """Locate gitlinks with the commit each one records.

    Parameters:
        path: Path, Checkout whose index is read.
    Returns:
        list[tuple[Path, bytes]]: Gitlink path and recorded commit ID
    Raises:
        KeepError: The evidence is unsafe or incomplete.
    """
    entries = []
    for record in git(path, "ls-files", "--stage", "-z").split(b"\0"):
        if record.startswith(GITLINK):
            meta, name = record.split(b"\t", 1)
            entries.append((path / os.fsdecode(name), meta.split(b" ")[1]))
    return entries


def check_status(path: Path, admin: Path) -> None:
    """Collect index and untracked-path evidence without refreshing tracked files.

    Parameters:
        path: Path, Path being checked or reported.
        admin: Path, Candidate metadata directory.
    Returns:
        None.
    Raises:
        KeepError: The evidence is unsafe or incomplete.
    """
    check_tree(path, check_submodules(path, admin))


def check_tree(path: Path, skip: frozenset[Path]) -> None:
    """Hold unless the tree is clean apart from regenerable ignored paths.

    Parameters:
        path: Path, Resolved checkout or proven submodule worktree.
        skip: frozenset[Path], Proven submodule roots the nested walk must not enter.
    Returns:
        None.
    Raises:
        KeepError: The evidence is unsafe or incomplete.
    """
    # Omit status: attributes or driver configuration can change after any preflight.
    loose, ignored = untracked(path)
    regenerable = [entry for entry in ignored if regenerable_entry(entry)]
    skip = skip.union(
        path / os.fsdecode(entry[:-1]) for entry in regenerable if entry[-1:] == b"/"
    )
    check_nested(path, skip)
    blocked = [entry for entry in ignored if entry not in regenerable]
    if loose or blocked:
        listed = b"".join(entry + b"\0" for entry in [*loose, *blocked])
        raise KeepError(f"untracked or ignored paths: {listed!r}")
    check_staged(path)
    # ls-files --eol classifies raw index blobs and worktree bytes; it does not convert them.
    check_eol(git(path, "ls-files", "--eol", "-z"))
    flags = [
        entry
        for entry in git(path, "ls-files", "-v", "-z").split(b"\0")
        if entry[:1].islower() or entry[:2] == b"S "
    ]
    if flags:
        raise KeepError(f"index flags hide paths: {flags!r}")
    for key in ("core.sparseCheckout", "core.ignoreStat"):
        if config(path, key, "--type=bool") == "true":
            raise KeepError(f"`{key}` is enabled")
    if config(path, "core.filemode", "--type=bool") == "false":
        raise KeepError(
            "`core.filemode` is disabled; executable-bit changes may be hidden"
        )
    check_content(path)


def untracked(path: Path) -> tuple[list[bytes], list[bytes]]:
    """List untracked paths that no ignore rule covers, and those one does.

    A directory that is entirely ignored is listed once, with a trailing slash. Git
    also lists a directory that merely holds ignored paths, followed by those paths,
    so a directory entry with an entry below it is a container and is dropped. Every
    ignored path is still reported, so an ignore rule can never hide one from the
    allowlist check.

    Parameters:
        path: Path, Checkout to list.
    Returns:
        tuple[list[bytes], list[bytes]]: Unignored entries and ignored entries
    Raises:
        KeepError: Git cannot list the paths.
    """
    loose = git(path, "ls-files", "--others", "--exclude-standard", "-z")
    listing = ("ls-files", "--others", "--ignored", "--exclude-standard", "--directory")
    ordered = sorted(entry for entry in git(path, *listing, "-z").split(b"\0") if entry)
    ignored = [
        entry
        for entry, after in zip(ordered, [*ordered[1:], b""])
        if not (entry[-1:] == b"/" and after.startswith(entry))
    ]
    return [entry for entry in loose.split(b"\0") if entry], ignored


def regenerable_entry(entry: bytes) -> bool:
    """Tell whether an ignored listing entry is a path a rebuild restores.

    A collapsed directory matches by its name or exact path. A file matches by exact
    path or a coverage data name, and nothing else does, so `.env` always keeps. Git
    lists a symlink without a slash, so a directory symlink never matches a directory
    name. The contents of a matched directory are not inspected: Git reports it only
    when wholly ignored.

    Parameters:
        entry: bytes, Ignored path relative to the checkout, slash-terminated for a directory.
    Returns:
        bool: Whether the entry is on the regenerable allowlist
    Raises:
        None.
    """
    if entry[-1:] == b"/":
        name = entry[:-1]
        return name in REGENERABLE_PATHS or name.rpartition(b"/")[2] in REGENERABLE_DIRS
    return (
        entry in REGENERABLE_PATHS
        or REGENERABLE_FILES.fullmatch(entry.rpartition(b"/")[2]) is not None
    )


def check_submodules(path: Path, admin: Path) -> frozenset[Path]:
    """Prove every gitlink holds no unpublished work, instead of keeping on sight.

    An uninitialized gitlink is an empty directory with no retained store and
    needs nothing. An initialized one must pass `check_submodule`, and no other
    store may remain below `modules`, so a deinitialized submodule keeps.

    Parameters:
        path: Path, Candidate checkout.
        admin: Path, Candidate metadata directory.
    Returns:
        frozenset[Path]: Roots of the initialized submodules that passed
    Raises:
        KeepError: A gitlink or retained store cannot be proven safe.
    """
    roots = set()
    stores = set()
    for sub, oid in gitlink_entries(path):
        if present(sub / ".git"):
            stores.add(check_submodule(sub, oid, admin))
            roots.add(sub)
        elif present(sub) and (
            sub.is_symlink() or not sub.is_dir() or any(sub.iterdir())
        ):
            raise KeepError(f"gitlink path holds files but no repository: {str(sub)!r}")
    modules = admin / "modules"
    if present(modules):
        retained = [store for store in module_stores(modules) if store not in stores]
        if retained:
            raise KeepError(f"retained submodule gitdir: {retained!r}")
    return frozenset(roots)


def module_stores(modules: Path) -> list[Path]:
    """Find the submodule repositories kept below an admin dir, without following links.

    Parameters:
        modules: Path, The admin dir's `modules` directory.
    Returns:
        list[Path]: Resolved repository directories
    Raises:
        KeepError: A symlink hides part of the tree, or the walk is too large.
        OSError: A directory cannot be read.
    """
    found = []
    entries = 0
    for directory, dirs, names in os.walk(modules, onerror=fail):
        current = Path(directory)
        entries += len(dirs) + len(names)
        if entries > MAX_TREE_ENTRIES:
            raise KeepError("incomplete submodule store scan")
        if any((current / name).is_symlink() for name in dirs):
            raise symlinked(current)
        if "HEAD" in names and "objects" in dirs:
            found.append(current.resolve())
            # Keep looking for a second store hidden below this one.
            dirs[:] = [name for name in dirs if name != "objects"]
    return found


def check_submodule(sub: Path, oid: bytes, admin: Path) -> Path:
    """Prove one initialized submodule holds nothing a removal would lose.

    Its store must live below the candidate's admin dir, be the checkout's own
    repository (its own common directory) and borrow no objects. Its `HEAD` must
    equal the gitlink commit, no local branch or detached `HEAD` commit may lie
    outside its remotes (tags excluded), its `HEAD` reflog may name no commit outside
    every ref, it may hold no unfinished operation, no ref outside heads, remotes and
    tags (a stash included), no nested submodule, linked worktree, graft or shallow
    file, and its worktree must be clean by the same raw checks as the candidate's,
    with no conversion attributes or configuration.

    Parameters:
        sub: Path, Submodule worktree below the resolved candidate.
        oid: bytes, Commit the superproject records for it.
        admin: Path, Candidate metadata directory.
    Returns:
        Path: Resolved store directory
    Raises:
        KeepError: Any proof fails or cannot be established.
    """
    if (sub / ".git").is_dir():
        raise KeepError(f"submodule gitdir is embedded in its worktree: {str(sub)!r}")
    store = pointer(sub / ".git", b"gitdir: ", "gitdir file")
    if not inside(store, admin / "modules"):
        raise KeepError(f"submodule gitdir is outside the candidate: {str(sub)!r}")
    # Without a repository of its own, Git would resolve `sub` to the superproject. A
    # store that is a linked worktree of another gitdir keeps its objects, alternates
    # and refs in the common directory, which every check below would miss.
    reported = git(
        sub,
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--absolute-git-dir",
        "--git-common-dir",
    ).split(b"\n")
    paths = [Path(os.fsdecode(line)).resolve() for line in reported[:3]]
    if len(reported) != 4 or paths != [sub.resolve(), store, store]:
        raise KeepError(f"submodule checkout is not its own repository: {str(sub)!r}")
    if present(store / "modules") or gitlinks(sub):
        raise KeepError(f"nested submodule: {str(sub)!r}")
    if present(store / "worktrees"):
        raise KeepError(f"submodule has linked worktrees: {str(sub)!r}")
    if present(store / "info" / "grafts") or present(store / "shallow"):
        raise KeepError(f"submodule history is grafted or shallow: {str(sub)!r}")
    if present(store / "objects" / "info" / "alternates"):
        raise KeepError(f"submodule borrows objects via alternates: {str(sub)!r}")
    if git(sub, "rev-parse", "--verify", "HEAD").strip() != oid:
        raise KeepError(f"submodule HEAD differs from its gitlink: {str(sub)!r}")
    # `HEAD` too: a detached commit recorded as the gitlink may exist only here.
    ahead = git(sub, "rev-list", "--count", "HEAD", "--branches", "--not", "--remotes")
    if ahead != b"0\n":
        raise KeepError(
            f"submodule has local commits outside its remotes: {str(sub)!r}"
        )
    # Tags stay out of the count above (a fork's upstream tags are not on its remote
    # branches), but any other namespace, a stash included, lives only in this store.
    refs = git(sub, "for-each-ref", "--format=%(refname)").split(b"\n")
    other = [ref for ref in refs if ref and not ref.startswith(SHARED_REFS)]
    if other:
        raise KeepError(f"submodule has refs beyond branches and tags: {other!r}")
    check_operations(store)
    check_reflog(sub, store, object_format(sub)[1])
    check_tree(sub, frozenset())
    check_conversion(sub)
    return store


def check_content(path: Path, head: str | None = None) -> None:
    """Compare raw tracked bytes and modes against the index or the named commit tree.

    Object IDs are computed in process from unfollowed directory descriptors,
    `lstat`, `readlink` and raw reads, so no clean filter, textconv or stat cache
    (`core.trustctime`) is consulted. Unmerged, gitlink or unexpected entries
    and entries exceeding time or byte budgets are not verified.

    Parameters:
        path: Path, Resolved candidate checkout.
        head: str | None, Pinned commit for handback, or `None` for the sweep.
    Returns:
        None.
    Raises:
        KeepError: An entry is unsupported, changed during the scan, exceeds the
            content scan budget, or its raw content or mode differs.
        OSError: A tracked entry cannot be read.
    """
    algorithm, width = object_format(path)
    if head is None:
        source, pattern = "index", STAGE
        data = git(path, "ls-files", "--stage", "-z")
    else:
        source, pattern = "handed-back HEAD", TREE_BLOB
        data = git(path, "ls-tree", "-r", "-z", head, "--")
    records = data.split(b"\0")
    if records[-1]:
        raise KeepError(f"incomplete {source} inventory")
    remaining = MAX_CONTENT_BYTES
    deadline = time.monotonic() + TIMEOUT
    for index, record in enumerate(records[:-1], start=1):
        # blob() checks the deadline only around reads, so this top check still
        # bounds the work an unsupported early return or STAGE mismatch would skip.
        if index > MAX_TREE_ENTRIES or time.monotonic() > deadline:
            raise KeepError(INCOMPLETE_CONTENT_SCAN)
        if record.startswith(GITLINK):
            # Proven by `check_submodules`; no worktree file backs the entry.
            continue
        match = pattern.fullmatch(record)
        if match is None or len(match[2]) != width:
            raise KeepError(f"unsupported {source} entry: {record!r}")
        mode, oid, remaining = blob(
            path, match[3], algorithm, remaining=remaining, deadline=deadline
        )
        if (mode, oid) != (match[1], match[2].decode()):
            raise KeepError(
                f"tracked content or mode differs from {source}: {match[3]!r}"
            )
        # The last entry has no next iteration; its EOF read or final revalidation
        # may have crossed the deadline after the last in-blob clock check.
        if time.monotonic() > deadline:
            raise KeepError(INCOMPLETE_CONTENT_SCAN)


def entry_mode(info: os.stat_result) -> bytes:
    """Map a stat result to the index mode Git would record for it.

    Parameters:
        info: os.stat_result, Unfollowed or open-file stat result.
    Returns:
        bytes: Git mode, or `unsupported` for any other file type
    Raises:
        None.
    """
    if stat.S_ISLNK(info.st_mode):
        return b"120000"
    if stat.S_ISREG(info.st_mode):
        return b"100755" if info.st_mode & stat.S_IXUSR else b"100644"
    return b"unsupported"


def identity(info: os.stat_result) -> tuple[int, int]:
    """Return the device and inode that name one filesystem object.

    Parameters:
        info: os.stat_result, Stat result.
    Returns:
        tuple[int, int]: Device and inode
    Raises:
        None.
    """
    return info.st_dev, info.st_ino


def blob(
    root: Path,
    name: bytes,
    algorithm: str,
    *,
    remaining: int,
    deadline: float,
) -> tuple[bytes, str, int]:
    """Hash one worktree entry as a Git blob through unfollowed parent descriptors.

    Every parent component is opened with `O_DIRECTORY | O_NOFOLLOW` relative
    to the previous one and the leaf is read relative to the last. After hashing,
    each component must still name the descriptor that was walked.

    Parameters:
        root: Path, Resolved candidate checkout.
        name: bytes, Index path relative to the checkout.
        algorithm: str, Repository object hash algorithm.
        remaining: int, Remaining tracked byte budget across the scan.
        deadline: float, Monotonic scan deadline in seconds.
    Returns:
        tuple[bytes, str, int]: Git mode, raw blob object ID and remaining byte budget
    Raises:
        KeepError: A component is unsafe, the entry changed while hashed, or the
            content scan budget is exceeded.
        OSError: The entry cannot be read without following a symlink.
    """
    *parents, leaf = name.split(b"/")
    if any(part in (b"", b".", b"..") for part in (*parents, leaf)):
        raise KeepError(f"unsupported index path: {name!r}")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with ExitStack() as stack:
        root_fd = os.open(root, flags)
        stack.callback(os.close, root_fd)
        walked = [(bytes(root), -1, root_fd)]
        try:
            for part in parents:
                parent_fd = walked[-1][2]
                descriptor = os.open(part, flags, dir_fd=parent_fd)
                stack.callback(os.close, descriptor)
                walked.append((part, parent_fd, descriptor))
        except OSError as exc:
            raise KeepError(
                f"cannot open tracked parent without following links: {name!r}: {exc}"
            ) from exc
        result = leaf_blob(
            walked[-1][2], leaf, algorithm, remaining=remaining, deadline=deadline
        )
        for part, parent, descriptor in reversed(walked):
            current = os.stat(
                part, dir_fd=None if parent < 0 else parent, follow_symlinks=False
            )
            if identity(current) != identity(os.fstat(descriptor)):
                raise KeepError(f"tracked parent changed during hash: {name!r}")
        return result


def leaf_blob(
    directory: int,
    leaf: bytes,
    algorithm: str,
    *,
    remaining: int,
    deadline: float,
) -> tuple[bytes, str, int]:
    """Hash one entry relative to a verified directory descriptor.

    Parameters:
        directory: int, Descriptor of the entry's walked parent.
        leaf: bytes, Final path component.
        algorithm: str, Repository object hash algorithm.
        remaining: int, Remaining tracked byte budget across the scan.
        deadline: float, Monotonic scan deadline in seconds.
    Returns:
        tuple[bytes, str, int]: Git mode, raw blob object ID and remaining byte budget
    Raises:
        KeepError: The opened entry is not regular, changed while hashed, or
            exceeds the content scan budget.
        OSError: The entry cannot be read without following a symlink.
    """
    initial = os.stat(leaf, dir_fd=directory, follow_symlinks=False)
    mode = entry_mode(initial)
    if mode == b"120000":
        link = os.readlink(leaf, dir_fd=directory)
        if len(link) > remaining or time.monotonic() > deadline:
            raise KeepError(INCOMPLETE_CONTENT_SCAN)
        digest = hashlib.new(algorithm, b"blob %d\0%s" % (len(link), link)).hexdigest()
        current = os.stat(leaf, dir_fd=directory, follow_symlinks=False)
        if stamp(initial) != stamp(current):
            raise KeepError(f"tracked entry changed during hash: {leaf!r}")
        return mode, digest, remaining - len(link)
    if mode == b"unsupported":
        return mode, "", remaining
    # Never block on a FIFO or follow a symlink swapped in after the stat.
    descriptor = os.open(
        leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory
    )
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode):
            raise KeepError(f"tracked entry is not a regular file: {leaf!r}")
        if before.st_size > remaining or time.monotonic() > deadline:
            raise KeepError(INCOMPLETE_CONTENT_SCAN)
        digest = hashlib.new(algorithm, b"blob %d\0" % before.st_size)
        size = 0
        while chunk := os.read(descriptor, CHUNK):
            size += len(chunk)
            if size > remaining or time.monotonic() > deadline:
                raise KeepError(INCOMPLETE_CONTENT_SCAN)
            digest.update(chunk)
        after = os.fstat(descriptor)
        result = digest.hexdigest()
        current = os.stat(leaf, dir_fd=directory, follow_symlinks=False)
        if (
            size != before.st_size
            or stamp(before) != stamp(after)
            or stamp(before) != stamp(current)
        ):
            raise KeepError(f"tracked entry changed during hash: {leaf!r}")
        return entry_mode(before), result, remaining - size
    finally:
        os.close(descriptor)


def stamp(info: os.stat_result) -> tuple[int, ...]:
    """Return the fields that change when an open file is rewritten.

    Parameters:
        info: os.stat_result, Open-file stat result.
    Returns:
        tuple[int, ...]: Device, inode, mode, size, mtime and ctime in nanoseconds
    Raises:
        None.
    """
    return (
        *identity(info),
        info.st_mode,
        info.st_size,
        info.st_mtime_ns,
        info.st_ctime_ns,
    )


def check_untracked(path: Path) -> None:
    """Report any other path, ignored or not; handback allows no regenerable paths.

    Parameters:
        path: Path, Candidate checkout.
    Returns:
        None.
    Raises:
        KeepError: Git reports other paths or cannot list them.
    """
    found = git(path, "ls-files", "--others", "-z")
    if found:
        raise KeepError(f"untracked or ignored paths: {found!r}")


def check_staged(path: Path, head: str = "HEAD") -> None:
    """Hold if any index entry, including intent-to-add, differs from HEAD.

    The plumbing cached comparison reads only tree and index object IDs; it never
    reads worktree files or blob content, so no filter, textconv or external diff runs.

    Parameters:
        path: Path, Candidate checkout.
        head: str, Commit to compare with the index.
    Returns:
        None.
    Raises:
        KeepError: The index differs from HEAD or Git cannot compare them.
    """
    if git(
        path,
        "diff-index",
        "--cached",
        "--name-only",
        "--ignore-submodules=none",
        "-z",
        head,
        "--",
    ):
        raise KeepError("staged changes: index differs from HEAD")


def check_eol(data: bytes) -> None:
    """Hold if raw index and worktree line-ending classifications differ.

    Parameters:
        data: bytes, NUL-delimited Git line-ending inventory.
    Returns:
        None.
    Raises:
        KeepError: A record is malformed or its classifications disagree.
    """
    records = data.split(b"\0")
    if records[-1]:
        raise KeepError("incomplete line-ending inventory")
    for record in records[:-1]:
        header, _, name = record.partition(b"\t")
        match = EOL_HEADER.fullmatch(header)
        if match is None or not name:
            raise KeepError("malformed line-ending inventory")
        if match[1] != match[2]:
            raise KeepError(f"index and worktree line endings differ: {name!r}")


def check_nested(path: Path, skip: frozenset[Path] = frozenset()) -> None:
    """Bound a no-symlink walk independently of Git's status traversal.

    Parameters:
        path: Path, Path being checked or reported.
        skip: frozenset[Path], Proven submodule roots and regenerable ignored directories.
    Returns:
        None.
    Raises:
        KeepError: The evidence is unsafe or incomplete.
    """
    pending = [path]
    entries = 0
    deadline = time.monotonic() + TIMEOUT
    while pending:
        directory = pending.pop()
        with os.scandir(directory) as children:
            for entry in children:
                entries += 1
                if entries > MAX_TREE_ENTRIES or time.monotonic() > deadline:
                    raise KeepError("incomplete nested repository scan")
                if directory != path and entry.name.lower() == ".git":
                    raise KeepError(f"nested Git metadata: {entry.path!r}")
                if (
                    entry.name.lower() != ".git"
                    and entry.is_dir(follow_symlinks=False)
                    and Path(entry.path) not in skip
                ):
                    pending.append(Path(entry.path))


def check_borrowed(
    path: Path,
    admin: Path,
    common: Path,
    records: list[tuple[Path, list[bytes]]],
    borrower_gitdirs: tuple[Path, ...] = (),
) -> None:
    """Inspect registered checkouts and module stores for paths into the candidate.

    Parameters:
        path: Path, Candidate checkout.
        admin: Path, Candidate metadata directory.
        common: Path, Common Git metadata directory.
        records: list[tuple[Path, list[bytes]]], Original worktree inventory.
        borrower_gitdirs: tuple[Path, ...], External metadata roots from a closed fixture scope.
    Returns:
        None.
    Raises:
        KeepError: The evidence is unsafe or incomplete.
    """
    roots = [common, common / "worktrees", *borrower_gitdirs]
    others = [
        other
        for other, fields in records
        if b"bare" not in fields and other.resolve() != path
    ]
    seen = set()
    while others:
        other = others.pop().resolve(strict=True)
        if inside(other, path):
            raise KeepError(f"another checkout is inside the candidate: {str(other)!r}")
        if other in seen:
            continue
        seen.add(other)
        other_admin = Path(
            os.fsdecode(git(other, "rev-parse", "--absolute-git-dir").rstrip(b"\n"))
        ).resolve(strict=True)
        if inside(other_admin, admin) or inside(other_admin, path):
            raise KeepError(f"another checkout uses gitdir {str(other_admin)!r}")
        roots.append(other_admin)
        others.extend(
            submodule for submodule in gitlinks(other) if present(submodule / ".git")
        )

    check_stores(path, admin, roots)


def fail(error: OSError) -> None:
    """Never interpret an incomplete filesystem walk as proof.

    Parameters:
        error: OSError, Directory traversal failure.
    Returns:
        None.
    Raises:
        OSError: The original filesystem error.
    """
    raise error


def symlinked(current: Path) -> KeepError:
    """Build the keep for symlinked Git metadata, which no walk can verify.

    Parameters:
        current: Path, Directory holding the symlink.
    Returns:
        KeepError: The error to raise
    Raises:
        None.
    """
    return KeepError(f"cannot verify symlinked Git metadata under {str(current)!r}")


def read_small(location: Path, limit: int) -> bytes:
    """Read a small regular file without blocking on a FIFO or following a symlink.

    Parameters:
        location: Path, File to read.
        limit: int, Largest accepted size in bytes.
    Returns:
        bytes: File contents
    Raises:
        KeepError: The entry is not a regular file or exceeds the limit.
        OSError: The file cannot be read.
    """
    if not stat.S_ISREG(location.lstat().st_mode):
        raise KeepError(f"not a regular file: {str(location)!r}")
    descriptor = os.open(location, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise KeepError(f"not a regular file: {str(location)!r}")
        data = os.read(descriptor, limit + 1)
    finally:
        os.close(descriptor)
    if len(data) > limit:
        raise KeepError(f"oversized Git metadata file: {str(location)!r}")
    return data


def alternates(location: Path) -> list[Path]:
    """Resolve the object directories an alternates file names.

    Relative entries resolve against the object directory. An entry ending in a
    carriage return is also tried without it, since Git does not strip it.

    Parameters:
        location: Path, `objects/info/alternates` file.
    Returns:
        list[Path]: Resolved alternate object directories
    Raises:
        KeepError: An entry uses quoting this guard does not interpret.
        OSError: The file cannot be read.
    """
    targets = []
    for line in read_small(location, ALTERNATES_BYTES).split(b"\n"):
        if not line or line.startswith(b"#"):
            continue
        if line.startswith(b'"'):
            raise KeepError(f"unsupported alternates entry in {str(location)!r}")
        for variant in dict.fromkeys((line, line.rstrip(b"\r"))):
            targets.append((location.parent.parent / os.fsdecode(variant)).resolve())
    return targets


def declared_worktree(cwd: Path, gitdir: Path) -> str:
    """Read `core.worktree` as Git sees it for that repository, following includes.

    Running against the gitdir itself lets conditional includes (`gitdir:`,
    `onbranch:`) evaluate for the repository being scanned, not the caller.

    Parameters:
        cwd: Path, Directory to run Git from.
        gitdir: Path, Metadata directory of the scanned repository.
    Returns:
        str: Effective value, or empty if unset
    Raises:
        KeepError: Git cannot read the repository's configuration.
    """
    value = git(
        cwd,
        f"--git-dir={gitdir}",
        "config",
        "--includes",
        "--get",
        CORE_WORKTREE,
        missing=1,
    ).decode()
    return value[:-1]


def check_stores(path: Path, admin: Path, roots: list[Path]) -> None:
    """Verify the known Git metadata roots, without following filesystem aliases.

    Parameters:
        path: Path, Path being checked or reported.
        admin: Path, Candidate metadata directory.
        roots: list[Path], Metadata roots to scan.
    Returns:
        None.
    Raises:
        KeepError: The evidence is unsafe or incomplete.
    """
    for root in dict.fromkeys(roots):
        for directory, dirs, names in os.walk(root, onerror=fail):
            current = Path(directory)
            # Only Git metadata directories are relevant below a recognized gitdir.
            if current.name == "objects":
                dirs[:] = [name for name in dirs if name == "info"]
            elif "HEAD" in names:
                dirs[:] = [name for name in dirs if name in {"objects", "modules"}]
            if any((current / name).is_symlink() for name in dirs):
                raise symlinked(current)
            if {"objects", "HEAD", "config"}.issubset(
                set(dirs) | set(names)
            ) and inside(current.resolve(), admin):
                target = config(
                    path, "core.worktree", "--file", str(current / "config")
                )
                if target and not inside((current / target).resolve(), path):
                    raise KeepError(f"another checkout uses gitdir {str(current)!r}")
            location = current / "alternates"
            if (
                current.parts[-2:] == ("objects", "info")
                and "alternates" in names
                and not inside(current.resolve(), admin)
            ):
                for target_path in alternates(location):
                    if inside(target_path, admin) or inside(target_path, path):
                        raise KeepError(
                            f"{LINK_RULES[ALTERNATES][1]} {str(location)!r}"
                        )


class Link(NamedTuple):
    """One Git link found in the declared scan roots."""

    kind: str
    where: Path
    target: Path
    error: str = ""


@dataclass
class Scope:
    """Declared scan roots and the one-time outcome of their walk."""

    roots: list[Path]
    links: list[Link] | KeepError | None = None
    unusable: KeepError | None = None


def pointer(location: Path, prefix: bytes, label: str) -> Path:
    """Resolve a one-line Git path pointer written relative to its own directory.

    Git strips all trailing whitespace, including a carriage return.

    Parameters:
        location: Path, File holding the pointer.
        prefix: bytes, Required leading text, empty if the file is a bare path.
        label: str, Name to use in diagnostics.
    Returns:
        Path: Resolved target
    Raises:
        KeepError: The pointer is not a regular file, or is oversized, empty or malformed.
        OSError: The file cannot be read.
    """
    line = read_small(location, POINTER_BYTES).rstrip(SPACE)
    value = line[len(prefix) :]
    if b"\n" in line or not line.startswith(prefix) or not value:
        raise KeepError(f"unparseable {label} {str(location)!r}")
    return (location.parent / os.fsdecode(value)).resolve()


def identity_of(path: Path) -> tuple[int, int] | None:
    """Name a filesystem object by device and inode, so spelling and case cannot differ.

    Parameters:
        path: Path, Path to stat, following symlinks.
    Returns:
        tuple[int, int] | None: Identity, or None if the path does not exist
    Raises:
        KeepError: Existence cannot be established.
    """
    try:
        return identity(path.stat())
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError as exc:
        raise KeepError(f"cannot stat {str(path)!r}: {exc}") from exc


def lineage(path: Path) -> set[tuple[int, int]]:
    """Identify a path and each existing ancestor.

    Parameters:
        path: Path, Resolved path.
    Returns:
        set[tuple[int, int]]: Identities of the path and its ancestors
    Raises:
        KeepError: Existence cannot be established.
    """
    found = set()
    for part in (path, *path.parents):
        known = identity_of(part)
        if known is not None:
            found.add(known)
    return found


def scan_links(
    roots: list[Path], registered: set[tuple[int, int]], store: Path, cwd: Path
) -> list[Link]:
    """Collect every Git link into another repository inside the declared scan roots.

    Walks without following symlinks. Registered checkouts are walked like any
    other directory (an untracked clone nested in one is a borrower candidate); only
    each one's own `.git` pointer and the common directory are skipped, since the other
    borrower checks cover them. Below a recognized gitdir only `modules` and
    `worktrees` are descended and its alternates are read directly; a directory
    merely named `objects` elsewhere is walked. Links recorded are alternates,
    `gitdir:` files, `commondir` files and `core.worktree` as Git evaluates it for
    that repository. Symlinked metadata names, non-regular pointer files, unreadable
    directories, unparseable pointers and a walk over the entry or time budget keep.
    Nothing outside the roots is read.

    Parameters:
        roots: list[Path], Resolved declared scan roots.
        registered: set[tuple[int, int]], Identities of registered checkouts.
        store: Path, Common Git metadata directory.
        cwd: Path, Working directory for config reads.
    Returns:
        list[Link]: Links found
    Raises:
        KeepError: The scan cannot be completed or a link cannot be interpreted.
        OSError: A directory cannot be read.
    """
    links = []
    stored = identity_of(store)
    entries = 0
    deadline = time.monotonic() + TIMEOUT
    for root in dict.fromkeys(roots):
        if stored in lineage(root):
            raise KeepError(f"scan root is inside the repository store: {str(root)!r}")
        for directory, dirs, names in os.walk(root, onerror=fail):
            current = Path(directory)
            entries += len(dirs) + len(names)
            if entries > MAX_TREE_ENTRIES or time.monotonic() > deadline:
                raise KeepError(INCOMPLETE_SCAN_ROOT)
            dirs[:] = [name for name in dirs if identity_of(current / name) != stored]
            gitdir = "HEAD" in names and "objects" in dirs
            watched = METADATA_NAMES | (GITDIR_CHILDREN if gitdir else frozenset())
            if any(
                (current / name).is_symlink()
                for name in watched.intersection(dirs + names)
            ):
                raise symlinked(current)
            if ".git" in names and identity_of(current) not in registered:
                where = current / ".git"
                links.append(
                    Link(GITDIR, where, pointer(where, b"gitdir: ", "gitdir file"))
                )
            if "commondir" in names:
                where = current / "commondir"
                links.append(
                    Link(COMMONDIR, where, pointer(where, b"", "commondir file"))
                )
            if gitdir:
                dirs[:] = [name for name in dirs if name in GITDIR_CHILDREN]
                links.extend(gitdir_links(current, cwd))
    return links


def gitdir_links(gitdir: Path, cwd: Path) -> list[Link]:
    """List the alternates and `core.worktree` link of one recognized gitdir.

    Parameters:
        gitdir: Path, Metadata directory holding `HEAD` and `objects`.
        cwd: Path, Working directory for config reads.
    Returns:
        list[Link]: Links the repository declares
    Raises:
        KeepError: A link cannot be interpreted.
        OSError: A file cannot be read.
    """
    links = []
    info = gitdir / "objects" / "info"
    if info.is_symlink():
        raise symlinked(gitdir / "objects")
    location = info / "alternates"
    if present(location):
        links.extend(
            Link(ALTERNATES, location, target) for target in alternates(location)
        )
    try:
        value = declared_worktree(cwd, gitdir)
    except SCAN_ERRORS as exc:
        links.append(Link(CORE_WORKTREE, gitdir, gitdir, str(exc)))
    else:
        if value:
            links.append(Link(CORE_WORKTREE, gitdir, (gitdir / value).resolve()))
    return links


def check_scanned(path: Path, admin: Path, common: Path, links: list[Link]) -> None:
    """Keep for a borrower or recorded Git config-read error, prioritizing borrowers.

    Targets are compared to the candidate, its metadata and the store by device
    and inode of the target and its ancestors, so a differently cased spelling on a
    case-insensitive filesystem still matches. The repository's own submodule
    stores below `modules` are not the candidate's and are exempt.

    Parameters:
        path: Path, Candidate checkout.
        admin: Path, Candidate metadata directory.
        common: Path, Common Git metadata directory.
        links: list[Link], Links from `scan_links`.
    Returns:
        None.
    Raises:
        KeepError: A scanned repository borrows from the candidate or its store,
            or no borrower was found and a Git config read failed.
    """
    anchors = {
        "path": identity_of(path),
        "admin": identity_of(admin),
        "common": identity_of(common),
        "objects": identity_of(common / "objects"),
    }
    modules = identity_of(common / "modules")
    errors = []
    for link in links:
        if link.error:
            errors.append(link.error)
            continue
        names, message = LINK_RULES[link.kind]
        reached = lineage(link.target)
        hit = {name for name in names if anchors[name] in reached}
        own_module = hit == {"common"} and modules in reached
        if hit and not own_module:
            raise KeepError(f"{message} {str(link.where)!r}")
    if errors:
        raise KeepError(errors[0])


def check_history(path: Path, admin: Path, oid_width: int) -> None:
    """Protect worktree-local refs, operations, reflog-only commits and raw filtered files.

    `refs/stash` is repo-wide, so `check_stash` owns it; removing a worktree cannot lose it.

    Parameters:
        path: Path, Path being checked or reported.
        admin: Path, Candidate metadata directory.
        oid_width: int, Hexadecimal object ID width in this repository.
    Returns:
        None.
    Raises:
        KeepError: The evidence is unsafe or incomplete.
    """
    local_refs = git(
        path,
        "for-each-ref",
        "--format=%(refname)",
        "refs/worktree",
        "refs/bisect",
        "refs/rewritten",
    )
    if local_refs:
        raise KeepError(f"worktree-local refs: {local_refs!r}")
    check_operations(admin)
    check_reflog(path, admin, oid_width)
    check_conversion(path)


def check_operations(gitdir: Path) -> None:
    """Hold if an unfinished operation keeps state only in the metadata directory.

    Parameters:
        gitdir: Path, Metadata directory of a checkout or submodule.
    Returns:
        None.
    Raises:
        KeepError: A marker is present, or its absence cannot be established.
    """
    for name in OPERATIONS:
        if present(gitdir / name):
            raise KeepError(f"in-progress operation `{name}`")


def check_reflog(path: Path, gitdir: Path, oid_width: int) -> None:
    """Hold if the `HEAD` reflog names a commit no ref reaches, which a removal would lose.

    Parameters:
        path: Path, Checkout or submodule worktree.
        gitdir: Path, Its metadata directory, holding `logs/HEAD`.
        oid_width: int, Hexadecimal object ID width in this repository.
    Returns:
        None.
    Raises:
        KeepError: The log is unreadable or names a commit outside every ref.
        OSError: The log cannot be read.
    """
    reflog = reflog_oids((gitdir / "logs" / "HEAD").read_bytes(), oid_width)
    missing = sorted(reflog.difference(git(path, "rev-list", "--all").splitlines()))
    if missing:
        raise KeepError(f"HEAD reflog commits outside refs: {missing!r}")


def check_stash(path: Path, branch: str, notes: list[str]) -> None:
    """Keep only for a stash that names the branch; report the repo-wide count.

    A stash is shared by every worktree and survives removing one, so an unrelated
    stash proves nothing about the candidate. Git names a stash `On <branch>: ...`
    or `WIP on <branch>: ...` in its reflog subject; the colon ends the branch name.

    Parameters:
        path: Path, Candidate checkout.
        branch: str, Checked-out branch name.
        notes: list[str], Receives the repo-wide stash count when there are stashes.
    Returns:
        None.
    Raises:
        KeepError: A stash names the branch, or the stash reflog is unreadable.
    """
    if not git(path, "for-each-ref", "--format=%(refname)", "refs/stash"):
        return
    log = git(
        path,
        "log",
        "-z",
        "--walk-reflogs",
        "--no-show-signature",
        "--no-textconv",
        "--format=%gs",
        "refs/stash",
    )
    subjects = [subject for subject in log.split(b"\0") if subject]
    if not subjects:
        raise KeepError("`refs/stash` has no readable reflog")
    notes.append(f"repo-wide stash entries: {len(subjects)}")
    named = [
        subject
        for prefix in (f"On {branch}:".encode(), f"WIP on {branch}:".encode())
        for subject in subjects
        if subject.startswith(prefix)
    ]
    if named:
        raise KeepError(f"stash names branch `{branch}`: {named!r}")


def check_conversion(path: Path) -> None:
    """Hold on attributes or configuration that can make raw and filtered bytes differ.

    Parameters:
        path: Path, Checkout whose tracked paths are scanned.
    Returns:
        None.
    Raises:
        KeepError: A filter or conversion setting applies, or Git cannot be read.
    """
    attrs = git(
        path, "check-attr", "-z", "--stdin", "-a", data=git(path, "ls-files", "-z")
    )
    check_attributes(attrs)
    if git(
        path, "config", "--null", "--get", "core.autocrlf", missing=1
    ).lower() not in (b"", b"false\0"):
        raise KeepError("conversion config: core.autocrlf")
    for key in ("core.eol", "core.safecrlf"):
        if git(path, "config", "--null", "--get", key, missing=1):
            raise KeepError(f"conversion config: {key}")


def reflog_oids(data: bytes, oid_width: int) -> set[bytes]:
    """Read both old and new object IDs without Git dropping malformed records.

    Parameters:
        data: bytes, Raw evidence or input bytes.
        oid_width: int, Hexadecimal object ID width in this repository.
    Returns:
        set[bytes]: Nonzero old and new object IDs
    Raises:
        KeepError: The log is incomplete or malformed.
    """
    if not data:
        raise KeepError("empty HEAD reflog")
    if not data.endswith(b"\n"):
        raise KeepError("incomplete HEAD reflog")
    try:
        data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise KeepError("non-UTF-8 HEAD reflog") from exc
    oids = set()
    for record in data[:-1].split(b"\n"):
        match = REFLOG.fullmatch(record)
        if match is None:
            raise KeepError("malformed HEAD reflog record")
        for oid in match.groups():
            if len(oid) != oid_width:
                raise KeepError("malformed HEAD reflog OID")
            if oid.strip(b"0"):
                oids.add(oid)
    if not oids:
        raise KeepError("no HEAD reflog commit evidence")
    return oids


def check_attributes(attrs: bytes) -> None:
    """Reject invalid NUL-delimited attribute records or any filter attribute.

    Parameters:
        attrs: bytes, NUL-delimited attribute triples.
    Returns:
        None.
    Raises:
        KeepError: The evidence is unsafe or incomplete.
    """
    fields = attrs.split(b"\0")
    if fields[-1] or (len(fields) - 1) % 3:
        raise KeepError("malformed attribute scan")
    filters = zip(fields[0:-1:3], fields[1::3], fields[2::3])
    filtered = [(name, value) for name, attr, value in filters if attr == b"filter"]
    if filtered:
        raise KeepError(f"filter attributes on tracked paths: {filtered!r}")
    conversions = {b"text", b"eol", b"crlf", b"ident", b"working-tree-encoding"}
    if any(attr in conversions for attr in fields[1::3]):
        raise KeepError("built-in conversion attributes on tracked paths")


def check_upstream(path: Path, branch: str) -> str:
    """Compare HEAD with the already-fetched upstream ref; never contact the remote.

    Only local config, refs and the local commit walk are read, so no transport,
    `core.sshCommand`, credential helper or askpass can run. The result is local
    graph evidence: the fetched ref may be stale, a shallow boundary can hide
    ancestry and a graft can make containment look true.

    Parameters:
        path: Path, Candidate checkout.
        branch: str, Checked-out branch name.
    Returns:
        str: Local graph evidence, either containment or commits outside the ref
    Raises:
        KeepError: The local upstream evidence is unavailable.
    """
    try:
        remote = config(path, f"branch.{branch}.remote")
        merge = config(path, f"branch.{branch}.merge")
        if not remote or remote == "." or not merge.startswith("refs/heads/"):
            raise KeepError("no configured remote upstream")
        upstream = (
            git(path, "rev-parse", "--symbolic-full-name", "@{upstream}")
            .decode()
            .rstrip("\n")
        )
    except UnicodeDecodeError as exc:
        raise KeepError("non-UTF-8 upstream config or ref") from exc
    if not upstream.startswith("refs/remotes/"):
        raise KeepError(f"upstream is not a remote-tracking ref: {upstream!r}")
    if git(path, "rev-list", "--end-of-options", f"{upstream}..HEAD"):
        return f"local graph: HEAD has commits outside fetched `{upstream}`"
    return f"local graph: fetched `{upstream}` contains HEAD"


def check_remote(path: Path, branch: str, base: str, gh: Path) -> str:
    """Require exact merged PR identity without probing the upstream transport.

    Parameters:
        path: Path, Path being checked or reported.
        branch: str, Checked-out branch name.
        base: str, GitHub repository to query.
        gh: Path, Absolute GitHub evidence command.
    Returns:
        str: Description of remote proof
    Raises:
        KeepError: Remote evidence cannot establish eligibility.
    """
    prs = json.loads(
        out(
            gh,
            "gh pr list",
            "pr",
            "list",
            "--repo",
            base,
            "--state",
            "all",
            "--head",
            branch,
            "--limit",
            "100",
            "--json",
            "number,state",
            tool="gh",
        )
    )
    if (
        not isinstance(prs, list)
        or len(prs) >= 100
        or any(pr["state"] not in {"OPEN", "CLOSED", "MERGED"} for pr in prs)
    ):
        raise KeepError("PR list is incomplete or invalid")
    if any(pr["state"] == "OPEN" for pr in prs):
        raise KeepError("open PR")
    if not prs:
        try:
            fetched = check_upstream(path, branch)
        except KeepError as exc:
            raise KeepError(
                f"no PR; live upstream not checked; local upstream unavailable: {exc}"
            ) from exc
        raise KeepError(f"no PR; live upstream not checked; {fetched}")
    merged = [pr["number"] for pr in prs if pr["state"] == "MERGED"]
    if len(merged) != 1:
        raise KeepError("no unique merged PR")
    number = merged[0]
    if type(number) is not int or number <= 0:
        raise KeepError("invalid PR number")
    info = json.loads(
        out(
            gh,
            "gh pr view",
            "pr",
            "view",
            str(number),
            "--repo",
            base,
            "--json",
            PR_FIELDS,
            tool="gh",
        )
    )
    remote = (
        config(path, f"branch.{branch}.pushRemote")
        or config(path, "remote.pushDefault")
        or config(path, f"branch.{branch}.remote")
        or "origin"
    )
    url = (
        git(path, "remote", "get-url", "--push", "--all", "--", remote)
        .decode()
        .rstrip("\n")
    )
    source = SOURCE.fullmatch(url) if "\n" not in url else None
    host = (
        base.partition("/")[0]
        if base.count("/") == 2
        else os.environ.get("GH_HOST", "github.com")
    )
    head = git(path, "rev-parse", "--verify", "HEAD").strip()
    actual = (
        info["state"],
        info["headRefName"],
        info["headRepositoryOwner"]["login"],
        info["headRepository"]["name"],
        info["headRefOid"],
    )
    if (
        not source
        or not OID.fullmatch(head)
        or source[1].lower() != host.lower()
        or actual != ("MERGED", branch, source[2], source[3], head.decode())
    ):
        raise KeepError("PR identity mismatch (state, branch, source or HEAD)")
    parsed = urlsplit(info["url"])
    if parsed.scheme not in ("http", "https") or parsed.hostname != source[1].lower():
        raise KeepError("PR URL host mismatch")
    return f"merged PR #{number} matches HEAD"


def declared_roots(roots: list[Path]) -> list[Path]:
    """Resolve operator-declared scan roots; each must be an existing directory.

    Parameters:
        roots: list[Path], Roots as given on the command line.
    Returns:
        list[Path]: Resolved roots
    Raises:
        KeepError: A root is not a directory.
        OSError: A root does not exist.
    """
    resolved = [root.resolve(strict=True) for root in roots]
    for root in resolved:
        if not root.is_dir():
            raise KeepError(f"scan root is not a directory: {str(root)!r}")
    return resolved


def collect_links(
    scope: Scope, repo: Path, records: list[tuple[Path, list[bytes]]], common: Path
) -> None:
    """Walk the declared roots once, so every candidate shares one outcome.

    Parameters:
        scope: Scope, Declared roots; receives `links` (the links or the keep).
        repo: Path, Repository owning the worktrees.
        records: list[tuple[Path, list[bytes]]], Registered worktree inventory.
        common: Path, Common Git metadata directory.
    Returns:
        None.
    Raises:
        None.
    """
    if not scope.roots or scope.links is not None:
        return
    try:
        registered = set()
        for path, _ in records:
            known = identity_of(path)
            if known is not None:
                registered.add(known)
        scope.links = scan_links(scope.roots, registered, common, repo)
    except SCAN_ERRORS as exc:
        scope.links = exc if isinstance(exc, KeepError) else KeepError(str(exc))


def check_declared(path: Path, admin: Path, common: Path, scope: Scope) -> None:
    """Keep if the declared roots miss the repository or candidate, or hold a borrower.

    Parameters:
        path: Path, Candidate checkout.
        admin: Path, Candidate metadata directory.
        common: Path, Common Git metadata directory.
        scope: Scope, Declared roots and the one-time scan outcome.
    Returns:
        None.
    Raises:
        KeepError: The roots do not cover them, the scan failed, or a borrower exists.
    """
    if isinstance(scope.links, KeepError):
        raise scope.links
    for label, location in (("repository", common), ("candidate", path)):
        if not any(inside(location, root) for root in scope.roots):
            raise KeepError(f"{label} is outside the declared scan root")
    if scope.links is None:
        raise KeepError(INCOMPLETE_SCAN_ROOT)
    check_scanned(path, admin, common, scope.links)


def attempt(failures: list[str], check: Callable[[], str | None]) -> str | None:
    """Run one independent check, recording its keep reason instead of stopping.

    Parameters:
        failures: list[str], Keep reasons so far, in order.
        check: Callable[[], str | None], Check to run.
    Returns:
        str | None: The check's result, or None if it kept
    Raises:
        None.
    """
    try:
        return check()
    except SCAN_ERRORS as exc:
        failures.append(str(exc))
        return None


def assess(
    path: Path,
    common: Path,
    records: list[tuple[Path, list[bytes]]],
    opts: argparse.Namespace,
    now: float,
    *,
    scope: Scope | None = None,
    notes: list[str],
) -> str:
    """Run every per-worktree check and report every reason that blocks the candidate.

    Only the checks that find the branch, metadata directory and `HEAD` can stop the
    others; after them each check runs and each failure is one reason.

    Parameters:
        path: Path, Candidate checkout.
        common: Path, Common Git metadata directory.
        records: list[tuple[Path, list[bytes]]], Original worktree inventory.
        opts: argparse.Namespace, Additional scan or command options.
        now: float, Scan start time in epoch seconds.
        scope: Scope | None, Declared scan roots.
        notes: list[str], Receives non-blocking facts about the candidate.
    Returns:
        str: Description of remote proof
    Raises:
        Keeps: One or more predicates failed; later reasons follow the first.
        KeepError: A predicate needed to run the others failed.
    """
    branch_ref = git(path, "symbolic-ref", "--quiet", "HEAD", missing=1).rstrip(b"\n")
    if not branch_ref.startswith(b"refs/heads/"):
        raise KeepError("detached HEAD")
    branch = branch_ref[len(b"refs/heads/") :].decode("utf-8")
    admin = Path(
        os.fsdecode(git(path, "rev-parse", "--absolute-git-dir").rstrip(b"\n"))
    ).resolve(strict=True)
    if admin.parent != common / "worktrees":
        raise KeepError("not a linked worktree of this repository")
    head = git(path, "rev-parse", "--verify", "HEAD")
    failures: list[str] = []

    def unchanged() -> None:
        """Keep if the inventory or `HEAD` moved while the remote proof ran.

        Parameters:
            None.
        Returns:
            None.
        Raises:
            KeepError: The inventory or `HEAD` differs from the one assessed.
        """
        if inventory(opts.repo) != records or head != git(
            path, "rev-parse", "--verify", "HEAD"
        ):
            raise KeepError("worktree inventory or HEAD changed during remote proof")

    reason = attempt(
        failures, lambda: check_remote(path, branch, opts.base_repo, opts.gh)
    )
    attempt(failures, unchanged)
    attempt(failures, lambda: check_admin(opts.repo, common, records))
    borrowers = opts.borrower_gitdirs or ()
    attempt(failures, lambda: check_borrowed(path, admin, common, records, borrowers))
    attempt(
        failures,
        lambda: check_activity(path, admin, opts.hold, now, opts.processes),
    )
    attempt(failures, lambda: check_stash(path, branch, notes))
    attempt(failures, lambda: check_history(path, admin, len(head.strip())))
    attempt(failures, lambda: check_status(path, admin))
    if not failures and opts.borrower_gitdirs is None:
        failures.append(STATUS_NOT_COLLECTED)
    if scope is not None and scope.roots:
        # An extra keep-reason detector only: it follows every existing reason, and a
        # clean walk proves nothing, so the unknown-scope reason stays on every verdict.
        attempt(failures, lambda: check_declared(path, admin, common, scope))
    if failures:
        raise Keeps(failures[0], tuple(failures[1:]))
    return reason or ""


def verdict(
    path: Path,
    decision: str,
    reason: str,
    *,
    scope_known: bool,
    later: tuple[str, ...] = (),
    notes: tuple[str, ...] = (),
) -> None:
    """Write one machine-readable verdict, escaping unusual path characters.

    Parameters:
        path: Path, Path being checked or reported.
        decision: str, Internal classification, never a deletion authorization.
        reason: str, Explanation of the result.
        scope_known: bool, Whether the caller supplied a closed borrower scope.
        later: tuple[str, ...], Further reasons reported after the first.
        notes: tuple[str, ...], Non-blocking facts, reported only when there are any.
    Returns:
        None.
    Raises:
        OSError: The output stream cannot be written.
    """
    if decision == "eligible":
        reason = STATUS_NOT_COLLECTED
    reasons = [] if scope_known else [UNKNOWN_SCOPE]
    reasons = list(dict.fromkeys((*reasons, reason, *later)))
    record: dict[str, object] = {
        "worktree": str(path),
        "verdict": "keep",
        "reasons": reasons,
    }
    if notes:
        record["notes"] = list(notes)
    sys.stdout.write(json.dumps(record) + "\n")


def open_scope(roots: list[Path]) -> Scope:
    """Resolve the declared roots; an unusable one becomes a keep, not a failed run.

    Parameters:
        roots: list[Path], Roots as given on the command line.
    Returns:
        Scope: The roots, or the unusable-root keep that every verdict will carry
    Raises:
        None.
    """
    try:
        return Scope(declared_roots(roots))
    except SCAN_ERRORS as exc:
        unusable = KeepError(f"unusable scan root: {exc}")
        return Scope(list(roots), unusable, unusable)


def keep(
    path: Path,
    exc: Exception,
    scope: Scope,
    *,
    scope_known: bool,
    notes: tuple[str, ...] = (),
) -> None:
    """Report a keep, appending reasons that follow the first.

    Parameters:
        path: Path, Path being reported.
        exc: Exception, The first failed check.
        scope: Scope, Declared scan roots.
        scope_known: bool, Whether the caller supplied a closed borrower scope.
        notes: tuple[str, ...], Non-blocking facts to report with the verdict.
    Returns:
        None.
    Raises:
        OSError: The output stream cannot be written.
    """
    later = getattr(exc, "later", ())
    if scope.unusable is not None:
        later = (*later, str(scope.unusable))
    verdict(path, "keep", str(exc), scope_known=scope_known, later=later, notes=notes)


def check_handback(repo: Path, path: Path, head: str) -> dict[str, str | None]:
    """Collect independent handback checks for one registered checkout and commit.

    Parameters:
        repo: Path, Repository owning the worktree.
        path: Path, Exact registered checkout path.
        head: str, Full object ID supplied by the caller.
    Returns:
        dict[str, str | None]: Each check's refusal reason, or `None` for a match.
    Raises:
        KeepError: The target or its HEAD cannot be bound to the handback.
        OSError: The checkout path cannot be resolved.
    """
    if not OID.fullmatch(os.fsencode(head)):
        raise KeepError("handback requires a full lowercase commit object ID")
    if path.absolute() != path.resolve(strict=True) or not any(
        registered == path.absolute() and fields[0] != b"bare"
        for registered, fields in inventory(repo)
    ):
        raise KeepError("no matching exact registered worktree")
    path = path.absolute()
    dotgit = path / ".git"
    if dotgit.is_symlink():
        raise KeepError("symlinked worktree Git metadata")
    if git(path, "rev-parse", "--show-toplevel") != os.fsencode(path) + b"\n" or git(
        path, "rev-parse", "--path-format=absolute", "--git-common-dir"
    ) != git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"):
        raise KeepError("registered worktree does not bind to this repository")
    admin = dotgit
    if dotgit.is_file():
        admin = pointer(dotgit, b"gitdir: ", "gitdir file")
        if pointer(admin / "gitdir", b"", "worktree backlink") != dotgit:
            raise KeepError("worktree Git metadata backlink does not match")
    expected = head.encode() + b"\n"
    if git(path, "rev-parse", "--verify", "HEAD^{commit}") != expected:
        raise KeepError("HEAD does not match the handed-back commit")
    checks = {}
    for name, check in (
        ("staged", lambda: check_staged(path, head)),
        ("untracked", lambda: check_untracked(path)),
        ("tracked", lambda: check_tracked(path, admin, head)),
    ):
        try:
            check()
        except SCAN_ERRORS as exc:
            checks[name] = str(exc)
        else:
            checks[name] = None
    if git(path, "rev-parse", "--verify", "HEAD^{commit}") != expected:
        raise KeepError("HEAD changed during the handback check")
    return checks


def check_tracked(path: Path, admin: Path, head: str) -> None:
    """Prove gitlinks as the sweep does, then compare tracked content with `head`.

    Parameters:
        path: Path, Registered checkout.
        admin: Path, Its metadata directory.
        head: str, Full commit object ID supplied by the caller.
    Returns:
        None.
    Raises:
        KeepError: A submodule or tracked entry cannot be proven unchanged.
        OSError: A tracked entry cannot be read.
    """
    check_submodules(path, admin)
    check_content(path, head)


def report_handback(opts: argparse.Namespace, checks: dict[str, str | None]) -> int:
    """Write a handback receipt, not a sweep or cleanup authorization.

    Parameters:
        opts: argparse.Namespace, Handback path and commit.
        checks: dict[str, str | None], Individual outcomes or a prerequisite refusal.
    Returns:
        int: Zero only when every check succeeded.
    Raises:
        OSError: The output stream cannot be written.
    """
    verified = all(reason is None for reason in checks.values())
    sys.stdout.write(
        json.dumps(
            {
                "worktree": str(opts.worktree),
                "head": opts.handback_head,
                "handback": "verified" if verified else "incomplete",
                "checks": checks,
            }
        )
        + "\n"
    )
    return 0 if verified else 1


def parse_args() -> argparse.Namespace:
    """Build the command-line parser and parse the arguments.

    Parameters:
        None.
    Returns:
        argparse.Namespace: Options
    Raises:
        SystemExit: Invalid CLI arguments.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", type=Path)
    parser.add_argument(
        "base_repo",
        help="owner/repo or host/owner/repo for GitHub (unused in handback mode)",
    )
    parser.add_argument(
        "--worktree", type=Path, help="evaluate only this exact registered path"
    )
    parser.add_argument(
        "--hold",
        type=Path,
        action="append",
        default=[],
        help="exact worktree with a known owner or retained task-created directory; repeatable",
    )
    parser.add_argument(
        "--scan-root",
        type=Path,
        action="append",
        default=[],
        dest="scan_roots",
        help="directory walked for additional borrower keep reasons; proves nothing, "
        "and `eligible` stays unreachable until a sound closure mechanism lands "
        "(#1536); repeatable, absent by default",
    )
    parser.add_argument(
        "--handback-head",
        help="verify one registered --worktree against this full commit ID without sweep checks",
    )
    opts = parser.parse_args()
    if opts.handback_head is not None and opts.worktree is None:
        parser.error("--handback-head requires --worktree")
    return opts


def configure_git(override: str | None) -> None:
    """Verify the hardened Git prerequisites and select the executable.

    Parameters:
        override: str | None, Absolute fixture override for Git.
    Returns:
        None.
    Raises:
        KeepError: Repository overrides or an unsupported Git are present.
    """
    overrides = sorted(REPO_ENV.intersection(os.environ))
    if overrides:
        raise KeepError(f"unexpected Git repository overrides: {', '.join(overrides)}")
    executable = binary(GIT_LOCATIONS if override is None else (override,), "git")
    version = GIT_VERSION.fullmatch(
        out(executable, "git --version", "--version", tool="git")
    )
    if version is None or (int(version[1]), int(version[2])) < (2, 36):
        raise KeepError("git too old to neutralize fsmonitor safely")
    GIT_BINARY.set(executable)


def main(
    *,
    git_binary: str | None = None,
    gh_binary: str | None = None,
    lsof_binary: str | None = None,
    borrower_gitdirs: tuple[Path, ...] | None = None,
) -> int:
    """Report scoped or repository-wide decisions; exit nonzero if inventory is unavailable.

    Parameters:
        git_binary: str | None, Absolute fixture override for Git.
        gh_binary: str | None, Absolute fixture adapter for GitHub.
        lsof_binary: str | None, Absolute fixture adapter for process evidence.
        borrower_gitdirs: tuple[Path, ...] | None, External metadata roots from a closed fixture scope.
    Returns:
        int: Exit status
    Raises:
        SystemExit: Invalid CLI arguments.
    """
    opts = parse_args()
    opts.borrower_gitdirs = borrower_gitdirs
    scope_known = borrower_gitdirs is not None
    try:
        configure_git(git_binary)
        if opts.handback_head is not None:
            return report_handback(
                opts, check_handback(opts.repo, opts.worktree, opts.handback_head)
            )
        opts.gh = binary(
            tuple(str(path / "gh") for path in BIN_DIRS)
            if gh_binary is None
            else (gh_binary,),
            "gh",
        )
        opts.processes = Processes(
            binary(
                tuple(str(path / "lsof") for path in BIN_DIRS)
                if lsof_binary is None
                else (lsof_binary,),
                "lsof",
            )
        )
        records = inventory(opts.repo)
        common = (
            opts.repo
            / os.fsdecode(git(opts.repo, "rev-parse", "--git-common-dir").rstrip(b"\n"))
        ).resolve(strict=True)
        opts.hold = {path.resolve() for path in opts.hold}
        selected = opts.worktree.resolve() if opts.worktree is not None else None
    except SCAN_ERRORS as exc:
        if opts.handback_head is not None:
            return report_handback(opts, {"prerequisite": str(exc)})
        verdict(
            opts.worktree or opts.repo,
            "keep",
            f"cannot read inventory: {exc}",
            scope_known=scope_known,
        )
        return 1
    scope = open_scope(opts.scan_roots)
    global_hold = None
    try:
        check_admin(opts.repo, common, records)
    except SCAN_ERRORS as exc:
        global_hold = f"cannot verify prune safety: {exc}"
    collect_links(scope, opts.repo, records, common)
    now = time.time()
    matched = False
    for index, (path, fields) in enumerate(records):
        notes: list[str] = []
        try:
            if selected is not None and path.resolve() != selected:
                continue
            matched = True
            if index == 0 or b"bare" in fields:
                raise KeepError("main or bare checkout")
            if any(
                field == b"locked" or field.startswith(b"locked ") for field in fields
            ):
                raise KeepError("locked")
            if global_hold is not None:
                raise KeepError(global_hold)
            reason = assess(
                path.resolve(strict=True),
                common,
                records,
                opts,
                now,
                scope=scope,
                notes=notes,
            )
        except SCAN_ERRORS as exc:
            keep(path, exc, scope, scope_known=scope_known, notes=tuple(notes))
        else:
            verdict(
                path, "eligible", reason, scope_known=scope_known, notes=tuple(notes)
            )
    if not matched:
        verdict(
            opts.worktree or opts.repo,
            "keep",
            "no matching registered worktree",
            scope_known=scope_known,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
