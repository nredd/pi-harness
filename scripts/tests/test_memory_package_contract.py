"""Contract coverage for the packed memory plugin.

References:
    https://docs.npmjs.com/cli/v11/commands/npm-pack
    https://docs.npmjs.com/cli/v11/configuring-npm/package-json#files
"""

from __future__ import annotations

import dataclasses
import json
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from contract_helpers import NoRequestProvider, StubProvider, make_context
from test_package_contracts import make_tarball

import package_contracts as pc

MARKER = "stock contract memory marker"
TOOLS = sorted(pc.MEMORY_CONTRACT.exposes_tools)


def context(tmp_path: Path) -> pc.Context:
    """Create the smallest memory scenario context.

    Parameters:
        tmp_path (Path): Test scratch root.

    Returns:
        pc.Context: Context with a disposable sandbox and package artifact.
    """
    return make_context(tmp_path, pc.MEMORY_CONTRACT, "0.4.2")


def memory_file(ctx: pc.Context) -> Path:
    """Locate the `MEMORY.md` the packed extension writes in the sandbox home.

    Parameters:
        ctx (pc.Context): Scenario context.

    Returns:
        Path: The file path, whose directory may not exist yet.
    """
    return ctx.sandbox.root / "home" / ".pi" / "agent" / "memory" / "MEMORY.md"


def result_event(name: str, text: str = "", *, is_error: bool = False) -> dict[str, Any]:
    """Build a synthetic `tool_execution_end` event.

    Parameters:
        name (str): Tool name.
        text (str): Result text content.
        is_error (bool): The event's `isError` flag.

    Returns:
        dict[str, Any]: The event.
    """
    return {
        "type": "tool_execution_end",
        "toolName": name,
        "isError": is_error,
        "result": {"content": [{"type": "text", "text": text}]},
    }


def good_events(
    *, write_error: bool = False, read_text: str = f"# Memory\n{MARKER}", forget_error: bool = True
) -> tuple[dict[str, Any], ...]:
    """Build the three tool results of a passing run.

    Parameters:
        write_error (bool): Flag `memory_write` as an error.
        read_text (str): Text `memory_read` returns.
        forget_error (bool): Flag `memory_forget` as an error.

    Returns:
        tuple[dict[str, Any], ...]: The events in call order.
    """
    return (
        result_event("memory_write", "Wrote", is_error=write_error),
        result_event("memory_read", read_text),
        result_event("memory_forget", "Error: 'match' must not be empty.", is_error=forget_error),
    )


def drive(
    ctx: pc.Context,
    monkeypatch: pytest.MonkeyPatch,
    provider: StubProvider,
    run: pc.PiRun,
    *,
    persisted: str | None = MARKER,
) -> pc.MemoryEvidence:
    """Run `scenario_memory` with a stub provider and a canned Pi run.

    The fake `run_pi` stands in for the packed extension: it writes `persisted` to the sandbox's
    `MEMORY.md` (`None` writes nothing).

    Parameters:
        ctx (pc.Context): Scenario context.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
        provider (StubProvider): Provider the scenario sees.
        run (pc.PiRun): Result `run_pi` returns.
        persisted (str | None): What the extension leaves in `MEMORY.md`.

    Returns:
        pc.MemoryEvidence: The scenario's evidence.
    """
    target = memory_file(ctx)

    def fake_run_pi(*_args: object, **_kwargs: object) -> pc.PiRun:
        if persisted is not None:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(persisted)
        return run

    monkeypatch.setattr(pc.Context, "provider_session", lambda self, _script: provider)
    monkeypatch.setattr(pc, "run_pi", fake_run_pi)
    return pc.scenario_memory(ctx)


def test_memory_manifest_declares_no_runtime_dependencies() -> None:
    """The package depends on host modules only."""
    manifest = json.loads((pc.REPO_ROOT / "packages/memory/package.json").read_text())
    assert pc.audit_manifest(pc.MEMORY_CONTRACT, manifest, ["src/index.ts"]) == []
    problems = pc.audit_manifest(
        pc.MEMORY_CONTRACT, manifest | {"dependencies": {"left-pad": "1.0.0"}}, ["src/index.ts"]
    )
    assert any("left-pad" in problem for problem in problems)


def test_memory_pack_matches_contract(tmp_path: Path) -> None:
    """`npm pack` ships only allowed paths, every required file, and no tests.

    Parameters:
        tmp_path (Path): Temporary tarball directory.
    """
    artifact = pc.pack(pc.MEMORY_CONTRACT, tmp_path, pc.Sandbox(tmp_path / "sandbox", pc.locate_tools()))
    assert pc.audit_files(pc.MEMORY_CONTRACT, artifact.files) == []
    assert set(pc.MEMORY_CONTRACT.required) <= set(artifact.files)
    assert not [name for name in artifact.files if name.startswith(("tests/", "test/"))]


def test_memory_audit_files_rejects_stray_file() -> None:
    """A file outside the allowlist or a missing required file is a violation."""
    files = [*pc.MEMORY_CONTRACT.required, "stray.txt", "tests/unit.test.ts"]
    problems = pc.audit_files(pc.MEMORY_CONTRACT, files)
    assert "unexpected file 'stray.txt'" in problems
    assert "unexpected file 'tests/unit.test.ts'" in problems
    assert pc.audit_files(pc.MEMORY_CONTRACT, ["README.md"])


def test_memory_own_license_rejects_root_license(tmp_path: Path) -> None:
    """The retained upstream copyright must survive packing, not the root license.

    Parameters:
        tmp_path (Path): Temporary tarball directory.
    """
    own = (pc.REPO_ROOT / "packages/memory/LICENSE").read_bytes()
    tarball = tmp_path / "package.tgz"
    make_tarball(tarball, {"LICENSE": (pc.REPO_ROOT / "LICENSE").read_bytes()})
    assert pc.MEMORY_CONTRACT.own_license
    assert pc.audit_license(tarball, own)
    make_tarball(tarball, {"LICENSE": own})
    assert pc.audit_license(tarball, own) == []


def test_memory_scenario_passes_and_records_round_trip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A clean run that persists, reads back and rejects yields the evidence shape.

    Parameters:
        tmp_path (Path): Temporary scenario root.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
    """
    run = pc.PiRun(0, good_events(), "", "")
    evidence = drive(context(tmp_path), monkeypatch, StubProvider(TOOLS), run)
    assert evidence == {
        "tools": TOOLS,
        "marker": MARKER,
        "failure_path": "Error: 'match' must not be empty.",
    }
    pc.MemoryEvidenceModel.model_validate(evidence)


@pytest.mark.parametrize(
    ("provider", "run", "persisted", "match"),
    [
        (StubProvider(["read"]), pc.PiRun(0, good_events(), "", ""), MARKER, "none of"),
        (StubProvider(TOOLS), pc.PiRun(1, (), "", "cannot load"), MARKER, "cannot load"),
        (StubProvider(TOOLS), pc.PiRun(0, (), "", "warn: oops"), MARKER, "unexpected stderr"),
        (NoRequestProvider(), pc.PiRun(0, good_events(), "", ""), MARKER, "received no request"),
        (StubProvider(TOOLS[:-1]), pc.PiRun(0, good_events(), "", ""), MARKER, "not offered"),
        (StubProvider(TOOLS), pc.PiRun(0, (), "", ""), MARKER, "Expected exactly one"),
        (
            StubProvider(TOOLS),
            pc.PiRun(0, good_events(write_error=True), "", ""),
            MARKER,
            "memory_write failed",
        ),
        (StubProvider(TOOLS), pc.PiRun(0, good_events(), "", ""), None, "did not persist"),
        (StubProvider(TOOLS), pc.PiRun(0, good_events(), "", ""), "other", "did not persist"),
        (
            StubProvider(TOOLS),
            pc.PiRun(0, (*good_events()[:1], result_event("memory_read", "x", is_error=True)), "", ""),
            MARKER,
            "memory_read failed",
        ),
        (
            StubProvider(TOOLS),
            pc.PiRun(0, good_events(read_text="# Memory"), "", ""),
            MARKER,
            "memory_read omitted",
        ),
        (
            StubProvider(TOOLS),
            pc.PiRun(0, good_events(forget_error=False), "", ""),
            MARKER,
            "must be an error result",
        ),
    ],
    ids=[
        "missing-tool",
        "load-failure",
        "stderr",
        "no-provider-request",
        "tool-not-offered",
        "no-result",
        "write-error",
        "not-persisted",
        "wrong-content",
        "read-error",
        "read-omits-marker",
        "forget-not-an-error",
    ],
)
def test_memory_scenario_rejects_contract_violations(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    provider: StubProvider,
    run: pc.PiRun,
    *,
    persisted: str | None,
    match: str,
) -> None:
    """Each failure mode named by the contract raises a `ContractError`.

    Parameters:
        tmp_path (Path): Temporary scenario root.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
        provider (StubProvider): Provider the scenario sees.
        run (pc.PiRun): Canned Pi run.
        persisted (str | None): What the extension leaves in `MEMORY.md`.
        match (str): Expected error text.
    """
    with pytest.raises(pc.ContractError, match=match):
        drive(context(tmp_path), monkeypatch, provider, run, persisted=persisted)


def test_memory_scenario_rejects_sibling_tool(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A sibling package's tool in the model request means the package was not alone.

    Parameters:
        tmp_path (Path): Temporary scenario root.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
    """
    ctx = dataclasses.replace(context(tmp_path), siblings=(pc.PLAN_MODE_CONTRACT,))
    tool = sorted(pc.PLAN_MODE_CONTRACT.exposes_tools)[0]
    run = pc.PiRun(0, good_events(), "", "")
    with pytest.raises(pc.ContractError, match="sibling tools present"):
        drive(ctx, monkeypatch, StubProvider([*TOOLS, tool]), run)
