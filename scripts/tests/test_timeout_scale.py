"""Check opt-in deadlines at the subprocess boundary.

References:
    https://docs.python.org/3/library/subprocess.html#subprocess.run
"""

from __future__ import annotations

import json
import subprocess
import sys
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
    build_run.assert_called_once_with(
        [str(npm), "run", "build", "--if-present"], env=sandbox.env(), cwd=tmp_path, timeout=build
    )
    assert [(call.args[0][1], call.kwargs["timeout"]) for call in run.call_args_list] == [
        ("pack", expected),
        ("pack", expected),
        ("install", expected),
        ("install", expected),
        ("view", expected),
    ]


def test_hung_npm_build_reports_log_tails(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Fail before packing and retain bounded partial output from a timed-out build."""
    monkeypatch.setenv("PI_TIMEOUT_SCALE", "2")
    npm = tmp_path / "npm"
    sandbox = pc.Sandbox(tmp_path / "sandbox", pc.Tools(npm, npm, npm))
    stdout = "old output" + "é" * 2000 + "building helper"
    stderr = "old errors" + "å" * 2000 + "Swift stalled"
    run = Mock(return_value=subprocess.CompletedProcess([], 0, stdout=PREVIEW))
    build_run = Mock(
        side_effect=subprocess.TimeoutExpired(str(npm), 1800, output=stdout.encode(), stderr=stderr.encode())
    )
    monkeypatch.setattr(subprocess, "run", run)
    monkeypatch.setattr(pc, "run_own_group", build_run)

    with pytest.raises(pc.ContractError, match=r"npm run build` timed out after 1800\.0s") as error:
        pc.pack(pc.COMPUTER_USE_CONTRACT, tmp_path, sandbox, tmp_path)
    assert str(error.value).splitlines()[1:] == [f"stdout: {stdout[-2000:]}", f"stderr: {stderr[-2000:]}"]
    run.assert_called_once()
    build_run.assert_called_once()


@pytest.mark.parametrize(
    ("line", "redacted"),
    [
        ("https://fixture-user:fixture-password@example.test/", "https://example.test/"),
        ("Authorization: Basic fixture-basic", "Authorization: Basic [redacted]"),
        ("Authorization: Bearer fixture-bearer", "Authorization: Bearer [redacted]"),
        ('{"authorization":"Basic dXNlcjpwYXNz"}', '{"authorization":[redacted]}'),
        ('{"client.credentials":"fixture with \\"quoted\\" text"}', '{"client.credentials":[redacted]}'),
        ("Basic fixture-basic", "Basic [redacted]"),
        ("Bearer fixture-bearer", "Bearer [redacted]"),
        ("Token fixture-opaque", "Token [redacted]"),
        ("token=fixture-token&next=yes", "token=[redacted]&next=yes"),
        ('password="fixture with space"', "password=[redacted]"),
        ("npm_config__authToken=fixture-secret", "npm_config__authToken=[redacted]"),
        ("//registry.npmjs.org/:_authToken=fixture-npm", "//registry.npmjs.org/:_authToken=[redacted]"),
        ("NPM_CONFIG_my-SECRET: fixture-secret", "NPM_CONFIG_my-SECRET: [redacted]"),
        ("serviceApiKey=fixture-apikey", "serviceApiKey=[redacted]"),
        ("service_api_key: fixture-apikey", "service_api_key: [redacted]"),
        ("_auth=fixture-base64==", "_auth=[redacted]"),
        ("ghp_" + "A" * 36, "[redacted]"),
        ("github_pat_" + "A_B" * 20, "[redacted]"),
    ],
)
def test_timeout_redacts_before_taking_tails(line: str, redacted: str) -> None:
    """Keep useful context without leaking the visible suffix of a bisected credential."""
    suffix = "\n" + "x" * 1994
    assert pc.timeout_log_tail(line + suffix) == (redacted + suffix)[-2000:]


@pytest.mark.parametrize("text", ["token=" * 166_667, "x" * 1_000_000, 'password="' + "x" * 1_000_000])
def test_timeout_redaction_bounds_cpu_work(text: str) -> None:
    """Scan megabyte runs without backtracking across keys or unterminated values."""
    start = time.process_time()
    pc.timeout_log_tail(text)
    assert time.process_time() - start < 0.75


def test_pack_timeout_kills_npm_grandchild(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """A started compiler stand-in closes its FIFO when the build times out."""
    monkeypatch.delenv("PI_TIMEOUT_SCALE", raising=False)
    monkeypatch.setattr(pc, "COMPUTER_USE_BUILD_TIMEOUT_S", 1)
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
