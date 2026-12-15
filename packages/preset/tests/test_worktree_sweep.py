"""Exercise the shipped sweep verdict command against disposable Git repositories.

References:
- https://git-scm.com/docs/git-worktree
- https://cli.github.com/manual/gh_pr_view
"""

from __future__ import annotations

import ast
import json
import os
import runpy
import shutil
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from shlex import quote
from textwrap import dedent
from typing import Any, NamedTuple, cast
from unittest.mock import Mock

import pytest

GIT_IDENTITY = [
    "-c",
    "user.name=h",
    "-c",
    "user.email=h@h",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "init.defaultBranch=main",
]


def git_env() -> dict[str, str]:
    """Return the caller's environment without any inherited `GIT_*` and without user/system config.

    A hook or a parent git exports `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_WORK_TREE` and friends; inherited,
    they would point every fixture command at THAT repository instead of `cwd`.

    Returns:
        dict[str, str]: child environment for `git`.
    """
    scrubbed = {name: value for name, value in os.environ.items() if not name.startswith("GIT_")}
    return scrubbed | {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}


GUARD = Path(__file__).resolve().parents[1] / "skills/ship-issue/sweep_guard.py"
BASE = "owner/project"
GUARD_MODULE = runpy.run_path(str(GUARD))
GIT = GUARD_MODULE["binary"](GUARD_MODULE["GIT_LOCATIONS"], "git")
TIMEOUT = 45
Hook = Callable[..., Any]


class Worktrees(NamedTuple):
    """Real Git paths plus external evidence provided by fixture adapters."""

    repo: Path
    path: Path
    admin: Path
    bin: Path
    pr: dict[str, object]


def git(path: Path, *args: str) -> bytes:
    """Run real Git with disposable identity and no inherited repository.

    Parameters:
        path: Path, Directory to run Git in.
        args: str, Git arguments.
    Returns:
        bytes: Combined stdout and stderr.
    Raises:
        subprocess.CalledProcessError: Git failed.
        subprocess.TimeoutExpired: Git exceeded the fixture timeout.
    """
    return subprocess.check_output(
        [str(GIT), *GIT_IDENTITY, "-C", str(path), *args],
        env=git_env(),
        timeout=TIMEOUT,
        stderr=subprocess.STDOUT,
    )


def init(path: Path) -> None:
    """Create a repository with a tracked file and an ignored path.

    Parameters:
        path: Path, New fixture repository root.
    Returns:
        None.
    Raises:
        OSError: The fixture paths could not be created.
        subprocess.SubprocessError: Git setup failed.
    """
    path.mkdir()
    git(path, "init", "--template=")
    (path / "tracked").write_text("saved\n")
    (path / ".gitignore").write_text("/ignored\n")
    git(path, "add", ".")
    git(path, "commit", "-m", "Base")


def adapter(path: Path, name: str, body: str) -> None:
    """Install a disposable non-Git evidence provider.

    Parameters:
        path: Path, Directory for the executable.
        name: str, Executable name.
        body: str, Python source after the shebang.
    Returns:
        None.
    Raises:
        OSError: The adapter could not be written or made executable.
    """
    cmd = path / name
    cmd.write_text(f"#!{sys.executable}\n" + dedent(body))
    cmd.chmod(0o755)


@pytest.fixture
def wt(tmp_path: Path) -> Worktrees:
    """Create a linked worktree with a strict GH CLI adapter and a process snapshot.

    Parameters:
        tmp_path: Path, Disposable fixture root.
    Returns:
        Worktrees: Paths and merged PR evidence.
    Raises:
        OSError: A fixture file could not be prepared.
        subprocess.SubprocessError: Git setup failed.
    """
    repo = tmp_path / "repo"
    init(repo)
    git(repo, "remote", "add", "origin", "git@github.com:source/project.git")
    path = tmp_path / "linked worktree"
    git(repo, "worktree", "add", "-b", "merged", str(path))
    admin = Path(os.fsdecode(git(path, "rev-parse", "--absolute-git-dir").strip()))
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    adapter(
        bin_dir,
        "gh",
        """
        import json
        import os
        import sys
        from pathlib import Path

        evidence = json.loads(Path(__file__).with_name("evidence.json").read_text())
        base = evidence["SWEEP_BASE"]
        args = sys.argv[1:]
        list_args = ["pr", "list", "--repo", base, "--state", "all", "--head", "merged",
                     "--limit", "100", "--json", "number,state"]
        view_fields = "headRefName,headRepository,headRepositoryOwner,headRefOid,state,url"
        if args == list_args:
            print(evidence["SWEEP_LIST"])
        elif args == ["pr", "view", "123", "--repo", base, "--json", view_fields]:
            if recovery := evidence.get("SWEEP_WRITE_DURING_VIEW"):
                target = Path(recovery)
                target.write_text("recovery")
                os.utime(target.parent, (1, 1))
            if locked := evidence.get("SWEEP_LOCK_DURING_VIEW"):
                Path(locked).write_text("locked during remote proof")
            print(evidence["SWEEP_PR"])
        else:
            sys.exit(f"unexpected arguments: {args!r}")
        sys.stderr.write(evidence.get("SWEEP_WARNING", ""))
        """,
    )
    adapter(
        bin_dir,
        "lsof",
        """
        import json
        import os
        import sys
        from pathlib import Path

        evidence = json.loads(Path(__file__).with_name("evidence.json").read_text())
        sys.stdout.buffer.write(b"p123\\0\\nn" + os.fsencode(evidence["SWEEP_CWD"]) + b"\\0\\n")
        """,
    )
    return Worktrees(
        repo,
        path,
        admin,
        bin_dir,
        {
            "state": "MERGED",
            "headRefName": "merged",
            "headRepositoryOwner": {"login": "source"},
            "headRepository": {"name": "project"},
            "headRefOid": git(path, "rev-parse", "HEAD").decode().strip(),
            "url": "https://github.com/owner/project/pull/123",
        },
    )


def quiet(wt: Worktrees) -> None:
    """Set activity markers far outside the quiet period without sleeping.

    Parameters:
        wt: Worktrees, Candidate checkout and metadata.
    Returns:
        None.
    Raises:
        OSError: A fixture timestamp could not be changed.
    """
    for path in (wt.path, wt.admin / "index", wt.admin / "HEAD", wt.admin / "logs/HEAD"):
        if path.exists():
            os.utime(path, (1, 1))


def adapter_evidence(wt: Worktrees, base: str) -> dict[str, str]:
    """Return the explicit evidence used by the disposable gh and lsof adapters."""
    return {
        "SWEEP_BASE": base,
        "SWEEP_LIST": '[{"number": 123, "state": "MERGED"}]',
        "SWEEP_PR": json.dumps(wt.pr),
        "SWEEP_CWD": str(wt.repo),
    }


def run(
    wt: Worktrees,
    *args: str,
    all_paths: bool = False,
    cwd: Path | None = None,
    base: str = BASE,
    variables: dict[str, str] | None = None,
    borrower_gitdirs: tuple[Path, ...] | None = None,
    inventory_suffix: bytes = b"",
) -> tuple[int, list[dict[str, object]]]:
    """Run with evidence adapters; expose the future assessment seam only with explicit scope.

    Parameters:
        wt: Worktrees, Checkout and evidence fixture.
        args: str, Extra CLI arguments.
        all_paths: bool, Scan all registered paths instead of just the candidate.
        cwd: Path | None, Override the process working directory.
        base: str, Base GitHub repository identity.
        variables: dict[str, str] | None, Explicit fixture controls.
        borrower_gitdirs: tuple[Path, ...] | None, Closed scope for internal assessment only.
        inventory_suffix: bytes, Optional corruption appended to the inventory record.
    Returns:
        tuple[int, list[dict[str, object]]]: Exit status and decoded verdict records.
    Raises:
        subprocess.TimeoutExpired: The guard exceeded the fixture timeout.
        AssertionError: The child wrote unexpected diagnostics.
        json.JSONDecodeError: A record is not JSON.
    """
    env = {key: value for key, value in git_env().items() if not key.startswith("SWEEP_")}
    env.pop("GH_HOST", None)
    env |= {"PATH": f"{wt.bin}{os.pathsep}{env['PATH']}"} | (variables or {})
    evidence = adapter_evidence(wt, base) | {
        key: env[key]
        for key in (
            "SWEEP_CWD",
            "SWEEP_LIST",
            "SWEEP_WARNING",
            "SWEEP_WRITE_DURING_VIEW",
            "SWEEP_LOCK_DURING_VIEW",
        )
        if key in env
    }
    (wt.bin / "evidence.json").write_text(json.dumps(evidence))
    if borrower_gitdirs is not None:
        env["SWEEP_SCOPE"] = json.dumps(list(map(str, borrower_gitdirs)))
    if inventory_suffix:
        env["SWEEP_INVENTORY_SUFFIX"] = inventory_suffix.hex()
    scope = [] if all_paths else ["--worktree", str(wt.path)]
    done = subprocess.run(
        [
            sys.executable,
            "-c",
            "import json, os, runpy, subprocess, sys; from pathlib import Path; "
            "source, git, gh, lsof = sys.argv[1:5]; sys.argv[1:5] = []; "
            "scope = os.getenv('SWEEP_SCOPE'); "
            "scope_kwargs = {} if scope is None else "
            "{'borrower_gitdirs': tuple(map(Path, json.loads(scope)))}; "
            "receipt = os.getenv('SWEEP_RECORD_GIT'); run = subprocess.run; "
            "record = lambda cmd: Path(receipt).open('a').write(json.dumps(cmd) + '\\n'); "
            "subprocess.run = lambda cmd, *args, **kw: "
            "((record(cmd) if receipt and cmd[0] == git else None), run(cmd, *args, **kw))[1]; "
            "module = runpy.run_path(source); main = module['main']; "
            "parse = module['parse_inventory']; "
            "globals_ = main.__globals__; "
            "declared = globals_['declared_worktree']; "
            "fail_gitdir = os.getenv('SWEEP_FAIL_GITDIR'); "
            "globals_['declared_worktree'] = declared if fail_gitdir is None else "
            "lambda cwd, gitdir: (_ for _ in ()).throw(globals_['KeepError']('forced git alternates error')) "
            "if str(gitdir) == fail_gitdir else declared(cwd, gitdir); "
            "limit = 'MAX_TREE_ENTRIES'; "
            "globals_[limit] = int(os.getenv('SWEEP_ENTRY_LIMIT', globals_[limit])); "
            "byte_limit = 'MAX_CONTENT_BYTES'; "
            "globals_[byte_limit] = int(os.getenv('SWEEP_CONTENT_BYTE_LIMIT', globals_[byte_limit])); "
            "suffix = bytes.fromhex(os.getenv('SWEEP_INVENTORY_SUFFIX', '')); "
            "main.__globals__['parse_inventory'] = "
            "lambda raw, width: parse(raw[:-1] + suffix if suffix else raw, width); "
            "attrs = os.getenv('SWEEP_ACTIVATE_FILTER'); "
            "check_status = globals_['check_status']; "
            "globals_['check_status'] = check_status if attrs is None else "
            "lambda path, admin: (Path(attrs).write_text('tracked filter=mark\\n'), "
            "check_status(path, admin))[1]; "
            "if_fixture = (lambda path, decision, reason, **_: "
            "print(json.dumps(dict(worktree=str(path), verdict=decision, reasons=[reason])))); "
            "globals_['verdict'] = if_fixture if scope_kwargs else globals_['verdict']; "
            "globals_['assess'] = (lambda *args, **_: 'eligible') "
            "if os.getenv('SWEEP_FORCE_ASSESS') else globals_['assess']; "
            "sys.exit(main(git_binary=git, gh_binary=gh, lsof_binary=lsof, **scope_kwargs))",
            str(GUARD),
            str(GIT),
            str(wt.bin / "gh"),
            str(wt.bin / "lsof"),
            str(wt.repo),
            base,
            *scope,
            *args,
        ],
        cwd=cwd or wt.repo,
        env=env,
        timeout=TIMEOUT,
        capture_output=True,
        check=False,
        text=True,
    )
    assert not done.stderr, done.stderr
    return done.returncode, [json.loads(line) for line in done.stdout.splitlines()]


def keep(wt: Worktrees, reason: str, *args: str, **variables: str) -> None:
    """Assert the selected candidate has a specific keep reason, not an unrelated failure.

    Parameters:
        wt: Worktrees, Candidate and evidence fixture.
        reason: str, Required fragment of a keep reason.
        args: str, Extra CLI arguments.
        variables: str, Explicit fixture controls.
    Returns:
        None.
    Raises:
        AssertionError: The expected keep verdict was not reported.
    """
    code, (result,) = run(wt, *args, variables=variables)
    assert code == 0
    assert Path(str(result["worktree"])).resolve() == wt.path.resolve()
    assert result["verdict"] == "keep"
    assert reason in str(result["reasons"])


@pytest.mark.parametrize(
    "url",
    [
        "git@github.com:source/project.git",
        "https://github.com/source/project",
        "ssh://git@github.com:2222/source/project.git",
    ],
)
def test_future_seam_allows_clean_merged_tree_without_upstream(wt: Worktrees, url: str) -> None:
    git(wt.path, "remote", "set-url", "origin", url)
    quiet(wt)
    code, (main, result) = run(wt, all_paths=True, borrower_gitdirs=())
    assert code == 0
    assert main["verdict"] == "keep"
    assert "main or bare" in str(main["reasons"])
    assert result["verdict"] == "eligible", result
    assert "#123" in str(result["reasons"])
    assert wt.path.is_dir()
    assert wt.admin.is_dir()
    assert git(wt.repo, "show-ref", "--verify", "refs/heads/merged")


@pytest.mark.parametrize("case", ["clean", "borrowed scratch", "inventory error", "no match"])
def test_unknown_scope_is_keep_only_with_fixture_evidence(wt: Worktrees, case: str) -> None:
    args = ()
    variables = {}
    if case == "borrowed scratch":
        cache = wt.path / "cache.git"
        git(wt.path, "init", "--bare", "--template=", str(cache))
        borrower = wt.repo.parent / "borrower"
        init(borrower)
        (borrower / ".git/objects/info/alternates").write_text(f"{cache / 'objects'}\n")
        unique = wt.repo.parent / "unique"
        unique.write_text("Only stored in the bare cache\n")
        oid = git(cache, "hash-object", "-w", str(unique)).decode().strip()
        git(borrower, "tag", "borrowed", oid)
        assert git(borrower, "cat-file", "blob", "borrowed") == unique.read_bytes()
    elif case == "inventory error":
        variables["GIT_INDEX_FILE"] = str(wt.repo / ".git/index")
    elif case == "no match":
        args = ("--worktree", str(wt.bin))
    quiet(wt)
    code, results = run(wt, *args, all_paths=case == "clean", variables=variables)
    assert code == (1 if case in {"inventory error", "no match"} else 0)
    assert len(results) == (2 if case == "clean" else 1)
    for result in results:
        assert result["verdict"] == "keep"
        reasons = tuple(map(str, result["reasons"])) if isinstance(result["reasons"], list) else ()
        assert reasons[0] == "cannot establish a complete external borrower scope"
    if case == "clean":
        assert results[-1]["reasons"] == [
            "cannot establish a complete external borrower scope",
            "status not collected: `git status` was not run",
        ]
    if case == "borrowed scratch":
        assert "untracked or ignored paths" in str(results[0]["reasons"])
        assert "cache.git/" in str(results[0]["reasons"])


def test_shipped_cli_is_keep_only(wt: Worktrees) -> None:
    quiet(wt)
    receipt = wt.bin / "gh-calls"
    # Enter through the real __main__; replace only the two external evidence
    # providers. Git, argument parsing, assessment and verdict output stay real.
    (wt.bin / "sitecustomize.py").write_text(
        dedent(
            """\
            import subprocess
            from pathlib import Path

            run = subprocess.run
            fixtures = Path(__file__).parent

            def with_evidence_provider(cmd, *args, **kwargs):
                name = Path(cmd[0]).name
                if name in {"gh", "lsof"}:
                    if name == "gh":
                        with (fixtures / "gh-calls").open("a") as receipt:
                            receipt.write(cmd[2] + "\\n")
                    cmd = [str(fixtures / name), *cmd[1:]]
                return run(cmd, *args, **kwargs)

            subprocess.run = with_evidence_provider
            """
        )
    )
    (wt.bin / "evidence.json").write_text(json.dumps(adapter_evidence(wt, BASE)))
    env = git_env() | {
        "PYTHONPATH": str(wt.bin),
        "GH_HOST": "github.com",
        "SWEEP_SCOPE": "[]",
        "SWEEP_FORCE_ASSESS": "1",
    }
    done = subprocess.run(
        [sys.executable, str(GUARD), str(wt.repo), BASE, "--worktree", str(wt.path)],
        cwd=wt.repo,
        env=env,
        capture_output=True,
        check=False,
        text=True,
        timeout=TIMEOUT,
    )
    assert done.returncode == 0, done.stderr
    assert not done.stderr
    assert json.loads(done.stdout) == {
        "worktree": str(wt.path.resolve()),
        "verdict": "keep",
        "reasons": [
            "cannot establish a complete external borrower scope",
            "status not collected: `git status` was not run",
        ],
    }
    assert receipt.read_text().splitlines() == ["list", "view"]


def test_fixture_launcher_scrubs_inherited_assessment_controls(
    wt: Worktrees, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SWEEP_SCOPE", "[]")
    monkeypatch.setenv("SWEEP_FORCE_ASSESS", "1")
    (wt.path / "untracked").touch()
    quiet(wt)
    code, (result,) = run(wt)
    assert code == 0
    assert result["verdict"] == "keep"
    reasons = result["reasons"]
    assert isinstance(reasons, list)
    assert reasons[0] == "cannot establish a complete external borrower scope"
    assert "untracked or ignored paths" in str(reasons)


def test_cli_output_cannot_emit_eligible_when_assess_returns_eligible(wt: Worktrees) -> None:
    code, (result,) = run(wt, variables={"SWEEP_FORCE_ASSESS": "1"})
    assert code == 0
    assert result["verdict"] == "keep"
    assert result["reasons"] == [
        "cannot establish a complete external borrower scope",
        "status not collected: `git status` was not run",
    ]


def test_worktree_scope_never_accepts_unregistered_directory(wt: Worktrees) -> None:
    code, (result,) = run(wt, "--worktree", str(wt.bin))
    assert code == 1
    assert result["verdict"] == "keep"
    assert "no matching" in str(result["reasons"])


def test_alternate_index_cannot_hide_edits(wt: Worktrees) -> None:
    quiet(wt)
    code, (result,) = run(wt, variables={"GIT_INDEX_FILE": str(wt.repo / ".git/index")})
    assert code == 1
    assert result["verdict"] == "keep"
    assert "unexpected Git repository overrides: GIT_INDEX_FILE" in str(result["reasons"])


def test_locked(wt: Worktrees) -> None:
    git(wt.repo, "worktree", "lock", "--reason", "Retain", str(wt.path))
    quiet(wt)
    keep(wt, "locked")


def test_detached(wt: Worktrees) -> None:
    git(wt.path, "switch", "--detach")
    quiet(wt)
    keep(wt, "detached HEAD")


@pytest.mark.parametrize("name", ["tracked", "untracked", "ignored"])
def test_dirty_or_ignored(wt: Worktrees, name: str) -> None:
    (wt.path / name).write_text("unsaved\n")
    quiet(wt)
    code, (result,) = run(wt, borrower_gitdirs=None)
    assert code == 0
    assert result["verdict"] == "keep"
    expected = "tracked content or mode differs from index: b'tracked'" if name == "tracked" else name
    assert expected in str(result["reasons"])


@pytest.mark.parametrize("flag", ["--assume-unchanged", "--skip-worktree"])
def test_hidden_index_edit(wt: Worktrees, flag: str) -> None:
    git(wt.path, "update-index", flag, "tracked")
    (wt.path / "tracked").write_text("hidden\n")
    quiet(wt)
    keep(wt, "index flags")


@pytest.mark.parametrize("key", ["core.sparseCheckout", "core.ignoreStat"])
def test_hidden_status_configuration(wt: Worktrees, key: str) -> None:
    git(wt.path, "config", key, "true")
    quiet(wt)
    keep(wt, key)


def test_disabled_filemode_hides_executable_bit_change(wt: Worktrees) -> None:
    git(wt.path, "config", "core.filemode", "false")
    (wt.path / "tracked").chmod(0o755)
    assert git(wt.path, "status", "--porcelain") == b""
    assert b"mode change 100644 => 100755" in git(wt.path, "-c", "core.filemode=true", "diff", "--summary")
    quiet(wt)
    keep(wt, "core.filemode")


def closed_scope(wt: Worktrees) -> dict[str, object]:
    """Return the internal assessment for the candidate under an explicit closed scope.

    Parameters:
        wt: Worktrees, Candidate and evidence fixture.
    Returns:
        dict[str, object]: The single fixture verdict record.
    Raises:
        AssertionError: The scan did not produce exactly one record.
    """
    code, (result,) = run(wt, borrower_gitdirs=())
    assert code == 0
    return result


@pytest.mark.parametrize("edited", [False, True])
def test_disabled_trustctime_same_size_edit_with_restored_mtime(wt: Worktrees, edited: bool) -> None:
    git(wt.path, "config", "core.trustctime", "false")
    target = wt.path / "tracked"
    os.utime(target, (1, 1))
    git(wt.path, "update-index", "--refresh")
    original = target.stat()
    target.write_text("other\n" if edited else "saved\n")
    os.utime(target, ns=(original.st_atime_ns, original.st_mtime_ns))
    assert git(wt.path, "status", "--porcelain") == b""
    raw = git(wt.path, "hash-object", "--no-filters", "tracked")
    assert (raw != git(wt.path, "rev-parse", "HEAD:tracked")) is edited
    quiet(wt)
    os.utime(wt.admin / "index", (10, 10))
    assert git(wt.path, "--no-optional-locks", "status", "--porcelain") == b""
    result = closed_scope(wt)
    if edited:
        assert result["verdict"] == "keep"
        assert result["reasons"] == ["tracked content or mode differs from index: b'tracked'"]
    else:
        assert result["verdict"] == "eligible", result


@pytest.mark.parametrize("change", ["executable", "link target"])
def test_tracked_mode_or_link_change_keeps(wt: Worktrees, change: str) -> None:
    name = "tracked"
    if change == "executable":
        (wt.path / name).chmod(0o755)
    else:
        name = "link"
        (wt.path / name).symlink_to("aaaa")
        git(wt.path, "add", name)
        git(wt.path, "commit", "-m", "Link")
        wt.pr["headRefOid"] = git(wt.path, "rev-parse", "HEAD").decode().strip()
        (wt.path / name).unlink()
        (wt.path / name).symlink_to("bbbb")
    quiet(wt)
    result = closed_scope(wt)
    assert result["verdict"] == "keep"
    assert result["reasons"] == [f"tracked content or mode differs from index: b'{name}'"]


@pytest.mark.parametrize("change", ["symlink to copy", "fifo", "deleted", "symlinked parent"])
def test_content_check_alone_keeps_replaced_entries(
    wt: Worktrees, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    # Earlier line-ending and untracked checks also keep these end to end.
    target = wt.path / "tracked"
    copy = wt.repo.parent / "copy"
    copy.mkdir()
    (copy / "tracked").write_bytes(target.read_bytes())
    target.unlink()
    expected = "tracked content or mode differs from index: b'tracked'"
    if change == "symlink to copy":
        target.symlink_to(copy / "tracked")
    elif change == "fifo":
        os.mkfifo(target)
    elif change == "deleted":
        expected = "No such file"
    else:
        expected = "cannot open tracked parent without following links: b'dir/tracked'"
        git(wt.path, "update-index", "--force-remove", "tracked")
        blob = git(wt.repo, "rev-parse", "HEAD:tracked").decode().strip()
        git(wt.path, "update-index", "--add", "--cacheinfo", f"100644,{blob},dir/tracked")
        (wt.path / "dir").symlink_to(copy)
    monkeypatch.setattr(os, "environ", git_env())
    with pytest.raises((GUARD_MODULE["KeepError"], OSError), match=expected) as caught:
        GUARD_MODULE["check_content"](wt.path.resolve())
    if change == "symlinked parent":
        cause = caught.value.__cause__
        assert isinstance(cause, OSError)
        assert str(caught.value).endswith(f": {cause}")


def test_unchanged_tracked_symlink_and_executable_are_clean(wt: Worktrees) -> None:
    (wt.path / "link").symlink_to("tracked")
    (wt.path / "tool").write_text("#!/bin/sh\n")
    (wt.path / "tool").chmod(0o755)
    git(wt.path, "add", "link", "tool")
    git(wt.path, "commit", "-m", "Link and tool")
    wt.pr["headRefOid"] = git(wt.path, "rev-parse", "HEAD").decode().strip()
    quiet(wt)
    result = closed_scope(wt)
    assert result["verdict"] == "eligible", result


def test_sha256_content_check(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "--template=", "--object-format=sha256")
    (repo / "tracked").write_text("saved\n")
    git(repo, "add", "tracked")
    monkeypatch.setattr(os, "environ", git_env())
    GUARD_MODULE["check_content"](repo.resolve())
    (repo / "tracked").write_text("other\n")
    with pytest.raises(GUARD_MODULE["KeepError"], match="tracked content or mode differs from index"):
        GUARD_MODULE["check_content"](repo.resolve())


def test_unmerged_index_entry_keeps(wt: Worktrees, monkeypatch: pytest.MonkeyPatch) -> None:
    git(wt.path, "switch", "-c", "side")
    (wt.path / "tracked").write_text("side\n")
    git(wt.path, "commit", "-am", "Side")
    git(wt.path, "switch", "merged")
    (wt.path / "tracked").write_text("main\n")
    git(wt.path, "commit", "-am", "Main")
    with pytest.raises(subprocess.CalledProcessError):
        git(wt.path, "merge", "side")
    monkeypatch.setattr(os, "environ", git_env())
    with pytest.raises(GUARD_MODULE["KeepError"], match="unsupported index entry"):
        GUARD_MODULE["check_content"](wt.path.resolve())


@pytest.mark.parametrize(
    ("stage", "reason"),
    [
        (b"100644 " + b"a" * 40 + b" 0\ttracked", "incomplete index inventory"),
        (b"100644 " + b"a" * 64 + b" 0\ttracked\0", "unsupported index entry"),
        (b"100644 " + b"a" * 40 + b" 0\tdir/../tracked\0", "unsupported index path"),
    ],
)
def test_malformed_index_inventory_keeps(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stage: bytes, reason: str
) -> None:
    replies = {"rev-parse": b"sha1\n", "ls-files": stage}
    check = GUARD_MODULE["check_content"]
    monkeypatch.setitem(check.__globals__, "git", lambda _path, command, *_args: replies[command])
    with pytest.raises(GUARD_MODULE["KeepError"], match=reason):
        check(tmp_path)


def fail_read(message: str) -> bytes:
    """Fail a test that reads when the scan budget says it must not.

    Parameters:
        message: str, Assertion text.
    Returns:
        bytes: Never returns.
    Raises:
        AssertionError: Always.
    """
    raise AssertionError(message)


def test_fail_read_raises() -> None:
    with pytest.raises(AssertionError, match="boom"):
        fail_read("boom")


def hash_with(
    root: Path, name: bytes, monkeypatch: pytest.MonkeyPatch, **hooks: Callable[[Hook], Hook]
) -> tuple[bytes, str]:
    """Hash one entry directly with `os` calls wrapped to inject a concurrent change.

    Parameters:
        root: Path, Resolved fixture root.
        name: bytes, Entry path relative to the root.
        monkeypatch: pytest.MonkeyPatch, Fixture patcher.
        hooks: Callable[[Hook], Hook], Wrappers keyed by `os` function name; each receives the original.
    Returns:
        tuple[bytes, str]: Git mode and raw blob object ID.
    Raises:
        KeepError: The guard keeps the entry.
    """
    blob = GUARD_MODULE["blob"]
    monkeypatch.setitem(blob.__globals__, "CHUNK", 4)
    for attr, wrap in hooks.items():
        monkeypatch.setattr(os, attr, wrap(getattr(os, attr)))
    mode, oid, _ = blob(
        root, name, "sha1", remaining=GUARD_MODULE["MAX_CONTENT_BYTES"], deadline=float("inf")
    )
    return mode, oid


def test_fifo_swapped_in_after_stat_keeps(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = tmp_path / "tracked"
    target.write_text("saved\n")

    def swap(real: Hook) -> Hook:
        def opened(path: object, flags: int, *args: object, **kwargs: object) -> int:
            if path == b"tracked":
                assert flags & os.O_NONBLOCK
                target.unlink()
                os.mkfifo(target)
            return real(path, flags, *args, **kwargs)

        return opened

    read = Mock(side_effect=AssertionError("read called on swapped FIFO"))
    with pytest.raises(GUARD_MODULE["KeepError"], match="tracked entry is not a regular file: b'tracked'"):
        hash_with(tmp_path.resolve(), b"tracked", monkeypatch, open=swap, read=lambda _real: read)
    read.assert_not_called()


@pytest.mark.parametrize(
    "change", ["rewrite consumed chunk", "replace after read", "rewrite after fstat", "chmod after fstat"]
)
def test_edit_consumed_chunk_during_hash_keeps(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    target = tmp_path / "tracked"
    target.write_bytes(b"0123456789abcdef")
    original = target.stat()
    calls = {"read": 0, "fstat": 0}

    def rewrite(real: Hook) -> Hook:
        def read(descriptor: int, size: int) -> bytes:
            calls["read"] += 1
            if calls["read"] == 2:
                with target.open("r+b") as handle:
                    handle.write(b"WXYZ")
                os.utime(target, ns=(original.st_atime_ns, original.st_mtime_ns))
            return real(descriptor, size)

        return read

    def replace(real: Hook) -> Hook:
        def fstat(descriptor: int) -> os.stat_result:
            result = real(descriptor)
            calls["fstat"] += 1
            if calls["fstat"] == 2:
                if change == "replace after read":
                    copy = tmp_path / "copy"
                    copy.write_bytes(b"0123456789abcdef")
                    copy.replace(target)
                elif change == "rewrite after fstat":
                    target.write_bytes(b"abcdefghijklmnop")
                    os.utime(target, ns=(original.st_atime_ns, original.st_mtime_ns + 1_000_000_000))
                else:
                    target.chmod(0o755)
            return result

        return fstat

    hooks = {"read": rewrite} if change == "rewrite consumed chunk" else {"fstat": replace}
    with pytest.raises(GUARD_MODULE["KeepError"], match="tracked entry changed during hash: b'tracked'"):
        hash_with(tmp_path.resolve(), b"tracked", monkeypatch, **hooks)
    assert calls["read" if change == "rewrite consumed chunk" else "fstat"] >= 2


def test_multi_chunk_hash_matches_git(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = tmp_path / "tracked"
    target.write_bytes(b"0123456789abcdef!")
    expected = git(tmp_path, "hash-object", "--no-filters", "tracked").decode().strip()
    assert hash_with(tmp_path.resolve(), b"tracked", monkeypatch) == (b"100644", expected)


def test_parent_swap_during_hash_keeps(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for parent in (tmp_path / "dir", tmp_path / "outside"):
        parent.mkdir()
        (parent / "tracked").write_text("saved\n")

    def swap(real: Hook) -> Hook:
        def opened(path: object, flags: int, *args: object, **kwargs: object) -> int:
            if path == b"tracked":
                (tmp_path / "dir").rename(tmp_path / "moved")
                (tmp_path / "dir").symlink_to(tmp_path / "outside")
            return real(path, flags, *args, **kwargs)

        return opened

    with pytest.raises(GUARD_MODULE["KeepError"], match="tracked parent changed during hash: b'dir/tracked'"):
        hash_with(tmp_path.resolve(), b"dir/tracked", monkeypatch, open=swap)


def test_symlink_replaced_after_readlink_keeps(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target = tmp_path / "tracked"
    target.symlink_to("same")

    def replace(real: Hook) -> Hook:
        def readlink(*args: object, **kwargs: object) -> bytes:
            result = real(*args, **kwargs)
            target.unlink()
            target.symlink_to("same")
            return result

        return readlink

    with pytest.raises(GUARD_MODULE["KeepError"], match="tracked entry changed during hash"):
        hash_with(tmp_path.resolve(), b"tracked", monkeypatch, readlink=replace)


def test_outer_parent_replaced_during_recheck_keeps(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    inner = tmp_path / "outer" / "inner"
    inner.mkdir(parents=True)
    (inner / "tracked").write_text("saved")

    def swap(real: Hook) -> Hook:
        def checked(path: object, *args: object, **kwargs: object) -> os.stat_result:
            result = real(path, *args, **kwargs)
            if path == b"inner":
                (tmp_path / "outer").rename(tmp_path / "moved")
                (tmp_path / "outer").symlink_to(tmp_path / "moved")
            return result

        return checked

    with pytest.raises(GUARD_MODULE["KeepError"], match="tracked parent changed during hash"):
        hash_with(tmp_path.resolve(), b"outer/inner/tracked", monkeypatch, stat=swap)


def test_directory_cleanup_continues_after_close_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    directory = tmp_path / "dir"
    directory.mkdir()
    (directory / "tracked").write_text("saved")
    opened: list[int] = []
    closed: list[int] = []

    def record_open(real: Hook) -> Hook:
        def opened_fd(path: object, flags: int, *args: object, **kwargs: object) -> int:
            fd = real(path, flags, *args, **kwargs)
            if flags & os.O_DIRECTORY:
                opened.append(fd)
            return fd

        return opened_fd

    def fail_close(real: Hook) -> Hook:
        def close(fd: int) -> None:
            closed.append(fd)
            real(fd)
            if fd == opened[-1]:
                raise OSError("injected close failure")

        return close

    with pytest.raises(OSError, match="injected close failure"):
        hash_with(tmp_path.resolve(), b"dir/tracked", monkeypatch, open=record_open, close=fail_close)
    assert closed[-2:] == list(reversed(opened))


@pytest.mark.parametrize(
    "overrun",
    [
        "entry limit",
        "symlink bytes",
        "file size before read",
        "cumulative bytes across files",
        "grown file during read",
    ],
)
def test_content_scan_entry_or_byte_overrun_keeps(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, overrun: str
) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "--template=")
    (repo / "a").write_bytes(b"01234567")
    (repo / "b").write_bytes(b"89abcdef")
    (repo / "link").symlink_to("target")
    git(repo, "add", "a", "b", "link")
    monkeypatch.setattr(os, "environ", git_env())
    check = GUARD_MODULE["check_content"]
    globals_ = check.__globals__
    monkeypatch.setitem(globals_, "CHUNK", 4)
    if overrun == "entry limit":
        monkeypatch.setitem(globals_, "MAX_TREE_ENTRIES", 2)
    elif overrun == "symlink bytes":
        (repo / "a").unlink()
        (repo / "b").unlink()
        git(repo, "rm", "--quiet", "a", "b")
        monkeypatch.setitem(globals_, "MAX_CONTENT_BYTES", 5)
    elif overrun == "file size before read":
        monkeypatch.setitem(globals_, "MAX_CONTENT_BYTES", 7)
        real_read = os.read
        monkeypatch.setattr(
            os,
            "read",
            lambda fd, size: (
                fail_read("read called past preflight size budget") if size == 4 else real_read(fd, size)
            ),
        )
    elif overrun == "cumulative bytes across files":
        monkeypatch.setitem(globals_, "MAX_CONTENT_BYTES", 12)
    else:
        monkeypatch.setitem(globals_, "MAX_CONTENT_BYTES", 8)
        real_read = os.read
        calls = {"read": 0}

        def grow_on_first_chunk(descriptor: int, size: int) -> bytes:
            calls["read"] += 1
            if calls["read"] == 1:
                with (repo / "a").open("ab") as handle:
                    handle.write(b"extra")
            return real_read(descriptor, size)

        monkeypatch.setattr(os, "read", grow_on_first_chunk)
    with pytest.raises(GUARD_MODULE["KeepError"], match=r"^incomplete tracked content scan$"):
        check(repo.resolve())


@pytest.mark.parametrize(
    ("overrun", "ticks"),
    [
        # Every case starts with the scan-start read (10.0); 41.0 is past the 30s deadline.
        # start, top-of-loop
        ("entry deadline", (10.0, 41.0)),
        # start, top-of-loop, symlink check in leaf_blob
        ("symlink deadline", (10.0, 20.0, 41.0)),
        # start, top-of-loop, size/deadline check before the first read
        ("file deadline before read", (10.0, 20.0, 41.0)),
        # start, top-of-loop, preflight, first chunk check
        ("chunk deadline during read", (10.0, 20.0, 25.0, 41.0)),
    ],
)
def test_content_scan_deadline_overrun_keeps(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, overrun: str, ticks: tuple[float, ...]
) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "--template=")
    if overrun == "symlink deadline":
        (repo / "link").symlink_to("target")
        git(repo, "add", "link")
    else:
        (repo / "a").write_bytes(b"01234567")
        git(repo, "add", "a")
    if overrun == "file deadline before read":
        real_read = os.read
        monkeypatch.setattr(
            os,
            "read",
            lambda fd, size: (
                fail_read("read called past preflight deadline") if size == 4 else real_read(fd, size)
            ),
        )
    monkeypatch.setattr(os, "environ", git_env())
    check = GUARD_MODULE["check_content"]
    globals_ = check.__globals__
    monkeypatch.setitem(globals_, "CHUNK", 4)
    clock = iter(ticks)
    monkeypatch.setattr(globals_["time"], "monotonic", lambda: next(clock))
    with pytest.raises(GUARD_MODULE["KeepError"], match=r"^incomplete tracked content scan$"):
        check(repo.resolve())


def test_content_scan_deadline_expiring_in_last_entry_revalidation_keeps(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "--template=")
    (repo / "a").write_bytes(b"01234567")
    git(repo, "add", "a")
    monkeypatch.setattr(os, "environ", git_env())
    check = GUARD_MODULE["check_content"]
    globals_ = check.__globals__
    monkeypatch.setitem(globals_, "CHUNK", 4)
    now = [10.0]
    armed = [False]
    monkeypatch.setattr(globals_["time"], "monotonic", lambda: now[0])
    real_blob = globals_["blob"]

    def arm(*args: Any, **kwargs: Any) -> Any:
        armed[0] = True
        return real_blob(*args, **kwargs)

    real_stat = os.stat

    def expire_on_revalidation(*args: Any, **kwargs: Any) -> os.stat_result:
        # Only the root parent revalidation passes no dir_fd; it runs after the
        # leaf was read, so the clock crosses the deadline with no next entry.
        if armed[0] and kwargs.get("dir_fd") is None:
            now[0] = 41.0
        return real_stat(*args, **kwargs)

    monkeypatch.setitem(globals_, "blob", arm)
    monkeypatch.setattr(os, "stat", expire_on_revalidation)
    with pytest.raises(GUARD_MODULE["KeepError"], match=r"^incomplete tracked content scan$"):
        check(repo.resolve())


def test_content_scan_exact_byte_budget_allows_clean_worktree(wt: Worktrees) -> None:
    (wt.path / "link").symlink_to("tracked")
    git(wt.path, "add", "link")
    git(wt.path, "commit", "-m", "Add link")
    wt.pr["headRefOid"] = git(wt.path, "rev-parse", "HEAD").decode().strip()
    exact_bytes = sum(
        len(os.fsencode(entry.readlink())) if entry.is_symlink() else entry.stat().st_size
        for entry in (wt.path / ".gitignore", wt.path / "tracked", wt.path / "link")
    )
    quiet(wt)
    code, (result,) = run(wt, borrower_gitdirs=(), variables={"SWEEP_CONTENT_BYTE_LIMIT": str(exact_bytes)})
    assert code == 0
    assert result["verdict"] == "eligible", result
    code, (result,) = run(
        wt, borrower_gitdirs=(), variables={"SWEEP_CONTENT_BYTE_LIMIT": str(exact_bytes - 1)}
    )
    assert code == 0
    assert result["verdict"] == "keep", result
    assert result["reasons"] == ["incomplete tracked content scan"]


@pytest.mark.parametrize("kind", ["modified", "deleted", "intent-to-add"])
def test_staged_change_keeps_under_closed_scope(wt: Worktrees, kind: str) -> None:
    if kind == "modified":
        (wt.path / "tracked").write_text("staged only\n")
        git(wt.path, "add", "tracked")
    elif kind == "deleted":
        git(wt.path, "rm", "--quiet", "tracked")
    else:
        (wt.path / "new").write_bytes(b"")
        git(wt.path, "add", "--intent-to-add", "new")
    assert git(wt.path, "ls-files", "--others") == b""
    quiet(wt)
    code, (result,) = run(wt, borrower_gitdirs=())
    assert code == 0
    assert result["verdict"] == "keep", result
    assert result["reasons"] == ["staged changes: index differs from HEAD"]


def test_staged_change_check_runs_no_configured_diff_program(wt: Worktrees) -> None:
    marker = wt.bin / "diff-program-ran"
    adapter(
        wt.bin,
        "mark-diff",
        f"""
        import sys
        from pathlib import Path

        with Path({str(marker)!r}).open("a") as log:
            log.write(f"{{len(sys.argv) - 1}}\\n")
        print("diff program ran")
        if len(sys.argv) == 2:
            print(Path(sys.argv[1]).read_text(), end="")
        """,
    )
    program = quote(str(wt.bin / "mark-diff"))
    git(wt.path, "config", "diff.external", program)
    git(wt.path, "config", "diff.mark.textconv", program)
    (wt.repo / ".git/info").mkdir(parents=True, exist_ok=True)
    (wt.repo / ".git/info/attributes").write_text("tracked diff=mark\n")
    (wt.path / "tracked").write_text("staged only\n")
    git(wt.path, "add", "tracked")
    quiet(wt)
    code, (result,) = run(wt, borrower_gitdirs=())
    assert not marker.exists()
    assert code == 0
    assert result["reasons"] == ["staged changes: index differs from HEAD"]
    # Positive controls: porcelain diffs of the same index run both programs, which succeed.
    assert b"diff program ran" in git(wt.path, "diff", "--cached")
    assert marker.read_text().split() == ["7"]
    assert b"diff program ran" in git(wt.path, "diff", "--cached", "--no-ext-diff")
    assert set(marker.read_text().split()[1:]) == {"1"}


@pytest.mark.parametrize(
    ("state", "staged", "tracked", "untracked"),
    [
        ("clean", False, False, False),
        ("stale index", True, False, False),
        ("staged bytes on disk", True, True, False),
        ("unstaged", False, True, False),
        ("ignored", False, False, True),
    ],
)
def test_handback_checks_real_git_states(
    wt: Worktrees, state: str, staged: bool, tracked: bool, untracked: bool
) -> None:
    """Compare against the actual commit, independent of dirty index entries."""
    target = wt.path / "tracked"
    if state in {"stale index", "staged bytes on disk"}:
        target.write_text("staged\n")
        git(wt.path, "add", "tracked")
    if state == "stale index":
        target.write_bytes(git(wt.path, "show", "HEAD:tracked"))
    if state == "unstaged":
        git(wt.path, "update-index", "--assume-unchanged", "tracked")
        target.write_text("edited\n")
    if state == "ignored":
        (wt.path / "ignored").write_text("ignored\n")
    index_before = (wt.admin / "index").read_bytes()
    target_before = target.read_bytes()
    code, (result,) = run(
        wt,
        "--handback-head",
        str(wt.pr["headRefOid"]),
        "--hold",
        str(wt.path),
        cwd=wt.path,
        variables={"SWEEP_LIST": '[{"number": 123, "state": "OPEN"}]'},
    )
    dirty = staged or tracked or untracked
    assert code == int(dirty)
    assert result == {
        "worktree": str(wt.path),
        "head": wt.pr["headRefOid"],
        "handback": "incomplete" if dirty else "verified",
        "checks": {
            "staged": "staged changes: index differs from HEAD" if staged else None,
            "tracked": "tracked content or mode differs from handed-back HEAD: b'tracked'"
            if tracked
            else None,
            "untracked": r"untracked or ignored paths: b'ignored\x00'" if untracked else None,
        },
    }
    assert (wt.admin / "index").read_bytes() == index_before
    assert target.read_bytes() == target_before


def test_handback_accepts_main_checkout(wt: Worktrees) -> None:
    """Verify a clean main checkout with its normal `.git` directory."""
    code, (result,) = run(wt, "--worktree", str(wt.repo), "--handback-head", str(wt.pr["headRefOid"]))
    assert code == 0
    assert result["handback"] == "verified"
    assert result["checks"] == {"staged": None, "untracked": None, "tracked": None}


@pytest.mark.parametrize("kind", ["sibling", "symlink", "symlink directory"])
def test_handback_rejects_redirected_git_metadata(wt: Worktrees, kind: str) -> None:
    """Refuse a sibling admin redirect or a symlinked gitfile."""
    dotgit = wt.path / ".git"
    if kind == "sibling":
        sibling = wt.path.with_name("sibling")
        git(wt.repo, "worktree", "add", "--detach", str(sibling), "HEAD")
        target = wt.path / "tracked"
        target.write_text("staged\n")
        git(wt.path, "add", "tracked")
        target.write_bytes(git(wt.path, "show", "HEAD:tracked"))
        dotgit.write_bytes((sibling / ".git").read_bytes())
    else:
        copy = wt.path.with_name("gitfile-copy")
        if kind == "symlink":
            copy.write_bytes(dotgit.read_bytes())
        else:
            copy.mkdir()
        dotgit.unlink()
        dotgit.symlink_to(copy)
    code, (result,) = run(wt, "--handback-head", str(wt.pr["headRefOid"]))
    assert code == 1
    assert result["handback"] == "incomplete"


@pytest.mark.parametrize("state", ["uninitialized", "clean", "dirty"])
def test_handback_proves_gitlinks_and_checks_later_entries(wt: Worktrees, state: str) -> None:
    """Prove a gitlink like the sweep, and still compare entries sorted after it."""
    if state == "uninitialized":
        record_gitlink(wt)
    else:
        sub = add_submodule(wt)
        if state == "dirty":
            (sub / "tracked").write_text("edit\n")
    (wt.path / "zlater").write_text("later\n")
    commit_all(wt, "Add later entry")
    (wt.path / "zlater").write_text("changed\n")
    code, (result,) = run(wt, "--handback-head", str(wt.pr["headRefOid"]))
    assert code == 1
    checks = cast("dict[str, object]", result["checks"])
    reason = str(checks["tracked"])
    if state == "dirty":
        assert "tracked content or mode differs from index: b'tracked'" in reason
    else:
        assert "tracked content or mode differs from handed-back HEAD" in reason
        assert "zlater" in reason
    (wt.path / "zlater").write_text("later\n")
    code, (result,) = run(wt, "--handback-head", str(wt.pr["headRefOid"]))
    assert (code, result["handback"]) == ((1, "incomplete") if state == "dirty" else (0, "verified"))


def test_handback_bypasses_configured_programs(wt: Worktrees) -> None:
    """An actual dirty comparison invokes neither Git helpers nor sweep tools."""
    target = wt.path / "tracked"
    target.write_text("staged\n")
    git(wt.path, "add", "tracked")
    marker = wt.bin / "program-ran"
    for name in ("gh", "lsof", "probe"):
        adapter(wt.bin, name, f"from pathlib import Path\nPath({str(marker)!r}).touch()\n")
    for key in ("core.fsmonitor", "core.pager", "filter.mark.clean", "diff.external", "diff.mark.textconv"):
        git(wt.path, "config", key, str(wt.bin / "probe"))
    git(wt.path, "config", "core.hooksPath", str(wt.bin))
    (wt.bin / "post-index-change").symlink_to(wt.bin / "probe")
    attrs = wt.repo / ".git/info/attributes"
    attrs.parent.mkdir(exist_ok=True)
    attrs.write_text("tracked filter=mark diff=mark\n")
    code, (result,) = run(wt, "--handback-head", str(wt.pr["headRefOid"]))
    assert code == 1
    assert result["checks"] == {
        "staged": "staged changes: index differs from HEAD",
        "tracked": "tracked content or mode differs from handed-back HEAD: b'tracked'",
        "untracked": None,
    }
    assert not marker.exists()


@pytest.mark.parametrize(
    ("head", "reason"),
    [("HEAD", "requires a full lowercase"), ("0" * 40, "HEAD does not match")],
)
def test_handback_refuses_an_unbound_head(wt: Worktrees, head: str, reason: str) -> None:
    """Do not report content checks for a symbolic or wrong commit ID."""
    code, (result,) = run(wt, "--handback-head", head)
    assert code == 1
    assert result["handback"] == "incomplete"
    assert reason in str(result["checks"])


@pytest.mark.parametrize("kind", ["alias", "unregistered", "foreign", "missing selector"])
def test_handback_requires_an_exact_registered_checkout(
    wt: Worktrees, kind: str, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reject aliases, unrelated paths, a redirected gitdir and an omitted target."""
    head = str(wt.pr["headRefOid"])
    candidate = wt.path.with_name(kind)
    if kind == "missing selector":
        monkeypatch.setattr(sys, "argv", [str(GUARD), str(wt.repo), BASE, "--handback-head", head])
        with pytest.raises(SystemExit, match="2"):
            GUARD_MODULE["parse_args"]()
        assert "--handback-head requires --worktree" in capsys.readouterr().err
        return
    if kind == "alias":
        candidate.symlink_to(wt.path, target_is_directory=True)
    else:
        init(candidate)
    if kind == "foreign":
        (wt.path / ".git").unlink()
        (wt.path / ".git").write_text(f"gitdir: {candidate / '.git'}\n")
        candidate = wt.path
    code, (result,) = run(wt, "--worktree", str(candidate), "--handback-head", head)
    assert code == 1
    assert result["checks"] == {
        "prerequisite": (
            "registered worktree does not bind to this repository"
            if kind == "foreign"
            else "no matching exact registered worktree"
        )
    }


def test_handback_refuses_a_head_change_during_checks(wt: Worktrees, monkeypatch: pytest.MonkeyPatch) -> None:
    """Reject a mixed snapshot if HEAD moves while tracked files are checked."""
    head = str(wt.pr["headRefOid"])
    check_handback = GUARD_MODULE["check_handback"]
    old_check = check_handback.__globals__["check_content"]

    def advance(path: Path, expected: str) -> None:
        """Advance the actual branch before reading the pinned commit tree."""
        git(path, "commit", "--allow-empty", "-m", "Advance HEAD")
        old_check(path, expected)

    monkeypatch.setitem(check_handback.__globals__, "check_content", advance)
    with pytest.raises(GUARD_MODULE["KeepError"], match="HEAD changed during"):
        check_handback(wt.repo, wt.path, head)


@pytest.mark.parametrize("head", ["unborn", "missing branch", "missing object"])
def test_staged_check_keeps_when_head_cannot_be_compared(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, head: str
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    repo = tmp_path / "repo"
    if head == "unborn":
        repo.mkdir()
        git(repo, "init", "--template=")
    else:
        init(repo)
    if head == "missing branch":
        git(repo, "symbolic-ref", "HEAD", "refs/heads/gone")
    elif head == "missing object":
        (repo / ".git/refs/heads/main").write_text("1" * 40 + "\n")
    # Every check before the comparison passes; only diff-index can fail here.
    with pytest.raises(GUARD_MODULE["KeepError"], match=r"`git diff-index --cached` failed \(128\)"):
        GUARD_MODULE["check_status"](repo, repo / ".git")


def test_unresolvable_head_in_linked_worktree_keeps(wt: Worktrees) -> None:
    git(wt.path, "symbolic-ref", "HEAD", "refs/heads/gone")
    quiet(wt)
    # End to end, assess fails on HEAD before the status checks; the unit test above
    # proves the comparison itself keeps when HEAD cannot be read.
    code, (result,) = run(wt, borrower_gitdirs=())
    assert code == 0
    assert result["verdict"] == "keep", result
    assert "`git rev-parse --verify` failed (128)" in str(result["reasons"])


def test_unmerged_index_keeps_after_merge_markers_are_gone(wt: Worktrees) -> None:
    (wt.repo / "tracked").write_text("main side\n")
    git(wt.repo, "commit", "--quiet", "-am", "Main side")
    (wt.path / "tracked").write_text("merged side\n")
    git(wt.path, "commit", "--quiet", "-am", "Merged side")
    wt.pr["headRefOid"] = git(wt.path, "rev-parse", "HEAD").decode().strip()
    with pytest.raises(subprocess.CalledProcessError, match="returned non-zero exit status 1"):
        git(wt.path, "merge", "--no-edit", "main")
    assert git(wt.path, "ls-files", "--unmerged")
    quiet(wt)
    code, (result,) = run(wt, borrower_gitdirs=())
    assert code == 0
    assert result["reasons"] == ["in-progress operation `MERGE_HEAD`"]
    for name in ("MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE"):
        (wt.admin / name).unlink(missing_ok=True)
    assert git(wt.path, "ls-files", "--unmerged")
    quiet(wt)
    code, (result,) = run(wt, borrower_gitdirs=())
    assert code == 0
    assert result["verdict"] == "keep", result
    assert result["reasons"] == ["staged changes: index differs from HEAD"]


@pytest.mark.parametrize("flag", ["--assume-unchanged", "--skip-worktree"])
def test_flagged_entry_with_staged_blob_keeps_as_staged(wt: Worktrees, flag: str) -> None:
    (wt.path / "tracked").write_text("staged only\n")
    git(wt.path, "add", "tracked")
    git(wt.path, "update-index", flag, "tracked")
    # The worktree matches HEAD again; only the index blob differs.
    (wt.path / "tracked").write_text("saved\n")
    quiet(wt)
    code, (result,) = run(wt, borrower_gitdirs=())
    assert code == 0
    assert result["verdict"] == "keep", result
    assert result["reasons"] == ["staged changes: index differs from HEAD"]


@pytest.mark.parametrize("change", ["added", "removed"])
def test_staged_gitlink_change_keeps(wt: Worktrees, change: str) -> None:
    oid = git(wt.path, "rev-parse", "HEAD").decode().strip()
    git(wt.path, "update-index", "--add", "--cacheinfo", f"160000,{oid},module")
    if change == "removed":
        git(wt.path, "commit", "--quiet", "-m", "Gitlink")
        wt.pr["headRefOid"] = git(wt.path, "rev-parse", "HEAD").decode().strip()
        git(wt.path, "rm", "--cached", "--quiet", "module")
    quiet(wt)
    code, (result,) = run(wt, borrower_gitdirs=())
    assert code == 0
    assert result["verdict"] == "keep", result
    if change == "removed":
        assert result["reasons"] == ["staged changes: index differs from HEAD"]
    else:
        # The uninitialized gitlink proves out; the comparison still sees it staged.
        assert "staged changes" in str(result["reasons"])
        with pytest.raises(GUARD_MODULE["KeepError"], match="staged changes"):
            GUARD_MODULE["check_staged"](wt.path)


def test_known_owner_or_retained_empty_directory(wt: Worktrees) -> None:
    (wt.path / "retained-empty").mkdir()
    quiet(wt)
    assert git(wt.path, "status", "--porcelain", "--ignored") == b""
    keep(wt, "recorded owner or retained task-created directory", "--hold", str(wt.path))


def test_live_cwd(wt: Worktrees) -> None:
    nested = wt.path / "deep\npath"
    nested.mkdir()
    quiet(wt)
    keep(wt, "a process has its cwd inside", SWEEP_CWD=str(nested))
    code, (result,) = run(wt, cwd=nested)
    assert code == 0
    assert result["verdict"] == "keep"
    assert "current directory" in str(result["reasons"])


def test_unusable_process_snapshot_does_not_allow_removal(wt: Worktrees) -> None:
    quiet(wt)
    keep(wt, "no process cwd evidence", SWEEP_CWD="")


def test_recent_activity(wt: Worktrees) -> None:
    quiet(wt)
    os.utime(wt.admin / "index", (4_102_444_800, 4_102_444_800))
    keep(wt, "recent activity")


@pytest.mark.parametrize("ref", ["refs/worktree/wip", "refs/bisect/wip", "refs/rewritten/wip"])
def test_local_ref(wt: Worktrees, ref: str) -> None:
    git(wt.path, "update-ref", ref, "HEAD")
    quiet(wt)
    keep(wt, "worktree-local refs")


def test_reflog_only_commit(wt: Worktrees) -> None:
    git(wt.path, "switch", "--detach")
    git(wt.path, "commit", "--allow-empty", "-m", "Reflog only")
    git(wt.path, "switch", "merged")
    quiet(wt)
    keep(wt, "HEAD reflog commits outside refs")


@pytest.mark.parametrize("absent", [True, False], ids=["absent", "empty"])
def test_empty_reflog(wt: Worktrees, absent: bool) -> None:
    path = wt.admin / "logs/HEAD"
    if absent:
        path.unlink()
    else:
        path.write_bytes(b"")
    quiet(wt)
    keep(wt, "/logs/HEAD" if absent else "empty HEAD reflog")


@pytest.mark.parametrize(
    "marker",
    [
        "rebase-apply",
        "rebase-merge",
        "sequencer",
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "BISECT_LOG",
    ],
)
def test_dangling_operation_marker(wt: Worktrees, marker: str) -> None:
    (wt.admin / marker).symlink_to("missing")
    quiet(wt)
    keep(wt, f"in-progress operation `{marker}`")


def test_non_enoent_marker_error(wt: Worktrees) -> None:
    # A non-directory intermediate component reproduces ENOTDIR even when run as root.
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import runpy, sys; from pathlib import Path; "
            "runpy.run_path(sys.argv[1])['present'](Path(sys.argv[2]))",
            str(GUARD),
            str(wt.admin / "HEAD/marker"),
        ],
        env=git_env(),
        capture_output=True,
        text=True,
        timeout=TIMEOUT,
        check=False,
    )
    assert result.returncode != 0
    assert "cannot stat" in result.stderr


def test_stopped_am(wt: Worktrees) -> None:
    base = git(wt.path, "rev-parse", "HEAD").decode().strip()
    (wt.repo / "tracked").write_text("patch\n")
    git(wt.repo, "commit", "-am", "Patch")
    patch = wt.repo / "patch.mbox"
    patch.write_bytes(git(wt.repo, "format-patch", "--stdout", "-1"))
    (wt.path / "tracked").write_text("conflict\n")
    git(wt.path, "commit", "-am", "Conflict")
    with pytest.raises(subprocess.CalledProcessError):
        git(wt.path, "am", str(patch))
    assert git(wt.path, "status", "--porcelain") == b""
    quiet(wt)
    wt.pr["headRefOid"] = git(wt.path, "rev-parse", "HEAD").decode().strip()
    assert wt.pr["headRefOid"] != base
    keep(wt, "in-progress operation `rebase-apply`")


def test_filter_hides_raw_bytes(wt: Worktrees) -> None:
    name = "filtered\nname.txt"
    (wt.path / ".gitattributes").write_text("*.txt filter=constant\n")
    git(wt.path, "config", "filter.constant.clean", "sed 's/^scratch$/tracked/'")
    (wt.path / name).write_text("tracked\n")
    git(wt.path, "add", ".")
    git(wt.path, "commit", "-m", "Filter")
    wt.pr["headRefOid"] = git(wt.path, "rev-parse", "HEAD").decode().strip()
    (wt.path / name).write_text("scratch\n")
    assert git(wt.path, "status", "--porcelain", "--ignored") == b""
    quiet(wt)
    keep(wt, "filter attributes")


@pytest.mark.parametrize("kind", ["missing-tree", "missing-dotgit", "empty-admin", "wrong-target"])
def test_prune_keeps_unsafe_registration(wt: Worktrees, kind: str) -> None:
    other = wt.repo.parent / "other checkout"
    git(wt.repo, "worktree", "add", "-b", "other", str(other))
    gitdir = Path(os.fsdecode(git(other, "rev-parse", "--absolute-git-dir").strip())) / "gitdir"
    if kind == "missing-tree":
        other.rename(wt.repo.parent / "unmounted")
    elif kind == "missing-dotgit":
        git(wt.repo, "worktree", "lock", str(other))
        (other / ".git").unlink()
    elif kind == "empty-admin":
        gitdir.write_bytes(b"")
    else:
        (other / ".git").write_text(f"gitdir: {wt.admin}\n")
    quiet(wt)
    expected = {
        "missing-tree": "prunable",
        "missing-dotgit": "/.git'",
        "empty-admin": "empty gitdir",
        "wrong-target": "no matching `.git` file",
    }
    keep(wt, expected[kind])
    assert gitdir.exists()


def test_inventory_without_any_linked_worktrees(wt: Worktrees) -> None:
    git(wt.repo, "worktree", "remove", str(wt.path))
    code, (result,) = run(wt, all_paths=True)
    assert code == 0
    assert result["verdict"] == "keep"
    assert "main or bare" in str(result["reasons"])


def test_future_seam_calls_git_prune_only_in_dry_run_mode(wt: Worktrees) -> None:
    trace = wt.bin / "commands.jsonl"
    quiet(wt)
    code, (result,) = run(wt, variables={"SWEEP_RECORD_GIT": str(trace)}, borrower_gitdirs=())
    assert code == 0
    assert result["verdict"] == "eligible", result
    starts = [json.loads(line) for line in trace.read_text().splitlines()]
    assert starts[0] == [str(GIT), "--version"]
    prunes = [argv[-4:] for argv in starts if "prune" in argv]
    assert prunes
    assert all(argv == ["worktree", "prune", "--dry-run", "--verbose"] for argv in prunes)


@pytest.mark.parametrize("dependency", ["alternates", "gitdir"])
def test_borrowed_submodule_metadata(wt: Worktrees, dependency: str) -> None:
    other = wt.repo.parent / "borrowing checkout"
    git(wt.repo, "worktree", "add", "-b", "borrowing", str(other))
    git(other, "-c", "protocol.file.allow=always", "submodule", "add", str(wt.repo), "sub")
    sub = other / "sub"
    admin = Path(os.fsdecode(git(sub, "rev-parse", "--absolute-git-dir").strip()))
    if dependency == "alternates":
        objects = wt.admin / "objects"
        objects.mkdir()
        (admin / "objects/info/alternates").write_text(f"\n{admin / 'objects'}\n{objects}\n")
        reason = "another checkout borrows objects"
    else:
        target = wt.admin / "borrowed-submodule"
        git(sub, "config", "core.worktree", str(sub))
        admin.rename(target)
        (sub / ".git").write_text(f"gitdir: {target}\n")
        reason = "another checkout uses gitdir"
    quiet(wt)
    keep(wt, reason)


def commit_all(wt: Worktrees, message: str = "Update") -> None:
    """Commit everything in the candidate and point the fixture PR at the new HEAD.

    Parameters:
        wt: Worktrees, Candidate and evidence fixture.
        message: str, Commit message.
    Returns:
        None.
    Raises:
        subprocess.CalledProcessError: Git failed.
    """
    git(wt.path, "add", "-A")
    git(wt.path, "commit", "-m", message)
    wt.pr["headRefOid"] = git(wt.path, "rev-parse", "HEAD").decode().strip()


def add_submodule(wt: Worktrees, *, nested: bool = False) -> Path:
    """Initialize a submodule with a remote in the candidate and commit its gitlink.

    Parameters:
        wt: Worktrees, Candidate and evidence fixture.
        nested: bool, Give the submodule a gitlink of its own.
    Returns:
        Path: The submodule worktree
    Raises:
        subprocess.CalledProcessError: Git failed.
    """
    source = wt.repo.parent / "module-source"
    init(source)
    if nested:
        oid = git(source, "rev-parse", "HEAD").decode().strip()
        git(source, "update-index", "--add", "--cacheinfo", f"160000,{oid},inner")
        git(source, "commit", "-m", "Gitlink")
    git(wt.path, "-c", "protocol.file.allow=always", "submodule", "add", str(source), "sub")
    commit_all(wt, "Add module")
    return wt.path / "sub"


def store_of(sub: Path) -> Path:
    """Return a submodule's own metadata directory.

    Parameters:
        sub: Path, Initialized submodule worktree.
    Returns:
        Path: Its store below the candidate's admin `modules` directory
    Raises:
        subprocess.CalledProcessError: Git failed.
    """
    return Path(os.fsdecode(git(sub, "rev-parse", "--absolute-git-dir").strip()))


def passes(wt: Worktrees) -> None:
    """Assert every check passes under the test-only closed scope.

    Parameters:
        wt: Worktrees, Candidate and evidence fixture.
    Returns:
        None.
    Raises:
        AssertionError: Any check kept.
    """
    quiet(wt)
    result = closed_scope(wt)
    assert result["verdict"] == "eligible", result


def test_initialized_clean_submodule_proves_out(wt: Worktrees) -> None:
    add_submodule(wt)
    passes(wt)
    # The CLI itself still reports only the unconditional reasons.
    _, (result,) = run(wt)
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED]


@pytest.mark.parametrize("state", ["tracked edit", "untracked", "ignored data", "staged"])
def test_dirty_submodule_keeps(wt: Worktrees, state: str) -> None:
    sub = add_submodule(wt)
    if state == "tracked edit":
        (sub / "tracked").write_text("wip!!\n")
    elif state == "untracked":
        (sub / "scratch").write_text("wip!!\n")
    elif state == "ignored data":
        (sub / "ignored").write_text("data\n")
    else:
        (sub / "tracked").write_text("wip!!\n")
        git(sub, "add", "tracked")
    quiet(wt)
    keep(
        wt,
        {"tracked edit": "tracked content or mode differs", "staged": "staged changes"}.get(
            state, "untracked or ignored"
        ),
    )


def test_submodule_ignored_regenerable_path_is_allowed(wt: Worktrees) -> None:
    sub = add_submodule(wt)
    store = store_of(sub)
    (store / "info").mkdir(exist_ok=True)
    (store / "info/exclude").write_text("node_modules/\n")
    (sub / "node_modules").mkdir()
    (sub / "node_modules/dep").write_text("built\n")
    passes(wt)


@pytest.mark.parametrize(
    "state",
    [
        "moved head",
        "local branch commit",
        "recorded detached commit",
        "linked worktree",
        "reflog only commit",
        "stash",
        "custom ref",
        "alternates",
    ],
)
def test_submodule_unpublished_work_keeps(wt: Worktrees, state: str) -> None:
    sub = add_submodule(wt)
    oid = git(sub, "rev-parse", "HEAD").decode().strip()
    if state == "moved head":
        git(sub, "commit", "--allow-empty", "-m", "Local")
        reason = "submodule HEAD differs from its gitlink"
    elif state == "local branch commit":
        git(sub, "switch", "-c", "local")
        git(sub, "commit", "--allow-empty", "-m", "Local only")
        git(sub, "switch", "--detach", oid)
        reason = "submodule has local commits outside its remotes"
    elif state == "recorded detached commit":
        # The gitlink records the local commit, so `HEAD` matches it and no branch is ahead.
        git(sub, "switch", "--detach")
        git(sub, "commit", "--allow-empty", "-m", "Local only")
        commit_all(wt, "Record the local commit")
        reason = "submodule has local commits outside its remotes"
    elif state == "linked worktree":
        git(sub, "worktree", "add", "--detach", str(wt.repo.parent / "elsewhere"))
        reason = "submodule has linked worktrees"
    elif state == "reflog only commit":
        git(sub, "commit", "--allow-empty", "-m", "Discarded")
        git(sub, "reset", "--hard", oid)
        reason = "HEAD reflog commits outside refs"
    elif state == "stash":
        (sub / "tracked").write_text("wip!!\n")
        git(sub, "stash", "push")
        reason = "submodule has refs beyond branches and tags"
    elif state == "custom ref":
        git(sub, "update-ref", "refs/notes/lost", "HEAD")
        reason = "submodule has refs beyond branches and tags"
    else:
        store = store_of(sub)
        (store / "objects/info/alternates").write_text(f"{wt.repo / '.git/objects'}\n")
        reason = "submodule borrows objects via alternates"
    quiet(wt)
    keep(wt, reason)


def test_submodule_tags_are_not_counted_against_the_remotes(wt: Worktrees) -> None:
    sub = add_submodule(wt)
    oid = git(sub, "rev-parse", "HEAD").decode().strip()
    # The spec excludes tags: a fork's upstream tags are not on its remote branches, so
    # counting them would keep every worktree. A commit only a tag reaches still passes.
    git(sub, "switch", "--detach")
    git(sub, "commit", "--allow-empty", "-m", "Tagged")
    git(sub, "tag", "release")
    git(sub, "switch", "--detach", oid)
    passes(wt)


def test_submodule_conversion_filter_is_kept_and_never_run(wt: Worktrees) -> None:
    sub = add_submodule(wt)
    marker = wt.repo.parent / "clean-filter-ran"
    attrs = wt.repo.parent / "submodule-attributes"
    attrs.write_text("tracked filter=marker\n")
    git(sub, "config", "core.attributesFile", str(attrs))
    git(sub, "config", "filter.marker.clean", f"touch {quote(str(marker))}; cat")
    quiet(wt)
    keep(wt, "filter attributes on tracked paths")
    assert not marker.exists(), "the guard ran the submodule clean filter"


def test_deinitialized_submodule_retains_its_store(wt: Worktrees) -> None:
    add_submodule(wt)
    git(wt.path, "submodule", "deinit", "sub")
    quiet(wt)
    keep(wt, "retained submodule gitdir")


def test_nested_submodule_keeps(wt: Worktrees) -> None:
    add_submodule(wt, nested=True)
    quiet(wt)
    keep(wt, "nested submodule")


def test_submodule_store_outside_the_candidate_keeps(wt: Worktrees) -> None:
    sub = add_submodule(wt)
    store = store_of(sub)
    elsewhere = wt.repo.parent / "elsewhere-store"
    store.rename(elsewhere)
    (sub / ".git").write_text(f"gitdir: {elsewhere}\n")
    quiet(wt)
    keep(wt, "submodule gitdir is outside the candidate")


def test_submodule_checkout_must_be_its_own_repository(wt: Worktrees) -> None:
    sub = add_submodule(wt)
    git(sub, "config", "core.worktree", str(wt.repo.parent))
    quiet(wt)
    keep(wt, "not its own repository")


def test_submodule_store_that_is_a_linked_worktree_keeps(wt: Worktrees) -> None:
    sub = add_submodule(wt)
    store = store_of(sub)
    common = store.parent / "common"
    store.rename(common)
    # The common directory holds the objects but no `HEAD`; the checkout's own gitdir
    # below it names it through `commondir`, so every per-store check misses the objects.
    (common / "HEAD").rename(common / "HEAD.orig")
    linked = common / "worktrees/sub"
    linked.mkdir(parents=True)
    (linked / "HEAD").write_text((common / "HEAD.orig").read_text())
    (linked / "commondir").write_text("../..\n")
    (linked / "gitdir").write_text(f"{sub / '.git'}\n")
    (sub / ".git").write_text(f"gitdir: {linked}\n")
    quiet(wt)
    keep(wt, "not its own repository")


def test_submodule_with_embedded_gitdir_keeps(wt: Worktrees) -> None:
    sub = add_submodule(wt)
    git(wt.path, "submodule", "deinit", "-f", "sub")
    shutil.rmtree(wt.admin / "modules")
    git(sub, "init", "--template=")
    quiet(wt)
    keep(wt, "submodule gitdir is embedded in its worktree")


def record_gitlink(wt: Worktrees) -> None:
    """Commit a gitlink at `sub` without initializing the submodule.

    Parameters:
        wt: Worktrees, Candidate and evidence fixture.
    Returns:
        None.
    Raises:
        subprocess.CalledProcessError: Git failed.
    """
    head = str(wt.pr["headRefOid"])
    git(wt.path, "update-index", "--add", "--cacheinfo", f"160000,{head},sub")
    git(wt.path, "commit", "-m", "Record a gitlink")
    wt.pr["headRefOid"] = git(wt.path, "rev-parse", "HEAD").decode().strip()


def test_uninitialized_gitlink_needs_nothing(wt: Worktrees) -> None:
    record_gitlink(wt)
    passes(wt)
    (wt.path / "sub").mkdir()
    passes(wt)


@pytest.mark.parametrize("kind", ["file", "symlink"])
def test_gitlink_path_with_content_but_no_repository_keeps(wt: Worktrees, kind: str) -> None:
    record_gitlink(wt)
    if kind == "file":
        (wt.path / "sub").mkdir()
        (wt.path / "sub/data").write_text("unsaved\n")
    else:
        (wt.path / "sub").symlink_to(wt.repo.parent)
    quiet(wt)
    keep(wt, "gitlink path holds files but no repository")


@pytest.mark.parametrize("marker", GUARD_MODULE["OPERATIONS"])
def test_submodule_operation_in_progress_keeps(wt: Worktrees, marker: str) -> None:
    sub = add_submodule(wt)
    (store_of(sub) / marker).write_text("pending\n")
    quiet(wt)
    keep(wt, f"in-progress operation `{marker}`")


def test_submodule_stopped_am_keeps(wt: Worktrees) -> None:
    sub = add_submodule(wt)
    (sub / "tracked").write_text("changed upstream\n")
    git(sub, "commit", "-am", "Patch source")
    patch = git(sub, "format-patch", "--stdout", "-1")
    git(sub, "reset", "--hard", "HEAD~1")
    # A patch whose context no longer matches stops `git am`, which leaves `HEAD`, the
    # index and the worktree as they were and the patches only in the store.
    (wt.repo.parent / "patch.mbox").write_bytes(patch.replace(b"saved", b"gone"))
    with pytest.raises(subprocess.CalledProcessError):
        git(sub, "am", str(wt.repo.parent / "patch.mbox"))
    assert (store_of(sub) / "rebase-apply").is_dir()
    quiet(wt)
    keep(wt, "in-progress operation `rebase-apply`")


@pytest.mark.parametrize("kind", ["grafts", "shallow"])
def test_submodule_with_rewritten_or_cut_history_keeps(wt: Worktrees, kind: str) -> None:
    sub = add_submodule(wt)
    store = store_of(sub)
    (store / "info").mkdir(exist_ok=True)
    (store / ("info/grafts" if kind == "grafts" else "shallow")).write_text("")
    quiet(wt)
    keep(wt, "submodule history is grafted or shallow")


@pytest.mark.parametrize("where", ["hidden", "logs/hidden"])
def test_store_hidden_below_a_proven_store_keeps(wt: Worktrees, where: str) -> None:
    add_submodule(wt)
    git(wt.repo, "init", "--bare", "--template=", str(wt.admin / "modules/sub" / where))
    quiet(wt)
    keep(wt, "retained submodule gitdir")


def test_symlink_in_the_module_stores_keeps(wt: Worktrees) -> None:
    (wt.admin / "modules").mkdir()
    (wt.admin / "modules/alias").symlink_to(wt.repo.parent)
    quiet(wt)
    keep(wt, "cannot verify symlinked Git metadata")


def test_large_module_store_tree_keeps(wt: Worktrees) -> None:
    (wt.admin / "modules/a/b").mkdir(parents=True)
    quiet(wt)
    keep(wt, "incomplete submodule store scan", SWEEP_ENTRY_LIMIT="1")


@pytest.mark.parametrize(
    ("states", "reason"),
    [
        ("[]", "upstream not checked"),
        ('[{"state":"CLOSED"}]', "no unique merged PR"),
        ('[{"state":"MERGED","number":123},{"state":"OPEN","number":456}]', "open PR"),
    ],
)
def test_only_a_unique_merged_pr_can_authorize(wt: Worktrees, states: str, reason: str) -> None:
    quiet(wt)
    keep(wt, reason, SWEEP_LIST=states)


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("state", "CLOSED"),
        ("headRefName", "another"),
        ("headRepository", {"name": "another"}),
        ("headRepositoryOwner", {"login": "fork"}),
        ("headRefOid", "bad-oid"),
    ],
)
def test_pr_identity_mismatch(wt: Worktrees, field: str, value: object) -> None:
    wt.pr[field] = value
    quiet(wt)
    keep(wt, "PR identity mismatch")


@pytest.mark.parametrize(
    "field", ["state", "headRefName", "headRepository", "headRepositoryOwner", "headRefOid", "url"]
)
def test_pr_identity_missing_field(wt: Worktrees, field: str) -> None:
    del wt.pr[field]
    quiet(wt)
    keep(wt, field)


def test_pr_head_cannot_hide_unpushed_commit(wt: Worktrees) -> None:
    git(wt.path, "commit", "--allow-empty", "-m", "Not pushed")
    quiet(wt)
    keep(wt, "PR identity mismatch")


def test_pr_url_host_must_agree(wt: Worktrees) -> None:
    wt.pr["url"] = "https://another.example/owner/project/pull/123"
    quiet(wt)
    keep(wt, "PR URL host mismatch")


def test_actual_push_host_not_fetch_host_is_checked(wt: Worktrees) -> None:
    git(wt.path, "remote", "set-url", "--push", "origin", "git@another.example:source/project.git")
    quiet(wt)
    keep(wt, "PR identity mismatch")


@pytest.mark.parametrize(
    ("base", "variables"), [("forge.example/owner/project", {}), (BASE, {"GH_HOST": "forge.example"})]
)
def test_future_seam_accepts_enterprise_pr_host(wt: Worktrees, base: str, variables: dict[str, str]) -> None:
    git(wt.path, "remote", "set-url", "origin", "git@forge.example:source/project.git")
    wt.pr["url"] = "https://forge.example/owner/project/pull/123"
    quiet(wt)
    code, (result,) = run(wt, base=base, variables=variables, borrower_gitdirs=())
    assert code == 0
    assert result["verdict"] == "eligible", result


@pytest.mark.parametrize(
    ("states", "reason"),
    [("{}", "PR list is incomplete"), ('[{"state":"MERGED","number":0}]', "invalid PR number")],
)
def test_unverifiable_pr_info_keeps(wt: Worktrees, states: str, reason: str) -> None:
    quiet(wt)
    keep(wt, reason, SWEEP_LIST=states)


def test_command_diagnostics_including_whitespace_keep(wt: Worktrees) -> None:
    quiet(wt)
    keep(wt, "failed (0)", SWEEP_WARNING=" \n")


@pytest.mark.parametrize(
    ("url", "pr_list", "reason"),
    [
        ("git@github.com:source/project.git", "[]", "upstream not checked"),
        ("https://github.com/source/project.git", "[]", "upstream not checked"),
        (
            "git@github.com:source/project.git",
            '[{"number": 123, "state": "MERGED"}]',
            "`git status` was not run",
        ),
    ],
)
def test_remote_bearing_candidate_never_runs_configured_programs(
    wt: Worktrees, url: str, pr_list: str, reason: str
) -> None:
    git(wt.path, "remote", "set-url", "origin", url)
    git(wt.path, "config", "branch.merged.remote", "origin")
    git(wt.path, "config", "branch.merged.merge", "refs/heads/merged")
    markers = []
    for key in ("core.sshCommand", "credential.helper", "core.fsmonitor"):
        marker = wt.bin / f"{key}.ran"
        markers.append(marker)
        adapter(
            wt.bin,
            key,
            f"from pathlib import Path\nPath({str(marker)!r}).touch()\n",
        )
        git(wt.path, "config", key, str(wt.bin / key))
    quiet(wt)
    code, (result,) = run(wt, variables={"SWEEP_LIST": pr_list})
    assert not [marker for marker in markers if marker.exists()]
    assert code == 0
    assert result["verdict"] == "keep"
    assert reason in str(result["reasons"])


def test_open_pr_remains_a_hold(wt: Worktrees) -> None:
    quiet(wt)
    keep(wt, "open PR", SWEEP_LIST='[{"state":"OPEN"}]')


def track_upstream(wt: Worktrees, remote: str = "origin") -> None:
    """Configure `merged` to track `<remote>/merged` without fetching.

    Parameters:
        wt: Worktrees, Candidate checkout.
        remote: str, Configured upstream remote name.
    Returns:
        None.
    Raises:
        subprocess.SubprocessError: Git setup failed.
    """
    git(wt.path, "config", "branch.merged.remote", remote)
    git(wt.path, "config", "branch.merged.merge", "refs/heads/merged")


@pytest.mark.parametrize(
    ("setup", "reason"),
    [
        ("none", "local upstream unavailable: no configured remote upstream"),
        ("dot", "local upstream unavailable: no configured remote upstream"),
        ("tag merge", "local upstream unavailable: no configured remote upstream"),
        ("not fetched", "local upstream unavailable: `git rev-parse --symbolic-full-name` failed (128)"),
        (
            "local mapping",
            "local upstream unavailable: upstream is not a remote-tracking ref: 'refs/heads/mirror/merged'",
        ),
        ("ahead", "local graph: HEAD has commits outside fetched `refs/remotes/origin/merged`"),
        ("non-UTF-8 merge", "local upstream unavailable: non-UTF-8 upstream config or ref"),
        ("missing object", "local upstream unavailable: `git rev-list --end-of-options` failed (128)"),
        ("contains", "local graph: fetched `refs/remotes/origin/merged` contains HEAD"),
    ],
)
def test_no_pr_reports_fetched_upstream_evidence(wt: Worktrees, setup: str, reason: str) -> None:
    head = git(wt.path, "rev-parse", "HEAD").decode().strip()
    if setup == "dot":
        track_upstream(wt, ".")
    elif setup == "tag merge":
        track_upstream(wt)
        git(wt.path, "config", "branch.merged.merge", "refs/tags/merged")
    elif setup == "local mapping":
        track_upstream(wt)
        git(wt.path, "config", "remote.origin.fetch", "+refs/heads/*:refs/heads/mirror/*")
        git(wt.repo, "update-ref", "refs/heads/mirror/merged", head)
    elif setup == "non-UTF-8 merge":
        track_upstream(wt)
        git(wt.path, "config", "branch.merged.merge", os.fsdecode(b"refs/heads/\xff"))
    elif setup != "none":
        track_upstream(wt)
    if setup in {"ahead", "contains"}:
        git(wt.repo, "update-ref", "refs/remotes/origin/merged", head)
    if setup == "ahead":
        git(wt.path, "commit", "--allow-empty", "-m", "Not fetched upstream")
    if setup == "missing object":
        (wt.repo / ".git/refs/remotes/origin").mkdir(parents=True)
        (wt.repo / ".git/refs/remotes/origin/merged").write_text("1" * len(head) + "\n")
    quiet(wt)
    keep(wt, f"no PR; live upstream not checked; {reason}", SWEEP_LIST="[]")


def test_no_pr_with_fetched_upstream_stays_keep_under_closed_scope(wt: Worktrees) -> None:
    track_upstream(wt)
    git(wt.repo, "update-ref", "refs/remotes/origin/merged", "HEAD")
    quiet(wt)
    code, (result,) = run(wt, variables={"SWEEP_LIST": "[]"}, borrower_gitdirs=())
    assert code == 0
    assert result["verdict"] == "keep", result
    assert "contains HEAD" in str(result["reasons"])


@pytest.mark.parametrize("upstream_ahead", [True, False])
def test_fetched_upstream_containment_follows_descendant_direction(
    wt: Worktrees, upstream_ahead: bool
) -> None:
    """Upstream descending from HEAD contains it; HEAD descending from upstream does not."""
    track_upstream(wt)
    head = git(wt.path, "rev-parse", "HEAD").decode().strip()
    tree = git(wt.path, "rev-parse", "HEAD^{tree}").decode().strip()
    child = git(wt.path, "commit-tree", tree, "-p", head, "-m", "Descendant").decode().strip()
    if upstream_ahead:
        git(wt.repo, "update-ref", "refs/remotes/origin/merged", child)
        reason = "local graph: fetched `refs/remotes/origin/merged` contains HEAD"
    else:
        git(wt.repo, "update-ref", "refs/remotes/origin/merged", head)
        git(wt.path, "update-ref", "refs/heads/merged", child)
        reason = "local graph: HEAD has commits outside fetched `refs/remotes/origin/merged`"
    quiet(wt)
    keep(wt, f"no PR; live upstream not checked; {reason}", SWEEP_LIST="[]")


def test_fetched_upstream_check_runs_no_configured_transport(wt: Worktrees) -> None:
    """No configured transport, helper or askpass runs while reading fetched evidence.

    Note: every marker adapter only touches its file and speaks no Git protocol, so the
    positive-control `git ls-remote` fails by design. Only `core.sshCommand` is proven live
    there; the other keys guard against future code paths, not this control.
    """
    git(wt.path, "remote", "set-url", "origin", "ssh://git@forge.example/source/project.git")
    track_upstream(wt)
    git(wt.repo, "update-ref", "refs/remotes/origin/merged", "HEAD")
    markers = {}
    for key in ("core.sshCommand", "credential.helper", "core.askPass", "remote.origin.uploadpack"):
        marker = wt.bin / f"{key}.ran"
        markers[key] = marker
        adapter(wt.bin, key, f"from pathlib import Path\nPath({str(marker)!r}).touch()\n")
        git(wt.path, "config", key, str(wt.bin / key))
    quiet(wt)
    keep(wt, "local graph: fetched `refs/remotes/origin/merged` contains HEAD", SWEEP_LIST="[]")
    assert not [marker for marker in markers.values() if marker.exists()]
    # Positive control: a live upstream probe in the same checkout runs the configured transport.
    live = subprocess.run(
        [str(GIT), "-C", str(wt.path), "ls-remote", "origin"],
        env=git_env(),
        timeout=TIMEOUT,
        capture_output=True,
        check=False,
    )
    assert live.returncode != 0
    assert markers["core.sshCommand"].exists()


@pytest.mark.parametrize("version", ["git version 2.35.1", "unknown"])
def test_unsafe_git_keeps_before_inventory(
    wt: Worktrees,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    version: str,
) -> None:
    guard = runpy.run_path(str(GUARD))
    calls = wt.bin / "git-calls"
    adapter(
        wt.bin,
        "git",
        "import json, sys\nfrom pathlib import Path\n"
        f"with Path({str(calls)!r}).open('a') as receipt:\n"
        "    receipt.write(json.dumps(sys.argv[1:]) + '\\n')\n"
        f"print({version!r})\n",
    )
    monkeypatch.setattr(os, "environ", git_env())
    monkeypatch.setattr(sys, "argv", [str(GUARD), str(wt.repo), BASE, "--worktree", str(wt.path)])
    assert (
        guard["main"](
            git_binary=str(wt.bin / "git"),
            gh_binary=str(wt.bin / "gh"),
            lsof_binary=str(wt.bin / "lsof"),
        )
        == 1
    )
    assert [json.loads(line) for line in calls.read_text().splitlines()] == [["--version"]]
    record = json.loads(capsys.readouterr().out)
    assert record["verdict"] == "keep"
    assert "git too old to neutralize fsmonitor safely" in str(record["reasons"])


def test_child_path_contains_only_absolute_entries(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PATH", os.pathsep.join((".", "/usr/bin", "", "tools", "/usr/sbin")))
    value = GUARD_MODULE["out"](
        Path(sys.executable), "capture child PATH", "-c", "import os; print(os.environ['PATH'])"
    )
    assert value.decode().strip() == os.pathsep.join(("/usr/bin", "/usr/sbin"))


@pytest.mark.parametrize("tool", ["git", "gh", "lsof"])
def test_child_does_not_inherit_injection_variables(
    monkeypatch: pytest.MonkeyPatch, tool: str, tmp_path: Path
) -> None:
    vars_to_drop = {
        "GIT_TRACE2_EVENT": "/unused/trace.json",
        "GIT_EXTERNAL_DIFF": "/unused/diff",
        "GIT_CONFIG_COUNT": "1",
        "GIT_CONFIG_KEY_0": "core.fsmonitor",
        "GIT_DIR": "/unused/repo",
        "GIT_WORK_TREE": "/unused/worktree",
        "GIT_INDEX_FILE": "/unused/index",
        "GIT_EXEC_PATH": "/unused/tools",
        "LD_PRELOAD": "/unused/library.so",
        "DYLD_INSERT_LIBRARIES": "/unused/library.dylib",
        "PYTHONPATH": "/unused/python",
    }
    common = {
        "PATH": "/usr/bin",
        "HOME": str(tmp_path / "fixture-home"),
        "LANG": "C",
        "LC_ALL": "C",
        "TMPDIR": "/tmp",
    }
    gh_auth = {
        "GH_TOKEN": "synthetic-token",
        "GITHUB_TOKEN": "synthetic-fallback",
        "GH_HOST": "example.invalid",
        "GH_CONFIG_DIR": "/unused/gh",
        "HTTPS_PROXY": "http://proxy.invalid",
        "HTTP_PROXY": "http://proxy.invalid",
        "NO_PROXY": "localhost",
    }
    git_safety = {
        "GIT_NO_LAZY_FETCH": "1",
        "GIT_ALLOW_PROTOCOL": "",
        "GIT_NO_REPLACE_OBJECTS": "1",
        "GIT_TERMINAL_PROMPT": "0",
    }
    monkeypatch.setattr(os, "environ", common | gh_auth | vars_to_drop | {"GIT_ALLOW_PROTOCOL": "ssh"})
    extra = {"git": git_safety, "gh": gh_auth | {"GH_PROMPT_DISABLED": "1"}, "lsof": {}}

    def capture_env(
        cmd: list[str], *, env: dict[str, str], **kwargs: object
    ) -> subprocess.CompletedProcess[bytes]:
        assert env == common | extra[tool]
        return subprocess.CompletedProcess(cmd, 0, b"", b"")

    monkeypatch.setattr(subprocess, "run", capture_env)
    GUARD_MODULE["out"](Path(sys.executable), "capture child environment", "-V", tool=tool)


def test_command_boundary(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    guard = runpy.run_path(str(GUARD))
    with pytest.raises(guard["KeepError"], match="missing"):
        guard["binary"](("git", str(tmp_path / "not-installed")), "git")
    with pytest.raises(guard["KeepError"], match=r"explicit label.*failed"):
        guard["out"](Path(sys.executable), "explicit label", "-c", "print(' ')", silent=True)

    def timed_out(*args: object, **kwargs: object) -> None:
        """Simulate a timeout at the subprocess boundary.

        Parameters:
            args: object, Ignored positional arguments.
            kwargs: object, Ignored keyword arguments.
        Returns:
            None.
        Raises:
            subprocess.TimeoutExpired: Always.
        """
        raise subprocess.TimeoutExpired(sys.executable, 30)

    with monkeypatch.context() as patch:
        patch.setattr(subprocess, "run", timed_out)
        with pytest.raises(guard["KeepError"], match="timed out"):
            guard["out"](Path(sys.executable), "python", "-V")


def test_malformed_evidence_parsers() -> None:
    guard = runpy.run_path(str(GUARD))
    with pytest.raises(guard["KeepError"], match="malformed attribute scan"):
        guard["check_attributes"](b"broken\0")


def test_incomplete_borrower_scan_keeps(wt: Worktrees, monkeypatch: pytest.MonkeyPatch) -> None:
    guard = runpy.run_path(str(GUARD))
    with monkeypatch.context() as patch:
        patch.setattr(os, "environ", git_env())
        with pytest.raises(OSError, match="No such file or directory"):
            guard["check_borrowed"](wt.path, wt.admin, wt.bin / "missing", [])
        records = [(wt.repo, []), (wt.repo, []), (wt.path, [])]
        guard["check_borrowed"](wt.path, wt.admin, wt.repo / ".git", records)
        with pytest.raises(guard["KeepError"], match="not a linked worktree"):
            guard["assess"](wt.path, wt.bin, records, None, 0, notes=[])


def test_borrower_named_in_disconnected_module_config(wt: Worktrees) -> None:
    module = wt.admin / "modules/disconnected"
    module.mkdir(parents=True)
    git(module, "init", "--bare", "--template=")
    git(module, "config", "core.worktree", str(wt.repo))
    quiet(wt)
    keep(wt, "another checkout uses gitdir")


def test_future_seam_accepts_valid_nonborrowing_alternate(wt: Worktrees) -> None:
    info = wt.repo / ".git/objects/info"
    (info / "alternates").write_text(f"{wt.bin}\n")
    quiet(wt)
    code, (result,) = run(wt, borrower_gitdirs=())
    assert code == 0
    assert result["verdict"] == "eligible", result


def test_symlinked_borrower_store_keeps(wt: Worktrees) -> None:
    (wt.admin / "modules").symlink_to(wt.bin)
    quiet(wt)
    keep(wt, "cannot verify symlinked Git metadata")


@pytest.mark.parametrize("suffix", [b"lock damaged\0\0", b"locked\0locked\0\0", b"truncated"])
def test_unrecognized_inventory_evidence_keeps(wt: Worktrees, suffix: bytes) -> None:
    # Mutate actual Git output at the parser boundary, not the Git executable.
    quiet(wt)
    code, (result,) = run(wt, inventory_suffix=suffix)
    assert code == 1
    assert result["verdict"] == "keep"
    assert "inventory" in str(result["reasons"])


def test_future_seam_git_resolution_never_uses_path(wt: Worktrees) -> None:
    marker = wt.bin / "fake-git-ran"
    adapter(wt.bin, "git", f"from pathlib import Path\nPath({str(marker)!r}).touch()\n")
    quiet(wt)
    code, (result,) = run(wt, borrower_gitdirs=())
    assert not marker.exists()
    assert code == 0
    assert result["verdict"] == "eligible", result


def test_external_borrower_scope_is_required(wt: Worktrees) -> None:
    borrower = wt.repo.parent / "external"
    init(borrower)
    objects = wt.admin / "objects"
    objects.mkdir()
    gitdir = borrower / ".git"
    (gitdir / "objects/info/alternates").write_text(f"{objects}\n")
    assert os.fsencode(borrower) not in git(wt.repo, "worktree", "list", "--porcelain", "-z")
    quiet(wt)
    for roots, reason in [(None, "complete external borrower scope"), ((gitdir,), "borrows objects")]:
        code, (result,) = run(wt, borrower_gitdirs=roots)
        assert code == 0
        assert result["verdict"] == "keep"
        assert reason in str(result["reasons"])


@pytest.mark.parametrize("kind", ["file", "directory"])
def test_nested_repo_stash_is_not_visible_to_outer_status(wt: Worktrees, kind: str) -> None:
    src = wt.path / "src"
    src.mkdir()
    tracked = src / "tracked"
    tracked.write_text("saved\n")
    git(wt.path, "add", "src")
    git(wt.path, "commit", "-m", "Track src")
    wt.pr["headRefOid"] = git(wt.path, "rev-parse", "HEAD").decode().strip()
    opts = ("--separate-git-dir", str(wt.repo.parent / "nested-admin")) if kind == "file" else ()
    git(src, "init", "--template=", *opts)
    git(src, "add", "tracked")
    git(src, "commit", "-m", "Nested base")
    tracked.write_text("stash this\n")
    git(src, "stash", "push")
    assert git(src, "stash", "list")
    assert git(wt.path, "status", "--porcelain", "--ignored") == b""
    quiet(wt)
    keep(wt, "nested Git metadata")


def test_filter_activated_after_attribute_scan_is_not_run(wt: Worktrees) -> None:
    marker = wt.bin / "clean-filter-ran"
    adapter(
        wt.bin,
        "mark-clean",
        f"import sys\nfrom pathlib import Path\nPath({str(marker)!r}).touch()\n"
        "sys.stdout.buffer.write(sys.stdin.buffer.read())\n",
    )
    git(wt.path, "config", "filter.mark.clean", quote(str(wt.bin / "mark-clean")))
    (wt.path / "tracked").write_text("changed after checkout\n")
    attributes = wt.repo / ".git/info/attributes"
    attributes.parent.mkdir(exist_ok=True)
    quiet(wt)
    code, (result,) = run(
        wt,
        borrower_gitdirs=None,
        variables={"SWEEP_ACTIVATE_FILTER": str(attributes)},
    )
    assert attributes.read_text().strip() == "tracked filter=mark"
    assert not marker.exists()
    assert code == 0
    assert result["verdict"] == "keep"
    assert "tracked content or mode differs from index: b'tracked'" in str(result["reasons"])


@pytest.mark.parametrize("attr", ["text eol=lf", "text=auto"])
def test_mixed_endings_are_hidden_by_status(wt: Worktrees, attr: str) -> None:
    attrs = wt.path / ".gitattributes"
    attrs.write_text(f"tracked {attr}\n")
    target = wt.path / "tracked"
    target.write_bytes(b"one\ntwo\n")
    git(wt.path, "add", ".")
    git(wt.path, "commit", "-m", "Normalize line endings")
    wt.pr["headRefOid"] = git(wt.path, "rev-parse", "HEAD").decode().strip()
    target.write_bytes(b"one\r\ntwo\n")
    git(wt.path, "-c", "core.safecrlf=false", "add", "--renormalize", "tracked")
    assert git(wt.path, "-c", "core.safecrlf=false", "status", "--porcelain") == b""
    quiet(wt)
    keep(wt, "built-in conversion attributes")


@pytest.mark.parametrize("non_lf", [b"one\r\ntwo\r\n", b"one\r\ntwo\n"])
@pytest.mark.parametrize("reverse", [False, True])
def test_index_and_worktree_line_endings_differ_without_attributes(
    wt: Worktrees, non_lf: bytes, reverse: bool
) -> None:
    target = wt.path / "tracked"
    lf = b"one\ntwo\n"
    indexed, current = (non_lf, lf) if reverse else (lf, non_lf)
    target.write_bytes(indexed)
    git(wt.path, "add", "tracked")
    git(wt.path, "commit", "-m", "Record raw line endings")
    wt.pr["headRefOid"] = git(wt.path, "rev-parse", "HEAD").decode().strip()
    target.write_bytes(current)
    quiet(wt)
    keep(wt, "index and worktree line endings differ: b'tracked'")


@pytest.mark.parametrize(
    ("raw", "reason"),
    [(b"truncated", "incomplete"), (b"bad\tpath\0", "malformed"), (b"i/lf w/lf attr/\t\0", "malformed")],
)
def test_malformed_line_ending_inventory_keeps(raw: bytes, reason: str) -> None:
    with pytest.raises(GUARD_MODULE["KeepError"], match=f"{reason} line-ending inventory"):
        GUARD_MODULE["check_eol"](raw)


@pytest.mark.parametrize(("key", "value"), [("autocrlf", "input"), ("eol", "crlf"), ("safecrlf", "warn")])
def test_effective_conversion_cfg_keeps(wt: Worktrees, key: str, value: str) -> None:
    git(wt.path, "config", f"core.{key}", value)
    quiet(wt)
    keep(wt, f"conversion config: core.{key}")


def test_file_written_during_pr_view_keeps(wt: Worktrees) -> None:
    recovery = wt.path / "ignored"
    quiet(wt)
    keep(wt, "untracked or ignored paths", SWEEP_WRITE_DURING_VIEW=str(recovery))
    assert recovery.read_text() == "recovery"


def test_old_reflog_oid_protects_detached_commit(wt: Worktrees) -> None:
    git(wt.path, "switch", "--detach")
    git(wt.path, "commit", "--allow-empty", "-m", "Detached work")
    oid = git(wt.path, "rev-parse", "HEAD").strip()
    git(wt.path, "switch", "merged")
    git(wt.path, "reflog", "delete", "HEAD@{1}")
    assert oid not in git(wt.path, "reflog", "show", "--format=%H", "HEAD")
    assert any(line.startswith(oid + b" ") for line in (wt.admin / "logs/HEAD").read_bytes().splitlines())
    quiet(wt)
    keep(wt, "HEAD reflog commits outside refs")


@pytest.mark.parametrize(
    ("data", "reason"),
    [
        (b"truncated", "incomplete"),
        (b"garbage\n", "malformed HEAD reflog record"),
        (b"0 0 name <a@b> 123 +0000\n", "malformed HEAD reflog OID"),
        (b"0" * 64 + b" {head} name <a@b> 123 +0000\n", "malformed HEAD reflog OID"),
        (b"0" * 40 + b" {head} name <a@b> 123 +0000\t\xff\n", "non-UTF-8 HEAD reflog"),
        (b"0" * 40 + b" {head} n\0ame <a@b> 123 +0000\n", "malformed HEAD reflog record"),
        (b"0" * 40 + b" " + b"0" * 40 + b" name <a@b> 123 +0000\n", "no HEAD reflog commit evidence"),
    ],
)
def test_incomplete_nonempty_head_reflog_keeps(wt: Worktrees, data: bytes, reason: str) -> None:
    (wt.admin / "logs/HEAD").write_bytes(data.replace(b"{head}", git(wt.path, "rev-parse", "HEAD").strip()))
    if data == b"garbage\n":
        branch_log = wt.repo / ".git/logs/refs/heads/merged"
        branch_log.unlink()
        assert git(wt.path, "reflog", "show", "--format=%H", "HEAD") == b""
    quiet(wt)
    keep(wt, reason)


def test_incomplete_nested_scan_keeps(wt: Worktrees) -> None:
    quiet(wt)
    keep(wt, "incomplete nested repository scan", SWEEP_ENTRY_LIMIT="1")


def test_nested_registered_checkout_keeps(wt: Worktrees) -> None:
    git(wt.repo, "worktree", "add", "-b", "nested", str(wt.path / "nested"))
    quiet(wt)
    keep(wt, "another checkout is inside the candidate")


def test_lock_during_remote_proof_keeps(wt: Worktrees) -> None:
    quiet(wt)
    keep(wt, "inventory or HEAD changed", SWEEP_LOCK_DURING_VIEW=str(wt.admin / "locked"))
    assert b"\0locked locked during remote proof\0" in git(wt.repo, "worktree", "list", "--porcelain", "-z")


@pytest.mark.parametrize(
    "raw",
    [
        b"worktree Relative\0bare\0\0",
        b"worktree /absolute\0HEAD bad\0\0",
        b"worktree /absolute\0HEAD " + b"1" * 40 + b"\0branch refs/heads/\0\0",
        b"worktree /absolute\0HEAD " + b"1" * 40 + b"\0branch refs/heads/bad-\xff\0\0",
    ],
)
def test_invalid_inventory_identity_keeps(raw: bytes) -> None:
    guard = runpy.run_path(str(GUARD))
    with pytest.raises(guard["KeepError"], match="invalid worktree inventory"):
        guard["parse_inventory"](raw, 40)


@pytest.mark.parametrize("separator", [b"\n", b"\r", b"\0"])
def test_inventory_ref_name_rejects_embedded_separator(separator: bytes) -> None:
    oid = b"HEAD " + b"1" * 40
    branch = b"branch refs/heads/left" + separator + b"right"
    raw = b"worktree /absolute\0" + oid + b"\0" + branch + b"\0\0"
    with pytest.raises(GUARD_MODULE["KeepError"], match="ref-name separator"):
        GUARD_MODULE["validate_fields"]([oid, branch], 40)
    with pytest.raises(GUARD_MODULE["KeepError"], match="worktree inventory"):
        GUARD_MODULE["parse_inventory"](raw, 40)


@pytest.mark.parametrize(("storage", "width", "wrong_width"), [("sha1", 40, 64), ("sha256", 64, 40)])
def test_inventory_requires_storage_oid_width(
    tmp_path: Path, storage: str, width: int, wrong_width: int
) -> None:
    git(tmp_path, "init", "--template=", f"--object-format={storage}")
    git(tmp_path, "commit", "--allow-empty", "-m", "Base")
    raw = git(tmp_path, "worktree", "list", "--porcelain", "-z")
    assert GUARD_MODULE["inventory"](tmp_path) == GUARD_MODULE["parse_inventory"](raw, width)
    with pytest.raises(GUARD_MODULE["KeepError"], match="inventory identity"):
        GUARD_MODULE["parse_inventory"](raw, wrong_width)


def test_shipped_skills_keep_sweep_and_handback_separate() -> None:
    skills = GUARD.parent.parent
    worker = (GUARD.parent / "SKILL.md").read_text()
    parent = (skills / "get-it-merged/SKILL.md").read_text()
    contract = (skills / "shipping-contract/SKILL.md").read_text()
    for caller in (worker, parent):
        assert "`Worktree sweep` rule in `/skill:shipping-contract`" in caller
        assert "`Workspace hygiene` in `/skill:shipping-contract`" in caller
    assert "Each worker removes its own disposable artifacts" in contract
    assert "A `keep` verdict never authorizes deletion" in parent
    assert "A `keep` verdict never authorizes deletion" in contract
    assert "not remove worktrees or branches through the guard" in contract

    full = " ".join(contract.replace("`", "").split())
    prose = full[full.index("Worktree sweep") : full.index("Axes:")]
    assert "report only the guard's reasons and any status evidence it already collected" in prose
    warning = (
        "Never run a standalone git status (or git diff) on a retained worktree to fill in "
        "sweep report evidence: it can run configured filters."
    )
    assert warning in prose
    remaining = prose.replace(warning, "")
    assert "git status" not in remaining
    assert "git diff" not in remaining
    # Callers never inspect a retained worktree; only the conflict section's own checks are allowed.
    for caller in (worker, parent):
        stray = " ".join(caller.replace("`", "").split())
        for allowed in ("git diff --check", "git diff --cached --no-renames --no-relative --name-only HEAD"):
            stray = stray.replace(allowed, "")
        assert "git status" not in stray
        assert "git diff" not in stray


def test_shipped_program_uses_python_38_grammar() -> None:
    ast.parse(GUARD.read_text(), feature_version=(3, 8))


UNKNOWN_SCOPE = "cannot establish a complete external borrower scope"
NOT_COLLECTED = "status not collected: `git status` was not run"


def scanned(wt: Worktrees, *roots: Path, **kwargs: Any) -> tuple[int, dict[str, object]]:
    """Run the real CLI with declared scan roots and return the single verdict.

    Parameters:
        wt: Worktrees, Checkout and evidence fixture.
        roots: Path, Directories passed as `--scan-root`.
        kwargs: Any, Extra `run` controls.
    Returns:
        tuple[int, dict[str, object]]: Exit status and the candidate's verdict record.
    Raises:
        AssertionError: The child wrote diagnostics or did not report exactly one verdict.
    """
    args = [arg for root in roots for arg in ("--scan-root", str(root))]
    code, (result,) = run(wt, *args, **kwargs)
    return code, result


def first_reason(result: dict[str, object]) -> object:
    """Return the first keep reason of a verdict record.

    Parameters:
        result: dict[str, object], Decoded verdict record.
    Returns:
        object: The first reason
    Raises:
        AssertionError: The record has no list of reasons.
    """
    reasons = result["reasons"]
    assert isinstance(reasons, list)
    return reasons[0]


def test_clean_scan_root_walk_keeps_the_unknown_scope_reason(wt: Worktrees) -> None:
    quiet(wt)
    code, result = scanned(wt, wt.repo.parent)
    assert code == 0
    assert result["verdict"] == "keep"
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED]


def test_without_scan_root_scope_stays_unknown(wt: Worktrees) -> None:
    quiet(wt)
    code, result = scanned(wt)
    assert code == 0
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED]


def test_other_hold_after_clean_scan_keeps_unknown_scope_too(wt: Worktrees) -> None:
    (wt.path / "untracked").touch()
    quiet(wt)
    code, result = scanned(wt, wt.repo.parent)
    assert code == 0
    listing = b"untracked\0"
    assert result["reasons"] == [UNKNOWN_SCOPE, f"untracked or ignored paths: {listing!r}"]


BORROWERS = {
    "alternates": "borrows objects via",
    "relative-alternates": "borrows objects via",
    "crlf-alternates": "borrows objects via",
    "alternates-below-admin": "borrows objects via",
    "quoted-alternates": "unsupported alternates entry",
    "fifo-alternates": "not a regular file",
    "gitdir-file": "gitdir file points into",
    "relative-gitdir-file": "gitdir file points into",
    "crlf-gitdir-file": "gitdir file points into",
    "fifo-gitdir-file": "not a regular file",
    "core-worktree": "core.worktree points into",
    "included-core-worktree": "core.worktree points into",
    "conditional-core-worktree": "core.worktree points into",
    "commondir": "commondir points into",
    "crlf-commondir": "commondir points into",
    "garbled-gitdir-file": "unparseable",
    "symlinked-git": "cannot verify symlinked Git metadata",
    "symlinked-info": "cannot verify symlinked Git metadata",
    "under-objects-dir": "borrows objects via",
}
# kind -> (path below the borrower directory, content); {admin}, {rel} and {common} are filled in.
POINTER_FILES = {
    "gitdir-file": (".git", "gitdir: {admin}\n"),
    "relative-gitdir-file": (".git", "gitdir: {rel}\n"),
    "crlf-gitdir-file": (".git", "gitdir: {admin}\r\n"),
    "commondir": ("admin/commondir", "{common}\n"),
    "crlf-commondir": ("admin/commondir", "{common}\r\n"),
    "garbled-gitdir-file": (".git", "not a gitdir pointer\n"),
}


ALTERNATES_FILES = {
    "alternates": "{objects}\n",
    "relative-alternates": "# note\n\n{rel}\n",
    "crlf-alternates": "{objects}\r\n",
    "quoted-alternates": '"{objects}"\n',
    "alternates-below-admin": "{admin}/objects\n",
}


def borrow(wt: Worktrees, kind: str) -> None:
    """Create a borrower of the given kind under the scan root.

    Parameters:
        wt: Worktrees, Checkout and evidence fixture.
        kind: str, Key of `BORROWERS`.
    Returns:
        None.
    Raises:
        OSError: A fixture file could not be created.
        subprocess.SubprocessError: Git setup failed.
    """
    ext = wt.repo.parent / "ext"
    common_objects = wt.repo / ".git/objects"
    alternates = ext / ".git/objects/info/alternates"
    if kind in POINTER_FILES:
        name, text = POINTER_FILES[kind]
        (ext / name).parent.mkdir(parents=True)
        fields = {"admin": wt.admin, "rel": os.path.relpath(wt.admin, ext), "common": wt.repo / ".git"}
        (ext / name).write_text(text.format(**fields), newline="")
    elif kind == "under-objects-dir":
        (ext / "objects").mkdir(parents=True)
        init(ext / "objects/clone")
        (ext / "objects/clone/.git/objects/info/alternates").write_text(f"{common_objects}\n")
    elif kind == "symlinked-git":
        ext.mkdir()
        (ext / ".git").symlink_to(wt.bin)
    else:
        init(ext)
    if kind in ALTERNATES_FILES:
        fields = {
            "objects": common_objects,
            "admin": wt.admin,
            "rel": os.path.relpath(wt.admin, ext / ".git/objects"),
        }
        alternates.write_text(ALTERNATES_FILES[kind].format(**fields), newline="")
    elif kind == "fifo-alternates":
        os.mkfifo(alternates)
    elif kind == "symlinked-info":
        shutil.rmtree(ext / ".git/objects/info")
        (ext / ".git/objects/info").symlink_to(wt.bin)
    elif kind == "fifo-gitdir-file":
        (ext / ".git").rename(ext / "moved")
        os.mkfifo(ext / ".git")
    elif kind == "core-worktree":
        git(ext, "config", "core.worktree", str(wt.path))
    elif kind in {"included-core-worktree", "conditional-core-worktree"}:
        (ext / "more.cfg").write_text(f"[core]\n\tworktree = {wt.path}\n")
        key = "include.path"
        if kind.startswith("conditional"):
            key = f"includeIf.gitdir:{ext.resolve()}/.path"
        git(ext, "config", key, str(ext / "more.cfg"))


@pytest.mark.parametrize("kind", list(BORROWERS))
def test_borrower_inside_scan_root_keeps_with_unproven_scope(wt: Worktrees, kind: str) -> None:
    borrow(wt, kind)
    reason = BORROWERS[kind]
    quiet(wt)
    code, result = scanned(wt, wt.repo.parent)
    assert code == 0
    assert result["verdict"] == "keep"
    assert first_reason(result) == UNKNOWN_SCOPE
    assert reason in str(result["reasons"])
    if kind in {"alternates-below-admin", "crlf-alternates"}:
        location = wt.repo.parent / "ext/.git/objects/info/alternates"
        assert result["reasons"] == [
            UNKNOWN_SCOPE,
            NOT_COLLECTED,
            f"another checkout borrows objects via {str(location)!r}",
        ]


@pytest.mark.parametrize("kind", ["alternates-below-admin", "crlf-alternates"])
def test_borrower_reason_survives_git_alternates_error(wt: Worktrees, kind: str) -> None:
    borrow(wt, kind)
    quiet(wt)
    gitdir = wt.repo.parent / "ext/.git"
    code, result = scanned(wt, wt.repo.parent, variables={"SWEEP_FAIL_GITDIR": str(gitdir)})
    assert code == 0
    assert result["reasons"] == [
        UNKNOWN_SCOPE,
        NOT_COLLECTED,
        f"another checkout borrows objects via {str(gitdir / 'objects/info/alternates')!r}",
    ]


def test_git_error_without_borrower_still_keeps(wt: Worktrees) -> None:
    ext = wt.repo.parent / "ext"
    init(ext)
    quiet(wt)
    code, result = scanned(wt, wt.repo.parent, variables={"SWEEP_FAIL_GITDIR": str(ext / ".git")})
    assert code == 0
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED, "forced git alternates error"]


def test_scan_root_detector_only_sees_inside_its_roots(wt: Worktrees, tmp_path: Path) -> None:
    # The walk is a detector: a borrower outside the declared roots is not seen, and a clean
    # walk still keeps the unknown-scope reason.
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / ".git").write_text(f"gitdir: {wt.admin}\n")
    quiet(wt)
    code, result = scanned(wt, wt.repo, wt.path)
    assert code == 0
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED]
    # Widening the root to include it adds the borrower's keep reason.
    code, result = scanned(wt, tmp_path)
    assert result["reasons"] == [
        UNKNOWN_SCOPE,
        NOT_COLLECTED,
        f"another checkout's gitdir file points into the candidate or store: {str(outside / '.git')!r}",
    ]


def nest(wt: Worktrees, kind: str) -> list[Path]:
    """Hide a borrower untracked inside a registered checkout.

    Parameters:
        wt: Worktrees, Checkout and evidence fixture.
        kind: str, Where and how the borrower is hidden.
    Returns:
        list[Path]: Scan roots covering the repository and every checkout
    Raises:
        OSError: A fixture file could not be created.
        subprocess.SubprocessError: Git setup failed.
    """
    second = wt.repo.parent / "second"
    git(wt.repo, "worktree", "add", "-b", "other", str(second))
    host = {"main-clone": wt.repo, "main-handmade": wt.repo, "sibling-handmade": second}[kind]
    nested = host / "nested"
    if kind == "main-clone":
        git(wt.repo.parent, "clone", "--shared", str(wt.repo), str(nested))
    else:
        nested.mkdir()
        (nested / ".git").write_text(f"gitdir: {wt.admin}\n")
    return [wt.repo, wt.path, second]


@pytest.mark.parametrize("kind", ["main-clone", "main-handmade", "sibling-handmade"])
def test_borrower_nested_in_a_registered_checkout_keeps(wt: Worktrees, kind: str) -> None:
    roots = nest(wt, kind)
    quiet(wt)
    code, result = scanned(wt, *roots)
    assert code == 0
    assert first_reason(result) == UNKNOWN_SCOPE
    assert "points into" in str(result["reasons"]) or "borrows objects via" in str(result["reasons"])


def test_checkout_own_pointers_and_submodule_stores_are_not_borrowers(wt: Worktrees, tmp_path: Path) -> None:
    source = tmp_path / "subsource"
    init(source)
    git(wt.repo, "-c", "protocol.file.allow=always", "submodule", "add", str(source), "sub")
    git(wt.repo, "commit", "-m", "Add submodule")
    quiet(wt)
    code, result = scanned(wt, wt.repo, wt.path)
    assert code == 0
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED]


def test_symlink_alias_of_the_store_matches_by_identity(wt: Worktrees, tmp_path: Path) -> None:
    alias = tmp_path / "alias"
    alias.symlink_to(wt.repo)
    link = GUARD_MODULE["Link"]("alternates", tmp_path / "where", alias / ".git/objects")
    with pytest.raises(GUARD_MODULE["KeepError"], match="borrows objects via"):
        GUARD_MODULE["check_scanned"](wt.path, wt.admin, wt.repo / ".git", [link])


def test_every_record_keeps_the_unknown_scope_reason_under_a_scan_root(wt: Worktrees) -> None:
    second = wt.repo.parent / "second"
    git(wt.repo, "worktree", "add", "-b", "other", str(second))
    git(wt.repo, "worktree", "lock", str(second))
    quiet(wt)
    code, results = run(wt, "--scan-root", str(wt.repo.parent), all_paths=True)
    assert code == 0
    by_path = {Path(str(result["worktree"])).name: result for result in results}
    assert by_path["linked worktree"]["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED]
    for name in ("repo", "second", "linked worktree"):
        assert first_reason(by_path[name]) == UNKNOWN_SCOPE


def test_scan_root_inside_the_store_keeps(wt: Worktrees) -> None:
    quiet(wt)
    code, result = scanned(wt, wt.repo / ".git", wt.path)
    assert code == 0
    assert first_reason(result) == UNKNOWN_SCOPE
    assert "inside the repository store" in str(result["reasons"])


def test_scan_before_collection_keeps(wt: Worktrees) -> None:
    scope = GUARD_MODULE["Scope"]([wt.repo.parent])
    with pytest.raises(GUARD_MODULE["KeepError"], match="incomplete scan root scan"):
        GUARD_MODULE["check_declared"](wt.path, wt.admin, wt.repo / ".git", scope)


@pytest.mark.parametrize("covered", ["repo", "candidate"])
def test_scan_root_must_cover_repository_and_candidate(wt: Worktrees, covered: str) -> None:
    quiet(wt)
    root = wt.repo if covered == "repo" else wt.path
    code, result = scanned(wt, root)
    assert code == 0
    missing = "candidate" if covered == "repo" else "repository"
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED, f"{missing} is outside the declared scan root"]
    code, result = scanned(wt, wt.repo, wt.path)
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED]


def test_registered_worktrees_and_their_submodules_are_not_borrowers(
    wt: Worktrees,
) -> None:
    second = wt.repo.parent / "second"
    git(wt.repo, "worktree", "add", "-b", "other", str(second))
    quiet(wt)
    code, result = scanned(wt, wt.repo.parent)
    assert code == 0
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED]


@pytest.mark.parametrize("bad", ["missing", "file"])
def test_unusable_scan_root_keeps_every_worktree_with_its_normal_verdict(wt: Worktrees, bad: str) -> None:
    second = wt.repo.parent / "second"
    git(wt.repo, "worktree", "add", "-b", "other", str(second))
    git(wt.repo, "worktree", "lock", str(second))
    quiet(wt)
    root = wt.repo.parent / "nowhere" if bad == "missing" else wt.bin / "gh"
    code, results = run(wt, "--scan-root", str(root), "--hold", str(wt.path), all_paths=True)
    assert code == 0
    by_path = {Path(str(result["worktree"])).name: reasons_of(result) for result in results}
    held = by_path["linked worktree"]
    assert held[:2] == [UNKNOWN_SCOPE, "recorded owner or retained task-created directory"]
    assert len(held) == 3
    assert "unusable scan root" in held[2]
    assert "locked" in by_path["second"]
    assert "unusable scan root" in by_path["second"][-1]
    assert "main or bare checkout" in by_path["repo"]
    assert "unusable scan root" in by_path["repo"][-1]


def test_fixture_scope_reports_extra_without_status_placeholder(wt: Worktrees) -> None:
    quiet(wt)
    code, (result,) = run(wt, "--scan-root", str(wt.repo), borrower_gitdirs=())
    assert code == 0
    assert result["reasons"] == ["candidate is outside the declared scan root"]


def test_clean_candidate_unusable_root_appends_after_status(wt: Worktrees) -> None:
    quiet(wt)
    root = wt.bin / "gh"
    code, result = scanned(wt, root)
    assert code == 0
    assert result["reasons"] == [
        UNKNOWN_SCOPE,
        NOT_COLLECTED,
        f"unusable scan root: scan root is not a directory: {str(root)!r}",
    ]


def test_locked_worktree_ignores_borrower_scan_reason(wt: Worktrees) -> None:
    borrow(wt, "gitdir-file")
    git(wt.repo, "worktree", "lock", str(wt.path))
    quiet(wt)
    _, (plain,) = run(wt)
    _, (scanned_result,) = run(wt, "--scan-root", str(wt.repo.parent))
    assert json.dumps(plain) == json.dumps(scanned_result)
    assert plain["reasons"] == [UNKNOWN_SCOPE, "locked"]


def test_clean_candidate_scan_error_appends_after_status(wt: Worktrees) -> None:
    quiet(wt)
    code, result = scanned(wt, wt.repo.parent, variables={"SWEEP_ENTRY_LIMIT": "3"})
    assert code == 0
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED, "incomplete scan root scan"]


def reasons_of(result: dict[str, object]) -> list[str]:
    """Return a verdict's reasons as strings.

    Parameters:
        result: dict[str, object], Decoded verdict record.
    Returns:
        list[str]: The reasons
    Raises:
        AssertionError: The record has no list of reasons.
    """
    reasons = result["reasons"]
    assert isinstance(reasons, list)
    return [str(reason) for reason in reasons]


def test_scan_root_follows_a_hold_it_never_replaces_it(wt: Worktrees) -> None:
    quiet(wt)
    code, (result,) = run(wt, "--hold", str(wt.path), "--scan-root", str(wt.repo))
    assert code == 0
    reasons = reasons_of(result)
    assert reasons[:2] == [UNKNOWN_SCOPE, "recorded owner or retained task-created directory"]
    assert reasons[2:] == ["candidate is outside the declared scan root"]


def test_scan_root_follows_untracked_scratch_with_a_found_borrower(wt: Worktrees) -> None:
    (wt.path / "scratch").touch()
    borrow(wt, "gitdir-file")
    quiet(wt)
    code, result = scanned(wt, wt.repo.parent)
    assert code == 0
    reasons = reasons_of(result)
    assert reasons[0] == UNKNOWN_SCOPE
    assert reasons[1].startswith("untracked or ignored paths")
    assert "gitdir file points into" in reasons[2]
    assert len(reasons) == 3


def test_scan_error_follows_the_existing_reason(wt: Worktrees) -> None:
    (wt.path / "scratch").touch()
    quiet(wt)
    code, result = scanned(wt, wt.repo.parent, variables={"SWEEP_ENTRY_LIMIT": "3"})
    assert code == 0
    reasons = reasons_of(result)
    # The shared entry limit also trips the existing nested-repository scan, which comes first.
    assert reasons[1] == "incomplete nested repository scan"
    assert "incomplete scan root scan" in reasons[-1]
    assert len(reasons) == 3


@pytest.mark.parametrize("setup", ["clean", "untracked", "hold"])
def test_reasons_are_identical_with_and_without_a_scan_root_that_adds_nothing(
    wt: Worktrees, setup: str
) -> None:
    args: list[str] = []
    if setup == "untracked":
        (wt.path / "scratch").touch()
    if setup == "hold":
        args += ["--hold", str(wt.path)]
    quiet(wt)
    _, (plain,) = run(wt, *args)
    _, (with_root,) = run(wt, *args, "--scan-root", str(wt.repo.parent))
    assert json.dumps(plain) == json.dumps(with_root)


def test_scan_root_entry_budget_overrun_keeps(wt: Worktrees) -> None:
    quiet(wt)
    code, result = scanned(wt, wt.repo.parent, variables={"SWEEP_ENTRY_LIMIT": "3"})
    assert code == 0
    assert result["verdict"] == "keep"
    assert first_reason(result) == UNKNOWN_SCOPE
    assert "incomplete scan root scan" in str(result["reasons"])


def test_unreadable_directory_in_scan_root_keeps(wt: Worktrees) -> None:
    locked = wt.repo.parent / "locked"
    locked.mkdir()
    locked.chmod(0)
    quiet(wt)
    try:
        code, result = scanned(wt, wt.repo.parent)
    finally:
        locked.chmod(0o755)
    assert code == 0
    assert first_reason(result) == UNKNOWN_SCOPE
    assert "Permission denied" in str(result["reasons"])


def test_links_that_miss_the_candidate_do_not_keep(wt: Worktrees) -> None:
    unrelated = wt.repo.parent / "unrelated"
    init(unrelated)
    (unrelated / ".git/objects/info/alternates").write_text(f"{wt.bin}\n")
    git(unrelated, "config", "core.worktree", str(wt.bin))
    pointer = wt.repo.parent / "pointer"
    (pointer / "admin").mkdir(parents=True)
    (pointer / ".git").write_text(f"gitdir: {wt.bin}\n")
    (pointer / "admin/commondir").write_text(f"{wt.bin}\n")
    quiet(wt)
    code, result = scanned(wt, wt.repo.parent)
    assert code == 0
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED]


def test_pointer_swapped_for_a_non_regular_file_after_lstat_keeps(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "pointer"
    target.write_text("gitdir: x\n")
    read_end, write_end = os.pipe()
    monkeypatch.setattr(GUARD_MODULE["read_small"].__globals__["os"], "open", lambda *_a, **_k: read_end)
    try:
        with pytest.raises(GUARD_MODULE["KeepError"], match="not a regular file"):
            GUARD_MODULE["read_small"](target, 100)
    finally:
        os.close(write_end)
        with pytest.raises(OSError, match="Bad file descriptor"):
            os.close(read_end)


def test_oversized_pointer_keeps(tmp_path: Path) -> None:
    target = tmp_path / "pointer"
    target.write_bytes(b"gitdir: " + b"x" * 5000)
    with pytest.raises(GUARD_MODULE["KeepError"], match="oversized"):
        GUARD_MODULE["pointer"](target, b"gitdir: ", "gitdir file")


def test_unstatable_target_keeps(tmp_path: Path) -> None:
    locked = tmp_path / "locked"
    locked.mkdir()
    (locked / "inner").mkdir()
    locked.chmod(0)
    try:
        with pytest.raises(GUARD_MODULE["KeepError"], match="cannot stat"):
            GUARD_MODULE["identity_of"](locked / "inner")
    finally:
        locked.chmod(0o755)


def test_registered_checkout_missing_from_disk_is_not_an_identity(wt: Worktrees) -> None:
    scope = GUARD_MODULE["Scope"]([wt.repo.parent])
    records = [(wt.repo, []), (wt.repo.parent / "gone", [])]
    GUARD_MODULE["collect_links"](scope, wt.repo, records, wt.repo / ".git")
    assert isinstance(scope.links, list)


def stash_in(path: Path, message: str | None = None) -> None:
    """Stash a tracked edit made in a checkout.

    Parameters:
        path: Path, Checkout holding the stash.
        message: str | None, Optional stash message.
    Returns:
        None.
    Raises:
        subprocess.CalledProcessError: Git failed.
    """
    (path / "tracked").write_text("stashed\n")
    git(path, "stash", "push", *(("-m", message) if message else ()))


@pytest.mark.parametrize("branch", ["main-checkout", "merged2"])
def test_unrelated_stash_is_a_note_not_a_keep(wt: Worktrees, branch: str) -> None:
    git(wt.repo, "switch", "-c", branch)
    stash_in(wt.repo)
    quiet(wt)
    _, (result,) = run(wt)
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED]
    assert result["notes"] == ["repo-wide stash entries: 1"]
    passes(wt)


@pytest.mark.parametrize("message", [None, "keep me"])
def test_stash_naming_the_branch_keeps(wt: Worktrees, message: str | None) -> None:
    stash_in(wt.path, message)
    stash_in(wt.repo, "elsewhere")
    quiet(wt)
    _, (result,) = run(wt)
    reasons = reasons_of(result)
    assert reasons[0] == UNKNOWN_SCOPE
    assert reasons[1].startswith("stash names branch `merged`: [b'")
    assert reasons[1].count("b'") == 1
    assert len(reasons) == 2
    assert result["notes"] == ["repo-wide stash entries: 2"]


def test_stash_ref_without_reflog_keeps(wt: Worktrees) -> None:
    git(wt.path, "update-ref", "refs/stash", "HEAD")
    quiet(wt)
    keep(wt, "`refs/stash` has no readable reflog")


def test_no_stash_means_no_note(wt: Worktrees) -> None:
    quiet(wt)
    _, (result,) = run(wt)
    assert "notes" not in result


def ignore(wt: Worktrees, *patterns: str) -> None:
    """Commit ignore rules in the candidate.

    Parameters:
        wt: Worktrees, Candidate and evidence fixture.
        patterns: str, Lines to add to `.gitignore`.
    Returns:
        None.
    Raises:
        subprocess.CalledProcessError: Git failed.
    """
    gitignore = wt.path / ".gitignore"
    gitignore.write_text(gitignore.read_text() + "\n".join(patterns) + "\n")
    commit_all(wt, "Ignore")


REGENERABLE = [
    "node_modules/dep/index.js",
    ".venv/bin/python",
    "__pycache__/mod.pyc",
    "dist/out.js",
    "coverage/lcov.info",
    "prebuilt/helper",
    "packages/a/node_modules/dep/index.js",
    "artifacts/run.log",
    ".coverage",
    ".coverage.host.123",
    ".ruff_cache/cache",
    ".pytest_cache/cache",
    ".ty_cache/cache",
]


def test_regenerable_ignored_paths_are_allowed(wt: Worktrees) -> None:
    ignore(wt, "node_modules/", ".venv/", "__pycache__/", "dist/", "coverage/")
    ignore(wt, "prebuilt/", "artifacts/", ".coverage*")
    ignore(wt, ".ruff_cache/", ".pytest_cache/", ".ty_cache/")
    for name in REGENERABLE:
        target = wt.path / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("built\n")
    # A nested repository inside regenerable content is rebuilt with it.
    git(wt.path / "node_modules/dep", "init", "--template=")
    passes(wt)
    _, (result,) = run(wt)
    assert result["reasons"] == [UNKNOWN_SCOPE, NOT_COLLECTED]


def test_regenerable_ignored_file_by_exact_path_is_allowed(wt: Worktrees) -> None:
    ignore(wt, "/coverage.md")
    (wt.path / "coverage.md").write_text("{}\n")
    passes(wt)


@pytest.mark.parametrize(
    ("name", "listed"),
    [
        (".env", ".env"),
        (".coveragerc", ".coveragerc"),
        ("dist.txt", "dist.txt"),
        ("notes/dist.txt", "notes/dist.txt"),
        ("artifacts2/run.log", "artifacts2/"),
        ("tests/artifacts/run.log", "tests/artifacts/"),
        ("data.db", "data.db"),
    ],
)
def test_other_ignored_paths_keep(wt: Worktrees, name: str, listed: str) -> None:
    ignore(wt, ".env", ".coveragerc", "dist.txt", "artifacts*/", "*.db", "dist/")
    (wt.path / "dist").mkdir()
    (wt.path / "dist/out.js").write_text("built\n")
    target = wt.path / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("secret\n")
    quiet(wt)
    _, (result,) = run(wt)
    # Only the unlisted path blocks; the regenerable `dist/` beside it does not.
    expected = listed.encode() + b"\0"
    assert reasons_of(result)[1] == f"untracked or ignored paths: {expected!r}"


def test_ignored_dir_holding_tracked_files_keeps(wt: Worktrees) -> None:
    ignore(wt, "dist/*")
    (wt.path / "dist").mkdir()
    (wt.path / "dist/tracked").write_text("kept\n")
    git(wt.path, "add", "-f", "dist/tracked")
    commit_all(wt, "Track")
    (wt.path / "dist/generated.js").write_text("built\n")
    quiet(wt)
    keep(wt, "dist/generated.js")


def test_regenerable_name_that_is_a_symlink_keeps(wt: Worktrees) -> None:
    ignore(wt, ".venv")
    (wt.path / ".venv").symlink_to(wt.repo.parent)
    quiet(wt)
    _, (result,) = run(wt)
    assert reasons_of(result)[1] == "untracked or ignored paths: b'.venv\\x00'"


def test_unignored_regenerable_directory_keeps(wt: Worktrees) -> None:
    (wt.path / "node_modules").mkdir()
    (wt.path / "node_modules/dep").write_text("built\n")
    quiet(wt)
    _, (result,) = run(wt)
    assert reasons_of(result)[1] == "untracked or ignored paths: b'node_modules/dep\\x00'"


def test_ignore_rules_cannot_hide_a_path_from_the_allowlist(wt: Worktrees) -> None:
    (wt.repo / ".git/info").mkdir(exist_ok=True)
    (wt.repo / ".git/info/exclude").write_text("*.secret\n")
    (wt.path / "token.secret").write_text("secret\n")
    quiet(wt)
    keep(wt, "token.secret")


@pytest.mark.parametrize(
    ("entry", "allowed"),
    [
        (b"node_modules/", True),
        (b"a/b/node_modules/", True),
        (b"node_modules", False),
        (b"a/node_modules", False),
        (b"dist/", True),
        (b".venv/", True),
        (b"artifacts/", True),
        (b"x/artifacts/", False),
        (b"coverage.md", True),
        (b"uv.lock", True),
        (b"a/uv.lock", False),
        (b"a/coverage.md", False),
        (b".ruff_cache/", True),
        (b".coverage", True),
        (b"a/.coverage.x", True),
        (b".coveragerc", False),
        (b".coverage-secret", False),
        (b".env", False),
        (b"env/", False),
    ],
)
def test_regenerable_entry_table(entry: bytes, allowed: bool) -> None:
    assert GUARD_MODULE["regenerable_entry"](entry) is allowed


def test_every_blocker_is_reported_in_check_order(wt: Worktrees) -> None:
    stash_in(wt.path)
    (wt.path / "scratch").write_text("unsaved\n")
    # No `quiet`: the fresh worktree is also within the quiet window.
    _, (result,) = run(wt, variables={"SWEEP_LIST": '[{"state":"OPEN"}]'})
    reasons = reasons_of(result)
    assert reasons[0] == UNKNOWN_SCOPE
    assert [reason.split(":")[0].split(" (")[0] for reason in reasons[1:]] == [
        "open PR",
        "recent activity",
        "stash names branch `merged`",
        "untracked or ignored paths",
    ]


def test_an_open_pr_does_not_stop_later_checks(wt: Worktrees) -> None:
    (wt.path / "scratch").write_text("unsaved\n")
    quiet(wt)
    _, (result,) = run(wt, variables={"SWEEP_LIST": '[{"state":"OPEN"}]'})
    reasons = reasons_of(result)
    assert reasons[1] == "open PR"
    assert reasons[2].startswith("untracked or ignored paths")
    assert len(reasons) == 3


def test_a_failed_borrower_check_does_not_stop_later_checks(wt: Worktrees) -> None:
    git(wt.repo, "worktree", "add", "-b", "nested", str(wt.path / "nested"))
    (wt.path / "scratch").write_text("unsaved\n")
    quiet(wt)
    _, (result,) = run(wt)
    reasons = reasons_of(result)
    assert reasons[1].startswith("another checkout is inside the candidate")
    assert reasons[2].startswith("nested Git metadata")
    assert len(reasons) == 3


def counting_lsof(wt: Worktrees) -> Path:
    """Replace the process adapter with one that records each invocation.

    Parameters:
        wt: Worktrees, Candidate and evidence fixture.
    Returns:
        Path: File with one line per `lsof` call
    Raises:
        OSError: The adapter could not be written.
    """
    calls = wt.bin / "lsof-calls"
    adapter(
        wt.bin,
        "lsof",
        f"""
        import json
        import os
        import sys
        from pathlib import Path

        Path({str(calls)!r}).open("a").write("call\\n")
        evidence = json.loads(Path(__file__).with_name("evidence.json").read_text())
        sys.stdout.buffer.write(b"p123\\0\\nn" + os.fsencode(evidence["SWEEP_CWD"]) + b"\\0\\n")
        """,
    )
    return calls


@pytest.mark.parametrize("cwd", ["usable", ""])
def test_lsof_runs_once_per_scan_not_per_worktree(wt: Worktrees, cwd: str) -> None:
    second = wt.repo.parent / "second worktree"
    git(wt.repo, "worktree", "add", "-b", "second", str(second))
    third = wt.repo.parent / "third worktree"
    git(wt.repo, "worktree", "add", "-b", "third", str(third))
    calls = counting_lsof(wt)
    quiet(wt)
    code, results = run(wt, all_paths=True, variables={"SWEEP_CWD": str(wt.repo) if cwd else ""})
    assert code == 0
    assert len(results) == 4
    assert calls.read_text().splitlines() == ["call"]
    if not cwd:
        assert all("no process cwd evidence" in str(result["reasons"]) for result in results[1:])


def test_lsof_is_not_run_when_no_candidate_reaches_the_activity_check(wt: Worktrees) -> None:
    git(wt.path, "switch", "--detach")
    calls = counting_lsof(wt)
    code, _ = run(wt, all_paths=True)
    assert code == 0
    assert not calls.exists()


def test_process_cwd_inside_any_worktree_still_keeps_only_that_worktree(wt: Worktrees) -> None:
    second = wt.repo.parent / "second worktree"
    git(wt.repo, "worktree", "add", "-b", "second", str(second))
    os.utime(second, (1, 1))
    quiet(wt)
    code, results = run(wt, all_paths=True, variables={"SWEEP_CWD": str(second)})
    assert code == 0
    by_path = {Path(str(result["worktree"])).name: result for result in results}
    assert "a process has its cwd inside" not in str(by_path["linked worktree"]["reasons"])
    assert "a process has its cwd inside" in str(by_path["second worktree"]["reasons"])
