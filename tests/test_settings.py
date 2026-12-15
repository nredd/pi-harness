"""Exercise the checkout settings writer with no user home, Node, or provider access."""

from __future__ import annotations

import json
import runpy
from pathlib import Path

import pytest

from scripts import doctor, installer, settings

PROFILES = {
    name: {"chain": [{"model": "example/one"}, {"model": "other/two"}]}
    for name in ("default", "deep", "cheap", "frontier", "review")
}


def put(path: Path, value: object) -> None:
    path.write_text(json.dumps(value))
    path.chmod(0o600)


def get(path: Path) -> dict:
    return json.loads(path.read_text())


@pytest.fixture
def agent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "agent"
    root.mkdir()
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(tmp_path / "wrong"))
    monkeypatch.setattr(installer, "verify", lambda *_: [])
    monkeypatch.setattr(doctor, "run_doctor", lambda *args, **kwargs: [])
    put(
        tmp_path / "local.json",
        {
            "settings": {"externalEditor": "vim"},
            "router": {"profiles": PROFILES},
            "planMode": {"trustedDirectories": ["project"]},
            "deferredTools": {"activeSkills": ["local"]},
        },
    )
    return root


def configure(agent: Path) -> int:
    return settings.main(
        ["--agent-dir", str(agent), "--local", str(agent.parent / "local.json"), "--link", "~/current"]
    )


def test_personal_defaults_and_reapply(agent: Path) -> None:
    put(
        agent / "settings.json",
        {"fullscreen": True, "lastChangelogVersion": "1", "packages": ["npm:@nredd/pi-preset@1"]},
    )
    put(
        agent / "personal.local.json",
        {"version": 1, "settings": {"defaultThinkingLevel": "high", "packages": ["npm:extra"]}},
    )
    put(
        agent / "deferred-tools.json",
        {
            "alwaysActive": ["local_pin"],
            "neverDefer": ["local_pin"],
            "blockedTools": ["other", "memory_write"],
            "blockedPrefixes": ["memory_", "private_"],
        },
    )
    put(agent / "web-search.json", {"private": "keep", "provider": "duckduckgo"})
    put(agent / "models.json", {"providers": {"private": {"apiKey": "private"}}})
    put(agent / "auth.json", {"test": "untouched"})
    original = (agent / "models.json").stat()
    assert configure(agent) == 0
    cfg = get(agent / "settings.json")
    assert cfg["defaultThinkingLevel"] == "high"
    assert cfg["externalEditor"] == "vim"
    assert "fullscreen" not in cfg
    assert cfg["lastChangelogVersion"] == "1"
    assert cfg["defaultProvider"] == "router"
    assert cfg["defaultModel"] == "default"
    assert cfg["enabledModels"] == [*(f"router/{name}" for name in PROFILES), "example/one", "other/two"]
    assert cfg["packages"][0] == "~/current/packages/preset"
    assert {"source": "~/current/packages/computer-use", "extensions": []} in cfg["packages"]
    assert cfg["packages"][-1] == "npm:extra"
    assert "~/current/packages/subscription-router" in cfg["packages"]
    sub = get(agent / "subagents.json")
    assert sub["packageAgents"] == ["pi-preset"]
    assert sub["maxConcurrent"] == 30
    for role in ("Explore", "Plan", "code-reviewer", "architect", "critic", "researcher", "verifier"):
        tier = sub["agentModels"].get(role, sub["agentModels"]["*"])
        assert sub["modelTiers"][tier[1:]] == ["example/one", "other/two"]
    for role, route in (("general-purpose", "default"), ("debugger", "deep")):
        assert sub["modelTiers"][sub["agentModels"][role][1:]] == ["router/" + route]
    pins = get(agent / "deferred-tools.json")
    assert pins["blockedTools"] == ["other"]
    assert pins["blockedPrefixes"] == ["private_"]
    assert "local" in pins["activeSkills"]
    assert "ship-issue" in pins["activeSkills"]
    assert {"git_status", "ssh_exec", "monitor_start", "local_pin"} <= set(pins["alwaysActive"]) & set(
        pins["neverDefer"]
    )
    assert doctor.memory(agent, {"memory", "deferred-context-engine"}) == 5
    plan = get(agent / "pi-plan-mode.json")
    assert plan["trustedDirectories"] == ["project"]
    assert "Agent" in plan["defaultPlanTools"]
    assert get(agent / "web-search.json")["private"] == "keep"
    web = get(agent / "web-search.json")
    assert web["workflow"] == "none"
    assert "provider" not in web
    assert web["searchRouting"]["providers"] == ["searxng", "exa", "duckduckgo", "keenable"]
    assert get(agent / "pi-session-kit.json")["monitor"] == {"enabled": True}
    assert (agent / "models.json").stat().st_ino == original.st_ino
    assert get(agent / "auth.json") == {"test": "untouched"}
    before = {p: p.stat().st_mtime_ns for p in agent.iterdir()}
    assert configure(agent) == 0
    assert before == {p: p.stat().st_mtime_ns for p in agent.iterdir()}


def test_global_settings_control_models_and_extension_preferences(agent: Path) -> None:
    overrides = {
        "subagents": {"maxConcurrent": 4},
        "webSearch": {"workflow": "auto-summary"},
        "planMode": {"thinkingLevel": "high"},
        "router": {"profiles": {"cheap": {"chain": [{"model": "new/model"}]}}},
    }
    put(agent / "settings.json", {"enabledModels": ["router/default", "new/model"], "piHarness": overrides})
    assert configure(agent) == 0
    cfg = get(agent / "settings.json")
    assert cfg["enabledModels"] == ["router/default", "new/model"]
    assert cfg["piHarness"] == overrides
    assert get(agent / "subagents.json")["modelTiers"]["cheap"] == ["new/model"]
    assert get(agent / "subagents.json")["maxConcurrent"] == 4
    assert get(agent / "web-search.json")["workflow"] == "auto-summary"
    assert get(agent / "pi-plan-mode.json")["thinkingLevel"] == "high"


def test_enterprise_replaces_personal_selection_and_merges_providers(agent: Path) -> None:
    assert configure(agent) == 0
    put(
        agent / "personal.local.json",
        {"version": 1, "settings": {"theme": "unwanted", "packages": ["npm:personal"]}},
    )
    put(
        agent / "enterprise.local.json",
        {
            "version": 1,
            "settings": {"defaultProvider": "work", "defaultModel": "x", "enabledModels": ["work/x"]},
            "models": {"providers": {"work": {"models": [{"id": "a", "cost": {"input": 4}}, {"id": "b"}]}}},
        },
    )
    put(
        agent / "models.json",
        {"providers": {"work": {"apiKey": "opaque", "models": [{"id": "a", "cost": {"output": 5}}]}}},
    )
    assert configure(agent) == 0
    cfg = get(agent / "settings.json")
    assert cfg["theme"] != "unwanted"
    assert cfg["defaultProvider"] == "work"
    assert cfg["enabledModels"] == ["work/x"]
    assert "~/current/packages/subscription-router" not in cfg["packages"]
    assert "npm:personal" not in cfg["packages"]
    assert not {"agentModels", "modelTiers", "modelResolution"} & get(agent / "subagents.json").keys()
    assert get(agent / "models.json")["providers"]["work"] == {
        "apiKey": "opaque",
        "models": [{"id": "a", "cost": {"output": 5, "input": 4}}, {"id": "b"}],
    }
    assert not (agent / "models.json").stat().st_mode & 0o077
    (agent / "enterprise.local.json").unlink()
    assert configure(agent) == 0
    assert get(agent / "settings.json")["defaultProvider"] == "router"
    assert "work/x" not in get(agent / "settings.json")["enabledModels"]


@pytest.mark.parametrize(
    "source",
    [
        "npm:@nredd/pi-preset",
        "~/current/packages/subscription-router",
        "file:~/current/packages/preset",
        "~/link",
    ],
)
def test_owned_packages_cannot_be_reintroduced(agent: Path, source: str) -> None:
    (agent.parent / "link").symlink_to(agent.parent / "current/packages/subscription-router")
    put(agent / "enterprise.local.json", {"version": 1, "settings": {"packages": [{"source": source}]}})
    assert configure(agent) == 1
    assert not (agent / "settings.json").exists()


def test_bad_private_input_does_not_replace_files_or_print_values(
    agent: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert configure(agent) == 0
    (agent / "models.json").write_text('{"SENTINEL"')
    put(agent / "enterprise.local.json", {"version": 1, "models": {"providers": {"company": {}}}})
    before = {p: p.read_bytes() for p in agent.iterdir()}
    assert configure(agent) == 1
    assert before == {p: p.read_bytes() for p in agent.iterdir()}
    log = capsys.readouterr()
    assert log.err
    assert "SENTINEL" not in log.err + log.out


def test_module_without_local_policy(agent: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("sys.argv", ["settings", "--agent-dir", str(agent)])
    with pytest.raises(SystemExit) as result:
        runpy.run_path(str(settings.__file__), run_name="__main__")
    assert result.value.code == 0
    assert not (agent / "models.json").exists()
    assert not (agent / "models-store.json").exists()
    assert not (agent / "keybindings.json").exists()
    assert "enabledModels" not in get(agent / "settings.json")
    assert "modelTiers" not in get(agent / "subagents.json")


def test_failed_preflight_leaves_originals_alone(agent: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    row = doctor.Check("stock-pi", "fail", "wrong CLI")
    monkeypatch.setattr(doctor, "run_doctor", lambda *_, **_kw: [row])
    assert configure(agent) == 1
    assert not list(agent.iterdir())
    monkeypatch.setattr(
        doctor, "run_doctor", lambda *_, **_kw: [doctor.Check("stock-pi", "pass", "verified", 1)]
    )
    assert configure(agent) == 0
    before = {p: p.read_bytes() for p in agent.iterdir()}
    put(
        agent / "personal.local.json",
        {"version": 1, "settings": {"piHarness": {"planMode": {"thinkingLevel": "high"}}}},
    )
    (agent / "subagents.json").write_text("bad")
    assert configure(agent) == 1
    assert (agent / "pi-plan-mode.json").read_bytes() == before[agent / "pi-plan-mode.json"]
    assert (agent / "subagents.json").read_text() == "bad"


def test_user_provider_and_authoritative_restrictions(agent: Path) -> None:
    put(
        agent / "web-search.json",
        {"webSearch": {"allowedProviders": ["brave"]}, "provider": "brave", "braveApiKey": "fixture"},
    )
    assert configure(agent) == 0
    web = get(agent / "web-search.json")
    assert web["provider"] == "brave"
    assert web["braveApiKey"] == "fixture"
    assert "searchRouting" not in web


def test_explicit_primary_provider_beats_default_routing(agent: Path) -> None:
    put(agent / "settings.json", {"piHarness": {"webSearch": {"provider": "duckduckgo"}}})
    for _ in range(2):
        assert configure(agent) == 0
        assert get(agent / "web-search.json")["provider"] == "duckduckgo"


def test_provider_changes_do_not_require_a_model_list(agent: Path) -> None:
    put(agent / "enterprise.local.json", {"version": 1, "models": {"providers": {"work": {"name": "test"}}}})
    assert configure(agent) == 0
    assert get(agent / "models.json") == {"providers": {"work": {"name": "test"}}}
