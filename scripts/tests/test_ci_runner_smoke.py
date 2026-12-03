"""Compare the runner-smoke probes with the original inline Bash and cover their refusal paths.

References:
- https://github.com/nredd/pi-harness/issues/695
"""

from __future__ import annotations

import contextlib
import io
import os
import runpy
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterator, Sequence
from contextlib import closing, contextmanager
from pathlib import Path
from unittest import mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import ci_runner_smoke

SCRIPT = Path(ci_runner_smoke.__file__).resolve()
FIXTURES = Path(__file__).resolve().parent / "fixtures"
BASH = "/bin/bash"
# The Bash target regex accepts it, but the resolver rejects a 64-byte DNS label locally.
UNRESOLVABLE_HOST = "a" * 64 + ".invalid."
# The oracle runs the original loop under a `timeout` stand-in, so it needs no GNU coreutils.
ORACLE_PATH: list[str] = []


@pytest.fixture(autouse=True, scope="module")
def timeout_stand_in(tmp_path_factory: pytest.TempPathFactory) -> Iterator[None]:
    """Put a `timeout` that just runs its command (no deadline) first on the oracle `PATH`."""
    shim = tmp_path_factory.mktemp("timeout-shim")
    script = shim / "timeout"
    script.write_text('#!/bin/sh\nshift\nexec "$@"\n')
    script.chmod(0o755)
    ORACLE_PATH[:] = [f"{shim}{os.pathsep}{os.environ['PATH']}"]
    yield
    ORACLE_PATH.clear()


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


def closed_target() -> str:
    """Release an ephemeral loopback listener so macOS refuses instead of timing out."""
    with listener() as target:
        return target


def python_probe(neutral: list[str], extra: str) -> tuple[int, str, str]:
    """Run the Python probe in-process and capture its status and streams."""
    out, err = io.StringIO(), io.StringIO()
    env = {"SMOKE_EXTRA_TARGETS": extra}
    with mock.patch.dict(os.environ, env), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        status = ci_runner_smoke.main(neutral=neutral)
    return status, out.getvalue(), err.getvalue()


def oracle(neutral: list[str], extra: str) -> tuple[int, str, str]:
    """Run the original Bash loop against the same loopback targets."""
    cmd = [BASH, "-e", str(FIXTURES / "runner-smoke-probe.bash.txt")]
    env = {"SMOKE_EXTRA_TARGETS": extra, "NEUTRAL_TARGETS": " ".join(neutral)}
    return run(cmd, env | {"PATH": ORACLE_PATH[0]})


def test_tcp_parity_for_blocked_reachable_and_malformed_targets() -> None:
    """Match Bash on status, streams and per-target order for every verdict."""
    with listener() as open_target:
        closed = closed_target()
        for neutral, extra in (
            ([closed], ""),
            ([open_target], ""),
            ([closed], f"{open_target} bad_target:x nocolon {closed}"),
            ([closed, open_target], "a:b:1 :80 host:"),
        ):
            assert python_probe(neutral, extra) == oracle(neutral, extra), (neutral, extra)


def test_tcp_parity_for_unresolvable_target() -> None:
    """Treat a name that cannot resolve as blocked, like Bash."""
    extra = f"{UNRESOLVABLE_HOST}:80"
    closed = closed_target()
    expected = (0, f"blocked: {closed}\nblocked: {extra}\n", "")
    assert python_probe([closed], extra) == oracle([closed], extra) == expected


@pytest.mark.parametrize("port", ["0", "65536", "99999", "100000"])
def test_out_of_range_ports_are_refused_before_any_connection(
    port: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """glibc truncates 99999 to 34463; never connect, report the target as malformed (a deliberate change)."""

    attempts: list[ci_runner_smoke.Target] = []
    assert ci_runner_smoke.parse_target(f"127.0.0.1:{port}") is None
    assert probe(monkeypatch, f"127.0.0.1:{port}", lambda target: attempts.append(target) or False, []) == 1
    assert attempts == []
    assert f"::error::malformed target (want host:port): 127.0.0.1:{port}" in capsys.readouterr().out


def probe(
    monkeypatch: pytest.MonkeyPatch,
    extra: str,
    connect: Callable[[ci_runner_smoke.Target], bool],
    neutral: Sequence[str] | None = None,
) -> int:
    """Run `main` with a stand-in connector and the given `SMOKE_EXTRA_TARGETS`."""
    monkeypatch.setattr(ci_runner_smoke, "connect_tcp", connect)
    monkeypatch.setenv("SMOKE_EXTRA_TARGETS", extra)
    return ci_runner_smoke.main() if neutral is None else ci_runner_smoke.main(neutral=neutral)


def test_extra_targets_split_on_bash_ifs_without_globbing(monkeypatch: pytest.MonkeyPatch) -> None:
    """Split on space, tab and newline, and treat `*` as a malformed literal."""
    seen: list[tuple[str, int]] = []

    def connect(target: ci_runner_smoke.Target) -> bool:
        seen.append(tuple(target))
        return False

    assert probe(monkeypatch, "h2:2\n h3:3\t*:4", connect, neutral=["h1:1"]) == 1
    assert seen == [("h1", 1), ("h2", 2), ("h3", 3)]


def test_default_neutral_targets_are_probed_and_empty_extra_is_noted(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Probe every neutral target once and print the note only when the extras are empty."""
    seen: list[str] = []
    status = probe(monkeypatch, "", lambda target: seen.append(f"{target.host}:{target.port}") or False)
    out = capsys.readouterr().out
    assert status == 0
    assert seen == list(ci_runner_smoke.NEUTRAL_TARGETS)
    assert out.startswith("note: SMOKE_EXTRA_TARGETS is empty")
    assert out.count("blocked: ") == len(seen)


def test_one_reachable_target_fails_the_whole_probe_but_keeps_probing(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Report every target even after the first reachable one."""
    status = probe(monkeypatch, "d:4", lambda target: target.host == "b", neutral=["a:1", "b:2", "c:3"])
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
    """The loopback endpoint refuses immediately, rather than just timing out."""
    target = parse(closed_target())
    with pytest.raises(ConnectionRefusedError):
        socket.create_connection(target, timeout=2).close()
    assert ci_runner_smoke.connect_tcp(target) is False


def test_connect_tcp_reads_resolver_error_as_blocked(monkeypatch: pytest.MonkeyPatch) -> None:
    """An unresolvable name reaches nothing; inject the DNS failure offline."""

    def unresolved(*_args: object, **_kwargs: object) -> list[object]:
        raise socket.gaierror(socket.EAI_NONAME, "Name or service not known")

    monkeypatch.setattr(socket, "getaddrinfo", unresolved)
    assert ci_runner_smoke.connect_tcp(ci_runner_smoke.Target("no-such-host.invalid", 80)) is False


def test_unicode_error_is_blocked_without_thread_exception(monkeypatch: pytest.MonkeyPatch) -> None:
    """A UnicodeError is an expected blocked result, not an unhandled thread error."""
    errors: list[threading.ExceptHookArgs] = []

    def invalid(_address: object, timeout: float) -> None:
        raise UnicodeError("invalid hostname")

    monkeypatch.setattr(socket, "create_connection", invalid)
    monkeypatch.setattr(threading, "excepthook", errors.append)
    assert ci_runner_smoke.connect_tcp(HOST9) is False
    assert errors == []


def test_unexpected_exception_propagates_from_probe(monkeypatch: pytest.MonkeyPatch) -> None:
    """Unexpected worker failures must fail the probe, not report a target blocked."""

    def broken(_address: object, timeout: float) -> None:
        raise RuntimeError("unexpected failure")

    monkeypatch.setattr(socket, "create_connection", broken)
    monkeypatch.setenv("SMOKE_EXTRA_TARGETS", "")
    with pytest.raises(RuntimeError, match="unexpected failure"):
        ci_runner_smoke.main(neutral=["h:9"])


def test_connect_tcp_reads_a_timeout_as_blocked(monkeypatch: pytest.MonkeyPatch) -> None:
    """A filtered target that never answers raises `TimeoutError`; bound it by the 5 second deadline."""
    deadlines: list[float] = []

    def filtered(_address: object, timeout: float) -> None:
        deadlines.append(timeout)
        raise TimeoutError

    monkeypatch.setattr(ci_runner_smoke.socket, "create_connection", filtered)
    assert ci_runner_smoke.connect_tcp(HOST9) is False
    assert deadlines == [5]


def test_a_slow_resolver_is_cut_off_at_the_wall_clock_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    """Resolution counts against the 5 second deadline: a resolver sleeping 6 seconds reads as blocked."""

    def slow(*_args: object, **_kwargs: object) -> list[object]:
        time.sleep(6)
        return []

    monkeypatch.setattr(ci_runner_smoke.socket, "getaddrinfo", slow)
    start = time.monotonic()
    assert ci_runner_smoke.connect_tcp(HOST9) is False
    elapsed = time.monotonic() - start
    assert 4.5 < elapsed < 5.9, elapsed


def test_many_resolved_addresses_share_one_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    """Three addresses that each stall 3 seconds must not add up to 9: the deadline is per target."""
    release = threading.Event()
    answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.1", 9))] * 3

    class Stalled:
        """Socket stand-in whose connect never completes before the release."""

        def __init__(self, *_args: object) -> None:
            pass

        def settimeout(self, _seconds: float) -> None:
            pass

        def connect(self, _address: object) -> None:
            release.wait(3)
            raise OSError("stalled")

        def close(self) -> None:
            pass

    monkeypatch.setattr(ci_runner_smoke.socket, "getaddrinfo", lambda *_a, **_k: answers)
    monkeypatch.setattr(ci_runner_smoke.socket, "socket", Stalled)
    start = time.monotonic()
    try:
        assert ci_runner_smoke.connect_tcp(HOST9) is False
    finally:
        release.set()
    assert time.monotonic() - start < 8


def test_a_short_deadline_is_honoured_and_a_fast_answer_returns_early(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The deadline argument bounds the wait; a listener answers without using it."""
    release = threading.Event()
    with monkeypatch.context() as hang:
        hang.setattr(ci_runner_smoke.socket, "getaddrinfo", lambda *_a, **_k: release.wait(60) and [])
        start = time.monotonic()
        assert ci_runner_smoke.connect_tcp(HOST9, deadline=0.2) is False
        assert time.monotonic() - start < 2
    release.set()
    with listener() as open_target:
        assert ci_runner_smoke.connect_tcp(parse(open_target), deadline=30) is True


def test_a_huge_port_is_malformed_and_later_targets_are_still_probed(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """More than 4,300 digits must not raise out of the loop (Python 3.11+ int-string limit)."""
    seen: list[ci_runner_smoke.Target] = []
    extra = "localhost:" + "9" * 5000 + " later:80 zeros:000080"
    assert probe(monkeypatch, extra, lambda target: seen.append(target) or False, neutral=[]) == 1
    assert seen == [("later", 80), ("zeros", 80)]
    assert "::error::malformed target" in capsys.readouterr().out


def test_unicode_whitespace_is_not_a_separator_like_bash() -> None:
    """A lone NBSP is a malformed target for Bash (status 1), not skipped as whitespace."""
    for extra in ("\u00a0", "a:1\u00a0b:2", "\u2003"):
        python = python_probe([], extra)
        assert python[0] == 1, extra
        assert "::error::malformed target" in python[1], extra
        assert python == oracle([], extra), extra


def test_parse_target_splits_once_and_rejects_malformed_text() -> None:
    """Return `(host, port)` for `host:port` and None for everything else."""
    assert ci_runner_smoke.parse_target("h.example:80") == ("h.example", 80)
    assert ci_runner_smoke.parse_target("h:65535") == ("h", 65535)
    assert ci_runner_smoke.parse_target("h:1") == ("h", 1)
    for bad in ("nocolon", "a:b:1", ":80", "host:", "bad_target:x", "*:4", "h:0", "h:65536"):
        assert ci_runner_smoke.parse_target(bad) is None, bad


def test_running_the_file_exits_with_the_probe_status(monkeypatch: pytest.MonkeyPatch) -> None:
    """`python3 scripts/ci_runner_smoke.py` is the workflow's argv: exit 1 on a malformed extra target."""

    def refused(*_args: object, **_kwargs: object) -> None:
        raise ConnectionRefusedError

    monkeypatch.setattr(socket, "create_connection", refused)
    monkeypatch.setenv("SMOKE_EXTRA_TARGETS", "malformed")
    with pytest.raises(SystemExit) as exited:
        runpy.run_path(str(SCRIPT), run_name="__main__")
    assert exited.value.code == 1
    monkeypatch.setenv("SMOKE_EXTRA_TARGETS", "ok.example:80")
    with pytest.raises(SystemExit) as exited:
        runpy.run_path(str(SCRIPT), run_name="__main__")
    assert exited.value.code == 0
