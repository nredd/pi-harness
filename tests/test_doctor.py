"""Exercise the installed checkout without invoking Pi, credential resolvers or the network."""

from __future__ import annotations

import json
import os
import runpy
import shutil
import subprocess
import sys
import textwrap
import time
from pathlib import Path

import pytest

from scripts import doctor

CORPUS = Path(__file__).resolve().parents[1] / "packages/test-lib/tests/fixtures/enterprise-local"
REAL_KEYBINDINGS_SCHEMA = (
    Path(__file__).resolve().parents[1]
    / "node_modules/@earendil-works/pi-coding-agent/schemas/keybindings.schema.json"
)
AGENT = Path("node_modules/@earendil-works/pi-coding-agent")
AI_DATA = Path("node_modules/@earendil-works/pi-ai/dist/providers/data")
MEMORY = ["memory_write", "memory_read", "memory_search", "memory_status", "scratchpad"]
KEYBINDINGS_SCHEMA = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {"$schema": {"type": "string"}},
    "additionalProperties": {"$ref": "#/$defs/KeybindingValue"},
    "$defs": {
        "KeyId": {
            "type": "string",
            "pattern": (
                r"^(?!.*(?:ctrl\+.*ctrl\+|shift\+.*shift\+|alt\+.*alt\+|super\+.*super\+))"
                r"(?:(?:ctrl|shift|alt|super)\+){0,4}(?:[a-z0-9]|escape|enter|tab|space|up|down|left|right)$"
            ),
        },
        "KeybindingValue": {
            "anyOf": [
                {"$ref": "#/$defs/KeyId"},
                {"type": "array", "items": {"$ref": "#/$defs/KeyId"}},
            ]
        },
    },
}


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
    write(Path("package.json"), {"overrides": {"@earendil-works/pi-coding-agent": "1.10.0"}})
    write(AGENT / "package.json", {"version": "1.10.0", "bin": {"pi": "cli.js"}})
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
    write(Path("package-lock.json"), {"packages": lock})
    write(agent / "settings.json", settings)
    write(AGENT / "schemas/settings.schema.json", {"properties": {key: {} for key in settings}})
    write(AGENT / "schemas/keybindings.schema.json", KEYBINDINGS_SCHEMA)
    write(
        AI_DATA / ".manifest.json",
        {
            "generatedAt": "2026-01-01T00:00:00.000Z",
            "files": {"canary-builtin.json": "", "openrouter.json": ""},
        },
    )
    write(agent / "subscription-router.json", {"profiles": {"work": {"chain": [{"model": "test/model"}]}}})
    write(
        agent / "subagents.json",
        {
            "agentModels": {"*": "test/physical", "worker": "@default"},
            "modelTiers": {"default": ["router/work"]},
        },
    )
    write(
        agent / "deferred-tools.json",
        {"promotionLifetime": "session", "alwaysActive": MEMORY, "neverDefer": MEMORY},
    )
    return agent


def checks(home: Path, *, strict: bool = False) -> dict[str, str]:
    return {row.name: row.status for row in doctor.run_doctor(home, strict=strict)}


def test_installed_checkout_is_read_only(
    home: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    def snapshot() -> dict[Path, bytes | None]:
        return {p: p.read_bytes() if p.is_file() else None for p in tmp_path.rglob("*")}

    before = snapshot()
    assert doctor.main(["--strict", "--json"]) == 0
    data = json.loads(capsys.readouterr().out)
    assert data["ok"] is True
    rows = {c["name"]: c["status"] for c in data["checks"]}
    assert rows == {
        "stock-pi": "pass",
        "settings-keys": "pass",
        "keybindings": "skip",
        "owned-integrity": "pass",
        "enterprise-manifest": "skip",
        "router-startup": "pass",
        "model-tiers": "pass",
        "memory-pins": "pass",
        "wsl-computer-use": "skip",
        "compact-tools": "skip",
        "session-kit": "skip",
        "hidden-models": "skip",
    }
    assert snapshot() == before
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
    write(home / "settings.json", {"piHarness": {"subagents": {}}})
    assert checks(home)["settings-keys"] == "pass"
    write(home / "settings.json", {"piHarness": False})
    assert checks(home)["settings-keys"] == "fail"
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
        {"chain": []},
        {"chain": [{"model": "test/x"}] * 2},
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
        {"agentModels": {"worker": "router/absent"}},
        {"agentModels": {" ": "test/model"}},
        {"agentModels": {"worker": " "}},
        {"modelAliases": {"invalid/name": ["test/model"]}},
        {"modelAliases": {"fast": ["router/absent"]}},
        {"modelAliases": {"fast": []}},
        {"modelTiers": {"bad tier": ["a/b"]}},
        {"modelTiers": {"bad": []}},
        {"modelTiers": {"bad": ["router/work", "test/m"]}},
        {"modelTiers": {"bad": ["router/ghost"]}},
        {"modelTiers": {"bad": ["no-provider"]}},
        {"modelResolution": {"routerTiers": "false"}, "agentModels": {"*": "@work"}},
    ],
)
def test_bad_bindings(home: Path, config: dict) -> None:
    write(home / "subagents.json", config)
    assert checks(home)["model-tiers"] == "fail"


def test_configured_tier_requires_the_extension_and_defers_availability(home: Path) -> None:
    write(home / "subagents.json", {"agentModels": {"*": "@work"}, "modelTiers": {"work": ["test/model"]}})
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
        {"promotionLifetime": "run"},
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


@pytest.mark.parametrize("lifetime", ["session", "persist"])
def test_memory_accepts_session_and_persist_promotions(home: Path, lifetime: str) -> None:
    file = home / "deferred-tools.json"
    write(file, json.loads(file.read_text()) | {"promotionLifetime": lifetime})
    assert checks(home)["memory-pins"] == "pass"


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


def test_absolute_extension_filters(home: Path) -> None:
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
    assert checks(home)["router-startup"] == "pass"


def test_strict_mode_without_subagents_skips_unconfigured_tiers(home: Path) -> None:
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
    args = ["--overlay", str(overlay), "--schema", str(home / "schema.json"), "--json"]
    assert doctor.main(args) == 0
    rows = {row["name"]: row for row in json.loads(capsys.readouterr().out)["checks"]}
    assert rows["model-tiers"]["status"] == "warn"
    assert rows["model-tiers"]["verified"] == 0
    assert doctor.main([*args, "--strict"]) == 1


@pytest.mark.parametrize(("zone", "status"), [("UTC", "pass"), ("Planet/Elsewhere", "fail")])
def test_router_calendar_uses_installed_time_zones(home: Path, zone: str, status: str) -> None:
    provider = {
        "windows": [
            {
                "name": "day",
                "kind": "calendar",
                "unit": "requests",
                "scope": "provider",
                "resetRule": {"every": "day", "at": "08:10", "timeZone": zone},
            },
            {"name": "hour", "kind": "rolling", "unit": "tokens", "scope": "model", "durationMinutes": 60},
        ]
    }
    path = home / "subscription-router.json"
    write(path, json.loads(path.read_text()) | {"providers": {"test": provider}})
    rows = checks(home, strict=True)
    assert rows["router-startup"] == rows["model-tiers"] == status


def test_router_weekly_calendar_and_diversity_policy(home: Path) -> None:
    cfg = {
        "profiles": {
            "work": {
                "policy": {
                    "version": 1,
                    "kind": "diversity-balanced",
                    "switchMargin": 0.2,
                    "stickiness": "continuation",
                    "halfLifeMinutes": 5,
                },
                "chain": [{"model": "test/model"}],
            }
        },
        "providers": {
            "test": {
                "windows": [
                    {
                        "name": "weekly",
                        "kind": "calendar",
                        "unit": "requests",
                        "scope": "provider",
                        "limits": 500,
                        "resetRule": {
                            "every": "week",
                            "dayOfWeek": "sunday",
                            "at": "00:00",
                            "timeZone": "UTC",
                        },
                    },
                    {
                        "name": "5h",
                        "kind": "rolling",
                        "unit": "tokens",
                        "scope": "provider",
                        "durationHours": 5,
                        "limits": 1000,
                    },
                ]
            }
        },
    }
    write(home / "subscription-router.json", cfg)
    rows = checks(home, strict=True)
    assert rows["router-startup"] == rows["model-tiers"] == "pass"

    bad = json.loads((home / "subscription-router.json").read_text())
    bad["providers"]["test"]["windows"][0]["resetRule"] = {
        "every": "day",
        "dayOfWeek": "monday",
        "at": "00:00",
        "timeZone": "UTC",
    }
    write(home / "subscription-router.json", bad)
    assert checks(home, strict=True)["router-startup"] == "fail"


def test_config_preflight_uses_its_staged_pins(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PI_DEFERRED_TOOLS_CONFIG", str(home / "different.json"))
    assert checks(home)["memory-pins"] == "fail"
    rows = {row.name: row.status for row in doctor.run_doctor(home, env={})}
    assert rows["memory-pins"] == "pass"


def test_router_with_physical_startup_still_validates_chains(home: Path) -> None:
    path = home / "settings.json"
    cfg = json.loads(path.read_text())
    cfg.update(defaultProvider="test", defaultModel="model", enabledModels=["test/model"])
    write(path, cfg)
    write(home / "subagents.json", {"modelTiers": {"work": ["test/model"]}})
    assert "fail" not in checks(home, strict=True).values()
    write(home / "subscription-router.json", {"profiles": {"work": {"chain": [{"model": "test/model"}] * 2}}})
    assert checks(home, strict=True)["router-startup"] == "fail"


@pytest.mark.parametrize("scope", [{}, {"enabledModels": []}])
def test_automatic_tiers_are_validated_offline_without_asserting_model_availability(
    home: Path, scope: dict
) -> None:
    path = home / "settings.json"
    cfg = json.loads(path.read_text())
    cfg.pop("enabledModels")
    write(path, cfg | scope | {"defaultModel": "default"})
    write(home / "subscription-router.json", {"auto": True})
    sub = {
        "modelResolution": {"routerTiers": True},
        "agentModels": {"*": "@default", "Explore": "@cheap"},
        "modelTiers": {"routed-default": ["router/default"]},
    }
    write(home / "subagents.json", sub)
    assert "fail" not in checks(home, strict=True).values()
    assert doctor.tiers(home, {"subagents", "subscription-router"}, {}) == (9, False)
    write(home / "subagents.json", sub | {"agentModels": {"*": "@unknown"}})
    assert checks(home)["model-tiers"] == "fail"
    write(home / "subscription-router.json", {"auto": True, "providerOrder": ["google", "google"]})
    assert checks(home)["router-startup"] == "fail"


def test_tier_collector_opt_in_needs_no_chain(home: Path) -> None:
    config = {"auto": True, "profiles": {"deep": {"consumerCollectors": ["anthropic"]}}}
    path = home / "subscription-router.json"
    write(path, config)
    assert doctor.profiles(home, {"subscription-router"}) == set(doctor.AUTO_TIERS)
    del config["auto"]
    write(path, config)
    with pytest.raises(doctor.Finding, match="invalid subscription router configuration"):
        doctor.profiles(home, {"subscription-router"})


def test_explicit_profile_needs_no_copy_of_its_chain_in_subagents(home: Path) -> None:
    config = {"modelResolution": {"routerTiers": True}, "agentModels": {"*": "@work"}}
    write(home / "subagents.json", config)
    assert checks(home, strict=True)["model-tiers"] == "pass"


@pytest.mark.parametrize(
    ("payload", "expected"),
    [
        ({}, 1),
        (
            {
                "language": "en",
                "verbosity": "medium",
                "default": {"mode": "compact"},
                "grouping": {"enabled": True},
                "thinking": {"mode": "compact", "liveStatus": True},
            },
            1,
        ),
        ({"default": {}, "grouping": {}, "thinking": {}}, 1),
        ({"thinking": {"mode": "native", "liveStatus": False}}, 1),
    ],
)
def test_compact_tools_doctor_accepts_valid_configs(home: Path, payload: dict, expected: int) -> None:
    assert doctor.compact_tools(home, set()) == 0
    assert doctor.compact_tools(home, {"compact-tools"}) == 0
    write(home / "pi-compact-tools.json", payload)
    assert doctor.compact_tools(home, {"compact-tools"}) == expected


@pytest.mark.parametrize(
    ("payload", "reason"),
    [
        ({"language": "fr"}, "invalid compact-tools language"),
        ({"verbosity": "extreme"}, "invalid compact-tools verbosity"),
        ({"default": "compact"}, "invalid compact-tools default section"),
        ({"default": {"mode": "bogus"}}, "invalid compact-tools default mode"),
        ({"grouping": True}, "invalid compact-tools grouping section"),
        ({"grouping": {"enabled": "yes"}}, "invalid compact-tools grouping enabled flag"),
        ({"thinking": "compact"}, "invalid compact-tools thinking section"),
        ({"thinking": {"mode": "verbose"}}, "invalid compact-tools thinking mode"),
        ({"thinking": {"liveStatus": "yes"}}, "invalid compact-tools thinking liveStatus flag"),
    ],
)
def test_compact_tools_doctor_rejects_invalid_configs(home: Path, payload: dict, reason: str) -> None:
    write(home / "pi-compact-tools.json", payload)
    with pytest.raises(doctor.Finding, match=reason):
        doctor.compact_tools(home, {"compact-tools"})


@pytest.mark.parametrize(
    ("data", "expected"),
    [
        ({}, "pass"),
        (
            {
                "$schema": "https://pi.dev/schemas/keybindings.schema.json",
                "tui.altScreen.previousPrompt": ["ctrl+shift+up", "ctrl+up", "alt+up"],
                "app.message.dequeue": "alt+k",
                "app.clear": [],
                "interrupt": "ctrl+x",
                "app.interrupt": "escape",
            },
            "pass",
        ),
        ({"app.message.dequeue": "alt+K"}, "fail"),
        ({"app.message.dequeue": "alt+k\n"}, "fail"),
        ({"app.message.dequeue": ["alt+k\n"]}, "fail"),
        ({"app.clear": ""}, "fail"),
        ({"app.clear": 123}, "fail"),
        ({"app.clear": [""]}, "fail"),
        ({"app.clear": [123]}, "fail"),
        ({"$schema": 123}, "fail"),
        ({"": "alt+k"}, "fail"),
        ({" ": "alt+k"}, "fail"),
        ({" app.clear ": "ctrl+c"}, "fail"),
    ],
)
def test_keybindings_validation(home: Path, data: dict, expected: str) -> None:
    assert checks(home)["keybindings"] == "skip"
    write(home / "keybindings.json", data)
    assert checks(home)["keybindings"] == expected


@pytest.mark.parametrize("kind", ["malformed", "array", "symlink", "dangling-symlink"])
def test_keybindings_rejects_malformed_and_symlinks(home: Path, kind: str) -> None:
    path = home / "keybindings.json"
    if kind == "malformed":
        path.write_text('{"bad"')
    elif kind == "array":
        path.write_text('["ctrl+c"]')
    elif kind == "symlink":
        target = home.parent / "target.json"
        write(target, {"app.message.dequeue": "alt+k"})
        path.symlink_to(target)
    else:
        path.symlink_to(home.parent / "missing.json")
    assert checks(home)["keybindings"] == "fail"


def test_keybindings_compatibility_with_shipped_pi_schema(home: Path) -> None:
    if not REAL_KEYBINDINGS_SCHEMA.exists():
        pytest.skip("requires installed node_modules")
    defaults = json.loads(
        (Path(__file__).resolve().parents[1] / "packages/preset/settings/defaults.json").read_text()
    )["keybindings"]
    path = home / "keybindings.json"
    write(path, defaults | {"$schema": "https://pi.dev/schemas/keybindings.schema.json", "app.clear": []})
    assert doctor.keybindings(home, REAL_KEYBINDINGS_SCHEMA) == 5
    for bad in (
        {"app.message.dequeue": "alt+K"},
        {"app.message.dequeue": "alt+k\n"},
        {"app.message.dequeue": ["alt+k\n"]},
        {"$schema": 123},
    ):
        write(path, bad)
        with pytest.raises(doctor.Finding, match="invalid keybindings configuration"):
            doctor.keybindings(home, REAL_KEYBINDINGS_SCHEMA)


def test_custom_schema_flag_keeps_pi_keybindings_schema(
    home: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    custom = home.parent / "custom-settings.schema.json"
    write(custom, {"properties": {k: {} for k in json.loads((home / "settings.json").read_text())}})
    write(home / "keybindings.json", {"app.message.dequeue": "alt+k"})
    pi_root = home.parent / "patched-pi"
    write(pi_root / "package.json", {"version": "1.10.0", "bin": {"pi": "cli.js"}})
    cli = pi_root / "cli.js"
    cli.write_text("throw new Error('doctor must not execute Pi');")
    cli.chmod(0o755)
    Path("node_modules/.bin/pi").unlink()
    Path("node_modules/.bin/pi").symlink_to(cli.absolute())
    write(pi_root / "schemas/keybindings.schema.json", KEYBINDINGS_SCHEMA)
    monkeypatch.setattr(doctor, "PI", pi_root)
    assert doctor.main(["--agent-dir", str(home), "--schema", str(custom), "--json"]) == 0
    rows = {row["name"]: row["status"] for row in json.loads(capsys.readouterr().out)["checks"]}
    assert rows["settings-keys"] == "pass"
    assert rows["keybindings"] == "pass"
    write(home / "keybindings.json", {"app.message.dequeue": "alt+K"})
    assert doctor.main(["--agent-dir", str(home), "--schema", str(custom), "--json"]) == 1


def _enable_computer_use_package(home: Path) -> Path:
    cu_pkg = Path("packages/computer-use")
    (cu_pkg / "src").mkdir(parents=True, exist_ok=True)
    (cu_pkg / "src/index.ts").write_text("export default () => {};\n")
    write(
        cu_pkg / "package.json",
        {
            "name": "@nredd/pi-computer-use",
            "version": "1.0.0",
            "pi": {"extensions": ["./src/index.ts"]},
        },
    )
    link = Path("node_modules/@nredd/pi-computer-use")
    if not link.exists(follow_symlinks=False):
        link.symlink_to(cu_pkg.resolve())
    lock = json.loads(Path("package-lock.json").read_text())
    lock["packages"]["packages/computer-use"] = {"version": "1.0.0"}
    write(Path("package-lock.json"), lock)
    settings_path = home / "settings.json"
    cfg = json.loads(settings_path.read_text())
    cfg["packages"].append(str(cu_pkg.resolve()))
    write(settings_path, cfg)
    return home / "extensions" / "pi-computer-use.json"


def test_wsl_computer_use_check_skips_and_config_errors(home: Path, tmp_path: Path) -> None:
    assert checks(home)["wsl-computer-use"] == "skip"
    cu_cfg = _enable_computer_use_package(home)
    assert checks(home)["wsl-computer-use"] == "skip"

    real_ext = tmp_path / "real-ext"
    real_ext.mkdir()
    cu_cfg.parent.symlink_to(real_ext)
    assert checks(home)["wsl-computer-use"] == "fail"
    cu_cfg.parent.unlink()

    cu_cfg.parent.write_text("not a directory")
    assert checks(home)["wsl-computer-use"] == "fail"
    cu_cfg.parent.unlink()

    cu_cfg.parent.mkdir()
    assert checks(home)["wsl-computer-use"] == "skip"
    target = tmp_path / "target.json"
    write(target, {})
    cu_cfg.symlink_to(target)
    assert checks(home)["wsl-computer-use"] == "fail"
    cu_cfg.unlink()

    write(cu_cfg, {"browser_use": True})
    assert checks(home)["wsl-computer-use"] == "skip"
    write(cu_cfg, {"wsl_host": {"enabled": False}})
    assert checks(home)["wsl-computer-use"] == "skip"
    write(cu_cfg, {"wsl_host": None})
    assert checks(home)["wsl-computer-use"] == "fail"
    write(cu_cfg, {"wsl_host": "invalid"})
    assert checks(home)["wsl-computer-use"] == "fail"


def test_wsl_verifier_delegation_and_outcomes(
    home: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cu_cfg = _enable_computer_use_package(home)
    descriptor = {
        "enabled": True,
        "helper": "/mnt/c/Users/Test/pi-computer-use/helpers/aaaaaaaaaaaaaaaa/windows-bridge.exe",
        "sha256": "a" * 64,
        "lock": "/mnt/c/Users/Test/pi-computer-use/shared-input-lease",
    }
    write(cu_cfg, {"wsl_host": descriptor})

    if shutil.which("node") is not None and doctor.COMPUTER_USE_SETUP.is_file():
        real_fail = doctor._run_wsl_verifier(["--agent-dir", str(home)])
        assert real_fail["status"] == "fail"
        real_skip = doctor._run_wsl_verifier(["--agent-dir", str(tmp_path / "no-ext")])
        assert real_skip["status"] == "skip"

    # Missing node / missing script / subprocess failure / bad returncode / bad JSON / invalid payload shape
    with monkeypatch.context() as mp:
        mp.setattr(shutil, "which", lambda _name: None)
        assert checks(home)["wsl-computer-use"] == "fail"
    with monkeypatch.context() as mp:
        mp.setattr(shutil, "which", lambda _name: sys.executable)
        mp.setattr(doctor, "COMPUTER_USE_SETUP", tmp_path / "missing-setup.mjs")
        assert checks(home)["wsl-computer-use"] == "fail"
    with monkeypatch.context() as mp:
        mp.setattr(shutil, "which", lambda _name: sys.executable)
        mp.setattr(subprocess, "run", lambda *a, **kw: (_ for _ in ()).throw(OSError("exec failed")))
        assert checks(home)["wsl-computer-use"] == "fail"

    for code, bad_stdout in (
        (0, "{not-json"),
        (1, '{"status":"bogus","reason":"x","verified":0}'),
        (2, '{"status":"fail","reason":"bad","verified":0}'),
        (0, '{"status":"fail","reason":"mismatch","verified":0}'),
    ):
        with monkeypatch.context() as mp:
            mp.setattr(shutil, "which", lambda _name: sys.executable)
            mp.setattr(
                subprocess,
                "run",
                lambda *a, rc=code, out=bad_stdout, **kw: subprocess.CompletedProcess(a[0], rc, out, ""),
            )
            assert checks(home)["wsl-computer-use"] == "fail"

    for payload, expected_status, expected_reason in (
        ({"status": "skip", "reason": "not configured", "verified": 0}, "skip", "not configured"),
        ({"status": "pass", "reason": "verified", "verified": 1}, "pass", "verified"),
        (
            {"status": "warn", "reason": "retained WSL input lease present", "verified": 1},
            "warn",
            "retained WSL input lease present",
        ),
        (
            {"status": "fail", "reason": "WSL host helper digest mismatch", "verified": 0},
            "fail",
            "WSL host helper digest mismatch",
        ),
    ):
        encoded = json.dumps(payload)
        rc = 1 if expected_status == "fail" else 0
        with monkeypatch.context() as mp:
            mp.setattr(shutil, "which", lambda _name: sys.executable)
            mp.setattr(
                subprocess,
                "run",
                lambda *a, code=rc, out=encoded, **kw: subprocess.CompletedProcess(a[0], code, out, ""),
            )
            rows = {row.name: row for row in doctor.run_doctor(home)}
            assert rows["wsl-computer-use"].status == expected_status
            assert rows["wsl-computer-use"].reason == expected_reason

    desc_file = tmp_path / "wsl-host.json"
    write(desc_file, descriptor)
    with monkeypatch.context() as mp:
        mp.setattr(shutil, "which", lambda _name: sys.executable)
        mp.setattr(
            subprocess,
            "run",
            lambda *a, **kw: subprocess.CompletedProcess(
                a[0], 1, json.dumps({"status": "fail", "reason": "bad descriptor", "verified": 0}), ""
            ),
        )
        with pytest.raises(doctor.Finding, match="bad descriptor"):
            doctor.verify_wsl_descriptor(desc_file)
    with monkeypatch.context() as mp:
        mp.setattr(shutil, "which", lambda _name: sys.executable)
        mp.setattr(
            subprocess,
            "run",
            lambda *a, **kw: subprocess.CompletedProcess(
                a[0],
                0,
                json.dumps({"status": "pass", "reason": "verified", "verified": 1, "descriptor": descriptor}),
                "",
            ),
        )
        assert doctor.verify_wsl_descriptor(desc_file) == descriptor
    with monkeypatch.context() as mp:
        mp.setattr(shutil, "which", lambda _name: sys.executable)
        mp.setattr(
            subprocess,
            "run",
            lambda *a, **kw: subprocess.CompletedProcess(
                a[0], 0, json.dumps({"status": "pass", "reason": "verified", "verified": 1}), ""
            ),
        )
        with pytest.raises(doctor.Finding, match="invalid WSL host configuration"):
            doctor.verify_wsl_descriptor(desc_file)


def test_doctor_module_cli_subprocess(home: Path) -> None:
    script = Path(__file__).resolve().parents[1] / "scripts/doctor.py"
    proc = subprocess.run(
        [sys.executable, "-IB", str(script), "--agent-dir", str(home), "--json"],
        cwd=Path.cwd(),
        capture_output=True,
        text=True,
        check=False,
    )
    payload = json.loads(proc.stdout)
    rows = {row["name"]: row["status"] for row in payload["checks"]}
    assert rows["stock-pi"] == "pass"
    assert rows["wsl-computer-use"] == "skip"


@pytest.mark.parametrize(
    "payload",
    [
        {},
        {
            "titles": {"enabled": True, "model": "router/cheap"},
            "rules": {"enabled": True},
            "goal": {"enabled": False},
            "loop": {"enabled": True},
            "monitor": {"enabled": True},
            "tasks": {"enabled": True},
            "compaction": {
                "enabled": True,
                "model": "@cheap",
                "idlePrecompactMs": 0,
                "idleThresholdPercent": 72.5,
                "minNetSavingsTokens": 500,
            },
            "ergonomics": {"enabled": True},
            "diff": {"enabled": True},
            "stats": {"enabled": False},
            "mon": {"enabled": False},
            "watchdog": {"enabled": True},
        },
        {"titles": {}, "compaction": {"idleThresholdPercent": 100}},
    ],
)
def test_session_kit_doctor_accepts_valid_configs(home: Path, payload: dict) -> None:
    assert doctor.session_kit(home) == 0
    assert checks(home)["session-kit"] == "skip"
    write(home / "pi-session-kit.json", payload)
    assert doctor.session_kit(home) == 1
    assert checks(home)["session-kit"] == "pass"


@pytest.mark.parametrize(
    ("payload", "reason"),
    [
        ({"titles": "on"}, "invalid session-kit section"),
        ({"watchdog": []}, "invalid session-kit section"),
        ({"diff": {"enabled": "yes"}}, "invalid session-kit enabled flag"),
        ({"titles": {"model": ""}}, "invalid session-kit model"),
        ({"titles": {"model": "no-provider"}}, "invalid session-kit model"),
        ({"titles": {"model": "@bad tier"}}, "invalid session-kit model"),
        ({"compaction": {"model": 123}}, "invalid session-kit model"),
        ({"compaction": {"idlePrecompactMs": -1}}, "invalid session-kit idlePrecompactMs"),
        ({"compaction": {"idlePrecompactMs": True}}, "invalid session-kit idlePrecompactMs"),
        ({"compaction": {"idlePrecompactMs": 1.5}}, "invalid session-kit idlePrecompactMs"),
        ({"compaction": {"idleThresholdPercent": 0}}, "invalid session-kit idleThresholdPercent"),
        ({"compaction": {"idleThresholdPercent": 101}}, "invalid session-kit idleThresholdPercent"),
        ({"compaction": {"idleThresholdPercent": True}}, "invalid session-kit idleThresholdPercent"),
        ({"compaction": {"idleThresholdPercent": "50"}}, "invalid session-kit idleThresholdPercent"),
        ({"compaction": {"minNetSavingsTokens": -5}}, "invalid session-kit minNetSavingsTokens"),
        ({"compaction": {"minNetSavingsTokens": False}}, "invalid session-kit minNetSavingsTokens"),
    ],
)
def test_session_kit_doctor_rejects_invalid_configs(home: Path, payload: dict, reason: str) -> None:
    write(home / "pi-session-kit.json", payload)
    with pytest.raises(doctor.Finding, match=reason):
        doctor.session_kit(home)
    assert checks(home)["session-kit"] == "fail"


@pytest.mark.parametrize("raw", ['{"bad"', '["not-an-object"]'])
def test_session_kit_doctor_rejects_malformed_or_non_object_json(home: Path, raw: str) -> None:
    (home / "pi-session-kit.json").write_text(raw)
    assert checks(home)["session-kit"] == "fail"


CANARY = "canary"
CATALOG_MODEL = {
    "id": "canary-model",
    "name": "canary-model",
    "api": "canary-api",
    "provider": "canary-provider",
    "baseUrl": "https://canary.invalid/v1",
    "reasoning": False,
    "input": ["text"],
    "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
    "contextWindow": 128000,
    "maxTokens": 16384,
    "canaryExtensionKey": "canary-extra",
}
ADVICE = "delete each entry, or change single fields with `modelOverrides`"


def hidden(home: Path, provider: object, *, catalog: object = None) -> doctor.Check:
    """Run the doctor on a synthetic catalog and `models.json` provider, and check nothing leaks."""
    models = [CATALOG_MODEL] if catalog is None else catalog
    write(home / "models-store.json", {"canary-provider": {"models": models, "checkedAt": 1}})
    write(home / "models.json", {"providers": {"canary-provider": provider}})
    return hidden_row(home)


def hidden_row(home: Path) -> doctor.Check:
    """Run the doctor on what `home` holds and return the `hidden-models` row."""
    rows = doctor.run_doctor(home, strict=True)
    assert CANARY not in repr(rows)
    return next(row for row in rows if row.name == "hidden-models")


@pytest.mark.parametrize(
    ("catalog", "entry", "fields"),
    [
        ({}, {}, "none"),
        ({"name": "canary display"}, {}, "name"),
        ({"contextWindow": 256000}, {}, "contextWindow"),
        ({"maxTokens": 9}, {}, "maxTokens"),
        ({}, {"cost": {"input": 7, "output": 0, "cacheRead": 0, "cacheWrite": 0}}, "cost"),
        ({"reasoning": True, "input": ["text", "image"]}, {}, "reasoning, input"),
        ({"thinkingLevelMap": {"off": "canary"}}, {}, "thinkingLevelMap"),
        (
            {"inputLimits": {"maxImages": 1}, "promptCache": {"short": 1}},
            {},
            "inputLimits, promptCache",
        ),
        (
            {"samplingParams": {"canary": 1}, "samplingParamsByThinkingLevel": {"low": {"canary": 1}}},
            {},
            "samplingParams, samplingParamsByThinkingLevel",
        ),
        ({"headers": {"canary": "canary"}, "compat": {"canary": True}}, {}, "headers, compat"),
        ({}, {"api": "canary-other", "baseUrl": "https://canary.invalid/other"}, "api, baseUrl"),
        ({"compat": {}, "reasoning": None, "headers": {}}, {}, "none"),
    ],
)
def test_hidden_model_names_the_fields_that_differ(
    home: Path, catalog: dict, entry: dict, fields: str
) -> None:
    row = hidden(home, {"models": [{"id": "canary-model", **entry}]}, catalog=[CATALOG_MODEL | catalog])
    assert (row.status, row.verified) == ("warn", 1)
    assert row.reason.startswith("models.json entries replacing a model in Pi's catalog: 1; ")
    assert f"fields that differ now: {fields};" in row.reason
    assert ADVICE in row.reason


def test_hidden_models_counts_every_entry_and_joins_their_fields(home: Path) -> None:
    second = CATALOG_MODEL | {"id": "canary-second", "name": "canary-second", "maxTokens": 9}
    entries = [{"id": "canary-model", "contextWindow": 5}, {"id": "canary-second"}, {"id": "canary-own"}]
    row = hidden(home, {"models": entries}, catalog=[CATALOG_MODEL, second])
    assert (row.status, row.verified) == ("warn", 3)
    assert "catalog: 2; fields that differ now: contextWindow, maxTokens;" in row.reason
    assert doctor.main(["--agent-dir", str(home)]) == 0


@pytest.mark.parametrize(
    ("provider", "catalog", "fields"),
    [
        # Provider settings reach the catalog model too, so only what the entry changes differs.
        (
            {"baseUrl": "https://canary.invalid/proxy", "compat": {"canary": 1}, "models": [{}]},
            {},
            "none",
        ),
        ({"api": "canary-other", "models": [{}]}, {}, "api"),
        (
            {"oauth": "radius", "baseUrl": "https://canary.invalid/gateway", "models": [{}]},
            {},
            "baseUrl",
        ),
        # Header names ignore case, and provider headers reach both models.
        (
            {"headers": {"X-Canary": "1"}, "models": [{"headers": {"x-canary": "1"}}]},
            {},
            "none",
        ),
        # A catalog header beats the provider's, which is all an entry keeps.
        ({"headers": {"x-canary": "2"}, "models": [{}]}, {"headers": {"X-Canary": "1"}}, "headers"),
        # The last definition of an ID wins.
        ({"models": [{}, {"contextWindow": 256000}]}, {"contextWindow": 256000}, "none"),
        # Pi merges one level of `compat`, except for a few routing and template keys.
        (
            {"models": [{}], "modelOverrides": {"canary-model": {"compat": {"canary": {"a": 1}}}}},
            {"compat": {"canary": {"b": 2}}},
            "none",
        ),
        (
            {"models": [{}], "modelOverrides": {"canary-model": {"compat": {"chatTemplateArgs": {"a": 1}}}}},
            {"compat": {"chatTemplateArgs": {"b": 2}}},
            "compat",
        ),
        # `modelOverrides` also applies on top of an entry.
        (
            {"models": [{}], "modelOverrides": {"canary-model": {"contextWindow": 5}}},
            {"contextWindow": 256000},
            "none",
        ),
        (
            {"models": [{}], "modelOverrides": {"canary-model": {"cost": {"input": 3}}}},
            {"cost": {"input": 1, "output": 2, "cacheRead": 0, "cacheWrite": 0}},
            "cost",
        ),
        (
            {
                "models": [{"headers": {"canary": "entry"}}],
                "modelOverrides": {"canary-model": {"headers": {"canary": "override"}}},
            },
            {},
            "headers",
        ),
        (
            {
                "models": [{}],
                "modelOverrides": {"canary-model": {"compat": {"chatTemplateKwargs": {"canary": 1}}}},
            },
            {"compat": {"chatTemplateKwargs": {"canary": 2}}},
            "none",
        ),
    ],
)
def test_hidden_model_compares_what_pi_would_use(
    home: Path, provider: dict, catalog: dict, fields: str
) -> None:
    provider = provider | {"models": [{"id": "canary-model", **model} for model in provider["models"]]}
    row = hidden(home, provider, catalog=[CATALOG_MODEL | catalog])
    assert f"fields that differ now: {fields};" in row.reason


def test_hidden_models_reads_models_json_like_pi(home: Path) -> None:
    write(home / "models-store.json", {"canary-provider": {"models": [CATALOG_MODEL]}})
    (home / "models.json").write_text(
        '\ufeff// canary comment\n{"providers": {"canary-provider": {"baseUrl": "https://canary.invalid/v1",'
        '\n  "models": [{"id": "canary-model",},], // canary\n},},}\n'
    )
    assert "catalog: 1; fields that differ now: none;" in hidden_row(home).reason


@pytest.mark.parametrize(
    "provider",
    [
        {"models": [{"id": "canary-unknown"}]},
        {"modelOverrides": {"canary-model": {"contextWindow": 5}}},
        {"baseUrl": "https://canary.invalid/proxy"},
    ],
)
def test_hidden_models_allows_entries_that_hide_nothing(home: Path, provider: dict) -> None:
    assert hidden(home, provider).status in ("pass", "skip")


def test_hidden_models_ignores_a_broken_catalog_without_entries(home: Path) -> None:
    write(home / "models.json", {"providers": {"canary-provider": {"baseUrl": "https://canary.invalid"}}})
    (home / "models-store.json").write_text('{"canary":')
    assert hidden_row(home).status == "skip"


def test_hidden_models_scans_an_unterminated_string_once(home: Path) -> None:
    write(home / "models-store.json", {})
    (home / "models.json").write_text('{"' + '\\"' * 500_000)
    start = time.monotonic()
    assert hidden_row(home).reason.startswith("could not compare")
    assert time.monotonic() - start < 10


def test_hidden_models_needs_both_files(home: Path) -> None:
    assert hidden_row(home).status == "skip"
    write(home / "models.json", {"providers": {"canary-other": {"models": [{"id": "canary-model"}]}}})
    assert hidden_row(home).status == "skip"
    write(home / "models-store.json", {"canary-provider": {"models": [CATALOG_MODEL]}})
    row = hidden_row(home)
    assert (row.status, row.verified) == ("skip", 0)
    (home / "models.json").unlink()
    assert hidden_row(home).status == "skip"


@pytest.mark.parametrize(
    "store",
    [
        {"canary-provider": "canary"},
        {"canary-provider": {"models": "canary"}},
        {"canary-provider": {"models": ["canary", None, {}, {"id": ["canary"]}]}},
        {"canary-provider": {"models": [CATALOG_MODEL | {"type": "image"}]}},
    ],
)
def test_hidden_models_skips_unusable_catalog_entries(home: Path, store: dict) -> None:
    write(home / "models-store.json", store)
    write(home / "models.json", {"providers": {"canary-provider": {"models": [{"id": "canary-model"}]}}})
    assert hidden_row(home).status == ("pass" if isinstance(store["canary-provider"], dict) else "skip")


@pytest.mark.parametrize(
    ("name", "content"),
    [
        ("models.json", '{"canary":'),
        ("models.json", '["canary"]'),
        ("models.json", "{}"),
        ("models.json", '{"providers": ["canary"]}'),
        ("models.json", '{"providers": {"canary-provider": "canary"}}'),
        ("models.json", '{"providers": {"canary-provider": {"models": 7}}}'),
        ("models.json", '{"providers": {"canary-provider": {"models": ["canary"]}}}'),
        ("models.json", '{"providers": {"canary-provider": {"models": [{"id": ["canary"]}]}}}'),
        ("models.json", '{"providers": {"canary-provider": {"models": [{"id": 7}]}}}'),
        (
            "models.json",
            '{"providers": {"canary-provider": {"models": [{"id": "canary-model"}], "modelOverrides": []}}}',
        ),
        (
            "models.json",
            '{"providers": {"canary-provider": {"models": [{"id": "canary-model", "headers": 7}]}}}',
        ),
        ("models.json", " " * (1024 * 1024 + 1)),
        ("models-store.json", '{"canary":'),
        ("models-store.json", '["canary"]'),
        ("models-store.json", "[" * 100_000),
        ("models-store.json", " " * (16 * 1024 * 1024 + 1)),
    ],
)
def test_hidden_models_warns_when_it_cannot_compare(home: Path, name: str, content: str) -> None:
    write(home / "models-store.json", {"canary-provider": {"models": [CATALOG_MODEL]}})
    write(home / "models.json", {"providers": {"canary-provider": {"models": [{"id": "canary-model"}]}}})
    (home / name).write_text(content)
    row = hidden_row(home)
    assert (row.status, row.verified) == ("warn", 0)
    assert row.reason == "could not compare models.json with Pi's catalog: unreadable or malformed input"


def test_hidden_models_reads_a_catalog_larger_than_one_mebibyte(home: Path) -> None:
    large = [CATALOG_MODEL | {"id": f"canary-{index}"} for index in range(5000)]
    row = hidden(home, {"models": [{"id": "canary-4999"}]}, catalog=large)
    assert (home / "models-store.json").stat().st_size > 1024 * 1024
    assert (row.status, row.verified) == ("warn", 1)


BUILTIN = CATALOG_MODEL | {"provider": "canary-builtin", "contextWindow": 9}
SAVED = CATALOG_MODEL | {"provider": "canary-builtin"}


@pytest.mark.parametrize(
    ("saved", "modified", "fields"),
    [
        # Newer than the bundled data (2026-01-01): the saved model wins.
        ([SAVED], 1_800_000_000_000, "none"),
        # Pi drops a saved model that names another provider.
        ([CATALOG_MODEL], 1_800_000_000_000, "contextWindow"),
        ([], 1_800_000_000_000, "contextWindow"),
        # Older, or never stamped: Pi ignores the saved catalog.
        ([SAVED], 1_700_000_000_000, "contextWindow"),
        ([SAVED], 0, "contextWindow"),
        ([SAVED], None, "contextWindow"),
        ([SAVED], "canary", "contextWindow"),
    ],
)
def test_hidden_models_follows_pi_for_a_saved_builtin_catalog(
    home: Path, saved: list, modified: object, fields: str
) -> None:
    write(AI_DATA / "canary-builtin.json", {"canary-api": {"chat:canary-model": BUILTIN}})
    write(home / "models-store.json", {"canary-builtin": {"models": saved, "lastModified": modified}})
    write(home / "models.json", {"providers": {"canary-builtin": {"models": [{"id": "canary-model"}]}}})
    assert f"fields that differ now: {fields};" in hidden_row(home).reason


def test_hidden_models_ignores_a_model_only_an_outdated_catalog_has(home: Path) -> None:
    write(AI_DATA / "canary-builtin.json", {})
    write(home / "models-store.json", {"canary-builtin": {"models": [SAVED], "lastModified": 0}})
    write(home / "models.json", {"providers": {"canary-builtin": {"models": [{"id": "canary-model"}]}}})
    assert hidden_row(home).status == "pass"


@pytest.mark.parametrize(
    ("name", "extra"),
    [("openrouter", {}), ("canary-builtin", {"oauth": "radius", "baseUrl": "https://canary.invalid/v1"})],
)
def test_hidden_models_trusts_a_personal_catalog_of_any_age(home: Path, name: str, extra: dict) -> None:
    write(AI_DATA / f"{name}.json", {})
    write(home / "models-store.json", {name: {"models": [CATALOG_MODEL | {"provider": name}]}})
    write(home / "models.json", {"providers": {name: extra | {"models": [{"id": "canary-model"}]}}})
    assert "catalog: 1;" in hidden_row(home).reason


def test_hidden_models_uses_bundled_openrouter_models_when_the_saved_list_is_empty(home: Path) -> None:
    write(AI_DATA / "openrouter.json", {"canary-api": {"chat:canary-model": BUILTIN}})
    write(home / "models-store.json", {"openrouter": {"models": []}})
    write(home / "models.json", {"providers": {"openrouter": {"models": [{"id": "canary-model"}]}}})
    assert "catalog: 1;" in hidden_row(home).reason


def test_hidden_models_reads_each_catalog_once(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    calls = []
    real = doctor.provider_catalog
    monkeypatch.setattr(doctor, "provider_catalog", lambda *args: calls.append(args) or real(*args))
    hidden(home, {"models": [{"id": "canary-model"}, {"id": "canary-second"}]})
    assert len(calls) == 1


@pytest.mark.skipif(os.geteuid() == 0, reason="root can search any directory")
def test_hidden_models_warns_on_a_file_it_may_not_reach(home: Path) -> None:
    locked = home / "canary-locked"
    write(locked / "models.json", {})
    (home / "models.json").symlink_to(locked / "models.json")
    locked.chmod(0)
    try:
        row = hidden_row(home)
    finally:
        locked.chmod(0o700)
    assert (row.status, row.reason.startswith("could not compare")) == ("warn", True)


def test_hidden_models_warns_without_the_bundled_data_manifest(home: Path) -> None:
    (AI_DATA / ".manifest.json").unlink()
    assert hidden(home, {"models": [{"id": "canary-model"}]}).reason.startswith("could not compare")


def test_hidden_models_reads_the_installed_bundled_catalog(monkeypatch: pytest.MonkeyPatch) -> None:
    root = Path(__file__).resolve().parents[1]
    if not (root / AI_DATA).is_dir():
        pytest.skip("requires installed node_modules")
    monkeypatch.chdir(root)
    bundled = json.loads((AI_DATA / "openai.json").read_text())
    model = next(m for group in bundled.values() for key, m in group.items() if key.startswith("chat:"))
    assert doctor.provider_catalog({"models": []}, "openai", None)[model["id"]] == model


def test_hidden_model_fields_match_the_installed_pi() -> None:
    """Compose a synthetic provider with and without an entry in Pi itself, so drift fails here."""
    root = Path(__file__).resolve().parents[1]
    composer = root / AGENT / "dist/core/provider-composer.js"
    node = shutil.which("node")
    if node is None or not composer.is_file():
        pytest.skip("requires node and installed node_modules")
    listed = CATALOG_MODEL | {
        "name": "canary display",
        "reasoning": True,
        "thinkingLevelMap": {"off": None, "low": "low"},
        "input": ["text", "image"],
        "inputLimits": {"maxRequestBytes": 1, "images": {"maxPerRequest": 1, "resize": {"maxWidth": 1}}},
        "cost": {"input": 1, "output": 2, "cacheRead": 3, "cacheWrite": 4},
        "promptCache": {"short": 1},
        "contextWindow": 9,
        "maxTokens": 9,
        "samplingParams": {"a": 1},
        "samplingParamsByThinkingLevel": {"low": {"a": 1}},
        "compat": {"chatTemplateKwargs": {"a": 1}, "nested": {"a": 1}},
    }
    override = {
        "thinkingLevelMap": {"low": "high"},
        "inputLimits": {"images": {"resize": {"maxHeight": 2}}},
        "cost": {"input": 7},
        "promptCache": {"long": 2},
        "samplingParams": {"b": 2},
        "samplingParamsByThinkingLevel": {"low": {"b": 2}},
        "compat": {"chatTemplateKwargs": {"b": 2}, "nested": {"b": 2}},
    }
    cfg = {"compat": {"canary": True}, "modelOverrides": {"canary-model": override}}
    entry = {"id": "canary-model"}
    script = textwrap.dedent("""
        const [composer, listed, cfgs] = process.argv.slice(1);
        const { composeModelProvider } = await import(composer);
        const base = { id: "p", auth: { apiKey: {} }, getModels: () => [JSON.parse(listed)] };
        const models = JSON.parse(cfgs).map(
          (cfg) => composeModelProvider("p", base, { getProvider: () => cfg }).getModels()[0],
        );
        // Keep unset fields, so that a field Pi adds is noticed.
        console.log(JSON.stringify(models, (_, value) => (value === undefined ? null : value)));
    """)
    cfgs = [cfg, cfg | {"models": [entry]}]
    process = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            script,
            composer.as_uri(),
            json.dumps(listed),
            json.dumps(cfgs),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert process.returncode == 0, process.stderr
    kept, replaced = json.loads(process.stdout)
    assert set(replaced) <= set(doctor.MODEL_FIELDS) | {"id", "provider"}
    changed = {f for f in doctor.MODEL_FIELDS if kept.get(f) != replaced.get(f)}
    assert doctor.differing_fields(entry, cfg, listed, override) == changed
    assert changed >= {"name", "inputLimits", "cost", "compat"}
