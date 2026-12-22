"""Exercise the Python installer and offline configuration with real files and controlled tool results."""

from __future__ import annotations

import errno
import importlib
import io
import json
import runpy
import subprocess
import sys
import tarfile
from pathlib import Path
from typing import Any

import pytest

import scripts
from scripts import doctor, installer

SHA = "a" * 40
VERSION = "1.10.0"


@pytest.fixture
def tools(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Model the external programs without installing anything."""
    calls: list[str] = []
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("PI_CODING_AGENT_DIR", "outside")
    monkeypatch.setenv("PI_MEMORY_DIR", "outside")
    monkeypatch.setenv("UV_PROJECT_ENVIRONMENT", "outside")

    def run(args: list[str], **options: object) -> subprocess.CompletedProcess:
        command = Path(args[0]).name
        calls.append(" ".join(args) if command == "uv" else command)
        assert options["check"]
        stdout = ""
        if command == "git" and args[1] == "rev-parse":
            stdout = SHA + "\n"
        elif command == "git":
            assert args[1] == "archive"
            assert args[-1] == SHA
            with tarfile.open(args[args.index("--output") + 1], "w") as archive:
                for name, content in {
                    "package.json": {"overrides": {"@earendil-works/pi-coding-agent": VERSION}},
                    "packages/one/package.json": {"pi": {"extensions": ["./dist/index.ts"]}},
                    "packages/library/package.json": {},
                }.items():
                    data = json.dumps(content).encode()
                    member = tarfile.TarInfo(name)
                    member.size = len(data)
                    archive.addfile(member, io.BytesIO(data))
        elif command == "uv":
            root = options["cwd"]
            assert isinstance(root, Path)
            assert (root / "package.json").is_file()
            env = options["env"]
            assert isinstance(env, dict)
            assert env["UV_PROJECT_ENVIRONMENT"] == ".venv"
        elif command == "npm":
            if args[1] == "ci":
                assert "--ignore-scripts" in args
                assert "--include=dev" in args
            else:
                assert args[1:] == ["run", "build"]
                root = options["cwd"]
                assert isinstance(root, Path)
                entry = root / "packages/one/dist/index.ts"
                entry.parent.mkdir()
                entry.touch()
        else:
            assert command == "pi"
            assert args[1:] == ["--version"]
            env = options["env"]
            assert isinstance(env, dict)
            assert env["PI_OFFLINE"] == "1"
            assert "PI_MEMORY_DIR" not in env
            assert env["PI_CODING_AGENT_DIR"] != "outside"
            assert Path(env["HOME"]).is_relative_to(tmp_path)
            stdout = VERSION + "\n"
        return subprocess.CompletedProcess(args, 0, stdout)

    monkeypatch.setattr(subprocess, "run", run)
    return calls


def test_install(tools: list[str], capsys: pytest.CaptureFixture[str]) -> None:
    target = Path.cwd() / "pi builds" / SHA
    assert installer.main(["install", "--prefix", str(target), "--json"]) == 0
    assert json.loads(capsys.readouterr().out) == {
        "revision": SHA,
        "root": str(target),
        "cli": str(target / "node_modules/.bin/pi"),
        "packages": [str(target / "packages/one")],
    }
    assert tools == ["git", "git", "uv venv --relocatable .venv", "uv sync --no-dev", "npm", "npm", "pi"]
    assert (target / "packages/one/dist/index.ts").is_file()
    assert list(target.parent.iterdir()) == [target]


@pytest.mark.usefixtures("tools")
def test_module_invocation(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    monkeypatch.setattr("sys.argv", ["installer", "install", "--prefix", "candidate"])
    with pytest.raises(SystemExit) as result:
        runpy.run_path(str(installer.__file__), run_name="__main__")
    assert result.value.code == 0
    assert capsys.readouterr().out.strip() == str(Path.cwd() / "candidate")


@pytest.mark.parametrize("kind", ["directory", "file", "dangling", "link"])
def test_existing_install_is_untouched(kind: str, tools: list[str]) -> None:
    target = Path("candidate")
    old = Path("active")
    old.mkdir()
    (old / "settings.json").write_text("unchanged")
    if kind == "directory":
        target.mkdir()
    elif kind == "file":
        target.touch()
    else:
        target.symlink_to(old if kind == "link" else "missing")
    assert installer.main(["install", "--prefix", str(target)]) == 1
    assert not tools
    assert target.exists(follow_symlinks=False)
    assert (old / "settings.json").read_text() == "unchanged"


@pytest.mark.usefixtures("tools")
@pytest.mark.parametrize(
    "failure", ["fetch", "venv", "sync", "install", "build", "version", "entry", "empty", "missing-program"]
)
def test_failure_discards_staging(
    failure: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    base = Path.cwd()
    old = base / "active"
    old.write_text("still running")
    run = subprocess.run

    def fail(args: list[str], **options: Any) -> subprocess.CompletedProcess:
        if failure == "missing-program":
            raise FileNotFoundError("git")
        if args[1] == {"fetch": "archive", "install": "ci", "build": "run"}.get(failure, failure):
            raise subprocess.CalledProcessError(1, args)
        result = run(args, **options)
        if failure == "version" and args[1] == "--version":
            result.stdout = "9.9.9"
        if failure == "entry" and args[1] == "run":
            next(base.rglob("index.ts")).unlink()
        if failure == "empty" and args[1] == "run":
            next(base.rglob("one/package.json")).write_text("{}")
        return result

    monkeypatch.setattr(subprocess, "run", fail)
    assert installer.main(["install", "--prefix", "candidate", "--json"]) == 1
    output = capsys.readouterr()
    assert output.err
    assert not output.out
    assert old.read_text() == "still running"
    assert list(base.iterdir()) == [old]


def test_install_runs_without_jsonschema(
    tools: list[str], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setitem(sys.modules, "jsonschema", None)
    monkeypatch.setattr(scripts, "installer", installer)
    monkeypatch.setattr(scripts, "doctor", doctor)
    monkeypatch.delitem(sys.modules, "scripts.installer", raising=False)
    monkeypatch.delitem(sys.modules, "scripts.doctor", raising=False)
    fresh = importlib.import_module("scripts.installer")
    target = Path.cwd() / "bootstrap" / SHA
    assert fresh.main(["install", "--prefix", str(target), "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["root"] == str(target)
    assert tools == ["git", "git", "uv venv --relocatable .venv", "uv sync --no-dev", "npm", "npm", "pi"]


def test_scripts_inventory_is_closed() -> None:
    scripts_dir = Path(installer.__file__).resolve().parent
    assert {p.name for p in scripts_dir.iterdir() if p.name != "__pycache__"} == {
        "coverage.py",
        "doctor.py",
        "installer.py",
        "packages.py",
    }


PROFILES = {
    name: {"chain": [{"model": "example/one"}, {"model": "other/two"}]}
    for name in ("default", "deep", "cheap", "frontier", "review")
}


MANAGED = {
    name: {
        "name": f"Router {name}",
        "strategy": "ordered" if name == "cheap" else "balanced",
        "exhaustionPolicy": "wait",
        "chain": [{"model": "anthropic/first"}, {"model": "openai-codex/second"}],
    }
    for name in PROFILES
}


def put(path: Path, value: object) -> None:
    path.write_text(json.dumps(value))
    path.chmod(0o600)


def get(path: Path) -> dict:
    return json.loads(path.read_text())


@pytest.fixture
def exporter_paths(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path, Path]:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    root = tmp_path / "candidate"
    artifact = root / "packages/session-kit/dist/pi-stats-export.mjs"
    artifact.parent.mkdir(parents=True)
    artifact.write_bytes(b"// built exporter\n")
    return root, artifact, home / ".local/lib/pi-stats-export.mjs"


@pytest.mark.parametrize("existing", ["none", "copy", "schedule"])
def test_refresh_usage_exporter(exporter_paths: tuple[Path, Path, Path], existing: str) -> None:
    root, artifact, exporter = exporter_paths
    home = Path.home()
    schedule_cfg = home / ".local/state/pi-usage-sync/config.json"
    if existing == "copy":
        exporter.parent.mkdir(parents=True)
        exporter.write_bytes(b"// previous exporter\n")
    if existing == "schedule":
        schedule_cfg.parent.mkdir(parents=True)
        put(schedule_cfg, {"fixture": True})

    installer.refresh_usage_exporter(root, home)

    if existing == "none":
        assert not (home / ".local").exists()
    else:
        assert exporter.read_bytes() == artifact.read_bytes()
        assert list(exporter.parent.iterdir()) == [exporter]
    if existing == "schedule":
        assert get(schedule_cfg) == {"fixture": True}
    assert not (home / "Library").exists()
    assert not (home / ".config").exists()


def test_missing_exporter_build_leaves_old_copy(
    exporter_paths: tuple[Path, Path, Path], caplog: pytest.LogCaptureFixture
) -> None:
    root, artifact, exporter = exporter_paths
    artifact.unlink()
    exporter.parent.mkdir(parents=True)
    exporter.write_bytes(b"old")
    installer.refresh_usage_exporter(root, Path.home())
    assert exporter.read_bytes() == b"old"
    assert "Usage exporter not built" in caplog.text


def test_interrupted_exporter_copy_leaves_old_copy(
    exporter_paths: tuple[Path, Path, Path], monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    root, artifact, exporter = exporter_paths
    exporter.parent.mkdir(parents=True)
    exporter.write_bytes(b"old")

    def fail(source: Path, destination: Path) -> None:
        assert source == artifact
        destination.write_bytes(b"partial")
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(installer.shutil, "copyfile", fail)
    installer.refresh_usage_exporter(root, Path.home())
    assert exporter.read_bytes() == b"old"
    assert list(exporter.parent.iterdir()) == [exporter]
    assert "Usage exporter update failed" in caplog.text


def test_configure_refreshes_exporter_after_publication(agent: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[Path] = []

    def refresh(root: Path, home: Path) -> None:
        assert root == Path.cwd()
        assert home == agent.parent
        assert (agent / "settings.json").is_file()
        calls.append(home)

    monkeypatch.setattr(installer, "refresh_usage_exporter", refresh)
    assert configure(agent) == 0
    assert calls == [agent.parent]


@pytest.fixture
def agent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "agent"
    root.mkdir()
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(tmp_path / "wrong"))
    monkeypatch.setattr(installer, "verify", lambda *_: [])
    monkeypatch.setattr(doctor, "run_doctor", lambda *args, **kwargs: [])
    put(tmp_path / "access.json", {"trustedDirectories": ["~/project"]})
    return root


def configure(agent: Path) -> int:
    return installer.main(
        [
            "configure",
            "--agent-dir",
            str(agent),
            "--plan-access",
            str(agent.parent / "access.json"),
            "--link",
            "~/current",
        ]
    )


def old_web(agent: Path) -> None:
    put(
        agent / "web-search.json",
        {
            "private": "keep",
            "provider": "duckduckgo",
            "workflow": "none",
            "autoOpenBrowser": False,
            "fetchRouting": {"allowRemoteHostedProviders": True},
            "shortcuts": {"activity": "alt+w"},
            "commands": {"websearch": {"enabled": True}, "curator": {"enabled": False}},
        },
    )


def test_personal_defaults_and_reapply(agent: Path) -> None:
    put(
        agent / "settings.json",
        {
            "externalEditor": "vim",
            "defaultProvider": "router",
            "fullscreen": True,
            "lastChangelogVersion": "1",
            "packages": ["npm:@nredd/pi-preset@1", "npm:@nredd/pi-subscription-router@1"],
        },
    )
    put(
        agent / "personal.local.json",
        {"version": 1, "settings": {"defaultThinkingLevel": "high", "packages": ["npm:extra"]}},
    )
    put(
        agent / "deferred-tools.json",
        {
            "alwaysActive": ["local_pin"],
            "activeSkills": ["local"],
            "activeSkillDirs": ["~/custom-skills"],
            "neverDefer": ["local_pin"],
            "blockedTools": ["other"],
            "blockedPrefixes": ["private_"],
        },
    )
    put(
        agent / "settings.json",
        get(agent / "settings.json")
        | {"piHarness": {"router": {"profiles": PROFILES}, "deferredTools": {"neverDefer": ["local"]}}},
    )
    old_web(agent)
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
    assert cfg["piHarness"]["router"] == {"profiles": PROFILES}
    assert "enabledModels" not in cfg
    assert cfg["packages"][0] == "~/current/packages/preset"
    assert {"source": "~/current/packages/computer-use", "extensions": []} in cfg["packages"]
    assert cfg["packages"][-1] == "npm:extra"
    assert "~/current/packages/subscription-router" in cfg["packages"]
    sub = get(agent / "subagents.json")
    assert sub["packageAgents"] == ["pi-preset"]
    assert sub["maxConcurrent"] == 30
    pins = get(agent / "deferred-tools.json")
    assert pins["promotionLifetime"] == "persist"
    assert pins["blockedTools"] == ["other"]
    assert pins["blockedPrefixes"] == ["private_"]
    assert "local" in pins["neverDefer"]
    assert {"local", "ship-issue", "code-review", "shipping-contract", "get-it-merged"} <= set(
        pins["activeSkills"]
    )
    assert {"~/custom-skills", "~/.agents/skills", "~/.pi/agent/skills"} <= set(pins["activeSkillDirs"])
    assert {"git_status", "ssh_exec", "monitor_start", "local_pin"} <= set(pins["alwaysActive"]) & set(
        pins["neverDefer"]
    )
    assert doctor.memory(agent, {"memory", "deferred-context-engine"}, env={}) == 5
    plan = get(agent / "pi-plan-mode.json")
    assert plan["trustedDirectories"] == ["~/project"]
    assert "Agent" in plan["defaultPlanTools"]
    assert get(agent / "web-search.json")["private"] == "keep"
    web = get(agent / "web-search.json")
    assert web["workflow"] == "none"
    assert "provider" not in web
    assert "fetchRouting" not in web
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
        "router": {"profiles": {**PROFILES, "cheap": {"chain": [{"model": "new/model"}]}}},
    }
    put(agent / "settings.json", {"enabledModels": ["router/default", "new/model"], "piHarness": overrides})
    assert configure(agent) == 0
    cfg = get(agent / "settings.json")
    assert cfg["enabledModels"] == ["router/default", "new/model"]
    assert cfg["piHarness"] == overrides
    assert "cheap" not in get(agent / "subagents.json")["modelTiers"]
    assert get(agent / "subscription-router.json") == overrides["router"]
    assert get(agent / "subagents.json")["maxConcurrent"] == 4
    assert get(agent / "web-search.json")["workflow"] == "auto-summary"
    assert get(agent / "pi-plan-mode.json")["thinkingLevel"] == "high"


def test_enterprise_replaces_personal_selection_and_merges_providers(agent: Path) -> None:
    put(agent / "settings.json", {"piHarness": {"router": {"profiles": PROFILES}}})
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
    assert "enabledModels" not in get(agent / "settings.json")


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
    agent: Path, caplog: pytest.LogCaptureFixture
) -> None:
    assert configure(agent) == 0
    (agent / "models.json").write_text('{"SENTINEL"')
    put(agent / "enterprise.local.json", {"version": 1, "models": {"providers": {"company": {}}}})
    before = {p: p.read_bytes() for p in agent.iterdir()}
    assert configure(agent) == 1
    assert before == {p: p.read_bytes() for p in agent.iterdir()}
    assert "invalid input or installation" in caplog.text
    assert "SENTINEL" not in caplog.text


def test_module_without_local_policy(agent: Path) -> None:
    assert installer.main(["configure", "--agent-dir", str(agent)]) == 0
    assert not (agent / "models.json").exists()
    assert not (agent / "models-store.json").exists()
    assert get(agent / "keybindings.json") == get(installer.PRESET)["keybindings"]
    assert not (agent / "keybindings.json").stat().st_mode & 0o077
    assert "enabledModels" not in get(agent / "settings.json")
    assert get(agent / "subagents.json")["modelResolution"]["routerTiers"]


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


def test_native_provider_choice_cannot_become_a_legacy_pin_on_repeat(agent: Path) -> None:
    native = {
        "provider": "duckduckgo",
        "fetchRouting": {"allowRemoteHostedProviders": True},
        "webSearch": {"allowedProviders": ["duckduckgo", "brave"]},
    }
    put(agent / "web-search.json", native)
    for _ in range(2):
        assert configure(agent) == 0
        assert native.items() <= get(agent / "web-search.json").items()


@pytest.mark.parametrize("restricted", [False, True])
def test_partial_web_route_preserves_native_providers(agent: Path, restricted: bool) -> None:
    route = {"providers": ["brave"], "fallbackOn": ["network"]}
    limits = {"allowedProviders": ["brave"]} if restricted else {}
    put(agent / "web-search.json", {"webSearch": limits, "searchRouting": route})
    override = {"fallbackOn": ["empty"]}
    put(agent / "settings.json", {"piHarness": {"webSearch": {"searchRouting": override}}})
    for _ in range(2):
        assert configure(agent) == 0
        assert get(agent / "web-search.json")["searchRouting"] == route | override
    put(agent / "settings.json", {})
    assert configure(agent) == 0
    assert get(agent / "web-search.json")["searchRouting"] == route


def test_explicit_primary_provider_beats_default_routing(agent: Path) -> None:
    put(agent / "settings.json", {"piHarness": {"webSearch": {"provider": "duckduckgo"}}})
    for _ in range(2):
        assert configure(agent) == 0
        assert get(agent / "web-search.json")["provider"] == "duckduckgo"


def test_provider_changes_do_not_require_a_model_list(agent: Path) -> None:
    put(agent / "enterprise.local.json", {"version": 1, "models": {"providers": {"work": {"name": "test"}}}})
    assert configure(agent) == 0
    assert get(agent / "models.json") == {"providers": {"work": {"name": "test"}}}


def test_personal_choices_follow_the_profile_and_survive_a_checkout_change(agent: Path) -> None:
    router = {"profiles": PROFILES}
    choices = {
        "piHarness": {"subagents": {"maxConcurrent": 7}, "router": router},
        "enabledModels": ["router/default", "other/two"],
        "defaultProvider": "router",
        "defaultModel": "default",
    }
    args = ["--agent-dir", str(agent)]
    assert installer.main(["configure", *args]) == 0
    put(agent / "settings.json", get(agent / "settings.json") | choices)
    assert installer.main(["configure", *args]) == 0
    assert get(agent / "subagents.json")["maxConcurrent"] == 7
    assert installer.main(["configure", *args, "--link", "~/different"]) == 0
    assert get(agent / "settings.json")["enabledModels"] == choices["enabledModels"]

    work = agent / "enterprise.local.json"
    put(work, {"version": 1, "settings": {"defaultProvider": "work", "enabledModels": ["work/model"]}})
    for _ in range(2):
        assert configure(agent) == 0
        assert "piHarness" not in get(agent / "settings.json")
        assert "other/two" not in (agent / "settings.json").read_text()
        assert get(agent / "subagents.json")["maxConcurrent"] == 30
    work.unlink()
    assert configure(agent) == 0
    assert choices.items() <= get(agent / "settings.json").items()
    assert get(agent / "subagents.json")["maxConcurrent"] == 7
    assert get(agent / installer.STATE) == {"migrations": ["hideThinkingBlock"]}


def test_enterprise_only_machine_never_seeds_personal_from_enterprise(agent: Path) -> None:
    work = agent / "enterprise.local.json"
    put(work, {"version": 1, "settings": {"defaultProvider": "work", "enabledModels": ["work/model"]}})
    assert configure(agent) == 0
    work.unlink()
    assert configure(agent) == 0
    assert "enabledModels" not in get(agent / "settings.json")


def test_global_provider_restriction_also_applies_to_existing_generated_routes(agent: Path) -> None:
    assert configure(agent) == 0
    cfg = get(agent / "settings.json")
    cfg["piHarness"] = {"webSearch": {"webSearch": {"allowedProviders": ["brave"]}}}
    put(agent / "settings.json", cfg)
    assert configure(agent) == 0
    web = get(agent / "web-search.json")
    assert web["webSearch"]["allowedProviders"] == ["brave"]
    assert "searchRouting" not in web


def test_staged_package_paths_are_relative_to_the_final_agent_directory(
    agent: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = "local/addon"
    source = {"source": path, "extensions": []}
    put(agent / "personal.local.json", {"version": 1, "settings": {"packages": [source, "another"]}})

    def inspect(stage: Path, **_: object) -> list:
        refs = get(stage / "settings.json")["packages"]
        assert refs[-2:] == [{"source": str(agent / path), "extensions": []}, str(agent / "another")]
        return []

    monkeypatch.setattr(doctor, "run_doctor", inspect)
    assert configure(agent) == 0
    assert get(agent / "settings.json")["packages"][-2:] == [source, "another"]


def test_enterprise_cannot_add_router_by_its_candidate_path(agent: Path) -> None:
    router = str(Path.cwd() / "packages/subscription-router")
    put(agent / "enterprise.local.json", {"version": 1, "settings": {"packages": [router]}})
    assert configure(agent) == 1
    assert not (agent / "settings.json").exists()


@pytest.mark.parametrize("incoming", [True, False])
@pytest.mark.parametrize(
    "models",
    [
        [{"id": "a"}, {"id": "a", "name": "second"}],
        {},
        [{"id": None}],
        [{"id": 42}],
        [{"id": " "}],
    ],
)
def test_invalid_models_are_rejected_before_writes(agent: Path, incoming: bool, models: object) -> None:
    invalid = {"providers": {"work": {"models": models}}}
    empty = {"providers": {"work": {"models": []}}}
    put(agent / "models.json", empty if incoming else invalid)
    put(agent / "enterprise.local.json", {"version": 1, "models": invalid if incoming else empty})
    before = {p: p.read_bytes() for p in agent.iterdir()}
    assert configure(agent) == 1
    assert before == {p: p.read_bytes() for p in agent.iterdir()}


def test_remote_page_extraction_is_opt_in(agent: Path) -> None:
    assert configure(agent) == 0
    path = agent / "web-search.json"
    assert "allowRemoteHostedProviders" not in get(path).get("fetchRouting", {})
    for opt_in in (False, True):
        put(path, {"fetchRouting": {"allowRemoteHostedProviders": opt_in}})
        assert configure(agent) == 0
        assert get(path)["fetchRouting"]["allowRemoteHostedProviders"] is opt_in


def test_failed_write_rolls_back_changes_and_created_files(
    agent: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    put(agent / "subagents.json", {"user": True})
    put(agent / "settings.json", {"theme": "keep"})
    before = {p: p.read_bytes() for p in agent.iterdir()}
    replace = Path.replace

    def fail(path: Path, target: Path) -> Path:
        if target == agent / "settings.json":
            raise OSError("out of space")
        return replace(path, target)

    monkeypatch.setattr(Path, "replace", fail)
    assert configure(agent) == 1
    assert before == {p: p.read_bytes() for p in agent.iterdir()}


@pytest.mark.parametrize(
    "source", ["npm:@nredd/pi-preset", "/old/bundle/pi-preset", "~/previous/packages/preset", "npm:extra"]
)
def test_migrating_an_existing_work_profile_does_not_park_its_work_model_as_personal(
    agent: Path, source: str
) -> None:
    work = {"defaultProvider": "work", "defaultModel": "one", "enabledModels": ["work/one"]}
    put(agent / "settings.json", work | {"packages": [source]})
    manifest = agent / "enterprise.local.json"
    put(manifest, {"version": 1, "settings": work})
    assert configure(agent) == 0
    manifest.unlink()
    assert configure(agent) == 0
    assert get(agent / "settings.json")["defaultProvider"] == "router"
    assert "enabledModels" not in get(agent / "settings.json")


def test_personal_ui_preferences_survive_reapply(agent: Path) -> None:
    assert configure(agent) == 0
    path = agent / "settings.json"
    put(path, get(path) | {"theme": "dark", "defaultThinkingLevel": "high"})
    assert configure(agent) == 0
    assert get(path)["theme"] == "dark"
    assert get(path)["defaultThinkingLevel"] == "high"


def test_detect_conflicting_explicit_search_policy_before_writing(agent: Path) -> None:
    put(
        agent / "settings.json",
        {
            "piHarness": {
                "webSearch": {
                    "webSearch": {"allowedProviders": ["brave"]},
                    "searchRouting": {"providers": ["exa"]},
                }
            }
        },
    )
    assert configure(agent) == 1
    assert not (agent / "web-search.json").exists()


def test_existing_personal_duckduckgo_choice_survives_without_the_legacy_profile(agent: Path) -> None:
    put(agent / "web-search.json", {"provider": "duckduckgo"})
    assert configure(agent) == 0
    assert get(agent / "web-search.json")["provider"] == "duckduckgo"


def test_dont_remove_local_tool_denials_to_satisfy_memory_pins(
    agent: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    current = {"blockedPrefixes": ["m"], "blockedTools": ["scratchpad", "unrelated"]}
    put(agent / "deferred-tools.json", current)

    def inspect(stage: Path, **_: object) -> list:
        doctor.memory(stage, {"memory", "deferred-context-engine"}, env={})
        return []

    monkeypatch.setattr(doctor, "run_doctor", inspect)
    assert configure(agent) == 1
    assert get(agent / "deferred-tools.json") == current


def test_profile_switch_restores_identical_choices_and_never_reuses_personal_options(agent: Path) -> None:
    work = agent / "enterprise.local.json"
    web = agent / "web-search.json"
    tools = agent / "deferred-tools.json"
    cfg = agent / "settings.json"
    options = {
        "router": {"profiles": PROFILES},
        "webSearch": {"provider": "brave", "fetchRouting": {"allowRemoteHostedProviders": True}},
        "deferredTools": {"activeSkills": ["personal", "shared"], "activeSkillDirs": ["~/personal-skills"]},
    }
    choices = {
        "defaultProvider": "router",
        "defaultModel": "deep",
        "enabledModels": ["router/deep"],
        "theme": "dark",
        "sessionDir": "~/sessions",
        "piHarness": options,
    }
    put(cfg, choices)
    put(web, {"fetchRouting": {"allowRemoteHostedProviders": False}, "native": "unchanged"})
    put(tools, {"activeSkills": ["shared"]})
    assert configure(agent) == 0
    assert get(cfg)["sessionDir"] == "~/sessions"
    assert get(web)["fetchRouting"]["allowRemoteHostedProviders"]
    pins = get(tools)
    pins["activeSkills"].append("dialog")
    put(tools, pins)
    put(
        work, {"version": 1, "settings": {"theme": "dark", "defaultProvider": "work", "defaultModel": "deep"}}
    )
    assert configure(agent) == 0
    assert "sessionDir" not in get(cfg)
    assert "provider" not in get(web)
    assert get(web)["fetchRouting"]["allowRemoteHostedProviders"] is False
    assert get(web)["native"] == "unchanged"
    assert "personal" not in get(tools)["activeSkills"]
    assert "~/personal-skills" not in get(tools)["activeSkillDirs"]
    assert {"shared", "dialog"} <= set(get(tools)["activeSkills"])
    work.unlink()
    assert configure(agent) == 0
    assert choices.items() <= get(cfg).items()
    assert "personal" in get(tools)["activeSkills"]
    assert "~/personal-skills" in get(tools)["activeSkillDirs"]
    assert get(web)["provider"] == "brave"
    assert get(web)["fetchRouting"]["allowRemoteHostedProviders"]
    edited = get(cfg)
    edited["piHarness"] = {"router": {"profiles": PROFILES}}
    put(cfg, edited)
    assert configure(agent) == 0
    assert "provider" not in get(web)
    assert get(web)["fetchRouting"]["allowRemoteHostedProviders"] is False
    assert "personal" not in get(tools)["activeSkills"]
    assert "~/personal-skills" not in get(tools)["activeSkillDirs"]
    assert get(agent / installer.STATE) == {"migrations": ["hideThinkingBlock"]}


@pytest.mark.parametrize("key", ["provider", "searchProvider"])
@pytest.mark.parametrize("selection", ["duckduckgo", ["brave", "duckduckgo"]])
def test_disallowed_provider_is_rejected_before_web_access_loads(
    agent: Path, key: str, selection: object
) -> None:
    put(agent / "web-search.json", {key: selection})
    put(agent / "settings.json", {"piHarness": {"webSearch": {"webSearch": {"allowedProviders": ["brave"]}}}})
    assert configure(agent) == 1
    assert get(agent / "web-search.json") == {key: selection}


def test_undoing_first_install_overrides_cannot_restore_retired_web_policy(agent: Path) -> None:
    old_web(agent)
    prefs = {"fetchRouting": {"allowRemoteHostedProviders": False}, "provider": "brave"}
    put(agent / "settings.json", {"piHarness": {"webSearch": prefs}})
    assert configure(agent) == 0
    assert get(agent / "web-search.json")["provider"] == "brave"
    put(agent / "enterprise.local.json", {"version": 1})
    assert configure(agent) == 0
    web = get(agent / "web-search.json")
    assert "provider" not in web
    assert "fetchRouting" not in web
    assert web["private"] == "keep"


def test_no_explicit_enterprise_selection_preserves_legacy_personal_settings(agent: Path) -> None:
    prefs = {"theme": "dark", "sessionDir": "~/my-sessions"}
    put(agent / "settings.json", prefs | {"packages": ["npm:@nredd/pi-preset"]})
    work = agent / "enterprise.local.json"
    put(work, {"version": 1, "models": {"providers": {"example": {}}}})
    assert configure(agent) == 0
    work.unlink()
    assert configure(agent) == 0
    assert prefs.items() <= get(agent / "settings.json").items()


def test_personal_install_routes_automatically_without_choosing_physical_models(agent: Path) -> None:
    assert configure(agent) == 0
    cfg = get(agent / "settings.json")
    assert not {"enabledModels", "externalEditor", "piHarness"} & cfg.keys()
    assert (cfg["defaultProvider"], cfg["defaultModel"]) == ("router", "default")
    assert "~/current/packages/subscription-router" in cfg["packages"]
    assert get(agent / "subscription-router.json") == {"auto": True}
    sub = get(agent / "subagents.json")
    assert sub["modelTiers"] == {"routed-default": ["router/default"], "routed-deep": ["router/deep"]}
    assert sub["modelResolution"]["routerTiers"]
    assert get(agent / "pi-session-kit.json")["titles"] == {"enabled": True, "model": "router/cheap"}
    assert sub["agentModels"]["Explore"] == "@cheap"
    assert sub["agentModels"]["review-standards"] == "@review-standards"
    assert sub["agentModels"]["review-spec"] == "@review-spec"
    assert sub["agentModels"]["review-coherence"] == "@review-coherence"
    assert get(agent / "pi-plan-mode.json")["trustedDirectories"] == ["~/project"]
    assert configure(agent) == 0
    assert get(agent / "settings.json") == cfg


@pytest.fixture
def retired(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Stand in for the retired files without shipping their model inventory."""
    scope = [*(f"router/{name}" for name in MANAGED), "anthropic/first", "openai-codex/second"]
    monkeypatch.setattr(
        installer, "RETIRED_PROFILES", {name: installer.fingerprint(value) for name, value in MANAGED.items()}
    )
    monkeypatch.setattr(installer, "RETIRED_SCOPE", installer.fingerprint(scope))
    return scope


@pytest.mark.parametrize("customized", [False, True])
def test_retire_five_pinned_chains_and_only_their_generated_scope(
    agent: Path, customized: bool, retired: list[str]
) -> None:
    scope = ["router/default", "example/one"]
    if not customized:
        scope = retired
    put(
        agent / "settings.json",
        {"defaultProvider": "router", "defaultModel": "default", "enabledModels": scope},
    )
    put(agent / "subscription-router.json", {"profiles": MANAGED})
    assert configure(agent) == 0
    assert get(agent / "subscription-router.json") == {"auto": True}
    cfg = get(agent / "settings.json")
    assert "piHarness" not in cfg
    assert cfg.get("enabledModels") == (scope if customized else None)


def test_customized_scope_order_survives_retirement(agent: Path, retired: list[str]) -> None:
    scope = [*retired[:-2], retired[-1], retired[-2]]
    put(agent / "settings.json", {"enabledModels": scope})
    put(agent / "subscription-router.json", {"profiles": MANAGED})
    assert configure(agent) == 0
    assert get(agent / "settings.json")["enabledModels"] == scope
    assert get(agent / "subscription-router.json") == {"auto": True}


def test_personal_title_choice_respects_overrides_and_profile_switches(agent: Path) -> None:
    put(agent / "settings.json", {"piHarness": {"sessionKit": {"titles": {"model": "example/title"}}}})
    title = agent / "pi-session-kit.json"
    assert configure(agent) == 0
    assert get(title)["titles"]["model"] == "example/title"
    work = agent / "enterprise.local.json"
    put(work, {"version": 1, "settings": {"defaultProvider": "work"}})
    assert configure(agent) == 0
    assert get(title)["titles"] == {"enabled": False}
    selected = {"model": "work/title"}
    put(work, {"version": 1, "settings": {"piHarness": {"sessionKit": {"titles": selected}}}})
    assert configure(agent) == 0
    assert get(title)["titles"] == {"enabled": True, "model": "work/title"}
    work.unlink()
    assert configure(agent) == 0
    assert get(title)["titles"]["model"] == "example/title"
    put(agent / "settings.json", {"piHarness": {"router": False}})
    assert configure(agent) == 0
    assert "model" not in get(title)["titles"]


def test_custom_model_and_extra_profile_survive_retirement(agent: Path, retired: list[str]) -> None:
    changed = MANAGED["review"] | {"chain": [{"model": "anthropic/other"}, {"model": "openai-codex/second"}]}
    extra = {"review": changed, "local": PROFILES["cheap"]}
    put(agent / "settings.json", {"enabledModels": retired})
    put(agent / "subscription-router.json", {"profiles": MANAGED | extra, "providers": {}})
    assert configure(agent) == 0
    native = {"auto": True, "profiles": extra, "providers": {}}
    assert get(agent / "subscription-router.json") == native
    cfg = get(agent / "settings.json")
    assert cfg["piHarness"]["router"] == native
    assert "enabledModels" not in cfg
    assert "review" not in get(agent / "subagents.json")["modelTiers"]


def test_five_personal_profiles_are_not_necessarily_managed(agent: Path) -> None:
    custom = {"profiles": PROFILES}
    put(agent / "subscription-router.json", custom)
    assert configure(agent) == 0
    assert get(agent / "settings.json")["piHarness"]["router"] == custom
    assert get(agent / "subscription-router.json") == custom
    sub = get(agent / "subagents.json")
    for role in (
        "Explore",
        "Plan",
        "review-standards",
        "review-spec",
        "review-coherence",
        "architect",
        "critic",
        "researcher",
        "verifier",
    ):
        tier = sub["agentModels"].get(role, sub["agentModels"]["*"])
        assert tier[1:] in PROFILES
        assert tier[1:] not in sub["modelTiers"]
    assert sub["modelResolution"]["routerTiers"] is True
    for role, route in (
        ("general-purpose", "default"),
        ("debugger", "deep"),
        ("orchestrator", "deep"),
        ("principal-investigator", "deep"),
    ):
        assert sub["modelTiers"][sub["agentModels"][role][1:]] == ["router/" + route]


def test_provider_order_only_needs_one_preference(agent: Path) -> None:
    cfg = {"piHarness": {"router": {"providerOrder": ["openai-codex", "anthropic"]}}}
    put(agent / "settings.json", cfg)
    assert configure(agent) == 0
    assert get(agent / "subscription-router.json") == {"auto": True, **cfg["piHarness"]["router"]}
    assert "enabledModels" not in get(agent / "settings.json")


@pytest.mark.parametrize("key", ["settings", "router", "deferredTools", "toggleShortcut"])
def test_plan_access_file_cannot_become_a_second_settings_source(agent: Path, key: str) -> None:
    put(agent.parent / "access.json", {key: {}})
    assert configure(agent) == 1
    assert not list(agent.iterdir())


def test_primary_settings_enable_and_disable_routing_without_reimport(agent: Path) -> None:
    path = agent / "settings.json"
    put(path, {"piHarness": {"router": {"profiles": {"default": PROFILES["default"]}}}})
    assert configure(agent) == 0
    cfg = get(path)
    assert cfg["defaultProvider"] == "router"
    assert get(agent / "subagents.json")["modelTiers"] == {
        "routed-default": ["router/default"],
    }
    cfg["piHarness"] = {"router": False}
    put(path, cfg)
    for _ in range(2):
        assert configure(agent) == 0
        result = get(path)
        assert "defaultProvider" not in result
        assert "defaultModel" not in result
        assert "enabledModels" not in result
        assert result["piHarness"] == {"router": False}
        assert "~/current/packages/subscription-router" not in result["packages"]


def test_native_restricted_search_route_is_retained(agent: Path) -> None:
    route = {"providers": ["duckduckgo"], "fallbackOn": ["network"]}
    put(
        agent / "web-search.json", {"webSearch": {"allowedProviders": ["duckduckgo"]}, "searchRouting": route}
    )
    assert configure(agent) == 0
    assert get(agent / "web-search.json")["searchRouting"] == route


def test_native_provider_alias_is_restored_after_override(agent: Path) -> None:
    put(agent / "web-search.json", {"searchProvider": "exa"})
    put(agent / "settings.json", {"piHarness": {"webSearch": {"provider": "brave"}}})
    assert configure(agent) == 0
    web = get(agent / "web-search.json")
    assert "searchProvider" not in web
    assert web["provider"] == "brave"
    put(agent / "settings.json", {})
    assert configure(agent) == 0
    web = get(agent / "web-search.json")
    assert web["searchProvider"] == "exa"
    assert "provider" not in web


def test_a_new_dialog_pin_during_preflight_aborts_the_update(
    agent: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert configure(agent) == 0
    path = agent / "deferred-tools.json"
    current = get(path)
    current["activeSkills"].append("dialog")
    monkeypatch.setattr(installer, "verify", lambda *_: put(path, current))
    assert configure(agent) == 1
    assert get(path) == current


def test_removing_router_keeps_an_explicit_physical_startup_model(agent: Path) -> None:
    path = agent / "settings.json"
    put(
        path,
        {
            "defaultProvider": "provider",
            "defaultModel": "choice",
            "piHarness": {"router": {"profiles": PROFILES}},
        },
    )
    assert configure(agent) == 0
    cfg = get(path)
    assert cfg["defaultProvider"] == "provider"
    assert cfg["defaultModel"] == "choice"
    cfg["piHarness"] = {"router": False}
    cfg["enabledModels"] = ["router/default", "provider/choice"]
    put(path, cfg)
    assert configure(agent) == 0
    result = get(path)
    assert result["enabledModels"] == ["provider/choice"]
    assert result["defaultProvider"] == "provider"
    assert result["defaultModel"] == "choice"


@pytest.mark.parametrize("start_at_work", [False, True])
@pytest.mark.usefixtures("retired")
def test_migration_keeps_routes_with_a_physical_startup_and_a_personal_shortcut(
    agent: Path, start_at_work: bool
) -> None:
    choices = {
        "defaultProvider": "example",
        "defaultModel": "one",
        "enabledModels": ["router/default", "example/one"],
    }
    put(agent / "settings.json", choices)
    put(agent / "subscription-router.json", {"profiles": MANAGED})
    put(agent / "pi-plan-mode.json", {"toggleShortcut": "alt+p", "trustedDirectories": ["~/old"]})
    if start_at_work:
        work = agent / "enterprise.local.json"
        put(work, {"version": 1, "settings": {"defaultProvider": "work"}})
        assert configure(agent) == 0
        assert "piHarness" not in get(agent / "settings.json")
        work.unlink()
    assert configure(agent) == 0
    result = get(agent / "settings.json")
    assert choices.items() <= result.items()
    assert result["piHarness"] == {"planMode": {"toggleShortcut": "alt+p"}}
    assert get(agent / "subscription-router.json") == {"auto": True}
    assert get(agent / "pi-plan-mode.json")["trustedDirectories"] == ["~/project"]
    assert "~/current/packages/subscription-router" in result["packages"]


@pytest.mark.parametrize(
    "source", ["~/previous/packages/subscription-router", "npm:@nredd/pi-subscription-router@1"]
)
def test_preexisting_package_paths_do_not_imply_migration_already_ran(agent: Path, source: str) -> None:
    path = agent / "settings.json"
    put(
        path,
        {
            "packages": [{"source": "~/previous/packages/preset"}, source],
            "defaultProvider": "example",
            "defaultModel": "one",
        },
    )
    put(agent / "pi-plan-mode.json", {"toggleShortcut": "alt+x"})
    router = {"profiles": {"custom": PROFILES["default"]}}
    put(agent / "subscription-router.json", router)
    assert configure(agent) == 0
    cfg = get(path)
    assert cfg["piHarness"] == {"router": router, "planMode": {"toggleShortcut": "alt+x"}}
    assert cfg["defaultProvider"] == "example"
    assert cfg["defaultModel"] == "one"
    assert "enabledModels" not in cfg
    assert get(agent / "subagents.json")["agentModels"] == {"*": "@custom"}
    del cfg["piHarness"]
    put(path, cfg)
    assert configure(agent) == 0
    assert "piHarness" not in get(path)
    assert "toggleShortcut" not in get(agent / "pi-plan-mode.json")


def test_global_router_can_be_removed_and_restored_without_a_provisioned_model_list(agent: Path) -> None:
    path = agent / "settings.json"
    router = {"profiles": {"custom": PROFILES["default"]}}
    provision = {"piHarness": {"router": router}, "packages": ["npm:extra"]}
    put(agent / "personal.local.json", {"version": 1, "settings": provision})
    assert configure(agent) == 0
    cfg = get(path)
    assert cfg["defaultModel"] == "custom"
    assert get(agent / "subagents.json")["agentModels"] == {"*": "@custom"}
    del cfg["piHarness"]
    put(path, cfg)
    assert configure(agent) == 0
    cfg = get(path)
    assert "piHarness" not in cfg
    assert cfg["defaultProvider"] == "router"
    assert cfg["defaultModel"] == "default"
    assert get(agent / "subscription-router.json") == {"auto": True}
    assert "npm:extra" in cfg["packages"]
    put(path, cfg | {"piHarness": {"router": router}})
    assert configure(agent) == 0
    cfg = get(path)
    assert cfg["defaultProvider"] == "router"
    assert cfg["defaultModel"] == "custom"
    assert "enabledModels" not in cfg


@pytest.mark.parametrize(
    "scope",
    [
        ["example/one"],
        ["example/one", "router/default"],
        ["router/default", "example/one", "router/cheap"],
    ],
)
def test_enabling_router_respects_an_explicit_physical_scope(agent: Path, scope: list[str]) -> None:
    path = agent / "settings.json"
    put(path, {"enabledModels": scope, "piHarness": {"router": {"profiles": PROFILES}}})
    assert configure(agent) == 0
    assert get(path)["enabledModels"] == scope
    assert "defaultProvider" not in get(path)


@pytest.mark.parametrize(
    ("filters", "active"),
    [
        ({"autoload": False}, False),
        ({"extensions": ["!index.ts"]}, False),
        ({"autoload": False, "extensions": ["+src/index.ts"]}, True),
    ],
)
def test_migration_obeys_existing_router_filters(agent: Path, filters: dict, active: bool) -> None:
    entry = {"source": "~/old/packages/subscription-router", **filters}
    put(agent / "settings.json", {"packages": [entry]})
    put(agent / "subscription-router.json", {"profiles": MANAGED})
    assert configure(agent) == 0
    cfg = get(agent / "settings.json")
    assert ("~/current/packages/subscription-router" in cfg["packages"]) == active
    assert ("defaultProvider" in cfg) == active


def test_provider_alone_cannot_identify_a_prior_work_profile(agent: Path) -> None:
    work = agent / "enterprise.local.json"
    pref = {
        "defaultProvider": "shared",
        "defaultModel": "personal",
        "sessionDir": "~/personal",
        "enabledModels": ["router/default", "shared/personal"],
        "piHarness": {"router": {"auto": True}},
    }
    put(agent / "settings.json", pref)
    put(work, {"version": 1, "settings": {"defaultProvider": "shared"}})
    assert configure(agent) == 0
    assert "sessionDir" not in get(agent / "settings.json")
    work.unlink()
    assert configure(agent) == 0
    assert pref.items() <= get(agent / "settings.json").items()


@pytest.mark.parametrize(
    "options",
    [
        {"deferredTools": {"activeSkills": "one"}},
        {"deferredTools": {"activeSkillDirs": "one"}},
        {"deferredTools": {"alwaysActive": [42]}},
        {"webSearch": {"searchRouting": {"providers": []}}},
        {"webSearch": {"searchRouting": {"providers": ["duckduckgo", "DuckDuckGo"]}}},
        {"webSearch": {"searchRouting": {"fallbackOn": []}}},
        {"webSearch": {"provider": ["Brave", "brave"]}},
        {"webSearch": {"webSearch": {"allowedProviders": ["Brave", "brave"]}}},
    ],
)
def test_invalid_lists_are_rejected_before_replacing_settings(agent: Path, options: dict) -> None:
    put(agent / "settings.json", {"piHarness": options})
    assert configure(agent) == 1
    assert list(agent.iterdir()) == [agent / "settings.json"]


def test_first_work_switch_does_not_confuse_two_models_from_one_provider(agent: Path) -> None:
    work = agent / "enterprise.local.json"
    choices = {"defaultProvider": "shared", "defaultModel": "personal", "sessionDir": "~/sessions"}
    put(agent / "settings.json", choices)
    put(agent / "pi-plan-mode.json", {"toggleShortcut": "alt+p"})
    put(work, {"version": 1, "settings": {"defaultProvider": "shared", "defaultModel": "work"}})
    assert configure(agent) == 0
    assert "sessionDir" not in get(agent / "settings.json")
    work.unlink()
    assert configure(agent) == 0
    restored = get(agent / "settings.json")
    assert choices.items() <= restored.items()
    assert restored["piHarness"]["planMode"]["toggleShortcut"] == "alt+p"


@pytest.mark.parametrize("source", ["pi-plan-mode.json", "plan-mode.json"])
def test_personal_plan_choices_migrate_without_importing_old_access_or_overriding_global(
    agent: Path, source: str
) -> None:
    personal = {
        "planModel": "@deep",
        "defaultImplementationModel": {"provider": "example", "modelId": "one"},
        "defaultImplementationThinkingLevel": "high",
        "defaultPlanExportPath": "docs/PLAN.md",
        "defaultPlanTools": ["read"],
        "implementationPlanRetention": "keep",
        "modelPlanEntry": False,
        "toggleShortcut": "alt+p",
    }
    put(
        agent / source,
        personal
        | {"trustedDirectories": ["~/old"], "safeSubcommands": {"ssh": ["old"]}, "thinkingLevel": "low"},
    )
    original = (agent / source).read_bytes()
    prefs = {"planMode": {"thinkingLevel": "high"}, "router": {"profiles": PROFILES}}
    put(agent / "settings.json", {"piHarness": prefs})
    assert configure(agent) == 0
    assert get(agent / "settings.json")["piHarness"]["planMode"] == personal | {"thinkingLevel": "high"}
    plan = agent / "pi-plan-mode.json"
    assert get(plan)["trustedDirectories"] == ["~/project"]
    assert "safeSubcommands" not in get(plan)
    work = agent / "enterprise.local.json"
    put(work, {"version": 1})
    assert configure(agent) == 0
    assert get(plan)["defaultPlanTools"] == get(installer.PRESET)["planMode"]["defaultPlanTools"]
    work.unlink()
    for _ in range(2):
        assert configure(agent) == 0
        assert personal.items() <= get(plan).items()
    if source != plan.name:
        assert (agent / source).read_bytes() == original


def test_first_personal_apply_seeds_preferences_even_when_enterprise_started_first(agent: Path) -> None:
    put(agent / "settings.json", {"theme": "dark"})
    work = agent / "enterprise.local.json"
    put(work, {"version": 1, "settings": {"defaultProvider": "work"}})
    put(
        agent / "personal.local.json",
        {"version": 1, "settings": {"piHarness": {"router": {"profiles": PROFILES}}}},
    )
    for _ in range(2):
        assert configure(agent) == 0
        assert "piHarness" not in get(agent / "settings.json")
    work.unlink()
    assert configure(agent) == 0
    assert get(agent / "settings.json")["theme"] == "dark"
    assert get(agent / "settings.json")["piHarness"]["router"] == {"profiles": PROFILES}


def test_a_generated_virtual_tier_cannot_overwrite_a_physical_one(agent: Path) -> None:
    profiles = {"routed-deep": PROFILES["default"], "deep": PROFILES["deep"]}
    put(agent / "settings.json", {"piHarness": {"router": {"profiles": profiles}}})
    assert configure(agent) == 1
    assert not (agent / "subagents.json").exists()


def test_provider_overlay_restores_only_the_fields_it_changed(agent: Path) -> None:
    path = agent / "models.json"
    local = {"baseUrl": "local", "name": "untouched", "models": [{"id": "a", "name": "local"}]}
    same = {"name": "already local"}
    put(path, {"providers": {"shared": local, "other": {"name": "before"}, "same": same}})
    work = agent / "enterprise.local.json"
    overlay = {
        "shared": {
            "baseUrl": "work",
            "apiKey": "work-key",
            "models": [{"id": "a", "name": "work"}, {"id": "b"}],
        },
        "new": {"name": "work"},
        "same": same,
    }
    put(work, {"version": 1, "models": {"providers": overlay}})
    assert configure(agent) == 0
    assert get(path)["providers"]["shared"] == local | overlay["shared"]
    inode = path.stat().st_ino
    assert configure(agent) == 0
    assert path.stat().st_ino == inode
    edited = get(path)
    del edited["providers"]["same"]
    edited["providers"]["other"]["name"] = "edited"
    edited["providers"]["shared"]["headers"] = {"keep": "local"}
    put(path, edited)
    work.unlink()
    assert configure(agent) == 0
    assert get(path)["providers"] == {
        "shared": local | {"headers": {"keep": "local"}},
        "other": {"name": "edited"},
    }
    assert "providers" not in get(agent / installer.STATE)


@pytest.mark.parametrize("providers", [{}, {"work": {"baseUrl": "edited"}}])
def test_provider_overlay_cannot_silently_replace_an_intervening_edit(
    agent: Path, providers: dict, caplog: pytest.LogCaptureFixture
) -> None:
    work = agent / "enterprise.local.json"
    put(work, {"version": 1, "models": {"providers": {"work": {"baseUrl": "original"}}}})
    assert configure(agent) == 0
    path = agent / "models.json"
    put(path, {"providers": providers})
    work.unlink()
    before = {p: p.read_bytes() for p in agent.iterdir()}
    assert configure(agent) == 1
    assert before == {p: p.read_bytes() for p in agent.iterdir()}
    assert "provider overlay changed locally" in caplog.text


@pytest.mark.parametrize(
    ("edited", "omitted"),
    [
        (False, ()),
        (True, ()),
        (True, ("maxConcurrent",)),
        (True, ("strictAgentFiles",)),
        (True, ("strictAgentFiles", "maxConcurrent")),
    ],
)
def test_legacy_extensions_retire_defaults_and_keep_edits(
    agent: Path, edited: bool, omitted: tuple[str, ...]
) -> None:
    preset = get(installer.PRESET)
    bindings = {
        "*": "@default",
        "architect": "@deep",
        "code-reviewer": "@review",
        "critic": "@deep",
        "debugger": "@deep",
        "Explore": "@cheap",
        "verifier": "@cheap",
    }
    old = preset["subagents"] | {
        "strictAgentFiles": True,
        "modelTiers": {name: [f"router/{name}"] for name in MANAGED},
        "agentModels": bindings,
        "modelResolution": {"onUnmapped": "error", "onUnavailable": "error"},
    }
    session = preset["sessionKit"]
    for key in omitted:
        del old[key]
    if edited:
        bindings["Explore"] = "example/small"
        session["titles"]["enabled"] = False
    put(agent / "pi-plan-mode.json", preset["planMode"])
    put(agent / "deferred-tools.json", preset["deferredTools"] | {"promotionLifetime": "session"})
    put(agent / "subagents.json", old)
    put(agent / "pi-session-kit.json", session)
    assert configure(agent) == 0
    assert get(agent / "deferred-tools.json")["promotionLifetime"] == "persist"
    options = get(agent / "settings.json").get("piHarness", {})
    if edited:
        assert options == {
            "subagents": {"agentModels": {"Explore": "example/small"}},
            "sessionKit": {"titles": {"enabled": False}},
        }
    else:
        assert options == {}
    sub = get(agent / "subagents.json")
    assert "strictAgentFiles" not in sub
    assert "cheap" not in sub["modelTiers"]
    assert sub["agentModels"]["debugger"] == "@routed-deep"
    assert sub["agentModels"]["Explore"] == bindings["Explore"]
    assert get(agent / "pi-session-kit.json")["titles"]["enabled"] is not edited


def test_native_extension_overrides_import_once_and_global_choices_win(agent: Path) -> None:
    put(
        agent / "subagents.json",
        {
            "agentModels": {"Explore": "example/small", "critic": "@custom"},
            "modelTiers": {"custom": ["example/private"]},
        },
    )
    put(agent / "pi-session-kit.json", {"titles": {"enabled": False, "model": "example/title"}})
    user = {"subagents": {"agentModels": {"Explore": "preferred/explore"}}}
    put(agent / "settings.json", {"piHarness": user})
    assert configure(agent) == 0
    cfg = get(agent / "settings.json")
    assert cfg["piHarness"]["subagents"] == {
        "agentModels": {"Explore": "preferred/explore", "critic": "@custom"},
        "modelTiers": {"custom": ["example/private"]},
    }
    assert get(agent / "pi-session-kit.json")["titles"] == {"enabled": False, "model": "example/title"}
    del cfg["piHarness"]
    put(agent / "settings.json", cfg)
    assert configure(agent) == 0
    assert get(agent / "pi-session-kit.json")["titles"]["model"] == "router/cheap"
    assert "custom" not in get(agent / "subagents.json")["modelTiers"]


@pytest.mark.parametrize("source", ["native", "manifest"])
@pytest.mark.parametrize(("role", "prior"), [("Explore", "explore"), ("explore", " Explore ")])
def test_global_agent_bindings_replace_earlier_spellings(
    agent: Path, source: str, role: str, prior: str
) -> None:
    previous = {
        "agentModels": {prior: "demo/prior", "critic": "demo/critic"},
        "modelAliases": {" alias ": ["demo/old"], "other": ["demo/other"]},
    }
    if source == "native":
        put(agent / "subagents.json", previous)
    else:
        put(agent / "personal.local.json", {"version": 1, "settings": {"piHarness": {"subagents": previous}}})
    selected = {"agentModels": {role: "demo/desired"}, "modelAliases": {"Alias": ["demo/new"]}}
    put(agent / "settings.json", {"piHarness": {"subagents": selected}})
    for _ in range(2):
        assert configure(agent) == 0
        preferences = get(agent / "settings.json")["piHarness"]["subagents"]
        assert preferences["agentModels"] == {role: "demo/desired", "critic": "demo/critic"}
        assert preferences["modelAliases"] == {"Alias": ["demo/new"], "other": ["demo/other"]}
        native = get(agent / "subagents.json")
        assert [key for key in native["agentModels"] if key.strip().lower() == "explore"] == [role]
        assert native["agentModels"][role] == "demo/desired"
        assert native["modelAliases"] == preferences["modelAliases"]


def test_work_first_keeps_personal_router_and_isolates_native_work_choices(agent: Path) -> None:
    choice = {"defaultProvider": "work", "defaultModel": "selected"}
    put(agent / "settings.json", choice)
    put(agent / "subagents.json", {"agentModels": {"Explore": "work/override"}})
    put(agent / "pi-session-kit.json", {"titles": {"model": "work/override"}})
    work = agent / "enterprise.local.json"
    put(work, {"version": 1, "settings": choice})
    router = {"profiles": {"custom": PROFILES["default"]}}
    put(agent / "subscription-router.json", router)
    assert configure(agent) == 0
    work.unlink()
    assert configure(agent) == 0
    assert get(agent / "settings.json")["piHarness"] == {"router": router}
    assert get(agent / "subscription-router.json") == router


def test_search_matches_normalized_provider_names_without_rewriting_choices(agent: Path) -> None:
    web = {
        "webSearch": {"allowedProviders": ["Brave"]},
        "searchRouting": {"providers": [" brave "]},
        "searchProvider": ["BRAVE"],
    }
    put(agent / "settings.json", {"piHarness": {"webSearch": web}})
    assert configure(agent) == 0
    native = get(agent / "web-search.json")
    assert native["searchProvider"] == ["BRAVE"]
    assert native["searchRouting"]["providers"] == [" brave "]


def test_provider_declarations_without_routes_enable_automatic_tiers(agent: Path) -> None:
    router = {"profiles": {}, "providers": {"example": {"label": {"full": "Example", "compact": "Ex"}}}}
    put(agent / "subscription-router.json", router)
    for _ in range(2):
        assert configure(agent) == 0
        assert get(agent / "subscription-router.json") == router | {"auto": True}
        assert get(agent / "settings.json")["defaultModel"] == "default"


@pytest.mark.parametrize(
    "cfg",
    [
        {"piHarness": {"router": {"profiles": {}, "auto": False}}},
        {"piHarness": {"router": {"profiles": []}}},
        {"enabledModels": ""},
        {"enabledModels": None},
    ],
)
def test_invalid_preferences_cannot_silently_enable_routing(agent: Path, cfg: dict) -> None:
    put(agent / "settings.json", cfg)
    assert configure(agent) == 1
    assert list(agent.iterdir()) == [agent / "settings.json"]


@pytest.mark.parametrize("scope", [[], ["router/default"], ["router/deep", "router/cheap"]])
def test_reenable_routing_with_no_physical_scope(agent: Path, scope: list[str]) -> None:
    path = agent / "settings.json"
    put(path, {"enabledModels": scope, "piHarness": {"router": False}})
    assert configure(agent) == 0
    cfg = get(path)
    assert ("enabledModels" in cfg) is (not scope)
    del cfg["piHarness"]
    put(path, cfg)
    for _ in range(2):
        assert configure(agent) == 0
        cfg = get(path)
        assert cfg["defaultProvider"] == "router"
        assert cfg["defaultModel"] == "default"
        assert cfg.get("enabledModels") == (None if scope else [])


def test_deferred_preferences_migrate_once_without_owning_dialog_pins(agent: Path) -> None:
    tools = agent / "deferred-tools.json"
    settings_file = agent / "settings.json"
    local = {"enabled": False, "deduplicateContext": False}
    put(tools, local | {"deferSkills": False, "alwaysActive": ["dialog"], "blockedTools": ["other"]})
    override = {
        "deferSkills": True,
        "alwaysActive": ["write"],
        "neverDefer": ["read", "goal_update"],
        "activeSkills": ["tdd"],
    }
    put(settings_file, {"piHarness": {"deferredTools": override}})
    assert configure(agent) == 0
    assert get(settings_file)["piHarness"]["deferredTools"] == local | override
    before = tools.read_bytes()
    assert configure(agent) == 0
    assert tools.read_bytes() == before
    work = agent / "enterprise.local.json"
    put(work, {"version": 1})
    assert configure(agent) == 0
    assert get(tools)["enabled"]
    work.unlink()
    assert configure(agent) == 0
    assert tools.read_bytes() == before
    assert local.items() <= get(tools).items()
    assert get(tools)["deferSkills"]
    assert "dialog" in get(tools)["alwaysActive"]


def test_custom_web_preferences_import_once_without_private_provider_data(agent: Path) -> None:
    web = agent / "web-search.json"
    put(web, {"shortcuts": {"activity": "alt+x"}, "workflow": "none", "braveApiKey": "fixture"})
    put(agent / "settings.json", {"piHarness": {"webSearch": {"workflow": "auto-summary"}}})
    work = agent / "enterprise.local.json"
    for _ in range(2):
        assert configure(agent) == 0
        assert get(agent / "settings.json")["piHarness"]["webSearch"] == {
            "shortcuts": {"activity": "alt+x"},
            "workflow": "auto-summary",
        }
        assert get(web)["shortcuts"]["activity"] == "alt+x"
        assert get(web)["braveApiKey"] == "fixture"
    put(work, {"version": 1})
    assert configure(agent) == 0
    assert get(web)["shortcuts"]["activity"] == "alt+w"
    work.unlink()
    assert configure(agent) == 0
    assert get(web)["shortcuts"]["activity"] == "alt+x"


@pytest.mark.parametrize("exists", [False, True])
def test_profile_switch_during_validation_aborts_before_activation(
    agent: Path, exists: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    work = agent / "enterprise.local.json"
    if exists:
        put(work, {"version": 1})
    monkeypatch.setattr(
        installer, "verify", lambda *_: work.unlink() if exists else put(work, {"version": 1})
    )
    assert configure(agent) == 1
    assert not (agent / "settings.json").exists()
    assert not (agent / installer.STATE).exists()


@pytest.mark.usefixtures("retired")
@pytest.mark.parametrize(
    ("legacy", "override"),
    [
        (True, {"providerOrder": ["example"]}),
        (False, {"providerOrder": ["example"]}),
        (False, {"auto": True}),
    ],
)
def test_partial_routing_preferences_preserve_edited_profiles_and_declarations(
    agent: Path, legacy: bool, override: dict
) -> None:
    provider = {"example": {"label": {"full": "Example", "compact": "Ex"}}}
    profiles = (MANAGED if legacy else {}) | {"review": PROFILES["review"]}
    put(agent / "subscription-router.json", {"profiles": profiles, "providers": provider})
    put(agent / "settings.json", {"piHarness": {"router": override}})
    expected = override | {"auto": True, "profiles": {"review": PROFILES["review"]}, "providers": provider}
    for _ in range(2):
        assert configure(agent) == 0
        assert get(agent / "subscription-router.json") == expected
        assert get(agent / "settings.json")["piHarness"]["router"] == expected


@pytest.mark.parametrize(
    "profiles",
    [
        {},
        {"custom": PROFILES["cheap"]},
        {"default": PROFILES["deep"] | {"policy": {"version": 1, "kind": "strict-priority"}}},
    ],
)
@pytest.mark.parametrize("source", ["native", "manifest"])
def test_replacing_profiles_keeps_provider_declarations(agent: Path, profiles: dict, source: str) -> None:
    providers = {"local": {"quotaGroup": "shared"}}
    original = {"default": PROFILES["cheap"] | {"strategy": "ordered"}}
    seed = {"profiles": original, "providers": providers}
    if source == "native":
        put(agent / "subscription-router.json", seed)
    else:
        put(agent / "personal.local.json", {"version": 1, "settings": {"piHarness": {"router": seed}}})
    put(agent / "settings.json", {"piHarness": {"router": {"profiles": profiles}}})
    for _ in range(2):
        assert configure(agent) == 0
        router = get(agent / "subscription-router.json")
        assert router["providers"] == providers
        assert router["profiles"] == profiles
        assert router.get("auto", False) is (not profiles)
        assert get(agent / "settings.json")["defaultModel"] == (
            "custom" if "custom" in profiles else "default"
        )


@pytest.mark.parametrize("source", ["native", "manifest"])
@pytest.mark.parametrize(
    ("seed", "override", "expected"),
    [
        ({"auto": False}, {"providerOrder": ["google"]}, {"auto": True, "providerOrder": ["google"]}),
        ({"auto": True, "providerOrder": ["anthropic"]}, {"auto": False}, {"auto": False}),
    ],
)
def test_global_auto_order_overrides_initial_routes(
    agent: Path, source: str, seed: dict, override: dict, expected: dict
) -> None:
    profiles = {"profiles": {"review": PROFILES["review"]}}
    initial = seed | profiles
    if source == "native":
        put(agent / "subscription-router.json", initial)
    else:
        put(agent / "personal.local.json", {"version": 1, "settings": {"piHarness": {"router": initial}}})
    put(agent / "settings.json", {"piHarness": {"router": override}})
    assert configure(agent) == 0
    assert get(agent / "subscription-router.json") == expected | profiles


@pytest.mark.parametrize(
    ("override", "expected"),
    [
        ({"profiles": {}}, ["anthropic"]),
        ({"profiles": PROFILES, "auto": True}, ["anthropic"]),
        ({"profiles": PROFILES}, None),
        ({"profiles": {}, "providerOrder": ["google"]}, ["google"]),
    ],
)
def test_automatic_profiles_keep_the_native_provider_limit(
    agent: Path, override: dict, expected: list[str] | None
) -> None:
    router = agent / "subscription-router.json"
    put(router, {"auto": True, "providerOrder": ["anthropic"]})
    put(agent / "settings.json", {"piHarness": {"router": override}})
    for _ in range(2):
        assert configure(agent) == 0
        assert get(router).get("providerOrder") == expected


def test_work_first_does_not_park_a_stale_router(agent: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    put(agent / "enterprise.local.json", {"version": 1})
    router = agent / "subscription-router.json"
    put(router, {"profiles": PROFILES})
    monkeypatch.setattr(installer, "verify", lambda *_: put(router, {"auto": True}))
    assert configure(agent) == 1
    assert get(router) == {"auto": True}
    assert not (agent / installer.STATE).exists()


def test_nonfinite_costs_cannot_replace_a_readable_model_catalog(agent: Path) -> None:
    models = agent / "models.json"
    models.write_text('{"providers":{"local":{"models":[{"id":"one","cost":{"input":1e309}}]}}}')
    put(agent / "personal.local.json", {"version": 1, "models": {"providers": {"extra": {}}}})
    before = {p: p.read_bytes() for p in agent.iterdir()}
    assert configure(agent) == 1
    assert before == {p: p.read_bytes() for p in agent.iterdir()}


@pytest.mark.parametrize("target", ["models", "settings", "state"])
def test_oversize_output_leaves_previous_files_readable(
    agent: Path, monkeypatch: pytest.MonkeyPatch, target: str
) -> None:
    monkeypatch.setattr(doctor, "LIMIT", 8192)
    large = "a" * 5000
    put(agent / "models.json", {"providers": {"local": {"models": [{"id": "one", "name": large}]}}})
    if target == "state":
        put(agent / "settings.json", {"theme": large})
    addition = {"id": "two", "name": large} if target == "models" else {"id": "one", "name": "small"}
    put(
        agent / "enterprise.local.json",
        {"version": 1, "models": {"providers": {"local": {"models": [addition]}}}},
    )
    before = {p: p.read_bytes() for p in agent.iterdir()}
    link = "~/" + large if target == "settings" else "~/current"
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", link]) == 1
    assert before == {p: p.read_bytes() for p in agent.iterdir()}


@pytest.mark.parametrize("canonical", [False, True])
def test_legacy_plan_edits_abort_only_if_they_affect_migration(
    agent: Path, canonical: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    legacy = agent / "plan-mode.json"
    put(legacy, {"defaultPlanTools": ["read"]})
    plan = agent / "pi-plan-mode.json"
    if canonical:
        put(plan, {})
    monkeypatch.setattr(installer, "verify", lambda *_: put(legacy, {"defaultPlanTools": ["grep"]}))
    if canonical:
        assert configure(agent) == 0
        assert get(plan)["defaultPlanTools"] == get(installer.PRESET)["planMode"]["defaultPlanTools"]
    else:
        assert configure(agent) == 1
        assert not plan.exists()
    assert get(legacy)["defaultPlanTools"] == ["grep"]


def test_plan_reader_limit_preserves_existing_tool_restrictions(agent: Path) -> None:
    put(agent / "pi-plan-mode.json", {"defaultPlanTools": ["read"]})
    access = agent.parent / "access.json"
    put(access, {"trustedDirectories": [f"~/project/{i:04d}/" + "x" * 100 for i in range(540)]})
    assert access.stat().st_size < 64 * 1024
    before = {p: p.read_bytes() for p in agent.iterdir()}
    assert configure(agent) == 1
    assert before == {p: p.read_bytes() for p in agent.iterdir()}


def test_compact_tools_defaults_override_and_legacy_migration(agent: Path) -> None:
    legacy = agent / installer.LEGACY_COMPACT_TOOLS
    legacy.parent.mkdir(parents=True)
    put(legacy, {"language": "zh-CN", "default": {"mode": "preview"}})
    assert configure(agent) == 0
    compact = get(agent / "pi-compact-tools.json")
    assert compact == {
        "language": "zh-CN",
        "verbosity": "medium",
        "default": {"mode": "preview"},
        "grouping": {"enabled": True},
        "thinking": {"mode": "compact", "liveStatus": True},
    }
    assert get(agent / "settings.json")["hideThinkingBlock"] is True
    saved_opts = get(agent / "settings.json")["piHarness"]["compactTools"]
    assert saved_opts == {"language": "zh-CN", "default": {"mode": "preview"}}

    # Subsequent apply with canonical pi-compact-tools.json present does not re-read legacy.
    put(legacy, {"language": "en", "verbosity": "low"})
    put(
        agent / "settings.json",
        get(agent / "settings.json") | {"piHarness": {"compactTools": {"verbosity": "high"}}},
    )
    assert configure(agent) == 0
    assert get(agent / "pi-compact-tools.json")["verbosity"] == "high"
    assert get(agent / "pi-compact-tools.json")["language"] == "en"


def test_compact_tools_canonical_takes_precedence_over_legacy_on_first_apply(agent: Path) -> None:
    legacy = agent / installer.LEGACY_COMPACT_TOOLS
    legacy.parent.mkdir(parents=True)
    put(legacy, {"language": "zh-CN"})
    put(agent / "pi-compact-tools.json", {"verbosity": "low"})
    assert configure(agent) == 0
    compact = get(agent / "pi-compact-tools.json")
    assert compact["language"] == "en"
    assert compact["verbosity"] == "low"


def test_keybindings_preserve_schema_overrides_and_idempotency(agent: Path) -> None:
    defaults = get(installer.PRESET)["keybindings"]
    assert configure(agent) == 0
    path = agent / "keybindings.json"
    assert get(path) == defaults
    assert not path.stat().st_mode & 0o077

    custom = {
        "$schema": "https://pi.dev/schemas/keybindings.schema.json",
        "app.message.dequeue": "alt+d",
        "app.interrupt": "ctrl+g",
        "app.clear": [],
        "interrupt": "ctrl+x",
    }
    put(path, custom)
    assert configure(agent) == 0
    expected = custom | {
        "tui.altScreen.previousPrompt": defaults["tui.altScreen.previousPrompt"],
        "tui.altScreen.nextPrompt": defaults["tui.altScreen.nextPrompt"],
    }
    assert list(get(path).items()) == list(expected.items())
    stat = path.stat()
    assert configure(agent) == 0
    assert path.stat().st_ino == stat.st_ino
    assert path.stat().st_mtime_ns == stat.st_mtime_ns


def test_conflicting_legacy_keybindings_are_rejected_without_modifying_files(agent: Path) -> None:
    put(agent / "keybindings.json", {"dequeue": "alt+d"})
    before = {p: p.read_bytes() for p in agent.iterdir()}
    assert configure(agent) == 1
    assert before == {p: p.read_bytes() for p in agent.iterdir()}
    with pytest.raises(doctor.Finding, match="conflicting legacy keybinding"):
        installer.keybindings({}, {"dequeue": "alt+k"})
    assert installer.keybindings({"dequeue": "alt+d"}, {"tui.altScreen.previousPrompt": "alt+up"}) == {
        "dequeue": "alt+d",
        "tui.altScreen.previousPrompt": "alt+up",
    }


def test_staged_doctor_rejects_invalid_keybindings_before_replace(
    agent: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    schema = agent.parent / "keybindings.schema.json"
    key_id = {"type": "string", "pattern": "^[a-z0-9+]+$"}
    put(
        schema,
        {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "type": "object",
            "properties": {"$schema": {"type": "string"}},
            "additionalProperties": {"anyOf": [key_id, {"type": "array", "items": key_id}]},
        },
    )

    def inspect(stage: Path, **_: object) -> list[doctor.Check]:
        try:
            count = doctor.keybindings(stage, schema)
        except doctor.Finding as error:
            return [doctor.Check("keybindings", "fail", str(error))]
        return [doctor.Check("keybindings", "pass", "verified", count)]

    monkeypatch.setattr(doctor, "run_doctor", inspect)
    put(agent / "keybindings.json", {"app.message.dequeue": "alt+k"})
    assert configure(agent) == 0
    assert get(agent / "keybindings.json") == get(installer.PRESET)["keybindings"]

    put(agent / "keybindings.json", {"app.message.dequeue": "alt+K"})
    before = {p: p.read_bytes() for p in agent.iterdir()}
    assert configure(agent) == 1
    assert before == {p: p.read_bytes() for p in agent.iterdir()}


@pytest.mark.parametrize("kind", ["symlink", "malformed", "array"])
def test_keybindings_reject_link_malformed_and_array(agent: Path, kind: str) -> None:
    assert configure(agent) == 0
    path = agent / "keybindings.json"
    if kind == "symlink":
        target = agent.parent / "target.json"
        put(target, {})
        path.unlink()
        path.symlink_to(target)
    elif kind == "malformed":
        path.write_text('{"bad"')
    else:
        path.write_text('["ctrl+c"]')
    before = {p: p.read_bytes() for p in agent.iterdir()}
    assert configure(agent) == 1
    assert before == {p: p.read_bytes() for p in agent.iterdir()}


def test_keybindings_rollback_on_failed_replace(agent: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = agent / "keybindings.json"
    replace = Path.replace
    attempts = 0

    def fail_on_settings(src: Path, dst: Path) -> Path:
        nonlocal attempts
        if dst == agent / "settings.json":
            attempts += 1
            raise OSError("disk full")
        return replace(src, dst)

    with monkeypatch.context() as mp:
        mp.setattr(Path, "replace", fail_on_settings)
        assert configure(agent) == 1
    assert attempts == 1
    assert not path.exists()

    put(path, {"app.interrupt": "ctrl+g"})
    before = {p: p.read_bytes() for p in agent.iterdir()}
    with monkeypatch.context() as mp:
        mp.setattr(Path, "replace", fail_on_settings)
        assert configure(agent) == 1
    assert attempts == 2
    assert before == {p: p.read_bytes() for p in agent.iterdir()}


def test_keybindings_concurrent_edit_aborts_before_replace(
    agent: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = agent / "keybindings.json"
    edited = {"app.interrupt": "alt+x"}
    monkeypatch.setattr(installer, "verify", lambda *_: put(path, edited))
    assert configure(agent) == 1
    assert get(path) == edited


def test_oversize_keybindings_leaves_previous_files_intact(
    agent: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(doctor, "LIMIT", 4096)
    put(agent / "keybindings.json", {"app.interrupt": "a" * 5000})
    before = {p: p.read_bytes() for p in agent.iterdir()}
    assert configure(agent) == 1
    assert before == {p: p.read_bytes() for p in agent.iterdir()}


def _wsl_descriptors() -> tuple[dict[str, object], dict[str, object]]:
    first: dict[str, object] = {
        "enabled": True,
        "helper": "/mnt/c/Users/Test/pi-computer-use/helpers/aaaaaaaaaaaaaaaa/windows-bridge.exe",
        "sha256": "a" * 64,
        "lock": "/mnt/c/Users/Test/pi-computer-use/shared-input-lease",
    }
    return first, {**first, "sha256": "b" * 64}


def test_wsl_host_activation_upgrade_preserve_and_opt_out(
    agent: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    first_desc, second_desc = _wsl_descriptors()
    wsl_file = tmp_path / "wsl-host.json"
    put(wsl_file, first_desc)

    # Real verifier rejects invalid/missing helper path before any writes occur.
    assert (
        installer.main(
            [
                "configure",
                "--agent-dir",
                str(agent),
                "--plan-access",
                str(agent.parent / "access.json"),
                "--wsl-host",
                str(wsl_file),
                "--link",
                "~/current",
            ]
        )
        == 1
    )
    assert not (agent / "settings.json").exists()

    monkeypatch.setattr(doctor, "verify_wsl_descriptor", get)

    ext_dir = agent / "extensions"
    ext_dir.mkdir()
    cu_cfg = ext_dir / "pi-computer-use.json"
    put(cu_cfg, {"browser_use": False, "blocked_apps": ["Custom.exe"]})

    assert (
        installer.main(
            [
                "configure",
                "--agent-dir",
                str(agent),
                "--plan-access",
                str(agent.parent / "access.json"),
                "--wsl-host",
                str(wsl_file),
                "--link",
                "~/current",
            ]
        )
        == 0
    )
    cfg = get(agent / "settings.json")
    assert "~/current/packages/computer-use" in cfg["packages"]
    assert {"source": "~/current/packages/computer-use", "extensions": []} not in cfg["packages"]
    assert get(cu_cfg) == {"browser_use": False, "blocked_apps": ["Custom.exe"], "wsl_host": first_desc}

    put(wsl_file, second_desc)
    assert (
        installer.main(
            ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
        )
        == 0
    )
    assert get(cu_cfg)["wsl_host"] == second_desc

    # Subsequent apply without --wsl-host (e.g. pi-profile switch) preserves active wsl_host & stages it.
    staged_cu_seen = []
    monkeypatch.setattr(
        doctor,
        "run_doctor",
        lambda stage, **kwargs: (
            staged_cu_seen.append((stage / "extensions/pi-computer-use.json").is_file()) or []
        ),
    )
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    assert staged_cu_seen == [True]
    assert "~/current/packages/computer-use" in get(agent / "settings.json")["packages"]
    assert get(cu_cfg)["wsl_host"] == second_desc

    # User opt-out via piHarness.computerUse: false disables computer-use and reverts managed wsl_host.
    put(agent / "settings.json", get(agent / "settings.json") | {"piHarness": {"computerUse": False}})
    assert (
        installer.main(
            ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
        )
        == 0
    )
    assert {"source": "~/current/packages/computer-use", "extensions": []} in get(agent / "settings.json")[
        "packages"
    ]
    assert "wsl_host" not in get(cu_cfg)
    assert get(cu_cfg)["blocked_apps"] == ["Custom.exe"]
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0


def test_wsl_host_restore_errors_concurrent_edit_and_rollback(
    agent: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, second_desc = _wsl_descriptors()
    first_desc, _ = _wsl_descriptors()
    wsl_file = tmp_path / "wsl-host.json"
    put(wsl_file, first_desc)
    monkeypatch.setattr(doctor, "verify_wsl_descriptor", get)

    ext_dir = agent / "extensions"
    ext_dir.mkdir()
    cu_cfg = ext_dir / "pi-computer-use.json"
    prior_host = {"enabled": False}
    put(cu_cfg, {"blocked_apps": ["Custom.exe"], "wsl_host": prior_host})
    put(agent / "settings.json", {"piHarness": {"computerUse": True}})
    assert (
        installer.main(
            ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
        )
        == 0
    )
    assert get(cu_cfg)["wsl_host"] == first_desc
    put(wsl_file, second_desc)
    assert (
        installer.main(
            ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
        )
        == 0
    )
    assert get(cu_cfg)["wsl_host"] == second_desc

    put(agent / "settings.json", {"piHarness": {"computerUse": False}})
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    assert get(cu_cfg) == {"blocked_apps": ["Custom.exe"], "wsl_host": prior_host}

    put(agent / "settings.json", {"piHarness": {"computerUse": True}})
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    assert "~/current/packages/computer-use" in get(agent / "settings.json")["packages"]

    put(agent / "settings.json", {"piHarness": {"computerUse": "yes"}})
    assert (
        installer.main(
            ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
        )
        == 1
    )

    put(agent / "settings.json", {"piHarness": {}})
    with monkeypatch.context() as mp:
        mp.setattr(
            installer,
            "verify",
            lambda *_: put(cu_cfg, {"blocked_apps": ["Edited.exe"], "wsl_host": prior_host}),
        )
        assert (
            installer.main(
                ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
            )
            == 1
        )
    assert get(cu_cfg)["blocked_apps"] == ["Edited.exe"]

    replace = Path.replace
    with monkeypatch.context() as mp:
        mp.setattr(
            Path,
            "replace",
            lambda src, dst: (
                (_ for _ in ()).throw(OSError("disk full"))
                if dst == agent / "settings.json"
                else replace(src, dst)
            ),
        )
        assert (
            installer.main(
                ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
            )
            == 1
        )
    assert get(cu_cfg) == {"blocked_apps": ["Edited.exe"], "wsl_host": prior_host}

    cu_cfg.unlink()
    ext_dir.rmdir()


def test_wsl_host_symlinks_and_manual_edits(
    agent: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    first_desc, _ = _wsl_descriptors()
    wsl_file = tmp_path / "wsl-host.json"
    put(wsl_file, first_desc)
    monkeypatch.setattr(doctor, "verify_wsl_descriptor", get)
    ext_dir = agent / "extensions"
    cu_cfg = ext_dir / "pi-computer-use.json"

    # Linked extensions dir allowed when computer-use is disabled, refused when enabled/managed.
    real_ext = tmp_path / "real-ext"
    real_ext.mkdir()
    put(real_ext / "pi-computer-use.json", {"blocked_apps": ["Other.exe"]})
    ext_dir.symlink_to(real_ext)
    put(agent / "settings.json", {})
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    put(agent / "settings.json", {"piHarness": {"computerUse": True}})
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 1
    put(agent / "settings.json", {})
    assert (
        installer.main(
            ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
        )
        == 1
    )
    ext_dir.unlink()

    # Non-directory extensions path fails closed both without and with --wsl-host.
    ext_dir.write_text("file")
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 1
    assert (
        installer.main(
            ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
        )
        == 1
    )
    ext_dir.unlink()

    # Empty real extensions directory without pi-computer-use.json succeeds cleanly.
    ext_dir.mkdir()
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    ext_dir.rmdir()

    # Passing --wsl-host with computerUse: false and no prior state leaves computer-use disabled.
    put(agent / "settings.json", {"piHarness": {"computerUse": False}})
    assert (
        installer.main(
            ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
        )
        == 0
    )
    assert not cu_cfg.exists()
    put(agent / "settings.json", {})

    # Absent extensions directory is created cleanly when --wsl-host is supplied.
    assert (
        installer.main(
            ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
        )
        == 0
    )
    assert get(cu_cfg)["wsl_host"] == first_desc

    # Manual edit to wsl_host is preserved on both active omit and computerUse: false.
    put(cu_cfg, {"blocked_apps": ["Custom.exe"]})
    assert (
        installer.main(
            ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
        )
        == 0
    )
    manual_host = {**first_desc, "helper": "/mnt/c/Manual/windows-bridge.exe"}
    put(cu_cfg, {"blocked_apps": ["Custom.exe"], "wsl_host": manual_host})
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    assert get(cu_cfg)["wsl_host"] == manual_host
    put(agent / "settings.json", {"piHarness": {"computerUse": False}})
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    assert get(cu_cfg)["wsl_host"] == manual_host


def test_wsl_host_enterprise_park_and_restore(
    agent: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    first_desc, _ = _wsl_descriptors()
    wsl_file = tmp_path / "wsl-host.json"
    put(wsl_file, first_desc)
    monkeypatch.setattr(doctor, "verify_wsl_descriptor", get)
    cu_cfg = agent / "extensions" / "pi-computer-use.json"
    manual_host = {**first_desc, "helper": "/mnt/c/Manual/windows-bridge.exe"}

    # Enterprise switch suppresses personal wsl_host and switching back restores it.
    cu_cfg.parent.mkdir()
    put(cu_cfg, {"blocked_apps": ["Custom.exe"]})
    put(agent / "settings.json", {})
    assert (
        installer.main(
            ["configure", "--agent-dir", str(agent), "--wsl-host", str(wsl_file), "--link", "~/current"]
        )
        == 0
    )
    assert "~/current/packages/computer-use" in get(agent / "settings.json")["packages"]
    enterprise_doc = {
        "version": 1,
        "settings": {"defaultProvider": "work", "defaultModel": "x", "enabledModels": ["work/x"]},
        "models": {"providers": {"work": {"models": [{"id": "a"}]}}},
    }
    put(agent / "enterprise.local.json", enterprise_doc)
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    assert {"source": "~/current/packages/computer-use", "extensions": []} in get(agent / "settings.json")[
        "packages"
    ]
    assert "wsl_host" not in get(cu_cfg)
    # Repeated enterprise run keeps wslHost parked; returning to personal restores it.
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    (agent / "enterprise.local.json").unlink()
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    assert "~/current/packages/computer-use" in get(agent / "settings.json")["packages"]
    assert get(cu_cfg)["wsl_host"] == first_desc
    # Manual deletion of wsl_host before enterprise toggle must not resurrect managed wsl_host.
    put(cu_cfg, {"blocked_apps": ["Custom.exe"]})
    put(agent / "enterprise.local.json", enterprise_doc)
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    (agent / "enterprise.local.json").unlink()
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    assert "wsl_host" not in get(cu_cfg)
    put(cu_cfg, {"blocked_apps": ["Custom.exe"], "wsl_host": manual_host})
    put(agent / "enterprise.local.json", enterprise_doc)
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    (agent / "enterprise.local.json").unlink()
    assert installer.main(["configure", "--agent-dir", str(agent), "--link", "~/current"]) == 0
    assert get(cu_cfg)["wsl_host"] == manual_host


def test_replace_files_rejects_linked_parent_before_writes(agent: Path, tmp_path: Path) -> None:
    real_ext = tmp_path / "real-ext"
    real_ext.mkdir()
    ext_dir = agent / "extensions"
    stage_dir = tmp_path / "stage"
    (stage_dir / "extensions").mkdir(parents=True)
    (stage_dir / "settings.json").write_text("{}\n")
    (stage_dir / "extensions/pi-computer-use.json").write_text("{}\n")
    ext_dir.symlink_to(real_ext)
    (agent / "settings.json").write_text('{"keep":true}\n')
    before_settings = (agent / "settings.json").read_bytes()
    with pytest.raises(doctor.Finding, match="linked configuration directory"):
        installer.replace_files(
            agent, stage_dir, {"settings.json": {}, "extensions/pi-computer-use.json": {}}
        )
    assert (agent / "settings.json").read_bytes() == before_settings
    ext_dir.unlink()


def test_deferred_promotion_lifetime_override_preserves_alternatives(
    agent: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def inspect(stage: Path, **_: object) -> list:
        doctor.memory(stage, {"memory", "deferred-context-engine"}, env={})
        return []

    monkeypatch.setattr(doctor, "run_doctor", inspect)
    put(agent / "deferred-tools.json", {"promotionLifetime": "session"})
    assert configure(agent) == 0
    assert get(agent / "settings.json")["piHarness"]["deferredTools"] == {"promotionLifetime": "session"}
    assert get(agent / "deferred-tools.json")["promotionLifetime"] == "session"
    put(agent / "settings.json", {"piHarness": {"deferredTools": {"promotionLifetime": "run"}}})
    assert configure(agent) == 1
    assert get(agent / "deferred-tools.json")["promotionLifetime"] == "session"


def test_migrates_retired_hide_thinking_block_once_and_preserves_later_overrides(agent: Path) -> None:
    put(agent / installer.STATE, {})
    put(agent / "settings.json", {"hideThinkingBlock": False, "theme": "custom-theme"})
    assert configure(agent) == 0
    assert get(agent / "settings.json")["hideThinkingBlock"] is True
    assert get(agent / "settings.json")["theme"] == "custom-theme"
    assert get(agent / installer.STATE) == {"migrations": ["hideThinkingBlock"]}

    # A subsequent explicit user edit to false stays preserved on reapply.
    edited = get(agent / "settings.json") | {"hideThinkingBlock": False}
    put(agent / "settings.json", edited)
    assert configure(agent) == 0
    assert get(agent / "settings.json")["hideThinkingBlock"] is False
    assert get(agent / installer.STATE) == {"migrations": ["hideThinkingBlock"]}


def test_hide_thinking_block_migration_and_choice_survive_enterprise_round_trip(agent: Path) -> None:
    work = agent / "enterprise.local.json"
    put(agent / installer.STATE, {"migrations": ["priorMigration"]})
    put(agent / "settings.json", {"hideThinkingBlock": False})
    assert configure(agent) == 0
    assert get(agent / "settings.json")["hideThinkingBlock"] is True
    assert get(agent / installer.STATE) == {"migrations": ["priorMigration", "hideThinkingBlock"]}

    # User opts back into false on personal, then switches enterprise <-> personal.
    put(agent / "settings.json", get(agent / "settings.json") | {"hideThinkingBlock": False})
    assert configure(agent) == 0
    assert get(agent / "settings.json")["hideThinkingBlock"] is False

    put(
        work,
        {
            "version": 1,
            "settings": {
                "defaultProvider": "work",
                "enabledModels": ["work/model"],
                "hideThinkingBlock": False,
            },
        },
    )
    assert configure(agent) == 0
    assert get(agent / "settings.json")["hideThinkingBlock"] is False
    assert get(agent / installer.STATE)["migrations"] == ["priorMigration", "hideThinkingBlock"]
    assert get(agent / installer.STATE)["personal"]["hideThinkingBlock"] is False

    # Enterprise manifest without hideThinkingBlock uses preset true without clobbering parked personal false.
    put(work, {"version": 1, "settings": {"defaultProvider": "work", "enabledModels": ["work/model"]}})
    assert configure(agent) == 0
    assert get(agent / "settings.json")["hideThinkingBlock"] is True
    assert get(agent / installer.STATE)["migrations"] == ["priorMigration", "hideThinkingBlock"]
    assert get(agent / installer.STATE)["personal"]["hideThinkingBlock"] is False

    work.unlink()
    assert configure(agent) == 0
    assert get(agent / "settings.json")["hideThinkingBlock"] is False
    assert get(agent / installer.STATE) == {"migrations": ["priorMigration", "hideThinkingBlock"]}


def test_enterprise_policy_hide_thinking_block_not_clobbered_on_unmigrated_install(agent: Path) -> None:
    work = agent / "enterprise.local.json"
    put(agent / installer.STATE, {})
    put(agent / "settings.json", {"hideThinkingBlock": False})
    put(
        work,
        {
            "version": 1,
            "settings": {
                "defaultProvider": "work",
                "enabledModels": ["work/model"],
                "hideThinkingBlock": False,
            },
        },
    )
    assert configure(agent) == 0
    assert get(agent / "settings.json")["hideThinkingBlock"] is False
    assert get(agent / installer.STATE)["migrations"] == ["hideThinkingBlock"]
    assert "hideThinkingBlock" not in get(agent / installer.STATE)["personal"]


@pytest.mark.parametrize("bad_migrations", ["hideThinkingBlock", [""], [1]])
def test_invalid_state_migrations_fails_closed(agent: Path, bad_migrations: object) -> None:
    put(agent / installer.STATE, {"migrations": bad_migrations})
    put(agent / "settings.json", {"hideThinkingBlock": False})
    assert configure(agent) == 1
    assert get(agent / "settings.json") == {"hideThinkingBlock": False}
