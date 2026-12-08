"""Host acceptance: build a dev bundle from a checkout and prove its installer plan on this host.

One command prints a closed-grammar receipt that is safe to paste in a public issue. Every child
runs in its own process group with a timeout and a scrubbed environment, inside scratch that is
removed in `finally`; no child output is ever forwarded. The installer plan runs in a throwaway
layout (a pending journal is unreachable) and is checked line by line against the bundle manifest,
then a corrupted tarball must be refused so the check is proven to discriminate.

Stages, in order: `tools`, `host-facts`, `source`, `candidate`, `dev-bundle`, `installer-plan`,
`runtime-graph`, `tool-smoke`, `doctor`, `plan-control`, `cleanup`. The first failure prints
`FAIL: <stage>` and exits 1. `runtime-graph` runs the installer's graph selection over the candidate's source
locks, which the dev-bundle plan never reads.
`tool-smoke` runs the bundle's own core CLI with the scripted faux provider and one `bash` tool call
(no real model). `doctor` is the one stage that reads live state: `pi-doctor` runs read-only against
the real agent directory and only check names and statuses are consumed. With no live install it
prints `SKIP: doctor` and the run still passes; promotion needs a receipt with `PASS: doctor`.

`--inputs-only` prints just the inputs digest (SHA-256 over git object ids of a fixed path list) for
any revision without building, so a receipt is stale exactly when its digest differs.

References:
- https://github.com/nredd/pi-harness/issues/1632
- https://github.com/nredd/pi-harness/issues/1633
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import TYPE_CHECKING

from pi_release.dev_bundle import Bundle, read_bundle
from pi_release.install import ExitCode
from pi_release.paths import is_wsl
from pi_release.process_group import GROUP_LISTING_TIMEOUT_S, kill_owned_group
from pi_release.runtime_lock import npm_env
from pi_release.runtime_probe import OK_LINE

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator, Mapping, Sequence
    from types import FrameType

    from pi_release.stack import Stack

LOGGER = logging.getLogger(__name__)


class Stage(StrEnum):
    """Verification stages, in run order; the names are the receipt's stage vocabulary."""

    TOOLS = "tools"
    HOST_FACTS = "host-facts"
    SOURCE = "source"
    CANDIDATE = "candidate"
    DEV_BUNDLE = "dev-bundle"
    INSTALLER_PLAN = "installer-plan"
    RUNTIME_GRAPH = "runtime-graph"
    TOOL_SMOKE = "tool-smoke"
    DOCTOR = "doctor"
    PLAN_CONTROL = "plan-control"
    CLEANUP = "cleanup"


class Verdict(StrEnum):
    """A stage's receipt verdict."""

    PASS = "PASS"
    FAIL = "FAIL"
    SKIP = "SKIP"


class DoctorStatus(StrEnum):
    """Statuses `pi-doctor` reports for a check."""

    PASS = "pass"
    WARN = "warn"
    FAIL = "fail"
    SKIP = "skip"


class System(StrEnum):
    """Operating systems a receipt may name."""

    DARWIN = "Darwin"
    LINUX = "Linux"


class Machine(StrEnum):
    """Architectures a receipt may name."""

    ARM64 = "arm64"
    AARCH64 = "aarch64"
    X86_64 = "x86_64"


class Wsl(StrEnum):
    """WSL fact: absent, or provably WSL2. WSL1 is not representable."""

    NO = "no"
    V2 = "2"


class Filesystem(StrEnum):
    """Filesystem types a receipt may name; anything else is `other`."""

    APFS = "apfs"
    HFS = "hfs"
    EXT4 = "ext4"
    XFS = "xfs"
    BTRFS = "btrfs"
    TMPFS = "tmpfs"
    OVERLAY = "overlay"
    NINE_P = "9p"
    DRVFS = "drvfs"
    VIRTIOFS = "virtiofs"
    OTHER = "other"


REQUIRED_TOOLS = ("git", "node", "npm", "gh")
# Fixed, so a receipt's `inputs` means the same thing everywhere. `forks/pi` is the core Gitlink.
INPUT_PATHS = ("forks/pi", "packages", "release", "package.json", "package-lock.json")
GITLINK_MODE = "160000"
PUBLIC_REGISTRY = "https://registry.npmjs.org/"
# Installer registry stand-in: nothing listens on the discard port, so a stray fetch fails fast.
DEAD_REGISTRY = "http://127.0.0.1:9/"
DEFAULT_TIMEOUT_S = 1800.0
DOCTOR_NAME = re.compile(r"[a-z][a-z0-9-]{0,39}")
MAX_DOCTOR_CHECKS = 64
RECEIPT = re.compile(
    "|".join(
        f"(?:{pattern})"
        for pattern in (
            rf"system: (?:{'|'.join(System)})",
            rf"machine: (?:{'|'.join(Machine)})",
            rf"wsl: (?:{'|'.join(Wsl)})",
            r"umask: [0-7]{4}",
            rf"filesystem: (?:{'|'.join(Filesystem)})",
            r"commit: [0-9a-f]{40}",
            r"inputs: [0-9a-f]{64}",
            rf"(?:{'|'.join(Verdict)}): (?:{'|'.join(Stage)})",
            rf"check: {DOCTOR_NAME.pattern} (?:{'|'.join(DoctorStatus)})",
            rf"result: (?:{Verdict.PASS}|{Verdict.FAIL})",
        )
    )
)
TREE_ENTRY = re.compile(r"^(?P<mode>\d+) \w+ (?P<oid>[0-9a-f]{40,64})\t(?P<path>.+)$", re.MULTILINE)
MOUNTINFO = re.compile(r"\d+ \d+ \S+ \S+ (?P<mount>\S+) .* - (?P<fs>\S+) ")
MOUNT = re.compile(r".+? on (?P<mount>.+) \((?P<fs>[^,)]+)")
ESCAPE = re.compile(r"\\([0-7]{3})")
PLAN_HEADER = re.compile(
    r"Stack DEV bundle `(?P<sha>[0-9a-f]{40})` \(UNATTESTED\): core '(?P<tag>[^']+)', packages in order:"
)
PLAN_SOURCE = re.compile(
    r"  (?P<source>\S+)(?: filters \{.*\})?(?P<disabled> DISABLED \(installed, never loaded\))?"
)
PLAN_COUNT = re.compile(r"CREATE install (?P<count>\d+) packages in stack order into '(?P<agent>.+)'")
# Tool smoke: one scripted bash call. The command text never contains its own output, so only a
# real shell execution can produce `SMOKE_OUTPUT`.
FAUX_EXTENSION = Path("tests/integration/providers/faux.ts")
SMOKE_PREFIX = "pi-verify-host-"
SMOKE_OUTPUT = f"{SMOKE_PREFIX}42"
SMOKE_SCRIPT = {
    "providers": {
        "faux": {
            "models": ["main"],
            "steps": [
                {"tools": [{"name": "bash", "args": {"command": f"echo {SMOKE_PREFIX}$((6 * 7))"}}]},
                {"text": "SMOKE-OK"},
            ],
        }
    }
}
# No session, no project trust, and no discovery of context files (`AGENTS.md`/`CLAUDE.md` in the cwd's
# ancestors), skills, prompt templates, themes or extensions: only the explicit faux `-e` loads.
SMOKE_ISOLATION_FLAGS = ("--no-session", "--no-approve", "-nc", "-ns", "-np", "--no-themes", "-ne")
# Doctor reads live state: these select the live agent, config and tool-config locations, so they
# pass through when set. Nothing else from the caller's environment does.
LIVE_SELECTORS = (
    "PI_CODING_AGENT_DIR",
    "PI_CONFIG_DIR",
    "PI_DEFERRED_TOOLS_CONFIG",
    "OMP_CONFIG_DIR",
    "OMP_DEFERRED_TOOLS_CONFIG",
)
PLAN_CLOSING = "Never touched: auth.json, models.json, sessions, memory and every other file in the agent dir"
WAIT_POLL_S = 0.02
TERMINATING = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
ENTRY_CODE = "import sys; from {module} import main; sys.exit(main())"


class StageError(Exception):
    """A stage failed; the message is a fixed reason that never carries child output or paths."""


class Skipped(Exception):
    """A stage found nothing to check; the run continues and the stage prints `SKIP`."""


def is_receipt_line(line: str) -> bool:
    """Check a line against the closed receipt grammar.

    Parameters:
        line (str): one stdout line without its newline.

    Returns:
        bool: the line is a fact, `commit`, `inputs`, stage verdict, `check:` or result line.
    """
    return RECEIPT.fullmatch(line) is not None


def emit(line: str) -> None:
    """Print one receipt line, refusing anything outside the grammar.

    Parameters:
        line (str): the line to print.

    Raises:
        ValueError: the line is not part of the closed grammar.
    """
    if not is_receipt_line(line):
        raise ValueError("Refusing to print a line outside the receipt grammar")
    print(line, flush=True)


@dataclass(frozen=True)
class Completed:
    """A finished child; captured streams are for parsing only and are never printed."""

    returncode: int
    stdout: str
    stderr: str


def wait_for_exit(pid: int, timeout: float) -> None:
    """Wait for a child to exit without reaping it, so its pid keeps naming its process group.

    Parameters:
        pid (int): child process id.
        timeout (float): seconds to wait.

    Raises:
        TimeoutError: the child is still running after `timeout` seconds.
    """
    deadline = time.monotonic() + timeout
    while os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None:
        if time.monotonic() >= deadline:
            raise TimeoutError
        time.sleep(WAIT_POLL_S)


def run_child(
    argv: Sequence[str], *, cwd: Path, env: Mapping[str, str], timeout: float, stdout: Path, stderr: Path
) -> int:
    """Run one child in its own process group and kill the whole group when it ends, however it ends.

    Parameters:
        argv (Sequence[str]): executable and arguments; the executable is resolved on `env["PATH"]`.
        cwd (Path): working directory.
        env (Mapping[str, str]): complete child environment.
        timeout (float): seconds before the group is killed.
        stdout (Path): file that receives standard output.
        stderr (Path): file that receives standard error.

    Returns:
        int: the child's exit status.

    Raises:
        StageError: the executable is missing or the child timed out.
        PermissionError: the group could not be killed (`kill_owned_group`).
    """
    executable = shutil.which(argv[0], path=env["PATH"])
    if executable is None:
        raise StageError(f"missing executable '{Path(argv[0]).name}'")
    launched: list[subprocess.Popen[bytes]] = []  # empty when `Popen` itself failed
    status = -1
    with stdout.open("wb") as out, stderr.open("wb") as err:
        try:
            launched.append(
                subprocess.Popen(
                    [executable, *argv[1:]],
                    cwd=cwd,
                    env=dict(env),
                    stdin=subprocess.DEVNULL,
                    stdout=out,
                    stderr=err,
                    start_new_session=True,
                )
            )
            wait_for_exit(launched[0].pid, timeout)
        except TimeoutError:
            raise StageError(f"'{Path(argv[0]).name}' timed out") from None
        finally:
            for child in launched:
                # The leader is unreaped here, so its pid still names the owned group: kill any member
                # a finished leader left behind, not only the members of a timed-out or interrupted one.
                kill_owned_group(child.pid, GROUP_LISTING_TIMEOUT_S)
                status = child.wait()
    return status


class Runner:
    """Run children for one verification, keeping their streams in numbered scratch files."""

    def __init__(self, scratch: Path, timeout: float) -> None:
        """Create the runner.

        Parameters:
            scratch (Path): verification scratch; `logs/` is created inside it.
            timeout (float): per-child timeout in seconds.
        """
        self.logs = scratch / "logs"
        self.logs.mkdir(parents=True, exist_ok=True)
        self.timeout = timeout
        self.count = 0

    def run(self, argv: Sequence[str], *, cwd: Path, env: Mapping[str, str]) -> Completed:
        """Run a child and return its captured streams.

        Parameters:
            argv (Sequence[str]): executable and arguments.
            cwd (Path): working directory.
            env (Mapping[str, str]): complete child environment.

        Returns:
            Completed: exit status and captured text, unprinted.

        Raises:
            StageError: the executable is missing or the child timed out.
        """
        self.count += 1
        out, err = self.logs / f"{self.count}.out", self.logs / f"{self.count}.err"
        code = run_child(argv, cwd=cwd, env=env, timeout=self.timeout, stdout=out, stderr=err)
        return Completed(code, out.read_text(errors="replace"), err.read_text(errors="replace"))

    def check(self, label: str, argv: Sequence[str], *, cwd: Path, env: Mapping[str, str]) -> str:
        """Run a child that must exit 0.

        Parameters:
            label (str): fixed name used in the failure reason.
            argv (Sequence[str]): executable and arguments.
            cwd (Path): working directory.
            env (Mapping[str, str]): complete child environment.

        Returns:
            str: captured standard output.

        Raises:
            StageError: the child failed or timed out.
        """
        result = self.run(argv, cwd=cwd, env=env)
        if result.returncode != 0:
            raise StageError(f"{label} exited {result.returncode}")
        return result.stdout


def child_env(
    scratch: Path,
    home: Path,
    *,
    registry: str,
    offline: bool,
    path_prefix: Sequence[Path] = (),
) -> dict[str, str]:
    """Build the one environment every child gets: allowlisted, private HOME/config, never `os.environ`.

    `GIT_*`, `BASH_ENV`, `NODE_OPTIONS`, tokens and registry configuration are not inherited. Git, npm
    and Pi state all point into scratch.

    Parameters:
        scratch (Path): verification scratch.
        home (Path): private HOME; the Pi agent directory is `<home>/.pi/agent`.
        registry (str): npm registry URL.
        offline (bool): set `PI_OFFLINE=1`.
        path_prefix (Sequence[Path]): directories searched before the inherited `PATH`.

    Returns:
        dict[str, str]: complete child environment.

    Raises:
        OSError: private configuration cannot be created.
    """
    home.mkdir(parents=True, exist_ok=True)
    (scratch / "tmp").mkdir(exist_ok=True)
    env = npm_env(scratch / "npm")
    env |= {
        "HOME": str(home),
        "TMPDIR": str(scratch / "tmp"),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_CACHE_HOME": str(home / ".cache"),
        "XDG_DATA_HOME": str(home / ".local/share"),
        "XDG_STATE_HOME": str(home / ".local/state"),
        "PI_CODING_AGENT_DIR": str(home / ".pi/agent"),
        "GIT_CONFIG_GLOBAL": str(scratch / "gitconfig"),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_TERMINAL_PROMPT": "0",
        "npm_config_registry": registry,
    }
    if offline:
        env["PI_OFFLINE"] = "1"
    env["PATH"] = os.pathsep.join([*(str(entry) for entry in path_prefix), env["PATH"]])
    return env


def tree_entries(runner: Runner, env: Mapping[str, str], root: Path, rev: str) -> dict[str, tuple[str, str]]:
    """Read the fixed input paths' modes and object ids at a revision.

    Parameters:
        runner (Runner): child runner.
        env (Mapping[str, str]): child environment.
        root (Path): git checkout.
        rev (str): revision to read.

    Returns:
        dict[str, tuple[str, str]]: path -> (mode, object id) for each input path present.

    Raises:
        StageError: git failed.
    """
    output = runner.check("git", ["git", "ls-tree", rev, "--", *INPUT_PATHS], cwd=root, env=env)
    entries: dict[str, tuple[str, str]] = {}
    for entry in TREE_ENTRY.finditer(output):
        entries[entry["path"]] = (entry["mode"], entry["oid"])
    return entries


def inputs_digest(runner: Runner, env: Mapping[str, str], root: Path, rev: str) -> str:
    """Hash git object ids of the fixed input paths at a revision.

    Parameters:
        runner (Runner): child runner.
        env (Mapping[str, str]): child environment.
        root (Path): git checkout.
        rev (str): revision to hash.

    Returns:
        str: SHA-256 hex over `<path>\\0<object id or ->\\n` for each path in `INPUT_PATHS`.

    Raises:
        StageError: git failed, or the revision has no core Gitlink.
    """
    entries = tree_entries(runner, env, root, rev)
    if entries.get("forks/pi", ("", ""))[0] != GITLINK_MODE:
        raise StageError("revision has no core Gitlink")
    payload = "".join(f"{path}\0{entries.get(path, ('', '-'))[1]}\n" for path in INPUT_PATHS)
    return hashlib.sha256(payload.encode()).hexdigest()


def _unescape(mount: str) -> str:
    """Decode the octal escapes (`\\040`) the kernel writes into mount points.

    Parameters:
        mount (str): mount point as written in the mount table.

    Returns:
        str: the real path.
    """
    return ESCAPE.sub(lambda match: chr(int(match[1], 8)), mount)


def filesystem_from_table(table: str, path: Path, *, pattern: re.Pattern[str]) -> Filesystem:
    """Name the filesystem that holds a path: the longest mount point containing it.

    Parameters:
        table (str): `/proc/self/mountinfo` or `mount` output.
        path (Path): absolute resolved path.
        pattern (re.Pattern[str]): line pattern with `mount` and `fs` groups.

    Returns:
        Filesystem: the type of the longest mount containing the path; `other` when unknown.
    """
    best, found = "", Filesystem.OTHER.value
    for line in table.splitlines():
        if (match := pattern.match(line)) is None:
            continue
        mount = _unescape(match["mount"])
        if path.is_relative_to(mount) and len(mount) >= len(best):
            best, found = mount, match["fs"]
    try:
        return Filesystem(found)
    except ValueError:
        return Filesystem.OTHER


@dataclass(frozen=True)
class HostFacts:
    """Closed-enum facts about the host."""

    system: System
    machine: Machine
    wsl: Wsl
    umask: str
    filesystem: Filesystem

    def lines(self) -> list[str]:
        """Render the facts as receipt lines.

        Returns:
            list[str]: one line per fact.
        """
        return [
            f"system: {self.system}",
            f"machine: {self.machine}",
            f"wsl: {self.wsl}",
            f"umask: {self.umask}",
            f"filesystem: {self.filesystem}",
        ]


def collect_facts(
    runner: Runner,
    env: Mapping[str, str],
    *,
    system: str,
    machine: str,
    home: Path,
    version_file: Path = Path("/proc/version"),
    mountinfo: Path = Path("/proc/self/mountinfo"),
) -> HostFacts:
    """Collect the host facts, failing on anything outside the closed enums.

    WSL is `no` or `2` only: a host that looks like WSL (per `is_wsl`) without naming WSL2 in its
    kernel version is refused rather than reported.

    Parameters:
        runner (Runner): child runner, used for `mount` on macOS.
        env (Mapping[str, str]): child environment.
        system (str): `platform.system()`.
        machine (str): `platform.machine()`.
        home (Path): the real home directory whose filesystem is reported.
        version_file (Path): kernel version file; overridable for tests.
        mountinfo (Path): Linux mount table; overridable for tests.

    Returns:
        HostFacts: validated facts.

    Raises:
        StageError: a fact is outside its enum, or WSL is not provably WSL2.
    """
    try:
        host_system, host_machine = System(system), Machine(machine)
    except ValueError:
        # NOTE(redd): the cause is dropped on purpose; the raw values never reach the reason.
        raise StageError("unsupported host class") from None
    wsl = Wsl.NO
    if is_wsl(version_file):
        if "wsl2" not in version_file.read_text().lower():
            raise StageError("WSL is not provably WSL2")
        wsl = Wsl.V2
    mask = os.umask(0)
    os.umask(mask)
    if host_system is System.LINUX:
        table = mountinfo.read_text(errors="replace")
        filesystem = filesystem_from_table(table, home.resolve(), pattern=MOUNTINFO)
    else:
        table = runner.check("mount", ["/sbin/mount"], cwd=home, env=env)
        filesystem = filesystem_from_table(table, home.resolve(), pattern=MOUNT)
    return HostFacts(host_system, host_machine, wsl, f"{mask:04o}", filesystem)


@dataclass(frozen=True)
class PlanExpectation:
    """What the installer plan must say, computed from the bundle manifest and never from the installer."""

    sha: str
    core_tag: str
    sources: tuple[tuple[str, bool], ...]
    agent_dir: str

    @classmethod
    def from_bundle(cls, bundle: Bundle, stack: Stack, agent_dir: Path) -> PlanExpectation:
        """Derive the expectation.

        Parameters:
            bundle (Bundle): the built bundle's manifest.
            stack (Stack): the stack the bundle carries.
            agent_dir (Path): the throwaway layout's agent directory.

        Returns:
            PlanExpectation: ordered sources, each with whether the stack disables it.
        """
        sources = tuple(
            (name, name in stack.disabled_extensions)
            for name in (entry if isinstance(entry, str) else entry.source for entry in stack.sources)
        )
        return cls(bundle.source_sha, stack.core.tag, sources, str(agent_dir))


def check_plan(log: str, expected: PlanExpectation) -> None:
    """Prove a transcript is a complete installer plan for the expected bundle.

    Every check is a whole-line match; a `PENDING:` line anywhere is a hard failure, so a plan against
    leftover state can never pass.

    Parameters:
        log (str): the installer's log (it writes `%(message)s` lines).
        expected (PlanExpectation): the manifest-derived expectation.

    Raises:
        StageError: the transcript is not exactly one complete matching plan.
    """
    lines = log.splitlines()
    if any("PENDING:" in line for line in lines):
        raise StageError("installer reported a pending journal")
    headers = [(index, match) for index, line in enumerate(lines) if (match := PLAN_HEADER.fullmatch(line))]
    if len(headers) != 1:
        raise StageError("plan header is not present exactly once")
    start, header = headers[0]
    if (header["sha"], header["tag"]) != (expected.sha, expected.core_tag):
        raise StageError("plan header names a different bundle")
    index, found = start + 1, []
    while index < len(lines) and (source := PLAN_SOURCE.fullmatch(lines[index])) is not None:
        found.append((source["source"], source["disabled"] is not None))
        index += 1
    if tuple(found) != expected.sources:
        raise StageError("planned sources differ from the bundle stack")
    counts = [match for line in lines[index:] if (match := PLAN_COUNT.fullmatch(line))]
    if len(counts) != 1 or (counts[0]["count"], counts[0]["agent"]) != (
        str(len(expected.sources)),
        expected.agent_dir,
    ):
        raise StageError("plan count line is missing or wrong")
    if [line for line in lines if line.strip()][-1] != PLAN_CLOSING:
        raise StageError("plan is not closed")


def result_text(result: object) -> str:
    """Join the text parts of a tool result.

    Parameters:
        result (object): a decoded `result` value; anything but an object with a `content` list is empty.

    Returns:
        str: the concatenated text of the parts that carry text.
    """
    content = result.get("content") if isinstance(result, dict) else None
    if not isinstance(content, list):
        return ""
    return "".join(str(part["text"]) for part in content if isinstance(part, dict) and "text" in part)


def smoke_outputs(stdout: str) -> Iterator[str]:
    """Yield the text of every successful `bash` tool result in a `--mode json` event stream.

    Parameters:
        stdout (str): the core CLI's standard output; lines that are not JSON objects are ignored.

    Yields:
        str: result text of one settled `bash` execution that reported no error.
    """
    for line in stdout.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict) or event.get("type") != "tool_execution_end":
            continue
        result = event.get("result")
        failed = event.get("isError") or (isinstance(result, dict) and result.get("isError"))
        if event.get("toolName") == "bash" and not failed:
            yield result_text(result)


def check_smoke(stdout: str) -> None:
    """Prove the core CLI really executed the scripted `bash` call.

    Parameters:
        stdout (str): the core CLI's standard output.

    Raises:
        StageError: no `bash` execution settled successfully with the command's computed output.
    """
    if not any(SMOKE_OUTPUT in text for text in smoke_outputs(stdout)):
        raise StageError("no successful bash tool result")


def parse_doctor(stdout: str) -> tuple[bool, list[tuple[str, str]]]:
    """Reduce `pi-doctor --json` to check names and statuses; nothing else survives.

    Parameters:
        stdout (str): the doctor's standard output.

    Returns:
        tuple[bool, list[tuple[str, str]]]: the doctor's own `ok` and each check's (name, status).

    Raises:
        StageError: the output is not the expected shape, or a name or status is outside its grammar.
    """
    try:
        report = json.loads(stdout)
    except json.JSONDecodeError:
        raise StageError("doctor output is malformed") from None
    checks = report.get("checks") if isinstance(report, dict) else None
    if (
        not isinstance(checks, list)
        or not 0 < len(checks) <= MAX_DOCTOR_CHECKS
        or not isinstance(report.get("ok"), bool)
    ):
        raise StageError("doctor output is malformed")
    reduced: list[tuple[str, str]] = []
    for check in checks:
        name, status = (check.get("name"), check.get("status")) if isinstance(check, dict) else (None, None)
        if not (isinstance(name, str) and DOCTOR_NAME.fullmatch(name) and status in tuple(DoctorStatus)):
            raise StageError("doctor output is malformed")
        reduced.append((name, status))
    return report["ok"], reduced


def same_device(first: Path, second: Path) -> bool:
    """Compare the devices two paths live on.

    Parameters:
        first (Path): an existing path.
        second (Path): an existing path.

    Returns:
        bool: both are on one device, so a rename between them stays on one filesystem.
    """
    return first.stat().st_dev == second.stat().st_dev


def make_scratch() -> Path:
    """Create a private scratch directory under the `$HOME` cache.

    Returns:
        Path: the resolved new directory, inside `~/.cache/pi-verify-host`.

    Raises:
        OSError: the directory cannot be created.
    """
    root = Path.home() / ".cache/pi-verify-host"
    root.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(prefix="pi-verify-host-", dir=root)).resolve()


@dataclass(frozen=True)
class Config:
    """Command-line settings."""

    root: Path
    registry: str
    timeout: float


class Verification:
    """State shared by the stages of one run."""

    def __init__(self, cfg: Config, scratch: Path, runner: Runner, out: Callable[[str], None]) -> None:
        """Create the run state.

        Parameters:
            cfg (Config): settings.
            scratch (Path): resolved scratch directory.
            runner (Runner): child runner.
            out (Callable[[str], None]): receipt line sink.
        """
        self.cfg = cfg
        self.scratch = scratch
        self.runner = runner
        self.out = out
        self.layouts = 0
        self.commit = ""
        self.candidate = scratch / "candidate"
        self.bundle_dir = scratch / "bundle"
        self.bundle: Bundle | None = None
        self.stack: Stack | None = None

    def env(
        self, *, offline: bool, home: Path | None = None, path_prefix: Sequence[Path] = ()
    ) -> dict[str, str]:
        """Build a child environment.

        Parameters:
            offline (bool): use the dead registry and `PI_OFFLINE=1`, else the configured registry.
            home (Path | None): private HOME, default the shared scratch home.
            path_prefix (Sequence[Path]): directories searched before the inherited `PATH`.

        Returns:
            dict[str, str]: complete child environment.
        """
        registry = DEAD_REGISTRY if offline else self.cfg.registry
        return child_env(
            self.scratch,
            home or self.scratch / "home",
            registry=registry,
            offline=offline,
            path_prefix=path_prefix,
        )

    def git(self, cwd: Path, *args: str) -> str:
        """Run git offline in a directory.

        Parameters:
            cwd (Path): working directory.
            *args (str): git arguments.

        Returns:
            str: standard output.

        Raises:
            StageError: git failed.
        """
        return self.runner.check("git", ["git", *args], cwd=cwd, env=self.env(offline=True))

    def tools(self) -> None:
        """Require the tools the installer and bundle producer need.

        Raises:
            StageError: a tool is not on `PATH`.
        """
        path = self.env(offline=True)["PATH"]
        for tool in REQUIRED_TOOLS:
            if shutil.which(tool, path=path) is None:
                raise StageError(f"'{tool}' not found on PATH")

    def host_facts(self) -> None:
        """Print the validated host facts.

        Raises:
            StageError: see `collect_facts`, or scratch is not on `$HOME`'s device.
        """
        if not same_device(self.scratch, Path.home()):
            raise StageError("scratch is not on the filesystem of HOME")
        facts = collect_facts(
            self.runner,
            self.env(offline=True),
            system=platform.system(),
            machine=platform.machine(),
            home=Path.home(),
        )
        for line in facts.lines():
            self.out(line)

    def source(self) -> None:
        """Require a clean tree, then print the commit and inputs digest.

        Raises:
            StageError: the tree is not clean, including the core checkout.
        """
        root = self.cfg.root
        if self.git(root, "status", "--porcelain", "--ignore-submodules=none").strip():
            raise StageError("source tree is not clean")
        self.commit = self.git(root, "rev-parse", "HEAD").strip()
        digest = inputs_digest(self.runner, self.env(offline=True), root, self.commit)
        self.out(f"commit: {self.commit}")
        self.out(f"inputs: {digest}")

    def clone(self, source: Path, destination: Path, expected: str) -> None:
        """Fetch a repository's HEAD into scratch (no hardlinks, no hooks) and check it out detached.

        Parameters:
            source (Path): repository to copy.
            destination (Path): directory to initialize.
            expected (str): commit the checkout must land on.

        Raises:
            StageError: git failed or HEAD differs from `expected`.
        """
        destination.mkdir(parents=True, exist_ok=True)
        self.git(destination, "init", "-q")
        self.git(destination, "fetch", "-q", "--no-tags", str(source), "HEAD")
        self.git(destination, "checkout", "-q", "--detach", "FETCH_HEAD")
        if self.git(destination, "rev-parse", "HEAD").strip() != expected:
            raise StageError("candidate checkout differs from the source")

    def candidate_stage(self) -> None:
        """Copy the root and its core into scratch so the build never writes the source checkout.

        Raises:
            StageError: see `clone`.
        """
        root = self.cfg.root
        env = self.env(offline=True)
        gitlink = tree_entries(self.runner, env, root, self.commit)["forks/pi"][1]
        self.clone(root, self.candidate, self.commit)
        self.clone(root / "forks/pi", self.candidate / "forks/pi", gitlink)

    def entry(self, module: str, release: Path, *args: str, cwd: Path, env: dict[str, str]) -> Completed:
        """Run a `pi_release` entry point from a given `release/` directory with this interpreter.

        Parameters:
            module (str): importable module defining `main`.
            release (Path): directory that provides `pi_release`.
            *args (str): command-line arguments.
            cwd (Path): working directory.
            env (dict[str, str]): child environment; `PYTHONPATH` is set here.

        Returns:
            Completed: the finished child.

        Raises:
            StageError: the child timed out.
        """
        argv = [sys.executable, "-c", ENTRY_CODE.format(module=module), *args]
        return self.runner.run(argv, cwd=cwd, env=env | {"PYTHONPATH": str(release)})

    def dev_bundle(self) -> None:
        """Install root dependencies, then build the dev bundle with the candidate's own producer.

        The public registry (or `--registry`) is reachable only here.

        Raises:
            StageError: a command failed.
            ValueError: the built bundle is invalid.
        """
        env = self.env(offline=False)
        self.runner.check(
            "npm ci",
            ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
            cwd=self.candidate,
            env=env,
        )
        built = self.entry(
            "pi_release.dev_bundle",
            self.candidate / "release",
            "--root",
            str(self.candidate),
            "--output",
            str(self.bundle_dir),
            cwd=self.candidate,
            env=env,
        )
        if built.returncode != 0:
            raise StageError(f"pi-dev-bundle exited {built.returncode}")
        self.bundle, self.stack = read_bundle(self.bundle_dir)

    def built(self) -> tuple[Bundle, Stack]:
        """Return the built bundle and its stack.

        Returns:
            tuple[Bundle, Stack]: the manifest and stack `dev_bundle` read.

        Raises:
            StageError: no bundle has been built.
        """
        if self.bundle is None or self.stack is None:
            raise StageError("no bundle was built")
        return self.bundle, self.stack

    def plan(self) -> Completed:
        """Run the bundle's own installer `--plan` in a brand-new throwaway layout.

        Returns:
            Completed: the finished installer.

        Raises:
            StageError: the installer timed out.
        """
        self.layouts += 1
        home = self.scratch / f"layout-{self.layouts}"
        env = self.env(
            offline=True, home=home, path_prefix=[self.bundle_dir.resolve() / "core/node_modules/.bin"]
        )
        return self.entry(
            "pi_release.install",
            self.bundle_dir / "release",
            "--packages-only",
            "--dev-bundle",
            str(self.bundle_dir),
            "--plan",
            cwd=self.scratch,
            env=env,
        )

    def installer_plan(self) -> None:
        """Prove the installer planned exactly the bundle's stack.

        Raises:
            StageError: the installer failed or its transcript is not the expected plan.
        """
        bundle, stack = self.built()
        if bundle.source_sha != self.commit:
            raise StageError("bundle was not built from the source commit")
        result = self.plan()
        if result.returncode != 0:
            raise StageError(f"installer exited {result.returncode}")
        agent = self.scratch / f"layout-{self.layouts}/.pi/agent"
        check_plan(result.stderr, PlanExpectation.from_bundle(bundle, stack, agent))

    def runtime_graph(self) -> None:
        """Prove the candidate's promoted-style runtime graph resolves on this OS and CPU.

        The dev-bundle plan never reads a dependency graph, which hid a host with no graph that the
        real `--packages-only` stack install refuses. This runs the installer's own selection step.

        Raises:
            StageError: the probe failed or did not report success.
        """
        result = self.entry(
            "pi_release.runtime_probe",
            self.candidate / "release",
            "--root",
            str(self.candidate),
            "--source-sha",
            self.commit,
            cwd=self.scratch,
            env=self.env(offline=True),
        )
        if result.returncode != 0:
            raise StageError(f"runtime probe exited {result.returncode}")
        if result.stdout.splitlines()[-1:] != [OK_LINE]:
            raise StageError("runtime probe did not report success")

    def tool_smoke(self) -> None:
        """Run the bundle's core CLI with the faux provider and one scripted `bash` call.

        No real model is involved, and the run gets a scratch HOME and agent directory, the dead
        registry and `PI_OFFLINE=1`.

        Raises:
            StageError: the faux provider is missing, the CLI failed, or no bash result came back.
        """
        bundle, _ = self.built()
        faux = self.candidate / FAUX_EXTENSION
        if not faux.is_file():
            raise StageError("faux provider is missing from the candidate")
        work = self.scratch / "smoke-work"
        work.mkdir()
        script = self.scratch / "smoke-script.json"
        script.write_text(json.dumps(SMOKE_SCRIPT))
        env = self.env(
            offline=True,
            home=self.scratch / "smoke-home",
            path_prefix=[self.bundle_dir.resolve() / "core/node_modules/.bin"],
        ) | {
            "HARNESS_SCRIPT": str(script),
            "PI_SKIP_VERSION_CHECK": "1",
            "PI_TELEMETRY": "0",
            "NO_UPDATE_NOTIFIER": "1",
        }
        argv = [
            "node",
            str(self.bundle_dir / bundle.core_bin),
            *SMOKE_ISOLATION_FLAGS,
            "-e",
            str(faux),
            "--model",
            "faux/main",
            "--mode",
            "json",
            "-p",
            "smoke",
        ]
        result = self.runner.run(argv, cwd=work, env=env)
        if result.returncode != 0:
            raise StageError(f"core CLI exited {result.returncode}")
        check_smoke(result.stdout)

    def doctor(self) -> None:
        """Run the candidate's `pi-doctor` read-only against the live agent directory.

        The only stage that reads live state. Only check names and statuses are consumed and printed;
        the doctor's text, reasons and paths never leave the child.

        Raises:
            Skipped: the live agent directory has no `settings.json` (no live install).
            StageError: the live agent directory is not absolute, the output is malformed, or a check failed.
        """
        home = Path.home()
        env = self.env(offline=True, home=home) | {
            name: os.environ[name] for name in LIVE_SELECTORS if name in os.environ
        }
        agent = Path(env["PI_CODING_AGENT_DIR"])
        if not agent.is_absolute():
            raise StageError("live agent directory is not an absolute path")
        if not (agent / "settings.json").exists():
            raise Skipped("no live install")
        result = self.entry(
            "pi_release.doctor",
            self.candidate / "release",
            "--json",
            "--dev-bundle",
            cwd=self.scratch,
            env=env,
        )
        ok, checks = parse_doctor(result.stdout)
        for name, status in checks:
            self.out(f"check: {name} {status}")
        if result.returncode != 0 or not ok or any(status == DoctorStatus.FAIL for _, status in checks):
            raise StageError("doctor reported a failing check")

    def plan_control(self) -> None:
        """Corrupt one tarball byte and require the installer's verification exit.

        Raises:
            StageError: the installer accepted the corrupted bundle.
        """
        bundle, _ = self.built()
        tarball = self.bundle_dir / next(iter(bundle.packages.values())).tarball
        data = bytearray(tarball.read_bytes())
        data[len(data) // 2] ^= 0xFF
        tarball.write_bytes(data)
        result = self.plan()
        if result.returncode != ExitCode.VERIFICATION:
            raise StageError(f"corrupted bundle exited {result.returncode}, not {int(ExitCode.VERIFICATION)}")


def _terminate(signum: int, frame: FrameType | None) -> None:
    """Turn SIGTERM and SIGHUP into `SystemExit` so `finally` cleanup runs.

    Parameters:
        signum (int): the signal number.
        frame (FrameType | None): interrupted frame, unused.

    Raises:
        SystemExit: always.
    """
    raise SystemExit(128 + signum)


def remove_scratch(scratch: Path) -> bool:
    """Delete scratch, best effort, deaf to termination signals so a second one cannot leave it half removed.

    Parameters:
        scratch (Path): directory to remove.

    Returns:
        bool: the directory is gone.
    """
    previous = {name: signal.signal(name, signal.SIG_IGN) for name in TERMINATING}
    try:
        shutil.rmtree(scratch, ignore_errors=True)
    finally:
        for name, handler in previous.items():
            signal.signal(name, handler)
    return not scratch.exists()


def verify(cfg: Config, out: Callable[[str], None] = emit) -> bool:
    """Run every stage, stopping at the first failure, then clean up.

    Parameters:
        cfg (Config): settings.
        out (Callable[[str], None]): receipt line sink.

    Returns:
        bool: every stage including cleanup passed.
    """
    scratch = make_scratch()
    run = Verification(cfg, scratch, Runner(scratch, cfg.timeout), out)
    stages: dict[Stage, Callable[[], None]] = {
        Stage.TOOLS: run.tools,
        Stage.HOST_FACTS: run.host_facts,
        Stage.SOURCE: run.source,
        Stage.CANDIDATE: run.candidate_stage,
        Stage.DEV_BUNDLE: run.dev_bundle,
        Stage.INSTALLER_PLAN: run.installer_plan,
        Stage.RUNTIME_GRAPH: run.runtime_graph,
        Stage.TOOL_SMOKE: run.tool_smoke,
        Stage.DOCTOR: run.doctor,
        Stage.PLAN_CONTROL: run.plan_control,
    }
    ok = True
    try:
        for name, stage in stages.items():
            verdict = Verdict.PASS
            try:
                stage()
            except Skipped as skip:
                LOGGER.warning(f"{name}: {skip}")
                verdict = Verdict.SKIP
            except StageError as error:
                LOGGER.error(f"{name}: {error}")
                verdict = Verdict.FAIL
            except (KeyboardInterrupt, SystemExit):
                LOGGER.error(f"{name}: interrupted")
                verdict = Verdict.FAIL
            except Exception as error:  # any stage failure is a FAIL line, named by class only
                LOGGER.error(f"{name}: {type(error).__name__}")
                verdict = Verdict.FAIL
            out(f"{verdict}: {name}")
            if verdict is Verdict.FAIL:
                ok = False
                break
    finally:
        cleaned = remove_scratch(scratch)
    out(f"{'PASS' if cleaned else 'FAIL'}: {Stage.CLEANUP}")
    ok = ok and cleaned
    out(f"result: {'PASS' if ok else 'FAIL'}")
    return ok


def print_inputs(cfg: Config, rev: str, out: Callable[[str], None] = emit) -> bool:
    """Print the inputs digest of a revision without building anything.

    Parameters:
        cfg (Config): settings; only `root` and `timeout` apply.
        rev (str): revision to hash.
        out (Callable[[str], None]): receipt line sink.

    Returns:
        bool: the digest was computed.
    """
    scratch = make_scratch()
    try:
        env = child_env(scratch, scratch / "home", registry=DEAD_REGISTRY, offline=True)
        out(f"inputs: {inputs_digest(Runner(scratch, cfg.timeout), env, cfg.root, rev)}")
    except Exception as error:  # a FAIL line named by class only, never a traceback with paths
        LOGGER.error(f"{Stage.SOURCE}: {error if isinstance(error, StageError) else type(error).__name__}")
        out(f"FAIL: {Stage.SOURCE}")
        return False
    finally:
        remove_scratch(scratch)
    return True


def main(argv: list[str] | None = None) -> int:
    """Console entry point.

    Parameters:
        argv (list[str] | None): arguments, default `sys.argv[1:]`.

    Returns:
        int: 0 when every stage passed, else 1.

    Raises:
        SystemExit: CLI arguments are invalid or help was requested.
    """
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--root", type=Path, default=Path.cwd(), help="harness checkout (default: cwd)")
    parser.add_argument("--inputs-only", action="store_true", help="print only the inputs digest")
    parser.add_argument("--rev", default="HEAD", help="revision for --inputs-only (default: HEAD)")
    parser.add_argument(
        "--registry", default=PUBLIC_REGISTRY, help="npm registry for the dev-bundle stage only"
    )
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_S, help="seconds per child process")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(message)s", stream=sys.stderr)
    for terminating in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(terminating, _terminate)
    cfg = Config(args.root.resolve(), args.registry, args.timeout)
    try:
        ok = print_inputs(cfg, args.rev) if args.inputs_only else verify(cfg)
    except OSError as error:  # scratch could not be created; no traceback with paths
        LOGGER.error(f"setup: {type(error).__name__}")
        emit("result: FAIL")
        ok = False
    return 0 if ok else 1
