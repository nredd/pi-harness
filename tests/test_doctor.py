"""Exercise the installed checkout without invoking Pi, credential resolvers or the network."""

from __future__ import annotations

import json
import os
import runpy
from pathlib import Path

import pytest

from scripts import doctor

CORPUS = Path(__file__).resolve().parents[1] / "packages/test-lib/tests/fixtures/enterprise-local"
AGENT = Path("node_modules/@earendil-works/pi-coding-agent")
MEMORY = ["memory_write", "memory_read", "memory_search", "memory_status", "scratchpad"]


def write(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data))


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "checkout"
    root.mkdir()
    monkeypatch.chdir(root)
    monkeypatch.setenv("HOME", str(tmp_path))
    for name in (
        "PI_CODING_AGENT_DIR",
        "PI_CONFIG_DIR",
        "OMP_CONFIG_DIR",
        "PI_DEFERRED_TOOLS_CONFIG",
        "OMP_DEFERRED_TOOLS_CONFIG",
    ):
        monkeypatch.delenv(name, raising=False)
    agent = tmp_path / ".pi/agent"
    write(Path("package.json"), {"overrides": {"@earendil-works/pi-coding-agent": "1.9.0"}})
    write(AGENT / "package.json", {"version": "1.9.0", "bin": {"pi": "cli.js"}})
    cli = AGENT / "cli.js"
    cli.write_text("throw new Error('doctor must not execute Pi');")
    cli.chmod(0o755)
    Path("node_modules/.bin").mkdir()
    Path("node_modules/.bin/pi").symlink_to(cli.absolute())
    settings = {
        "packages": [],
        "defaultProvider": "router",
        "defaultModel": "work",
        "enabledModels": ["router/work", "test/model"],
    }
    lock = {}
    for name in ("subagents", "subscription-router", "memory", "deferred-context-engine", "preset"):
        package = root / "packages" / name
        npm = "@nredd/pi-" + name
        version = "0.22.0-nredd.12" if name == "subagents" else "1.0.0"
        write(
            package / "package.json",
            {"name": npm, "version": version, "pi": {"extensions": ["./src/index.ts"]}},
        )
        write(package / "src/index.ts", {})
        link = Path("node_modules") / npm
        link.parent.mkdir(exist_ok=True)
        link.symlink_to(package)
        lock["packages/" + name] = {"version": version}
        settings["packages"].append(
            {"source": str(package), "extensions": ["src/index.ts"]} if name == "preset" else str(package)
        )
    preset = root / "packages/preset/agents"
    preset.mkdir()
    (preset / "code-reviewer.md").write_text("---\nisolated: true\nextensions: false\n---\n")
    (preset / "specialist.md").write_text("---\nname: architect\nextensions: [pi-dev-tools]\n---\n")
    (preset / "debugger.md").write_text("---\nextensions: true\nexclude_extensions: pi-memory\n---\n")
    write(Path("package-lock.json"), {"packages": lock})
    write(agent / "settings.json", settings)
    write(AGENT / "schemas/settings.schema.json", {"properties": {key: {} for key in settings}})
    write(agent / "subscription-router.json", {"profiles": {"work": {"chain": [{"model": "test/model"}]}}})
    write(
        agent / "subagents.json",
        {
            "agentModels": {"*": "test/physical", "debugger": "@default"},
            "modelTiers": {"default": ["router/work"]},
        },
    )
    write(
        agent / "deferred-tools.json",
        {"promotionLifetime": "session", "alwaysActive": MEMORY, "neverDefer": MEMORY},
    )
    return agent


@pytest.fixture
def physical_parent(home: Path) -> None:
    """Isolate explicit binding tests from the parent's fallback route."""
    path = home / "settings.json"
    write(path, json.loads(path.read_text()) | {"defaultProvider": "test", "defaultModel": "model"})


def checks(home: Path, *, strict: bool = False) -> dict[str, str]:
    return {row.name: row.status for row in doctor.run_doctor(home, strict=strict)}


def test_installed_checkout_is_read_only(
    home: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    before = {p: p.read_bytes() for p in home.rglob("*") if p.is_file()}
    assert doctor.main(["--strict", "--json"]) == 0
    data = json.loads(capsys.readouterr().out)
    assert data["ok"] is True
    rows = {c["name"]: c["status"] for c in data["checks"]}
    assert rows == {
        "stock-pi": "pass",
        "settings-keys": "pass",
        "owned-integrity": "pass",
        "enterprise-manifest": "skip",
        "router-startup": "pass",
        "model-tiers": "pass",
        "memory-pins": "pass",
    }
    assert {p: p.read_bytes() for p in home.rglob("*") if p.is_file()} == before
    monkeypatch.setenv("PI_CODING_AGENT_DIR", home.as_uri())
    monkeypatch.setattr("sys.argv", ["doctor"])
    with pytest.raises(SystemExit) as result:
        runpy.run_path(str(doctor.__file__), run_name="__main__")
    assert result.value.code == 0
    assert "PASS" in capsys.readouterr().out


@pytest.mark.parametrize(
    "kind", ["bad-json", "array", "bad-encoding", "missing", "fifo", "oversized", "nonfinite"]
)
def test_private_errors_are_redacted_and_nonblocking(
    home: Path, kind: str, capsys: pytest.CaptureFixture[str]
) -> None:
    file = home / "settings.json"
    file.unlink()
    if kind == "fifo":
        os.mkfifo(file)
    elif kind != "missing":
        file.write_bytes(
            {
                "bad-json": b'{"private-canary":',
                "array": b'["private-canary"]',
                "bad-encoding": b"\xff",
                "oversized": b" " * 1_100_000 + b"{}",
                "nonfinite": b'{"private-canary":NaN}',
            }[kind]
        )
    assert doctor.main(["--json", "--agent-dir", str(home)]) == 1
    output = capsys.readouterr()
    assert "private-canary" not in output.out + output.err
    assert str(home) not in output.out + output.err
    assert not json.loads(output.out)["ok"]


@pytest.mark.parametrize("kind", ["missing-cli", "wrong-cli", "wrong-version"])
def test_stock_cli(home: Path, kind: str) -> None:
    if kind == "wrong-version":
        write(AGENT / "package.json", {"version": "0"})
    else:
        pi = Path("node_modules/.bin/pi")
        pi.unlink()
        if kind == "wrong-cli":
            pi.touch(mode=0o755)
    assert checks(home)["stock-pi"] == "fail"


def test_settings_require_a_schema_and_known_keys(home: Path) -> None:
    write(home / "settings.json", {"unknown": True})
    assert checks(home)["settings-keys"] == "fail"
    write(AGENT / "schemas/settings.schema.json", {})
    assert checks(home)["settings-keys"] == "fail"


def test_unavailable_package_evidence(home: Path) -> None:
    Path("packages/preset/src/index.ts").unlink()
    assert checks(home)["owned-integrity"] == "fail"
    write(Path("packages/preset/src/index.ts"), {})
    Path("node_modules/@nredd/pi-preset").unlink()
    assert checks(home)["owned-integrity"] == "fail"
    Path("node_modules/@nredd/pi-preset").symlink_to(Path("packages/preset").absolute())
    write(Path("packages/preset/package.json"), {"name": "other"})
    assert checks(home)["owned-integrity"] == "fail"


@pytest.mark.parametrize(
    "refs",
    [
        [],
        None,
        [{"source": False}],
        ["npm:@nredd/pi-preset@0.1.0"],
        ["npm:@vanillagreen/pi-tool-renderer@1.2.3"],
    ],
)
def test_bad_selection(home: Path, refs: object) -> None:
    write(home / "settings.json", {"packages": refs})
    assert checks(home, strict=True)["owned-integrity"] == "fail"


def test_rejects_foreign_duplicate_or_unbuilt_selections(home: Path) -> None:
    file = home / "settings.json"
    refs = json.loads(file.read_text())["packages"]
    other = home / "outside"
    write(other / "package.json", {"name": "@nredd/pi-preset"})
    for extra in [refs[0], str(other), str(Path("packages/test-lib").absolute())]:
        write(file, {"packages": [*refs, extra]})
        assert checks(home)["owned-integrity"] == "fail"
    refs[-1]["extensions"] = ["src/gone.ts"]
    write(file, {"packages": refs})
    assert checks(home)["owned-integrity"] == "fail"
    write(Path("package-lock.json"), {"packages": {}})
    write(file, {"packages": refs[:1]})
    assert checks(home)["owned-integrity"] == "fail"


def test_bad_directory_is_private(capsys: pytest.CaptureFixture[str]) -> None:
    assert doctor.main(["--agent-dir", "file://private-canary/agent", "--json"]) == 1
    report = capsys.readouterr().out
    assert "private-canary" not in report
    assert json.loads(report)["checks"][0]["name"] == "agent-dir"


def test_external_packages_filters_and_skips(home: Path) -> None:
    vendor = home / "third-party"
    write(vendor / "package.json", {"name": "example"})
    write(
        home / "settings.json",
        {
            "packages": [
                "npm:vendor@1",
                "git:github.com/test/extension",
                "./third-party",
                {"source": str(Path("packages/preset").absolute()), "extensions": []},
            ]
        },
    )
    (home / "subagents.json").unlink()
    rows = checks(home)
    assert rows["router-startup"] == rows["model-tiers"] == rows["memory-pins"] == "skip"
    assert "fail" not in rows.values()
    write(home / "settings.json", {})
    assert checks(home)["owned-integrity"] == "skip"
    assert checks(home, strict=True)["settings-keys"] == "fail"


@pytest.mark.parametrize(
    "change",
    [
        {"defaultModel": ""},
        {"defaultModel": "ghost"},
        {"enabledModels": "bad"},
        {"enabledModels": ["test/model"]},
        {"enabledModels": ["test/model", "router/work"]},
        {"packages": []},
    ],
)
def test_router_requires_selected_profile_and_startup_order(home: Path, change: dict) -> None:
    file = home / "settings.json"
    write(file, json.loads(file.read_text()) | change)
    assert checks(home)["router-startup"] == "fail"


@pytest.mark.parametrize(
    "profile",
    [
        None,
        {},
        {"chain": []},
        {"chain": [{"model": "router/loop"}]},
        {"chain": [{"model": "test/x", "thinking": "bad"}]},
        {"chain": [{"model": "test/x"}] * 2},
        {"chain": [{"model": "test/x"}], "strategy": "unknown"},
        {"chain": [{"model": "test/x"}], "policy": {"version": True, "kind": "remaining-balanced"}},
        {"chain": [{"model": "test/x"}], "maxWaitMinutes": False},
    ],
)
def test_invalid_router_targets_fail_both_checks(home: Path, profile: object) -> None:
    write(home / "subscription-router.json", {"profiles": {"work": profile}})
    rows = checks(home)
    assert rows["router-startup"] == rows["model-tiers"] == "fail"


@pytest.mark.parametrize(
    "config",
    [
        {"agentModels": []},
        {"agentModels": {"a": "@absent"}},
        {"agentModels": {"code-reviewer": "router/work"}},
        {"agentModels": {"Explore": "@cheap"}, "modelTiers": {"cheap": ["router/work"]}},
        {"agentModels": {"PLAN": "router/work"}},
        {"agentModels": {" eXpLoRe ": " router/work "}},
        {"agentModels": {" ": "test/model"}},
        {"agentModels": {"plan": " "}},
        {"agentModels": {"ARCHITECT": "@deep"}, "modelTiers": {"deep": ["router/work"]}},
        {"agentModels": {"*": "router/work", "Explore": "test/model", "code-reviewer": "test/model"}},
        {"modelTiers": {"cheap": ["router/work"]}},
        {"agentModels": {"*": "@default"}, "modelTiers": {"default": ["router/work"]}},
        {"modelTiers": {"bad tier": ["a/b"]}},
        {"modelTiers": {"bad": []}},
        {"modelTiers": {"bad": ["router/work", "test/m"]}},
        {"modelTiers": {"bad": ["router/ghost"]}},
        {"modelTiers": {"bad": ["no-provider"]}},
    ],
)
@pytest.mark.usefixtures("physical_parent")
def test_bad_bindings(home: Path, config: dict) -> None:
    write(home / "subagents.json", config)
    assert checks(home)["model-tiers"] == "fail"


@pytest.mark.usefixtures("physical_parent")
def test_agent_frontmatter_static_tiers_and_missing_runtime(home: Path) -> None:
    write(home / "subagents.json", {})
    agents = home / "agents"
    agents.mkdir()
    (agents / "a.md").write_text("---\nmodel: '@cheap'\n---\n")
    (agents / "b.md").write_text("model: @ignored\n")
    assert checks(home)["model-tiers"] == "fail"
    write(home / "subagents.json", {"modelTiers": {"cheap": ["test/model"]}})
    assert checks(home, strict=True)["model-tiers"] == "warn"
    write(home / "settings.json", {"packages": []})
    assert checks(home)["model-tiers"] == "fail"


@pytest.mark.parametrize(
    "entry", json.loads((CORPUS / "cases.json").read_text())["cases"], ids=lambda item: item["name"]
)
def test_enterprise_manifest(home: Path, entry: dict) -> None:
    file = home / "enterprise.local.json"
    if entry["kind"] == "symlink":
        file.symlink_to(CORPUS / entry["file"])
    elif entry["kind"] == "directory":
        file.mkdir()
    elif entry["kind"] == "file":
        data = (CORPUS / entry["file"]).read_bytes() if entry["file"] else bytes.fromhex(entry["bytes_hex"])
        file.write_bytes(data)
        file.chmod(int(entry["mode"], 8))
    expected = {"absent": "skip", "invalid": "fail", "valid": "pass"}[entry["verdict"]]
    assert checks(home)["enterprise-manifest"] == expected


@pytest.mark.parametrize(
    "change",
    [
        {"promotionLifetime": "turn"},
        {"neverDefer": []},
        {"alwaysActive": "bad"},
        {"blockedTools": ["scratchpad"]},
        {"blockedPrefixes": ["memory_"]},
    ],
)
def test_memory_invariants(home: Path, change: dict) -> None:
    file = home / "deferred-tools.json"
    write(file, json.loads(file.read_text()) | change)
    assert checks(home)["memory-pins"] == "fail"


def test_deferred_path_precedence(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = home / "config"
    monkeypatch.setenv("OMP_CONFIG_DIR", str(root))
    write(root / "deferred-tools.json", {})
    assert checks(home)["memory-pins"] == "fail"
    good = json.loads((home / "deferred-tools.json").read_text())
    write(root / "agent/deferred-tools.json", good)
    assert checks(home)["memory-pins"] == "pass"
    monkeypatch.setenv("PI_DEFERRED_TOOLS_CONFIG", str(root / "deferred-tools.json"))
    assert checks(home)["memory-pins"] == "fail"


@pytest.mark.parametrize(
    ("patterns", "enabled"),
    [
        ([], False),
        (["src/*.ts"], True),
        (["!src/**"], False),
        (["!src/**", "+src/index.ts"], True),
        (["+src/index.ts", "-src/index.ts"], False),
    ],
)
def test_extension_filters(patterns: list[str], enabled: bool) -> None:
    assert doctor.enabled_by_filters(Path.cwd(), {"src/index.ts"}, {"extensions": patterns}) is enabled


@pytest.mark.parametrize(
    ("options", "enabled"),
    [
        ({"autoload": False}, False),
        ({"extensions": ["!index.ts"]}, False),
        ({"extensions": ["index.ts"]}, True),
        ({"autoload": False, "extensions": ["!missing.ts"]}, False),
        ({"autoload": False, "extensions": ["+src/index.ts", "!index.ts"]}, False),
        ({"autoload": False, "extensions": ["-src/index.ts", "+src/index.ts"]}, True),
        ({"extensions": ["-src/index.ts", "+src/index.ts"]}, False),
    ],
)
def test_router_filter_effect(home: Path, options: dict, enabled: bool) -> None:
    settings = json.loads((home / "settings.json").read_text())
    settings["packages"][1] = {"source": settings["packages"][1], **options}
    write(home / "settings.json", settings)
    assert checks(home)["router-startup"] == ("pass" if enabled else "fail")


def test_absolute_filters_and_physical_overrides(home: Path) -> None:
    settings = json.loads((home / "settings.json").read_text())
    package = settings["packages"][1]
    entry = str(Path(package) / "src/index.ts")
    settings["packages"][1] = {"source": package, "extensions": ["!" + entry, "+" + entry]}
    write(home / "settings.json", settings)
    assert checks(home)["router-startup"] == "pass"
    settings["packages"][1]["extensions"] = ["!" + entry]
    write(home / "settings.json", settings)
    assert checks(home)["router-startup"] == "fail"
    settings["packages"][1]["extensions"] = [entry]
    write(home / "settings.json", settings)
    write(
        home / "subagents.json",
        {
            "agentModels": {"*": "@default", "debugger": "@deep"},
            "modelTiers": {"default": ["test/physical"], "cheap": ["router/work"], "deep": ["router/work"]},
        },
    )
    assert checks(home)["model-tiers"] == "warn"


@pytest.mark.parametrize(
    ("definition", "status"),
    [
        ("extensions: true", "pass"),
        ("extensions: [pi-subscription-router]", "pass"),
        ("extensions: '*'\nexclude_extensions: pi-subscription-router", "fail"),
        ("extensions: false", "fail"),
        ("isolated: true", "fail"),
        ("enabled: false", "pass"),
        ("extensions: [", "fail"),
    ],
)
@pytest.mark.usefixtures("physical_parent")
def test_local_agent_overrides_preset(home: Path, definition: str, status: str) -> None:
    agents = home / "agents"
    agents.mkdir()
    (agents / "local.md").write_text(f"---\nname: architect\n{definition}\n---\n")
    write(
        home / "subagents.json",
        {"agentModels": {"Architect": "@work"}, "modelTiers": {"work": ["router/work"]}},
    )
    assert checks(home)["model-tiers"] == status


def test_disabled_agents_do_not_constrain_routed_models(home: Path) -> None:
    write(
        home / "subagents.json",
        {
            "disableDefaultAgents": True,
            "packageAgents": False,
            "agentModels": {"*": "@cheap"},
            "modelTiers": {"cheap": ["router/work"]},
        },
    )
    assert checks(home)["model-tiers"] == "pass"


@pytest.mark.parametrize(("name", "status"), [("plan", "fail"), ("Plan", "pass")])
@pytest.mark.usefixtures("physical_parent")
def test_only_exact_names_replace_default_definitions(home: Path, name: str, status: str) -> None:
    agents = home / "agents"
    agents.mkdir()
    (agents / f"{name}.md").write_text("---\nextensions: true\n---\n")
    write(
        home / "subagents.json",
        {"agentModels": {"Plan": "@work"}, "modelTiers": {"work": ["router/work"]}},
    )
    assert checks(home, strict=True)["model-tiers"] == status


@pytest.mark.parametrize(
    ("options", "status"),
    [
        ({}, "fail"),
        ({"agentModels": {"*": "test/physical"}}, "pass"),
        ({"modelAliases": {"claude-haiku-4-5": ["test/physical"]}}, "warn"),
        ({"modelAliases": {"claude-haiku-4-5": ["router/work"]}}, "fail"),
        ({"disableDefaultAgents": True}, "pass"),
        ({"modelResolution": {"onUnmapped": "inherit"}}, "pass"),
    ],
)
@pytest.mark.usefixtures("physical_parent")
def test_implicit_explore_tier_resolution(home: Path, options: dict, status: str) -> None:
    config = {"modelResolution": {"onUnmapped": "error"}, "modelTiers": {"default": ["router/work"]}}
    write(home / "subagents.json", config | options)
    assert checks(home, strict=True)["model-tiers"] == status


@pytest.mark.parametrize(
    ("targets", "status"),
    [(["router/work"], "fail"), (["test/physical"], "warn"), ([], "fail")],
)
@pytest.mark.usefixtures("physical_parent")
def test_agent_model_aliases_resolve_before_router_check(home: Path, targets: list[str], status: str) -> None:
    write(
        home / "subagents.json",
        {
            "modelAliases": {" Fast ": targets},
            "agentModels": {"Plan": "fast"},
            "modelTiers": {"work": ["router/work"]},
        },
    )
    assert checks(home, strict=True)["model-tiers"] == status


@pytest.mark.parametrize("suffix", ["", "/src/index.ts"])
def test_explicit_router_source_in_agent(home: Path, suffix: str) -> None:
    agents = home / "agents"
    agents.mkdir()
    router = str(Path("packages/subscription-router").resolve()) + suffix
    (agents / "debugger.md").write_text(f"---\nextensions: [{json.dumps(router)}]\n---\n")
    assert checks(home)["model-tiers"] == "pass"


@pytest.mark.parametrize(
    ("gate", "status"),
    [(True, "fail"), ([" @NREDD/PI-PRESET "], "fail"), (["other"], "pass")],
)
@pytest.mark.usefixtures("physical_parent")
def test_package_agents_are_independent_of_extension_filters(home: Path, gate: object, status: str) -> None:
    settings = json.loads((home / "settings.json").read_text())
    settings["packages"][-1]["extensions"] = []
    write(home / "settings.json", settings)
    write(
        home / "subagents.json",
        {
            "packageAgents": gate,
            "agentModels": {"architect": "@work"},
            "modelTiers": {"work": ["router/work"]},
        },
    )
    assert checks(home)["model-tiers"] == status


@pytest.mark.parametrize("unbound", ["Plan", "Explore", "code-reviewer", "architect", "debugger"])
def test_router_inheritance_requires_an_agent_that_can_load_the_router(home: Path, unbound: str) -> None:
    names = {"Plan", "Explore", "code-reviewer", "architect", "debugger"}
    write(
        home / "subagents.json",
        {
            "agentModels": dict.fromkeys(names - {unbound}, "test/physical"),
            "modelTiers": {"work": ["router/work"]},
            "modelResolution": {"onUnmapped": "inherit"},
        },
    )
    status = checks(home, strict=True)["model-tiers"]
    assert status == ("pass" if unbound == "debugger" else "fail")


def test_disabled_subagents_dont_inherit_a_parent_route(home: Path) -> None:
    settings = json.loads((home / "settings.json").read_text())
    settings["packages"].pop(0)
    write(home / "settings.json", settings)
    (home / "subagents.json").unlink()
    assert checks(home, strict=True)["model-tiers"] == "skip"


def test_explicit_schema_overlay_and_router_policy(home: Path, capsys: pytest.CaptureFixture[str]) -> None:
    write(
        home / "schema.json",
        {"properties": {k: {} for k in json.loads((home / "settings.json").read_text())}},
    )
    overlay = home / "overlay.json"
    write(overlay, {"version": 1, "subagents": {"modelTiers": {"default": ["test/physical"]}}})
    overlay.chmod(0o600)
    config = {
        "providers": {
            "test": {
                "label": {"full": "Test Provider", "compact": "Test"},
                "windows": [
                    {
                        "kind": "rolling",
                        "name": "hour",
                        "unit": "tokens",
                        "scope": "model",
                        "durationMinutes": 60,
                    },
                    {
                        "kind": "calendar",
                        "name": "day",
                        "unit": "requests",
                        "scope": "provider",
                        "resetRule": {"every": "day", "at": "08:10", "timeZone": "UTC"},
                    },
                ],
            }
        },
        "profiles": {
            "work": {"policy": {"version": 1, "kind": "strict-priority"}, "chain": [{"model": "test/model"}]}
        },
    }
    write(home / "subscription-router.json", config)
    args = ["--overlay", str(overlay), "--schema", str(home / "schema.json"), "--json"]
    assert doctor.main(args) == 0
    rows = {row["name"]: row for row in json.loads(capsys.readouterr().out)["checks"]}
    assert rows["model-tiers"]["status"] == "warn"
    assert rows["model-tiers"]["verified"] == 0
    assert doctor.main([*args, "--strict"]) == 1


@pytest.mark.parametrize(
    "provider",
    [
        {"label": "a plain string"},
        {"label": {"full": "Provider"}},
        {"evidence": "unavailable"},
        {"fallbackOnReadError": True},
        {"failure": "ignore"},
        {"collector": {"id": "unexpected name"}},
        {"windows": [{"kind": "rolling"}]},
        {
            "windows": [
                {
                    "name": "quota",
                    "kind": "calendar",
                    "unit": "requests",
                    "scope": "model",
                    "resetRule": {"every": "day", "at": "12:30", "timeZone": "Planet/Elsewhere"},
                }
            ]
        },
    ],
)
def test_rejected_provider_disables_the_whole_router(home: Path, provider: dict) -> None:
    path = home / "subscription-router.json"
    write(path, json.loads(path.read_text()) | {"providers": {"test": provider}})
    rows = checks(home, strict=True)
    assert rows["router-startup"] == rows["model-tiers"] == "fail"


def test_lexicographic_policy_needs_leading_remaining_for_margin(home: Path) -> None:
    profile = {
        "chain": [{"model": "test/first"}],
        "policy": {
            "version": 1,
            "kind": "lexicographic",
            "by": [{"metric": "chain-index", "direction": "asc"}],
            "switchMargin": 0.2,
        },
    }
    write(home / "subscription-router.json", {"profiles": {"work": profile}})
    assert checks(home)["router-startup"] == "fail"
