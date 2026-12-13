"""Test the package-contract tooling against real npm tarballs and a real HTTP provider.

The Pi-driven scenarios need stock Pi and run through `make check-package-contracts`; these tests
cover the audits and the scripted provider with real inputs and the failure paths that gate relies on.
`test_stock_scenarios.py` drives the dev-tools, session-kit and router scenarios with a scripted Pi.

References:
    https://docs.npmjs.com/cli/v11/commands/npm-pack
"""

from __future__ import annotations

import base64
import dataclasses
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from contextlib import ExitStack, nullcontext
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import contract_helpers
from contract_helpers import FifoWitness, node_writer, python_writer

import faux_provider as fp
import npm_release as nr
import package_contracts as pc
import stock_package_contract as spc

DEV_TOOLS = pc.CONTRACTS[0]
SAMPLER = pc.RESOURCE_SAMPLER_CONTRACT.name
# Derived from the pin, so moving `RESOURCE_SAMPLER_VERSION` (e.g. to the `0.1.1` fix) needs no test edits.
PIN = pc.RESOURCE_SAMPLER_VERSION
OTHER_PIN = f"{PIN}-other"
# The real published identity, as the repository lockfile pins it for dev-tools; never an invented hash.
SAMPLER_LOCK = json.loads((pc.REPO_ROOT / "package-lock.json").read_text())["packages"][
    "packages/dev-tools/node_modules/@nredd/pi-resource-sampler"
]
RESOURCE_EVIDENCE: dict[str, object] = {
    "resource_ranking": "rss",
    "resource_sampler_integrity": SAMPLER_LOCK["integrity"],
    "resource_failure_path": "process_limit 51 refused",
}
ROOT_LICENSE = (pc.REPO_ROOT / "LICENSE").read_bytes()


def make_tarball(path: Path, files: dict[str, bytes]) -> Path:
    """Write an npm-shaped tarball (`package/` prefix).

    Parameters:
        path (Path): Destination.
        files (dict[str, bytes]): Paths relative to the package root and their content.

    Returns:
        Path: `path`.
    """
    with tarfile.open(path, "w:gz") as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(f"package/{name}")
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return path


@pytest.fixture
def sandbox(tmp_path: Path) -> pc.Sandbox:
    """Sandbox with real tools under a temporary root.

    Parameters:
        tmp_path (Path): Pytest temporary directory.

    Returns:
        pc.Sandbox: Scrubbed environment.
    """
    return pc.Sandbox(tmp_path / "sandbox", pc.locate_tools())


@pytest.mark.parametrize(
    "contract",
    [*pc.CONTRACTS, pc.PRESET_CONTRACT, pc.COMPUTER_USE_CONTRACT, pc.SUBAGENTS_CONTRACT],
    ids=lambda c: c.directory,
)
def test_supplied_tarball_is_never_repacked(
    tmp_path: Path,
    sandbox: pc.Sandbox,
    monkeypatch: pytest.MonkeyPatch,
    contract: pc.PackageContract,
) -> None:
    """Existing tarballs retain exactly the npm-reported identity without consulting workspace sources.

    Parameters:
        tmp_path (Path): Artifact destination.
        sandbox (Sandbox): Scrubbed real tools.
        monkeypatch (pytest.MonkeyPatch): Forbids any second pack invocation.
        contract (PackageContract): Selected package.

    Returns:
        None: Supplied tarball identity remains unchanged without repacking.
    """
    artifact = pc.pack(contract, tmp_path, sandbox)
    before = artifact.path.read_bytes()

    forbid_pack = Mock(side_effect=AssertionError("Supplied candidate was repacked"))
    monkeypatch.setattr(pc, "pack", forbid_pack)
    supplied = pc.parse_tarballs([f"{contract.directory}={artifact.path}"], [contract])
    selected = pc.select_artifact(contract, tmp_path / "unused", sandbox, supplied)
    assert selected == artifact
    forbid_pack.assert_not_called()
    assert artifact.path.read_bytes() == before


def test_stock_gate_audits_and_installs_supplied_bytes(
    tmp_path: Path,
    sandbox: pc.Sandbox,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Exercise real stock-gate audit/install/report plumbing, replacing only the Pi boundary.

    Parameters:
        tmp_path (Path): Scratch directory.
        sandbox (Sandbox): Real packing tools.
        monkeypatch (pytest.MonkeyPatch): Forbids repacking and substitutes stock Pi setup/scenario.

    Returns:
        None: The stock gate audits and installs the supplied candidate.
    """
    artifact = pc.pack(DEV_TOOLS, tmp_path, sandbox)

    forbid = Mock(side_effect=AssertionError("Candidate was repacked"))

    def exercise(ctx: pc.Context) -> pc.DevToolsEvidence:
        """Check the installed artifact instead of starting Pi.

        Parameters:
            ctx (Context): Installed candidate and stock-gate context.

        Returns:
            DevToolsEvidence: Synthetic scenario evidence after byte comparison.
        """
        assert ctx.artifact == artifact
        assert (ctx.installed / "src/index.ts").read_bytes() == pc.read_member(artifact.path, "src/index.ts")
        return {
            "tool": "git_status",
            "untracked": ["fixture"],
            "failure_path": "Pi boundary substituted",
            "resource_ranking": "rss",
            "resource_sampler_integrity": SAMPLER_LOCK["integrity"],
            "resource_failure_path": "process_limit 51 refused",
        }

    monkeypatch.setattr(pc, "pack", forbid)
    monkeypatch.setattr(pc, "ensure_stock_pi", lambda *_: tmp_path / "never-run-pi")
    monkeypatch.setitem(pc.SCENARIOS, "dev-tools", exercise)
    work = tmp_path / "gate"
    work.mkdir()
    report = pc.run_gate(work, tmp_path / "stock", ["dev-tools"], {"dev-tools": artifact.path})
    assert report.packages[DEV_TOOLS.name].integrity == artifact.integrity
    assert not list((work / "tarballs").iterdir())
    forbid.assert_not_called()


@pytest.mark.parametrize("case", ["missing", "broken", "identity", "filename", "manifest"])
def test_load_tarball_refuses_invalid_candidate(tmp_path: Path, case: str) -> None:
    """Missing, corrupt and misidentified archives fail before installation or Pi invocation.

    Parameters:
        tmp_path (Path): Disposable destination.
        case (str): Invalid input shape.

    Returns:
        None: Invalid supplied tarballs are refused.
    """
    path = tmp_path / "nredd-pi-dev-tools-1.0.0.tgz"
    if case == "broken":
        path.write_bytes(b"not a tarball")
    elif case != "missing":
        name = "other" if case == "identity" else DEV_TOOLS.name
        files = {"package.json": json.dumps({"name": name, "version": "1.0.0"}).encode()}
        make_tarball(path, {} if case == "manifest" else files)
        if case == "filename":
            path = path.rename(tmp_path / "wrong.tgz")
    with pytest.raises(pc.ContractError):
        pc.load_tarball(DEV_TOOLS, path)


@pytest.mark.parametrize("kind", [tarfile.SYMTYPE, tarfile.LNKTYPE], ids=["symlink", "hardlink"])
def test_load_tarball_rejects_special_members(tmp_path: Path, kind: bytes) -> None:
    """Audited tarballs cannot hide files behind links.

    Parameters:
        tmp_path (Path): Disposable destination.
        kind (bytes): Tar member type to inject.
    """
    path = tmp_path / "nredd-pi-dev-tools-1.0.0.tgz"
    with tarfile.open(path, "w:gz") as tar:
        data = json.dumps({"name": DEV_TOOLS.name, "version": "1.0.0"}).encode()
        manifest = tarfile.TarInfo("package/package.json")
        manifest.size = len(data)
        tar.addfile(manifest, io.BytesIO(data))
        member = tarfile.TarInfo("package/linked")
        member.type = kind
        member.linkname = "package/package.json"
        tar.addfile(member)
    with pytest.raises(pc.ContractError, match="non-regular member"):
        pc.load_tarball(DEV_TOOLS, path)


@pytest.mark.parametrize(
    "pairs",
    [
        ["no-equals"],
        ["unknown=/tmp/no"],
        ["dev-tools="],
        ["dev-tools=FILE", "dev-tools=FILE"],
    ],
)
def test_tarball_pairs_refuse_bad_selection(tmp_path: Path, pairs: list[str]) -> None:
    """Malformed, unknown and duplicate selections fail closed.

    Parameters:
        tmp_path (Path): Fixture directory.
        pairs (list[str]): Invalid option list.

    Returns:
        None: Invalid tarball selections are refused.
    """
    path = make_tarball(
        tmp_path / "nredd-pi-dev-tools-1.0.0.tgz",
        {
            "package.json": json.dumps({"name": DEV_TOOLS.name, "version": "1.0.0"}).encode(),
        },
    )
    with pytest.raises(pc.ContractError):
        pc.parse_tarballs([value.replace("FILE", str(path)) for value in pairs], pc.CONTRACTS)


def test_audit_gate_packs_audits_and_installs_the_preset(tmp_path: Path) -> None:
    """The preset has no stock behavior; its packed bytes still pass the full audit and a clean install.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    evidence = pc.run_audit_gate(tmp_path, pc.PRESET_CONTRACT)
    assert evidence["name"] == "@nredd/pi-preset"
    assert "agents/code-reviewer.md" in evidence["files"]  # ty: ignore[unsupported-operator]


def test_preset_audit_passes_pinned_version_to_probe(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The synthetic probe receives the verified stock SDK and expected version in argv."""
    artifact = pc.PackedArtifact(
        pc.PRESET_CONTRACT, tmp_path / "preset.tgz", "1.0.0", "sha512-x", "0" * 40, 1, ()
    )
    installed = tmp_path / "installed"
    probe = Mock()
    ensure = Mock()
    monkeypatch.setattr(pc, "select_artifact", lambda *_args: artifact)
    monkeypatch.setattr(pc, "audit_tarball", lambda *_args: [])
    monkeypatch.setattr(pc, "install_alone", lambda *_args: installed)
    monkeypatch.setattr(pc, "ensure_stock_pi", ensure)
    monkeypatch.setattr(pc, "run", probe)

    pc.run_audit_gate(tmp_path, pc.PRESET_CONTRACT)

    ensure.assert_called_once()
    assert ensure.call_args.args[0] == pc.DEFAULT_STOCK_PREFIX
    probe.assert_called_once()
    argv = probe.call_args.args[0]
    assert argv[1:3] == ["--input-type=module", "-e"]
    assert "const [sdk, installed, cwd, agentDir, expectedVersion] = process.argv.slice(1);" in argv[3]
    assert "assert.equal(VERSION, expectedVersion);" in argv[3]
    assert argv[4:] == [
        str(pc.DEFAULT_STOCK_PREFIX / "node_modules" / pc.STOCK_PI_PACKAGE / "dist/index.js"),
        str(installed),
        str(tmp_path / "install"),
        str(tmp_path / "base" / "agent"),
        pc.STOCK_PI_VERSION,
    ]


def test_audit_gate_rejects_a_tarball_missing_required_files(tmp_path: Path) -> None:
    """A supplied preset tarball that lacks contract files fails the audit instead of installing.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    manifest = b'{"name": "@nredd/pi-preset", "version": "0.0.1"}'
    tarball = tmp_path / "nredd-pi-preset-0.0.1.tgz"
    with tarfile.open(tarball, "w:gz") as tar:
        info = tarfile.TarInfo("package/package.json")
        info.size = len(manifest)
        tar.addfile(info, io.BytesIO(manifest))
    work = tmp_path / "work"
    work.mkdir()
    with pytest.raises(pc.ContractError, match="Tarball audit failed"):
        pc.run_audit_gate(work, pc.PRESET_CONTRACT, {pc.PRESET_CONTRACT.directory: tarball})


def test_audit_gate_propagates_an_install_alone_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A clean-install failure is never swallowed by the audit gate.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        monkeypatch (pytest.MonkeyPatch): Replaces `install_alone` with a failing double.
    """

    def boom(*_args: object, **_kwargs: object) -> None:
        """Fail like a broken install.

        Raises:
            ContractError: Always.
        """
        raise pc.ContractError("install exploded")

    monkeypatch.setattr(pc, "install_alone", boom)
    with pytest.raises(pc.ContractError, match="install exploded"):
        pc.run_audit_gate(tmp_path, pc.PRESET_CONTRACT)


def test_main_audit_preset_writes_the_report(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """`--audit-preset --report` writes the evidence and returns 0; a failed gate returns 1.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        monkeypatch (pytest.MonkeyPatch): Replaces `run_audit_gate` with a double.
    """
    monkeypatch.setattr(pc, "run_audit_gate", lambda _work, _contract: {"name": "@nredd/pi-preset"})
    report = tmp_path / "out-preset.json"
    assert pc.main(["--audit-preset", "--report", str(report)]) == 0
    assert json.loads(report.read_text()) == {"name": "@nredd/pi-preset"}

    def fail(_work: Path, _contract: pc.PackageContract) -> dict[str, object]:
        """Fail the audit.

        Raises:
            ContractError: Always.
        """
        raise pc.ContractError("audit failed")

    monkeypatch.setattr(pc, "run_audit_gate", fail)
    failed = tmp_path / "failed.json"
    assert pc.main(["--audit-preset", "--report", str(failed)]) == 1
    assert not failed.exists()


def test_sandbox_env_is_scrubbed(sandbox: pc.Sandbox, monkeypatch: pytest.MonkeyPatch) -> None:
    """No ambient credential or config location may leak into child processes.

    Parameters:
        sandbox (pc.Sandbox): Sandbox under test.
        monkeypatch (pytest.MonkeyPatch): Injects ambient secrets.
    """
    monkeypatch.setenv("ANTHROPIC_API_KEY", "secret")
    monkeypatch.setenv("OPENAI_API_KEY", "secret")
    monkeypatch.setenv("NODE_OPTIONS", "--require=/tmp/evil.js")
    monkeypatch.setenv("PI_PACKAGE_DIR", "/live")
    env = sandbox.env()
    assert not {k for k in env if k.endswith("_API_KEY")}
    assert env["HOME"].startswith(str(sandbox.root))
    assert env["PI_CODING_AGENT_DIR"] == str(sandbox.agent_dir)
    assert env["PI_OFFLINE"] == "1"
    assert env["HTTPS_PROXY"] == pc.DEAD_PROXY
    assert "127.0.0.1" in env["NO_PROXY"]
    state_keys = ("HOME", "TMPDIR", "TMP", "TEMP", "CODEX_HOME", "npm_config_cache", "PI_CODING_AGENT_DIR")
    state_keys += tuple(k for k in env if k.startswith("XDG_"))
    assert all(Path(env[k]).is_relative_to(sandbox.root) for k in state_keys)
    assert set(env) <= {
        *state_keys,
        "PATH",
        "LANG",
        "PI_OFFLINE",
        "PI_SKIP_VERSION_CHECK",
        "PI_TELEMETRY",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_NOSYSTEM",
        "npm_config_userconfig",
        "npm_config_globalconfig",
        "npm_config_update_notifier",
    }


def test_ensure_stock_pi_resolves_a_symlinked_prefix(tmp_path: Path) -> None:
    """A symlinked temp dir (macOS `/var` -> `/private/var`) must not skew npm's lockfile keys.

    The fake `npm` mimics npm 11: given a prefix that is not its own realpath it keys the lockfile
    `../<real path>/node_modules/...`, which `verify_stock_pi` cannot find.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    real = tmp_path / "real"
    real.mkdir()
    link = tmp_path / "link"
    link.symlink_to(real, target_is_directory=True)
    fake_npm = tmp_path / "npm"
    fake_npm.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "prefix = sys.argv[sys.argv.index('--prefix') + 1]\n"
        "key = f'node_modules/{sys.argv[-1]}'\n"
        "if os.path.realpath(prefix) != prefix:\n"
        "    key = os.path.relpath(os.path.realpath(prefix), prefix) + '/' + key\n"
        "entry = {'version': sys.argv[-3], 'integrity': sys.argv[-2]}\n"
        "json.dump({'packages': {key: entry}}, open(os.path.join(prefix, 'package-lock.json'), 'w'))\n"
        "bin_dir = os.path.join(prefix, 'node_modules', '.bin')\n"
        "os.makedirs(bin_dir)\n"
        "pi = os.path.join(bin_dir, 'pi')\n"
        "open(pi, 'w').write('#!/bin/sh\\necho ' + sys.argv[-3] + '\\n')\n"
        "os.chmod(pi, 0o755)\n"
    )
    fake_npm.chmod(0o755)
    tools = dataclasses.replace(pc.locate_tools(), npm=fake_npm)
    sandbox = pc.Sandbox(tmp_path / "sandbox", tools)
    original_run = pc.run

    def run_with_pins(cmd: Any, **kwargs: Any) -> subprocess.CompletedProcess[str]:
        """Append the pins the fake `npm` echoes into the lockfile."""
        if Path(str(cmd[0])) == fake_npm:
            cmd = [*cmd, pc.STOCK_PI_VERSION, pc.STOCK_PI_INTEGRITY, pc.STOCK_PI_PACKAGE]
        return original_run(cmd, **kwargs)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(pc, "run", run_with_pins)
        pi_bin = pc.ensure_stock_pi(link / "stock", sandbox)
    assert pi_bin == real / "stock" / "node_modules" / ".bin" / "pi"


def test_ensure_stock_pi_reuses_an_existing_install(
    tmp_path: Path, sandbox: pc.Sandbox, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A prefix that already holds a manifest and `pi` is verified, never rewritten or reinstalled.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        sandbox (pc.Sandbox): Scrubbed environment.
        monkeypatch (pytest.MonkeyPatch): Records `run` and `verify_stock_pi` calls.
    """
    prefix = tmp_path / "stock"
    pi_bin = prefix / "node_modules" / ".bin" / "pi"
    pi_bin.parent.mkdir(parents=True)
    pi_bin.write_text("#!/bin/sh\n")
    (prefix / "package.json").write_text("sentinel")
    ran: list[object] = []
    verified: list[tuple[Path, Path]] = []
    monkeypatch.setattr(pc, "run", lambda *args, **_kwargs: ran.append(args))
    monkeypatch.setattr(pc, "verify_stock_pi", lambda root, pi, _sandbox: verified.append((root, pi)))
    assert pc.ensure_stock_pi(prefix, sandbox) == pi_bin
    assert ran == []
    assert verified == [(prefix.resolve(), pi_bin.resolve())]
    assert (prefix / "package.json").read_text() == "sentinel"


def test_run_rejects_relative_executable(tmp_path: Path) -> None:
    """Commands resolve through absolute paths only.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    with pytest.raises(ValueError, match="absolute path"):
        pc.run(["node", "--version"], env={}, cwd=tmp_path, timeout=5)


def test_run_reports_nonzero_exit(tmp_path: Path) -> None:
    """A failing child surfaces its streams.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    with pytest.raises(pc.ContractError, match="exited 3"):
        pc.run([Path("/bin/sh"), "-c", "echo boom >&2; exit 3"], env={}, cwd=tmp_path, timeout=5)


def test_run_default_timeout_kills_the_child(tmp_path: Path) -> None:
    """The default `subprocess.run` path still kills a hung child and reports `timed out`.

    Parameters:
        tmp_path (Path): Child working directory holding the FIFO.
    """
    with FifoWitness(tmp_path) as witness:
        with pytest.raises(pc.ContractError, match="timed out after 1s"):
            pc.run([sys.executable, "-c", FifoWitness.PYTHON_WRITER], env={}, cwd=tmp_path, timeout=1)
        assert witness.started(), "child never wrote to the FIFO"
        assert witness.gone(), "child survived the timeout"


def test_run_default_interrupt_kills_the_child(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """An interrupt during the default path propagates unchanged and still kills the child.

    Parameters:
        tmp_path (Path): Child working directory holding the FIFO.
        monkeypatch (pytest.MonkeyPatch): Injects `KeyboardInterrupt` once the child is running.
    """
    with FifoWitness(tmp_path) as witness:

        def interrupted(*_args: object, **_kwargs: object) -> None:
            assert witness.started(), "child never wrote to the FIFO"
            raise KeyboardInterrupt

        monkeypatch.setattr(subprocess.Popen, "communicate", interrupted)
        with pytest.raises(KeyboardInterrupt):
            pc.run([sys.executable, "-c", FifoWitness.PYTHON_WRITER], env={}, cwd=tmp_path, timeout=30)
        assert witness.gone(), "child survived the interrupt"


@pytest.mark.parametrize("language", ["python", "node"])
@pytest.mark.parametrize("reader", ["absent", "closed"])
def test_fifo_writer_exits_without_a_reader(tmp_path: Path, language: str, reader: str) -> None:
    """A writer whose reader never opened, or already closed, still exits on its own bound.

    A blocking open would wait forever here, before the exit timer starts, and leak the writer.

    Parameters:
        tmp_path (Path): Writer working directory holding the FIFO.
        language (str): Writer runtime.
        reader (str): Whether the reader never opened or closed before the writer started.
    """
    if reader == "absent":
        os.mkfifo(tmp_path / "alive.fifo")
    else:
        with FifoWitness(tmp_path):
            pass
    argv = (
        [sys.executable, "-c", python_writer(1)]
        if language == "python"
        else [str(pc.locate_tools().node), "-e", node_writer(1)]
    )
    started = time.monotonic()
    subprocess.run(argv, cwd=tmp_path, capture_output=True, timeout=10, check=False)
    assert time.monotonic() - started < 5


@pytest.mark.parametrize(
    ("eof_at", "expected"),
    [pytest.param(11.0, True, id="eof-2s-after-byte"), pytest.param(19.0, False, id="eof-10s-after-byte")],
)
def test_fifo_witness_measures_eof_from_the_writers_byte(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, eof_at: float, expected: bool
) -> None:
    """A writer that boots 9s after the FIFO is made keeps its whole EOF window, counted from its byte.

    The witness clock is faked; the writer, its byte and its EOF are real. EOF 2s after a late byte
    is a kill (the writer's own exit is `WITNESS_EXIT_S` after it started); EOF 10s after it may be
    the writer's self-exit.

    Parameters:
        tmp_path (Path): Writer working directory holding the FIFO.
        monkeypatch (pytest.MonkeyPatch): Fakes the witness clock.
        eof_at (float): Witness clock when EOF is read; the byte is read at 9s.
        expected (bool): Whether `gone` accepts the EOF.
    """
    now = 0.0
    monkeypatch.setattr(contract_helpers, "time", SimpleNamespace(monotonic=lambda: now))
    with FifoWitness(tmp_path) as witness:
        now = 9.0
        subprocess.run([sys.executable, "-c", python_writer(0)], cwd=tmp_path, timeout=10, check=True)
        assert witness.started()
        now = eof_at
        assert witness.gone() is expected


def test_fifo_witness_rejects_eof_without_a_byte(tmp_path: Path) -> None:
    """EOF from a writer that never wrote proves nothing, so `gone` cannot pass vacuously.

    Parameters:
        tmp_path (Path): Writer working directory holding the FIFO.
    """
    silent = "import os; os.close(os.open('alive.fifo', os.O_WRONLY | os.O_NONBLOCK))"
    with FifoWitness(tmp_path) as witness:
        subprocess.run([sys.executable, "-c", silent], cwd=tmp_path, timeout=10, check=True)
        assert not witness.started()
        assert not witness.gone()


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        ('import { a } from "node:fs";', ["node:fs"]),
        ('import type { T } from "@earendil-works/pi-ai";', ["@earendil-works/pi-ai"]),
        ('import {\n  a,\n  b,\n} from "./x.ts";', ["./x.ts"]),
        ('export * from "../y.js";', ["../y.js"]),
        ('import "side-effect";', ["side-effect"]),
        ('const m = await import("lazy");', ["lazy"]),
        ('const r = require("cjs");', ["cjs"]),
        ("const m = await import(`@nredd/pi-session-kit`);", ["@nredd/pi-session-kit"]),
        ('import fs = require("fs-eq");', ["fs-eq"]),
        ('type T = import("typed").T;', ["typed"]),
        ('// "ssh itself failed", which also exits 255.\nconst s = "from \\"x\\"";', []),
        ('// import x from "@nredd/pi-session-kit";\nconst s = \'require("@nredd/x")\';', []),
    ],
)
def test_scan_imports(source: str, expected: list[str]) -> None:
    """Static, dynamic, and CommonJS imports are found; comments and strings are not.

    Parameters:
        source (str): JS or TS text.
        expected (list[str]): Specifiers that must be found.
    """
    found = pc.scan_imports({"src/a.ts": source}, pc.locate_executable("node"))["src/a.ts"]
    assert found.specifiers == expected
    assert found.diagnostics == []


def test_scan_imports_batches_files() -> None:
    """One helper run answers for every file, keyed by the original path."""
    found = pc.scan_imports(
        {"src/a.ts": 'import "a";', "dist/b.mjs": 'import("b");'}, pc.locate_executable("node")
    )
    assert {name: imports.specifiers for name, imports in found.items()} == {
        "src/a.ts": ["a"],
        "dist/b.mjs": ["b"],
    }


@pytest.mark.parametrize("name", ["../escape.ts", "/abs.ts", ""])
def test_scan_imports_rejects_unsafe_paths(name: str) -> None:
    """Tarball paths that could leave the scratch directory never reach the helper.

    Parameters:
        name (str): Hostile path.
    """
    with pytest.raises(pc.ContractError, match="Unsafe source path"):
        pc.scan_imports({name: ""}, pc.locate_executable("node"))


@pytest.mark.parametrize(
    "source",
    [
        "const m = import(`@nredd/${name}`);",
        'const m = import("@nredd/" + name);',
        "const m = import(name);",
        "const m = require(name);",
        "const m = require(`@nredd/${name}`);",
        "const m = cond ? import(a) : import(b);",
        "type T = import(`@nredd/${name}`).T;",
    ],
)
def test_audit_imports_rejects_computed_specifiers(source: str) -> None:
    """A specifier the gate cannot read is a violation with a file:line:col location, never skipped.

    Parameters:
        source (str): JS or TS text with a non-literal specifier.
    """
    problems = pc.audit_imports("src/a.ts", source, ["src/a.ts"])
    assert problems
    assert all(p.startswith("src/a.ts:") and "not a string literal" in p for p in problems), problems


@pytest.mark.parametrize(
    "source",
    [
        "const m = await import(`@nredd/pi-session-kit`);",
        'const m = await import("@nredd/pi-session-kit");',
        'const m = require("@nredd/pi-session-kit");',
        'export * from "@nredd/pi-session-kit";',
        'type T = import("@nredd/pi-session-kit").T;',
    ],
)
def test_audit_imports_rejects_sibling_in_every_form(source: str) -> None:
    """Sibling plugin imports are caught in unexercised, non-static branches too.

    Parameters:
        source (str): JS or TS text importing the sibling.
    """
    problems = pc.audit_imports("src/a.ts", source, ["src/a.ts"])
    assert len(problems) == 1
    assert "sibling plugin" in problems[0]


def test_repository_lock_pins_the_published_sampler_for_dev_tools() -> None:
    """The workspace lock entry is the registry release at the contract's exact version."""
    assert SAMPLER_LOCK["version"] == pc.RESOURCE_SAMPLER_VERSION
    assert SAMPLER_LOCK["resolved"] == (
        f"https://registry.npmjs.org/@nredd/pi-resource-sampler/-/pi-resource-sampler-{pc.RESOURCE_SAMPLER_VERSION}.tgz"
    )


def sampler_install(tmp_path: Path, entry: Mapping[str, object], *, link: bool = False) -> Path:
    """Lay out `<project>/node_modules` with the plugin, the sampler and a lockfile entry.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        entry (Mapping[str, object]): Lock entry for the sampler.
        link (bool): Make the sampler a symlink, as a workspace link would be.

    Returns:
        Path: The installed plugin directory.
    """
    project = tmp_path / "project"
    installed = project / "node_modules" / "@nredd" / "pi-dev-tools"
    installed.mkdir(parents=True)
    sampler = project / "node_modules" / "@nredd" / "pi-resource-sampler"
    if link:
        (tmp_path / "workspace").mkdir()
        sampler.symlink_to(tmp_path / "workspace")
    else:
        sampler.mkdir()
    lock = {"packages": {"node_modules/@nredd/pi-resource-sampler": entry}}
    (project / "package-lock.json").write_text(json.dumps(lock))
    return installed


PUBLISHED = pc.PublishedDist(tarball=SAMPLER_LOCK["resolved"], integrity=SAMPLER_LOCK["integrity"])
LOCKED = {
    "version": pc.RESOURCE_SAMPLER_VERSION,
    "resolved": PUBLISHED.tarball,
    "integrity": PUBLISHED.integrity,
}


def test_installed_sampler_matches_published_registry_metadata(tmp_path: Path) -> None:
    """The exact published tarball URL and integrity are accepted."""
    assert pc.installed_sampler_integrity(sampler_install(tmp_path, LOCKED), PUBLISHED) == PUBLISHED.integrity


# Shaped like a real integrity but not the published one: the check compares values, not shape.
OTHER_INTEGRITY = "sha512-" + "A" * 86 + "=="


@pytest.mark.parametrize(
    ("entry", "link", "message"),
    [
        (LOCKED, True, "not a real installed directory"),
        (LOCKED | {"version": OTHER_PIN}, False, f"not exactly '{PIN}'"),
        (LOCKED | {"integrity": OTHER_INTEGRITY}, False, "differs from the published"),
        ({k: v for k, v in LOCKED.items() if k != "integrity"}, False, "differs from the published"),
        (LOCKED | {"resolved": "file:../resource-sampler"}, False, "not the published"),
        ({k: v for k, v in LOCKED.items() if k != "resolved"}, False, "resolved from <missing>"),
        (
            LOCKED | {"resolved": "https://mirror.example/@nredd/pi-resource-sampler/-/x.tgz"},
            False,
            "resolved from https://mirror.example/",
        ),
    ],
    ids=["linked", "version", "integrity", "no-integrity", "file", "no-resolved", "mirror"],
)
def test_installed_sampler_rejects_other_bytes_or_origin(
    tmp_path: Path, entry: Mapping[str, object], *, link: bool, message: str
) -> None:
    """Any other version, origin, integrity or a link is refused, not merely a null integrity.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        entry (Mapping[str, object]): Lock entry for the sampler.
        link (bool): Install the sampler as a symlink.
        message (str): Expected error fragment.
    """
    with pytest.raises(pc.ContractError, match=message):
        pc.installed_sampler_integrity(sampler_install(tmp_path, entry, link=link), PUBLISHED)


def test_installed_sampler_errors_never_echo_registry_credentials(tmp_path: Path) -> None:
    """A credentialed or tokenized resolved URL is reported without userinfo or query."""
    secret = "https://user:hunter2@registry.example:8443/s/-/s.tgz?token=abc#frag"
    installed = sampler_install(tmp_path, LOCKED | {"resolved": secret})
    with pytest.raises(pc.ContractError) as raised:
        pc.installed_sampler_integrity(installed, PUBLISHED)
    assert "hunter2" not in str(raised.value)
    assert "token" not in str(raised.value)
    assert "https://registry.example:8443/s/-/s.tgz" in str(raised.value)


@pytest.mark.parametrize(
    ("url", "redacted"),
    [
        (None, "<missing>"),
        ("", "<missing>"),
        ("https://u:p@host/a?b=c#d", "https://host/a"),
        ("https://host:99999/a", "<unparseable>"),
    ],
)
def test_redact_url(url: str | None, redacted: str) -> None:
    """Userinfo, query and fragment never survive.

    Parameters:
        url (str | None): Input URL.
        redacted (str): Expected output.
    """
    assert pc.redact_url(url) == redacted


def test_published_sampler_dist_queries_the_exact_release_without_credentials(
    monkeypatch: pytest.MonkeyPatch, sandbox: pc.Sandbox, tmp_path: Path
) -> None:
    """The registry is asked for exactly the pinned version through the scrubbed environment."""
    seen: dict[str, Any] = {}

    def fake_run(cmd: list[Any], *, env: dict[str, str], cwd: Path, timeout: int) -> Any:
        """Record the query and return registry-shaped JSON.

        Parameters:
            cmd (list[Any]): Argument vector.
            env (dict[str, str]): Child environment.
            cwd (Path): Working directory.
            timeout (int): Seconds.

        Returns:
            Any: Completed process stand-in.
        """
        seen.update(cmd=[str(part) for part in cmd], env=env)
        stdout = json.dumps({"tarball": PUBLISHED.tarball, "integrity": PUBLISHED.integrity, "fileCount": 9})
        return type("Done", (), {"stdout": stdout})()

    monkeypatch.setattr(pc, "run", fake_run)
    assert pc.published_sampler_dist(sandbox, tmp_path) == PUBLISHED
    assert seen["cmd"][1:] == [
        "view",
        f"@nredd/pi-resource-sampler@{pc.RESOURCE_SAMPLER_VERSION}",
        "dist",
        "--json",
    ]
    assert not any("TOKEN" in key or "AUTH" in key for key in seen["env"])
    assert seen["env"]["HTTPS_PROXY"] == ""


def discovery_context(root: Path, sandbox: pc.Sandbox) -> pc.Context:
    """Return a dev-tools scenario context whose installed sampler path is predictable.

    Parameters:
        root (Path): Scratch directory.
        sandbox (pc.Sandbox): Scrubbed environment.

    Returns:
        pc.Context: Context with `installed` three levels under `root`.
    """
    artifact = pc.PackedArtifact(DEV_TOOLS, root / "x.tgz", "1.0.0", "sha512-x", "0" * 40, 1, ())
    return pc.Context(Path("pi"), sandbox, root / "a" / "b" / "installed", artifact, root, ())


def test_derive_closure_visits_a_shared_dependency_once() -> None:
    """A diamond (`a` and `b` both need `c`) lists `c` once and does not revisit it."""
    installed = {
        "node_modules/a": pc.InstalledPackage("1.0.0", {"c": "1", "b": "1"}, frozenset()),
        "node_modules/b": pc.InstalledPackage("1.0.0", {"c": "1"}, frozenset()),
        "node_modules/c": pc.InstalledPackage("1.0.0", {"a": "1"}, frozenset()),
    }
    assert pc.derive_closure("node_modules/a", installed) == {
        "node_modules/a",
        "node_modules/b",
        "node_modules/c",
    }


@pytest.mark.parametrize("exited", [True, False])
def test_stop_hostile_child_kills_only_a_live_child(*, exited: bool) -> None:
    """Reap an already-exited marker without signalling it, and kill a live one.

    Which arm the startup-failure cases reach depended on whether the marker's exit status was
    collected before cleanup ran; this pins both with a child this test owns.

    Parameters:
        exited (bool): Whether the child exits on its own before cleanup.
    """
    program = "pass" if exited else "import time; time.sleep(60)"
    child = subprocess.Popen([sys.executable, "-c", program], stdout=subprocess.PIPE)
    try:
        if exited:
            child.wait(timeout=10)
        pc.stop_hostile_child(child)
        assert child.returncode == (0 if exited else -9)
        assert child.stdout is not None
        assert child.stdout.closed
    finally:
        # This test spawned `child`, so it may signal it; a failed assert must not leak the sleep.
        # `kill` is a no-op once the child is reaped.
        child.kill()
        child.wait(timeout=10)


@pytest.mark.parametrize(
    ("script", "message", "status", "expires"),
    [
        ("setInterval(() => {}, 1000)", "readiness timed out", -9, True),
        ("process.stdout.write('rea'); setInterval(() => {}, 1000)", "readiness timed out", -9, True),
        ("process.exit(7)", "exited before readiness", 7, False),
        (
            "process.title='ordinary'; console.log('ready'); setInterval(() => {}, 1000)",
            "does not expose its secret",
            -9,
            False,
        ),
    ],
)
def test_hostile_marker_startup_failure_reaps_actual_child(
    tmp_path: Path,
    sandbox: pc.Sandbox,
    monkeypatch: pytest.MonkeyPatch,
    script: str,
    message: str,
    *,
    status: int,
    expires: bool,
) -> None:
    """Every startup failure owns and reaps a real marker, including a partial readiness line.

    Only the cases whose subject is the readiness clock use the short `ready_timeout`. The others fail
    on a child event (exit, wrong name), so node boot time under load must not race a 0.5s deadline
    and turn that event into a timeout: they keep the production default as a hang guard only.

    Parameters:
        tmp_path (Path): Scratch project.
        sandbox (pc.Sandbox): Scrubbed real tools.
        monkeypatch (pytest.MonkeyPatch): Observe the real child without replacing its lifecycle.
        script (str): Failing child program.
        message (str): Expected startup failure.
        status (int): Exact reaped exit code, including SIGKILL as -9.
        expires (bool): Whether the case is expected to hit the short readiness deadline.
    """
    seen: list[subprocess.Popen[bytes]] = []
    wait_ready = pc.wait_hostile_ready

    def observe(child: subprocess.Popen[bytes], timeout: float) -> None:
        """Capture the exact child before running the actual bounded readiness wait."""
        seen.append(child)
        wait_ready(child, timeout)

    monkeypatch.setattr(pc, "wait_hostile_ready", observe)
    started = time.monotonic()
    limits = {"ready_timeout": 0.5} if expires else {}
    with pytest.raises(pc.ContractError, match=message), ExitStack() as stack:
        # Entering raises; had startup succeeded, the stack would still reap the child.
        stack.enter_context(
            pc.start_hostile_child(
                discovery_context(tmp_path, sandbox), tmp_path, "ab" * 16, script=script, **limits
            )
        )
    assert len(seen) == 1
    assert seen[0].returncode == status
    assert seen[0].stdout is not None
    assert seen[0].stdout.closed
    if expires:
        assert time.monotonic() - started < 4


@pytest.mark.parametrize("stage", ["startup", "completed-probe", "success"])
@pytest.mark.parametrize("cleanup_fails", [False, True])
def test_marker_supervision_preserves_failures_and_reaps(
    tmp_path: Path,
    sandbox: pc.Sandbox,
    monkeypatch: pytest.MonkeyPatch,
    stage: str,
    *,
    cleanup_fails: bool,
) -> None:
    """Startup and completed probes share cleanup, preserving both failures and the exact status.

    The injected cleanup failure runs the real stop first: every case reaps its actual child and
    closes its pipe before raising, so testing the timeout report cannot leave an orphan.

    Parameters:
        tmp_path (Path): Scratch project.
        sandbox (pc.Sandbox): Scrubbed real tools.
        monkeypatch (pytest.MonkeyPatch): Inject probe and post-reap cleanup failures.
        stage (str): Startup failure, completed failing probe, or successful probe.
        cleanup_fails (bool): Whether to raise a timeout after actually reaping.
    """
    ctx = discovery_context(tmp_path, sandbox)
    primary = pc.ContractError(f"injected {stage} failure")
    cleanup = subprocess.TimeoutExpired("marker cleanup", 2)
    after_probe = pc.ContractError("reached output validation after successful probe")
    seen: list[subprocess.Popen[bytes]] = []
    real_stop = pc.stop_hostile_child
    real_ready = pc.wait_hostile_ready

    def ready(child: subprocess.Popen[bytes], timeout: float) -> None:
        """Observe the real child and optionally fail startup after actual readiness."""
        real_ready(child, timeout)
        if stage == "startup":
            raise primary

    def stop(child: subprocess.Popen[bytes]) -> None:
        """Really reap first, then optionally report a cleanup timeout."""
        real_stop(child)
        seen.append(child)
        if cleanup_fails:
            raise cleanup

    def probe(*_args: object, **_kwargs: object) -> None:
        """Complete the scenario probe, either successfully or with the primary failure."""
        if stage == "completed-probe":
            raise primary

    def validated(*_args: object) -> None:
        """Stop after cleanup, before unrelated tool-record validation."""
        raise after_probe

    monkeypatch.setattr(pc, "wait_hostile_ready", ready)
    monkeypatch.setattr(pc, "stop_hostile_child", stop)
    monkeypatch.setattr(pc, "discover_child_with_installed_sampler", lambda *_args: None)
    monkeypatch.setattr(pc.Context, "provider_session", lambda *_args: nullcontext())
    monkeypatch.setattr(pc, "run_pi", probe)
    monkeypatch.setattr(pc, "require_clean_run", validated)
    if cleanup_fails and stage != "success":
        with pytest.raises(ExceptionGroup) as grouped:
            pc.exercise_resource_snapshot(ctx)
        assert grouped.value.exceptions == (primary, cleanup)
        assert grouped.value.__cause__ is primary
    else:
        expected = cleanup if cleanup_fails else after_probe if stage == "success" else primary
        with pytest.raises(type(expected)) as raised:
            pc.exercise_resource_snapshot(ctx)
        assert raised.value is expected
    assert len(seen) == 1
    assert seen[0].returncode == -9
    assert seen[0].stdout is not None
    assert seen[0].stdout.closed


@pytest.mark.parametrize(
    ("complete", "reasons", "found", "message", "probe_extra"),
    [
        (False, ["process-unreadable-or-changed"], True, None, {}),
        (True, [], False, "not in the complete scan", {}),
        (
            False,
            ["deadline", "pid-limit"],
            False,
            r"PARTIAL scan \(3/9 sampled, reasons \['deadline', 'pid-limit'\]\)",
            {},
        ),
        (False, ["process-collection-unavailable"], True, "sampler scan failed", {}),
        (True, [], True, "marker child named 'node-MainThread'", {"name": "node-MainThread"}),
        (True, [], True, "marker child named ''", {"name": ""}),
        (True, [], True, "expose the marker", {"leaked": True}),
        (True, [], True, "in-flight sample cancellation: resolved", {"cancelled": "resolved"}),
    ],
    ids=[
        "partial-but-found",
        "complete-miss",
        "truncated-miss",
        "unavailable",
        "comm-name",
        "invented-empty",
        "leak",
        "uncancelled",
    ],
)
def test_discovery_targets_the_known_child_and_names_a_partial_scan(
    monkeypatch: pytest.MonkeyPatch,
    sandbox: pc.Sandbox,
    tmp_path: Path,
    reasons: list[str],
    message: str | None,
    *,
    probe_extra: dict[str, Any],
    complete: bool,
    found: bool,
) -> None:
    """A partial scan that holds the child passes; a miss says whether the scan was truncated.

    The child must carry its kernel executable name (not comm, not `""`), the scan must hold no window
    of the secret, and the in-flight cancellation must reject.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Patches `run` for the probe and `ps`.
        sandbox (pc.Sandbox): Scrubbed environment.
        tmp_path (Path): Pytest temporary directory.
        reasons (list[str]): Coverage reasons the probe reports.
        message (str | None): Expected error pattern, or None for a pass.
        complete (bool): Coverage completeness the probe reports.
        found (bool): Whether the probe found the child.
        probe_extra (dict[str, Any]): Overrides for the child's name, `leaked` or `cancelled`.
    """
    ctx = discovery_context(tmp_path, sandbox)
    child, parent = 4242, os.getpid()
    name = probe_extra.get("name", min(pc.kernel_executable_names(sandbox.tools.node)))
    probe = {
        "resolved": str(ctx.installed.parents[2] / "node_modules" / SAMPLER / "dist" / "index.js"),
        "coverage": {"complete": complete, "enumerated": 9, "sampled": 3, "reasons": reasons},
        "found": [{"pid": child, "parentPid": parent, "name": name}] if found else [],
        "leaked": probe_extra.get("leaked", False),
        "cancelled": probe_extra.get("cancelled", "rejected"),
    }
    outputs = iter([json.dumps(probe), f"{parent}\n"])
    monkeypatch.setattr(pc, "run", lambda *_args, **_kwargs: type("Done", (), {"stdout": next(outputs)})())
    if message is None:
        pc.discover_child_with_installed_sampler(ctx, child, "0" * 32)
    else:
        with pytest.raises(pc.ContractError, match=message):
            pc.discover_child_with_installed_sampler(ctx, child, "0" * 32)


def test_stop_hostile_child_tolerates_a_child_without_a_pipe() -> None:
    """A child spawned without a stdout pipe is still reaped and nothing is closed."""
    with subprocess.Popen([sys.executable, "-c", "pass"]) as child:
        child.wait(timeout=10)
        pc.stop_hostile_child(child)
        assert child.returncode == 0
        assert child.stdout is None


def test_secret_windows_cover_every_twelve_char_fragment() -> None:
    """32 hex chars give 21 overlapping 12-char windows, each shorter than any kernel name field."""
    windows = pc.secret_windows("0123456789abcdef0123456789abcdef")
    assert len(windows) == 21
    assert windows[0] == "0123456789ab"
    assert windows[-1] == "456789abcdef"
    assert all(len(window) == 12 for window in windows)


@pytest.mark.parametrize(
    ("platform", "expected"),
    [("linux", {"a-very-long-node-binary-name"}), ("darwin", {"node", "a-very-long-node"})],
)
def test_kernel_executable_names_never_invent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, platform: str, expected: set[str]
) -> None:
    """Linux takes only the resolved exe basename; Darwin also the invoked one, truncated to 16 bytes.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        monkeypatch (pytest.MonkeyPatch): Platform seam.
        platform (str): Host platform.
        expected (set[str]): Acceptable names on that platform.
    """
    target = tmp_path / "a-very-long-node-binary-name"
    target.write_text("")
    link = tmp_path / "node"
    link.symlink_to(target)
    monkeypatch.setattr(pc, "host_platform", lambda: platform)
    assert pc.kernel_executable_names(link) == expected


def test_published_sampler_dist_rejects_malformed_metadata(
    monkeypatch: pytest.MonkeyPatch, sandbox: pc.Sandbox, tmp_path: Path
) -> None:
    """A response without a real integrity fails closed."""
    done = type("Done", (), {"stdout": json.dumps({"tarball": PUBLISHED.tarball, "integrity": "sha1-x"})})()
    monkeypatch.setattr(pc, "run", lambda *_args, **_kwargs: done)
    with pytest.raises(pc.ContractError, match="malformed"):
        pc.published_sampler_dist(sandbox, tmp_path)


def test_dev_tools_pins_the_published_sampler_exactly() -> None:
    """The only sibling allowance is an exact published library version, never a range or link."""
    assert dict(DEV_TOOLS.runtime_dependencies) == {SAMPLER: PIN}
    assert pc.RESOURCE_SAMPLER_CONTRACT.library
    assert dict(pc.SHARED_LIBRARIES) == {SAMPLER: PIN}
    manifest = json.loads((pc.REPO_ROOT / "packages" / "dev-tools" / "package.json").read_text())
    assert manifest["dependencies"] == dict(DEV_TOOLS.runtime_dependencies)


@pytest.mark.parametrize(
    ("specifier", "dependencies", "path", "library", "allowed"),
    [
        ("@nredd/pi-resource-sampler", ["@nredd/pi-resource-sampler"], "src/a.ts", False, True),
        ("@nredd/pi-resource-sampler", [], "src/a.ts", False, False),
        (
            "@nredd/pi-resource-sampler/dist/collect.js",
            ["@nredd/pi-resource-sampler"],
            "src/a.ts",
            False,
            False,
        ),
        ("@nredd/pi-session-kit", ["@nredd/pi-session-kit"], "src/a.ts", False, False),
        ("@nredd/pi-resource-sampler", ["@nredd/pi-resource-sampler"], "dist/index.js", True, False),
        ("@nredd/pi-resource-sampler", ["@nredd/pi-resource-sampler"], pc.STATS_ARTIFACT, False, False),
    ],
    ids=["declared-library", "undeclared", "deep-import", "declared-plugin", "from-library", "standalone"],
)
def test_sibling_library_import_needs_an_exact_declared_dependency(
    specifier: str, dependencies: list[str], path: str, *, library: bool, allowed: bool
) -> None:
    """Only a plugin source file may import a published sibling library it declares.

    Parameters:
        specifier (str): Imported module.
        dependencies (list[str]): Declared runtime dependency names.
        path (str): Importing packed file.
        library (bool): Audit the file as part of a library contract.
        allowed (bool): Whether the import is acceptable.
    """
    found = pc.FileImports(specifiers=[specifier], diagnostics=[])
    problems = pc.classify_imports(
        path, found, [path], dependencies, frozenset({pc.STATS_ARTIFACT}), library=library
    )
    assert (problems == []) is allowed, problems


def test_audit_imports_ignores_import_text_in_comments_and_strings() -> None:
    """Text that merely looks like an import is not one."""
    source = (
        '// import x from "@nredd/pi-session-kit";\n'
        '/* require("@nredd/pi-session-kit") */\n'
        "const s = `import('@nredd/pi-session-kit')`;\n"
        'import { ok } from "node:fs";\n'
    )
    assert pc.audit_imports("src/a.ts", source, ["src/a.ts"]) == []


def test_audit_imports_rejects_computed_import_equals() -> None:
    """`import x = require(<expression>)` is not valid syntax, so it is rejected as a syntax error."""
    problems = pc.audit_imports("src/a.ts", 'import x = require("a" + b);', ["src/a.ts"])
    assert any("syntax error" in p for p in problems), problems


def test_audit_imports_reports_syntax_errors() -> None:
    """A file that does not parse cannot be trusted to list every import."""
    problems = pc.audit_imports("src/a.ts", 'import "node:fs";\nconst = ;\n', ["src/a.ts"])
    assert any(p.startswith("src/a.ts:2:") and "syntax error" in p for p in problems), problems


@pytest.mark.parametrize(
    ("path", "source", "needle"),
    [
        ("src/a.ts", 'import x from "@nredd/pi-session-kit";', "sibling plugin"),
        ("src/a.ts", 'import x from "left-pad";', "neither a Node builtin nor a host module"),
        ("src/a.ts", 'import x from "fs";', "neither a Node builtin nor a host module"),
        ("src/a.ts", 'import x from "../../outside.ts";', "leaves the package"),
        ("src/a.ts", 'import x from "./missing.ts";', "leaves the package or is missing"),
        ("dist/cli.mjs", 'import x from "typebox";', "standalone artifact"),
        ("dist/cli.mjs", 'import x from "../src/b.ts";', "standalone artifact"),
        ("dist/cli.mjs", 'import x from "./cli.mjs";', "standalone artifact"),
        ("dist/cli.mjs", 'export * from "../src/b.ts";', "standalone artifact"),
    ],
)
def test_audit_imports_rejects(path: str, source: str, needle: str) -> None:
    """Sibling, third-party, escaping, and non-standalone imports are all violations.

    Parameters:
        path (str): Packed file path.
        source (str): File text.
        needle (str): Substring the violation must contain.
    """
    problems = pc.audit_imports(
        path,
        source,
        ["src/a.ts", "src/b.ts", "dist/cli.mjs"],
        standalone_artifacts=("dist/cli.mjs",),
    )
    assert len(problems) == 1
    assert needle in problems[0]


def test_audit_imports_accepts_host_builtin_and_js_to_ts() -> None:
    """Host modules (including subpaths), builtins, and `.js` specifiers resolving to `.ts` pass."""
    source = (
        'import { Type } from "typebox";\n'
        'import { x } from "@earendil-works/pi-coding-agent/hooks";\n'
        'import { spawn } from "node:child_process";\n'
        'import { y } from "./b.js";\n'
    )
    assert pc.audit_imports("src/a.ts", source, ["src/a.ts", "src/b.ts"]) == []


def test_audit_files_flags_leaks_and_gaps() -> None:
    """Fixtures, tests, dev config and missing required files are all reported."""
    files = ["README.md", "package.json", "src/index.ts", "test/a.test.ts", "biome.json", "src/x.test.snap"]
    problems = pc.audit_files(DEV_TOOLS, files)
    assert "missing required file 'LICENSE'" in problems
    assert "unexpected file 'test/a.test.ts'" in problems
    assert "unexpected file 'biome.json'" in problems
    assert "unexpected file 'src/x.test.snap'" in problems


def test_session_kit_readme_is_required_and_links_only_packed_files() -> None:
    """The README carries the folded reference, so it is required; any in-package link must be packed."""
    contract = next(c for c in pc.CONTRACTS if c.name == "@nredd/pi-session-kit")
    root = pc.REPO_ROOT / "packages" / contract.directory
    targets = re.findall(r"\]\(([^)\s]+)\)", (root / "README.md").read_text())
    links = {t.split("#")[0].removeprefix("./") for t in targets if not re.match(r"[a-z]+:|#", t)}
    allowlist = json.loads((root / "package.json").read_text())["files"]
    assert all((root / link).is_file() for link in links), links
    assert links <= set(contract.required), links
    packable = {link for link in links if any(link == e or link.startswith(f"{e}/") for e in allowlist)}
    assert links == packable
    packed = [name for name in contract.packed_files if name != "README.md"]
    assert pc.audit_files(contract, packed) == [
        "missing required file 'README.md'",
        "packed file 'README.md' required by the '@nredd/pi-session-kit' contract is missing",
    ]


def test_audit_license(tmp_path: Path) -> None:
    """Missing and divergent licenses fail; the identical one passes.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    good = make_tarball(tmp_path / "good.tgz", {"LICENSE": ROOT_LICENSE})
    changed = make_tarball(tmp_path / "changed.tgz", {"LICENSE": ROOT_LICENSE + b"x"})
    absent = make_tarball(tmp_path / "absent.tgz", {"package.json": b"{}"})
    assert pc.audit_license(good, ROOT_LICENSE) == []
    assert "differs" in pc.audit_license(changed, ROOT_LICENSE)[0]
    assert "no 'LICENSE'" in pc.audit_license(absent, ROOT_LICENSE)[0]


def good_manifest() -> dict[str, object]:
    """A manifest satisfying every `dev-tools` rule.

    Returns:
        dict[str, object]: Parsed manifest.
    """
    return {
        "name": "@nredd/pi-dev-tools",
        "publishConfig": {"access": "public"},
        "license": "MIT",
        "dependencies": dict(DEV_TOOLS.runtime_dependencies),
        "peerDependencies": {"@earendil-works/pi-coding-agent": "*", "typebox": "*"},
        "pi": {"extensions": ["./src/index.ts"]},
    }


def test_audit_manifest_rejects_missing_publish_config() -> None:
    """A manifest with no `publishConfig` at all is not publishable."""
    manifest = good_manifest()
    del manifest["publishConfig"]
    problems = pc.audit_manifest(DEV_TOOLS, manifest, ["src/index.ts"])
    assert any("`publishConfig.access` must be `public`" in problem for problem in problems), problems


def test_audit_manifest_accepts_good() -> None:
    """The reference manifest has no findings."""
    assert pc.audit_manifest(DEV_TOOLS, good_manifest(), ["src/index.ts"]) == []


@pytest.mark.parametrize(
    ("mutation", "needle"),
    [
        ({"private": True}, "`private` must be absent or `false`"),
        ({"publishConfig": {"access": "restricted"}}, "`publishConfig.access` must be `public`"),
        ({"publishConfig": {}}, "`publishConfig.access` must be `public`"),
        ({"license": "ISC"}, "`license`"),
        ({"dependencies": {"typebox": "1.0.0"}}, "not a declared runtime dependency"),
        ({"dependencies": {SAMPLER: f"^{PIN}"}}, f"must use the range '{PIN}'"),
        ({"dependencies": {SAMPLER: "workspace:*"}}, f"must use the range '{PIN}'"),
        ({"dependencies": {SAMPLER: "file:../resource-sampler"}}, f"must use the range '{PIN}'"),
        ({"dependencies": {}}, "declared runtime dependency '@nredd/pi-resource-sampler' is missing"),
        ({"optionalDependencies": {"@nredd/pi-session-kit": "*"}}, "`optionalDependencies`"),
        ({"peerDependencies": {"@nredd/pi-session-kit": "*"}}, "not a host module"),
        ({"peerDependencies": {"typebox": ">=1"}}, "must use the range '*'"),
        ({"pi": {"extensions": []}}, "`pi.extensions` is empty"),
        ({"pi": {"extensions": ["./src/missing.ts"]}}, "not in the tarball"),
        ({"name": "@nredd/other"}, "expected '@nredd/pi-dev-tools'"),
    ],
)
def test_audit_manifest_rejects(mutation: dict[str, object], needle: str) -> None:
    """Each independence or publication-safety rule is enforced.

    Parameters:
        mutation (dict[str, object]): Fields overriding the good manifest.
        needle (str): Substring a violation must contain.
    """
    problems = pc.audit_manifest(DEV_TOOLS, good_manifest() | mutation, ["src/index.ts"])
    assert any(needle in problem for problem in problems), problems


def test_every_contract_uses_the_common_shared_library_pin() -> None:
    """No consumer of a shared library (dev-tools today, session-kit `/mon` next) may drift from its pin."""
    assert {contract.name: pc.shared_library_pin_problems(contract) for contract in pc.CONTRACTS} == {
        contract.name: [] for contract in pc.CONTRACTS
    }


def test_audit_manifest_rejects_a_consumer_at_another_exact_sampler_version() -> None:
    """A contract and manifest that agree on a different exact version are still refused."""
    drifted = dataclasses.replace(DEV_TOOLS, runtime_dependencies=((SAMPLER, OTHER_PIN),))
    manifest = good_manifest() | {"dependencies": {SAMPLER: OTHER_PIN}}
    assert pc.audit_manifest(drifted, manifest, ["src/index.ts"]) == [
        f"'{DEV_TOOLS.name}' declares shared library '{SAMPLER}' at '{OTHER_PIN}', not the common pin '{PIN}'"
    ]


def test_audit_manifest_accepts_false_private() -> None:
    """An explicit false `private` value remains publishable."""
    assert pc.audit_manifest(DEV_TOOLS, good_manifest() | {"private": False}, ["src/index.ts"]) == []


@pytest.mark.parametrize(
    ("mutation", "field"),
    [
        ({"peerDependencies": []}, "peerDependencies"),
        ({"peerDependencies": "typebox"}, "peerDependencies"),
        ({"peerDependencies": {"typebox": 1}}, "peerDependencies.typebox"),
        ({"peerDependencies": None}, "peerDependencies"),
        ({"pi": None}, "pi"),
        ({"pi": "src/index.ts"}, "pi"),
        ({"pi": []}, "pi"),
        ({"pi": {"extensions": "./src/index.ts"}}, "pi.extensions"),
        ({"pi": {"extensions": [1]}}, "pi.extensions.0"),
        ({"pi": {"extensions": None}}, "pi.extensions"),
        ({"dependencies": []}, "dependencies"),
        ({"optionalDependencies": "x"}, "optionalDependencies"),
        ({"bundledDependencies": "yes"}, "bundledDependencies.list[str]"),
        ({"bundleDependencies": {"a": 1}}, "bundleDependencies.list[str]"),
        ({"private": "true"}, "private"),
        ({"private": None}, "private"),
        ({"publishConfig": "public"}, "publishConfig"),
        ({"publishConfig": {"access": True}}, "publishConfig.access"),
        ({"license": 1}, "license"),
        ({"name": 5}, "name"),
    ],
)
def test_audit_manifest_rejects_malformed_fields(mutation: dict[str, object], field: str) -> None:
    """A malformed audited field is a clear diagnostic, never a silent pass or a crash.

    Parameters:
        mutation (dict[str, object]): Malformed fields overriding the good manifest.
        field (str): Dotted field path the diagnostic must name.
    """
    problems = pc.audit_manifest(DEV_TOOLS, good_manifest() | mutation, ["src/index.ts"])
    assert any(f"`{field}`" in problem and "malformed" in problem for problem in problems), problems


@pytest.mark.parametrize("manifest", [[], "x", None, 3])
def test_audit_manifest_rejects_non_object(manifest: Any) -> None:
    """A manifest that is not a JSON object is reported, not crashed on.

    `audit_tarball` hands over untyped `json.loads` output, so the declared mapping is not enforced there.

    Parameters:
        manifest (Any): Non-object JSON value, as `json.loads` returns it.
    """
    problems = pc.audit_manifest(DEV_TOOLS, manifest, ["src/index.ts"])
    assert any("malformed" in problem for problem in problems), problems


def test_audit_manifest_ignores_unaudited_npm_metadata() -> None:
    """Unknown or unaudited npm fields of any shape are explicitly ignored."""
    extra = {"scripts": 1, "keywords": "x", "files": {"a": 1}, "repository": [], "x-custom": None}
    assert pc.audit_manifest(DEV_TOOLS, good_manifest() | extra, ["src/index.ts"]) == []
    assert pc.audit_manifest(DEV_TOOLS, good_manifest() | {"bundledDependencies": []}, ["src/index.ts"]) == []
    assert any(
        "bundledDependencies" in p
        for p in pc.audit_manifest(
            DEV_TOOLS, good_manifest() | {"bundledDependencies": True}, ["src/index.ts"]
        )
    )


def test_audit_tarball_reports_unparseable_manifest(tmp_path: Path) -> None:
    """Invalid JSON in the packed manifest is a violation, not a traceback.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    tarball = make_tarball(tmp_path / "bad.tgz", {"LICENSE": ROOT_LICENSE, "package.json": b"{nope"})
    artifact = pc.PackedArtifact(
        DEV_TOOLS, tarball, "1.0.0", "sha512-x", "0" * 40, 1, ("LICENSE", "package.json")
    )
    problems = pc.audit_tarball(artifact, ROOT_LICENSE)
    assert any("`package.json` is not valid JSON" in problem for problem in problems), problems


@pytest.mark.parametrize(
    "contract",
    [*pc.CONTRACTS, pc.PRESET_CONTRACT, pc.COMPUTER_USE_CONTRACT, pc.SUBAGENTS_CONTRACT],
    ids=lambda c: c.directory,
)
def test_real_workspace_tarballs_pass_audit(
    contract: pc.PackageContract, tmp_path: Path, sandbox: pc.Sandbox
) -> None:
    """The real `npm pack` output of every workspace package satisfies the static audit.

    Parameters:
        contract (pc.PackageContract): Package to pack.
        tmp_path (Path): Pytest temporary directory.
        sandbox (pc.Sandbox): Scrubbed environment.
    """
    artifact = pc.pack(contract, tmp_path, sandbox)
    assert pc.audit_tarball(artifact, ROOT_LICENSE) == []
    assert (
        artifact.version
        == json.loads((pc.REPO_ROOT / "packages" / contract.directory / "package.json").read_text())[
            "version"
        ]
    )
    assert artifact.integrity.startswith("sha512-")


def test_router_contract_requires_only_the_reset_schema_not_private_state() -> None:
    """Require the shipped schema without admitting private operational records.

    Parameters:
        None.
    Returns:
        None: The schema is required and private journal records remain forbidden.
    Raises:
        AssertionError: The contract omits the schema or permits private state.
    """
    contract = next(c for c in pc.CONTRACTS if c.directory == "subscription-router")
    schema = "schemas/codex-reset-journal.schema.json"
    assert schema in contract.required
    assert any(pattern.fullmatch(schema) for pattern in contract.allowed)
    for private_record in ("schemas/attempt-1.json", "schemas/private-state.schema.json"):
        assert not any(pattern.fullmatch(private_record) for pattern in contract.allowed)


def test_router_contract_requires_the_cheap_profile() -> None:
    """Require the published cheap example without broadly allowing JSON files.

    Parameters:
        None.

    Returns:
        None: The profile is required and unrelated JSON files remain forbidden.

    Raises:
        AssertionError: The contract omits the profile or permits unrelated JSON files.
    """
    contract = next(c for c in pc.CONTRACTS if c.directory == "subscription-router")
    example = "examples/subscription-router.json"
    assert example in contract.required
    assert any(pattern.fullmatch(example) for pattern in contract.allowed)
    assert not any(pattern.fullmatch("examples/secrets.json") for pattern in contract.allowed)


def test_pack_without_allowlist_is_rejected(tmp_path: Path, sandbox: pc.Sandbox) -> None:
    """The original leak: no `files` allowlist and no license ships tests and dev config.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        sandbox (pc.Sandbox): Scrubbed environment.
    """
    source = tmp_path / "dev-tools"
    shutil.copytree(
        pc.REPO_ROOT / "packages" / "dev-tools",
        source,
        ignore=shutil.ignore_patterns("node_modules", "LICENSE"),
    )
    manifest = json.loads((source / "package.json").read_text())
    del manifest["files"]
    (source / "package.json").write_text(json.dumps(manifest))
    (tmp_path / "out").mkdir()
    artifact = pc.pack(DEV_TOOLS, tmp_path / "out", sandbox, source)
    problems = pc.audit_tarball(artifact, ROOT_LICENSE)
    assert "missing required file 'LICENSE'" in problems
    assert any("unexpected file 'tests/" in p for p in problems)
    assert "unexpected file 'tsconfig.json'" in problems


def _build_fixture(tmp_path: Path, build: str) -> Path:
    """Copy `dev-tools` and give it a `build` script, as a package with gitignored `dist/` has.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        build (str): Shell command for the `build` script.

    Returns:
        Path: The copied package directory.
    """
    source = tmp_path / "dev-tools"
    shutil.copytree(
        pc.REPO_ROOT / "packages" / "dev-tools", source, ignore=shutil.ignore_patterns("node_modules")
    )
    manifest = json.loads((source / "package.json").read_text())
    manifest["files"] = [*manifest["files"], "dist"]
    manifest["scripts"] = {**manifest.get("scripts", {}), "build": build}
    (source / "package.json").write_text(json.dumps(manifest))
    (tmp_path / "out").mkdir()
    return source


def test_pack_rejects_omitted_source_before_build(tmp_path: Path, sandbox: pc.Sandbox) -> None:
    """Reject an existing contracted source before invoking an expensive or failing build.

    Parameters:
        tmp_path (Path): Disposable package parent.
        sandbox (pc.Sandbox): Scrubbed npm environment.

    Returns:
        None: The canonical payload diagnostic wins over the build failure.
    """
    source = _build_fixture(tmp_path, 'node -e "process.exit(97)"')
    manifest = json.loads((source / "package.json").read_text())
    manifest["files"].append("!src/index.ts")
    (source / "package.json").write_text(json.dumps(manifest))
    with pytest.raises(pc.ContractError, match=r"missing required file 'src/index\.ts'") as failure:
        pc.pack(DEV_TOOLS, tmp_path / "out", sandbox, source)
    assert "Packed files" in str(failure.value)
    assert not list((tmp_path / "out").iterdir())


def test_pack_builds_before_packing(tmp_path: Path, sandbox: pc.Sandbox) -> None:
    """`--ignore-scripts` skips `prepack`, so `pack` itself must build the gitignored `dist/`.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        sandbox (pc.Sandbox): Scrubbed environment.
    """
    source = _build_fixture(
        tmp_path,
        "node -e \"require('fs').mkdirSync('dist');require('fs').writeFileSync('dist/index.ts','x')\"",
    )
    assert not (source / "dist").exists()
    artifact = pc.pack(DEV_TOOLS, tmp_path / "out", sandbox, source)
    assert "dist/index.ts" in artifact.files


def test_pack_rebuilds_after_imported_source_is_deleted(tmp_path: Path, sandbox: pc.Sandbox) -> None:
    """Deleting an imported source must fail the next pack, not ship its old bundle.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        sandbox (pc.Sandbox): Scrubbed environment.
    """
    source = _build_fixture(
        tmp_path,
        "node -e \"const value=require('./src/imported.cjs');require('fs').mkdirSync('dist');"
        "require('fs').writeFileSync('dist/index.ts',value)\"",
    )
    imported = source / "src" / "imported.cjs"
    imported.write_text("module.exports = 'export const value = 1;';\n")
    pc.pack(DEV_TOOLS, tmp_path / "out", sandbox, source)
    (source / "dist" / "obsolete.js").write_text("stale")
    artifact = pc.pack(DEV_TOOLS, tmp_path / "out", sandbox, source)
    assert "dist/obsolete.js" not in artifact.files
    imported.unlink()
    with pytest.raises(pc.ContractError):
        pc.pack(DEV_TOOLS, tmp_path / "out", sandbox, source)


def test_pack_fails_when_the_build_fails(tmp_path: Path, sandbox: pc.Sandbox) -> None:
    """A failed build must stop the pack rather than ship a package without its entry.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        sandbox (pc.Sandbox): Scrubbed environment.
    """
    source = _build_fixture(tmp_path, 'node -e "process.exit(3)"')
    with pytest.raises(pc.ContractError):
        pc.pack(DEV_TOOLS, tmp_path / "out", sandbox, source)
    assert not list((tmp_path / "out").iterdir())


def test_install_alone_has_no_host_copy(tmp_path: Path, sandbox: pc.Sandbox) -> None:
    """A real tarball installs by itself: no host module, no lockfile extras.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        sandbox (pc.Sandbox): Scrubbed environment.
    """
    artifact = pc.pack(DEV_TOOLS, tmp_path, sandbox)
    installed = pc.install_alone(artifact, sandbox, tmp_path / "project")
    assert (installed / "src" / "index.ts").is_file()
    assert not (tmp_path / "project" / "node_modules" / "@earendil-works").exists()
    assert not (tmp_path / "project" / "node_modules" / "typebox").exists()


def test_install_alone_rejects_extra_lockfile_package(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Dependency-free packages reject any extra install closure member.

    Parameters:
        tmp_path (Path): Temporary installation root.
        monkeypatch (pytest.MonkeyPatch): Subprocess substitution.
    """
    artifact = pc.PackedArtifact(DEV_TOOLS, tmp_path / "package.tgz", "1.0.0", "sha512-x", "0" * 40, 1, ())

    def fake_run(_cmd: list[object], *, cwd: Path, **_kwargs: object) -> None:
        """Write an install with an unrelated package.

        Parameters:
            _cmd (list[object]): Ignored subprocess command.
            cwd (Path): Consumer project root.
            **_kwargs (object): Ignored subprocess keyword arguments.
        """
        for name in ("@nredd/pi-dev-tools", "left-pad"):
            (cwd / "node_modules" / name).mkdir(parents=True, exist_ok=True)
        (cwd / "package-lock.json").write_text(
            json.dumps(
                {
                    "packages": {
                        "": {},
                        "node_modules/@nredd/pi-dev-tools": {"dependencies": {"left-pad": "1.0.0"}},
                        "node_modules/left-pad": {},
                    }
                }
            )
        )

    monkeypatch.setattr(pc, "run", fake_run)
    with pytest.raises(pc.ContractError, match="dependencies differ"):
        pc.install_alone(artifact, pc.Sandbox(tmp_path / "sandbox", pc.locate_tools()), tmp_path / "project")


def test_parse_events() -> None:
    """Strict JSONL framing: blank lines skipped, junk and non-objects rejected."""
    assert pc.parse_events('{"a": 1}\n\n{"b": 2}\n') == ({"a": 1}, {"b": 2})
    with pytest.raises(pc.ContractError, match="Non-JSON"):
        pc.parse_events("not json\n")
    with pytest.raises(pc.ContractError, match="Non-object"):
        pc.parse_events("[1]\n")


def test_pirun_helpers() -> None:
    """Tool results and assistant messages are extracted from event streams."""
    events = (
        {
            "type": "tool_execution_end",
            "toolName": "t",
            "result": {"content": [{"type": "text", "text": "hi"}]},
        },
        {"type": "tool_execution_end", "toolName": "u", "result": {"content": []}},
        {"type": "message_end", "message": {"role": "assistant", "model": "m"}},
        {"type": "message_end", "message": {"role": "user"}},
    )
    result = pc.PiRun(0, events, "", "")
    assert [pc.tool_text(r) for r in result.tool_results("t")] == ["hi"]
    assert result.assistant_messages() == [{"role": "assistant", "model": "m"}]


def test_require_tools_flags_missing_and_sibling() -> None:
    """The package's own tools must be declared and a sibling's must not be."""
    result = pc.PiRun(0, (), "", "")
    siblings = tuple(c for c in pc.CONTRACTS if c is not DEV_TOOLS)
    pc.require_tools(
        result, DEV_TOOLS, siblings, [fp.RecordedRequest("m", ("system",), ("read", "git_status"))]
    )
    with pytest.raises(pc.ContractError, match="declared"):
        pc.require_tools(result, DEV_TOOLS, siblings, [fp.RecordedRequest("m", ("system",), ("read",))])
    with pytest.raises(pc.ContractError, match="sibling tools"):
        pc.require_tools(
            result,
            DEV_TOOLS,
            siblings,
            [fp.RecordedRequest("m", ("system",), ("git_status", "monitor_start"))],
        )
    with pytest.raises(pc.ContractError, match="no request"):
        pc.require_tools(result, DEV_TOOLS, siblings, [])


def post(url: str, body: Mapping[str, object], path: str = "/chat/completions") -> str:
    """POST JSON to the provider and return the SSE body.

    Parameters:
        url (str): Provider base URL.
        body (dict[str, object]): Chat-completions request.
        path (str): Path under the base URL.

    Returns:
        str: Decoded response.
    """
    request = urllib.request.Request(
        f"{url}{path}",
        data=json.dumps(body).encode(),
        headers={"content-type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return response.read().decode()


def test_faux_provider_replays_script_and_records_requests() -> None:
    """Turns are chosen by assistant-message count; the last repeats; requests are recorded."""
    tool = {"type": "function", "function": {"name": "git_status"}}
    with fp.FauxProvider([fp.ToolStep("git_status", {"a": 1}), fp.TextStep("done")]) as provider:
        first = post(provider.base_url, {"model": "m", "messages": [{"role": "user"}], "tools": [tool]})
        second = post(
            provider.base_url,
            {
                "model": "m",
                "messages": [{"role": "user"}, {"role": "assistant"}, {"role": "tool"}],
                "tools": [tool],
            },
        )
        third = post(provider.base_url, {"model": "m", "messages": [{"role": "assistant"}] * 5})
    assert '"name": "git_status"' in first
    assert '\\"a\\": 1' in first
    assert '"finish_reason": "tool_calls"' in first
    assert '"content": "done"' in second
    assert second.endswith("data: [DONE]\n\n")
    assert '"content": "done"' in third
    assert [r.model for r in provider.requests] == ["m", "m", "m"]
    assert provider.requests[0].tools == ("git_status",)
    assert provider.requests[1].roles == ("user", "assistant", "tool")


def test_faux_provider_streams_a_scripted_error_step() -> None:
    """An `ErrorStep` turn streams one provider error frame, then `[DONE]`."""
    with fp.FauxProvider([fp.ErrorStep("quota exhausted")]) as provider:
        body = post(provider.base_url, {"model": "m", "messages": [{"role": "user"}]})
    frames = [line.removeprefix("data: ") for line in body.split("\n\n") if line]
    assert frames[-1] == "[DONE]"
    assert json.loads(frames[0]) == {
        "error": {"message": "quota exhausted", "type": "insufficient_quota", "code": "insufficient_quota"}
    }


def test_faux_provider_error_step_carries_its_code() -> None:
    """The error frame's `type` and `code` come from the step, so a retryable error can be scripted."""
    with fp.FauxProvider([fp.ErrorStep("429 slow down", code="rate_limit_exceeded")]) as provider:
        body = post(provider.base_url, {"model": "m", "messages": [{"role": "user"}]})
    error = json.loads(body.split("\n\n")[0].removeprefix("data: "))["error"]
    assert error == {"message": "429 slow down", "type": "rate_limit_exceeded", "code": "rate_limit_exceeded"}


def test_faux_provider_bounded_error_step_fails_then_hands_over() -> None:
    """`failures=2` fails the first two requests answered by the step, then answers the next step.

    Pi omits a failed attempt from the retry's history, so the retries carry no assistant message and
    only a served-count can tell them from the first request.
    """
    request = {"model": "m", "messages": [{"role": "user"}]}
    with fp.FauxProvider([fp.ErrorStep("e", failures=2), fp.TextStep("ok")]) as provider:
        bodies = [post(provider.base_url, request) for _ in range(4)]
    assert ['"error"' in body for body in bodies] == [True, True, False, False]
    assert '"content": "ok"' in bodies[2]


def test_faux_provider_counts_bounded_failures_per_route() -> None:
    """Two routes with the same step index keep separate failure budgets."""
    routes = [fp.Route("MARK", [fp.ErrorStep("e", failures=1), fp.TextStep("routed")])]
    with fp.FauxProvider([fp.ErrorStep("d", failures=1), fp.TextStep("default")], routes) as provider:
        plain = {"model": "m", "messages": [{"role": "user", "content": "x"}]}
        marked = {"model": "m", "messages": [{"role": "user", "content": "MARK"}]}
        bodies = [post(provider.base_url, body) for body in (plain, marked, plain, marked)]
    assert ['"error"' in body for body in bodies] == [True, True, False, False]


def poll_request(*results: str) -> dict[str, object]:
    """Build a conversation in which each assistant call was answered by the next tool result.

    Parameters:
        *results (str): Tool result text per prior assistant turn.

    Returns:
        dict[str, object]: Chat-completions request body.
    """
    messages: list[dict[str, str]] = [{"role": "user", "content": "go"}]
    for index, result in enumerate(results):
        messages += [{"role": "assistant", "content": f"call {index}"}, {"role": "tool", "content": result}]
    return {"model": "m", "messages": messages}


def test_faux_provider_poll_step_repeats_until_the_result_shows_its_text() -> None:
    """A `PollStep` is re-issued while its result lacks `until`, then the script moves on."""
    poll = fp.PollStep("read", {"id": "x"}, until="ready", interval_s=0.0, max_polls=5)
    with fp.FauxProvider([fp.ToolStep("start"), poll, fp.TextStep("done")]) as provider:
        answers = [
            post(provider.base_url, poll_request(*results))
            for results in [
                (),
                ("started",),
                ("started", "empty"),
                ("started", "empty", "empty"),
                ("started", "empty", "line ready"),
            ]
        ]
    names = ['"name": "start"', '"name": "read"', '"name": "read"', '"name": "read"', '"content": "done"']
    assert [name in answer for name, answer in zip(names, answers, strict=True)] == [True] * 5
    ids = [re.search(r'"id": "(call_\d+)"', answer) for answer in answers[:4]]
    assert [m.group(1) for m in ids if m] == ["call_0", "call_1", "call_2", "call_3"]


def test_faux_provider_poll_step_gives_up_after_its_bound() -> None:
    """After `max_polls` unsatisfied calls the next step answers, so a caller's check fails, not hangs."""
    poll = fp.PollStep("read", until="never", interval_s=0.0, max_polls=2)
    with fp.FauxProvider([poll, fp.TextStep("gave up")]) as provider:
        again = post(provider.base_url, poll_request("empty"))
        over = post(provider.base_url, poll_request("empty", "empty"))
    assert '"name": "read"' in again
    assert '"content": "gave up"' in over


def test_faux_provider_poll_step_waits_between_repeats_not_before_the_first(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Only a repeated call sleeps, for the step's interval."""
    slept: list[float] = []
    monkeypatch.setattr(fp.time, "sleep", slept.append)
    poll = fp.PollStep("read", until="ready", interval_s=0.25)
    with fp.FauxProvider([poll, fp.TextStep("done")]) as provider:
        post(provider.base_url, poll_request())
        assert slept == []
        post(provider.base_url, poll_request("empty"))
    assert slept == [0.25]


@pytest.mark.parametrize(
    ("build", "message"),
    [
        (lambda: fp.PollStep("read", until=""), "`until` must not be empty"),
        (lambda: fp.PollStep("read", until="x", interval_s=-1), "`interval_s` must be >= 0"),
        (lambda: fp.PollStep("read", until="x", max_polls=0), "`max_polls` >= 1"),
        (lambda: fp.ErrorStep("e", failures=0), "`failures` must be at least 1"),
        (lambda: fp.FauxProvider([fp.PollStep("read", until="x")]), "must not end with a `PollStep`"),
        (
            lambda: fp.FauxProvider([fp.ErrorStep("e", failures=1)]),
            "`failures` must be the second-to-last step",
        ),
        (
            lambda: fp.Route("M", [fp.ErrorStep("e", failures=1), fp.TextStep("a"), fp.TextStep("b")]),
            "`failures` must be the second-to-last step",
        ),
    ],
    ids=["no-until", "negative-interval", "no-polls", "no-failures", "final-poll", "final-bounded", "route"],
)
def test_faux_provider_rejects_unfollowable_steps(build: Callable[[], object], message: str) -> None:
    """Steps whose hand-over the turn indexing could not follow are caller bugs."""
    with pytest.raises(ValueError, match=message):
        build()


def test_faux_provider_rejects_empty_script_and_unknown_path() -> None:
    """An empty script is a caller bug; other paths 404."""
    with pytest.raises(ValueError, match="at least one step"):
        fp.FauxProvider([])
    with fp.FauxProvider([fp.TextStep("x")]) as provider, pytest.raises(urllib.error.HTTPError) as info:
        post(provider.base_url, {}, "/nope")
    assert info.value.code == 404


def test_models_json_registers_provider() -> None:
    """The rendered `models.json` carries a dummy key and the requested models."""
    document = json.loads(fp.models_json("http://127.0.0.1:1/v1", "local", ["m", "n"]))
    provider = document["providers"]["local"]
    assert provider["api"] == "openai-completions"
    assert provider["apiKey"] == fp.PROVIDER_API_KEY
    assert [m["id"] for m in provider["models"]] == ["m", "n"]


def test_main_keeps_the_work_dir_and_skips_an_absent_report(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """`--keep` leaves the scratch directory, and without `--report` the evidence only goes to stdout.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        monkeypatch (pytest.MonkeyPatch): Replaces the gates with doubles.
        capsys (pytest.CaptureFixture[str]): Captured stdout.
    """
    monkeypatch.setattr(pc, "run_audit_gate", lambda _work, _contract: {"name": "@nredd/pi-preset"})
    report = pc.validate_report(good_report())
    monkeypatch.setattr(pc, "run_gate", lambda *_args: report)
    audit_work = tmp_path / "audit"
    gate_work = tmp_path / "gate"
    assert pc.main(["--audit-preset", "--keep", "--work-dir", str(audit_work)]) == 0
    assert json.loads(capsys.readouterr().out) == {"name": "@nredd/pi-preset"}
    assert audit_work.is_dir()
    assert pc.main(["--keep", "--work-dir", str(gate_work)]) == 0
    assert capsys.readouterr().out == pc.serialize_report(report)
    assert gate_work.is_dir()


def test_main_refuses_nonempty_work_dir(tmp_path: Path) -> None:
    """A reused scratch directory is a usage error, reported before any work.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    (tmp_path / "stale").write_text("x")
    assert pc.main(["--work-dir", str(tmp_path)]) == 2


INTEGRITY = "sha512-" + "A" * 86 + "=="


PINNED = {
    "package": pc.STOCK_PI_PACKAGE,
    "version": pc.STOCK_PI_VERSION,
    "integrity": pc.STOCK_PI_INTEGRITY,
}
GOOD_ENTRY: dict[str, object] = {
    "version": "0.3.0",
    "tarball": "nredd-pi-dev-tools-0.3.0.tgz",
    "integrity": INTEGRITY,
    "shasum": "a" * 40,
    "size": 1234,
    "files": ["LICENSE", "package.json"],
    "evidence": {
        "tool": "git_status",
        "untracked": ["untracked.txt"],
        "failure_path": "not a repo",
        **RESOURCE_EVIDENCE,
    },
}


def good_report(packages: dict[str, object] | None = None) -> dict[str, object]:
    """Build a report that satisfies every schema rule.

    Parameters:
        packages (dict[str, object] | None): Package entries; defaults to the dev-tools entry.

    Returns:
        dict[str, object]: Raw report as `run_gate` assembles it.
    """
    return {
        "stock_pi": PINNED,
        "node": "v26.12.0",
        "npm": "11.20.0",
        "license_sha256": "b" * 64,
        "packages": packages or {"@nredd/pi-dev-tools": GOOD_ENTRY},
    }


def with_entry(**changes: object) -> dict[str, object]:
    """Return `good_report()` with fields of the dev-tools package entry replaced.

    Parameters:
        **changes (object): Entry fields to replace.

    Returns:
        dict[str, object]: Raw report.
    """
    return good_report({"@nredd/pi-dev-tools": GOOD_ENTRY | changes})


def test_validate_report_accepts_good_and_round_trips() -> None:
    """A well-formed report keeps its meaning and key order through serialization."""
    report = pc.validate_report(good_report())
    assert json.loads(pc.serialize_report(report)) == good_report()
    assert list(json.loads(pc.serialize_report(report))) == list(good_report())


def test_validate_report_accepts_every_scenario_evidence() -> None:
    """Each package takes only its own evidence shape."""
    packages: dict[str, object] = {
        "@nredd/pi-dev-tools": GOOD_ENTRY,
        "@nredd/pi-session-kit": GOOD_ENTRY
        | {
            "tarball": "nredd-pi-session-kit-0.3.0.tgz",
            "evidence": {"tools": ["monitor_start", "monitor_read"], "monitor_line": "x", "stats_shards": 1},
        },
        "@nredd/pi-subscription-router": GOOD_ENTRY
        | {
            "tarball": "nredd-pi-subscription-router-0.3.0.tgz",
            "evidence": {
                "virtual_model": "router/default",
                "dispatched": "local/m",
                "balanced": ["openai-codex/m-b"],
                "fallback": ["local/m-c"],
                "recovery": ["anthropic/m-a"],
                "retry_kept": ["anthropic/m-a", "anthropic/m-a"],
                "retry_refused": ["router/default", "router/default"],
            },
        },
    }
    assert len(pc.validate_report(good_report(packages)).packages) == 3


@pytest.mark.parametrize(
    ("raw", "needle"),
    [
        (with_entry(integrity="sha512-short"), "integrity"),
        (with_entry(integrity="sha1-" + "A" * 27), "integrity"),
        (with_entry(shasum="XYZ"), "shasum"),
        (with_entry(size=0), "size"),
        (with_entry(version="latest"), "version"),
        (with_entry(tarball="../evil.tgz"), "tarball"),
        (with_entry(tarball="nredd-pi-dev-tools-9.9.9.tgz"), "is not"),
        (with_entry(files=[]), "files"),
        (with_entry(files=["a", "a"]), "duplicate files"),
        (
            with_entry(
                evidence={"tool": "git_status", "untracked": [], "failure_path": "x", **RESOURCE_EVIDENCE}
            ),
            "untracked",
        ),
        (
            with_entry(
                evidence={"tool": "git_status", "untracked": ["a"], "failure_path": "", **RESOURCE_EVIDENCE}
            ),
            "failure_path",
        ),
        (
            with_entry(
                evidence={
                    "tool": "git_status",
                    "untracked": ["a"],
                    "failure_path": "x",
                    **RESOURCE_EVIDENCE,
                    "extra": 1,
                }
            ),
            "extra",
        ),
        (with_entry(evidence={"tool": "monitor_start"}), "evidence"),
        (
            with_entry(
                evidence={"tools": ["monitor_start", "monitor_read"], "monitor_line": "x", "stats_shards": 1}
            ),
            "evidence for '@nredd/pi-dev-tools' is a `SessionKitEvidenceModel`",
        ),
        (
            with_entry(evidence={"virtual_model": "router/default", "dispatched": "local/m"}),
            "evidence",
        ),
    ],
)
def test_validate_report_rejects_malformed_identity_and_evidence(raw: dict[str, object], needle: str) -> None:
    """Bad artifact identity or evidence shapes fail at the serialization boundary.

    Parameters:
        raw (dict[str, object]): Report with one malformed field.
        needle (str): Substring the error must contain.
    """
    with pytest.raises(pc.ContractError, match="Report failed validation") as excinfo:
        pc.validate_report(raw)
    assert needle in str(excinfo.value)


@pytest.mark.parametrize(
    "changes",
    [
        {"node": "latest"},
        {"license_sha256": "abc"},
        {"packages": {}},
        {"unexpected": 1},
        {"stock_pi": PINNED | {"version": "1.3.1"}},
        {"stock_pi": PINNED | {"integrity": INTEGRITY}},
        {"packages": {"@nredd/pi-unknown": GOOD_ENTRY}},
    ],
)
def test_validate_report_rejects_malformed_top_level(changes: dict[str, object]) -> None:
    """Top-level identity, pins and package names are enforced.

    Parameters:
        changes (dict[str, object]): Top-level fields to corrupt.
    """
    with pytest.raises(pc.ContractError, match="Report failed validation"):
        pc.validate_report(good_report() | changes)


def test_evidence_typed_dicts_match_models() -> None:
    """The scenario return shapes and the validated models describe the same fields."""
    pairs = {
        pc.DevToolsEvidence: pc.DevToolsEvidenceModel,
        pc.SessionKitEvidence: pc.SessionKitEvidenceModel,
        pc.RouterEvidence: pc.RouterEvidenceModel,
    }
    for shape, model in pairs.items():
        assert set(shape.__annotations__) == set(model.model_fields)


def test_pack_rejects_digest_mismatch(tmp_path: Path, sandbox: pc.Sandbox) -> None:
    """`npm pack` identity that disagrees with the tarball bytes is rejected.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        sandbox (pc.Sandbox): Scrubbed environment.
    """
    tarball = make_tarball(
        tmp_path / "fixture.tgz", {"package.json": json.dumps({"name": "x", "version": "1.0.0"}).encode()}
    )
    payload = tmp_path / "payload.json"
    payload.write_text(
        json.dumps(
            [
                {
                    "filename": "x-1.0.0.tgz",
                    "integrity": INTEGRITY,
                    "shasum": "a" * 40,
                    "files": [{"path": "package.json"}],
                }
            ]
        )
    )
    fake_npm = tmp_path / "npm"
    fake_npm.write_text(f'#!/bin/sh\ncp "{tarball}" "$5/x-1.0.0.tgz"\ncat "{payload}"\n')
    fake_npm.chmod(0o755)
    liar = pc.Sandbox(tmp_path / "liar", pc.Tools(sandbox.tools.node, fake_npm, sandbox.tools.git))
    (tmp_path / "out").mkdir()
    with pytest.raises(pc.ContractError, match="disagrees with the tarball bytes"):
        pc.pack(DEV_TOOLS, tmp_path / "out", liar, tmp_path)


def test_npm_pack_entry_rejects_malformed_identity() -> None:
    """Malformed `npm pack --json` identity never becomes an artifact."""
    with pytest.raises(ValidationError):
        pc.NpmPackEntry.model_validate({"filename": "x.tgz", "integrity": "nope", "shasum": "a", "files": []})


# --- stats protocol boundaries --------------------------------------------------------------------

MACHINE_ID = "123e4567-e89b-42d3-a456-426614174000"
MONTH = "2026-09"
SHARD_HASH = "a" * 64


def good_stats_manifest() -> dict[str, object]:
    """A manifest matching the README's snapshot schema.

    Returns:
        dict[str, object]: Parsed manifest.
    """
    return {
        "version": 1,
        "machineId": MACHINE_ID,
        "label": "Pi machine",
        "exportedAt": 1_790_000_000_000,
        "shards": [{"month": MONTH, "file": f"{MONTH}-{SHARD_HASH}.json", "sha256": SHARD_HASH, "bytes": 10}],
    }


def test_stats_manifest_accepts_documented_shape() -> None:
    """The documented manifest validates and `parse_stats_json` round-trips it."""
    parsed = pc.parse_stats_json(pc.StatsManifest, json.dumps(good_stats_manifest()), "manifest")
    assert parsed.machineId == MACHINE_ID
    assert len(parsed.shards) == 1


@pytest.mark.parametrize(
    "mutation",
    [
        {"shards": MONTH},
        {"shards": "abc"},
        {"shards": {"a": 1}},
        {"shards": [MONTH]},
        {"shards": None},
        {"version": 3},
        {"version": 2},
        {"version": True},
        {"version": "1"},
        {"machineId": "nope"},
        {"machineId": MACHINE_ID.upper()},
        {"label": ""},
        {"label": "x" * 1025},
        {"label": 3},
        {"exportedAt": 0},
        {"exportedAt": "1"},
        {"exportedAt": 1.5},
        {"extra": 1},
    ],
)
def test_stats_manifest_rejects_malformed(mutation: dict[str, object]) -> None:
    """Malformed manifest field types and values fail with a `ContractError`.

    Parameters:
        mutation (dict[str, object]): Fields overriding the good manifest.
    """
    with pytest.raises(pc.ContractError, match="Malformed stats manifest"):
        pc.parse_stats_json(pc.StatsManifest, json.dumps(good_stats_manifest() | mutation), "manifest")


@pytest.mark.parametrize(
    "ref",
    [
        {"month": "2026-13", "file": f"2026-13-{SHARD_HASH}.json", "sha256": SHARD_HASH, "bytes": 1},
        {"month": MONTH, "file": "other.json", "sha256": SHARD_HASH, "bytes": 1},
        {"month": MONTH, "file": f"{MONTH}-{SHARD_HASH}.json", "sha256": "A" * 64, "bytes": 1},
        {"month": MONTH, "file": f"{MONTH}-{SHARD_HASH}.json", "sha256": SHARD_HASH, "bytes": -1},
        {"month": MONTH, "file": f"{MONTH}-{SHARD_HASH}.json", "sha256": SHARD_HASH, "bytes": "1"},
        {
            "month": MONTH,
            "file": f"{MONTH}-{SHARD_HASH}.json",
            "sha256": SHARD_HASH,
            "bytes": 128 * 1024**2 + 1,
        },
        {"month": MONTH, "file": f"{MONTH}-{SHARD_HASH}.json", "sha256": SHARD_HASH},
        {"month": MONTH, "file": f"../{MONTH}-{SHARD_HASH}.json", "sha256": SHARD_HASH, "bytes": 1},
    ],
)
def test_stats_manifest_rejects_malformed_shard_reference(ref: dict[str, object]) -> None:
    """Shard references enforce month, file/hash identity, and byte bounds.

    Parameters:
        ref (dict[str, object]): Malformed shard reference.
    """
    raw = json.dumps(good_stats_manifest() | {"shards": [ref]})
    with pytest.raises(pc.ContractError, match="Malformed stats manifest"):
        pc.parse_stats_json(pc.StatsManifest, raw, "manifest")


def test_stats_manifest_rejects_duplicate_months() -> None:
    """Each manifest references exactly one shard per month."""
    ref = {"month": MONTH, "file": f"{MONTH}-{SHARD_HASH}.json", "sha256": SHARD_HASH, "bytes": 10}
    raw = json.dumps(good_stats_manifest() | {"shards": [ref, ref]})
    with pytest.raises(pc.ContractError, match="duplicate month"):
        pc.parse_stats_json(pc.StatsManifest, raw, "manifest")


def good_v2_manifest(**over: object) -> dict[str, object]:
    """A version 2 manifest: the v1 shape plus per-harness freshness.

    Parameters:
        over (object): Fields overriding the v2 manifest.

    Returns:
        dict[str, object]: Parsed manifest.
    """
    exported = 1_790_000_000_000
    return (
        good_stats_manifest() | {"version": 2, "lastGoodAt": {"pi": exported, "codex": exported - 5}} | over
    )


def test_stats_manifest_accepts_v2_freshness() -> None:
    """A v2 manifest with `lastGoodAt` validates, and an empty mapping is fine."""
    parsed = pc.parse_stats_json(pc.StatsManifest, json.dumps(good_v2_manifest()), "manifest")
    assert parsed.version == 2
    assert parsed.lastGoodAt is not None
    assert set(parsed.lastGoodAt) == {"pi", "codex"}
    assert pc.parse_stats_json(pc.StatsManifest, json.dumps(good_v2_manifest(lastGoodAt={})), "manifest")


@pytest.mark.parametrize(
    "mutation",
    [
        {"lastGoodAt": None},
        {"lastGoodAt": {"vim": 1_790_000_000_000}},
        {"lastGoodAt": {"pi": 0}},
        {"lastGoodAt": {"pi": 1_790_000_000_001}},
        {"lastGoodAt": {"pi": "x"}},
        {"lastGoodAt": []},
        {"version": 3},
    ],
)
def test_stats_manifest_rejects_malformed_v2(mutation: dict[str, object]) -> None:
    """`lastGoodAt` must be a known-harness map of times no later than the export.

    Parameters:
        mutation (dict[str, object]): Fields overriding the good v2 manifest.
    """
    with pytest.raises(pc.ContractError, match="Malformed stats manifest"):
        pc.parse_stats_json(pc.StatsManifest, json.dumps(good_v2_manifest(**mutation)), "manifest")


def test_stats_manifest_v1_has_no_freshness() -> None:
    """A v1 manifest must not carry the v2 `lastGoodAt` field, and v2 must."""
    with pytest.raises(pc.ContractError, match="Malformed stats manifest"):
        pc.parse_stats_json(
            pc.StatsManifest, json.dumps(good_stats_manifest() | {"lastGoodAt": {}}), "manifest"
        )
    without = {k: v for k, v in good_v2_manifest().items() if k != "lastGoodAt"}
    with pytest.raises(pc.ContractError, match="Malformed stats manifest"):
        pc.parse_stats_json(pc.StatsManifest, json.dumps(without), "manifest")


EVENT_ID = "b" * 64
SESSION_ID = "c" * 64
ACCOUNT = "d" * 64


def good_event(**over: object) -> dict[str, object]:
    """A v1 usage event.

    Parameters:
        over (object): Fields overriding the event.

    Returns:
        dict[str, object]: Parsed event.
    """
    return {
        "id": EVENT_ID,
        "entryId": None,
        "sessionId": SESSION_ID,
        "ms": 1_790_000_000_000,
        "provider": "p",
        "model": "m",
        "input": 1,
        "output": 2,
        "cacheRead": 3,
        "cacheWrite": 4,
        "cost": 0.5,
    } | over


def good_quota(**over: object) -> dict[str, object]:
    """A v2 quota reading.

    Parameters:
        over (object): Fields overriding the reading.

    Returns:
        dict[str, object]: Parsed reading.
    """
    return {
        "harness": "codex",
        "provider": "openai-codex",
        "limitId": "codex",
        "window": "7d",
        "usedPercent": 12.5,
        "resetAt": 1_790_000_000_000,
        "durationMs": 604_800_000,
        "observedAt": 1_789_000_000_000,
        "planType": None,
        "account": ACCOUNT,
    } | over


def good_shard(version: int = 1, **over: object) -> dict[str, object]:
    """A month shard of the given schema version.

    Parameters:
        version (int): Snapshot version, 1 or 2.
        over (object): Fields overriding the shard.

    Returns:
        dict[str, object]: Parsed shard.
    """
    session = {"id": SESSION_ID, "startMs": 1_790_000_000_000, "endMs": 1_790_000_000_001, "child": False}
    shard: dict[str, object] = {
        "version": version,
        "machineId": MACHINE_ID,
        "month": MONTH,
        "events": [good_event() if version == 1 else good_event(harness="claude", cost=None)],
        "sessions": [session],
    }
    if version == 2:
        shard["quota"] = [good_quota(), good_quota(account="", planType="pro", window="5h")]
    return shard | over


def test_stats_shard_accepts_v1_and_v2() -> None:
    """Legacy v1 shards and v2 shards (harness, null cost, quota) both validate."""
    v1 = pc.parse_stats_json(pc.StatsShard, json.dumps(good_shard(1)), "month shard")
    assert (v1.version, v1.quota, v1.events[0].harness) == (1, None, None)
    v2 = pc.parse_stats_json(pc.StatsShard, json.dumps(good_shard(2)), "month shard")
    assert v2.version == 2
    assert v2.events[0].cost is None
    assert v2.events[0].harness == "claude"
    assert v2.quota is not None
    assert len(v2.quota) == 2
    empty = good_shard(2, quota=[], events=[good_event(harness="pi")])
    assert pc.parse_stats_json(pc.StatsShard, json.dumps(empty), "month shard").quota == []


@pytest.mark.parametrize(
    "shard",
    [
        good_shard(3),
        good_shard(1, quota=[]),
        good_shard(1, events=[good_event(harness="pi")]),
        good_shard(1, events=[good_event(cost=None)]),
        good_shard(2, quota=None),
        good_shard(2, events=[good_event()]),
        good_shard(2, events=[good_event(harness="vim")]),
        good_shard(2, events=[good_event(harness="pi", cost=-1)]),
        good_shard(2, events=[good_event(harness="pi", cost="free")]),
        good_shard(2, quota=[good_quota(harness="vim")]),
        good_shard(2, quota=[good_quota(account="not-a-hash")]),
        good_shard(2, quota=[good_quota(usedPercent=-1)]),
        good_shard(2, quota=[good_quota(resetAt=0)]),
        good_shard(2, quota=[good_quota(planType="")]),
        good_shard(2, quota=[good_quota(email="x@y")]),
        good_shard(2, quota=[{k: v for k, v in good_quota().items() if k != "account"}]),
    ],
)
def test_stats_shard_rejects_malformed(shard: dict[str, object]) -> None:
    """v2 fields are required exactly in v2 shards, and each is strictly typed.

    Parameters:
        shard (dict[str, object]): Malformed shard.
    """
    with pytest.raises(pc.ContractError, match="Malformed stats month shard"):
        pc.parse_stats_json(pc.StatsShard, json.dumps(shard), "month shard")


def test_stats_export_result_accepts_harness_status_and_warnings() -> None:
    """The v2 export response reports per-harness status and post-publication warnings."""
    raw = {
        "machineId": MACHINE_ID,
        "snapshotDir": "/a",
        "harnesses": {
            "claude": {"found": True, "problems": []},
            "codex": {"found": False, "problems": ["x"], "failed": "kept", "consecutiveFailures": 2},
            "opencode": {"found": True, "problems": [], "failed": "lost", "consecutiveFailures": 1},
        },
        "warnings": ["export state not recorded"],
    }
    parsed = pc.parse_stats_json(pc.StatsExportResult, json.dumps(raw), "export")
    assert parsed.harnesses is not None
    assert parsed.harnesses["codex"].failed == "kept"
    assert parsed.warnings == ["export state not recorded"]


@pytest.mark.parametrize(
    "extra",
    [
        {"harnesses": {"pi": {"found": True, "problems": []}}},
        {"harnesses": {"codex": {"found": True}}},
        {"harnesses": {"codex": {"found": True, "problems": [], "failed": "gone"}}},
        {"harnesses": {"codex": {"found": True, "problems": [], "consecutiveFailures": 0}}},
        {"harnesses": {"codex": {"found": True, "problems": [], "extra": 1}}},
        {"warnings": [""]},
        {"warnings": "x"},
    ],
)
def test_stats_export_result_rejects_malformed_v2(extra: dict[str, object]) -> None:
    """Harness status and warnings keep their documented shape.

    Parameters:
        extra: Fields added to a good export response.
    """
    raw = {"machineId": MACHINE_ID, "snapshotDir": "/a"} | extra
    with pytest.raises(pc.ContractError, match="Malformed stats export"):
        pc.parse_stats_json(pc.StatsExportResult, json.dumps(raw), "export")


def test_stats_import_result_lists_stale_harnesses() -> None:
    """`stale` entries name a machine, a known harness and the last clean read."""
    stale = [{"machineId": MACHINE_ID, "harness": "codex", "lastGoodAt": 1_789_000_000_000}]
    parsed = pc.parse_stats_json(pc.StatsImportResult, json.dumps(GOOD_IMPORT | {"stale": stale}), "import")
    assert [(s.harness, s.lastGoodAt) for s in parsed.stale] == [("codex", 1_789_000_000_000)]
    for bad in (
        [{**stale[0], "harness": "vim"}],
        [{**stale[0], "machineId": "x"}],
        [{**stale[0], "lastGoodAt": 0}],
        [{**stale[0], "extra": 1}],
        "none",
    ):
        with pytest.raises(pc.ContractError, match="Malformed stats import"):
            pc.parse_stats_json(pc.StatsImportResult, json.dumps(GOOD_IMPORT | {"stale": bad}), "import")


@pytest.mark.parametrize("raw", ["", "not json", "[]", "null", '"x"', "1"])
def test_stats_json_rejects_non_objects(raw: str) -> None:
    """Non-object and unparseable stdout is a `ContractError`.

    Parameters:
        raw (str): Raw stdout text.
    """
    with pytest.raises(pc.ContractError, match="Malformed stats export"):
        pc.parse_stats_json(pc.StatsExportResult, raw, "export")


@pytest.mark.parametrize(
    "raw",
    [
        {"machineId": MACHINE_ID},
        {"machineId": MACHINE_ID, "snapshotDir": ""},
        {"machineId": MACHINE_ID, "snapshotDir": 1},
        {"machineId": "x", "snapshotDir": "/a"},
        {"machineId": MACHINE_ID, "snapshotDir": "/a", "extra": 1},
    ],
)
def test_stats_export_result_rejects_malformed(raw: dict[str, object]) -> None:
    """The export response keeps exactly `machineId` and `snapshotDir`.

    Parameters:
        raw (dict[str, object]): Malformed response.
    """
    with pytest.raises(pc.ContractError, match="Malformed stats export"):
        pc.parse_stats_json(pc.StatsExportResult, json.dumps(raw), "export")


GOOD_IMPORT: dict[str, object] = {
    "imported": 1,
    "retained": 0,
    "problems": [],
    "importedAt": 1_790_000_000_000,
    "stale": [],
}


def test_stats_import_result_accepts_documented_shape() -> None:
    """The documented import response validates."""
    parsed = pc.parse_stats_json(pc.StatsImportResult, json.dumps(GOOD_IMPORT), "import")
    assert (parsed.imported, parsed.retained, parsed.problems) == (1, 0, [])


@pytest.mark.parametrize(
    "mutation",
    [
        {"imported": "1"},
        {"imported": True},
        {"imported": 1.5},
        {"imported": -1},
        {"retained": "0"},
        {"problems": "none"},
        {"problems": [1]},
        {"problems": None},
        {"importedAt": "x"},
        {"importedAt": -1},
        {"extra": 1},
    ],
)
def test_stats_import_result_rejects_malformed(mutation: dict[str, object]) -> None:
    """String counts, non-list problems and other type confusion are rejected.

    Parameters:
        mutation (dict[str, object]): Fields overriding the good response.
    """
    with pytest.raises(pc.ContractError, match="Malformed stats import"):
        pc.parse_stats_json(pc.StatsImportResult, json.dumps(GOOD_IMPORT | mutation), "import")


def test_stats_import_result_missing_field() -> None:
    """A response lacking a field fails instead of defaulting."""
    raw = {k: v for k, v in GOOD_IMPORT.items() if k != "problems"}
    with pytest.raises(pc.ContractError, match="Malformed stats import"):
        pc.parse_stats_json(pc.StatsImportResult, json.dumps(raw), "import")


def write_stats_session(agent_dir: Path) -> None:
    """Write one real-format Pi session with a single assistant usage record.

    Parameters:
        agent_dir (Path): Agent directory receiving `sessions/`.
    """
    path = agent_dir / "sessions" / "project" / "s.jsonl"
    path.parent.mkdir(parents=True)
    header = {
        "type": "session",
        "version": 3,
        "id": "fixture-session",
        "timestamp": "2026-09-30T12:00:00.000Z",
    }
    usage = {
        "input": 5,
        "output": 2,
        "cacheRead": 0,
        "cacheWrite": 0,
        "totalTokens": 7,
        "cost": {"total": 0.01},
    }
    assistant = {
        "type": "message",
        "id": "entry-1",
        "timestamp": "2026-09-30T12:00:01.000Z",
        "message": {
            "role": "assistant",
            "content": [{"type": "text", "text": "hi"}],
            "api": "x",
            "provider": "local",
            "model": "m",
            "usage": usage,
            "stopReason": "stop",
            "timestamp": 1_790_000_001_000,
        },
    }
    path.write_text("\n".join(json.dumps(line) for line in (header, assistant)) + "\n")


DIST_ARTIFACT = pc.REPO_ROOT / "packages" / "session-kit" / "dist" / "pi-stats-export.mjs"


def test_standalone_stats_artifact_over_real_fixture_session(tmp_path: Path, sandbox: pc.Sandbox) -> None:
    """The exact built bytes export and import a real-format session from an isolated directory.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        sandbox (pc.Sandbox): Scrubbed environment.
    """
    write_stats_session(sandbox.agent_dir)
    copied = tmp_path / "standalone" / "pi-stats-export.mjs"
    copied.parent.mkdir()
    copied.write_bytes(DIST_ARTIFACT.read_bytes())
    result = pc.run(
        [
            sandbox.tools.node,
            copied,
            "export",
            "--agent-dir",
            sandbox.agent_dir,
            "--output",
            tmp_path / "out",
        ],
        env=sandbox.env(),
        cwd=tmp_path,
        timeout=60,
    )
    exported = pc.parse_stats_json(pc.StatsExportResult, result.stdout, "export")
    manifest = pc.inspect_stats_snapshot(Path(exported.snapshotDir), exported.machineId, [])
    assert len(manifest.shards) == 1
    assert [p.name for p in copied.parent.iterdir()] == ["pi-stats-export.mjs"]


def test_standalone_stats_artifact_cannot_reach_package_siblings(tmp_path: Path, sandbox: pc.Sandbox) -> None:
    """A relative import into the package passes in place but fails in the isolated copy.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        sandbox (pc.Sandbox): Scrubbed environment.
    """
    package = tmp_path / "package"
    (package / "src").mkdir(parents=True)
    (package / "dist").mkdir()
    (package / "src" / "index.ts").write_text("export const x = 1;\n")
    tampered = b'import "../src/index.ts";\n' + DIST_ARTIFACT.read_bytes()
    (package / "dist" / "pi-stats-export.mjs").write_bytes(tampered)
    write_stats_session(sandbox.agent_dir)
    in_place = pc.run(
        [
            sandbox.tools.node,
            package / "dist" / "pi-stats-export.mjs",
            "export",
            "--agent-dir",
            sandbox.agent_dir,
            "--output",
            tmp_path / "out",
        ],
        env=sandbox.env(),
        cwd=tmp_path,
        timeout=60,
        check=False,
    )
    assert in_place.returncode == 0, in_place.stderr
    with pytest.raises(pc.ContractError, match="exited"):
        pc.exercise_stats_artifact(sandbox.tools.node, tampered, sandbox.agent_dir, tmp_path / "work")


def test_tool_text_rejects_malformed_result() -> None:
    """Malformed Pi tool results are a `ContractError`, not a `KeyError`."""
    with pytest.raises(pc.ContractError, match="Malformed tool result"):
        pc.tool_text({"toolName": "t", "result": {"content": "oops"}})
    with pytest.raises(pc.ContractError, match="Malformed tool result"):
        pc.tool_text({"toolName": "t"})


def test_read_lockfile_rejects_malformed(tmp_path: Path) -> None:
    """A lockfile that is not the npm shape is a `ContractError`.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    path = tmp_path / "package-lock.json"
    for text in ("{nope", "[]", '{"packages": []}', '{"packages": {"": {"version": 1}}}', "{}"):
        path.write_text(text)
        with pytest.raises(pc.ContractError, match="lockfile"):
            pc.read_lockfile(path)
    path.write_text('{"packages": {"": {}, "node_modules/x": {"version": "1.0.0", "other": []}}}')
    assert set(pc.read_lockfile(path).packages) == {"", "node_modules/x"}


@pytest.mark.parametrize(
    "body",
    [
        b"not json",
        b"[]",
        b"null",
        b'{"model": "m", "messages": {}}',
        b'{"model": "m", "messages": [null]}',
        b'{"model": "m", "messages": [{"role": 1}]}',
        b'{"model": "m", "tools": [{}]}',
        b'{"model": "m", "tools": [{"function": null}]}',
        b'{"model": "m", "tools": "x"}',
        b'{"messages": []}',
        b'{"model": 3}',
    ],
)
def test_faux_provider_answers_malformed_request_with_400(body: bytes) -> None:
    """Malformed consumed request shapes get an HTTP diagnostic and are never recorded.

    Parameters:
        body (bytes): Raw request body.
    """
    with fp.FauxProvider([fp.TextStep("x")]) as provider:
        request = urllib.request.Request(f"{provider.base_url}/chat/completions", data=body, method="POST")
        with pytest.raises(urllib.error.HTTPError) as info:
            urllib.request.urlopen(request, timeout=10)
        assert info.value.code == 400
        assert "malformed chat request" in info.value.reason
        assert provider.requests == []


def test_faux_provider_rejects_bad_content_length() -> None:
    """A non-numeric `Content-Length` is a 400, not a dropped connection."""
    with fp.FauxProvider([fp.TextStep("x")]) as provider:
        request = urllib.request.Request(
            f"{provider.base_url}/chat/completions", data=b"{}", headers={"content-length": "abc"}
        )
        with pytest.raises(urllib.error.HTTPError) as info:
            urllib.request.urlopen(request, timeout=10)
        assert info.value.code == 400


@pytest.mark.parametrize(
    "event",
    [
        {"type": "message_end", "message": None},
        {"type": "message_end", "message": []},
        {"type": "message_end"},
        {"type": "message_end", "message": {"role": 1}},
        {"type": "message_end", "message": {"role": "assistant", "provider": 3}},
    ],
)
def test_assistant_messages_rejects_malformed_events(event: dict[str, object]) -> None:
    """A `message_end` without an object message is a diagnostic, not an `AttributeError`.

    Parameters:
        event (dict[str, object]): Malformed event.
    """
    with pytest.raises(pc.ContractError, match="Malformed `message_end`"):
        pc.PiRun(0, (event,), "", "").assistant_messages()


def test_single_tool_result_and_is_error() -> None:
    """Exactly one tool record is required and `isError` must be a real boolean."""
    ok = {"type": "tool_execution_end", "toolName": "t", "isError": False, "result": {"content": []}}
    run = pc.PiRun(0, (ok,), "", "")
    assert run.single_tool_result("t") is ok
    assert pc.tool_is_error(ok) is False
    with pytest.raises(pc.ContractError, match="exactly one `u`"):
        run.single_tool_result("u")
    with pytest.raises(pc.ContractError, match="exactly one `t`"):
        pc.PiRun(0, (ok, ok), "", "").single_tool_result("t")
    for bad in ({"toolName": "t"}, {"toolName": "t", "isError": "false"}, {"toolName": "t", "isError": None}):
        with pytest.raises(pc.ContractError, match="Malformed tool result"):
            pc.tool_is_error(bad)


def preset_manifest() -> dict[str, object]:
    """A manifest satisfying the preset contract, including its multi-license expression.

    Returns:
        dict[str, object]: Parsed manifest.
    """
    return good_manifest() | {
        "name": "@nredd/pi-preset",
        "dependencies": {},
        "license": "MIT AND Apache-2.0 AND CC-BY-SA-4.0",
        "peerDependencies": {"@earendil-works/pi-coding-agent": "*", "@earendil-works/pi-tui": "*"},
        "pi": {"extensions": ["./src/index.ts"]},
    }


def test_preset_contract_accounts_for_separately_licensed_assets() -> None:
    """The preset must declare the full license expression; plugins stay MIT-only."""
    files = ["src/index.ts"]
    assert pc.audit_manifest(pc.PRESET_CONTRACT, preset_manifest(), files) == []
    mit_only = pc.audit_manifest(pc.PRESET_CONTRACT, preset_manifest() | {"license": "MIT"}, files)
    assert any("MIT AND Apache-2.0 AND CC-BY-SA-4.0" in problem for problem in mit_only), mit_only
    leaked = pc.audit_manifest(DEV_TOOLS, good_manifest() | {"license": preset_manifest()["license"]}, files)
    assert any("`license` must be 'MIT'" in problem for problem in leaked), leaked


def subagents_manifest() -> dict[str, Any]:
    """Return the real workspace manifest, which the contract must accept as published.

    Returns:
        dict[str, Any]: Parsed `packages/subagents/package.json`.
    """
    return json.loads((pc.REPO_ROOT / "packages" / "subagents" / "package.json").read_text())


def test_subagents_contract_declares_its_runtime_dependencies_and_peer_floor() -> None:
    """Real dependencies and the fork's `>=1.1.0` peer floor are explicit allowances, not silent."""
    files = ["src/index.ts", "dist/index.ts"]
    contract = pc.SUBAGENTS_CONTRACT
    assert pc.audit_manifest(contract, subagents_manifest(), files) == []
    # The plugin default still rejects the same manifest: the allowance is per contract.
    plugin = pc.audit_manifest(DEV_TOOLS, subagents_manifest() | {"name": DEV_TOOLS.name}, files)
    assert any("dependency 'croner' is not a declared" in problem for problem in plugin), plugin
    assert any("peer '@earendil-works/pi-ai' must use the range '*'" in problem for problem in plugin), plugin
    manifest = subagents_manifest()
    undeclared = pc.audit_manifest(
        contract, manifest | {"dependencies": {**manifest["dependencies"], "left-pad": "^1.0.0"}}, files
    )
    assert any("dependency 'left-pad' is not a declared" in problem for problem in undeclared), undeclared
    drifted = pc.audit_manifest(contract, manifest | {"dependencies": {"croner": "^9.0.0"}}, files)
    assert any("'croner' must use the range '^10.0.1'" in problem for problem in drifted), drifted
    assert any("runtime dependency 'nanoid' is missing" in problem for problem in drifted), drifted
    star = {**manifest["peerDependencies"], "@earendil-works/pi-tui": "*"}
    loose = pc.audit_manifest(contract, manifest | {"peerDependencies": star}, files)
    assert any("must use the range '>=1.1.0'" in problem for problem in loose), loose


def test_declared_dependencies_may_be_imported_and_nothing_else() -> None:
    """The import audit admits a contract's declared dependencies, and only those."""
    found = pc.FileImports(specifiers=["croner", "nanoid", "left-pad", "croner/sub"], diagnostics=[])
    problems = pc.classify_imports(
        "src/a.ts", found, ["src/a.ts"], [name for name, _ in pc.SUBAGENTS_CONTRACT.runtime_dependencies]
    )
    assert len(problems) == 1, problems
    assert "left-pad" in problems[0]
    assert len(pc.classify_imports("src/a.ts", found, ["src/a.ts"])) == 4


def licensed_artifact(
    tmp_path: Path, contract: pc.PackageContract, license_bytes: bytes
) -> pc.PackedArtifact:
    """Build a tarball whose only content of interest is its `LICENSE`.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        contract (pc.PackageContract): Contract the artifact claims.
        license_bytes (bytes): Packed `LICENSE`.

    Returns:
        pc.PackedArtifact: Artifact over that tarball.
    """
    tarball = make_tarball(tmp_path / "pkg.tgz", {"LICENSE": license_bytes, "package.json": b"{}"})
    return pc.PackedArtifact(contract, tarball, "1.0.0", "sha512-x", "0" * 40, 1, ("LICENSE", "package.json"))


def test_audit_tarball_license_source_follows_own_license(tmp_path: Path) -> None:
    """`own_license` swaps the expected `LICENSE` to the workspace's; a plugin still wants the root one.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    own = (pc.REPO_ROOT / "packages" / "subagents" / "LICENSE").read_bytes()
    assert own != ROOT_LICENSE
    assert b"tintinweb" in own
    with_root = licensed_artifact(tmp_path, pc.SUBAGENTS_CONTRACT, ROOT_LICENSE)
    assert any("differs from the expected" in p for p in pc.audit_tarball(with_root, ROOT_LICENSE))
    with_own = licensed_artifact(tmp_path, pc.SUBAGENTS_CONTRACT, own)
    assert not any("`LICENSE`" in p for p in pc.audit_tarball(with_own, ROOT_LICENSE))
    plugin_own = licensed_artifact(tmp_path, DEV_TOOLS, own)
    assert any("differs from the expected" in p for p in pc.audit_tarball(plugin_own, ROOT_LICENSE))
    plugin_root = licensed_artifact(tmp_path, DEV_TOOLS, ROOT_LICENSE)
    assert not any("`LICENSE`" in p for p in pc.audit_tarball(plugin_root, ROOT_LICENSE))


def test_subagents_pack_matches_contract(tmp_path: Path, sandbox: pc.Sandbox) -> None:
    """`npm pack` of the workspace ships exactly what the contract enumerates, nothing more.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        sandbox (pc.Sandbox): Scrubbed environment.
    """
    contract = pc.SUBAGENTS_CONTRACT
    artifact = pc.pack(contract, tmp_path, sandbox)
    assert set(contract.required) <= set(artifact.files)
    assert pc.audit_files(contract, artifact.files) == []
    source = pc.REPO_ROOT / "packages" / "subagents"
    on_disk = {path.relative_to(source).as_posix() for path in (source / "src").rglob("*") if path.is_file()}
    assert {name for name in artifact.files if name.startswith("src/")} == on_disk
    built = {path.relative_to(source).as_posix() for path in (source / "dist").rglob("*") if path.is_file()}
    assert {name for name in artifact.files if name.startswith("dist/")} == built
    assert "dist/index.ts" in built
    assert set(artifact.files) - on_disk - built == {"LICENSE", "README.md", "package.json"}
    assert not any(name.startswith(("test/", "docs/", "examples/", "media/")) for name in artifact.files)


def test_subagents_is_a_registry_dependent_contract_outside_the_hermetic_set() -> None:
    """The hermetic `CONTRACTS` target must not try to install it offline; the release gate does."""
    assert pc.SUBAGENTS_CONTRACT not in pc.CONTRACTS
    assert "subagents" not in pc.SCENARIOS


def test_preset_is_not_a_standalone_plugin_contract() -> None:
    """The standalone gate keeps exactly its three plugins; the preset is consumed by the fork gate."""
    assert [c.directory for c in pc.CONTRACTS] == ["dev-tools", "session-kit", "subscription-router"]
    assert pc.PRESET_CONTRACT not in pc.CONTRACTS
    assert set(pc.SCENARIOS) == {c.directory for c in pc.CONTRACTS}


@pytest.mark.parametrize(
    "files",
    [
        ["LICENSE", "package.json", "README.md"],
        list(pc.PRESET_CONTRACT.required[:-1]),
    ],
)
def test_preset_audit_requires_notice_and_license_texts(files: list[str]) -> None:
    """Dropping `NOTICE.md`, a license text or a theme is a missing-file violation.

    Parameters:
        files (list[str]): File list lacking required content.
    """
    problems = pc.audit_files(pc.PRESET_CONTRACT, files)
    assert any("missing required file" in problem for problem in problems), problems


def test_preset_audit_rejects_unlisted_files() -> None:
    """Tests, fixtures and config do not ship in the preset tarball."""
    problems = pc.audit_files(pc.PRESET_CONTRACT, [*pc.PRESET_CONTRACT.required, "tests/x.ts", "biome.json"])
    assert "unexpected file 'tests/x.ts'" in problems
    assert "unexpected file 'biome.json'" in problems


def chat(role: str, text: str | list[dict[str, object]] | None) -> dict[str, object]:
    """Build one chat message.

    Parameters:
        role (str): Message role.
        text (str | list[dict[str, object]] | None): Content, a list of parts, or `None`.

    Returns:
        dict[str, object]: Message.
    """
    return {"role": role, "content": text}


def test_faux_routes_pick_a_script_by_user_marker_and_index_it_independently() -> None:
    """A marked conversation gets its own script and turn indexing; others keep the default."""
    routes = [fp.Route("MARK-A", [fp.TextStep("route a")]), fp.Route("MARK-B", [fp.TextStep("route b")])]
    tool = {"type": "function", "function": {"name": "git_log"}}
    with fp.FauxProvider([fp.ToolStep("Agent"), fp.TextStep("parent done")], routes) as provider:
        parent_first = post(
            provider.base_url,
            {"model": "m", "messages": [chat("system", "S"), chat("user", "go")], "tools": []},
        )
        child = post(
            provider.base_url,
            {
                "model": "m",
                "messages": [
                    chat("system", "child system"),
                    chat("user", [{"type": "text", "text": "MARK-B x"}]),
                ],
                "tools": [tool],
            },
        )
        parent_second = post(
            provider.base_url,
            {
                "model": "m",
                "messages": [
                    chat("system", "S"),
                    chat("user", "go"),
                    chat("assistant", None),
                    chat("tool", "tool output that says MARK-A"),
                ],
            },
        )
    assert '"name": "Agent"' in parent_first
    assert '"content": "route b"' in child
    assert '"content": "parent done"' in parent_second
    first, second, third = provider.requests
    assert (first.route, second.route, third.route) == (None, "MARK-B", None)
    assert second.tools == ("git_log",)
    assert second.system == "child system"
    assert third.roles == ("system", "user", "assistant", "tool")


def test_faux_records_tool_results_in_order() -> None:
    """`tool` messages (string or parts) are recorded as text, in order, for later assertions."""
    with fp.FauxProvider([fp.TextStep("x")]) as provider:
        post(
            provider.base_url,
            {
                "model": "m",
                "messages": [
                    chat("user", "hi"),
                    chat("tool", "first"),
                    chat("tool", [{"type": "text", "text": "sec"}, {"type": "text", "text": "ond"}]),
                    chat("assistant", None),
                ],
            },
        )
    assert provider.requests[0].tool_results == ("first", "second")


def test_faux_routes_ignore_markers_outside_user_messages() -> None:
    """Only user text selects a route: tool output and assistant text echoing it must not."""
    with fp.FauxProvider([fp.TextStep("default")], [fp.Route("MARK", [fp.TextStep("routed")])]) as provider:
        body = post(
            provider.base_url,
            {"model": "m", "messages": [chat("user", "hi"), chat("assistant", "MARK"), chat("tool", "MARK")]},
        )
    assert '"content": "default"' in body
    assert provider.requests[0].route is None


def test_faux_routes_first_matching_route_wins() -> None:
    """With two markers present, routes are tried in the order given."""
    routes = [fp.Route("ONE", [fp.TextStep("one")]), fp.Route("TWO", [fp.TextStep("two")])]
    with fp.FauxProvider([fp.TextStep("default")], routes) as provider:
        body = post(provider.base_url, {"model": "m", "messages": [chat("user", "TWO then ONE")]})
    assert '"content": "one"' in body


def test_faux_routes_reject_bad_definitions() -> None:
    """Empty markers, empty scripts and duplicate markers are caller bugs."""
    with pytest.raises(ValueError, match="marker"):
        fp.Route("", [fp.TextStep("x")])
    with pytest.raises(ValueError, match="at least one step"):
        fp.Route("M", [])
    with pytest.raises(ValueError, match="duplicate route markers"):
        fp.FauxProvider(
            [fp.TextStep("x")], [fp.Route("M", [fp.TextStep("a")]), fp.Route("M", [fp.TextStep("b")])]
        )


@pytest.mark.parametrize(
    "content",
    [5, {"text": "x"}, [5], [{"text": 3}], [None]],
)
def test_faux_provider_rejects_malformed_message_content(content: object) -> None:
    """Newly consumed `messages[].content` is validated: a mistyped value is a 400, never recorded.

    Parameters:
        content (object): Malformed content value.
    """
    body = json.dumps({"model": "m", "messages": [{"role": "user", "content": content}]}).encode()
    with fp.FauxProvider([fp.TextStep("x")]) as provider:
        request = urllib.request.Request(f"{provider.base_url}/chat/completions", data=body, method="POST")
        with pytest.raises(urllib.error.HTTPError) as info:
            urllib.request.urlopen(request, timeout=10)
        assert info.value.code == 400
        assert provider.requests == []


def test_faux_provider_records_system_and_developer_text() -> None:
    """The recorded `system` text joins `system` and `developer` messages in order."""
    with fp.FauxProvider([fp.TextStep("x")]) as provider:
        post(
            provider.base_url,
            {
                "model": "m",
                "messages": [chat("developer", "D"), chat("system", [{"type": "text", "text": "S"}])],
            },
        )
    assert provider.requests[0].system == "D\nS"


def test_contracts_are_hashable() -> None:
    """Dependency allowances are tuples, so every contract can key a set or dict."""
    assert len({*pc.CONTRACTS, pc.PRESET_CONTRACT, pc.COMPUTER_USE_CONTRACT, pc.SUBAGENTS_CONTRACT}) == 6


# --- scenario_subagents and the registry branch of install_alone ------------------------------------

ALL_SUBAGENT_TOOLS = sorted(pc.SUBAGENTS_CONTRACT.exposes_tools)


class StubProvider:
    """Stand-in for `FauxProvider` that records nothing and reports fixed requests."""

    def __init__(self, tools: list[str]) -> None:
        """Record one fake model request offering `tools`, or none.

        Parameters:
            tools (list[str]): tool names the fake request offers; empty means no request.
        """
        self.requests = [fp.RecordedRequest("m", ("user",), tuple(tools), "", route=None)] if tools else []

    def __enter__(self) -> StubProvider:
        """Enter the context like `FauxProvider`.

        Returns:
            StubProvider: this stub.
        """
        return self

    def __exit__(self, *exc: object) -> None:
        """Exit the context like `FauxProvider`, suppressing nothing.

        Parameters:
            *exc (object): exception type, value and traceback, ignored.
        """


def agent_record(text: str, *, is_error: bool = False) -> dict[str, Any]:
    """Build a `tool_execution_end` event for `Agent`.

    Parameters:
        text (str): Result text.
        is_error (bool): Mark the result as an error.

    Returns:
        dict[str, Any]: The event.
    """
    return {
        "type": "tool_execution_end",
        "toolName": "Agent",
        "isError": is_error,
        "result": {"content": [{"type": "text", "text": text}]},
    }


def run_subagents_scenario(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    tools: list[str],
    result: pc.PiRun,
) -> pc.SubagentsEvidence:
    """Run `scenario_subagents` against a faked Pi and provider.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        monkeypatch (pytest.MonkeyPatch): Patches `run_pi` and the context's provider.
        tools (list[str]): Tools the parent request declares.
        result (pc.PiRun): What the faked `pi` run returns.

    Returns:
        pc.SubagentsEvidence: The scenario's evidence.
    """
    monkeypatch.setattr(pc, "run_pi", lambda *args, **kwargs: result)
    root = Path(tempfile.mkdtemp(dir=tmp_path))
    ctx = pc.Context(
        Path("pi"),
        pc.Sandbox(root / "sandbox", pc.locate_tools()),
        root / "installed",
        pc.PackedArtifact(pc.SUBAGENTS_CONTRACT, root / "x.tgz", "1.0.0", "sha512-x", "0" * 40, 1, ()),
        root / "work",
        (),
    )
    ctx.work.mkdir()
    monkeypatch.setattr(pc.Context, "provider_session", lambda self, script, routes=(): StubProvider(tools))
    return pc.scenario_subagents(ctx)


def good_run(text: str = pc.SUBAGENTS_CHILD_TEXT) -> pc.PiRun:
    """Return a clean faked Pi run whose `Agent` call answered `text`.

    Parameters:
        text (str): the child agent's answer.

    Returns:
        pc.PiRun: exit 0 with one `Agent` tool record.
    """
    return pc.PiRun(0, (agent_record(text),), "", "")


def test_scenario_subagents_passes_with_every_tool_and_an_agent_answer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Happy path: evidence names the tools and the child's answer."""
    evidence = run_subagents_scenario(tmp_path, monkeypatch, tools=ALL_SUBAGENT_TOOLS, result=good_run())
    assert evidence == {"tools": ALL_SUBAGENT_TOOLS, "child_text": pc.SUBAGENTS_CHILD_TEXT}


def test_scenario_subagents_names_the_missing_tool_and_tools_seen(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A tool absent from the first request fails with the missing name and what was seen."""
    seen = [t for t in ALL_SUBAGENT_TOOLS if t != "SubagentWorkflow"]
    with pytest.raises(pc.ContractError, match="SubagentWorkflow") as excinfo:
        run_subagents_scenario(tmp_path, monkeypatch, tools=seen, result=good_run())
    assert "Agent" in str(excinfo.value)
    assert "tools not offered" in str(excinfo.value)


def test_scenario_subagents_reports_load_failure_with_stderr_tail(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failing load (e.g. an unresolved dependency) surfaces the exit code and stderr."""
    broken = pc.PiRun(1, (), "", "Error: Cannot find module 'croner'")
    with pytest.raises(pc.ContractError, match="pi exited 1") as excinfo:
        run_subagents_scenario(tmp_path, monkeypatch, tools=ALL_SUBAGENT_TOOLS, result=broken)
    assert "Cannot find module 'croner'" in str(excinfo.value)


def test_scenario_subagents_rejects_missing_request_and_bad_agent_result(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No request, an erroring `Agent`, and a result without the child's answer all fail."""
    with pytest.raises(pc.ContractError, match="received no request"):
        run_subagents_scenario(tmp_path, monkeypatch, tools=[], result=good_run())
    errored = pc.PiRun(0, (agent_record("boom", is_error=True),), "", "")
    with pytest.raises(pc.ContractError, match="`Agent` failed"):
        run_subagents_scenario(tmp_path, monkeypatch, tools=ALL_SUBAGENT_TOOLS, result=errored)
    with pytest.raises(pc.ContractError, match="lacks the child's answer"):
        run_subagents_scenario(tmp_path, monkeypatch, tools=ALL_SUBAGENT_TOOLS, result=good_run("other"))


CU_ALL_TOOLS = sorted(pc.COMPUTER_USE_CONTRACT.exposes_tools)
CU_NON_DARWIN_TOOLS = sorted(pc.COMPUTER_USE_CONTRACT.exposes_tools - pc.COMPUTER_USE_DESKTOP_TOOLS)
CU_CPU = {"arm64": 0x0100000C, "x64": 0x01000007}


def macho(cpu: int, magic: bytes = pc.MACHO_MAGIC_64) -> bytes:
    """Build a minimal Mach-O header plus padding.

    Parameters:
        cpu (int): `cputype`.
        magic (bytes): Four magic bytes.

    Returns:
        bytes: Header bytes.
    """
    return magic + cpu.to_bytes(4, "little") + b"\0" * 16


CU_SWIFT = ("activity_glow.swift", "agent_cursor.swift", "agent_cursor_motion.swift", "bridge.swift")
CU_SETUP_SCRIPT = (
    'const helperSourcePaths = ["activity_glow.swift", "agent_cursor.swift", '
    '"agent_cursor_motion.swift", "bridge.swift"]\n\t.map(f);\n'
)
CU_BUILD_STAMP = (
    'export const macosHelperSourcePaths = [\n\t"activity_glow.swift",\n\t"agent_cursor.swift",\n'
    '\t"agent_cursor_motion.swift",\n\t"bridge.swift",\n].map(f);\n'
)


def helper_tarball(
    path: Path,
    *,
    overrides: dict[str, tuple[bytes, int]] | None = None,
    drop: str | None = None,
    omit_source: str | None = None,
    setup_script: str | None = None,
    build_script: str | None = None,
) -> Path:
    """Write a tarball holding both macOS helpers, optionally broken.

    Parameters:
        path (Path): Destination.
        overrides (dict[str, tuple[bytes, int]] | None): `arch -> (content, mode)` replacements.
        drop (str | None): Arch whose helper is omitted, or `all` for a source-only pack.
        omit_source (str | None): Swift source left out of the tarball.
        setup_script (str | None): Replacement `setup-helper.mjs` text.
        build_script (str | None): Replacement `helper-build.mjs` text.

    Returns:
        Path: `path`.
    """
    entries = {arch: (macho(cpu), 0o755) for arch, cpu in CU_CPU.items()} | (overrides or {})
    members = {
        "scripts/setup-helper.mjs": (setup_script or CU_SETUP_SCRIPT).encode(),
        "src/platform/macos/helper-build.mjs": (build_script or CU_BUILD_STAMP).encode(),
        **{f"native/macos/{name}": b"// swift\n" for name in CU_SWIFT if name != omit_source},
    }
    with tarfile.open(path, "w:gz") as tar:
        for arch, (data, mode) in entries.items():
            if drop in (arch, "all"):
                continue
            info = tarfile.TarInfo(f"package/prebuilt/macos/{arch}/bridge")
            info.size, info.mode = len(data), mode
            tar.addfile(info, io.BytesIO(data))
        for name, data in members.items():
            info = tarfile.TarInfo(f"package/{name}")
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return path


def run_computer_use_scenario(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    platform: str,
    tools: list[str],
    result: pc.PiRun | None = None,
    tarball: Path | None = None,
    siblings: tuple[pc.PackageContract, ...] = (),
) -> pc.ComputerUseEvidence:
    """Run `scenario_computer_use` against a faked Pi, provider and host platform.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        monkeypatch (pytest.MonkeyPatch): Patches `run_pi`, `host_platform` and the provider.
        platform (str): Simulated `sys.platform`.
        tools (list[str]): Tools the parent request declares.
        result (pc.PiRun | None): Faked `pi` run; defaults to a clean one.
        tarball (Path | None): Packed tarball; defaults to a valid helper pair.
        siblings (tuple[pc.PackageContract, ...]): Sibling contracts.

    Returns:
        pc.ComputerUseEvidence: The scenario's evidence.
    """
    monkeypatch.setattr(pc, "run_pi", lambda *args, **kwargs: result or pc.PiRun(0, (), "", ""))
    monkeypatch.setattr(pc, "host_platform", lambda: platform)
    root = Path(tempfile.mkdtemp(dir=tmp_path))
    packed = tarball or helper_tarball(root / "x.tgz")
    ctx = pc.Context(
        Path("pi"),
        pc.Sandbox(root / "sandbox", pc.locate_tools()),
        root / "installed",
        pc.PackedArtifact(pc.COMPUTER_USE_CONTRACT, packed, "1.0.0", "sha512-x", "0" * 40, 1, ()),
        root / "work",
        siblings,
    )
    ctx.work.mkdir()
    monkeypatch.setattr(pc.Context, "provider_session", lambda self, script, routes=(): StubProvider(tools))
    return pc.scenario_computer_use(ctx)


def test_scenario_computer_use_expects_all_13_tools_on_darwin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Darwin requires the 13-tool set and records platform, helpers and both NOT RUN items."""
    evidence = run_computer_use_scenario(tmp_path, monkeypatch, platform="darwin", tools=CU_ALL_TOOLS)
    assert evidence["platform"] == "darwin"
    assert evidence["tools"] == CU_ALL_TOOLS
    assert len(evidence["tools"]) == 13
    assert evidence["helpers"]["arm64"] == "Mach-O arm64 cputype 0x100000c mode 0755"
    assert evidence["helpers"]["x64"] == "Mach-O x64 cputype 0x1000007 mode 0755"
    assert evidence["postinstall"] == "NOT RUN"
    assert evidence["native_desktop"] == "NOT RUN"


def test_scenario_computer_use_expects_exactly_11_tools_off_darwin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Linux requires the 11-tool set, and the desktop tools must NOT be offered there."""
    evidence = run_computer_use_scenario(tmp_path, monkeypatch, platform="linux", tools=CU_NON_DARWIN_TOOLS)
    assert evidence["platform"] == "linux"
    assert evidence["tools"] == CU_NON_DARWIN_TOOLS
    assert len(evidence["tools"]) == 11
    with pytest.raises(pc.ContractError, match=r"must not offer.*desktop_input"):
        run_computer_use_scenario(tmp_path, monkeypatch, platform="linux", tools=CU_ALL_TOOLS)


def test_scenario_computer_use_names_the_missing_tool(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Darwin without `desktop_input` fails naming it; Linux without `act_ui` fails naming it."""
    with pytest.raises(pc.ContractError, match=r"tools not offered.*desktop_input"):
        run_computer_use_scenario(
            tmp_path, monkeypatch, platform="darwin", tools=[t for t in CU_ALL_TOOLS if t != "desktop_input"]
        )
    with pytest.raises(pc.ContractError, match=r"tools not offered.*act_ui"):
        run_computer_use_scenario(
            tmp_path, monkeypatch, platform="linux", tools=[t for t in CU_NON_DARWIN_TOOLS if t != "act_ui"]
        )


def test_scenario_computer_use_reports_load_failure_with_stderr_tail(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failing load surfaces the exit code, the platform and the stderr tail."""
    broken = pc.PiRun(1, (), "", "Error: Cannot find module 'typebox'")
    with pytest.raises(pc.ContractError, match="pi exited 1") as excinfo:
        run_computer_use_scenario(
            tmp_path, monkeypatch, platform="linux", tools=CU_NON_DARWIN_TOOLS, result=broken
        )
    assert "Cannot find module 'typebox'" in str(excinfo.value)
    assert "(linux)" in str(excinfo.value)


def test_scenario_computer_use_rejects_sibling_tools_and_no_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A sibling's tool in the request fails, and so does a provider that saw no request."""
    with pytest.raises(pc.ContractError, match=r"sibling tools present.*git_status"):
        run_computer_use_scenario(
            tmp_path,
            monkeypatch,
            platform="linux",
            tools=[*CU_NON_DARWIN_TOOLS, "git_status"],
            siblings=(DEV_TOOLS,),
        )
    with pytest.raises(pc.ContractError, match="received no request"):
        run_computer_use_scenario(tmp_path, monkeypatch, platform="linux", tools=[])


@pytest.mark.parametrize(
    ("overrides", "drop", "message"),
    [
        ({"arm64": (macho(CU_CPU["x64"]), 0o755)}, None, "arm64/bridge has cputype 0x1000007"),
        ({"x64": (macho(CU_CPU["arm64"]), 0o755)}, None, "x64/bridge has cputype 0x100000c"),
        ({"arm64": (macho(CU_CPU["arm64"]), 0o644)}, None, "mode 0644, expected 0755"),
        ({"x64": (macho(CU_CPU["x64"]), 0o775)}, None, "mode 0775, expected 0755"),
        ({"x64": (b"#!/bin/sh\n" + b"\0" * 12, 0o755)}, None, "not a 64-bit little-endian Mach-O"),
        (
            {"arm64": (macho(CU_CPU["arm64"], b"\xca\xfe\xba\xbe"), 0o755)},
            None,
            "not a 64-bit little-endian Mach-O.*cafebabe",
        ),
        ({}, "x64", "has no 'prebuilt/macos/x64/bridge'"),
    ],
)
def test_scenario_computer_use_rejects_bad_helpers(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    overrides: dict[str, tuple[bytes, int]],
    drop: str | None,
    message: str,
) -> None:
    """Wrong arch, wrong mode, non-Mach-O, fat and missing helpers each fail with a specific message."""
    tarball = helper_tarball(tmp_path / "bad.tgz", overrides=overrides, drop=drop)
    with pytest.raises(pc.ContractError, match=message):
        run_computer_use_scenario(
            tmp_path, monkeypatch, platform="darwin", tools=CU_ALL_TOOLS, tarball=tarball
        )


def test_computer_use_expected_tools_split_by_platform() -> None:
    """Only darwin includes the two desktop tools."""
    assert pc.computer_use_expected_tools("darwin") == pc.COMPUTER_USE_CONTRACT.exposes_tools
    assert pc.computer_use_expected_tools("win32") == pc.computer_use_expected_tools("linux")
    assert not pc.computer_use_expected_tools("linux") & pc.COMPUTER_USE_DESKTOP_TOOLS


def test_shared_runner_report_records_computer_use_not_run(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Success writes `--report` and prints the same JSON, both recording `postinstall` NOT RUN."""
    evidence = {
        "platform": "linux",
        "tools": ["find_roots"],
        "helpers": {"arm64": "Mach-O arm64", "x64": "Mach-O x64"},
        "helper_sources": ["native/macos/bridge.swift"],
        "postinstall": "NOT RUN",
        "postinstall_reason": "ignore-scripts",
        "native_desktop": "NOT RUN",
        "native_desktop_reason": "no desktop",
    }
    entry = GOOD_ENTRY | {"tarball": "nredd-pi-computer-use-0.3.0.tgz", "evidence": evidence}
    report = pc.validate_report(good_report({"@nredd/pi-computer-use": entry}))
    run = Mock(return_value=report)
    monkeypatch.setattr(nr, "run_stock_contract", run)
    path = tmp_path / "report.json"
    assert (
        spc.main(
            ["--package", "@nredd/pi-computer-use", "--stock-prefix", str(tmp_path), "--report", str(path)]
        )
        == 0
    )
    run.assert_called_once()
    assert not run.call_args.args[0].exists()
    written = json.loads(path.read_text())
    assert written == json.loads(capsys.readouterr().out)
    assert written["packages"]["@nredd/pi-computer-use"]["evidence"]["postinstall"] == "NOT RUN"


def cu_report() -> pc.ContractReport:
    """Build a computer-use-shaped report whose evidence records two NOT RUN items.

    Returns:
        pc.ContractReport: Validated report.
    """
    evidence = {
        "platform": "linux",
        "tools": ["find_roots"],
        "helpers": {"arm64": "Mach-O arm64", "x64": "Mach-O x64"},
        "helper_sources": ["native/macos/bridge.swift"],
        "postinstall": "NOT RUN",
        "postinstall_reason": "ignore-scripts",
        "native_desktop": "NOT RUN",
        "native_desktop_reason": "no desktop",
    }
    entry = GOOD_ENTRY | {"tarball": "nredd-pi-computer-use-0.3.0.tgz", "evidence": evidence}
    return pc.validate_report(good_report({"@nredd/pi-computer-use": entry}))


def test_shared_runner_logs_not_run_items(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """NOT RUN evidence is disclosed in the success log with its reasons."""
    monkeypatch.setattr(nr, "run_stock_contract", lambda *args, **kwargs: cu_report())
    with caplog.at_level("INFO"):
        assert spc.main(["--package", "@nredd/pi-computer-use", "--stock-prefix", str(tmp_path)]) == 0
    assert (
        "computer-use package contract: passed; NOT RUN: postinstall (ignore-scripts), "
        "native_desktop (no desktop)"
    ) in caplog.text


def test_shared_runner_plain_pass_without_not_run(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Evidence without NOT RUN entries logs a plain pass."""
    report = pc.validate_report(good_report())
    name = next(iter(report.packages))
    monkeypatch.setattr(nr, "run_stock_contract", lambda *args, **kwargs: report)
    with caplog.at_level("INFO"):
        assert spc.main(["--package", name, "--stock-prefix", str(tmp_path)]) == 0
    assert "package contract: passed" in caplog.text
    assert "NOT RUN" not in caplog.text


def test_computer_use_make_help_discloses_not_run() -> None:
    """The Makefile help line for the computer-use gate says what is NOT RUN."""
    lines = (pc.REPO_ROOT / "Makefile").read_text().splitlines()
    (line,) = (item for item in lines if item.startswith("check-computer-use-package-contract:"))
    assert "NOT RUN" in line


@pytest.mark.parametrize("error", [pc.ContractError("bad"), nr.ReleaseError("bad")])
def test_shared_runner_failure_exits_one_without_report(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, error: Exception
) -> None:
    """A contract or release error exits 1 and writes no report."""

    run = Mock(side_effect=error)
    monkeypatch.setattr(nr, "run_stock_contract", run)
    path = tmp_path / "report.json"
    argv = ["--package", "@nredd/pi-computer-use", "--stock-prefix", str(tmp_path), "--report", str(path)]
    assert spc.main(argv) == 1
    run.assert_called_once()
    assert not run.call_args.args[0].exists()
    assert not path.exists()


def test_shared_runner_unknown_package_exits_before_packing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """An undeclared package exits 1 without running the stock contract."""

    boom = Mock(side_effect=AssertionError("must not pack"))
    monkeypatch.setattr(nr, "run_stock_contract", boom)
    assert spc.main(["--package", "@nredd/nope", "--stock-prefix", str(tmp_path)]) == 1
    boom.assert_not_called()


def test_shared_runner_script_exits_with_main_status(tmp_path: Path) -> None:
    """Running the shared runner as a script exits with `main`'s status code."""
    done = subprocess.run(
        [sys.executable, spc.__file__, "--package", "@nredd/nope", "--stock-prefix", str(tmp_path)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert done.returncode == 1
    assert "no release descriptor for '@nredd/nope'" in done.stderr


@pytest.mark.parametrize("platform", ["darwin", "linux"])
def test_computer_use_source_only_payload_is_explicitly_platform_scoped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, platform: str
) -> None:
    """Only non-macOS source packs may omit both bridges; partial payloads always fail.

    Parameters:
        tmp_path (Path): Disposable packed-package directory.
        monkeypatch (pytest.MonkeyPatch): Simulate the host and isolate the Pi/provider boundary.
        platform (str): Host platform whose native-payload contract is exercised.

    Returns:
        None: Complete payloads are enforced or explicitly reported as source-only.

    Raises:
        AssertionError: A partial payload is accepted or platform-specific evidence is incorrect.
        pc.ContractError: The source-only non-macOS fixture unexpectedly violates its contract.
    """
    monkeypatch.setattr(pc, "host_platform", lambda: platform)
    packed = [
        name for name in pc.COMPUTER_USE_CONTRACT.packed_files if not name.startswith("prebuilt/macos/")
    ]
    problems = pc.audit_files(pc.COMPUTER_USE_CONTRACT, packed)
    assert bool(problems) == (platform == "darwin")
    assert pc.audit_files(pc.COMPUTER_USE_CONTRACT, [*packed, "prebuilt/macos/arm64/bridge"])
    tarball = helper_tarball(tmp_path / "source-only.tgz", drop="all")
    if platform == "darwin":
        with pytest.raises(pc.ContractError, match="prebuilt/macos/arm64/bridge"):
            run_computer_use_scenario(
                tmp_path, monkeypatch, platform=platform, tools=CU_ALL_TOOLS, tarball=tarball
            )
    else:
        evidence = run_computer_use_scenario(
            tmp_path, monkeypatch, platform=platform, tools=CU_NON_DARWIN_TOOLS, tarball=tarball
        )
        assert evidence["helpers"] == dict.fromkeys(CU_CPU, "NOT RUN: source-only non-macOS pack")


def test_audit_files_computer_use_exact_payload() -> None:
    """The pinned payload passes; stray, missing and duplicated paths are each reported."""
    packed = list(pc.COMPUTER_USE_CONTRACT.packed_files)
    assert len(packed) == 59
    assert "src/platform/reply-lost.ts" in packed
    assert "native/linux/bridge-rs/src/x11/release_journal.rs" in packed
    assert pc.audit_files(pc.COMPUTER_USE_CONTRACT, [*packed]) == []
    assert pc.audit_files(pc.COMPUTER_USE_CONTRACT, [*packed, "src/stray.ts"])
    stamp = "src/platform/macos/helper-build.mjs"
    missing = pc.audit_files(pc.COMPUTER_USE_CONTRACT, [name for name in packed if name != stamp])
    assert any(stamp in problem for problem in missing)
    duplicated = pc.audit_files(pc.COMPUTER_USE_CONTRACT, [*packed, "src/view.ts"])
    assert any("listed 2 times" in problem for problem in duplicated)


@pytest.mark.parametrize(
    "stray",
    [
        "native/linux/bridge-rs/target/release/linux-bridge",
        "native/linux/bridge-rs/tests/protocol_tests.rs",
        "native/linux/bridge-rs/.gitignore",
        "prebuilt/linux/x64/linux-bridge",
    ],
)
def test_audit_files_computer_use_rejects_linux_build_output(stray: str) -> None:
    """Only locked Linux crate source ships; build output, crate tests and prebuilts are rejected."""
    packed = list(pc.COMPUTER_USE_CONTRACT.packed_files)
    assert any(stray in problem for problem in pc.audit_files(pc.COMPUTER_USE_CONTRACT, [*packed, stray]))


@pytest.mark.parametrize("source", ["agent_cursor_motion.swift", "activity_glow.swift"])
def test_scenario_computer_use_rejects_unpacked_helper_source(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, source: str
) -> None:
    """Every helper source, including upstream activity glow, must ship with its build scripts."""
    tarball = helper_tarball(tmp_path / "bad.tgz", omit_source=source)
    with pytest.raises(pc.ContractError, match=rf"no 'native/macos/{re.escape(source)}'"):
        run_computer_use_scenario(
            tmp_path, monkeypatch, platform="darwin", tools=CU_ALL_TOOLS, tarball=tarball
        )


def test_scenario_computer_use_rejects_script_without_source_list(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A packed script whose source list cannot be found is a contract error, not a silent pass."""
    tarball = helper_tarball(tmp_path / "bad.tgz", setup_script="// no list\n")
    with pytest.raises(pc.ContractError, match="has no 'helperSourcePaths' helper source list"):
        run_computer_use_scenario(
            tmp_path, monkeypatch, platform="darwin", tools=CU_ALL_TOOLS, tarball=tarball
        )


def test_scenario_computer_use_parses_mixed_quote_helper_sources(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every literal Swift source, including single-quoted entries, is verified in the tarball."""
    setup_script = (
        "const helperSourcePaths = ['activity_glow.swift', 'agent_cursor.swift', "
        "\"agent_cursor_motion.swift\", 'bridge.swift']\n"
        ".map(f);\n"
    )
    tarball = helper_tarball(tmp_path / "mixed.tgz", setup_script=setup_script)
    evidence = run_computer_use_scenario(
        tmp_path, monkeypatch, platform="darwin", tools=CU_ALL_TOOLS, tarball=tarball
    )
    assert evidence["helper_sources"] == [f"native/macos/{name}" for name in CU_SWIFT]


@pytest.mark.parametrize("script", sorted(pc.HELPER_SOURCE_LIST_DECLARATIONS))
def test_parse_helper_source_list_reads_the_real_shipped_scripts(script: str) -> None:
    """The contract parses the REAL `packages/computer-use` scripts, so a rename or reshape fails here.

    Synthetic fixtures alone hid a source-list rename until the packed-tarball contract ran.
    """
    source = (pc.REPO_ROOT / "packages" / "computer-use" / script).read_text()
    names = pc.parse_helper_source_list(script, source)
    assert "bridge.swift" in names
    for name in names:
        assert (pc.REPO_ROOT / "packages" / "computer-use" / "native" / "macos" / name).is_file()


@pytest.mark.parametrize(
    ("setup_script", "build_script", "message"),
    [
        ('const helperSourcePaths = ["bridge.swift", extra]\n.map(f);\n', None, "unsupported token"),
        ('const macosSourcePaths = ["bridge.swift"]\n.map(f);\n', None, "helperSourcePaths"),
        (None, 'const helperSourcePaths = ["bridge.swift"]\n.map(f);\n', "macosHelperSourcePaths"),
        (
            None,
            'export const macosHelperSourcePaths = ["activity_glow.swift", "agent_cursor.swift", '
            '"agent_cursor_motion.swift", "bridge.swift", "scratch.swift"]\n.map(f);\n',
            "packed helper source lists differ",
        ),
    ],
    ids=["expression", "setup-wrong-variable", "build-wrong-variable", "lists-differ"],
)
def test_scenario_computer_use_rejects_unsupported_or_wrong_helper_source_declaration(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    setup_script: str | None,
    build_script: str | None,
    message: str,
) -> None:
    """Only each script's complete expected literal source list is accepted."""
    tarball = helper_tarball(tmp_path / "bad.tgz", setup_script=setup_script, build_script=build_script)
    with pytest.raises(pc.ContractError, match=message):
        run_computer_use_scenario(
            tmp_path, monkeypatch, platform="darwin", tools=CU_ALL_TOOLS, tarball=tarball
        )


def stub_npm_install(
    monkeypatch: pytest.MonkeyPatch, modules: list[str], calls: list[list[str]], envs: list[dict[str, str]]
) -> None:
    """Replace `run` with an `npm install` that materializes `modules` and a matching lockfile.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Patches `pc.run`.
        modules (list[str]): `node_modules` entries to create, e.g. `@nredd/pi-dev-tools`.
        calls (list[list[str]]): Receives each argument vector.
        envs (list[dict[str, str]]): Receives each environment.
    """

    real_run = pc.run

    def fake_run(cmd: Any, *, env: dict[str, str], cwd: Path, **kwargs: Any) -> Any:
        """Record the npm call and lay out `node_modules` plus a lockfile for `modules`.

        `node` (the real semver range check) passes through.

        Parameters:
            cmd (Any): npm argv.
            env (dict[str, str]): subprocess environment.
            cwd (Path): install directory.
            **kwargs (Any): other `run` options.

        Returns:
            Any: The real result for `node`, else `None`.
        """
        if Path(cmd[0]).name == "node":
            return real_run(cmd, env=env, cwd=cwd, **kwargs)
        calls.append([str(part) for part in cmd])
        envs.append(env)
        packages: dict[str, object] = {"": {}}
        versions = {name: spec.lstrip("^") for name, spec in pc.SUBAGENTS_CONTRACT.runtime_dependencies}
        for module in modules:
            dependencies = (
                dict(pc.SUBAGENTS_CONTRACT.runtime_dependencies)
                if module == pc.SUBAGENTS_CONTRACT.name
                else {}
            )
            (cwd / "node_modules" / module).mkdir(parents=True)
            (cwd / "node_modules" / module / "package.json").write_text(
                json.dumps(
                    {"name": module, "version": versions.get(module, "1.0.0"), "dependencies": dependencies}
                )
            )
            packages[f"node_modules/{module}"] = {"dependencies": dependencies}
        (cwd / "package-lock.json").write_text(json.dumps({"packages": packages}))
        return None

    monkeypatch.setattr(pc, "run", fake_run)


@pytest.mark.parametrize(
    ("contract", "modules", "offline"),
    [
        (pc.SUBAGENTS_CONTRACT, ["@nredd/pi-subagents", "croner", "nanoid"], False),
        (pc.CONTRACTS[2], ["@nredd/pi-subscription-router"], True),
    ],
    ids=["registry", "offline"],
)
def test_install_alone_offline_flag_follows_runtime_dependencies(
    tmp_path: Path,
    sandbox: pc.Sandbox,
    monkeypatch: pytest.MonkeyPatch,
    *,
    contract: pc.PackageContract,
    modules: list[str],
    offline: bool,
) -> None:
    """Only a contract with declared runtime dependencies may touch the registry."""
    calls: list[list[str]] = []
    envs: list[dict[str, str]] = []
    stub_npm_install(monkeypatch, modules, calls, envs)
    artifact = pc.PackedArtifact(contract, tmp_path / "x.tgz", "1.0.0", "sha512-x", "0" * 40, 1, ())
    installed = pc.install_alone(artifact, sandbox, tmp_path / "project")
    assert installed == tmp_path / "project" / "node_modules" / contract.name
    assert ("--offline" in calls[0]) is offline
    assert (envs[0].get("HTTP_PROXY") == "") is (not offline)


def test_install_alone_rejects_an_undeclared_module(
    tmp_path: Path, sandbox: pc.Sandbox, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A module that is not a declared dependency fails the install even on the registry branch."""
    stub_npm_install(monkeypatch, ["@nredd/pi-subagents", "croner", "nanoid", "left-pad"], [], [])
    artifact = pc.PackedArtifact(
        pc.SUBAGENTS_CONTRACT, tmp_path / "x.tgz", "1.0.0", "sha512-x", "0" * 40, 1, ()
    )
    with pytest.raises(pc.ContractError, match="lockfile paths differ"):
        pc.install_alone(artifact, sandbox, tmp_path / "project")


def plan_mode_files(chunk: str = "AAAAAAA1", ui: str = "BBBBBBB2") -> list[str]:
    """Return a conforming Plan-mode tarball listing with the given chunk hashes.

    Parameters:
        chunk (str): Hash of the shared chunk.
        ui (str): Hash of the interactive UI chunk.

    Returns:
        list[str]: Packed paths.
    """
    return [
        *pc.PLAN_MODE_CONTRACT.packed_files,
        f"dist/chunks/chunk-{chunk}.ts",
        f"dist/chunks/chunk-{chunk}.ts.map",
        f"dist/chunks/interactive-ui-{ui}.ts",
        f"dist/chunks/interactive-ui-{ui}.ts.map",
    ]


def test_audit_files_accepts_rebuilt_chunk_hashes() -> None:
    """Any 8-character hash passes: a rebuild is fine."""
    assert pc.audit_files(pc.PLAN_MODE_CONTRACT, plan_mode_files()) == []
    assert pc.audit_files(pc.PLAN_MODE_CONTRACT, plan_mode_files("Z9Z9Z9Z9", "0A0A0A0A")) == []


@pytest.mark.parametrize(
    ("mutate", "message"),
    [
        (lambda f: [n for n in f if not n.startswith("dist/chunks/chunk-")], "expected 1 packed file"),
        (lambda f: [*f, "dist/chunks/chunk-CCCCCCC3.ts"], "expected 1 packed file"),
        (lambda f: [*f, "dist/chunks/x.ts"], "'dist/chunks/x.ts' is not in the"),
        (lambda f: [n for n in f if n != "src/state.ts"], "'src/state.ts' required by"),
        (lambda f: [*f, "src/state.ts"], "'src/state.ts' is listed 2 times"),
        (lambda f: [*f, f[-1]], "is listed 2 times"),
        (lambda f: [n for n in f if n != "dist/chunks/chunk-AAAAAAA1.ts"], "has no 'dist/chunks/chunk-"),
        (lambda f: [n.replace("AAAAAAA1", "SHORT") for n in f], "expected 1 packed file"),
    ],
    ids=["count-0", "count-2", "stray", "missing", "dup-fixed", "dup-pattern", "map-unpaired", "hash-width"],
)
def test_audit_files_rejects_plan_mode_payload_drift(
    mutate: Callable[[list[str]], list[str]], message: str
) -> None:
    """Each packed-payload violation is reported.

    Parameters:
        mutate (Callable[[list[str]], list[str]]): Edits a conforming listing.
        message (str): Expected problem fragment.
    """
    problems = pc.audit_files(pc.PLAN_MODE_CONTRACT, mutate(plan_mode_files()))
    assert any(message in problem for problem in problems), problems


def test_audit_chunk_graph_requires_reachability_from_index() -> None:
    """A hash-shaped but unreferenced chunk is an orphan; reachable ones pass, transitively."""
    files = plan_mode_files()
    imports = {
        "dist/index.ts": pc.FileImports(
            specifiers=["./chunks/chunk-AAAAAAA1.ts", "./chunks/interactive-ui-BBBBBBB2.ts"], diagnostics=[]
        ),
        "dist/chunks/interactive-ui-BBBBBBB2.ts": pc.FileImports(
            specifiers=["./chunk-AAAAAAA1.ts"], diagnostics=[]
        ),
    }
    assert pc.audit_chunk_graph(pc.PLAN_MODE_CONTRACT, files, imports) == []
    orphan = {
        "dist/index.ts": imports["dist/index.ts"].model_copy(
            update={"specifiers": ["./chunks/chunk-AAAAAAA1.ts"]}
        )
    }
    problems = pc.audit_chunk_graph(pc.PLAN_MODE_CONTRACT, files, orphan)
    assert problems == [
        "packed chunk 'dist/chunks/interactive-ui-BBBBBBB2.ts' is not reachable from 'dist/index.ts' "
        "by relative imports"
    ]
    transitive = {
        **imports,
        "dist/index.ts": orphan["dist/index.ts"].model_copy(
            update={"specifiers": ["./chunks/interactive-ui-BBBBBBB2.ts"]}
        ),
    }
    assert pc.audit_chunk_graph(pc.PLAN_MODE_CONTRACT, files, transitive) == []
    through_non_chunk = {
        "dist/index.ts": pc.FileImports(specifiers=["./loader.ts"], diagnostics=[]),
        "dist/loader.ts": pc.FileImports(specifiers=["./chunks/chunk-AAAAAAA1.ts"], diagnostics=[]),
        "dist/chunks/chunk-AAAAAAA1.ts": pc.FileImports(
            specifiers=["./interactive-ui-BBBBBBB2.ts"], diagnostics=[]
        ),
    }
    assert pc.audit_chunk_graph(pc.PLAN_MODE_CONTRACT, [*files, "dist/loader.ts"], through_non_chunk) == []
    bare = {
        "dist/index.ts": pc.FileImports(
            specifiers=["node:path", "dist/chunks/chunk-AAAAAAA1.ts"], diagnostics=[]
        )
    }
    assert len(pc.audit_chunk_graph(pc.PLAN_MODE_CONTRACT, files, bare)) == 2


def test_audit_tarball_checks_the_chunk_graph_of_a_patterned_contract(tmp_path: Path) -> None:
    """A contract with hashed chunk patterns gets the reachability audit over the real import scan.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    files = plan_mode_files()
    tarball = make_tarball(tmp_path / "plan.tgz", dict.fromkeys(files, b"export {};\n"))
    artifact = pc.PackedArtifact(
        pc.PLAN_MODE_CONTRACT, tarball, "1.0.0", INTEGRITY, "a" * 40, 1, tuple(files)
    )
    problems = pc.audit_tarball(artifact, ROOT_LICENSE, pc.locate_executable("node"))
    assert [problem for problem in problems if "is not reachable" in problem] == [
        f"packed chunk '{name}' is not reachable from 'dist/index.ts' by relative imports"
        for name in ("dist/chunks/chunk-AAAAAAA1.ts", "dist/chunks/interactive-ui-BBBBBBB2.ts")
    ]


def test_run_own_group_returns_the_captured_streams(tmp_path: Path) -> None:
    """A leader that exits on its own is returned like `subprocess.run`, and nothing is signalled.

    Parameters:
        tmp_path (Path): Working directory.
    """
    done = pc.run(
        [Path("/bin/sh"), "-c", "echo out; echo err >&2"], env={}, cwd=tmp_path, timeout=30, own_group=True
    )
    assert (done.returncode, done.stdout, done.stderr) == (0, "out\n", "err\n")


def test_locate_executable_refuses_a_missing_tool(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """A tool absent from `PATH` is a contract error, not a `None` path.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Empty `PATH`.
        tmp_path (Path): Empty directory standing in for `PATH`.
    """
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(pc.ContractError, match="`node` not found on PATH"):
        pc.locate_executable("node")


def test_stock_pi_matches_reviewed_npm_pin() -> None:
    """The contract must select the reviewed upstream tarball, not just its version."""
    pin = json.loads((pc.REPO_ROOT / f"release/upstream/pi-{pc.STOCK_PI_VERSION}.json").read_text())
    assert pin["tag"] == f"v{pc.STOCK_PI_VERSION}"
    package = pc.STOCK_PI_PACKAGE.replace("@", "%40")
    assert pin["npm"]["subject"] == f"pkg:npm/{package}@{pc.STOCK_PI_VERSION}"
    digest = bytes.fromhex(pin["npm"]["sha512"])
    assert "sha512-" + base64.b64encode(digest).decode() == pc.STOCK_PI_INTEGRITY
    assert pc.DEFAULT_STOCK_PREFIX.name == f"pi-stock-{pc.STOCK_PI_VERSION}"


def write_stock_lock(prefix: Path, version: str, integrity: str) -> None:
    """Write a stock-Pi `package-lock.json` locking `version` / `integrity`.

    Parameters:
        prefix (Path): Install directory.
        version (str): Locked version.
        integrity (str): Locked integrity.
    """
    prefix.mkdir(parents=True, exist_ok=True)
    entry = {"version": version, "integrity": integrity}
    lock = {"packages": {f"node_modules/{pc.STOCK_PI_PACKAGE}": entry}}
    (prefix / "package-lock.json").write_text(json.dumps(lock))


def test_verify_stock_pi_refuses_another_locked_artifact(tmp_path: Path, sandbox: pc.Sandbox) -> None:
    """A lockfile pinning any other version or integrity fails before Pi runs.

    Parameters:
        tmp_path (Path): Install directory root.
        sandbox (pc.Sandbox): Scrubbed environment.
    """
    write_stock_lock(tmp_path / "stock", "0.0.1", pc.STOCK_PI_INTEGRITY)
    with pytest.raises(pc.ContractError, match=r"is '0\.0\.1' / .*expected"):
        pc.verify_stock_pi(tmp_path / "stock", tmp_path / "never-run-pi", sandbox)
    write_stock_lock(tmp_path / "stock", pc.STOCK_PI_VERSION, OTHER_INTEGRITY)
    with pytest.raises(pc.ContractError, match=re.escape(OTHER_INTEGRITY)):
        pc.verify_stock_pi(tmp_path / "stock", tmp_path / "never-run-pi", sandbox)


def test_verify_stock_pi_refuses_another_reported_version(tmp_path: Path, sandbox: pc.Sandbox) -> None:
    """The pinned lock is not enough: `pi --version` must report the pin too.

    Parameters:
        tmp_path (Path): Install directory root.
        sandbox (pc.Sandbox): Scrubbed environment.
    """
    prefix = tmp_path / "stock"
    write_stock_lock(prefix, pc.STOCK_PI_VERSION, pc.STOCK_PI_INTEGRITY)
    pi_bin = prefix / "pi"
    pi_bin.write_text("#!/bin/sh\necho 9.9.9\n")
    pi_bin.chmod(0o755)
    with pytest.raises(pc.ContractError, match=re.escape("`pi --version` reported '9.9.9'")):
        pc.verify_stock_pi(prefix, pi_bin, sandbox)


def lying_npm_pack(
    tmp_path: Path,
    sandbox: pc.Sandbox,
    manifest: dict[str, str],
    listed: list[str],
    stdout: str | None = None,
) -> pc.Sandbox:
    """Build a sandbox whose fake `npm pack` copies a real tarball and prints a chosen report.

    The report carries the tarball's true digests, so only the varied field can disagree.

    Parameters:
        tmp_path (Path): Scratch root.
        sandbox (pc.Sandbox): Source of the real `node` and `git`.
        manifest (dict[str, str]): Packed `package.json`.
        listed (list[str]): Files the report claims.
        stdout (str | None): Raw report text replacing the well-formed one.

    Returns:
        pc.Sandbox: Sandbox using the fake `npm`.
    """
    tarball = make_tarball(tmp_path / "fixture.tgz", {"package.json": json.dumps(manifest).encode()})
    data = tarball.read_bytes()
    entry = {
        "filename": "x-1.0.0.tgz",
        "integrity": "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode(),
        "shasum": hashlib.sha1(data, usedforsecurity=False).hexdigest(),
        "files": [{"path": name} for name in listed],
    }
    payload = tmp_path / "payload.json"
    payload.write_text(json.dumps([entry]) if stdout is None else stdout)
    fake_npm = tmp_path / "npm"
    fake_npm.write_text(f'#!/bin/sh\ncp "{tarball}" "$5/x-1.0.0.tgz"\ncat "{payload}"\n')
    fake_npm.chmod(0o755)
    (tmp_path / "out").mkdir()
    return pc.Sandbox(tmp_path / "liar", pc.Tools(sandbox.tools.node, fake_npm, sandbox.tools.git))


@pytest.mark.parametrize(
    ("manifest", "listed", "stdout", "message"),
    [
        (
            {"name": "x", "version": "1.0.0"},
            ["package.json"],
            "not json",
            "Unparseable `npm pack --json` output",
        ),
        ({"name": "x", "version": "1.0.0"}, ["package.json"], "[]", "Unparseable `npm pack --json` output"),
        (
            {"name": "x", "version": "1.0.0"},
            ["other.json"],
            None,
            "file list for .* disagrees with its tarball",
        ),
        ({"name": "x"}, ["package.json"], None, "Packed `package.json` of .* has no usable identity"),
    ],
    ids=["not-json", "no-entry", "file-list", "no-version"],
)
def test_pack_rejects_inconsistent_npm_reports(
    tmp_path: Path,
    sandbox: pc.Sandbox,
    manifest: dict[str, str],
    listed: list[str],
    *,
    stdout: str | None,
    message: str,
) -> None:
    """Malformed output, a disagreeing file list and an identity-less manifest never become artifacts.

    Parameters:
        tmp_path (Path): Scratch root.
        sandbox (pc.Sandbox): Scrubbed environment.
        manifest (dict[str, str]): Packed `package.json`.
        listed (list[str]): Files the report claims.
        stdout (str | None): Raw report replacing the well-formed one.
        message (str): Expected failure.
    """
    liar = lying_npm_pack(tmp_path, sandbox, manifest, listed, stdout)
    with pytest.raises(pc.ContractError, match=message):
        pc.pack(DEV_TOOLS, tmp_path / "out", liar, tmp_path)


def directory_member_tarball(path: Path, name: str) -> Path:
    """Write a tarball whose `package/<name>` is a directory, not a file.

    Parameters:
        path (Path): Destination.
        name (str): Member path under `package/`.

    Returns:
        Path: `path`.
    """
    with tarfile.open(path, "w:gz") as tar:
        member = tarfile.TarInfo(f"package/{name}")
        member.type = tarfile.DIRTYPE
        tar.addfile(member)
    return path


def test_read_member_refuses_a_non_regular_member(tmp_path: Path) -> None:
    """A directory under the requested name is not file content.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    tarball = directory_member_tarball(tmp_path / "x.tgz", "LICENSE")
    with pytest.raises(pc.ContractError, match=re.escape("'x.tgz:LICENSE' is not a regular file")):
        pc.read_member(tarball, "LICENSE")


def test_macos_helper_refuses_a_non_regular_member(tmp_path: Path) -> None:
    """A directory where the helper binary belongs is rejected before its header is read.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
    """
    tarball = directory_member_tarball(tmp_path / "cu.tgz", "prebuilt/macos/arm64/bridge")
    with pytest.raises(
        pc.ContractError, match=re.escape("'cu.tgz:prebuilt/macos/arm64/bridge' is not a regular file")
    ):
        pc.check_macos_helper(tarball, "arm64")


@pytest.mark.parametrize(
    ("stdout", "message"),
    [
        ('{"files": {"src/a.ts": {"specifiers": []}}}', "Malformed `import_audit.ts` output"),
        ('{"files": {}}', r"`import_audit.ts` returned \[\] for \['src/a.ts'\]"),
    ],
    ids=["malformed", "missing-file"],
)
def test_scan_imports_refuses_inconsistent_helper_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stdout: str, message: str
) -> None:
    """The batched parser must answer for exactly the submitted files in the documented shape.

    Parameters:
        tmp_path (Path): Stands in for the `node` directory.
        monkeypatch (pytest.MonkeyPatch): Replaces the helper run.
        stdout (str): Helper output.
        message (str): Expected failure.
    """
    monkeypatch.setattr(pc, "run", lambda *_args, **_kwargs: SimpleNamespace(stdout=stdout))
    with pytest.raises(pc.ContractError, match=message):
        pc.scan_imports({"src/a.ts": "export {};"}, tmp_path / "node")


@pytest.mark.parametrize("nested", [False, True], ids=["scoped-member", "nested-node-modules"])
def test_walk_installed_entries_refuses_symlinked_members(tmp_path: Path, *, nested: bool) -> None:
    """A symlinked scoped package or nested `node_modules` could smuggle a host copy in.

    Parameters:
        tmp_path (Path): Pytest temporary directory.
        nested (bool): Link a package's nested `node_modules` instead of a scoped package.
    """
    modules = tmp_path / "node_modules"
    target = tmp_path / "elsewhere"
    target.mkdir()
    if nested:
        (modules / "pkg").mkdir(parents=True)
        (modules / "pkg" / "node_modules").symlink_to(target, target_is_directory=True)
        path = "node_modules/pkg/node_modules"
    else:
        (modules / "@scope").mkdir(parents=True)
        (modules / "@scope" / "pkg").symlink_to(target, target_is_directory=True)
        path = "node_modules/@scope/pkg"
    with pytest.raises(pc.ContractError, match=f"Symlinked `node_modules` entry is not allowed: '{path}'"):
        pc.walk_installed_entries(modules)


@pytest.mark.parametrize(
    ("nested", "locked", "message"),
    [(True, True, "ships a nested `node_modules`"), (False, False, "is absent from its install lockfile")],
    ids=["nested", "unlocked"],
)
def test_install_alone_refuses_nested_or_unlocked_package(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, nested: bool, locked: bool, message: str
) -> None:
    """The installed package ships no `node_modules` of its own and is recorded in the lockfile.

    Parameters:
        tmp_path (Path): Temporary installation root.
        monkeypatch (pytest.MonkeyPatch): Subprocess substitution.
        nested (bool): Install a nested `node_modules` inside the package.
        locked (bool): Record the package in the lockfile.
        message (str): Expected failure.
    """
    artifact = pc.PackedArtifact(DEV_TOOLS, tmp_path / "package.tgz", "1.0.0", "sha512-x", "0" * 40, 1, ())

    def fake_run(_cmd: list[object], *, cwd: Path, **_kwargs: object) -> None:
        """Write the install shape under test.

        Parameters:
            _cmd (list[object]): Ignored subprocess command.
            cwd (Path): Consumer project root.
            **_kwargs (object): Ignored subprocess keyword arguments.
        """
        installed = cwd / "node_modules" / DEV_TOOLS.name
        (installed / ("lib/node_modules" if nested else "src")).mkdir(parents=True)
        packages = {f"node_modules/{DEV_TOOLS.name}": {}} if locked else {}
        (cwd / "package-lock.json").write_text(json.dumps({"packages": {"": {}, **packages}}))

    monkeypatch.setattr(pc, "run", fake_run)
    with pytest.raises(pc.ContractError, match=message):
        pc.install_alone(artifact, pc.Sandbox(tmp_path / "sandbox", pc.locate_tools()), tmp_path / "project")


def test_discovery_refuses_malformed_probe_output(
    monkeypatch: pytest.MonkeyPatch, sandbox: pc.Sandbox, tmp_path: Path
) -> None:
    """A probe report that does not parse is a contract error naming the probe.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Replaces the probe run.
        sandbox (pc.Sandbox): Scrubbed environment.
        tmp_path (Path): Pytest temporary directory.
    """
    monkeypatch.setattr(pc, "run", lambda *_args, **_kwargs: SimpleNamespace(stdout='{"found": []}'))
    with pytest.raises(pc.ContractError, match="Sampler discovery probe output is malformed"):
        pc.discover_child_with_installed_sampler(discovery_context(tmp_path, sandbox), 4242, "0" * 32)


@pytest.mark.parametrize(
    ("only", "scenarios", "message"),
    [
        (["nope"], None, "No release contract matches the requested subject"),
        (["dev-tools"], {}, "No executable stock gate for: dev-tools"),
    ],
    ids=["no-contract", "no-gate"],
)
def test_run_gate_refuses_an_unrunnable_selection(
    tmp_path: Path, only: list[str], scenarios: dict[str, Any] | None, message: str
) -> None:
    """A selection matching no contract, or one without an executable gate, fails before any work.

    Parameters:
        tmp_path (Path): Scratch root, left untouched.
        only (list[str]): Requested package directories.
        scenarios (dict[str, Any] | None): Gate table; `None` keeps the real one.
        message (str): Expected failure.
    """
    with pytest.raises(pc.ContractError, match=message):
        pc.run_gate(
            tmp_path, tmp_path / "stock", only, scenarios=pc.SCENARIOS if scenarios is None else scenarios
        )
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    ("problems", "evidence", "message"),
    [
        (
            ["stray file"],
            {"tool": "git_status"},
            "Tarball audit failed:\n  - @nredd/pi-dev-tools: stray file",
        ),
        ([], {}, "Stock gate produced empty subject evidence for '@nredd/pi-dev-tools'"),
    ],
    ids=["audit", "empty-evidence"],
)
def test_run_gate_refuses_audit_problems_and_empty_evidence(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    problems: list[str],
    evidence: Any,
    message: str,
) -> None:
    """Static audit problems stop the gate before installing; a scenario must return real evidence.

    Parameters:
        tmp_path (Path): Scratch root.
        monkeypatch (pytest.MonkeyPatch): Replaces stock Pi, packing, audit and install.
        problems (list[str]): Audit findings.
        evidence (Any): Scenario evidence, deliberately not a valid evidence shape.
        message (str): Expected failure.
    """
    artifact = pc.PackedArtifact(DEV_TOOLS, tmp_path / "x.tgz", "1.0.0", INTEGRITY, "a" * 40, 1, ())
    installs: list[Path] = []

    def install(_artifact: pc.PackedArtifact, _sandbox: pc.Sandbox, project: Path) -> Path:
        """Record the install instead of running npm."""
        installs.append(project)
        return project / "node_modules" / DEV_TOOLS.name

    monkeypatch.setattr(pc, "ensure_stock_pi", lambda *_args: tmp_path / "never-run-pi")
    monkeypatch.setattr(pc, "select_artifact", lambda *_args: artifact)
    monkeypatch.setattr(pc, "audit_tarball", lambda *_args: problems)
    monkeypatch.setattr(pc, "install_alone", install)
    work = tmp_path / "work"
    work.mkdir()
    with pytest.raises(pc.ContractError, match=message):
        pc.run_gate(work, tmp_path / "stock", ["dev-tools"], scenarios={"dev-tools": lambda _ctx: evidence})
    assert installs == ([] if problems else [work / "sandbox-dev-tools" / "project"])


def dev_tools_tarball(tmp_path: Path) -> Path:
    """Write a loadable dev-tools tarball for `--tarball`.

    Parameters:
        tmp_path (Path): Destination directory.

    Returns:
        Path: The tarball.
    """
    manifest = json.dumps({"name": DEV_TOOLS.name, "version": "1.0.0"}).encode()
    return make_tarball(tmp_path / "nredd-pi-dev-tools-1.0.0.tgz", {"package.json": manifest})


def test_main_refuses_a_tarball_outside_the_package_selection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every `--tarball` must be one of the `--package` subjects; the gate never starts otherwise.

    Parameters:
        tmp_path (Path): Scratch root.
        monkeypatch (pytest.MonkeyPatch): Forbids the gate.
    """
    monkeypatch.setattr(pc, "run_gate", lambda *_args: pytest.fail("gate ran"))
    tarball = dev_tools_tarball(tmp_path)
    argv = [
        "--tarball",
        f"dev-tools={tarball}",
        "--package",
        "session-kit",
        "--work-dir",
        str(tmp_path / "w"),
    ]
    assert pc.main(argv) == 1
    assert not (tmp_path / "w").exists()


def test_main_gate_writes_and_prints_the_report(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Supplied tarballs select their packages; the validated report is written and printed identically.

    Parameters:
        tmp_path (Path): Scratch root.
        monkeypatch (pytest.MonkeyPatch): Replaces the gate.
        capsys (pytest.CaptureFixture[str]): Captured stdout.
    """
    tarball = dev_tools_tarball(tmp_path)
    report = pc.validate_report(good_report())
    calls: list[tuple[Path, list[str] | None, dict[str, Path]]] = []

    def gate(
        work: Path, _stock: Path, only: list[str] | None, supplied: dict[str, Path]
    ) -> pc.ContractReport:
        """Record the selection and return a valid report."""
        calls.append((work, only, supplied))
        return report

    monkeypatch.setattr(pc, "run_gate", gate)
    out = tmp_path / "report.json"
    work = tmp_path / "w"
    assert pc.main(["--tarball", f"dev-tools={tarball}", "--report", str(out), "--work-dir", str(work)]) == 0
    assert calls == [(work.resolve(), ["dev-tools"], {"dev-tools": tarball.resolve()})]
    assert out.read_text() == capsys.readouterr().out == pc.serialize_report(report)
    assert not work.exists()


def test_script_entrypoint_exits_with_mains_status(tmp_path: Path) -> None:
    """Run as a script, the module exits with `main`'s usage status.

    Parameters:
        tmp_path (Path): A non-empty `--work-dir`.
    """
    (tmp_path / "stale").write_text("x")
    done = subprocess.run(
        # `-E -s`, not `-I`: isolation's `-P` drops the script directory, which the real entrypoint
        # needs for its sibling `faux_provider` import.
        [sys.executable, "-E", "-s", pc.__file__, "--work-dir", str(tmp_path)],
        # Scrubbed, except coverage.py's own `patch = ["subprocess"]` hook so the entrypoint is measured.
        env={"PATH": "/usr/bin:/bin"} | {k: v for k, v in os.environ.items() if k.startswith("COVERAGE_")},
        capture_output=True,
        text=True,
        check=False,
        timeout=60,
    )
    assert done.returncode == 2
    assert "`--work-dir` must be empty" in done.stderr
