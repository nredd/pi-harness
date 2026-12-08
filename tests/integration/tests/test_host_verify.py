"""Unit tests for the host acceptance module: facts, grammar, inputs digest, plan parser, runner.

References:
- https://github.com/nredd/pi-harness/issues/1632
"""

from __future__ import annotations

import hashlib
import json
import os
import signal
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast

import pytest
from pi_release import host_verify
from pi_release.host_verify import (
    Completed,
    Config,
    PlanExpectation,
    Runner,
    Skipped,
    StageError,
    Verification,
    check_plan,
    check_smoke,
    child_env,
    collect_facts,
    emit,
    filesystem_from_table,
    inputs_digest,
    is_receipt_line,
    main,
    parse_doctor,
    print_inputs,
    run_child,
    verify,
)

from tests.dev_bundle_fixture import isolated_env, run

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

SHA = "a" * 40
CLOSING = host_verify.PLAN_CLOSING


def plan_log(*sources: str, sha: str = SHA, count: int | None = None, agent: str = "/x/agent") -> str:
    """Build an installer plan transcript in the installer's `%(message)s` format.

    Parameters:
        *sources (str): rendered source lines (without indentation).
        sha (str): bundle commit in the header.
        count (int | None): count line value, default the number of sources.
        agent (str): agent directory in the count line.

    Returns:
        str: the transcript.
    """
    lines = [f"Stack DEV bundle `{sha}` (UNATTESTED): core 'v1.3.0-nredd.1', packages in order:"]
    lines += [f"  {source}" for source in sources]
    lines += [
        f"CREATE install {len(sources) if count is None else count} packages in stack order into '{agent}'"
    ]
    lines += [
        "Packages only: core and the `pi` link are NOT touched, and ...",
        '  {"source": "npm:a@1"}',
        CLOSING,
    ]
    return "\n".join(lines) + "\n"


EXPECTED = PlanExpectation(SHA, "v1.3.0-nredd.1", (("npm:a@1", False), ("npm:b@2", True)), "/x/agent")


def commit(cwd: Path, env: dict[str, str], message: str) -> None:
    """Commit with an explicit identity and no signing, so hosts without git config behave the same.

    Parameters:
        cwd (Path): repository.
        env (dict[str, str]): command environment.
        message (str): commit message.
    """
    identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"]
    run(cwd, env, "git", *identity, "-c", "commit.gpgsign=false", "commit", "-qm", message)


@pytest.fixture(autouse=True)
def private_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Path]:
    """Point HOME at a test-owned directory (scratch lives under its cache) and restore signal handlers.

    Parameters:
        tmp_path (Path): test-owned directory.
        monkeypatch (pytest.MonkeyPatch): environment patcher.

    Yields:
        Path: the private home.
    """
    home = tmp_path / "user-home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    for name in host_verify.LIVE_SELECTORS:
        monkeypatch.delenv(name, raising=False)
    handlers = {name: signal.getsignal(name) for name in (signal.SIGTERM, signal.SIGHUP)}
    yield home
    for name, handler in handlers.items():
        signal.signal(name, handler)


@pytest.fixture
def scratch(tmp_path: Path) -> Path:
    """Provide a scratch directory.

    Parameters:
        tmp_path (Path): test-owned directory.

    Returns:
        Path: the scratch directory.
    """
    path = tmp_path / "scratch"
    path.mkdir()
    return path


@pytest.fixture
def runner(scratch: Path) -> Runner:
    """Provide a runner with a generous timeout.

    Parameters:
        scratch (Path): scratch directory.

    Returns:
        Runner: the runner.
    """
    return Runner(scratch, 60)


@pytest.fixture
def env(scratch: Path) -> dict[str, str]:
    """Provide the one child environment, offline.

    Parameters:
        scratch (Path): scratch directory.

    Returns:
        dict[str, str]: environment.
    """
    return child_env(scratch, scratch / "home", registry=host_verify.DEAD_REGISTRY, offline=True)


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    """Create a disposable repo shaped like a checkout: core Gitlink, `packages/`, `release/`, manifest.

    Parameters:
        tmp_path (Path): test-owned directory.

    Returns:
        Path: the repository.
    """
    base = isolated_env(tmp_path)
    root = tmp_path / "repo"
    for name, text in (("packages/a/x.txt", "a"), ("release/r.txt", "r"), ("package.json", "{}")):
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(text)
    (root / "other.txt").write_text("o")
    run(root, base, "git", "init", "-q")
    run(root, base, "git", "add", ".")
    run(root, base, "git", "update-index", "--add", "--cacheinfo", f"160000,{SHA},forks/pi")
    commit(root, base, "fixture")
    return root


# --- grammar ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "line",
    [
        "system: Darwin",
        "machine: aarch64",
        "wsl: 2",
        "wsl: no",
        "umask: 0022",
        "filesystem: apfs",
        f"commit: {SHA}",
        f"inputs: {'b' * 64}",
        "PASS: installer-plan",
        "PASS: runtime-graph",
        "FAIL: cleanup",
        "SKIP: doctor",
        "PASS: tool-smoke",
        "check: settings pass",
        "check: owned-integrity warn",
        "result: FAIL",
    ],
)
def test_receipt_accepts_closed_lines(line: str) -> None:
    """Accept every line of the grammar.

    Parameters:
        line (str): a grammar line.
    """
    assert is_receipt_line(line)


@pytest.mark.parametrize(
    "line",
    [
        "wsl: 1",
        "wsl: yes",
        "system: Windows",
        "PASS: smoke",
        "SKIP: smoke",
        "check: Settings pass",
        "check: /Users/<user>/x pass",
        "check: settings ok",
        "check: settings",
        "check:  pass",
        "result: PASS\n",
        "/Users/<user>",
        "home: /x",
        "",
    ],
)
def test_receipt_rejects_everything_else(line: str) -> None:
    """Reject WSL1, unknown stages, paths and blank lines.

    Parameters:
        line (str): a non-grammar line.
    """
    assert not is_receipt_line(line)


def test_emit_prints_only_grammar_lines(capsys: pytest.CaptureFixture[str]) -> None:
    """Print a grammar line and refuse a leaking one.

    Parameters:
        capsys (pytest.CaptureFixture[str]): stdout capture.
    """
    emit("wsl: no")
    with pytest.raises(ValueError, match="receipt grammar"):
        emit("/Users/<user>/secret")
    assert capsys.readouterr().out == "wsl: no\n"


# --- inputs digest ---------------------------------------------------------------------------


def test_inputs_digest_matches_a_hand_computation(repo: Path, runner: Runner, env: dict[str, str]) -> None:
    """Equal the SHA-256 over `rev-parse` object ids, with `-` for an absent path.

    Parameters:
        repo (Path): disposable checkout.
        runner (Runner): child runner.
        env (dict[str, str]): child environment.
    """
    oids = {
        path: run(repo, env, "git", "rev-parse", f"HEAD:{path}").strip()
        for path in ("forks/pi", "packages", "release", "package.json")
    }
    payload = "".join(f"{path}\0{oids.get(path, '-')}\n" for path in host_verify.INPUT_PATHS)
    assert inputs_digest(runner, env, repo, "HEAD") == hashlib.sha256(payload.encode()).hexdigest()


def test_inputs_digest_tracks_inputs_only(repo: Path, runner: Runner, env: dict[str, str]) -> None:
    """Change with an input, ignore an unrelated file.

    Parameters:
        repo (Path): disposable checkout.
        runner (Runner): child runner.
        env (dict[str, str]): child environment.
    """
    before = inputs_digest(runner, env, repo, "HEAD")
    (repo / "other.txt").write_text("changed")
    run(repo, env, "git", "add", "other.txt")
    commit(repo, env, "unrelated")
    assert inputs_digest(runner, env, repo, "HEAD") == before
    (repo / "packages/a/x.txt").write_text("changed")
    run(repo, env, "git", "add", "packages")
    commit(repo, env, "input")
    assert inputs_digest(runner, env, repo, "HEAD") != before
    assert inputs_digest(runner, env, repo, "HEAD~1") == before


def test_inputs_digest_requires_the_core_gitlink(repo: Path, runner: Runner, env: dict[str, str]) -> None:
    """Refuse a revision without `forks/pi` as a Gitlink.

    Parameters:
        repo (Path): disposable checkout.
        runner (Runner): child runner.
        env (dict[str, str]): child environment.
    """
    run(repo, env, "git", "rm", "-q", "--cached", "forks/pi")
    commit(repo, env, "drop core")
    with pytest.raises(StageError, match="Gitlink"):
        inputs_digest(runner, env, repo, "HEAD")


def test_print_inputs_and_main_inputs_only(
    repo: Path, capsys: pytest.CaptureFixture[str], private_home: Path
) -> None:
    """Print the digest, fail closed on a bad revision, and drive it through `main`.

    Parameters:
        repo (Path): disposable checkout.
        capsys (pytest.CaptureFixture[str]): stdout capture.
        private_home (Path): HOME whose scratch cache must end up empty.
    """
    cfg = Config(repo, host_verify.DEAD_REGISTRY, 60)
    assert print_inputs(cfg, "HEAD")
    first = capsys.readouterr().out
    assert is_receipt_line(first.strip())
    assert first.startswith("inputs: ")
    assert not print_inputs(cfg, "no-such-rev")
    assert capsys.readouterr().out == "FAIL: source\n"
    assert main(["--root", str(repo), "--inputs-only"]) == 0
    assert capsys.readouterr().out == first
    assert list((private_home / ".cache/pi-verify-host").iterdir()) == []


# --- host facts ------------------------------------------------------------------------------

MOUNTINFO_TABLE = (
    "22 1 8:1 / / rw - ext4 /dev/sda1 rw\n"
    "40 22 0:35 / /mnt/c rw - 9p drvfs rw\n"
    "41 22 0:36 / /with\\040space rw - ext4 /dev/sdb rw\n"
    "42 22 0:37 / /strange rw - zfs tank rw\n"
    "not a mount line\n"
)
MOUNT_TABLE = (
    "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\n"
    "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled)\n"
    "/dev/disk9 on /Volumes/Scratch (hfs, local)\n"
    "garbage\n"
)


def test_filesystem_uses_the_longest_containing_mount() -> None:
    """Pick the innermost mount, decode escapes, and report unknown types as `other`."""
    linux = host_verify.MOUNTINFO
    assert filesystem_from_table(MOUNTINFO_TABLE, Path("/home/<user>"), pattern=linux) == "ext4"
    assert filesystem_from_table(MOUNTINFO_TABLE, Path("/mnt/c/Users/u"), pattern=linux) == "9p"
    assert filesystem_from_table(MOUNTINFO_TABLE, Path("/with space/x"), pattern=linux) == "ext4"
    assert filesystem_from_table(MOUNTINFO_TABLE, Path("/strange/x"), pattern=linux) == "other"
    assert filesystem_from_table("", Path("/home/<user>"), pattern=linux) == "other"
    mac = host_verify.MOUNT
    assert filesystem_from_table(MOUNT_TABLE, Path("/Users/<user>"), pattern=mac) == "apfs"
    assert filesystem_from_table(MOUNT_TABLE, Path("/Volumes/Scratch/x"), pattern=mac) == "hfs"


class StubRunner(Runner):
    """A runner whose `mount` output is canned."""

    def __init__(self, scratch: Path) -> None:
        """Create over a real scratch directory.

        Parameters:
            scratch (Path): scratch directory.
        """
        super().__init__(scratch, 60)
        self.argv: list[Any] = []

    def check(self, label: str, argv: Any, *, cwd: Path, env: Any) -> str:
        """Return canned `mount` output.

        Parameters:
            label (str): ignored.
            argv (Any): recorded.
            cwd (Path): ignored.
            env (Any): ignored.

        Returns:
            str: macOS mount table.
        """
        self.argv.append(argv)
        return MOUNT_TABLE


def test_collect_facts_macos_and_linux(tmp_path: Path, env: dict[str, str]) -> None:
    """Read the filesystem from `mount` on macOS and from the mount table on Linux.

    Parameters:
        tmp_path (Path): test-owned directory used as HOME.
        env (dict[str, str]): child environment.
    """
    stub = StubRunner(tmp_path)
    mac = collect_facts(stub, env, system="Darwin", machine="arm64", home=tmp_path)
    assert (mac.system, mac.machine, mac.wsl) == ("Darwin", "arm64", "no")
    assert stub.argv == [["/sbin/mount"]]
    mounts = tmp_path / "mountinfo"
    mounts.write_text(f"22 1 8:1 / {tmp_path.resolve()} rw - ext4 /dev/sda1 rw\n")
    linux = collect_facts(
        stub,
        env,
        system="Linux",
        machine="aarch64",
        home=tmp_path,
        mountinfo=mounts,
        version_file=tmp_path / "none",
    )
    assert linux.filesystem == "ext4"
    assert all(is_receipt_line(line) for line in linux.lines())
    mask = os.umask(0)
    os.umask(mask)
    assert linux.umask == f"{mask:04o}"


def test_collect_facts_wsl_is_no_or_two(tmp_path: Path, env: dict[str, str]) -> None:
    """Report WSL2, and refuse WSL-like hosts that do not name WSL2.

    Parameters:
        tmp_path (Path): test-owned directory used as HOME.
        env (dict[str, str]): child environment.
    """
    mounts = tmp_path / "mountinfo"
    mounts.write_text("")
    version = tmp_path / "version"
    common: dict[str, Any] = {"system": "Linux", "machine": "aarch64", "home": tmp_path, "mountinfo": mounts}
    version.write_text("Linux version 6.6.0-microsoft-standard-WSL2 (root@x)")
    assert collect_facts(StubRunner(tmp_path), env, version_file=version, **common).wsl == "2"
    version.write_text("Linux version 4.4.0-19041-Microsoft (Microsoft@Microsoft.com)")
    with pytest.raises(StageError, match="WSL2"):
        collect_facts(StubRunner(tmp_path), env, version_file=version, **common)


@pytest.mark.parametrize(("system", "machine"), [("Windows", "arm64"), ("Linux", "riscv64")])
def test_collect_facts_refuses_unknown_hosts(
    tmp_path: Path, env: dict[str, str], system: str, machine: str
) -> None:
    """Refuse values outside the closed enums.

    Parameters:
        tmp_path (Path): test-owned directory used as HOME.
        env (dict[str, str]): child environment.
        system (str): operating system.
        machine (str): architecture.
    """
    with pytest.raises(StageError, match="unsupported"):
        collect_facts(StubRunner(tmp_path), env, system=system, machine=machine, home=tmp_path)


# --- plan parser -----------------------------------------------------------------------------


def test_check_plan_accepts_a_complete_plan() -> None:
    """Accept the installer's real transcript shape, including filters and disabled markers."""
    log = plan_log('npm:a@1 filters {"extensions": []}', "npm:b@2 DISABLED (installed, never loaded)")
    check_plan("noise first\n" + log + "\n", EXPECTED)


@pytest.mark.parametrize(
    ("log", "reason"),
    [
        (plan_log("npm:a@1", "npm:b@2") + "PENDING: a previous install was interrupted\n", "pending"),
        (plan_log("npm:a@1", "npm:b@2").replace(CLOSING, "PENDING: x " + CLOSING), "pending"),
        (plan_log("npm:a@1", "npm:b@2").splitlines()[0] + "\n", "sources"),
        ("", "exactly once"),
        (plan_log("npm:a@1", "npm:b@2") * 2, "exactly once"),
        (plan_log("npm:a@1", "npm:b@2", sha="b" * 40), "different bundle"),
        (plan_log("npm:b@2 DISABLED (installed, never loaded)", "npm:a@1"), "sources"),
        (plan_log("npm:a@1", "npm:b@2"), "sources"),
        (plan_log("npm:a@1", "npm:b@2 DISABLED (installed, never loaded)", count=3), "count"),
        (plan_log("npm:a@1", "npm:b@2 DISABLED (installed, never loaded)", agent="/elsewhere"), "count"),
        (
            plan_log("npm:a@1", "npm:b@2 DISABLED (installed, never loaded)").replace(CLOSING, ""),
            "not closed",
        ),
        (
            plan_log("npm:a@1", "npm:b@2 DISABLED (installed, never loaded)").replace(
                "Stack DEV", "xStack DEV"
            ),
            "exactly once",
        ),
    ],
)
def test_check_plan_rejects(log: str, reason: str) -> None:
    """Reject pending, headings-only, duplicate, mismatched and unclosed transcripts.

    Parameters:
        log (str): a bad transcript.
        reason (str): substring of the failure reason.
    """
    with pytest.raises(StageError, match=reason):
        check_plan(log, EXPECTED)


def test_check_plan_rejects_a_header_for_another_core() -> None:
    """Refuse a plan for another core tag."""
    log = plan_log("npm:a@1", "npm:b@2 DISABLED (installed, never loaded)").replace("v1.3.0-nredd.1", "v9")
    with pytest.raises(StageError, match="different bundle"):
        check_plan(log, EXPECTED)


def test_expectation_comes_from_the_manifest() -> None:
    """Derive ordered sources and disabled flags from string and object stack entries."""
    stack = SimpleNamespace(
        sources=["npm:a@1", SimpleNamespace(source="npm:b@2")],
        disabled_extensions={"npm:b@2": "why"},
        core=SimpleNamespace(tag="v1"),
    )
    bundle = SimpleNamespace(source_sha=SHA)
    expected = PlanExpectation.from_bundle(cast("Any", bundle), cast("Any", stack), Path("/x/agent"))
    assert expected == PlanExpectation(SHA, "v1", (("npm:a@1", False), ("npm:b@2", True)), "/x/agent")


# --- runner and isolation --------------------------------------------------------------------


def test_run_child_kills_the_whole_group_on_timeout(scratch: Path, env: dict[str, str]) -> None:
    """Leave no member of the child's process group after a timeout.

    Parameters:
        scratch (Path): scratch directory.
        env (dict[str, str]): child environment.
    """
    pidfile = scratch / "grandchild.pid"
    script = f"sleep 300 & echo $! > '{pidfile}'; wait"
    with pytest.raises(StageError) as timed_out:
        run_child(
            ["/bin/sh", "-c", script],
            cwd=scratch,
            env=env,
            timeout=1,
            stdout=scratch / "o",
            stderr=scratch / "e",
        )
    assert str(timed_out.value) == "'sh' timed out"
    grandchild = int(pidfile.read_text())
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            os.kill(grandchild, 0)
        except ProcessLookupError:
            return
        time.sleep(0.1)
    pytest.fail("grandchild survived the group kill")


def test_run_child_kills_members_a_finished_leader_left_behind(scratch: Path, env: dict[str, str]) -> None:
    """Kill a background process of a child that itself exited 0, so nothing outlives the run.

    Parameters:
        scratch (Path): scratch directory.
        env (dict[str, str]): child environment.
    """
    pidfile = scratch / "background.pid"
    script = f"sleep 300 & echo $! > '{pidfile}'; exit 0"
    code = run_child(
        ["/bin/sh", "-c", script],
        cwd=scratch,
        env=env,
        timeout=60,
        stdout=scratch / "o",
        stderr=scratch / "e",
    )
    assert code == 0
    background = int(pidfile.read_text())
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            os.kill(background, 0)
        except ProcessLookupError:
            return
        time.sleep(0.1)
    pytest.fail("a background member survived its finished leader")


def test_run_child_missing_executable(scratch: Path, env: dict[str, str]) -> None:
    """Refuse an executable that is not on the child PATH.

    Parameters:
        scratch (Path): scratch directory.
        env (dict[str, str]): child environment.
    """
    with pytest.raises(StageError, match="missing executable 'no-such-tool-xyz'"):
        run_child(
            ["no-such-tool-xyz"], cwd=scratch, env=env, timeout=5, stdout=scratch / "o", stderr=scratch / "e"
        )


def test_runner_captures_and_checks(runner: Runner, scratch: Path, env: dict[str, str]) -> None:
    """Capture streams, number logs, and name the failure without forwarding output.

    Parameters:
        runner (Runner): child runner.
        scratch (Path): scratch directory.
        env (dict[str, str]): child environment.
    """
    done = runner.run(["sh", "-c", "echo out; echo err >&2; exit 3"], cwd=scratch, env=env)
    assert done == Completed(3, "out\n", "err\n")
    with pytest.raises(StageError) as failed:
        runner.check("probe", ["sh", "-c", "echo SECRET >&2; exit 4"], cwd=scratch, env=env)
    assert str(failed.value) == "probe exited 4"
    assert runner.check("probe", ["sh", "-c", "echo fine"], cwd=scratch, env=env) == "fine\n"


def test_child_env_never_passes_the_parent_environment(
    monkeypatch: pytest.MonkeyPatch, scratch: Path, tmp_path: Path
) -> None:
    """Drop `GIT_*`, `BASH_ENV`, `NODE_OPTIONS`, tokens and the real HOME; confine state to scratch.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): environment patcher.
        scratch (Path): scratch directory.
        tmp_path (Path): test-owned directory.
    """
    for key, value in {
        "GIT_DIR": "/decoy",
        "GIT_WORK_TREE": "/decoy",
        "BASH_ENV": "/decoy",
        "NODE_OPTIONS": "--decoy",
        "GITHUB_TOKEN": "t",
        "NPM_TOKEN": "t",
        "npm_config_registry": "https://decoy.invalid/",
        "HOME": "/canary-home",
    }.items():
        monkeypatch.setenv(key, value)
    env = child_env(scratch, scratch / "home", registry="http://r/", offline=False, path_prefix=[tmp_path])
    for key in ("GIT_DIR", "GIT_WORK_TREE", "BASH_ENV", "NODE_OPTIONS", "GITHUB_TOKEN", "NPM_TOKEN"):
        assert key not in env
    assert env["npm_config_registry"] == "http://r/"
    assert "PI_OFFLINE" not in env
    assert env["PATH"].split(os.pathsep)[0] == str(tmp_path)
    for key in (
        "HOME",
        "TMPDIR",
        "XDG_CONFIG_HOME",
        "PI_CODING_AGENT_DIR",
        "GIT_CONFIG_GLOBAL",
        "npm_config_cache",
    ):
        assert Path(env[key]).is_relative_to(scratch), key
    assert child_env(scratch, scratch / "home", registry="r", offline=True)["PI_OFFLINE"] == "1"


def test_marker_variables_fire_raw_and_stay_inert_through_the_runner(
    monkeypatch: pytest.MonkeyPatch, runner: Runner, scratch: Path, tmp_path: Path, env: dict[str, str]
) -> None:
    """Prove the markers work (control) and that the runner's children never trigger them.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): environment patcher.
        runner (Runner): child runner.
        scratch (Path): scratch directory.
        tmp_path (Path): test-owned directory.
        env (dict[str, str]): child environment.
    """
    bash_marker, node_marker = tmp_path / "bash-marker", tmp_path / "node-marker"
    (tmp_path / "b.sh").write_text(f"touch '{bash_marker}'\n")
    (tmp_path / "n.cjs").write_text(f"require('fs').writeFileSync('{node_marker}', '')\n")
    hostile = {"BASH_ENV": str(tmp_path / "b.sh"), "NODE_OPTIONS": f"--require {tmp_path / 'n.cjs'}"}
    decoy = tmp_path / "decoy.git"
    subprocess.run(["git", "init", "-q", "--bare", str(decoy)], check=True)
    victim = tmp_path / "victim"
    subprocess.run(["git", "init", "-q", str(victim)], check=True)
    probes = (["bash", "-c", "true"], ["node", "-e", ""])
    for probe in probes:  # control: the raw hostile environment triggers both markers
        subprocess.run(probe, env=os.environ | hostile, check=True)
    raw = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        cwd=victim,
        env=os.environ | {"GIT_DIR": str(decoy)},
        check=False,
        capture_output=True,
    )
    assert raw.returncode != 0  # control: a leaked GIT_DIR redirects git away from the victim
    assert bash_marker.exists()
    assert node_marker.exists()
    bash_marker.unlink()
    node_marker.unlink()
    for key, value in (*hostile.items(), ("GIT_DIR", str(decoy))):
        monkeypatch.setenv(key, value)
    for probe in probes:
        runner.check(
            "probe", probe, cwd=scratch, env=child_env(scratch, scratch / "home", registry="r", offline=True)
        )
    hostile_env = child_env(scratch, scratch / "home", registry="r", offline=True)
    top = runner.check("git", ["git", "rev-parse", "--show-toplevel"], cwd=victim, env=hostile_env)
    assert Path(top.strip()).resolve() == victim.resolve()
    assert not bash_marker.exists()
    assert not node_marker.exists()


# --- stages and orchestration ----------------------------------------------------------------


def make_run(tmp_path: Path, root: Path, out: list[str]) -> Verification:
    """Create a `Verification` around a root checkout.

    Parameters:
        tmp_path (Path): test-owned directory.
        root (Path): checkout to verify.
        out (list[str]): receipt sink.

    Returns:
        Verification: the run state with its scratch created.
    """
    scratch = tmp_path / "run-scratch"
    scratch.mkdir()
    cfg = Config(root, host_verify.DEAD_REGISTRY, 120)
    return Verification(cfg, scratch, Runner(scratch, 120), out.append)


def test_tools_stage_requires_every_tool(tmp_path: Path, repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Fail when a required tool is not on PATH, pass when all are.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
        monkeypatch (pytest.MonkeyPatch): environment patcher.
    """
    run_state = make_run(tmp_path, repo, [])
    run_state.tools()
    empty = tmp_path / "empty"
    empty.mkdir()
    monkeypatch.setenv("PATH", str(empty))
    with pytest.raises(StageError, match="not found"):
        run_state.tools()


def test_host_facts_stage_prints_closed_lines(tmp_path: Path, repo: Path) -> None:
    """Print the real host's facts through the stage.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
    """
    out: list[str] = []
    make_run(tmp_path, repo, out).host_facts()
    assert len(out) == 5
    assert all(is_receipt_line(line) for line in out)


def test_source_stage_and_candidate(tmp_path: Path, repo: Path, env: dict[str, str]) -> None:
    """Refuse a dirty tree or core, print commit and inputs when clean, then copy both repositories.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout, whose Gitlink has no nested repository.
        env (dict[str, str]): child environment.
    """
    out: list[str] = []
    run_state = make_run(tmp_path, repo, out)
    (repo / "dirty.txt").write_text("x")
    with pytest.raises(StageError, match="not clean"):
        run_state.source()
    (repo / "dirty.txt").unlink()
    core = repo / "forks/pi"
    core.mkdir(parents=True)
    run(core, env, "git", "init", "-q")
    (core / "f").write_text("f")
    run(core, env, "git", "add", ".")
    commit(core, env, "core")
    with pytest.raises(StageError, match="not clean"):  # core HEAD is not the Gitlink
        run_state.source()
    head = run(core, env, "git", "rev-parse", "HEAD").strip()
    run(repo, env, "git", "update-index", "--cacheinfo", f"160000,{head},forks/pi")
    commit(repo, env, "pin core")
    (core / "f").write_text("dirty")
    with pytest.raises(StageError, match="not clean"):
        run_state.source()
    (core / "f").write_text("f")
    run_state.source()
    assert [line.split(":")[0] for line in out] == ["commit", "inputs"]
    assert run_state.commit in out[0]
    run_state.candidate_stage()
    assert (run_state.candidate / "forks/pi/f").read_text() == "f"
    assert run(run_state.candidate, env, "git", "rev-parse", "HEAD").strip() == run_state.commit
    with pytest.raises(StageError, match="differs"):
        run_state.clone(repo, tmp_path / "again", "0" * 40)


class Planned(Verification):
    """A run whose installer plan result is canned."""

    result = Completed(0, "", "")

    def plan(self) -> Completed:
        """Return the canned result.

        Returns:
            Completed: canned installer result.
        """
        self.layouts += 1
        return self.result


def planned(tmp_path: Path, repo: Path, result: Completed, sha: str = SHA) -> Planned:
    """Create a `Planned` run with a stubbed bundle.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
        result (Completed): canned installer result.
        sha (str): bundle `source_sha`.

    Returns:
        Planned: the run state.
    """
    scratch = tmp_path / "planned"
    scratch.mkdir()
    state = Planned(Config(repo, "r", 1), scratch, Runner(scratch, 1), lambda line: None)
    state.commit = SHA
    state.result = result
    state.bundle_dir = scratch / "bundle"
    state.bundle_dir.mkdir()
    (state.bundle_dir / "t.tgz").write_bytes(b"0123456789")
    package = SimpleNamespace(tarball="t.tgz")
    state.bundle = cast("Any", SimpleNamespace(source_sha=sha, packages={"p": package}))
    state.stack = cast(
        "Any",
        SimpleNamespace(
            sources=["npm:a@1"], disabled_extensions={}, core=SimpleNamespace(tag="v1.3.0-nredd.1")
        ),
    )
    return state


def test_installer_plan_stage_outcomes(tmp_path: Path, repo: Path) -> None:
    """Pass a matching plan; fail on a foreign bundle, an installer failure, or a bad transcript.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
    """
    agent = tmp_path / "planned/layout-1/.pi/agent"
    good = Completed(0, "", plan_log("npm:a@1", agent=str(agent)))
    planned(tmp_path, repo, good).installer_plan()
    for sub, result, sha, reason in (
        ("foreign", good, "b" * 40, "source commit"),
        ("failed", Completed(2, "", ""), SHA, "exited 2"),
        ("headings", Completed(0, "", plan_log("npm:a@1").splitlines()[0]), SHA, "sources"),
    ):
        (tmp_path / sub).mkdir()
        with pytest.raises(StageError, match=reason):
            planned(tmp_path / sub, repo, result, sha).installer_plan()


@pytest.mark.parametrize(
    ("result", "reason"),
    [
        (Completed(1, "", ""), "runtime probe exited 1"),
        (Completed(0, "", ""), "did not report success"),
        (Completed(0, "runtime-graph: ok\nextra\n", ""), "did not report success"),
    ],
)
def test_runtime_graph_stage_refuses_a_host_without_a_graph(
    tmp_path: Path, repo: Path, monkeypatch: pytest.MonkeyPatch, result: Completed, reason: str
) -> None:
    """The probe's exit and success line decide the stage; it runs the candidate's own probe.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
        monkeypatch (pytest.MonkeyPatch): attribute patcher.
        result (Completed): canned probe result.
        reason (str): expected refusal text.
    """
    state = planned(tmp_path, repo, result)
    state.candidate = tmp_path / "candidate"
    seen: list[tuple[str, tuple[str, ...]]] = []

    def fake_entry(module: str, release: Path, *args: str, cwd: Path, env: dict[str, str]) -> Completed:
        """Record the probe invocation.

        Parameters:
            module (str): entry module.
            release (Path): `release/` directory.
            *args (str): probe arguments.
            cwd (Path): working directory.
            env (dict[str, str]): child environment.

        Returns:
            Completed: the canned result.
        """
        seen.append((module, args))
        return result

    monkeypatch.setattr(state, "entry", fake_entry)
    with pytest.raises(StageError, match=reason):
        state.runtime_graph()
    assert seen == [("pi_release.runtime_probe", ("--root", str(state.candidate), "--source-sha", SHA))]
    monkeypatch.setattr(state, "entry", lambda *args, **kwargs: Completed(0, "runtime-graph: ok\n", ""))
    state.runtime_graph()


def test_plan_control_requires_the_verification_exit(tmp_path: Path, repo: Path) -> None:
    """Corrupt a tarball byte, accept exit 3 only.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
    """
    state = planned(tmp_path, repo, Completed(3, "", ""))
    state.plan_control()
    assert (state.bundle_dir / "t.tgz").read_bytes() != b"0123456789"
    state.result = Completed(0, "", plan_log("npm:a@1"))
    with pytest.raises(StageError, match="corrupted bundle exited 0"):
        state.plan_control()


def test_dev_bundle_stage_reports_a_failing_producer(
    tmp_path: Path, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Name the producer when it exits nonzero.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
        monkeypatch (pytest.MonkeyPatch): attribute patcher.
    """
    state = make_run(tmp_path, repo, [])
    state.candidate.mkdir()
    (state.candidate / "package-lock.json").write_text("{}")
    calls: list[Any] = []

    def fake_check(label: str, argv: Any, **_: Any) -> str:
        """Record the command instead of running it.

        Parameters:
            label (str): command label.
            argv (Any): command line.
            **_ (Any): ignored keyword arguments.

        Returns:
            str: empty output.
        """
        calls.append((label, argv))
        return ""

    monkeypatch.setattr(state.runner, "check", fake_check)
    monkeypatch.setattr(state, "entry", lambda *a, **k: Completed(7, "", ""))
    with pytest.raises(StageError, match="pi-dev-bundle exited 7"):
        state.dev_bundle()
    assert calls[0][1][:3] == ["npm", "ci", "--ignore-scripts"]
    monkeypatch.setattr(state, "entry", lambda *a, **k: Completed(0, "", ""))
    monkeypatch.setattr(host_verify, "read_bundle", lambda directory: ("bundle", "stack"))
    state.dev_bundle()
    assert (state.bundle, state.stack) == ("bundle", "stack")


def test_entry_points_the_interpreter_at_a_release_directory(tmp_path: Path, repo: Path) -> None:
    """Import the requested module from the given release directory.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
    """
    release = tmp_path / "rel"
    (release / "fake_mod").mkdir(parents=True)
    (release / "fake_mod/__init__.py").write_text(
        "import sys\ndef main():\n    print(sys.argv[1:])\n    return 5\n"
    )
    state = make_run(tmp_path, repo, [])
    env = state.env(offline=True)
    done = state.entry("fake_mod", release, "--x", cwd=tmp_path, env=env)
    assert (done.returncode, done.stdout) == (5, "['--x']\n")


@pytest.mark.parametrize("failure", [RuntimeError("boom"), SystemExit(143), KeyboardInterrupt()])
def test_verify_stops_at_the_first_failure_and_cleans_up(
    private_home: Path, repo: Path, monkeypatch: pytest.MonkeyPatch, failure: BaseException
) -> None:
    """Print FAIL for the failing stage, skip later stages, remove scratch, and keep the output closed.

    Parameters:
        private_home (Path): HOME whose scratch cache must end up empty.
        repo (Path): disposable checkout.
        monkeypatch (pytest.MonkeyPatch): attribute patcher.
        failure (BaseException): what the `host-facts` stage raises.
    """

    def boom(self: Verification) -> None:
        """Fail the way the parameter says.

        Parameters:
            self (Verification): the run state.

        Raises:
            BaseException: always.
        """
        raise failure

    monkeypatch.setattr(Verification, "host_facts", boom)
    out: list[str] = []
    assert not verify(Config(repo, "r", 60), out.append)
    assert out == ["PASS: tools", "FAIL: host-facts", "PASS: cleanup", "result: FAIL"]
    assert list((private_home / ".cache/pi-verify-host").iterdir()) == []


def test_verify_reports_a_stage_error_and_a_cleanup_failure(
    tmp_path: Path, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Treat a scratch that cannot be removed as a failed run, even when every stage passed.

    Parameters:
        tmp_path (Path): test-owned scratch parent.
        repo (Path): disposable checkout.
        monkeypatch (pytest.MonkeyPatch): attribute patcher.
    """
    out: list[str] = []
    assert not verify(Config(repo, "r", 60), out.append)  # clean tree, but no nested core
    assert out[-3:] == ["FAIL: source", "PASS: cleanup", "result: FAIL"]
    stages = (
        "tools",
        "host_facts",
        "source",
        "candidate_stage",
        "dev_bundle",
        "installer_plan",
        "runtime_graph",
        "tool_smoke",
        "doctor",
        "plan_control",
    )
    for stage in stages:
        monkeypatch.setattr(Verification, stage, lambda self: None)
    monkeypatch.setattr(host_verify, "remove_scratch", lambda path: False)
    out.clear()
    assert not verify(Config(repo, "r", 60), out.append)
    assert out[-2:] == ["FAIL: cleanup", "result: FAIL"]
    assert out.count("PASS: plan-control") == 1


def test_remove_scratch_and_terminating_signals(tmp_path: Path, repo: Path) -> None:
    """Delete a tree, report a missing one as gone, and convert SIGTERM and SIGHUP into `SystemExit`.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout, for `main`.
    """
    victim = tmp_path / "v"
    (victim / "a").mkdir(parents=True)
    assert host_verify.remove_scratch(victim)
    assert host_verify.remove_scratch(victim)
    with pytest.raises(SystemExit) as stop:
        host_verify._terminate(15, None)
    assert stop.value.code == 143
    main(["--root", str(repo), "--inputs-only"])
    assert signal.getsignal(signal.SIGTERM) is host_verify._terminate
    assert signal.getsignal(signal.SIGHUP) is host_verify._terminate


def test_main_runs_the_full_verification_path(
    tmp_path: Path, repo: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Return 1 and print a closed receipt when the first stage that touches the checkout fails.

    Parameters:
        tmp_path (Path): test-owned scratch parent.
        repo (Path): disposable checkout without a nested core.
        capsys (pytest.CaptureFixture[str]): stdout capture.
    """
    code = main(["--root", str(repo), "--timeout", "60"])
    lines = capsys.readouterr().out.splitlines()
    assert code == 1
    assert lines[-1] == "result: FAIL"
    assert all(is_receipt_line(line) for line in lines)


def test_plan_runs_the_bundles_own_installer_in_a_fresh_layout(
    tmp_path: Path, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Point the installer at the bundle's `release/`, a new HOME per call, and the bundle's core shim first.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
        monkeypatch (pytest.MonkeyPatch): attribute patcher.
    """
    state = make_run(tmp_path, repo, [])
    calls: list[Any] = []

    def fake_entry(module: str, release: Path, *args: str, cwd: Path, env: dict[str, str]) -> Completed:
        """Record the entry-point call instead of running it.

        Parameters:
            module (str): entry module.
            release (Path): release directory.
            *args (str): arguments.
            cwd (Path): working directory.
            env (dict[str, str]): child environment.

        Returns:
            Completed: a passing result.
        """
        calls.append((module, release, args, env))
        return Completed(0, "", "")

    monkeypatch.setattr(state, "entry", fake_entry)
    state.plan()
    state.plan()
    (module, release, args, env), (_, _, _, second) = calls
    assert (module, release) == ("pi_release.install", state.bundle_dir / "release")
    assert args == ("--packages-only", "--dev-bundle", str(state.bundle_dir), "--plan")
    assert env["PATH"].startswith(str(state.bundle_dir.resolve() / "core/node_modules/.bin"))
    assert env["PI_OFFLINE"] == "1"
    assert env["HOME"] != second["HOME"]


def test_scratch_is_under_the_home_cache_checked_and_removed(
    repo: Path, private_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Create scratch under `~/.cache/pi-verify-host`, check its device against HOME, remove it afterwards.

    Parameters:
        repo (Path): disposable checkout.
        private_home (Path): HOME.
        monkeypatch (pytest.MonkeyPatch): attribute patcher.
    """
    cache = private_home / ".cache/pi-verify-host"
    cfg = Config(repo, host_verify.DEAD_REGISTRY, 60)
    scratch = host_verify.make_scratch()
    assert scratch.parent == cache.resolve()
    state = Verification(cfg, scratch, Runner(scratch, 60), lambda line: None)
    state.host_facts()
    assert host_verify.same_device(scratch, private_home)
    with monkeypatch.context() as patched:
        patched.setattr(host_verify, "same_device", lambda first, second: False)
        with pytest.raises(StageError, match="filesystem of HOME"):
            state.host_facts()
    assert host_verify.remove_scratch(scratch)
    assert list(cache.iterdir()) == []
    out: list[str] = []
    assert not verify(cfg, out.append)  # no nested core in the disposable repo: fails at `source`
    assert out[-3:] == ["FAIL: source", "PASS: cleanup", "result: FAIL"]
    assert list(cache.iterdir()) == []


def test_built_requires_a_bundle(tmp_path: Path, repo: Path) -> None:
    """Refuse to plan or control before a bundle exists.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
    """
    state = make_run(tmp_path, repo, [])
    for stage in (state.installer_plan, state.tool_smoke, state.plan_control):
        with pytest.raises(StageError, match="no bundle"):
            stage()


def test_a_second_signal_cannot_interrupt_scratch_removal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Ignore termination signals while removing scratch, and restore the handlers afterwards.

    Parameters:
        tmp_path (Path): test-owned directory.
        monkeypatch (pytest.MonkeyPatch): attribute patcher.
    """
    victim = tmp_path / "v"
    victim.mkdir()
    signal.signal(signal.SIGTERM, host_verify._terminate)
    real = cast("Any", host_verify.shutil.rmtree)

    def signalled(path: Path, **kwargs: Any) -> None:
        """Receive a second SIGTERM mid-removal, then remove for real.

        Parameters:
            path (Path): directory being removed.
            **kwargs (Any): `rmtree` keyword arguments.
        """
        os.kill(os.getpid(), signal.SIGTERM)
        real(path, **kwargs)

    monkeypatch.setattr(host_verify.shutil, "rmtree", signalled)
    assert host_verify.remove_scratch(victim)
    assert signal.getsignal(signal.SIGTERM) is host_verify._terminate


def test_failures_before_the_first_stage_have_no_traceback(
    repo: Path,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Report a missing root and an uncreatable scratch as closed FAIL lines.

    Parameters:
        repo (Path): disposable checkout.
        tmp_path (Path): test-owned directory.
        capsys (pytest.CaptureFixture[str]): output capture.
        caplog (pytest.LogCaptureFixture): log capture; `basicConfig` is a no-op under pytest.
        monkeypatch (pytest.MonkeyPatch): environment patcher.
    """
    assert main(["--root", str(tmp_path / "missing"), "--inputs-only"]) == 1
    captured = capsys.readouterr()
    assert captured.out == "FAIL: source\n"
    assert "source: FileNotFoundError" in caplog.messages
    assert str(tmp_path) not in caplog.text
    caplog.clear()
    blocker = tmp_path / "blocker"
    blocker.write_text("file")
    monkeypatch.setenv("HOME", str(blocker))
    assert main(["--root", str(repo)]) == 1
    captured = capsys.readouterr()
    assert captured.out == "result: FAIL\n"
    assert any(message.startswith("setup: ") and "/" not in message for message in caplog.messages)
    assert str(tmp_path) not in caplog.text


# --- tool smoke and doctor -------------------------------------------------------------------


def tool_events(*events: dict[str, Any], noise: str = "starting") -> str:
    """Render a `--mode json` stream with a noise line.

    Parameters:
        *events (dict[str, Any]): events, one per line.
        noise (str): a non-JSON first line.

    Returns:
        str: the stream.
    """
    return "\n".join([noise, *(json.dumps(event) for event in events)]) + "\n"


def bash_end(text: str, **extra: Any) -> dict[str, Any]:
    """Build a settled `bash` execution event.

    Parameters:
        text (str): result text.
        **extra (Any): fields merged over the event.

    Returns:
        dict[str, Any]: the event.
    """
    event = {
        "type": "tool_execution_end",
        "toolName": "bash",
        "result": {"content": [{"type": "text", "text": text}]},
    }
    return event | extra


def test_check_smoke_accepts_a_real_bash_result() -> None:
    """Accept the computed output, among noise and unrelated events."""
    stream = tool_events(
        {"type": "tool_execution_start", "toolName": "bash"},
        bash_end("pi-verify-host-42\n"),
    )
    check_smoke(stream)


@pytest.mark.parametrize(
    "stream",
    [
        "",
        "not json\n[1]\n7\n",
        # The command text alone (an echo of the script, no execution) must not pass.
        tool_events(bash_end("echo pi-verify-host-$((6 * 7))")),
        tool_events(bash_end("pi-verify-host-42", isError=True)),
        tool_events({**bash_end("pi-verify-host-42"), "result": {"isError": True, "content": []}}),
        tool_events(bash_end("pi-verify-host-42", toolName="read")),
        tool_events(bash_end("pi-verify-host-42", type="tool_execution_start")),
        tool_events(bash_end("pi-verify-host-42", result=5)),
        tool_events(bash_end("pi-verify-host-42", result={"content": "pi-verify-host-42"})),
        tool_events(
            bash_end("pi-verify-host-42", result={"content": ["pi-verify-host-42", {"type": "image"}]})
        ),
    ],
)
def test_check_smoke_rejects(stream: str) -> None:
    """Refuse streams without a successful bash result carrying the computed output.

    Parameters:
        stream (str): a core CLI event stream.
    """
    with pytest.raises(StageError, match="no successful bash"):
        check_smoke(stream)


GOOD_DOCTOR = {
    "ok": True,
    "checks": [
        {"name": "settings", "status": "pass", "reason": "/Users/<user>/leak", "verified": 1},
        {"name": "owned-integrity", "status": "warn", "reason": "r", "verified": 0},
    ],
}


def test_parse_doctor_keeps_only_names_and_statuses() -> None:
    """Drop reasons and paths: nothing but (name, status) survives."""
    ok, checks = parse_doctor(json.dumps(GOOD_DOCTOR))
    assert (ok, checks) == (True, [("settings", "pass"), ("owned-integrity", "warn")])
    assert "leak" not in repr(checks)


@pytest.mark.parametrize(
    "report",
    [
        "not json",
        "[]",
        json.dumps({"ok": True}),
        json.dumps({"ok": True, "checks": "x"}),
        json.dumps({"ok": True, "checks": []}),
        json.dumps({"ok": True, "checks": [{"name": "a", "status": "pass"}] * 65}),
        json.dumps({"checks": GOOD_DOCTOR["checks"]}),
        json.dumps({"ok": "yes", "checks": GOOD_DOCTOR["checks"]}),
        json.dumps({"ok": True, "checks": ["settings"]}),
        json.dumps({"ok": True, "checks": [{"name": "/Users/<user>/x", "status": "pass"}]}),
        json.dumps({"ok": True, "checks": [{"name": "Settings", "status": "pass"}]}),
        json.dumps({"ok": True, "checks": [{"name": 3, "status": "pass"}]}),
        json.dumps({"ok": True, "checks": [{"name": "settings", "status": "great"}]}),
        json.dumps({"ok": True, "checks": [{"name": "settings"}]}),
        json.dumps({"ok": True, "checks": [{"name": "a" * 41, "status": "pass"}]}),
    ],
)
def test_parse_doctor_rejects_everything_else(report: str) -> None:
    """Refuse output outside the doctor's JSON shape or the name and status grammar.

    Parameters:
        report (str): doctor standard output.
    """
    with pytest.raises(StageError, match="malformed"):
        parse_doctor(report)


class Canned(Runner):
    """A runner that records each child and returns a canned result instead of running it."""

    def __init__(self, scratch: Path) -> None:
        """Create the runner.

        Parameters:
            scratch (Path): scratch directory.
        """
        super().__init__(scratch, 1)
        self.result = Completed(0, tool_events(bash_end("pi-verify-host-42")), "")
        self.calls: list[Any] = []

    def run(self, argv: Any, *, cwd: Path, env: Any) -> Completed:
        """Record the child.

        Parameters:
            argv (Any): command line.
            cwd (Path): working directory.
            env (Any): child environment.

        Returns:
            Completed: the canned result.
        """
        self.calls.append((list(argv), cwd, dict(env), json.loads(Path(env["HARNESS_SCRIPT"]).read_text())))
        return self.result


def smoke_state(tmp_path: Path, repo: Path, *, faux: bool = True) -> tuple[Verification, Canned]:
    """Create a run with a stub bundle and a recording runner.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
        faux (bool): create the candidate's faux provider file.

    Returns:
        tuple[Verification, Canned]: the run and its recording runner.
    """
    scratch = tmp_path / "run-scratch"
    scratch.mkdir()
    runner = Canned(scratch)
    state = Verification(Config(repo, host_verify.DEAD_REGISTRY, 1), scratch, runner, lambda line: None)
    state.bundle_dir.mkdir()
    state.bundle = cast("Any", SimpleNamespace(core_bin="core/cli.js"))
    state.stack = cast("Any", SimpleNamespace())
    if faux:
        faux_file = state.candidate / host_verify.FAUX_EXTENSION
        faux_file.parent.mkdir(parents=True)
        faux_file.write_text("")
    return state, runner


def test_tool_smoke_runs_the_bundles_core_with_the_faux_provider(
    tmp_path: Path, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Run the bundle's CLI with the scripted faux provider offline, in scratch, with no caller state.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
        monkeypatch (pytest.MonkeyPatch): environment patcher.
    """
    monkeypatch.setenv("BASH_ENV", "/nonexistent")
    monkeypatch.setenv("GITHUB_TOKEN", "canary-token")
    state, runner = smoke_state(tmp_path, repo)
    state.tool_smoke()
    argv, cwd, env, script = runner.calls[0]
    assert argv[:2] == ["node", str(state.bundle_dir / "core/cli.js")]
    assert argv[argv.index("-e") + 1] == str(state.candidate / host_verify.FAUX_EXTENSION)
    assert argv[argv.index("--model") + 1] == "faux/main"
    assert set(host_verify.SMOKE_ISOLATION_FLAGS) <= set(argv)
    assert {"--no-session", "--no-approve", "-nc", "-ns", "-np", "--no-themes", "-ne"} <= set(argv)
    assert script == host_verify.SMOKE_SCRIPT
    assert cwd.is_relative_to(state.scratch)
    assert env["PI_OFFLINE"] == "1"
    assert env["npm_config_registry"] == host_verify.DEAD_REGISTRY
    assert Path(env["HOME"]).is_relative_to(state.scratch)
    assert env["PATH"].startswith(str(state.bundle_dir.resolve() / "core/node_modules/.bin"))
    assert "BASH_ENV" not in env
    assert "canary-token" not in "".join(env.values())


def test_tool_smoke_failures(tmp_path: Path, repo: Path) -> None:
    """Fail on a missing faux provider, a failing CLI and a stream without the bash result.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
    """
    (tmp_path / "a").mkdir()
    state, runner = smoke_state(tmp_path / "a", repo, faux=False)
    with pytest.raises(StageError, match="faux provider is missing"):
        state.tool_smoke()
    assert runner.calls == []
    for sub, result, reason in (
        ("b", Completed(3, "", ""), "core CLI exited 3"),
        ("c", Completed(0, "{}\n", ""), "no successful bash"),
    ):
        (tmp_path / sub).mkdir()
        state, runner = smoke_state(tmp_path / sub, repo)
        runner.result = result
        with pytest.raises(StageError, match=reason):
            state.tool_smoke()


class DoctorRun(Verification):
    """A run whose `pi-doctor` child is canned and recorded."""

    def __init__(self, cfg: Config, scratch: Path, runner: Runner, out: Callable[[str], None]) -> None:
        """Create the run with an empty canned result.

        Parameters:
            cfg (Config): settings.
            scratch (Path): scratch directory.
            runner (Runner): child runner.
            out (Callable[[str], None]): receipt sink.
        """
        super().__init__(cfg, scratch, runner, out)
        self.result = Completed(0, "", "")
        self.calls: list[Any] = []

    def entry(self, module: str, release: Path, *args: str, cwd: Path, env: dict[str, str]) -> Completed:
        """Record the doctor invocation instead of running it.

        Parameters:
            module (str): entry module.
            release (Path): release directory.
            *args (str): arguments.
            cwd (Path): working directory.
            env (dict[str, str]): child environment.

        Returns:
            Completed: the canned result.
        """
        self.calls.append((module, release, args, cwd, env))
        return self.result


def doctor_state(
    tmp_path: Path, repo: Path, result: Completed, out: list[str], *, install: bool = True
) -> tuple[DoctorRun, list[Any]]:
    """Create a run whose `pi-doctor` child is canned, against a synthetic live agent directory.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
        result (Completed): canned doctor result.
        out (list[str]): receipt sink.
        install (bool): create the live `settings.json`.

    Returns:
        tuple[DoctorRun, list[Any]]: the run and its recorded `(module, release, args, cwd, env)` calls.
    """
    scratch = tmp_path / "run-scratch"
    scratch.mkdir()
    state = DoctorRun(Config(repo, host_verify.DEAD_REGISTRY, 1), scratch, Runner(scratch, 1), out.append)
    state.result = result
    if install:
        agent = Path.home() / ".pi/agent"
        agent.mkdir(parents=True, exist_ok=True)
        (agent / "settings.json").write_text("{}")
    return state, state.calls


def test_doctor_reads_the_live_agent_dir_and_prints_only_names_and_statuses(
    tmp_path: Path, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Run the candidate's doctor against the real HOME with the live selectors, and print a closed result.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
        monkeypatch (pytest.MonkeyPatch): environment patcher.
    """
    monkeypatch.setenv("PI_CONFIG_DIR", "/live/config")
    monkeypatch.setenv("OMP_CONFIG_DIR", "/live/omp")
    monkeypatch.setenv("GITHUB_TOKEN", "canary-token")
    monkeypatch.setenv("GIT_DIR", "/nonexistent")
    out: list[str] = []
    state, calls = doctor_state(tmp_path, repo, Completed(0, json.dumps(GOOD_DOCTOR), ""), out)
    state.doctor()
    assert out == ["check: settings pass", "check: owned-integrity warn"]
    assert all(is_receipt_line(line) for line in out)
    module, release, args, cwd, env = calls[0]
    assert (module, release, args) == (
        "pi_release.doctor",
        state.candidate / "release",
        ("--json", "--dev-bundle"),
    )
    assert cwd == state.scratch
    assert env["HOME"] == str(Path.home())
    assert env["PI_CODING_AGENT_DIR"] == str(Path.home() / ".pi/agent")
    assert env["PI_CONFIG_DIR"] == "/live/config"
    assert env["OMP_CONFIG_DIR"] == "/live/omp"
    assert "GIT_DIR" not in env
    assert "canary-token" not in "".join(env.values())


def test_doctor_honours_an_explicit_live_agent_dir(
    tmp_path: Path, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Treat `PI_CODING_AGENT_DIR` as the live install, absolute or refused.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
        monkeypatch (pytest.MonkeyPatch): environment patcher.
    """
    live = tmp_path / "elsewhere"
    live.mkdir()
    (live / "settings.json").write_text("{}")
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(live))
    state, calls = doctor_state(tmp_path, repo, Completed(0, json.dumps(GOOD_DOCTOR), ""), [], install=False)
    state.doctor()
    assert calls[0][4]["PI_CODING_AGENT_DIR"] == str(live)
    monkeypatch.setenv("PI_CODING_AGENT_DIR", "relative/agent")
    with pytest.raises(StageError, match="not an absolute path"):
        state.doctor()
    assert len(calls) == 1


def test_doctor_without_a_live_install_is_skipped_not_run(tmp_path: Path, repo: Path) -> None:
    """Report the absent install as a skip and never start the doctor.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
    """
    out: list[str] = []
    state, calls = doctor_state(tmp_path, repo, Completed(0, "", ""), out, install=False)
    with pytest.raises(Skipped, match="no live install"):
        state.doctor()
    assert (out, calls) == ([], [])


@pytest.mark.parametrize(
    ("result", "printed"),
    [
        (Completed(0, "garbage", ""), 0),
        (Completed(1, json.dumps(GOOD_DOCTOR), ""), 2),
        (Completed(0, json.dumps(GOOD_DOCTOR | {"ok": False}), ""), 2),
        (Completed(0, json.dumps({"ok": True, "checks": [{"name": "settings", "status": "fail"}]}), ""), 1),
    ],
)
def test_doctor_failures_print_what_is_known_then_fail(
    tmp_path: Path, repo: Path, result: Completed, printed: int
) -> None:
    """Fail on malformed output, a nonzero exit, `ok: false` or a failing check.

    Parameters:
        tmp_path (Path): test-owned directory.
        repo (Path): disposable checkout.
        result (Completed): canned doctor result.
        printed (int): how many check lines precede the failure.
    """
    out: list[str] = []
    state, _ = doctor_state(tmp_path, repo, result, out)
    with pytest.raises(StageError):
        state.doctor()
    assert len(out) == printed


def test_verify_prints_skip_for_the_doctor_and_still_passes(
    repo: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Run on past a skipped doctor; the result passes and the reason stays on stderr.

    Parameters:
        repo (Path): disposable checkout.
        monkeypatch (pytest.MonkeyPatch): attribute patcher.
        caplog (pytest.LogCaptureFixture): log capture.
    """
    for stage in (
        "tools",
        "host_facts",
        "source",
        "candidate_stage",
        "dev_bundle",
        "installer_plan",
        "runtime_graph",
        "tool_smoke",
        "plan_control",
    ):
        monkeypatch.setattr(Verification, stage, lambda self: None)

    def absent(self: Verification) -> None:
        """Find no live install.

        Parameters:
            self (Verification): the run state.

        Raises:
            Skipped: always.
        """
        raise Skipped("no live install")

    monkeypatch.setattr(Verification, "doctor", absent)
    out: list[str] = []
    assert verify(Config(repo, "r", 60), out.append)
    assert [line for line in out if line.startswith("SKIP")] == ["SKIP: doctor"]
    assert out[-3:] == ["PASS: plan-control", "PASS: cleanup", "result: PASS"]
    assert "doctor: no live install" in caplog.messages
