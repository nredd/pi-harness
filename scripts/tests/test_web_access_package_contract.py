"""Contract coverage for the packed web access plugin.

References:
    https://docs.npmjs.com/cli/v11/commands/npm-pack
    https://docs.npmjs.com/cli/v11/configuring-npm/package-json#files
"""

from __future__ import annotations

import dataclasses
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from contract_helpers import NoRequestProvider, StubProvider, make_context
from test_package_contracts import make_tarball

import package_contracts as pc

TOOLS = ["web_search", "source_check", "fetch_content", "get_search_content"]
PAGE_TEXT = "The packed web access extension fetched this readable paragraph through stock Pi."


def context(tmp_path: Path) -> pc.Context:
    """Create the smallest web access scenario context.

    Parameters:
        tmp_path (Path): Test scratch root.

    Returns:
        pc.Context: Context with a disposable sandbox and package artifact.
    """
    ctx = make_context(tmp_path, pc.WEB_ACCESS_CONTRACT, "0.43.0")
    ctx.sandbox.agent_dir.mkdir(parents=True, exist_ok=True)
    return ctx


def fetch_event(
    *, text: str = PAGE_TEXT, title: str | None = "Stock Contract Article", is_error: bool = False
) -> dict[str, Any]:
    """Build a synthetic `tool_execution_end` event for `fetch_content`.

    Parameters:
        text (str): Result text content.
        title (str | None): `details.title`; `None` omits it.
        is_error (bool): The event's `isError` flag.

    Returns:
        dict[str, Any]: The event.
    """
    details = {} if title is None else {"title": title}
    return {
        "type": "tool_execution_end",
        "toolName": "fetch_content",
        "isError": is_error,
        "result": {"content": [{"type": "text", "text": text}], "details": details},
    }


def blocked_event() -> dict[str, Any]:
    """Build the refusal the default SSRF policy produces.

    Returns:
        dict[str, Any]: The event.
    """
    return fetch_event(
        text="Error: Blocked internal address for 127.0.0.1: 127.0.0.1", title=None, is_error=True
    )


def drive(
    ctx: pc.Context,
    monkeypatch: pytest.MonkeyPatch,
    provider: StubProvider,
    runs: list[pc.PiRun],
) -> pc.WebAccessEvidence:
    """Run `scenario_web_access` with a stub provider and canned Pi runs.

    Parameters:
        ctx (pc.Context): Scenario context.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
        provider (StubProvider): Provider the scenario sees.
        runs (list[pc.PiRun]): Results `run_pi` returns, in call order.

    Returns:
        pc.WebAccessEvidence: The scenario's evidence.
    """
    queue = iter(runs)
    monkeypatch.setattr(pc.Context, "provider_session", lambda self, _script: provider)
    monkeypatch.setattr(pc, "run_pi", lambda *_args, **_kwargs: next(queue))
    return pc.scenario_web_access(ctx)


def good_runs() -> list[pc.PiRun]:
    """Return one allowed and one refused run.

    Returns:
        list[pc.PiRun]: Runs for the two fetches the scenario makes.
    """
    return [pc.PiRun(0, (fetch_event(),), "", ""), pc.PiRun(0, (blocked_event(),), "", "")]


def test_web_access_manifest_rejects_dependency_drift() -> None:
    """Runtime dependencies are exactly the declared set at the declared ranges."""
    manifest = json.loads((pc.REPO_ROOT / "packages/web-access/package.json").read_text())
    assert pc.audit_manifest(pc.WEB_ACCESS_CONTRACT, manifest, ["src/index.ts"]) == []
    problems = pc.audit_manifest(
        pc.WEB_ACCESS_CONTRACT,
        manifest | {"dependencies": {"undici": "^7.0.0", "left-pad": "1.0.0"}},
        ["src/index.ts"],
    )
    assert any("left-pad" in problem for problem in problems)
    assert any("^8.11.2" in problem and "undici" in problem for problem in problems)


def test_web_access_audit_files_rejects_stray_file() -> None:
    """A file outside the allowlist or a missing required file is a violation."""
    files = [*pc.WEB_ACCESS_CONTRACT.required, "stray.txt", "banner.png"]
    problems = pc.audit_files(pc.WEB_ACCESS_CONTRACT, files)
    assert "unexpected file 'stray.txt'" in problems
    assert "unexpected file 'banner.png'" in problems
    assert pc.audit_files(pc.WEB_ACCESS_CONTRACT, ["README.md"])


def test_web_access_own_license_rejects_root_license(tmp_path: Path) -> None:
    """The retained upstream copyright must survive packing, not the root license.

    Parameters:
        tmp_path (Path): Temporary tarball directory.
    """
    tarball = tmp_path / "package.tgz"
    make_tarball(tarball, {"LICENSE": (pc.REPO_ROOT / "LICENSE").read_bytes()})
    assert pc.WEB_ACCESS_CONTRACT.own_license
    own = (pc.REPO_ROOT / "packages/web-access/LICENSE").read_bytes()
    assert pc.audit_license(tarball, own)
    make_tarball(tarball, {"LICENSE": own})
    assert pc.audit_license(tarball, own) == []


def test_web_access_page_server_serves_the_fixture_and_stops() -> None:
    """The loopback fixture serves the article on a free port and shuts down cleanly."""
    with pc.web_access_page_server() as base:
        assert base.startswith("http://127.0.0.1:")
        with urllib.request.urlopen(f"{base}/article", timeout=5) as response:
            assert response.headers["content-type"].startswith("text/html")
            assert b"Stock Contract Article" in response.read()
    with pytest.raises(urllib.error.URLError):
        urllib.request.urlopen(f"{base}/article", timeout=1)  # noqa: S310 -- fixed loopback http URL


def test_web_access_scenario_passes_and_records_both_outcomes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A clean allowed fetch and a refused fetch yield the evidence shape.

    Parameters:
        tmp_path (Path): Temporary scenario root.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
    """
    ctx = context(tmp_path)
    evidence = drive(ctx, monkeypatch, StubProvider(TOOLS), good_runs())
    assert evidence["tools"] == sorted(TOOLS)
    assert evidence["fetched_title"] == "Stock Contract Article"
    assert "Blocked internal address" in evidence["blocked"]
    pc.WebAccessEvidenceModel.model_validate(evidence)
    # The last run used the default policy, so no loopback allowance is left in the sandbox config.
    assert json.loads((ctx.sandbox.agent_dir / "web-search.json").read_text()) == {}


@pytest.mark.parametrize(
    ("provider", "runs", "match"),
    [
        (StubProvider(["read"]), good_runs(), r"none of \[.*\] declared"),
        (StubProvider(["fetch_content"]), good_runs(), "tools not offered to the model"),
        (StubProvider(TOOLS), [pc.PiRun(1, (), "", "cannot load undici")], "cannot load undici"),
        (StubProvider(TOOLS), [pc.PiRun(0, (), "", "warn: oops")], "unexpected stderr"),
        (NoRequestProvider(), good_runs(), "received no request"),
        (StubProvider(TOOLS), [pc.PiRun(0, (), "", "")], "Expected exactly one `fetch_content` result"),
        (
            StubProvider(TOOLS),
            [
                pc.PiRun(0, (fetch_event(text="boom", is_error=True),), "", ""),
                pc.PiRun(0, (blocked_event(),), "", ""),
            ],
            "allowed fetch failed: boom",
        ),
        (
            StubProvider(TOOLS),
            [pc.PiRun(0, (fetch_event(title=None),), "", ""), pc.PiRun(0, (blocked_event(),), "", "")],
            "did not return the fixture page",
        ),
        (
            StubProvider(TOOLS),
            [pc.PiRun(0, (fetch_event(text="other page"),), "", ""), pc.PiRun(0, (blocked_event(),), "", "")],
            "did not return the fixture page",
        ),
        (
            StubProvider(TOOLS),
            [pc.PiRun(0, (fetch_event(),), "", ""), pc.PiRun(0, (fetch_event(),), "", "")],
            "default SSRF policy fetched a loopback URL",
        ),
    ],
    ids=[
        "missing-tools",
        "partial-tools",
        "load-failure",
        "stderr",
        "no-provider-request",
        "no-result",
        "allowed-fetch-error",
        "no-title",
        "other-page",
        "blocked-fetch-succeeds",
    ],
)
def test_web_access_scenario_rejects_contract_violations(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, provider: StubProvider, runs: list[pc.PiRun], match: str
) -> None:
    """Each failure mode named by the contract raises a `ContractError`.

    Parameters:
        tmp_path (Path): Temporary scenario root.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
        provider (StubProvider): Provider the scenario sees.
        runs (list[pc.PiRun]): Canned Pi runs.
        match (str): Expected error text.
    """
    with pytest.raises(pc.ContractError, match=match):
        drive(context(tmp_path), monkeypatch, provider, runs)


def test_web_access_fetched_title_ignores_mistyped_details() -> None:
    """A result without a string `details.title` yields no title."""
    assert pc.web_access_fetched_title({"result": "text"}) is None
    assert pc.web_access_fetched_title({"result": {"details": {"title": 3}}}) is None
    assert pc.web_access_fetched_title({"result": {"details": "x"}}) is None


def test_web_access_scenario_rejects_sibling_tool(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A sibling package's tool in the model request means the package was not alone.

    Parameters:
        tmp_path (Path): Temporary scenario root.
        monkeypatch (pytest.MonkeyPatch): Dependency substitutions.
    """
    ctx = dataclasses.replace(context(tmp_path), siblings=(pc.PLAN_MODE_CONTRACT,))
    tool = sorted(pc.PLAN_MODE_CONTRACT.exposes_tools)[0]
    with pytest.raises(pc.ContractError, match="sibling tools present"):
        drive(ctx, monkeypatch, StubProvider([*TOOLS, tool]), good_runs())
