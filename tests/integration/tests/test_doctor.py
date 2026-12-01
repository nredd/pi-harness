"""Tests for `pi_release.doctor` read-only harness health checks.

References:
- https://github.com/nredd/pi-harness/issues/1505
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from pi_release.doctor import (
    check_model_tiers,
    check_owned_integrity,
    check_router_startup,
    check_settings_keys,
    main,
    run_doctor,
)

from tests.test_stack_cli import INTEGRITY_A, INTEGRITY_B, make_snapshot_bytes, write_pin

if TYPE_CHECKING:
    from pathlib import Path

    import pytest


def write_json(path: Path, data: Any) -> Path:
    """Write formatted JSON to `path`, creating parent directories."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return path


def install_router(agent_dir: Path) -> None:
    """Create a minimal installed `@nredd/pi-subscription-router` manifest."""
    write_json(
        agent_dir / "npm" / "node_modules" / "@nredd" / "pi-subscription-router" / "package.json",
        {"name": "@nredd/pi-subscription-router", "version": "1.0.0"},
    )


def test_check_settings_keys_branches(tmp_path: Path) -> None:
    """Cover skip, unreadable, non-object, empty-properties, unknown-keys, and pass."""
    assert check_settings_keys({}, None).status == "skip"

    assert check_settings_keys({}, tmp_path / "missing.json").status == "fail"

    list_schema = write_json(tmp_path / "list.json", [])
    assert check_settings_keys({}, list_schema).status == "fail"

    empty_schema = write_json(tmp_path / "empty.json", {"properties": {}})
    assert check_settings_keys({}, empty_schema).status == "fail"

    schema = write_json(tmp_path / "schema.json", {"properties": {"packages": {}, "quietStartup": {}}})
    bad = check_settings_keys({"packages": [], "bogus": True}, schema)
    assert bad.status == "fail"
    assert "bogus" in bad.reason

    assert check_settings_keys({"packages": [], "quietStartup": "header"}, schema).status == "pass"


def test_check_owned_integrity_branches(tmp_path: Path) -> None:
    """Cover skip, bad packages, no owned, missing/bad lockfile, mismatches, unavailable, pass."""
    summary = {
        "owned_packages": [
            {"package": "@nredd/pi-subagents@0.22.0-nredd.10", "integrity": INTEGRITY_A},
            {"package": "@nredd/pi-preset@1.0.0", "integrity": INTEGRITY_B},
        ]
    }
    assert check_owned_integrity(tmp_path, {}, None).status == "skip"
    assert check_owned_integrity(tmp_path, {"packages": "nope"}, summary).status == "fail"
    assert check_owned_integrity(tmp_path, {"packages": ["npm:other@1.0.0", 123]}, summary).status == "warn"

    settings = {
        "packages": [
            "npm:@nredd/pi-subagents@0.22.0-nredd.10",
            {"source": "npm:@nredd/pi-preset@1.0.0"},
        ]
    }
    assert check_owned_integrity(tmp_path, settings, summary).status == "warn"

    lock_path = tmp_path / "npm" / "node_modules" / ".package-lock.json"
    lock_path.parent.mkdir(parents=True)
    lock_path.write_text("{bad json", encoding="utf-8")
    assert check_owned_integrity(tmp_path, settings, summary).status == "fail"

    write_json(lock_path, {"packages": "not-a-dict"})
    assert check_owned_integrity(tmp_path, settings, summary).status == "fail"

    # Selected owned package absent from snapshot evidence.
    write_json(lock_path, {"packages": {}})
    unknown_pkg = {"packages": ["npm:@nredd/pi-unknown@1.0.0"]}
    assert check_owned_integrity(tmp_path, unknown_pkg, summary).status == "fail"

    # Package not installed in lockfile.
    assert check_owned_integrity(tmp_path, settings, summary).status == "fail"

    # Version mismatch.
    write_json(
        lock_path,
        {"packages": {"node_modules/@nredd/pi-subagents": {"version": "0.1.0", "integrity": INTEGRITY_A}}},
    )
    assert check_owned_integrity(tmp_path, settings, summary).status == "fail"

    # Integrity mismatch.
    write_json(
        lock_path,
        {
            "packages": {
                "node_modules/@nredd/pi-subagents": {"version": "0.22.0-nredd.10", "integrity": INTEGRITY_B},
            }
        },
    )
    assert check_owned_integrity(tmp_path, settings, summary).status == "fail"

    # Missing integrity string yields warn.
    write_json(
        lock_path,
        {
            "packages": {
                "node_modules/@nredd/pi-subagents": {"version": "0.22.0-nredd.10"},
                "node_modules/@nredd/pi-preset": {"version": "1.0.0", "integrity": INTEGRITY_B},
            }
        },
    )
    warn = check_owned_integrity(tmp_path, settings, summary)
    assert warn.status == "warn"
    assert "1 of 2" in warn.reason

    # Full match passes.
    write_json(
        lock_path,
        {
            "packages": {
                "node_modules/@nredd/pi-subagents": {"version": "0.22.0-nredd.10", "integrity": INTEGRITY_A},
                "node_modules/@nredd/pi-preset": {"version": "1.0.0", "integrity": INTEGRITY_B},
            }
        },
    )
    assert check_owned_integrity(tmp_path, settings, summary).status == "pass"


def test_check_router_startup_branches(tmp_path: Path) -> None:
    """Cover skip, bad defaultModel, router uninstalled, enabledModels checks, and pass."""
    assert check_router_startup(tmp_path, {"defaultProvider": "anthropic"}).status == "skip"
    assert check_router_startup(tmp_path, {"defaultProvider": "router", "defaultModel": ""}).status == "fail"

    base_settings: dict[str, Any] = {
        "defaultProvider": "router",
        "defaultModel": "default",
        "packages": "not-a-list",
    }
    assert check_router_startup(tmp_path, base_settings).status == "fail"

    base_settings["packages"] = ["npm:@nredd/pi-subscription-router@1.0.0"]
    assert check_router_startup(tmp_path, base_settings).status == "fail"

    install_router(tmp_path)
    # Missing subscription-router.json fails even without subagents.json.
    assert check_router_startup(tmp_path, base_settings).status == "fail"

    # Unknown startup profile fails.
    write_json(
        tmp_path / "subscription-router.json",
        {"profiles": {"other": {"chain": [{"model": "anthropic/claude"}]}}},
    )
    assert check_router_startup(tmp_path, base_settings).status == "fail"

    write_json(
        tmp_path / "subscription-router.json",
        {"profiles": {"default": {"chain": [{"model": "anthropic/claude"}]}}},
    )
    assert check_router_startup(tmp_path, base_settings).status == "pass"

    assert check_router_startup(tmp_path, {**base_settings, "enabledModels": "bad"}).status == "fail"
    assert (
        check_router_startup(tmp_path, {**base_settings, "enabledModels": ["anthropic/claude"]}).status
        == "fail"
    )
    assert (
        check_router_startup(
            tmp_path,
            {**base_settings, "enabledModels": ["router/default", "anthropic/claude", "router/fast"]},
        ).status
        == "fail"
    )
    assert (
        check_router_startup(
            tmp_path,
            {**base_settings, "enabledModels": ["router/default", "router/fast", "anthropic/claude"]},
        ).status
        == "pass"
    )
    assert (
        check_router_startup(
            tmp_path,
            {**base_settings, "enabledModels": ["router/default"]},
        ).status
        == "pass"
    )


def test_check_model_tiers_and_router_profile_validation(tmp_path: Path) -> None:
    """Cover subagents tiers, frontmatter refs, overlays, static warn, and every router profile check."""
    settings: dict[str, Any] = {"packages": ["npm:@nredd/pi-subscription-router@1.0.0"]}
    assert check_model_tiers(tmp_path, settings).status == "skip"

    # Absent `subagents.json` still validates `agents/*.md` (BOM, CRLF, decode errors) and overlays.
    agents_dir = tmp_path / "agents"
    agents_dir.mkdir()
    (agents_dir / "bom.md").write_bytes(b"\xef\xbb\xbf---\r\nmodel: '@review'\r\n---\r\nbody\r\n")
    bom_unmapped = check_model_tiers(tmp_path, settings)
    assert bom_unmapped.status == "fail"
    assert "'@review'" in bom_unmapped.reason

    overlay_only = write_json(
        tmp_path / "overlay-only.json",
        {"subagents": {"modelTiers": {"review": ["openai/gpt-5"]}}},
    )
    assert check_model_tiers(tmp_path, settings, overlay_only).status == "warn"

    (agents_dir / "broken.md").write_bytes(b"\xff\xfe")
    broken_res = check_model_tiers(tmp_path, settings)
    assert broken_res.status == "fail"
    assert "cannot read agent file" in broken_res.reason
    (agents_dir / "broken.md").unlink()
    (agents_dir / "bom.md").unlink()

    subagents_path = tmp_path / "subagents.json"
    subagents_path.write_text("{bad", encoding="utf-8")
    assert check_model_tiers(tmp_path, settings).status == "fail"

    write_json(subagents_path, {"modelTiers": "bad"})
    assert check_model_tiers(tmp_path, settings).status == "fail"

    # Overlay with non-dict `subagents` fails; missing overlay file is ignored; valid overlay merges.
    write_json(subagents_path, {"modelTiers": {}, "agentModels": {"*": "@fast"}})
    bad_overlay = write_json(tmp_path / "bad-overlay.json", {"subagents": []})
    assert check_model_tiers(tmp_path, settings, bad_overlay).status == "fail"
    assert check_model_tiers(tmp_path, settings, tmp_path / "nonexistent-overlay.json").status == "fail"

    # Frontmatter `@tier` detection (plus non-frontmatter and non-`@` md files).
    (agents_dir / "plain.md").write_text("no frontmatter here\n", encoding="utf-8")
    (agents_dir / "literal.md").write_text("---\nmodel: anthropic/claude\n---\nbody\n", encoding="utf-8")
    (agents_dir / "tiered.md").write_text("---\nmodel: '@review'\n---\nbody\n", encoding="utf-8")

    # Static tier passes with warning when all requested tiers are mapped.
    valid_overlay = write_json(
        tmp_path / "overlay.json",
        {"subagents": {"modelTiers": {"fast": ["anthropic/haiku"], "review": ["openai/gpt-5"]}}},
    )
    assert check_model_tiers(tmp_path, settings, valid_overlay).status == "warn"

    # Invalid tier name / member shape.
    write_json(subagents_path, {"modelTiers": {"BAD!": ["anthropic/haiku"]}, "agentModels": {}})
    (agents_dir / "tiered.md").unlink()
    assert check_model_tiers(tmp_path, settings).status == "fail"

    # Mixed router + static members fails.
    write_json(
        subagents_path,
        {"modelTiers": {"default": ["router/main", "anthropic/sonnet"]}, "agentModels": {}},
    )
    assert check_model_tiers(tmp_path, settings).status == "fail"

    # Routed tier without installed router fails.
    write_json(
        subagents_path,
        {"modelTiers": {"default": ["router/main"], "fast": ["router/fast"]}, "agentModels": {}},
    )
    assert check_model_tiers(tmp_path, settings).status == "fail"

    # Install router; missing subscription-router.json fails.
    install_router(tmp_path)
    assert check_model_tiers(tmp_path, settings).status == "fail"

    # Exercise every invalid router profile branch.
    invalid_configs: list[dict[str, Any]] = [
        {"profiles": "not-a-dict"},
        {"profiles": {"BAD!": {"chain": [{"model": "a/b"}]}}},
        {"profiles": {"main": "not-a-dict"}},
        {"profiles": {"main": {"name": 123, "chain": [{"model": "a/b"}]}}},
        {"profiles": {"main": {"chain": []}}},
        {"profiles": {"main": {"chain": ["not-a-dict"]}}},
        {"profiles": {"main": {"chain": [{"model": "router/loop"}]}}},
        {"profiles": {"main": {"chain": [{"model": "a/b"}, {"model": "a/b"}]}}},
        {"profiles": {"main": {"chain": [{"model": "a/b", "thinking": "bogus"}]}}},
        {"profiles": {"main": {"chain": [{"model": "a/b"}], "strategy": "bogus"}}},
        {"profiles": {"main": {"chain": [{"model": "a/b"}], "exhaustionPolicy": "bogus"}}},
        {"profiles": {"main": {"chain": [{"model": "a/b"}], "maxWaitMinutes": True}}},
        {"profiles": {"main": {"chain": [{"model": "a/b"}], "maxWaitMinutes": 0}}},
        {
            "profiles": {
                "main": {
                    "chain": [{"model": "a/b"}],
                    "strategy": "ordered",
                    "policy": {"version": 1, "kind": "strict-priority"},
                }
            }
        },
        {
            "profiles": {
                "main": {
                    "chain": [{"model": "a/b"}],
                    "policy": {"version": 1, "kind": "strict-priority"},
                    "policyByCaller": {},
                }
            }
        },
        {"profiles": {"main": {"chain": [{"model": "a/b"}], "policy": "bad"}}},
        {
            "profiles": {
                "main": {"chain": [{"model": "a/b"}], "policy": {"version": 2, "kind": "strict-priority"}}
            }
        },
        {"profiles": {"main": {"chain": [{"model": "a/b"}], "policy": {"version": 1, "kind": "unknown"}}}},
        {"profiles": {"main": {"chain": [{"model": "a/b"}]}}, "providers": "not-a-dict"},
        {"profiles": {"main": {"chain": [{"model": "a/b"}]}}, "providers": {"bad/id": {}}},
        {"profiles": {"main": {"chain": [{"model": "a/b"}]}}, "providers": {"anthropic": {"unknownKey": 1}}},
    ]
    for bad_cfg in invalid_configs:
        write_json(tmp_path / "subscription-router.json", bad_cfg)
        assert check_model_tiers(tmp_path, settings).status == "fail"

    # Unknown referenced profile fails.
    write_json(
        tmp_path / "subscription-router.json",
        {
            "profiles": {
                "main": {"name": "Main", "chain": [{"model": "anthropic/sonnet", "thinking": "high"}]}
            }
        },
    )
    unknown_res = check_model_tiers(tmp_path, settings)
    assert unknown_res.status == "fail"
    assert "unknown profile 'fast'" in unknown_res.reason

    # All routed tiers valid (including policy v1 and providers) -> pass.
    write_json(
        tmp_path / "subscription-router.json",
        {
            "providers": {"anthropic": {"quotaGroup": "claude"}},
            "profiles": {
                "main": {
                    "name": "Main",
                    "chain": [{"model": "anthropic/sonnet", "thinking": "high"}],
                    "policy": {"version": 1, "kind": "strict-priority"},
                    "exhaustionPolicy": "wait",
                    "maxWaitMinutes": 5,
                },
                "fast": {
                    "chain": [{"model": "anthropic/haiku"}],
                    "strategy": "balanced",
                    "exhaustionPolicy": "fail",
                },
            },
        },
    )
    assert check_model_tiers(tmp_path, settings).status == "pass"


def test_run_doctor_and_main_cli(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """Exercise `run_doctor` and `main` with text/JSON output, pin failures, and env defaults."""
    # Missing settings.json returns single fail check and exit code 1.
    assert main(["--agent-dir", str(tmp_path)]) == 1
    assert "FAIL  settings:" in capsys.readouterr().out

    # Valid settings + cached pin + schema -> exit code 0 in both text and JSON modes.
    raw, pin = make_snapshot_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    (cache_dir / f"{pin.snapshot_sha256}.json").write_bytes(raw)
    env = {"PI_STACK_CACHE": str(cache_dir), "PI_CODING_AGENT_DIR": str(tmp_path / "agent")}

    agent_dir = tmp_path / "agent"
    write_json(agent_dir / "settings.json", {"packages": ["npm:@nredd/pi-subagents@0.22.0-nredd.10"]})
    write_json(
        agent_dir / "npm" / "node_modules" / ".package-lock.json",
        {
            "packages": {
                "node_modules/@nredd/pi-subagents": {"version": "0.22.0-nredd.10", "integrity": INTEGRITY_A}
            }
        },
    )
    schema = write_json(tmp_path / "schema.json", {"properties": {"packages": {}}})

    assert main(["--agent-dir", str(agent_dir)], env) == 0
    assert "SKIP  owned-integrity:" in capsys.readouterr().out

    assert main(["--pin", str(pin_path), "--schema", str(schema), "--json"], env) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["ok"] is True
    assert {item["name"]: item["status"] for item in report["checks"]} == {
        "settings-keys": "pass",
        "owned-integrity": "pass",
        "router-startup": "skip",
        "model-tiers": "skip",
    }

    # Uncached pin surfaces `stack-pin` failure and skips `owned-integrity`.
    missing_cache_env = {"PI_STACK_CACHE": str(tmp_path / "empty-cache"), "HOME": str(tmp_path / "home")}
    (tmp_path / "home" / ".pi" / "agent").mkdir(parents=True)
    write_json(tmp_path / "home" / ".pi" / "agent" / "settings.json", {"packages": []})
    results = run_doctor(tmp_path / "home" / ".pi" / "agent", pin_path=pin_path, env=missing_cache_env)
    assert results[0].name == "stack-pin"
    assert results[0].status == "fail"
    assert main(["--pin", str(pin_path)], missing_cache_env) == 1
    assert "FAIL  stack-pin:" in capsys.readouterr().out
