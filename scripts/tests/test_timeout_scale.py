"""Check opt-in deadlines at the subprocess boundary.

References:
    https://docs.python.org/3/library/subprocess.html#subprocess.run
"""

from __future__ import annotations

import json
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
    )
    assert not Path(build_tmp).exists()
    assert [(call.args[0][1], call.kwargs["timeout"]) for call in run.call_args_list] == [
        ("pack", expected),
        ("pack", expected),
        ("install", expected),
        ("install", expected),
        ("view", expected),
    ]


def test_hung_npm_build_reports_private_log_and_excerpt(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Keep raw tails private and publish only allowlisted records and byte counts."""
    monkeypatch.setenv("PI_TIMEOUT_SCALE", "2")
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    npm = tmp_path / "npm"
    with tempfile.TemporaryDirectory(dir=tmp_path) as work:
        sandbox = pc.Sandbox(Path(work), pc.Tools(npm, npm, npm))
        stdout = (
            "è" * 65536 + "\nsecret=fixture-before\n"
            "Session.swift:17: error: use of unresolved identifier\r\n"
            "AuthManager.swift:9: error: boom\n"
            "a.swift:2: error: invalid token fixture-inside\n"
            "a.swift:3: error: boom\u2028token=fixture-separator\n"
            "password=fixture-nel\x85b.swift:3: error: fixture-fake-line\n"
            "Authorization:\n/project/Helper.swift:17: error: no such module AppKit\n"
            "-----BEGIN PRIVATE KEY-----\n"
            "a.swift:4: error: fixture-pem\n-----END PRIVATE KEY-----\n"
            "SyntaxError: Unexpected token identifier\n** BUILD FAILED **\n"
            "npm ERR! command fixture-command\nnpm ERR! code ENOENT\nsecret=fixture-after"
        ).encode()
        stderr = b"z" * 65536 + b"\nsecret=fixture-stderr\nnpm error code EBUILD\n\xc3"
        run = Mock(return_value=subprocess.CompletedProcess([], 0, stdout=PREVIEW))
        build_run = Mock(side_effect=subprocess.TimeoutExpired(str(npm), 1800, output=stdout, stderr=stderr))
        monkeypatch.setattr(subprocess, "run", run)
        monkeypatch.setattr(pc, "run_own_group", build_run)

        with pytest.raises(pc.ContractError, match=r"npm run build` timed out after 1800\.0s") as error:
            pc.pack(pc.COMPUTER_USE_CONTRACT, tmp_path, sandbox, tmp_path)

    build_tmp = Path(build_run.call_args.kwargs["env"]["TMPDIR"])
    (path,) = build_tmp.glob("*/build.log")
    assert build_tmp.parent == tmp_path
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert path.read_bytes().decode() == (
        "stdout:\n"
        + stdout[-65536:].decode(errors="replace")
        + "\nstderr:\n"
        + stderr[-65536:].decode(errors="replace")
    )
    assert str(error.value).split("\n")[1:] == [
        f"Private build log: '{path}' (stdout: 65536 bytes; stderr: 65536 bytes)",
        "Session.swift:17: error: use of unresolved identifier",
        "AuthManager.swift:9: error: boom",
        ".../Helper.swift:17: error: no such module AppKit",
        "** BUILD FAILED **",
        "npm ERR! code ENOENT",
        "npm error code EBUILD",
    ]
    run.assert_called_once()
    build_run.assert_called_once()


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


def test_timeout_log_skips_clipped_record_and_bounds_excerpt(tmp_path: Path) -> None:
    """Never publish a clipped line, or more than the last 20 accepted records."""
    clipped = b"a.swift:1: error: fixture-clipped\n"
    tail = clipped + b"z" * (65536 - len(clipped))
    error = subprocess.TimeoutExpired([], 1, output=b"token=fixture-prefix " + tail)
    report = pc.timeout_build_log(error, str(tmp_path))
    assert report.count("\n") == 0
    lines = [f"x.rs:{number}:2: note: useful" for number in range(25)]
    assert pc.build_excerpt("\n".join(lines), "** BUILD SUCCEEDED **") == [
        *lines[-19:],
        "** BUILD SUCCEEDED **",
    ]


def test_timeout_log_failure_does_not_publish_raw_output(tmp_path: Path) -> None:
    """Report a fixed write failure when the build temporary directory is unavailable."""
    error = subprocess.TimeoutExpired([], 1)
    assert pc.timeout_build_log(error, str(tmp_path / "absent")) == (
        "Private build log unavailable (stdout: 0 bytes; stderr: 0 bytes)"
    )


def test_build_excerpt_rejects_unsafe_shapes_in_linear_time() -> None:
    """Scan megabyte records without emitting arbitrary text or backtracking across them."""
    text = "a" * 1_000_000 + ".swift:" + "1" * 1_000_000 + ": error: " + "b" * 1_000_000
    start = time.process_time()
    assert not pc.build_excerpt(text, "token=" * 166_667)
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
    communicate = subprocess.Popen.communicate
    with FifoWitness(tmp_path) as witness:

        def communicate_after_start(
            process: subprocess.Popen[str], input: str | None = None, timeout: float | None = None
        ) -> tuple[str, str]:
            """Start the test deadline only once the grandchild is holding the FIFO."""
            if process.args == [str(npm), "run", "build", "--if-present"]:
                assert witness.started(), "grandchild never wrote to the FIFO"
            return communicate(process, input, timeout)

        monkeypatch.setattr(subprocess.Popen, "communicate", communicate_after_start)
        with pytest.raises(pc.ContractError, match=r"npm run build` timed out after 1\.0s"):
            pc.pack(pc.COMPUTER_USE_CONTRACT, tmp_path, sandbox, tmp_path)
        assert witness.gone(), "grandchild survived the build timeout"
