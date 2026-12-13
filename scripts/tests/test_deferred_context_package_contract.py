"""Contract coverage for the packed deferred-context-engine plugin.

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

import faux_provider as fp
import package_contracts as pc

CONTRACT = pc.DEFERRED_CONTEXT_CONTRACT
FIRST = ("search_tools", "promote_tools", "read")


def context(tmp_path: Path) -> pc.Context:
    """Create the smallest scenario context.

    Parameters:
        tmp_path (Path): Test scratch root.

    Returns:
        pc.Context: Context with a disposable sandbox and package artifact.
    """
    return make_context(tmp_path, CONTRACT, "0.5.3")


class SequenceProvider(StubProvider):
    """Provider context recording one request per tool list."""

    def __init__(self, requests: list[tuple[str, ...]]) -> None:
        """Record a model request per entry.

        Parameters:
            requests (list[tuple[str, ...]]): Declared tool names of each request.
        """
        self.requests = [fp.RecordedRequest("m", ("user",), tools, "", route=None) for tools in requests]


def result(name: str, details: dict[str, Any], *, text: str = "ok", is_error: bool = False) -> dict[str, Any]:
    """Build a synthetic `tool_execution_end` event.

    Parameters:
        name (str): Tool name.
        details (dict[str, Any]): `result.details`.
        text (str): Result text.
        is_error (bool): The event's `isError` flag.

    Returns:
        dict[str, Any]: The event.
    """
    return {
        "type": "tool_execution_end",
        "toolName": name,
        "isError": is_error,
        "result": {"content": [{"type": "text", "text": text}], "details": details},
    }


def events(
    *,
    added: object = ("write",),
    blocked: object = ("bash",),
    refusal_added: object = (),
    invalid_is_error: bool = True,
    search_error: bool = False,
    promotes: int = 2,
) -> tuple[dict[str, Any], ...]:
    """Build the passing event sequence, with overridable defects.

    Parameters:
        added (object): `search_tools` `details.added`.
        blocked (object): Refused promotion `details.blocked`.
        refusal_added (object): Refused promotion `details.added`.
        invalid_is_error (bool): Whether the invalid call is an error result.
        search_error (bool): Whether the search result is an error.
        promotes (int): How many `promote_tools` results to include.

    Returns:
        tuple[dict[str, Any], ...]: The events.
    """
    promote = [
        result("promote_tools", {"blocked": list(blocked), "added": list(refusal_added)}, text="refused"),  # ty: ignore[invalid-argument-type]
        result("promote_tools", {}, text="Validation failed", is_error=invalid_is_error),
    ][:promotes]
    return (result("search_tools", {"added": list(added)}, is_error=search_error), *promote)  # ty: ignore[invalid-argument-type]


def drive(
    ctx: pc.Context,
    monkeypatch: pytest.MonkeyPatch,
    provider: StubProvider,
    run: pc.PiRun,
) -> pc.DeferredContextEvidence:
    """Run `scenario_deferred_context` with a stub provider and a canned Pi run.

    Parameters:
        ctx (pc.Context): Scenario context.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
        provider (StubProvider): Provider the scenario sees.
        run (pc.PiRun): Result `run_pi` returns.

    Returns:
        pc.DeferredContextEvidence: The scenario's evidence.
    """
    monkeypatch.setattr(pc.Context, "provider_session", lambda self, _script: provider)
    monkeypatch.setattr(pc, "run_pi", lambda *_args, **_kwargs: run)
    return pc.scenario_deferred_context(ctx)


def good_provider() -> SequenceProvider:
    """Build a provider whose requests show the pin, the promotion and no blocked tool.

    Returns:
        SequenceProvider: The provider.
    """
    return SequenceProvider([FIRST, (*FIRST, "write"), (*FIRST, "write")])


def test_manifest_matches_contract() -> None:
    """The workspace manifest passes the packed-manifest audit and ships the pinned file set."""
    manifest = json.loads((pc.REPO_ROOT / "packages/deferred-context-engine/package.json").read_text())
    assert pc.audit_manifest(CONTRACT, manifest, ["src/index.ts"]) == []
    assert pc.audit_manifest(CONTRACT, manifest | {"dependencies": {"left-pad": "1.0.0"}}, ["src/index.ts"])
    assert CONTRACT.own_license


def test_pack_matches_contract(tmp_path: Path) -> None:
    """`npm pack` ships only allowed paths, every required file and no tests.

    Parameters:
        tmp_path (Path): Temporary tarball directory.
    """
    artifact = pc.pack(CONTRACT, tmp_path, pc.Sandbox(tmp_path / "sandbox", pc.locate_tools()))
    assert pc.audit_files(CONTRACT, artifact.files) == []
    assert set(CONTRACT.required) <= set(artifact.files)
    assert not [name for name in artifact.files if name.startswith(("tests/", "changes/"))]


def test_audit_files_rejects_strays() -> None:
    """A file outside the allowlist or a missing required file is a violation."""
    problems = pc.audit_files(CONTRACT, [*CONTRACT.required, "stray.txt", "tests/a.test.ts"])
    assert "unexpected file 'stray.txt'" in problems
    assert "unexpected file 'tests/a.test.ts'" in problems
    assert pc.audit_files(CONTRACT, ["README.md"])


def test_own_license_rejects_root_license(tmp_path: Path) -> None:
    """The retained upstream copyright must survive packing, not the root license.

    Parameters:
        tmp_path (Path): Temporary tarball directory.
    """
    tarball = tmp_path / "package.tgz"
    own = (pc.REPO_ROOT / "packages/deferred-context-engine/LICENSE").read_bytes()
    make_tarball(tarball, {"LICENSE": (pc.REPO_ROOT / "LICENSE").read_bytes()})
    assert pc.audit_license(tarball, own)
    make_tarball(tarball, {"LICENSE": own})
    assert pc.audit_license(tarball, own) == []


def test_scenario_passes_and_records_evidence(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A clean run yields the evidence shape and writes the deny-list config into the agent directory.

    Parameters:
        tmp_path (Path): Temporary scenario root.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
    """
    ctx = context(tmp_path)
    evidence = drive(ctx, monkeypatch, good_provider(), pc.PiRun(0, events(), "", ""))
    assert evidence["pinned"] == "read"
    assert evidence["promoted"] == ["write"]
    assert evidence["tools"] == ["promote_tools", "search_tools"]
    pc.DeferredContextEvidenceModel.model_validate(evidence)
    config = json.loads((ctx.sandbox.agent_dir / "deferred-tools.json").read_text())
    assert config == {"alwaysActive": ["read", "promote_tools"], "blockedTools": ["bash"]}


def provider_with(*requests: tuple[str, ...]) -> SequenceProvider:
    """Build a provider with the given declared-tool lists.

    Parameters:
        *requests (tuple[str, ...]): Declared tools per request.

    Returns:
        SequenceProvider: The provider.
    """
    return SequenceProvider(list(requests))


@pytest.mark.parametrize(
    ("provider", "run", "match"),
    [
        (provider_with(("read",)), pc.PiRun(0, events(), "", ""), r"none of \[.*\] declared"),
        (good_provider(), pc.PiRun(1, (), "", "cannot load"), "cannot load"),
        (good_provider(), pc.PiRun(0, events(), "", "warn"), "unexpected stderr"),
        (NoRequestProvider(), pc.PiRun(0, events(), "", ""), "received no request"),
        (
            provider_with(("search_tools", "promote_tools")),
            pc.PiRun(0, events(), "", ""),
            "pinned tools missing",
        ),
        (
            provider_with((*FIRST, "write")),
            pc.PiRun(0, events(), "", ""),
            "declared up front",
        ),
        (good_provider(), pc.PiRun(0, (), "", ""), "Expected exactly one `search_tools` result"),
        (good_provider(), pc.PiRun(0, events(search_error=True), "", ""), "search_tools failed"),
        (good_provider(), pc.PiRun(0, events(added=()), "", ""), "search_tools promoted"),
        (provider_with(FIRST), pc.PiRun(0, events(), "", ""), "not declared on the next request"),
        (
            provider_with(FIRST, (*FIRST, "write", "bash")),
            pc.PiRun(0, events(), "", ""),
            "blocked tool was declared",
        ),
        (good_provider(), pc.PiRun(0, events(promotes=1), "", ""), "Expected two `promote_tools` results"),
        (good_provider(), pc.PiRun(0, events(blocked=()), "", ""), "was not refused"),
        (good_provider(), pc.PiRun(0, events(refusal_added=("bash",)), "", ""), "was not refused"),
        (good_provider(), pc.PiRun(0, events(invalid_is_error=False), "", ""), "must be an error result"),
    ],
    ids=[
        "missing-tool",
        "load-failure",
        "stderr",
        "no-provider-request",
        "pin-missing",
        "deferred-declared-up-front",
        "no-search-result",
        "search-error",
        "nothing-promoted",
        "promotion-not-declared",
        "blocked-declared",
        "one-promote-result",
        "blocked-not-reported",
        "blocked-promoted",
        "invalid-params-accepted",
    ],
)
def test_scenario_rejects_contract_violations(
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


def test_scenario_rejects_sibling_tool(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A sibling package's tool in the model request means the package was not alone.

    Parameters:
        tmp_path (Path): Temporary scenario root.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
    """
    ctx = dataclasses.replace(context(tmp_path), siblings=(pc.PLAN_MODE_CONTRACT,))
    tool = sorted(pc.PLAN_MODE_CONTRACT.exposes_tools)[0]
    with pytest.raises(pc.ContractError, match="sibling tools present"):
        drive(ctx, monkeypatch, SequenceProvider([(*FIRST, tool)]), pc.PiRun(0, events(), "", ""))


def test_tool_details_tolerates_missing_details() -> None:
    """A record without a dict `details` reads as empty."""
    assert pc.tool_details({"result": {"details": {"a": 1}}}) == {"a": 1}
    assert pc.tool_details({"result": {"details": "text"}}) == {}
    assert pc.tool_details({"result": "text"}) == {}
    assert pc.tool_details({}) == {}
