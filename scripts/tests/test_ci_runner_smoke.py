"""Compare the runner-smoke probes with the original inline Bash and cover their refusal paths.

References:
- https://github.com/nredd/pi-harness/issues/695
"""

from __future__ import annotations

import contextlib
import io
import os
import shutil
import socket
import subprocess
import sys
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from unittest import mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import ci_runner_smoke

SCRIPT = Path(ci_runner_smoke.__file__).resolve()
FIXTURES = Path(__file__).resolve().parent / "fixtures"
BASH = "/bin/bash"
needs_timeout = pytest.mark.skipif(shutil.which("timeout") is None, reason="GNU `timeout` is not installed")


def run(cmd: list[str], env: dict[str, str]) -> tuple[int, str, str]:
    """Run a probe with only synthetic inputs, keeping pytest-cov's subprocess variables."""
    inherited = {k: v for k, v in os.environ.items() if k.startswith("COVERAGE_") or k == "PATH"}
    done = subprocess.run(cmd, env=inherited | env, capture_output=True, text=True, check=False, timeout=60)
    return done.returncode, done.stdout, done.stderr


@contextmanager
def listener() -> Iterator[str]:
    """Yield a loopback `host:port` that accepts connections."""
    with closing(socket.socket()) as server:
        server.bind(("127.0.0.1", 0))
        server.listen(128)  # never accepted: a small backlog fills after a few probes
        yield f"127.0.0.1:{server.getsockname()[1]}"


@contextmanager
def closed_target() -> Iterator[str]:
    """Yield a loopback `host:port` that refuses connections.

    The socket stays bound but never listens, so no other process can take the port mid-test.
    """
    with closing(socket.socket()) as probe:
        probe.bind(("127.0.0.1", 0))
        yield f"127.0.0.1:{probe.getsockname()[1]}"


def networks(neutral: list[str], extra: str) -> tuple[int, str, str]:
    """Run the Python `networks` probe in-process against loopback targets, as `run` would report it."""
    out = io.StringIO()
    with mock.patch.dict(os.environ, {"SMOKE_EXTRA_TARGETS": extra}), contextlib.redirect_stdout(out):
        status = ci_runner_smoke.main(["networks", "--connector", "tcp"], neutral=neutral)
    return status, out.getvalue(), ""


def oracle(neutral: list[str], extra: str) -> tuple[int, str, str]:
    """Run the original Bash loop against the same loopback targets."""
    cmd = [BASH, "-e", str(FIXTURES / "runner-smoke-probe.bash.txt")]
    return run(cmd, {"SMOKE_EXTRA_TARGETS": extra, "NEUTRAL_TARGETS": " ".join(neutral), "TCP_TIMEOUT": "60"})


@needs_timeout
def test_tcp_parity_for_blocked_reachable_and_malformed_targets() -> None:
    """Match Bash on status, streams and per-target order for every verdict."""
    with listener() as open_target, closed_target() as closed:
        for neutral, extra in (
            ([closed], ""),
            ([open_target], ""),
            ([closed], f"{open_target} bad_target:x nocolon {closed}"),
            ([closed, open_target], "a:b:1 :80 host:"),
        ):
            assert networks(neutral, extra) == oracle(neutral, extra), (neutral, extra)


@needs_timeout
def test_tcp_parity_for_unresolvable_and_out_of_range_targets() -> None:
    """Treat a name that cannot resolve and a port above 65535 as blocked, like Bash."""
    extra = "no-such-host.invalid:80 127.0.0.1:99999"
    with closed_target() as closed:
        neutral = [closed]
        assert networks(neutral, extra) == oracle(neutral, extra)
        assert networks(neutral, extra)[0] == 0


def test_extra_targets_are_split_on_any_whitespace_without_globbing() -> None:
    """Probe each whitespace-separated entry and treat `*` as a malformed literal."""
    seen: list[tuple[str, int]] = []

    def connect(target: ci_runner_smoke.Target) -> bool:
        seen.append(tuple(target))
        return False

    assert ci_runner_smoke.probe_networks(["h1:1"], "h2:2\n h3:3\t*:4", connect) == 1
    assert seen == [("h1", 1), ("h2", 2), ("h3", 3)]


def test_default_neutral_targets_are_probed_and_empty_extra_is_noted(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Probe every neutral target once and print the note only when the extras are empty."""
    seen: list[str] = []
    status = ci_runner_smoke.probe_networks(
        ci_runner_smoke.NEUTRAL_TARGETS,
        "",
        lambda target: seen.append(f"{target.host}:{target.port}") or False,
    )
    out = capsys.readouterr().out
    assert status == 0
    assert seen == list(ci_runner_smoke.NEUTRAL_TARGETS)
    assert out.startswith("note: SMOKE_EXTRA_TARGETS is empty")
    assert out.count("blocked: ") == len(seen)


def test_one_reachable_target_fails_the_whole_probe_but_keeps_probing(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Report every target even after the first reachable one."""
    status = ci_runner_smoke.probe_networks(["a:1", "b:2", "c:3"], "d:4", lambda target: target.host == "b")
    assert status == 1
    assert capsys.readouterr().out.splitlines() == [
        "blocked: a:1",
        "::error::reachable: b:2",
        "blocked: c:3",
        "blocked: d:4",
    ]


HOST9 = ci_runner_smoke.Target("h", 9)


def parse(text: str) -> ci_runner_smoke.Target:
    """Parse a target that must be well formed."""
    target = ci_runner_smoke.parse_target(text)
    assert target is not None
    return target


def test_connect_tcp_reaches_a_listener_without_any_coreutils() -> None:
    """Report a loopback listener as reachable."""
    with listener() as open_target:
        assert ci_runner_smoke.connect_tcp(parse(open_target)) is True


def test_connect_tcp_reads_a_refusing_port_as_blocked() -> None:
    """A bound, non-listening socket refuses the connection."""
    with closed_target() as closed:
        assert ci_runner_smoke.connect_tcp(parse(closed)) is False


@pytest.mark.parametrize(
    "target",
    [
        ci_runner_smoke.Target("127.0.0.1", 99999),
        ci_runner_smoke.Target("no-such-host.invalid", 80),
        ci_runner_smoke.Target("a" * 64 + ".invalid", 80),
    ],
    ids=["port-out-of-range", "unresolvable", "overlong-label"],
)
def test_connect_tcp_reads_unusable_targets_as_blocked(target: ci_runner_smoke.Target) -> None:
    """An out-of-range port, an unresolvable name and an invalid hostname reach nothing."""
    assert ci_runner_smoke.connect_tcp(target) is False


def test_connect_tcp_reads_a_timeout_as_blocked(monkeypatch: pytest.MonkeyPatch) -> None:
    """A filtered target that never answers raises `TimeoutError`; bound it by the 5 second deadline."""
    deadlines: list[float] = []

    def filtered(_address: object, timeout: float) -> None:
        deadlines.append(timeout)
        raise TimeoutError

    monkeypatch.setattr(ci_runner_smoke.socket, "create_connection", filtered)
    assert ci_runner_smoke.connect_tcp(HOST9) is False
    assert deadlines == [5]


def test_parse_target_splits_once_and_rejects_malformed_text() -> None:
    """Return `(host, port)` for `host:port` and None for everything else."""
    assert ci_runner_smoke.parse_target("h.example:80") == ("h.example", 80)
    for bad in ("nocolon", "a:b:1", ":80", "host:", "bad_target:x", "*:4"):
        assert ci_runner_smoke.parse_target(bad) is None, bad


def test_connect_nc_uses_exit_status(monkeypatch: pytest.MonkeyPatch) -> None:
    """Read `nc -z` success as reachable and any failure as blocked, with the macOS timeout flag."""
    calls: list[list[str]] = []

    def fake(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[bytes]:
        calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 0 if len(calls) == 1 else 1)

    monkeypatch.setattr(ci_runner_smoke.subprocess, "run", fake)
    assert ci_runner_smoke.connect_nc(HOST9) is True
    assert ci_runner_smoke.connect_nc(HOST9) is False
    assert calls[0] == ["/usr/bin/nc", "-z", "-G", "3", "h", "9"]


def test_missing_nc_reads_as_blocked_like_the_original_bash(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the original verdict when `nc` cannot run (`if nc ...; then` was false)."""
    monkeypatch.setattr(ci_runner_smoke, "NC", "/nonexistent/nc")
    assert ci_runner_smoke.connect_nc(HOST9) is False


def test_main_defaults_use_the_neutral_targets(monkeypatch: pytest.MonkeyPatch) -> None:
    """Without a `neutral` argument, the built-in list is what gets probed."""
    seen: list[str] = []
    monkeypatch.setitem(
        ci_runner_smoke.CONNECTORS, "tcp", lambda target: seen.append(f"{target.host}:{target.port}") or False
    )
    monkeypatch.setenv("SMOKE_EXTRA_TARGETS", "x:1")
    assert ci_runner_smoke.main(["networks", "--connector", "tcp"]) == 0
    assert seen == [*ci_runner_smoke.NEUTRAL_TARGETS, "x:1"]


def home(env_home: str | None) -> tuple[int, str, str]:
    """Run the Python home probe."""
    env = {} if env_home is None else {"SMOKE_OWNER_HOME": env_home}
    return run([sys.executable, str(SCRIPT), "home"], env)


def home_oracle(env_home: str | None) -> tuple[int, str, str]:
    """Run the original Bash home probe, which expects the variable to be defined."""
    return run(
        [BASH, "-e", str(FIXTURES / "runner-smoke-home.bash.txt")], {"SMOKE_OWNER_HOME": env_home or ""}
    )


def test_home_parity_for_unset_missing_and_readable(tmp_path: Path) -> None:
    """Match Bash for the skip, missing-directory and readable-directory verdicts."""
    (tmp_path / "file").write_text("x")
    for value in (None, "", str(tmp_path / "missing"), str(tmp_path / "file"), str(tmp_path)):
        assert home(value) == home_oracle(value), value


@pytest.mark.skipif(os.geteuid() == 0, reason="root can read a mode 000 directory")
def test_home_parity_for_unreadable_directory(tmp_path: Path) -> None:
    """Report `blocked` for a directory that cannot be listed, as `ls` failing did."""
    locked = tmp_path / "locked"
    locked.mkdir()
    locked.chmod(0)
    try:
        assert home(str(locked)) == home_oracle(str(locked))
        assert home(str(locked))[1] == "blocked: owner home\n"
    finally:
        locked.chmod(0o700)
