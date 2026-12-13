"""Contract coverage for the packed dynamic workflows plugin.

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

CHILD = pc.DYNAMIC_WORKFLOWS_CHILD_TEXT
TOOLS = ["workflow", "workflow_control"]


def context(tmp_path: Path) -> pc.Context:
    """Create the smallest dynamic workflows scenario context.

    Parameters:
        tmp_path (Path): Test scratch root.

    Returns:
        pc.Context: Context with a disposable sandbox and package artifact.
    """
    return make_context(tmp_path, pc.DYNAMIC_WORKFLOWS_CONTRACT, "8.16.0")


def workflow_event(text: str, *, is_error: bool = False) -> dict[str, Any]:
    """Build a synthetic `tool_execution_end` event for `workflow`.

    Parameters:
        text (str): Result text content.
        is_error (bool): The event's `isError` flag.

    Returns:
        dict[str, Any]: The event.
    """
    return {
        "type": "tool_execution_end",
        "toolName": "workflow",
        "isError": is_error,
        "result": {"content": [{"type": "text", "text": text}]},
    }


GOOD = workflow_event(f'{{"answer":"{CHILD}"}}')
BAD = workflow_event("Unexpected token (2:14)", is_error=True)


def drive(
    ctx: pc.Context, monkeypatch: pytest.MonkeyPatch, provider: StubProvider, run: pc.PiRun
) -> pc.DynamicWorkflowsEvidence:
    """Run `scenario_dynamic_workflows` with a stub provider and a canned Pi run.

    Parameters:
        ctx (pc.Context): Scenario context.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
        provider (StubProvider): Provider the scenario sees.
        run (pc.PiRun): Result `run_pi` returns.

    Returns:
        pc.DynamicWorkflowsEvidence: The scenario's evidence.
    """
    monkeypatch.setattr(pc.Context, "provider_session", lambda self, _script, _routes=(): provider)
    monkeypatch.setattr(pc, "run_pi", lambda *_args, **_kwargs: run)
    return pc.scenario_dynamic_workflows(ctx)


def test_dynamic_workflows_manifest_rejects_dependency_drift() -> None:
    """Runtime dependencies are exactly the declared set at the declared range."""
    manifest = json.loads((pc.REPO_ROOT / "packages/dynamic-workflows/package.json").read_text())
    assert pc.audit_manifest(pc.DYNAMIC_WORKFLOWS_CONTRACT, manifest, ["src/index.ts"]) == []
    problems = pc.audit_manifest(
        pc.DYNAMIC_WORKFLOWS_CONTRACT,
        manifest | {"dependencies": {"acorn": "^8.0.0", "left-pad": "1.0.0"}},
        ["src/index.ts"],
    )
    assert any("left-pad" in problem for problem in problems)
    assert any("^8.16.0" in problem and "acorn" in problem for problem in problems)


def test_dynamic_workflows_pack_matches_contract(tmp_path: Path) -> None:
    """`npm pack` ships the exact declared files, both skills, and no tests or media.

    Parameters:
        tmp_path (Path): Temporary tarball directory.
    """
    artifact = pc.pack(
        pc.DYNAMIC_WORKFLOWS_CONTRACT, tmp_path, pc.Sandbox(tmp_path / "sandbox", pc.locate_tools())
    )
    assert pc.audit_files(pc.DYNAMIC_WORKFLOWS_CONTRACT, artifact.files) == []
    assert set(pc.DYNAMIC_WORKFLOWS_CONTRACT.required) <= set(artifact.files)
    assert not [name for name in artifact.files if name.endswith((".png", ".gif", ".svg", ".jpg"))]
    assert not [name for name in artifact.files if name.endswith(".test.ts")]


def test_dynamic_workflows_audit_files_rejects_stray_file() -> None:
    """A file outside the allowlist or a missing required file is a violation."""
    files = [*pc.DYNAMIC_WORKFLOWS_CONTRACT.required, "stray.txt", "docs/demo.gif"]
    problems = pc.audit_files(pc.DYNAMIC_WORKFLOWS_CONTRACT, files)
    assert "unexpected file 'stray.txt'" in problems
    assert "unexpected file 'docs/demo.gif'" in problems
    assert pc.audit_files(pc.DYNAMIC_WORKFLOWS_CONTRACT, ["README.md"])


def test_dynamic_workflows_own_license_rejects_root_license(tmp_path: Path) -> None:
    """The retained upstream copyright must survive packing, not the root license.

    Parameters:
        tmp_path (Path): Temporary tarball directory.
    """
    own = (pc.REPO_ROOT / "packages/dynamic-workflows/LICENSE").read_bytes()
    tarball = tmp_path / "package.tgz"
    make_tarball(tarball, {"LICENSE": (pc.REPO_ROOT / "LICENSE").read_bytes()})
    assert pc.DYNAMIC_WORKFLOWS_CONTRACT.own_license
    assert pc.audit_license(tarball, own)
    make_tarball(tarball, {"LICENSE": own})
    assert pc.audit_license(tarball, own) == []


def test_dynamic_workflows_scenario_passes_and_records_both_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A clean run with a child answer and a rejected script yields the evidence shape.

    Parameters:
        tmp_path (Path): Temporary scenario root.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
    """
    run = pc.PiRun(0, (GOOD, BAD), "", "")
    evidence = drive(context(tmp_path), monkeypatch, StubProvider(TOOLS), run)
    assert evidence == {"tools": TOOLS, "child_text": CHILD, "failure_path": "Unexpected token (2:14)"}
    pc.DynamicWorkflowsEvidenceModel.model_validate(evidence)


@pytest.mark.parametrize(
    ("provider", "run", "match"),
    [
        (StubProvider(["read"]), pc.PiRun(0, (GOOD, BAD), "", ""), r"none of \['workflow'"),
        (StubProvider(["workflow"]), pc.PiRun(0, (GOOD, BAD), "", ""), "tools not offered"),
        (StubProvider(TOOLS), pc.PiRun(1, (), "", "cannot load acorn"), "cannot load acorn"),
        (StubProvider(TOOLS), pc.PiRun(0, (), "", "warn: oops"), "unexpected stderr"),
        (NoRequestProvider(), pc.PiRun(0, (GOOD, BAD), "", ""), "received no request"),
        (StubProvider(TOOLS), pc.PiRun(0, (GOOD,), "", ""), "expected two `workflow` results"),
        (
            StubProvider(TOOLS),
            pc.PiRun(0, (workflow_event("boom", is_error=True), BAD), "", ""),
            "`workflow` failed: boom",
        ),
        (
            StubProvider(TOOLS),
            pc.PiRun(0, (workflow_event('{"answer":"other"}'), BAD), "", ""),
            "lacks the child's answer",
        ),
        (StubProvider(TOOLS), pc.PiRun(0, (GOOD, GOOD), "", ""), "invalid workflow script was accepted"),
    ],
    ids=[
        "missing-tools",
        "partial-tools",
        "load-failure",
        "stderr",
        "no-provider-request",
        "one-result",
        "tool-error",
        "child-answer-lost",
        "invalid-script-accepted",
    ],
)
def test_dynamic_workflows_scenario_rejects_contract_violations(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, provider: StubProvider, run: pc.PiRun, match: str
) -> None:
    """Each failure mode named by the contract raises a `ContractError`.

    Parameters:
        tmp_path (Path): Temporary scenario root.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
        provider (StubProvider): Provider the scenario sees.
        run (pc.PiRun): Canned Pi run.
        match (str): Expected error text.
    """
    with pytest.raises(pc.ContractError, match=match):
        drive(context(tmp_path), monkeypatch, provider, run)


def test_dynamic_workflows_scenario_rejects_sibling_tool(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A sibling package's tool in the model request means the package was not alone.

    Parameters:
        tmp_path (Path): Temporary scenario root.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
    """
    ctx = dataclasses.replace(context(tmp_path), siblings=(pc.PLAN_MODE_CONTRACT,))
    tool = sorted(pc.PLAN_MODE_CONTRACT.exposes_tools)[0]
    run = pc.PiRun(0, (GOOD, BAD), "", "")
    with pytest.raises(pc.ContractError, match="sibling tools present"):
        drive(ctx, monkeypatch, StubProvider([*TOOLS, tool]), run)
