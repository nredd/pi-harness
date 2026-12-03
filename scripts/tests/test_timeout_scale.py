"""Check opt-in deadlines at the subprocess boundary.

References:
    https://docs.python.org/3/library/subprocess.html#subprocess.run
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
import textwrap
import time
from pathlib import Path
from unittest.mock import Mock

import pytest
from contract_helpers import FifoWitness

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import native_lint
import package_contracts as pc

PREVIEW = json.dumps(
    [
        {
            "filename": "x.tgz",
            "integrity": "sha512-" + "A" * 86 + "==",
            "shasum": "0" * 40,
            "files": [{"path": "package.json"}],
        }
    ]
)


@pytest.mark.parametrize(("scale", "expected"), [(None, 300), ("3", 900), ("1.5", 450), ("11", 3000)])
def test_native_tool_deadline(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, scale: str | None, expected: int
) -> None:
    """Pass the default, fractional, or capped deadline to the native subprocess."""
    if scale is None:
        monkeypatch.delenv("PI_TIMEOUT_SCALE", raising=False)
    else:
        monkeypatch.setenv("PI_TIMEOUT_SCALE", scale)
    run = Mock(return_value=subprocess.CompletedProcess([], 0, stdout="ok"))
    monkeypatch.setattr(subprocess, "run", run)

    assert native_lint.run(["/tool"], tmp_path) == "ok"
    assert run.call_args.kwargs["timeout"] == expected


@pytest.mark.parametrize("scale", ["", "slow", "0.99", "nan", "inf"])
def test_invalid_scale_never_launches_native_tool(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, scale: str
) -> None:
    """Reject malformed, below-minimum and nonfinite inputs before shelling out."""
    monkeypatch.setenv("PI_TIMEOUT_SCALE", scale)
    run = Mock(return_value=subprocess.CompletedProcess([], 0, stdout="ok"))
    monkeypatch.setattr(subprocess, "run", run)

    with pytest.raises(ValueError, match=r"`PI_TIMEOUT_SCALE` must be a finite number >= 1"):
        native_lint.run(["/tool"], tmp_path)
    run.assert_not_called()


@pytest.mark.parametrize(("scale", "expected", "build"), [(None, 300, 900), ("3", 900, 2700)])
def test_npm_deadlines(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, scale: str | None, expected: int, build: int
) -> None:
    """Pass the multiplier through preview, build, pack, install and registry calls."""
    if scale is None:
        monkeypatch.delenv("PI_TIMEOUT_SCALE", raising=False)
    else:
        monkeypatch.setenv("PI_TIMEOUT_SCALE", scale)
    npm = tmp_path / "npm"
    sandbox = pc.Sandbox(tmp_path / "sandbox", pc.Tools(npm, npm, npm))
    contract = pc.COMPUTER_USE_CONTRACT
    artifact = pc.PackedArtifact(contract, tmp_path / "x.tgz", "1.0.0", "sha512-x", "0" * 40, 1, ())
    timed_out = subprocess.TimeoutExpired(str(npm), expected, output=b"stdout noise", stderr=b"stderr noise")
    run = Mock(
        side_effect=[
            subprocess.CompletedProcess([], 0, stdout=PREVIEW),
            timed_out,
            timed_out,
            timed_out,
            timed_out,
        ]
    )
    build_run = Mock(return_value=subprocess.CompletedProcess([], 0, stdout=""))
    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(pc, "run_own_group", build_run)

    with pytest.raises(pc.ContractError, match="timed out"):
        pc.pack(contract, tmp_path, sandbox, tmp_path)
    with pytest.raises(pc.ContractError, match="timed out") as registry_error:
        pc.ensure_stock_pi(tmp_path / "stock", sandbox)
    assert str(registry_error.value) == f"`{npm} install --ignore-scripts` timed out after {float(expected)}s"
    with pytest.raises(pc.ContractError, match="timed out"):
        pc.install_alone(artifact, sandbox, tmp_path / "project")
    with pytest.raises(pc.ContractError, match="timed out"):
        pc.published_sampler_dist(sandbox, tmp_path)
    build_tmp = build_run.call_args.kwargs["env"]["TMPDIR"]
    build_run.assert_called_once_with(
        [str(npm), "run", "build", "--if-present"],
        env=sandbox.env() | dict.fromkeys(("TMPDIR", "TMP", "TEMP"), build_tmp),
        cwd=tmp_path,
        timeout=build,
        capture_build_tail=True,
    )
    assert not Path(build_tmp).exists()
    assert [(call.args[0][1], call.kwargs["timeout"]) for call in run.call_args_list] == [
        ("pack", expected),
        ("pack", expected),
        ("install", expected),
        ("install", expected),
        ("view", expected),
    ]


@pytest.mark.parametrize("log_root", ["safe", "unsafe fixture", "unsafe..fixture"])
def test_hung_npm_build_reports_only_fixed_metadata(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, log_root: str
) -> None:
    """Preserve original tails privately and remove scratch after each timeout."""
    monkeypatch.setenv("PI_TIMEOUT_SCALE", "2")
    root = tmp_path / log_root
    root.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(root))
    npm = tmp_path / "npm"
    sandbox = pc.Sandbox(tmp_path / "sandbox", pc.Tools(npm, npm, npm))
    stdout = (
        b"x" * 65536
        + (
            "\nfixture-before\n/fixture-absolute/App.swift:987654: error: fixture-message\r\n"
            "fixture-relative/fixture-name.m:76:9: warning: fixture-warning\n"
            "fixture-relative/App.ts(99,2): error TS12345: fixture-ts\n"
            "npm ERR! code FIXTURE_CODE\n** BUILD FAILED **\n"
            "fixture-start\u2028error: fixture-separator\x85error: fixture-nel\n"
            "\x1b[31mfixture-ansi\x1b[0m\n"
            "-----BEGIN PRIVATE KEY-----\nfixture-pem\n-----END PRIVATE KEY-----\n"
            "Authorization: fixture-header\n/project/Helper.swift:17: error: fixture-appkit\nfixture-after"
        ).encode()
    )
    stderr = b"z" * 65536 + b"\nerror[E0412]: fixture-rust\nwarning: fixture-rust-warning\n\xc3"
    monkeypatch.setattr(
        subprocess, "run", Mock(return_value=subprocess.CompletedProcess([], 0, stdout=PREVIEW))
    )

    def hang(
        argv: list[str], *, env: dict[str, str], cwd: Path, timeout: float, capture_build_tail: bool
    ) -> None:
        """Leave scratch that is not evidence, then time out with partial output."""
        (Path(env["TMPDIR"]) / "module-cache").write_bytes(b"fixture-scratch")
        raise subprocess.TimeoutExpired(argv, timeout, output=stdout, stderr=stderr)

    monkeypatch.setattr(pc, "run_own_group", hang)
    paths: set[Path] = set()
    for _ in range(2):
        with pytest.raises(pc.ContractError, match=r"npm run build` timed out after 1800\.0s") as error:
            pc.pack(pc.COMPUTER_USE_CONTRACT, tmp_path, sandbox, tmp_path)
        (directory,) = set(root.iterdir()) - paths
        paths.add(directory)
        (path,) = directory.iterdir()
        assert stat.S_IMODE(directory.stat().st_mode) == 0o700
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        assert path.read_bytes() == b"stdout:\n" + stdout[-65536:] + b"\nstderr:\n" + stderr[-65536:]
        location = (
            f"Private build log: '{path}'"
            if log_root == "safe"
            else f"<private log under the build TMPDIR> (artifact id: {directory.name})"
        )
        assert str(error.value).split("\n")[1:] == [
            location,
            "stdout tail: 65536 bytes; stderr tail: 65536 bytes",
            "error records: 5; warning records: 2; BUILD FAILED seen: True",
        ]


def test_failed_build_removes_build_tmp(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Only timeout evidence survives the package build's temporary directory."""
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    npm = tmp_path / "npm"
    sandbox = pc.Sandbox(tmp_path / "sandbox", pc.Tools(npm, npm, npm))
    monkeypatch.setattr(
        subprocess, "run", Mock(return_value=subprocess.CompletedProcess([], 0, stdout=PREVIEW))
    )
    build = Mock(return_value=subprocess.CompletedProcess([], 1, stdout="", stderr="build failed"))
    monkeypatch.setattr(pc, "run_own_group", build)

    with pytest.raises(pc.ContractError, match="exited 1"):
        pc.pack(pc.COMPUTER_USE_CONTRACT, tmp_path, sandbox, tmp_path)
    assert not Path(build.call_args.kwargs["env"]["TMPDIR"]).exists()


def test_timeout_counts_only_complete_newline_records(tmp_path: Path) -> None:
    """Ignore a clipped prefix while counting locationless Swift and linker errors."""
    clipped = b"a.swift:1: error: fixture-clipped\n"
    last = b"\nerror: emit-module command failed\nclang: error: linker command failed\n"
    tail = clipped + b"z" * (65536 - len(clipped) - len(last)) + last
    error = subprocess.TimeoutExpired(
        [], 1, output=b"token=fixture-prefix " + tail, stderr="npm error code X"
    )
    report = pc.timeout_build_log(error, tmp_path)
    assert report.endswith("error records: 3; warning records: 0; BUILD FAILED seen: False")


def test_timeout_log_write_failure_cleans_scratch(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """A failed log write still raises a timeout and leaves no scratch or log."""
    root = tmp_path / "build-tmp"
    root.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(root))
    npm = tmp_path / "npm"
    sandbox = pc.Sandbox(tmp_path / "sandbox", pc.Tools(npm, npm, npm))
    monkeypatch.setattr(
        subprocess, "run", Mock(return_value=subprocess.CompletedProcess([], 0, stdout=PREVIEW))
    )
    monkeypatch.setattr(pc, "run_own_group", Mock(side_effect=subprocess.TimeoutExpired(str(npm), 1)))
    real_open = pc.os.open

    def refuse_log(path: str | Path, flags: int, mode: int = 0o777, *, dir_fd: int | None = None) -> int:
        """Fail only the evidence file write, not opens used by scratch cleanup."""
        if Path(path).name == "build.log":
            raise OSError("fixture-write-failure")
        return real_open(path, flags, mode, dir_fd=dir_fd)

    monkeypatch.setattr(pc.os, "open", refuse_log)
    with pytest.raises(pc.ContractError, match="timed out") as error:
        pc.pack(pc.COMPUTER_USE_CONTRACT, tmp_path, sandbox, tmp_path)
    assert str(error.value).split("\n")[1:] == [
        "Private build log unavailable",
        "stdout tail: 0 bytes; stderr tail: 0 bytes",
        "error records: 0; warning records: 0; BUILD FAILED seen: False",
    ]
    assert not list(root.iterdir())


@pytest.mark.parametrize("mask", [0o400, 0o077, 0o000])
def test_timeout_log_forces_exact_private_modes(tmp_path: Path, mask: int) -> None:
    """Restrictive and permissive caller umasks still produce readable private evidence."""
    original = os.umask(mask)
    try:
        pc.save_private_build_log(b"out", b"err", tmp_path)
        assert os.umask(mask) == mask
    finally:
        os.umask(original)
    (directory,) = tmp_path.iterdir()
    assert stat.S_IMODE(directory.stat().st_mode) == 0o700
    assert stat.S_IMODE((directory / "build.log").stat().st_mode) == 0o600


@pytest.mark.parametrize("timed_out", [True, False])
def test_scratch_cleanup_failure(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, timed_out: bool) -> None:
    """Keep the timeout and never surface the cleanup exception or its filename."""
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    npm = tmp_path / "npm"
    sandbox = pc.Sandbox(tmp_path / "sandbox", pc.Tools(npm, npm, npm))
    monkeypatch.setattr(
        subprocess, "run", Mock(return_value=subprocess.CompletedProcess([], 0, stdout=PREVIEW))
    )
    build = Mock(
        side_effect=subprocess.TimeoutExpired(str(npm), 1) if timed_out else None,
        return_value=subprocess.CompletedProcess([], 0, stdout="", stderr=""),
    )
    monkeypatch.setattr(pc, "run_own_group", build)
    cleanup = Mock(side_effect=OSError(24, "too many open files", "fixture-private-path"))
    monkeypatch.setattr(pc.shutil, "rmtree", cleanup)

    with pytest.raises(pc.ContractError if timed_out else OSError) as error:
        pc.pack(pc.COMPUTER_USE_CONTRACT, tmp_path, sandbox, tmp_path)
    cleanup.assert_called_once_with(build.call_args.kwargs["env"]["TMPDIR"])
    if timed_out:
        assert "timed out" in str(error.value)
        assert str(error.value).endswith("\nscratch cleanup failed")
        assert "fixture-private-path" not in str(error.value)


def test_build_timeout_keeps_output_after_pipes_close(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Read both pipes to EOF before the child hangs in the final process wait."""
    scratch = tmp_path / "build"
    scratch.mkdir()
    stdout = b"error: fixture-stdout\n\xff"
    stderr = b"warning: fixture-stderr\n\xc3"
    script = (
        f"import os, time; os.write(1, {stdout!r}); os.write(2, {stderr!r}); "
        f"os.close(1); os.close(2); {FifoWitness.PYTHON_WRITER}"
    )
    capture = pc.capture_build_pipes
    with FifoWitness(scratch) as witness:

        def capture_after_start(process: subprocess.Popen[str], timeout: float) -> tuple[str, str]:
            """Start the deadline after the child writes and closes both output pipes."""
            assert witness.started(seconds=60), "child never signalled closed output pipes"
            return capture(process, timeout)

        monkeypatch.setattr(pc, "capture_build_pipes", capture_after_start)
        with pytest.raises(pc.ContractError, match="timed out after 2s") as error:
            pc.run(
                [sys.executable, "-c", script],
                env={"TMPDIR": str(scratch)},
                cwd=scratch,
                timeout=2,
                own_group=True,
                report_timeout_output=True,
            )
        assert witness.gone(), "child survived the timeout"
    (log,) = tmp_path.glob("package-build-timeout-*/build.log")
    assert log.read_bytes() == b"stdout:\n" + stdout + b"\nstderr:\n" + stderr
    assert str(error.value).split("\n")[1:] == [
        f"Private build log: '{log}'",
        f"stdout tail: {len(stdout)} bytes; stderr tail: {len(stderr)} bytes",
        "error records: 1; warning records: 1; BUILD FAILED seen: False",
    ]


def test_timeout_log_directory_failure_reports_unavailable(tmp_path: Path) -> None:
    """Report fixed metadata even if the evidence directory cannot be created."""
    error = subprocess.TimeoutExpired([], 1)
    assert pc.timeout_build_log(error, tmp_path / "absent").startswith("Private build log unavailable\n")


def test_build_record_counts_are_linear() -> None:
    """Do not backtrack across adversarial megabyte records."""
    text = "a" * 1_000_000 + ".swift:" + "1" * 1_000_000 + ": error: " + "b" * 1_000_000
    start = time.process_time()
    assert pc.build_record_counts(text, "token=" * 166_667) == (1, 0, False)
    assert time.process_time() - start < 0.75


def test_pack_timeout_kills_npm_grandchild(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """A started compiler stand-in closes its FIFO when the build times out."""
    monkeypatch.delenv("PI_TIMEOUT_SCALE", raising=False)
    monkeypatch.setattr(pc, "COMPUTER_USE_BUILD_TIMEOUT_S", 1)
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    npm = tmp_path / "npm"
    sandbox = pc.Sandbox(tmp_path / "sandbox", pc.Tools(npm, npm, npm))
    parent = f"import subprocess, sys; subprocess.run([sys.executable, '-c', {FifoWitness.PYTHON_WRITER!r}])"
    npm.write_text(
        f"#!{sys.executable}\n"
        + textwrap.dedent(f"""\
            import subprocess
            import sys

            if sys.argv[1:] == ['pack', '--json', '--ignore-scripts', '--dry-run']:
                print({PREVIEW!r})
            elif sys.argv[1:] == ['run', 'build', '--if-present']:
                subprocess.run([sys.executable, '-c', {parent!r}])
            else:
                raise SystemExit('unexpected fake npm command')
            """)
    )
    npm.chmod(0o755)
    capture = pc.capture_build_pipes
    with FifoWitness(tmp_path) as witness:

        def capture_after_start(process: subprocess.Popen[str], timeout: float) -> tuple[str, str]:
            """Start the test deadline only once the grandchild is holding the FIFO."""
            assert witness.started(seconds=60), "grandchild never wrote to the FIFO"
            return capture(process, timeout)

        monkeypatch.setattr(pc, "capture_build_pipes", capture_after_start)
        with pytest.raises(pc.ContractError, match=r"npm run build` timed out after 1\.0s"):
            pc.pack(pc.COMPUTER_USE_CONTRACT, tmp_path, sandbox, tmp_path)
        assert witness.gone(), "grandchild survived the build timeout"
