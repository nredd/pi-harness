"""Tests for `pi_release.doctor` read-only harness health checks.

References:
- https://github.com/nredd/pi-harness/issues/1505
- https://github.com/nredd/pi-harness/issues/1519
"""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
import textwrap
import zlib
from pathlib import Path
from typing import Any

import pytest
from pi_release import doctor, stack_cli
from pi_release.doctor import (
    check_model_tiers,
    check_owned_integrity,
    check_router_startup,
    check_settings_keys,
    main,
    npm_root,
    run_doctor,
)
from pi_release.local_source import normalize_local_source
from pi_release.managed_settings import render_managed_settings
from pi_release.promotion import OwnedPackageEvidence
from pi_release.runtime_lock import sri
from pi_release.stack import Stack

from tests.stack_fixtures import INTEGRITY_A, INTEGRITY_B, make_snapshot_bytes, write_pin
from tests.test_enterprise_local import CASES, materialize


def write_json(path: Path, data: Any) -> Path:
    """Write formatted JSON to `path`, creating parent directories."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    path.chmod(0o600)
    return path


def install_router(agent_dir: Path) -> None:
    """Create a minimal installed `@nredd/pi-subscription-router` manifest."""
    write_json(
        npm_root(agent_dir) / "@nredd" / "pi-subscription-router" / "package.json",
        {"name": "@nredd/pi-subscription-router", "version": "1.0.0"},
    )


def test_model_tiers_reports_inaccessible_agents_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Report a failed directory probe without propagating its path."""
    (tmp_path / "agents").mkdir()
    original = Path.iterdir

    def iterdir(path: Path) -> Any:
        """Inject a directory-read permission error."""
        if path == tmp_path / "agents":
            raise PermissionError("private path")
        return original(path)

    monkeypatch.setattr(Path, "iterdir", iterdir)
    row = check_model_tiers(tmp_path, {})
    assert row.status == "fail"
    assert row.reason == "filesystem or URL unavailable"


def test_subagents_probe_errors(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Handle a non-directory parent and inaccessible lstat after a failed stat."""
    parent = tmp_path / "file"
    parent.write_text("", encoding="utf-8")
    assert not doctor._has_subagents(parent)
    original = Path.lstat

    def lstat(path: Path) -> os.stat_result:
        """Inject an inaccessible directory entry."""
        if path == tmp_path / "subagents.json":
            raise PermissionError("private")
        return original(path)

    monkeypatch.setattr(Path, "lstat", lstat)
    with pytest.raises(doctor._Finding, match=r"^filesystem or URL unavailable$"):
        doctor._has_subagents(tmp_path)


@pytest.mark.parametrize("agent_file", [False, True])
def test_doctor_fifo_input_fails_without_blocking(tmp_path: Path, agent_file: bool) -> None:
    """FIFO settings and agent files fail promptly instead of hanging doctor."""
    if agent_file:
        write_json(tmp_path / "settings.json", {})
        fifo = tmp_path / "agents" / "worker.md"
        fifo.parent.mkdir()
    else:
        fifo = tmp_path / "settings.json"
    os.mkfifo(fifo)
    with pytest.raises(doctor._Finding, match=r"^filesystem or URL unavailable$"):
        doctor._read_regular_text(fifo)
    script = "from pi_release.doctor import main; import sys; raise SystemExit(main(sys.argv[1:], {}))"
    proc = subprocess.run(
        [sys.executable, "-c", script, "--agent-dir", str(tmp_path), "--json"],
        capture_output=True,
        text=True,
        timeout=3,
        check=False,
    )
    assert proc.returncode == 1
    assert "filesystem or URL unavailable" in proc.stdout
    assert proc.stderr == ""


def test_dangling_owned_lockfile_is_not_absent(tmp_path: Path) -> None:
    """A dangling lockfile cannot turn failed integrity evidence into an absence warning."""
    lock = npm_root(tmp_path) / ".package-lock.json"
    lock.parent.mkdir(parents=True)
    lock.symlink_to(lock.parent / "missing")
    package = "@nredd/pi-preset@1.0.0"
    evidence = [OwnedPackageEvidence.model_construct(package=package, integrity="fixture")]
    row = check_owned_integrity(tmp_path, {"packages": [f"npm:{package}"]}, evidence)
    assert (row.status, row.reason) == ("fail", "filesystem or URL unavailable")


def test_dangling_subagents_link_fails_both_rows(tmp_path: Path) -> None:
    """A dangling configured subagents file is not treated as absent."""
    write_json(tmp_path / "settings.json", {})
    (tmp_path / "subagents.json").symlink_to(tmp_path / "missing")
    rows = {row.name: row for row in run_doctor(tmp_path)}
    for name in ("model-tiers", "tier-runtime"):
        assert (rows[name].status, rows[name].reason) == ("fail", "filesystem or URL unavailable")


def test_unreadable_enterprise_manifest_has_fixed_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An unreadable enterprise manifest uses the common path failure reason."""

    def unreadable(_path: Path) -> None:
        """Inject an unreadable manifest error."""
        raise doctor.enterprise_local.EnterpriseLocalError("cannot be read")

    monkeypatch.setattr(doctor.enterprise_local, "load", unreadable)
    row = doctor.check_enterprise_manifest(tmp_path)
    assert (row.status, row.reason) == ("fail", "filesystem or URL unavailable")
    monkeypatch.setattr(doctor.enterprise_local, "validate", unreadable)
    row = check_model_tiers(tmp_path, {}, tmp_path / "overlay.json")
    assert (row.status, row.reason) == ("fail", "filesystem or URL unavailable")


def test_router_and_lockfile_probe_errors_are_rows(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Inaccessible router and lockfile probes fail rows without suppressing JSON output."""
    original_stat = Path.stat

    def stat_path(path: Path, *, follow_symlinks: bool = True) -> os.stat_result:
        """Inject permission failures into the two file probes."""
        if path.name in {"package.json", ".package-lock.json"}:
            raise PermissionError("private")
        return original_stat(path, follow_symlinks=follow_symlinks)

    monkeypatch.setattr(Path, "stat", stat_path)
    router = {
        "defaultProvider": "router",
        "defaultModel": "default",
        "packages": ["npm:@nredd/pi-subscription-router@1.0.0"],
    }
    row = check_router_startup(tmp_path, router)
    assert (row.status, row.reason) == ("fail", "filesystem or URL unavailable")
    package = "@nredd/pi-preset@1.0.0"
    evidence = [OwnedPackageEvidence.model_construct(package=package, integrity="fixture")]
    row = check_owned_integrity(tmp_path, {"packages": [f"npm:{package}"]}, evidence)
    assert (row.status, row.reason) == ("fail", "filesystem or URL unavailable")


def test_path_probe_and_bundle_close_errors(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """File inspection and bundle descriptor close errors use the fixed reason."""
    file = tmp_path / "file"
    file.write_text("", encoding="utf-8")
    assert doctor._regular_file(file)
    assert not doctor._regular_file(tmp_path / "missing")
    original_stat = Path.stat

    def stat_path(path: Path, *, follow_symlinks: bool = True) -> os.stat_result:
        """Inject an inaccessible file probe."""
        if path == file:
            raise PermissionError("private")
        return original_stat(path, follow_symlinks=follow_symlinks)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "stat", stat_path)
        with pytest.raises(doctor._Finding, match=r"^filesystem or URL unavailable$"):
            doctor._regular_file(file)
    original_close = os.close

    def close(fd: int) -> None:
        """Close the descriptor before injecting a close error."""
        original_close(fd)
        raise OSError("private")

    with monkeypatch.context() as patch:
        patch.setattr(os, "close", close)
        with (
            pytest.raises(doctor._Finding, match=r"^filesystem or URL unavailable$"),
            doctor._bundle_root(tmp_path),
        ):
            pass


def test_missing_bundle_root_has_fixed_reason(tmp_path: Path) -> None:
    """Missing bundle roots use the shared path-free reason in both helpers."""
    root = tmp_path / "missing"
    with pytest.raises(doctor._Finding, match=r"^filesystem or URL unavailable$"):
        doctor._bundle_path(root, root / "member")
    with pytest.raises(doctor._Finding, match=r"^filesystem or URL unavailable$"), doctor._bundle_root(root):
        pass


def test_agent_directory_probe_failures(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A failed lstat or dangling link is reported, while a plain file is ignored."""
    agents = tmp_path / "agents"
    agents.write_text("not a directory", encoding="utf-8")
    assert check_model_tiers(tmp_path, {}).status == "skip"
    agents.unlink()
    agents.symlink_to(tmp_path / "missing")
    row = check_model_tiers(tmp_path, {})
    assert (row.status, row.reason) == ("fail", "filesystem or URL unavailable")
    original = Path.lstat

    def lstat(path: Path) -> os.stat_result:
        """Inject an agent-directory inspection error."""
        if path == agents:
            raise PermissionError("private path")
        return original(path)

    monkeypatch.setattr(Path, "lstat", lstat)
    row = check_model_tiers(tmp_path, {})
    assert (row.status, row.reason) == ("fail", "filesystem or URL unavailable")


def test_stack_shape_snapshot_contract(tmp_path: Path) -> None:
    """Filtered snapshot declarations and the preset agent allowlist are enforced."""
    agent, pin, _schema, env = _strict_agent(tmp_path, filtered=True)
    preset = {"source": "npm:@nredd/pi-preset@1.0.0", "extensions": ["src/index.ts"]}
    todo = {"source": "npm:@nredd/pi-todo@1.0.0", "skills": []}
    settings = {"packages": [preset, todo], "quietStartup": "header"}
    write_json(agent / "settings.json", settings)
    write_json(agent / "subagents.json", {"packageAgents": ["pi-preset"]})
    assert _statuses(run_doctor(agent, pin_path=pin, env=env))["stack-shape"] == "pass"
    for packages in ([todo], [preset, preset, todo], [{**preset, "extensions": []}, todo]):
        write_json(agent / "settings.json", {"packages": packages})
        assert _statuses(run_doctor(agent, pin_path=pin, env=env))["stack-shape"] == "fail"
    write_json(agent / "settings.json", settings)
    for value in (
        False,
        [],
        ["pi-preset", "pi-preset"],
        ["@nredd/pi-preset"],
        ["PI-PRESET"],
        ["npm:@nredd/pi-preset@1.0.0"],
        "pi-preset",
    ):
        write_json(agent / "subagents.json", {"packageAgents": value})
        assert _statuses(run_doctor(agent, pin_path=pin, env=env))["stack-shape"] == "pass"
    for value in (True, ["other"], ["pi-preset", "other"], [{}]):
        write_json(agent / "subagents.json", {"packageAgents": value})
        assert _statuses(run_doctor(agent, pin_path=pin, env=env))["stack-shape"] == "fail"
    assert _statuses(run_doctor(agent))["stack-shape"] == "skip"
    write_json(agent / "subagents.json", {"packageAgents": ["pi-preset"]})
    manifest = write_json(
        agent / "enterprise.local.json", {"version": 1, "subagents": {"packageAgents": True}}
    )
    assert _statuses(run_doctor(agent, pin_path=pin, env=env))["stack-shape"] == "fail"
    assert _statuses(run_doctor(agent, pin_path=pin, env=env, overlay_path=manifest))["stack-shape"] == "fail"
    write_json(manifest, {"version": 1, "subagents": {"packageAgents": False}})
    assert _statuses(run_doctor(agent, pin_path=pin, env=env))["stack-shape"] == "pass"
    assert _statuses(run_doctor(agent, pin_path=pin, env=env, overlay_path=manifest))["stack-shape"] == "pass"


def test_stack_shape_unfiltered_and_failures(tmp_path: Path) -> None:
    """Unfiltered stacks allow agents; malformed declarations and policy fail closed."""
    agent, pin, _schema, env = _strict_agent(tmp_path)
    write_json(agent / "subagents.json", {"packageAgents": True})
    assert _statuses(run_doctor(agent, pin_path=pin, env=env))["stack-shape"] == "pass"
    write_json(agent / "settings.json", {"packages": "bad"})
    assert _statuses(run_doctor(agent, pin_path=pin, env=env))["stack-shape"] == "fail"
    assert _statuses(run_doctor(agent))["retired-sources"] == "fail"
    name = "@nredd/pi-preset"
    root = tmp_path / "bundle"
    package = root / "node_modules" / name
    write_json(package / "package.json", {"name": name, "version": "1.0.0"})
    write_dev_archive(root, name, "1.0.0")
    write_json(root / "package-lock.json", {"packages": {f"node_modules/{name}": {"version": "1.0.0"}}})
    write_json(agent / "settings.json", {"packages": [str(package)]})
    assert _statuses(run_doctor(agent, env=env, dev_bundle=True))["owned-integrity"] == "warn"
    for dev_bundle in (False, True):
        assert (
            _statuses(run_doctor(agent, pin_path=pin, env=env, dev_bundle=dev_bundle))["owned-integrity"]
            == "fail"
        )


@pytest.mark.parametrize(
    "source", [*stack_cli.RETIRED_SOURCE_IDENTITIES, "npm:@vanillagreen/pi-tool-renderer"]
)
def test_retired_sources_fail(source: str) -> None:
    """Each retired source is rejected in both string and object declarations."""
    for entry in (source + "@1.0.0", {"source": source}):
        assert doctor.check_retired_sources({"packages": [entry]}).status == "fail"
    assert doctor.check_retired_sources({"packages": [123, "npm:other@1.0.0"]}).status == "pass"


def test_tier_runtime_is_skipped_without_tier_bindings(tmp_path: Path) -> None:
    """A strict run does not require a runtime when no agent model uses a tier."""
    write_json(tmp_path / "settings.json", {"packages": []})
    result = {item.name: item for item in run_doctor(tmp_path, strict=True)}["tier-runtime"]
    assert result.status == "skip"


@pytest.mark.parametrize(
    ("version", "status"),
    [
        ("0.22.0-nredd.10", "pass"),
        ("0.22.0-nredd.11", "pass"),
        ("0.22.0-nredd.100", "pass"),
        ("0.22.0-nredd." + "9" * 5000, "pass"),
        ("0.22.0-nredd.10+build", "fail"),
        ("0.22.0-nredd.9", "fail"),
        ("1.0.0", "fail"),
        ("0.22.0-nredd.010", "fail"),
        (None, "fail"),
    ],
)
def test_tier_runtime_npm_versions(tmp_path: Path, version: str | None, status: str) -> None:
    """Only the supported release line at or above the floor satisfies a tier."""
    write_json(
        tmp_path / "settings.json", {"packages": [{"source": "npm:@nredd/pi-subagents@0.22.0-nredd.10"}]}
    )
    write_json(tmp_path / "subagents.json", {"agentModels": {"*": "@fast"}})
    manifest = npm_root(tmp_path) / "@nredd/pi-subagents/package.json"
    write_json(manifest, {"name": "@nredd/pi-subagents", "version": version})
    result = {item.name: item for item in run_doctor(tmp_path, strict=True)}["tier-runtime"]
    assert result.status == status
    if status == "fail":
        assert "0.22.0-nredd.10" in result.reason
    manifest.unlink()
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_enterprise_manifest_corpus(
    case: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """The JSON and strict doctor surfaces match the shared corpus."""
    write_json(tmp_path / "settings.json", {"packages": []})
    materialize(case, tmp_path)
    expected = {"valid": "pass", "invalid": "fail", "absent": "skip"}[case["verdict"]]
    main(["--agent-dir", str(tmp_path), "--json", "--strict"])
    output = json.loads(capsys.readouterr().out)
    row = next(item for item in output["checks"] if item["name"] == "enterprise-manifest")
    assert row["status"] == expected
    assert "example-provider" not in row["reason"]


def test_enterprise_manifest_validation(tmp_path: Path) -> None:
    """The doctor rejects insecure and legacy manifests without exposing their contents."""
    write_json(tmp_path / "settings.json", {"packages": []})
    manifest = tmp_path / "enterprise.local.json"
    assert _statuses(run_doctor(tmp_path))["enterprise-manifest"] == "skip"
    write_json(manifest, {"version": 1})
    manifest.chmod(0o600)
    assert _statuses(run_doctor(tmp_path))["enterprise-manifest"] == "pass"
    manifest.chmod(0o644)
    assert _statuses(run_doctor(tmp_path))["enterprise-manifest"] == "fail"
    manifest.chmod(0o600)
    write_json(manifest, {"subagents": {}})
    assert _statuses(run_doctor(tmp_path, overlay_path=manifest))["model-tiers"] == "fail"


def test_tier_runtime_overlay_and_local_package(tmp_path: Path) -> None:
    """An overlay can activate the check against a local package manifest."""
    local = tmp_path / "dev"
    write_json(local / "package.json", {"name": "@nredd/pi-subagents", "version": "0.22.0-nredd.10"})
    write_json(tmp_path / "settings.json", {"packages": ["npm:other@1.0.0", "./dev"]})
    overlay = write_json(
        tmp_path / "overlay.json", {"version": 1, "subagents": {"agentModels": {"worker": "@fast"}}}
    )
    assert _statuses(run_doctor(tmp_path, overlay_path=overlay))["tier-runtime"] == "pass"
    write_json(local / "package.json", {"name": "other", "version": "0.22.0-nredd.10"})
    assert _statuses(run_doctor(tmp_path, overlay_path=overlay))["tier-runtime"] == "fail"


@pytest.mark.parametrize("source", ["dev/subagents", "./dev/subagents", "../outside", "absolute"])
def test_tier_runtime_relative_and_absolute_paths(tmp_path: Path, source: str) -> None:
    """Bare, `./` and absolute local paths resolve; `..` escapes are ambiguous and ignored."""
    agent = tmp_path / "agent"
    package = tmp_path / "outside" if source == "../outside" else agent / "dev/subagents"
    write_json(package / "package.json", {"name": "@nredd/pi-subagents", "version": "0.22.0-nredd.10"})
    write_json(agent / "settings.json", {"packages": [str(package) if source == "absolute" else source]})
    write_json(agent / "subagents.json", {"agentModels": {"worker": "@fast"}})
    expected = "fail" if source == "../outside" else "pass"
    assert _statuses(run_doctor(agent))["tier-runtime"] == expected


def test_tier_runtime_skips_unexpandable_path_and_checks_next_package(tmp_path: Path) -> None:
    """An unknown home directory cannot hide a valid later npm package."""
    write_json(
        tmp_path / "settings.json",
        {"packages": ["~nosuchuser_pi_doctor_1519/pi-subagents", "npm:@nredd/pi-subagents@0.22.0-nredd.10"]},
    )
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}})
    write_json(
        npm_root(tmp_path) / "@nredd/pi-subagents/package.json",
        {"name": "@nredd/pi-subagents", "version": "0.22.0-nredd.10"},
    )
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "pass"


def test_tier_runtime_ignores_malformed_model_tiers(tmp_path: Path) -> None:
    """Malformed modelTiers fail their own check, not the unrelated runtime check."""
    write_json(tmp_path / "settings.json", {"packages": []})
    write_json(tmp_path / "subagents.json", {"agentModels": {}, "modelTiers": None})
    statuses = _statuses(run_doctor(tmp_path))
    assert statuses["model-tiers"] == "fail"
    assert statuses["tier-runtime"] == "skip"
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}, "modelTiers": None})
    write_json(tmp_path / "settings.json", {"packages": ["npm:@nredd/pi-subagents@0.22.0-nredd.10"]})
    write_json(
        npm_root(tmp_path) / "@nredd/pi-subagents/package.json",
        {"name": "@nredd/pi-subagents", "version": "0.22.0-nredd.10"},
    )
    statuses = _statuses(run_doctor(tmp_path))
    assert (statuses["model-tiers"], statuses["tier-runtime"]) == ("fail", "pass")


def test_tier_runtime_colon_local_path_and_git_scheme(tmp_path: Path) -> None:
    """Colon-bearing paths are off the allowlist and git package sources are not local."""
    write_json(
        tmp_path / "dev:subagents/package.json", {"name": "@nredd/pi-subagents", "version": "0.22.0-nredd.10"}
    )
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}})
    write_json(tmp_path / "settings.json", {"packages": ["dev:subagents"]})
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"
    write_json(
        tmp_path / "git:github.com/x/y/package.json",
        {"name": "@nredd/pi-subagents", "version": "0.22.0-nredd.10"},
    )
    write_json(tmp_path / "settings.json", {"packages": ["git:github.com/x/y"]})
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"


def test_tier_runtime_accepts_unpinned_npm_entry(tmp_path: Path) -> None:
    """Runtime detection uses the installed manifest even for an unpinned npm entry."""
    write_json(tmp_path / "settings.json", {"packages": ["npm:@nredd/pi-subagents"]})
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}})
    write_json(
        npm_root(tmp_path) / "@nredd/pi-subagents/package.json",
        {"name": "@nredd/pi-subagents", "version": "0.22.0-nredd.10"},
    )
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "pass"


def test_tier_runtime_invalid_inputs_and_paths(tmp_path: Path) -> None:
    """Malformed input, missing local manifests and mismatched npm names fail closed."""
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}})
    for packages in ([123, "./missing"], [str(tmp_path / "missing")], "bad"):
        write_json(tmp_path / "settings.json", {"packages": packages})
        assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"
    write_json(tmp_path / "settings.json", {"packages": ["npm:@nredd/pi-subagents@1.0.0"]})
    write_json(npm_root(tmp_path) / "@nredd/pi-subagents/package.json", {"name": "other"})
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"
    write_json(tmp_path / "subagents.json", {"agentModels": []})
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"
    write_json(tmp_path / "subagents.json", {})
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "skip"
    overlay = write_json(tmp_path / "overlay.json", {"version": 1, "subagents": []})
    result = {item.name: item for item in run_doctor(tmp_path, overlay_path=overlay)}["tier-runtime"]
    assert (result.status, result.reason) == ("fail", "invalid enterprise overlay")


def test_tier_runtime_rejects_nonregular_overlay_without_reading(tmp_path: Path) -> None:
    """Both checks reject missing and nonregular overlay paths before reading them."""
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo)
    write_json(tmp_path / "settings.json", {"packages": []})
    for overlay in (tmp_path / "missing", tmp_path, fifo):
        results = {item.name: item for item in run_doctor(tmp_path, overlay_path=overlay)}
        for name in ("model-tiers", "tier-runtime"):
            assert (results[name].status, results[name].reason) == (
                "fail",
                "filesystem or URL unavailable"
                if overlay == tmp_path / "missing"
                else "invalid enterprise overlay",
            )
    overlay = write_json(tmp_path / "overlay.json", {"version": 1, "subagents": {}})
    assert _statuses(run_doctor(tmp_path, overlay_path=overlay))["tier-runtime"] == "skip"


def test_tier_runtime_nul_source_and_strict(tmp_path: Path) -> None:
    """Malformed local sources fail as results, while strict permits an unused runtime."""
    write_json(tmp_path / "settings.json", {"packages": ["./a\u0000b"]})
    assert _statuses(run_doctor(tmp_path, strict=True))["tier-runtime"] == "skip"
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}})
    assert _statuses(run_doctor(tmp_path, strict=True))["tier-runtime"] == "fail"


def test_tier_runtime_rejects_fifo_manifest(tmp_path: Path) -> None:
    """A FIFO package manifest fails promptly instead of blocking the doctor."""
    local = tmp_path / "dev"
    local.mkdir()
    os.mkfifo(local / "package.json")
    write_json(tmp_path / "settings.json", {"packages": ["./dev"]})
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}})
    code = (
        "from pathlib import Path; from pi_release.doctor import run_doctor; import sys; "
        "print(next(x.status for x in run_doctor(Path(sys.argv[1])) if x.name == 'tier-runtime'))"
    )
    result = subprocess.run(
        [sys.executable, "-c", code, str(tmp_path)], capture_output=True, text=True, timeout=15, check=True
    )
    assert result.stdout.strip() == "fail"
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"
    (local / "package.json").unlink()
    os.mkfifo(tmp_path / "fifo")
    (local / "package.json").symlink_to(tmp_path / "fifo")
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"
    write_json(tmp_path / "settings.json", {"packages": ["npm:@nredd/pi-subagents@1.0.0"]})
    npm_manifest = npm_root(tmp_path) / "@nredd/pi-subagents/package.json"
    npm_manifest.parent.mkdir(parents=True)
    os.mkfifo(npm_manifest)
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"


def test_bad_package_manifests_fail(tmp_path: Path) -> None:
    """Non-object, invalid and oversized package manifests cannot satisfy a tier."""
    write_json(tmp_path / "settings.json", {"packages": ["npm:@nredd/pi-subagents@1.0.0"]})
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}})
    manifest = npm_root(tmp_path) / "@nredd/pi-subagents/package.json"
    manifest.parent.mkdir(parents=True)
    for data in ("[]", "{", "[" * 100000, " " * (doctor.MANIFEST_MAX_BYTES + 1)):
        manifest.write_text(data, encoding="utf-8")
        assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"


@pytest.mark.parametrize("encoding", ["nan", "infinity", "utf16", "bom"])
def test_manifest_requires_strict_utf8_json(tmp_path: Path, encoding: str) -> None:
    """JSON constants, UTF-16 and a UTF-8 BOM cannot pass package manifest parsing."""
    write_json(tmp_path / "settings.json", {"packages": ["npm:@nredd/pi-subagents@1.0.0"]})
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}})
    manifest = npm_root(tmp_path) / "@nredd/pi-subagents/package.json"
    manifest.parent.mkdir(parents=True)
    doc = '{"name":"@nredd/pi-subagents","version":"0.22.0-nredd.10","extra":NaN}'
    data = {
        "nan": doc.encode(),
        "infinity": doc.replace("NaN", "Infinity").encode(),
        "utf16": doc.replace("NaN", "1").encode("utf-16"),
        "bom": b"\xef\xbb\xbf" + doc.replace("NaN", "1").encode(),
    }[encoding]
    manifest.write_bytes(data)
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"


def test_symlinked_manifest_and_directory_fd_cleanup(tmp_path: Path) -> None:
    """Regular symlink targets pass; a directory manifest cannot leak descriptors."""
    local = tmp_path / "dev"
    local.mkdir()
    target = write_json(
        tmp_path / "manifest.json", {"name": "@nredd/pi-subagents", "version": "0.22.0-nredd.10"}
    )
    manifest = local / "package.json"
    manifest.symlink_to(target)
    write_json(tmp_path / "settings.json", {"packages": ["./dev"]})
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}})
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "pass"
    manifest.unlink()
    manifest.mkdir()
    before = len(list(Path("/dev/fd").iterdir()))
    for _ in range(5):
        assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"
    assert len(list(Path("/dev/fd").iterdir())) == before


def test_manifest_fdopen_failure_does_not_leak(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A failure wrapping an open regular descriptor still closes the descriptor."""
    local = tmp_path / "dev"
    write_json(local / "package.json", {"name": "@nredd/pi-subagents", "version": "0.22.0-nredd.10"})
    write_json(tmp_path / "settings.json", {"packages": ["./dev"]})
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}})

    original_fdopen = os.fdopen

    def fail_fdopen(*args: Any, **kwargs: Any) -> Any:
        """Fail binary manifest wrapping without intercepting other doctor reads."""
        if len(args) > 1 and args[1] == "rb":
            raise OSError("fdopen failed")
        return original_fdopen(*args, **kwargs)

    before = len(list(Path("/dev/fd").iterdir()))
    monkeypatch.setattr(doctor.os, "fdopen", fail_fdopen)
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"
    assert len(list(Path("/dev/fd").iterdir())) == before


def test_deeply_nested_settings_returns_failure(tmp_path: Path) -> None:
    """Deep JSON in other doctor inputs produces a failed check, not a crash."""
    (tmp_path / "settings.json").write_text("[" * 100000, encoding="utf-8")
    (result,) = run_doctor(tmp_path)
    assert (result.name, result.status) == ("settings", "fail")


def test_strict_requires_referenced_runtime_verification(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A referenced runtime cannot claim success without verification under strict mode."""
    write_json(tmp_path / "settings.json", {"packages": []})
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}})
    monkeypatch.setattr(
        doctor, "check_tier_runtime", lambda *_args: doctor.CheckResult("tier-runtime", "pass", "test", 0)
    )
    assert _statuses(run_doctor(tmp_path, strict=True))["tier-runtime"] == "fail"
    write_json(tmp_path / "subagents.json", {"agentModels": {}})
    monkeypatch.setattr(
        doctor, "check_tier_runtime", lambda *_args: doctor.CheckResult("tier-runtime", "skip", "test", 0)
    )
    assert _statuses(run_doctor(tmp_path, strict=True))["tier-runtime"] == "skip"


def test_frontmatter_only_tier_skips_runtime(tmp_path: Path) -> None:
    """Only effective agentModels trigger the runtime check."""
    write_json(tmp_path / "settings.json", {"packages": []})
    agents = tmp_path / "agents"
    agents.mkdir()
    (agents / "worker.md").write_text("---\nmodel: '@fast'\n---\n", encoding="utf-8")
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "skip"


def test_bad_settings_path_returns_failure(tmp_path: Path) -> None:
    """An embedded NUL in the agent path is reported as a settings failure."""
    (result,) = run_doctor(tmp_path / "bad\u0000path")
    assert (result.name, result.status) == ("settings", "fail")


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
    summary = [
        OwnedPackageEvidence(package="@nredd/pi-subagents@0.22.0-nredd.10", integrity=INTEGRITY_A),
        OwnedPackageEvidence(package="@nredd/pi-preset@1.0.0", integrity=INTEGRITY_B),
    ]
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

    lock_path = npm_root(tmp_path) / ".package-lock.json"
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


def test_model_tiers_rejects_non_object_overlay(tmp_path: Path) -> None:
    """An invalid section fails even when the base configuration is valid."""
    write_json(tmp_path / "subagents.json", {})
    assert check_model_tiers(tmp_path, {}).status == "pass"
    overlay = write_json(tmp_path / "overlay.json", {"version": 1, "subagents": []})
    result = check_model_tiers(tmp_path, {}, overlay)
    assert (result.status, result.reason) == ("fail", "invalid enterprise overlay")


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
        {"version": 1, "subagents": {"modelTiers": {"review": ["openai/gpt-5"]}}},
    )
    assert check_model_tiers(tmp_path, settings, overlay_only).status == "warn"

    (agents_dir / "broken.md").write_bytes(b"\xff\xfe")
    broken_res = check_model_tiers(tmp_path, settings)
    assert broken_res.status == "fail"
    assert broken_res.reason == "filesystem or URL unavailable"
    (agents_dir / "broken.md").unlink()
    (agents_dir / "bom.md").unlink()

    subagents_path = tmp_path / "subagents.json"
    subagents_path.write_text("{bad", encoding="utf-8")
    assert check_model_tiers(tmp_path, settings).status == "fail"

    write_json(subagents_path, {"modelTiers": "bad"})
    assert check_model_tiers(tmp_path, settings).status == "fail"

    # A valid overlay merges; a missing one fails (see below).
    write_json(subagents_path, {"modelTiers": {}, "agentModels": {"*": "@fast"}})
    # Frontmatter `@tier` detection (plus non-frontmatter and non-`@` md files).
    (agents_dir / "plain.md").write_text("no frontmatter here\n", encoding="utf-8")
    (agents_dir / "literal.md").write_text("---\nmodel: anthropic/claude\n---\nbody\n", encoding="utf-8")
    (agents_dir / "tiered.md").write_text("---\nmodel: '@review'\n---\nbody\n", encoding="utf-8")

    # Static tier passes with warning when all requested tiers are mapped.
    valid_overlay = write_json(
        tmp_path / "overlay.json",
        {
            "version": 1,
            "subagents": {"modelTiers": {"fast": ["anthropic/haiku"], "review": ["openai/gpt-5"]}},
        },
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
    raw, pin = make_snapshot_bytes(filtered=False)
    pin_path = write_pin(tmp_path / "pin.json", pin)
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    (cache_dir / f"{pin.snapshot_sha256}.json").write_bytes(raw)
    env = {"PI_STACK_CACHE": str(cache_dir), "PI_CODING_AGENT_DIR": str(tmp_path / "agent")}

    agent_dir = tmp_path / "agent"
    write_json(agent_dir / "settings.json", {"packages": ["npm:@nredd/pi-subagents@0.22.0-nredd.10"]})
    write_json(
        npm_root(agent_dir) / ".package-lock.json",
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
        "stack-shape": "pass",
        "managed-settings": "skip",
        "retired-sources": "pass",
        "enterprise-manifest": "skip",
        "settings-keys": "pass",
        "owned-integrity": "pass",
        "router-startup": "skip",
        "model-tiers": "skip",
        "tier-runtime": "skip",
        "memory-pins": "skip",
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


def test_explicit_overlay_missing_or_not_a_file_fails(tmp_path: Path) -> None:
    """A base config that passes still fails when an explicit `--overlay` is missing or a directory."""
    settings: dict[str, Any] = {"packages": []}
    write_json(tmp_path / "subagents.json", {"modelTiers": {"fast": ["anthropic/haiku"]}, "agentModels": {}})
    assert check_model_tiers(tmp_path, settings).status == "warn"

    missing = check_model_tiers(tmp_path, settings, tmp_path / "nonexistent-overlay.json")
    assert missing.status == "fail"
    assert missing.reason == "filesystem or URL unavailable"
    assert check_model_tiers(tmp_path, settings, tmp_path).status == "fail"

    present = write_json(tmp_path / "overlay.json", {"version": 1, "subagents": {}})
    assert check_model_tiers(tmp_path, settings, present).status == "warn"


def _strict_agent(tmp_path: Path, *, filtered: bool = False) -> tuple[Path, Path, Path, dict[str, str]]:
    """Build an agent dir where every required check verifies items: (agent, pin, schema, env)."""
    raw, pin = make_snapshot_bytes(filtered=filtered, quiet_startup=True)
    pin_path = write_pin(tmp_path / "pin.json", pin)
    cache = tmp_path / "cache"
    cache.mkdir()
    (cache / f"{pin.snapshot_sha256}.json").write_bytes(raw)
    agent = tmp_path / "agent"
    write_json(agent / "settings.json", {"packages": ["npm:@nredd/pi-subagents@0.22.0-nredd.10"]})
    write_json(
        npm_root(agent) / ".package-lock.json",
        {
            "packages": {
                "node_modules/@nredd/pi-subagents": {"version": "0.22.0-nredd.10", "integrity": INTEGRITY_A}
            }
        },
    )
    write_json(agent / "subagents.json", {"modelTiers": {"fast": ["anthropic/haiku"]}, "agentModels": {}})
    schema = write_json(tmp_path / "schema.json", {"properties": {"packages": {}}})
    return agent, pin_path, schema, {"PI_STACK_CACHE": str(cache)}


def _statuses(results: list[Any]) -> dict[str, str]:
    return {item.name: item.status for item in results}


def test_strict_turns_skipped_required_checks_into_failures(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Default mode skips checks without inputs; `--strict` fails them; full inputs stay green."""
    agent, pin_path, schema, env = _strict_agent(tmp_path)
    (agent / "subagents.json").unlink()

    default = _statuses(run_doctor(agent, env=env))
    assert default["settings-keys"] == default["owned-integrity"] == default["model-tiers"] == "skip"
    assert main(["--agent-dir", str(agent)], env) == 0
    capsys.readouterr()

    strict = {item.name: item for item in run_doctor(agent, env=env, strict=True)}
    for name in ("settings-keys", "owned-integrity", "model-tiers"):
        assert strict[name].status == "fail"
        assert "--strict" in strict[name].reason
    assert strict["router-startup"].status == "skip"
    assert main(["--agent-dir", str(agent), "--strict"], env) == 1
    assert "FAIL  settings-keys:" in capsys.readouterr().out

    # Missing `subagents.json` alone fails strict even when an overlay supplies valid tiers.
    overlay = write_json(
        tmp_path / "overlay.json", {"version": 1, "subagents": {"modelTiers": {"fast": ["a/b"]}}}
    )
    kwargs: dict[str, Any] = {
        "pin_path": pin_path,
        "schema_path": schema,
        "overlay_path": overlay,
        "env": env,
    }
    assert _statuses(run_doctor(agent, **kwargs))["model-tiers"] == "warn"
    assert _statuses(run_doctor(agent, strict=True, **kwargs))["model-tiers"] == "fail"

    # An uncached pin cannot satisfy the integrity check: `stack-pin` fails and the skip is promoted.
    write_json(agent / "subagents.json", {"modelTiers": {"fast": ["anthropic/haiku"]}, "agentModels": {}})
    bad_env = {"PI_STACK_CACHE": str(tmp_path / "empty")}
    broken = _statuses(run_doctor(agent, pin_path=pin_path, env=bad_env, strict=True))
    assert broken["stack-pin"] == broken["owned-integrity"] == "fail"


def test_strict_overlay_tiers_never_make_model_tiers_verified(tmp_path: Path) -> None:
    """An overlay tier cannot satisfy `--strict` over an empty `subagents.json`."""
    agent, pin_path, schema, env = _strict_agent(tmp_path)
    write_json(agent / "subagents.json", {})
    overlay = write_json(
        tmp_path / "overlay.json", {"version": 1, "subagents": {"modelTiers": {"fast": ["a/b"]}}}
    )
    kwargs: dict[str, Any] = {
        "pin_path": pin_path,
        "schema_path": schema,
        "overlay_path": overlay,
        "env": env,
    }
    assert _statuses(run_doctor(agent, **kwargs))["model-tiers"] == "warn"
    assert _statuses(run_doctor(agent, strict=True, **kwargs))["model-tiers"] == "fail"

    # An overlay that replaces the file's own tiers leaves nothing of the file verified either.
    write_json(agent / "subagents.json", {"modelTiers": {"slow": ["a/c"]}})
    assert _statuses(run_doctor(agent, strict=True, **kwargs))["model-tiers"] == "fail"


def test_overlay_over_malformed_file_tiers_verifies_nothing(tmp_path: Path) -> None:
    """A non-object file `modelTiers` replaced by a valid overlay leaves no verified file tiers."""
    agent = _strict_agent(tmp_path)[0]
    write_json(agent / "subagents.json", {"modelTiers": "bad"})
    overlay = write_json(
        tmp_path / "overlay.json", {"version": 1, "subagents": {"modelTiers": {"fast": ["a/b"]}}}
    )
    result = check_model_tiers(agent, {}, overlay)
    assert (result.status, result.verified) == ("warn", 0)

    # File tiers still count when the overlay leaves `modelTiers` alone.
    write_json(agent / "subagents.json", {"modelTiers": {"slow": ["a/c"]}})
    other = write_json(tmp_path / "other.json", {"version": 1, "subagents": {"agentModels": {}}})
    assert check_model_tiers(agent, {}, other).verified == 1


def dev_record(archive: Path, version: str) -> dict[str, Any]:
    """Build a manifest package record whose digests match the tarball bytes.

    Parameters:
        archive (Path): packed tarball inside the bundle root.
        version (str): packed `package.json` version.
    Returns:
        dict[str, Any]: record with `version`, `sha256`, `integrity` and no extensions.
    """
    data = archive.read_bytes()
    return {
        "version": version,
        "tarball": archive.name,
        "integrity": sri(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "extensions": [],
    }


def write_dev_archive(root: Path, name: str, version: str) -> None:
    """Create a synthetic packed package and matching bundle record.

    Parameters:
        root (Path): bundle directory.
        name (str): package name.
        version (str): package version.
    Returns:
        None: archive and manifest are written.
    """
    data = json.dumps({"name": name, "version": version}).encode()
    archive = root / "package.tgz"
    with tarfile.open(archive, "w:gz") as output:
        member = tarfile.TarInfo("package/package.json")
        member.size = len(data)
        output.addfile(member, io.BytesIO(data))
        extra = tarfile.TarInfo("package/README.md")
        output.addfile(extra, io.BytesIO(b""))
        directory = tarfile.TarInfo("package/docs")
        directory.type = tarfile.DIRTYPE
        output.addfile(directory)
    write_json(
        root / "manifest.json",
        {"packages": {name: dev_record(archive, version)}},
    )


def test_dev_bundle_packages_validate_identity_and_version(tmp_path: Path) -> None:
    """Unattested paths validate both the package identity and the bundle lock version."""
    root = tmp_path / "bundle"
    name = "@nredd/pi-subscription-router"
    package = root / "node_modules" / name
    manifest = package / "package.json"
    write_json(manifest, {"name": name, "version": "1.0.0"})
    write_json(root / "manifest.json", {"packages": {name: {}}})
    lock = root / "package-lock.json"
    write_json(lock, {"packages": {f"node_modules/{name}": {"version": "1.0.0"}}})
    settings = {"packages": [str(package)]}
    assert check_owned_integrity(tmp_path, settings, None).status == "fail"
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"
    write_dev_archive(root, name, "2.0.0")
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"
    write_dev_archive(root, name, "1.0.0")
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "warn"
    write_json(manifest, {"name": "@nredd/other", "version": "1.0.0"})
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"
    write_json(manifest, {"name": name, "version": "2.0.0"})
    write_dev_archive(root, name, "2.0.0")
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"
    write_json(manifest, {"name": name, "version": "latest"})
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"
    write_json(manifest, {"name": name, "version": "1.0.0"})
    write_json(root / "manifest.json", {"packages": {}})
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"
    lock.unlink()
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"


@pytest.fixture
def valid_doctor_bundle(tmp_path: Path) -> tuple[Path, Path, str]:
    """Create a valid bundle selection for input validation tests."""
    root = tmp_path / "bundle"
    name = "@nredd/pi-preset"
    package = root / "node_modules" / name
    write_json(package / "package.json", {"name": name, "version": "1.0.0"})
    write_json(root / "package-lock.json", {"packages": {f"node_modules/{name}": {"version": "1.0.0"}}})
    write_dev_archive(root, name, "1.0.0")
    write_json(tmp_path / "settings.json", {"packages": [str(package)]})
    return root, package, name


_INVALID_PACKAGE_JSON = {
    "nan": b'{"name":"@nredd/pi-preset","version":"1.0.0","value":NaN}',
    "nested": b'{"name":"@nredd/pi-preset","version":"1.0.0","x":'
    + b"[" * 450000
    + b"0"
    + b"]" * 450000
    + b"}",
}


def _nested_expected_exit(content: bytes) -> int:
    """Return the doctor exit code for a deeply nested `package.json`.

    CPython's C scanner recursion limit is stack based and varies by version and platform. A
    depth it can parse is still a valid package.json (only name/version matter), so the parser
    itself is the oracle: `RecursionError` -> failure row (1), parsed -> accepted (0).
    """
    try:
        json.loads(content.decode())
    except RecursionError:
        return 1
    return 0


@pytest.mark.parametrize(
    "case",
    ["overflow", "suffix", "truncated", "trailer", "deflate", "nested", "recursion", "nan", "huge", "link"],
)
def test_dev_archive_invalid_inputs_preserve_doctor_rows(
    valid_doctor_bundle: tuple[Path, Path, str],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    case: str,
) -> None:
    """Invalid archive data produces a failure row without suppressing the other checks."""
    root, _package, name = valid_doctor_bundle
    content = b'{"name":"@nredd/pi-preset","version":"1.0.0"}'
    content = _INVALID_PACKAGE_JSON.get(case, content)
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as out:
        member = tarfile.TarInfo("package/package.json")
        member.size = len(content)
        out.addfile(member, io.BytesIO(content))
    raw = bytearray(buf.getvalue())
    offset = 512 + ((len(content) + 511) // 512) * 512
    if case == "suffix":
        raw[offset : offset + 512] = b"x" * 512
    if case in {"huge", "overflow"}:
        member = tarfile.TarInfo("large")
        member.size = (1 << 63) if case == "overflow" else len(raw) * 2
        raw[offset : offset + 512] = member.tobuf(format=tarfile.GNU_FORMAT)
    if case == "link":
        member = tarfile.TarInfo("link")
        member.type = tarfile.SYMTYPE
        member.linkname = "target"
        member.size = 1
        raw[offset : offset + 512] = member.tobuf(format=tarfile.GNU_FORMAT)
    compressed = bytearray(gzip.compress(bytes(raw)))
    if case == "truncated":
        del compressed[40:]
    elif case == "trailer":
        compressed[-8] ^= 255
    elif case == "deflate":
        compressed[10] |= 6
        with pytest.raises(zlib.error):
            gzip.decompress(compressed)
    archive = root / "package.tgz"
    archive.write_bytes(compressed)
    write_json(
        root / "manifest.json",
        {"packages": {name: dev_record(archive, "1.0.0")}},
    )
    if case == "recursion":
        original_loads = json.loads

        def loads(value: Any, *args: Any, **kwargs: Any) -> Any:
            """Simulate a decoder recursion failure for the packed manifest."""
            if isinstance(value, str) and value == content.decode():
                raise RecursionError("nested JSON")
            return original_loads(value, *args, **kwargs)

        monkeypatch.setattr(doctor.json, "loads", loads)
    expected = _nested_expected_exit(content) if case == "nested" else 1
    assert main(["--agent-dir", str(tmp_path), "--dev-bundle", "--json"]) == expected
    payload = json.loads(capsys.readouterr().out)
    rows = {row["name"]: row["status"] for row in payload["checks"]}
    if expected:
        assert rows["owned-integrity"] == "fail"
    assert {"router-startup", "model-tiers", "tier-runtime", "memory-pins"} <= rows.keys()


@pytest.mark.parametrize("header", [b"\x00\x8b\x08\x00", b"\x1f\x8b\x09\x00", b"\x1f\x8b\x08\x20"])
def test_dev_archive_rejects_invalid_gzip_header(
    valid_doctor_bundle: tuple[Path, Path, str], tmp_path: Path, header: bytes
) -> None:
    """Reject bad gzip magic, compression method and reserved flags even with matching digests."""
    root, _package, name = valid_doctor_bundle
    archive = root / "package.tgz"
    content = archive.read_bytes()
    archive.write_bytes(header + content[4:])
    write_json(root / "manifest.json", {"packages": {name: dev_record(archive, "1.0.0")}})
    settings = json.loads((tmp_path / "settings.json").read_text())
    result = check_owned_integrity(tmp_path, settings, None, dev_bundle=True)
    assert result.status == "fail"
    assert "gzip header invalid" in result.reason


@pytest.mark.parametrize("mode", ["extra", "name", "comment", "hcrc", "all", "concatenated"])
def test_dev_archive_accepts_optional_gzip_headers_and_members(
    valid_doctor_bundle: tuple[Path, Path, str], tmp_path: Path, mode: str
) -> None:
    """Accept valid optional gzip fields and concatenated members with matching digests."""
    root, _package, name = valid_doctor_bundle
    archive = root / "package.tgz"
    original = gzip.compress(gzip.decompress(archive.read_bytes()))
    if mode == "concatenated":
        decoded = gzip.decompress(original)
        split = len(decoded) // 2
        compressed = gzip.compress(decoded[:split]) + gzip.compress(decoded[split:])
    else:
        flags = {"extra": 4, "name": 8, "comment": 16, "hcrc": 2, "all": 30}[mode]
        header = bytearray(original[:10])
        header[3] = flags
        if flags & 4:
            header.extend(b"\x07\x00AB\x03\x00abc")
        if flags & 8:
            header.extend(b"package.tgz\x00")
        if flags & 16:
            header.extend(b"comment\x00")
        if flags & 2:
            header.extend((zlib.crc32(header) & 0xFFFF).to_bytes(2, "little"))
        compressed = bytes(header) + original[10:]
    archive.write_bytes(compressed)
    write_json(root / "manifest.json", {"packages": {name: dev_record(archive, "1.0.0")}})
    settings = json.loads((tmp_path / "settings.json").read_text())
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "warn"


def test_dev_archive_truncated_gzip_header_fails_as_row(
    valid_doctor_bundle: tuple[Path, Path, str], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """A truncated gzip header fails without suppressing other doctor rows."""
    root, _package, name = valid_doctor_bundle
    archive = root / "package.tgz"
    archive.write_bytes(b"\x1f\x8b\x08")
    write_json(root / "manifest.json", {"packages": {name: dev_record(archive, "1.0.0")}})
    assert main(["--agent-dir", str(tmp_path), "--dev-bundle", "--json"]) == 1
    rows = {row["name"]: row["status"] for row in json.loads(capsys.readouterr().out)["checks"]}
    assert rows["owned-integrity"] == "fail"
    assert "tier-runtime" in rows


@pytest.mark.parametrize("field", ["sha256", "version"])
def test_dev_record_must_match_archive(
    valid_doctor_bundle: tuple[Path, Path, str], tmp_path: Path, field: str
) -> None:
    """A manifest record whose `sha256` or `version` differs from the tarball fails closed."""
    root, _package, name = valid_doctor_bundle
    manifest = root / "manifest.json"
    raw = json.loads(manifest.read_text())
    raw["packages"][name][field] = "0" * 64 if field == "sha256" else "9.9.9"
    write_json(manifest, raw)
    settings = json.loads((tmp_path / "settings.json").read_text())
    row = check_owned_integrity(tmp_path, settings, None, dev_bundle=True)
    assert row.status == "fail"
    assert "dev archive record differs" in row.reason


@pytest.mark.parametrize("failure", ["metadata", "close"])
def test_dev_bundle_metadata_and_cleanup_errors_preserve_rows(
    valid_doctor_bundle: tuple[Path, Path, str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    failure: str,
) -> None:
    """Unexpected metadata and descriptor errors preserve the other doctor rows."""
    original_read = doctor._bundle_read
    original_close = os.close
    root_fds: set[int] = set()

    def read(root: Path, fd: int, path: Path, limit: int | None = None) -> bytes:
        """Inject a metadata failure or record the held directory descriptor."""
        root_fds.add(fd)
        if failure == "metadata" and path.name == "manifest.json":
            raise MemoryError("fixture failure")
        return original_read(root, fd, path, limit)

    def close(fd: int) -> None:
        """Close the descriptor and inject one root cleanup failure."""
        original_close(fd)
        if failure == "close" and fd in root_fds:
            root_fds.remove(fd)
            raise OSError("fixture cleanup failure")

    monkeypatch.setattr(doctor, "_bundle_read", read)
    monkeypatch.setattr(doctor.os, "close", close)
    assert main(["--agent-dir", str(tmp_path), "--dev-bundle", "--json"]) == 1
    rows = {row["name"]: row["status"] for row in json.loads(capsys.readouterr().out)["checks"]}
    assert rows["owned-integrity"] == "fail"
    assert {"router-startup", "model-tiers", "tier-runtime", "memory-pins"} <= rows.keys()


@pytest.mark.parametrize("exc", [KeyboardInterrupt, SystemExit])
def test_dev_bundle_process_control_exceptions_propagate(
    valid_doctor_bundle: tuple[Path, Path, str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    exc: type[BaseException],
) -> None:
    """Process-control exceptions are not converted to check results."""
    _root, package, _name = valid_doctor_bundle

    def fail(*args: Any, **kwargs: Any) -> Any:
        """Raise the selected process-control exception."""
        raise exc()

    monkeypatch.setattr(doctor, "_bundle_read", fail)
    with pytest.raises(exc):
        check_owned_integrity(tmp_path, {"packages": [str(package)]}, None, dev_bundle=True)


def test_dev_archive_unexpected_exception_preserves_rows(
    valid_doctor_bundle: tuple[Path, Path, str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """An archive reader error remains a structured doctor result."""

    def fail(*args: Any, **kwargs: Any) -> Any:
        """Raise an archive reader error for the test."""
        raise ArithmeticError("archive reader error")

    monkeypatch.setattr(doctor.tarfile, "open", fail)
    assert main(["--agent-dir", str(tmp_path), "--dev-bundle", "--json"]) == 1
    rows = {row["name"]: row["status"] for row in json.loads(capsys.readouterr().out)["checks"]}
    assert rows["owned-integrity"] == "fail"
    assert "memory-pins" in rows


@pytest.mark.parametrize("location", ["installed", "archive"])
def test_dev_bundle_rejects_utf16_package_json(
    valid_doctor_bundle: tuple[Path, Path, str], tmp_path: Path, location: str
) -> None:
    """Both package manifests require UTF-8 rather than auto-detected encodings."""
    root, package, name = valid_doctor_bundle
    data = json.dumps({"name": name, "version": "1.0.0"}).encode("utf-16")
    if location == "installed":
        (package / "package.json").write_bytes(data)
    else:
        archive = root / "package.tgz"
        with tarfile.open(archive, "w:gz") as output:
            member = tarfile.TarInfo("package/package.json")
            member.size = len(data)
            output.addfile(member, io.BytesIO(data))
        write_json(
            root / "manifest.json",
            {"packages": {name: dev_record(archive, "1.0.0")}},
        )
    assert (
        check_owned_integrity(tmp_path, {"packages": [str(package)]}, None, dev_bundle=True).status == "fail"
    )


@pytest.mark.parametrize("location", ["installed", "archive"])
@pytest.mark.parametrize("extra", [b'"bad":NaN', b'"bad":Infinity', b'"name":"other"'])
def test_dev_bundle_rejects_non_strict_package_json(
    valid_doctor_bundle: tuple[Path, Path, str], tmp_path: Path, location: str, extra: bytes
) -> None:
    """Both package manifests reject nonstandard values and duplicate object keys."""
    root, package, name = valid_doctor_bundle
    data = b'{"name":"@nredd/pi-preset","version":"1.0.0",' + extra + b"}"
    if location == "installed":
        (package / "package.json").write_bytes(data)
    else:
        archive = root / "package.tgz"
        with tarfile.open(archive, "w:gz") as output:
            member = tarfile.TarInfo("package/package.json")
            member.size = len(data)
            output.addfile(member, io.BytesIO(data))
        write_json(
            root / "manifest.json",
            {"packages": {name: dev_record(archive, "1.0.0")}},
        )
    assert (
        check_owned_integrity(tmp_path, {"packages": [str(package)]}, None, dev_bundle=True).status == "fail"
    )


def test_dev_package_cached_failure_is_fresh(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A cached failure stores its reason without retaining an exception traceback."""
    calls: list[str] = []

    def fail(agent: Path, source: str) -> Any:
        """Record the selected source and return a fixture failure."""
        calls.append(source)
        raise doctor._Finding("invalid fixture")

    monkeypatch.setattr(doctor, "_load_dev_package", fail)
    cache: dict[Any, Any] = {}
    token = doctor._DEV_PACKAGE_CACHE.set(cache)
    try:
        errors = []
        for _ in range(2):
            with pytest.raises(doctor._Finding) as result:
                doctor._dev_package(tmp_path, "fixture")
            errors.append(result.value)
        assert calls == ["fixture"]
        assert errors[0] is not errors[1]
        assert all(not isinstance(value, BaseException) for value in cache.values())
    finally:
        doctor._DEV_PACKAGE_CACHE.reset(token)


def test_dev_bundle_is_validated_once_per_doctor_run(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """One run reuses its dev package validation for startup and routed tiers."""
    root = tmp_path / "bundle"
    name = "@nredd/pi-subscription-router"
    package = root / "node_modules" / name
    write_json(package / "package.json", {"name": name, "version": "1.0.0"})
    write_json(root / "package-lock.json", {"packages": {f"node_modules/{name}": {"version": "1.0.0"}}})
    write_dev_archive(root, name, "1.0.0")
    agent = tmp_path / "agent"
    write_json(
        agent / "settings.json",
        {"packages": [str(package)], "defaultProvider": "router", "defaultModel": "default"},
    )
    write_json(
        agent / "subscription-router.json",
        {"profiles": {"default": {"chain": [{"model": "anthropic/claude"}]}}},
    )
    write_json(
        agent / "subagents.json", {"modelTiers": {"one": ["router/default"], "two": ["router/default"]}}
    )
    original = doctor._inspect_dev_package
    calls = []

    def inspect(root: Path, fd: int, path: Path, package_name: str) -> Any:
        """Record and execute the selected package inspection."""
        calls.append(package_name)
        return original(root, fd, path, package_name)

    monkeypatch.setattr(doctor, "_inspect_dev_package", inspect)
    result = _statuses(run_doctor(agent, dev_bundle=True, strict=True))
    assert result["owned-integrity"] == "warn"
    assert result["router-startup"] == result["model-tiers"] == "pass"
    assert calls == [name]
    run_doctor(agent, dev_bundle=True)
    assert calls == [name, name]


def test_dev_bundle_archive_failure_paths(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Bad archive bytes, inaccessible members, and escaped metadata fail closed."""
    root = tmp_path / "bundle"
    name = "@nredd/pi-preset"
    package = root / "node_modules" / name
    write_json(package / "package.json", {"name": name, "version": "1.0.0"})
    write_json(root / "package-lock.json", {"packages": {f"node_modules/{name}": {"version": "1.0.0"}}})
    write_dev_archive(root, name, "1.0.0")
    settings = {"packages": [str(package)]}
    archive = root / "package.tgz"
    data = archive.read_bytes()
    archive.write_bytes(b"corrupt")
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"
    archive.write_bytes(data)
    with monkeypatch.context() as patch:
        patch.setattr(tarfile.TarFile, "extractfile", lambda *args: None)
        assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"
    manifest = root / "manifest.json"
    external = tmp_path / "external.json"
    manifest.rename(external)
    manifest.symlink_to(external)
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"


def test_dev_bundle_unavailable_root_and_invalid_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failed root open and malformed metadata produce failure rows."""
    root = tmp_path / "bundle"
    name = "@nredd/pi-preset"
    package = root / "node_modules" / name
    write_json(package / "package.json", {"name": name, "version": "1.0.0"})
    write_json(root / "package-lock.json", {"packages": {f"node_modules/{name}": {"version": "1.0.0"}}})
    write_dev_archive(root, name, "1.0.0")
    settings = {"packages": [str(package)]}
    original = os.open

    def open_root(path: Any, flags: int, *args: Any, **kwargs: Any) -> int:
        """Fail the bundle directory open, leaving other opens unchanged."""
        if path == root.resolve():
            raise OSError("unavailable")
        return original(path, flags, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(doctor.os, "open", open_root)
        assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"
    (root / "manifest.json").write_text("{")
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"


def test_dev_bundle_checks_lock_before_archive(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """An incorrect lock entry is rejected before the archive is read."""
    root = tmp_path / "bundle"
    name = "@nredd/pi-preset"
    package = root / "node_modules" / name
    write_json(package / "package.json", {"name": name, "version": "1.0.0"})
    write_json(root / "package-lock.json", {"packages": {f"node_modules/{name}": {"version": "2.0.0"}}})
    write_dev_archive(root, name, "1.0.0")
    original = doctor._bundle_read
    reads: list[Path] = []

    def track(base: Path, fd: int, path: Path, limit: int | None = None) -> bytes:
        """Record and execute a bundle member read."""
        reads.append(path)
        return original(base, fd, path, limit)

    monkeypatch.setattr(doctor, "_bundle_read", track)
    assert (
        check_owned_integrity(tmp_path, {"packages": [str(package)]}, None, dev_bundle=True).status == "fail"
    )
    assert root / "package.tgz" not in reads


@pytest.mark.parametrize(
    "limit", ["DEV_ARCHIVE_COMPRESSED_LIMIT", "DEV_ARCHIVE_DECODED_LIMIT", "DEV_ARCHIVE_MEMBER_LIMIT"]
)
def test_dev_bundle_archive_budgets(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, limit: str) -> None:
    """All archive budgets cause failure rows when exceeded."""
    root = tmp_path / "bundle"
    name = "@nredd/pi-preset"
    package = root / "node_modules" / name
    write_json(package / "package.json", {"name": name, "version": "1.0.0"})
    write_json(root / "package-lock.json", {"packages": {f"node_modules/{name}": {"version": "1.0.0"}}})
    write_dev_archive(root, name, "1.0.0")
    monkeypatch.setattr(doctor, limit, 0)
    assert (
        check_owned_integrity(tmp_path, {"packages": [str(package)]}, None, dev_bundle=True).status == "fail"
    )


def test_dev_bundle_rejects_path_swap(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A package manifest replaced after path validation cannot escape the bundle."""
    root = tmp_path / "bundle"
    name = "@nredd/pi-preset"
    package = root / "node_modules" / name
    manifest = write_json(package / "package.json", {"name": name, "version": "1.0.0"})
    external = write_json(tmp_path / "external.json", {"name": name, "version": "1.0.0"})
    write_json(root / "package-lock.json", {"packages": {f"node_modules/{name}": {"version": "1.0.0"}}})
    write_dev_archive(root, name, "1.0.0")
    original = doctor._bundle_path

    def swap(base: Path, path: Path) -> Path:
        """Replace the selected manifest after path resolution."""
        resolved = original(base, path)
        if path == manifest:
            manifest.unlink()
            manifest.symlink_to(external)
        return resolved

    monkeypatch.setattr(doctor, "_bundle_path", swap)
    assert (
        check_owned_integrity(tmp_path, {"packages": [str(package)]}, None, dev_bundle=True).status == "fail"
    )


@pytest.mark.parametrize("member", ["manifest.json", "package-lock.json"])
def test_dev_bundle_metadata_fifo_fails_without_blocking(tmp_path: Path, member: str) -> None:
    """A FIFO in either metadata position fails promptly instead of blocking the doctor."""
    root = tmp_path / "bundle"
    name = "@nredd/pi-preset"
    package = root / "node_modules" / name
    write_json(package / "package.json", {"name": name, "version": "1.0.0"})
    write_json(root / "package-lock.json", {"packages": {f"node_modules/{name}": {"version": "1.0.0"}}})
    write_dev_archive(root, name, "1.0.0")
    (root / member).unlink()
    os.mkfifo(root / member)
    script = textwrap.dedent("""\
        import pathlib
        import sys
        from pi_release.doctor import check_owned_integrity
        p = pathlib.Path(sys.argv[1])
        print(check_owned_integrity(p, {'packages': [sys.argv[2]]}, None, dev_bundle=True).status)
    """)
    result = subprocess.check_output(
        [sys.executable, "-c", script, str(tmp_path), str(package)],
        text=True,
        stderr=subprocess.STDOUT,
        timeout=3,
    )
    assert result.strip() == "fail"


def test_dev_bundle_and_pin_are_mutually_exclusive(tmp_path: Path) -> None:
    """The CLI rejects simultaneous dev and promoted snapshot options."""
    with pytest.raises(SystemExit) as error:
        main(["--agent-dir", str(tmp_path), "--pin", str(tmp_path / "pin"), "--dev-bundle"])
    assert error.value.code == 2


def _make_dev_bundle(root: Path, name: str = "@nredd/pi-preset") -> Path:
    """Write a complete valid dev bundle under `root` and return the package directory."""
    package = root / "node_modules" / name
    write_json(package / "package.json", {"name": name, "version": "1.0.0"})
    write_json(root / "package-lock.json", {"packages": {f"node_modules/{name}": {"version": "1.0.0"}}})
    write_dev_archive(root, name, "1.0.0")
    return package


@pytest.mark.parametrize(
    ("scenario", "failed_row"),
    [
        ("valid", None),
        ("no-schema", "settings-keys"),
        ("empty-tiers", "model-tiers"),
        ("invalid-bundle", "owned-integrity"),
        ("npm-only", "owned-integrity"),
        ("missing-runtime", "tier-runtime"),
    ],
)
def test_strict_dev_bundle_cli(tmp_path: Path, scenario: str, failed_row: str | None) -> None:
    """The installed CLI accepts only the validated dev warning as strict evidence's exception."""
    root = tmp_path / "bundle"
    package = _make_dev_bundle(root)
    packages = [
        "npm:@nredd/pi-preset@1.0.0" if scenario == "npm-only" else str(package.relative_to(tmp_path))
    ]
    write_json(tmp_path / "settings.json", {"packages": packages})
    schema = write_json(tmp_path / "schema.json", {"properties": {"packages": {}}})
    write_json(
        tmp_path / "subagents.json",
        {
            "modelTiers": {} if scenario == "empty-tiers" else {"fast": ["fixture/model"]},
            "agentModels": {"worker": "@fast"} if scenario == "missing-runtime" else {},
        },
    )
    if scenario == "invalid-bundle":
        (root / "manifest.json").unlink()

    result = subprocess.run(
        [
            str(Path(sys.executable).with_name("pi-doctor")),
            "--agent-dir",
            str(tmp_path),
            "--json",
            "--dev-bundle",
            "--strict",
            *(["--schema", str(schema)] if scenario != "no-schema" else []),
        ],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert result.stderr == ""
    report = json.loads(result.stdout)
    assert result.returncode == int(failed_row is not None), report
    assert report["ok"] is (failed_row is None)
    rows = {row["name"]: row for row in report["checks"]}
    assert {name for name, row in rows.items() if row["status"] == "fail"} == (
        {failed_row} if failed_row else set()
    )
    if failed_row != "owned-integrity":
        assert rows["owned-integrity"] == {
            "name": "owned-integrity",
            "status": "warn",
            "reason": "1 dev packages validated (unattested)",
            "verified": 0,
        }
    if scenario in {"no-schema", "empty-tiers", "npm-only"}:
        assert failed_row is not None
        assert "--strict: nothing was verified" in rows[failed_row]["reason"]
    if scenario == "invalid-bundle":
        assert "--strict" not in rows["owned-integrity"]["reason"]


def test_dev_bundle_symlink_dotdot_prefix_is_not_validated(tmp_path: Path) -> None:
    """`link/..` resolves differently for Pi (lexical) and the filesystem, so it fails closed."""
    _make_dev_bundle(tmp_path / "bundle")
    _make_dev_bundle(tmp_path / "other" / "bundle")
    (tmp_path / "other" / "deep").mkdir()
    (tmp_path / "link").symlink_to(tmp_path / "other" / "deep")
    source = f"{tmp_path}/link/../bundle/node_modules/@nredd/pi-preset"
    row = check_owned_integrity(tmp_path, {"packages": [source]}, None, dev_bundle=True)
    assert row.status == "fail"
    assert "ambiguous" in row.reason


@pytest.mark.parametrize(
    "template",
    [
        " {root}/node_modules/@nredd/pi-preset",
        "{root}/node_modules/@nredd/pi-preset ",
        "~someuser/bundle/node_modules/@nredd/pi-preset",
        "{root}//node_modules/@nredd/pi-preset",
        "{root}/./node_modules/@nredd/pi-preset",
        "{root}/node_modules/../node_modules/@nredd/pi-preset",
        "{root}/node_modules/@nredd/pi-preset/",
        "bundle/./node_modules/@nredd/pi-preset",
    ],
)
def test_dev_bundle_ambiguous_spellings_fail(tmp_path: Path, template: str) -> None:
    """Whitespace, `~user`, `//`, `.` and `..` spellings never validate a bundle."""
    _make_dev_bundle(tmp_path / "bundle")
    source = template.format(root=tmp_path / "bundle")
    row = check_owned_integrity(tmp_path, {"packages": [source]}, None, dev_bundle=True)
    assert row.status == "fail"


@pytest.mark.parametrize(
    "variant", [(False, "prefix"), (True, "prefix"), (False, "basename"), (True, "basename")]
)
@pytest.mark.parametrize(
    "failure", ["name", "version", "missing", "lock", "record", "integrity", "digest", "archive", "cleanup"]
)
def test_dev_package_failure_never_leaks_local_canary(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    variant: tuple[bool, str],
    failure: str,
) -> None:
    """Dev-package failures never print directory prefixes or package basenames in CLI output."""
    as_json, canary = variant
    name = "@nredd/private-canary" if canary == "basename" else "@nredd/pi-preset"
    root = tmp_path / ("private-canary" if canary == "prefix" else "bundle")
    package = _make_dev_bundle(root, name)
    write_json(tmp_path / "settings.json", {"packages": [str(package)]})
    manifest = root / "manifest.json"
    record = json.loads(manifest.read_text())
    if failure in {"name", "version"}:
        write_json(package / "package.json", {"name": "other"} if failure == "name" else {"name": name})
    elif failure == "missing":
        write_json(manifest, {"packages": {}})
    elif failure == "lock":
        write_json(root / "package-lock.json", {"packages": {}})
    elif failure == "record":
        record["packages"][name].pop("version")
        write_json(manifest, record)
    elif failure in {"integrity", "digest"}:
        record["packages"][name]["integrity" if failure == "integrity" else "sha256"] = "0" * 64
        write_json(manifest, record)
    elif failure == "archive":
        (root / "package.tgz").unlink()
    else:
        original_read = doctor._bundle_read
        original_close = os.close
        root_fds: set[int] = set()

        def read(root: Path, fd: int, path: Path, limit: int | None = None) -> bytes:
            """Record the held root descriptor."""
            root_fds.add(fd)
            return original_read(root, fd, path, limit)

        def close(fd: int) -> None:
            """Inject a root cleanup error after closing the descriptor."""
            original_close(fd)
            if fd in root_fds:
                root_fds.remove(fd)
                raise OSError("private-canary")

        monkeypatch.setattr(doctor, "_bundle_read", read)
        monkeypatch.setattr(doctor.os, "close", close)
    argv = ["--agent-dir", str(tmp_path), "--dev-bundle"]
    if as_json:
        argv.append("--json")
    assert main(argv) == 1
    captured = capsys.readouterr()
    assert "private-canary" not in captured.out + captured.err
    assert "owned-integrity" in captured.out


@pytest.mark.parametrize("spelling", ["absolute", "relative", "dot-relative"])
def test_dev_bundle_plain_spellings_pass(tmp_path: Path, spelling: str) -> None:
    """Absolute, agent-relative and single leading `./` paths still validate."""
    package = _make_dev_bundle(tmp_path / "bundle")
    relative = str(package.relative_to(tmp_path))
    source = {"absolute": str(package), "relative": relative, "dot-relative": f"./{relative}"}[spelling]
    row = check_owned_integrity(tmp_path, {"packages": [source]}, None, dev_bundle=True)
    assert row.status == "warn"


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        ("", None),
        ("~", None),
        ("~/x", None),
        ("~u/x", None),
        ("./", None),
        (".", None),
        ("./a/b", "a/b"),
        ("././a", None),
        ("a/../b", None),
        ("a/./b", None),
        ("/a/b", "/a/b"),
        ("/a//b", None),
        ("/", None),
        ("a/", None),
        ("a/b", "a/b"),
        ("/@nredd/pi-x_1.0+b", "/@nredd/pi-x_1.0+b"),
        ("\ufeffa/b", None),
        ("a/b\ufeff", None),
        ("\u00a0a", None),
        ("a/b\u00a0", None),
        ("a\tb", None),
        ("a\nb", None),
        ("a/b\n", None),
        ("a/b\x00", None),
        ("a\\b", None),
        ("a%b", None),
        ("a$b", None),
        ("a:b", None),
        ("a b", None),
        ("/\u0430/b", None),
        ("a/\uff0e\uff0e/b", None),
        ("/caf\u00e9", None),
    ],
)
def test_normalize_local_source(source: str, expected: str | None) -> None:
    """The allowlist accepts plain ASCII paths and rejects every exotic spelling."""
    assert normalize_local_source(source) == expected


@pytest.mark.parametrize("prefix", ["\ufeff", "\u00a0", "\t", "\n"])
def test_dev_bundle_unicode_and_control_whitespace_fail(tmp_path: Path, prefix: str) -> None:
    """Whitespace Pi's `trim()` strips but Python keeps never validates a bundle."""
    package = _make_dev_bundle(tmp_path / "bundle")
    for source in (prefix + str(package), str(package) + prefix):
        row = check_owned_integrity(tmp_path, {"packages": [source]}, None, dev_bundle=True)
        assert row.status == "fail"


def test_rejected_local_source_never_echoes_the_path(tmp_path: Path) -> None:
    """A private path prefix in a rejected local source stays out of the failure text."""
    for source in (
        "/private-canary/bundle/node_modules/@nredd/pi-preset/.",
        "/private-canary/@nredd/pi x",
        "file:///private-canary/bundle/node_modules/@nredd/pi-preset",
        "FILE:///private-canary/bundle/node_modules/@nredd/pi-preset",
    ):
        row = check_owned_integrity(tmp_path, {"packages": [source]}, None, dev_bundle=True)
        assert row.status == "fail"
        assert "private-canary" not in row.reason
        row = check_owned_integrity(tmp_path, {"packages": [source]}, None)
        assert row.status == "fail"
        assert "private-canary" not in row.reason


@pytest.mark.parametrize("dev_bundle", [False, True])
@pytest.mark.parametrize("as_json", [False, True])
@pytest.mark.parametrize(
    "source",
    [
        "file:///private-canary/nredd/pi-tool-renderer",
        "file://localhost/private-canary/nredd/pi-tool-renderer",
        "FILE:///private-canary/nredd/pi-tool-renderer",
        "file:private-canary/nredd/pi-tool-renderer",
        "/private-canary/nredd/pi-tool-renderer",
        "private-canary/nredd/pi-tool-renderer",
    ],
)
def test_retired_local_source_never_leaks_in_cli(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], source: str, dev_bundle: bool, as_json: bool
) -> None:
    """The complete CLI output never exposes the local path of a retired source."""
    write_json(tmp_path / "settings.json", {"packages": [source]})
    argv = ["--agent-dir", str(tmp_path)]
    if dev_bundle:
        argv.append("--dev-bundle")
    if as_json:
        argv.append("--json")
    assert main(argv) == 1
    captured = capsys.readouterr()
    assert "private-canary" not in captured.out + captured.err
    assert "retired source" in captured.out


def test_tier_runtime_ignores_ambiguous_local_candidates(tmp_path: Path) -> None:
    """`jump/../dev` resolves to a different tree for Pi than the filesystem, so it is no candidate."""
    sub = {"name": "@nredd/pi-subagents", "version": "0.22.0-nredd.10"}
    write_json(tmp_path / "dev" / "package.json", {"name": "@nredd/pi-subagents", "version": "0.1.0"})
    write_json(tmp_path / "real" / "dev" / "package.json", sub)
    (tmp_path / "real" / "deep").mkdir()
    (tmp_path / "jump").symlink_to(tmp_path / "real" / "deep")
    write_json(tmp_path / "subagents.json", {"agentModels": {"worker": "@fast"}})
    write_json(tmp_path / "settings.json", {"packages": ["jump/../dev"]})
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"
    write_json(tmp_path / "settings.json", {"packages": ["real/dev"]})
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "pass"
    write_json(tmp_path / "package.json", sub)
    write_json(tmp_path / "settings.json", {"packages": ["./"]})
    assert _statuses(run_doctor(tmp_path))["tier-runtime"] == "fail"


def test_ambiguous_agent_dir_fails_before_filesystem_access(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """`link/../agent` would resolve differently for Pi (lexical) and the doctor (symlink first)."""
    write_json(tmp_path / "agent" / "settings.json", {})
    write_json(tmp_path / "real" / "deep" / "agent" / "settings.json", {})
    (tmp_path / "link").symlink_to(tmp_path / "real" / "deep")
    spelled = f"{tmp_path}/link/../agent"
    assert main(["--agent-dir", spelled]) == 1
    assert "ambiguous" in capsys.readouterr().err
    assert main([], {"PI_CODING_AGENT_DIR": spelled}) == 1
    assert "ambiguous" in capsys.readouterr().err
    assert main(["--agent-dir", f"{tmp_path}/agent"], {}) == 0


@pytest.mark.parametrize("spelling", ["", " ", "./", "."])
def test_invalid_agent_directory_spelling(spelling: str, capsys: pytest.CaptureFixture[str]) -> None:
    """Explicit invalid agent directories never fall back to the default."""
    for argv, env in ((["--agent-dir", spelling], {}), ([], {"PI_CODING_AGENT_DIR": spelling})):
        assert main(argv, env) == 1
        assert capsys.readouterr().err == "pi-doctor: agent directory spelling is ambiguous\n"


def test_agent_directory_dangling_symlink_does_not_resolve_lexically(tmp_path: Path) -> None:
    """An inaccessible symlink target must not resolve to an existing agent directory."""
    write_json(tmp_path / "agent" / "settings.json", {})
    write_json(tmp_path / "agent" / ".pi" / "agent" / "settings.json", {})
    (tmp_path / "link").symlink_to("missing/../agent")
    assert main(["--agent-dir", str(tmp_path / "link")], {}) == 1
    assert main([], {"PI_CODING_AGENT_DIR": str(tmp_path / "link")}) == 1
    assert main([], {"HOME": str(tmp_path / "link")}) == 1


@pytest.mark.parametrize("home", ["", "relative/home", "/tmp/x/../home"])
def test_invalid_home_fails_before_default_agent_directory(
    home: str, capsys: pytest.CaptureFixture[str]
) -> None:
    """Empty, relative and parent-traversing HOME values fail with a fixed message."""
    assert main([], {"HOME": home}) == 1
    assert capsys.readouterr().err == "pi-doctor: agent directory spelling is ambiguous\n"


def test_default_agent_directory_without_home_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Without `HOME`, use the current user's home directory for the default."""
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    write_json(tmp_path / ".pi" / "agent" / "settings.json", {})
    assert main([], {}) == 0


def test_home_symlink_parent_is_rejected(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """A HOME with a symlink and `..` cannot select a different tree than Pi."""
    (tmp_path / "other" / "deep").mkdir(parents=True)
    (tmp_path / "jump").symlink_to(tmp_path / "other" / "deep")
    write_json(tmp_path / ".pi" / "agent" / "settings.json", {})
    write_json(tmp_path / "other" / ".pi" / "agent" / "settings.json", {})
    assert main([], {"HOME": f"{tmp_path}/jump/.."}) == 1
    assert capsys.readouterr().err == "pi-doctor: agent directory spelling is ambiguous\n"


def test_dev_bundle_unknown_home_fails_as_row(tmp_path: Path) -> None:
    """An unresolvable tilde is reported as a check failure, not an unexpected exception."""
    settings = {"packages": ["~pi_doctor_nonexistent_nredd_user/node_modules/@nredd/pi-preset"]}
    assert check_owned_integrity(tmp_path, settings, None, dev_bundle=True).status == "fail"


def test_dev_router_registration_and_failures(tmp_path: Path) -> None:
    """Router paths require a matching dev package and malformed candidates fail closed."""
    root = tmp_path / "bundle"
    name = "@nredd/pi-subscription-router"
    package = root / "node_modules" / name
    manifest = package / "package.json"
    write_json(manifest, {"name": name, "version": "1.0.0"})
    bundle = root / "manifest.json"
    lock = root / "package-lock.json"
    write_dev_archive(root, name, "1.0.0")
    write_json(lock, {"packages": {f"node_modules/{name}": {"version": "1.0.0"}}})
    source = str(package.relative_to(tmp_path))
    assert not doctor._router_installed(tmp_path, {"packages": [source]})
    assert doctor._router_installed(tmp_path, {"packages": [None, "npm:other@1.0.0", source]}, True)
    outside = tmp_path / "outside"
    package.rename(outside)
    package.symlink_to(outside, target_is_directory=True)
    assert not doctor._router_installed(tmp_path, {"packages": [source]}, True)
    linked = {"packages": [source], "defaultProvider": "router", "defaultModel": "default"}
    assert check_router_startup(tmp_path, linked, dev_bundle=True).status == "fail"
    package.unlink()
    outside.rename(package)
    assert not doctor._router_installed(tmp_path, {"packages": ["other/path"]}, True)
    mixed = {"packages": [source, "npm:@nredd/pi-preset@1.0.0"]}
    assert check_owned_integrity(tmp_path, mixed, None, dev_bundle=True).status == "warn"
    write_json(
        tmp_path / "subscription-router.json",
        {"profiles": {"default": {"chain": [{"model": "anthropic/claude"}]}}},
    )
    write_json(tmp_path / "subagents.json", {"modelTiers": {"default": ["router/default"]}})
    settings = {"packages": [source], "defaultProvider": "router", "defaultModel": "default"}
    assert check_router_startup(tmp_path, settings, dev_bundle=True).status == "pass"
    assert check_model_tiers(tmp_path, settings, dev_bundle=True).status == "pass"
    write_json(bundle, {"packages": {}})
    assert check_owned_integrity(tmp_path, {"packages": [source]}, None, dev_bundle=True).status == "fail"
    assert not doctor._router_installed(tmp_path, {"packages": [source]}, True)
    write_dev_archive(root, name, "1.0.0")
    write_json(lock, {"packages": []})
    assert check_owned_integrity(tmp_path, {"packages": [source]}, None, dev_bundle=True).status == "fail"
    write_json(manifest, {"name": name})
    assert check_owned_integrity(tmp_path, {"packages": [source]}, None, dev_bundle=True).status == "fail"


OWNED_SPELLINGS: list[Any] = [
    "npm:@nredd/pi-preset",
    {"source": "npm:@nredd/pi-preset"},
    "git:github.com/nredd/pi-subagents@v0.1.0",
    {"source": "git:github.com/nredd/rpiv-todo", "skills": []},
    "git:github.com/nredd/pi-subagents.git@v0.1.0",
    "https://github.com/nredd/pi-subagents@v0.1.0",
    "git:github.com/NREDD/rpiv-todo@v1",
    "git:github.com/nredd/pi-subscription-router@v1.0.0",
    "npm:@NREDD/pi-preset@1.0.0",
    {"source": "https://github.com/Nredd/x.git", "extensions": []},
    "npm:@nredd/pi-preset@latest",
    "npm:@nredd/pi-preset@^0.22.0",
    "npm:@nredd/pi-preset@*",
    {"source": "npm:@nredd/pi-preset@~1", "skills": []},
    "npm:@nredd/pi-preset@",
]


@pytest.mark.parametrize("extra", OWNED_SPELLINGS)
def test_strict_fails_owned_entry_without_snapshot_pin(tmp_path: Path, extra: Any) -> None:
    """Any spelling mentioning `nredd` is owned and must be a snapshot-backed npm pin."""
    agent, pin_path, schema, env = _strict_agent(tmp_path)
    write_json(
        agent / "settings.json",
        {"packages": ["npm:@nredd/pi-subagents@0.22.0-nredd.10", extra]},
    )
    kwargs: dict[str, Any] = {"pin_path": pin_path, "schema_path": schema, "env": env}
    for strict in (False, True):
        results = {item.name: item for item in run_doctor(agent, strict=strict, **kwargs)}
        result = results["owned-integrity"]
        assert result.status == "fail"
        assert "not pinned to an exact snapshot version" in result.reason


@pytest.mark.parametrize(
    "source",
    [
        "git:github.com/nredd/x\n-injected",
        "npm:@nredd/\x1b[31mred",
        "npm:@nredd/\x1b[31mred@1.0.0",
    ],
)
def test_owned_identity_in_every_failure_is_escaped(tmp_path: Path, source: str) -> None:
    """Control characters inside the identity appear escaped in shape and evidence failures."""
    result = check_owned_integrity(tmp_path, {"packages": [source]}, [])
    assert result.status == "fail"
    assert "\n" not in result.reason
    assert "\x1b" not in result.reason
    if source.startswith("npm:"):
        assert "\\x1b[31mred" in result.reason
    else:
        assert "injected" not in result.reason


def test_owned_identity_in_failure_is_capped(tmp_path: Path) -> None:
    """A very long owned identity is capped in the failure text."""
    long_name = "npm:@nredd/" + "x" * 500
    for source in (long_name, long_name + "@1.0.0"):
        result = check_owned_integrity(tmp_path, {"packages": [source]}, [])
        assert result.status == "fail"
        assert len(result.reason) < 200


def test_owned_identity_in_install_failures_is_escaped(tmp_path: Path) -> None:
    """Not-installed, version and integrity failures use the same capped, escaped label."""
    name = "@nredd/\x1b[31mred"
    # `model_construct` skips the snapshot schema, which would reject the control character.
    evidence = [OwnedPackageEvidence.model_construct(package=f"{name}@1.0.0", integrity=INTEGRITY_A)]
    settings = {"packages": [f"npm:{name}@1.0.0"]}
    lock = _lockfile(tmp_path)
    for packages in (
        {},
        {f"node_modules/{name}": {"version": "9.9.9", "integrity": INTEGRITY_A}},
        {f"node_modules/{name}": {"version": "1.0.0", "integrity": INTEGRITY_B}},
    ):
        write_json(lock, {"packages": packages})
        result = check_owned_integrity(tmp_path, settings, evidence)
        assert result.status == "fail"
        assert "\x1b" not in result.reason
        assert "\\x1b[31mred" in result.reason


@pytest.mark.parametrize("extra", OWNED_SPELLINGS)
def test_owned_entry_shape_fails_without_a_pin(tmp_path: Path, extra: Any) -> None:
    """The exact-pin shape check needs no snapshot, so it fails closed even when `--pin` is absent."""
    agent, _pin_path, schema, env = _strict_agent(tmp_path)
    write_json(agent / "settings.json", {"packages": [extra]})
    for strict in (False, True):
        results = {item.name: item for item in run_doctor(agent, schema_path=schema, env=env, strict=strict)}
        assert results["owned-integrity"].status == "fail"
        assert "not pinned to an exact snapshot version" in results["owned-integrity"].reason

    # Well-formed owned pins without a snapshot still only skip.
    write_json(agent / "settings.json", {"packages": ["npm:@nredd/pi-subagents@0.22.0-nredd.10"]})
    assert _statuses(run_doctor(agent, schema_path=schema, env=env))["owned-integrity"] == "skip"


@pytest.mark.parametrize(
    "version",
    [
        "^1.0.0",
        "~1",
        "latest",
        "1.x",
        ">=1",
        "*",
        "",
        "1.2",
        "01.2.3",
        "v1.2.3",
        "1\u0660.0.0",
        "1.0.0-\u0661a",
    ],
)
def test_non_exact_owned_version_fails_without_a_snapshot(tmp_path: Path, version: str) -> None:
    """Ranges, tags, wildcards and empty versions fail the shape check with and without evidence."""
    settings = {"packages": [f"npm:@nredd/pi-preset@{version}"]}
    evidence = [OwnedPackageEvidence(package="@nredd/pi-preset@1.0.0", integrity=INTEGRITY_B)]
    for owned_evidence in (None, evidence):
        result = check_owned_integrity(tmp_path, settings, owned_evidence)
        assert result.status == "fail"
        assert "not pinned to an exact snapshot version" in result.reason


@pytest.mark.parametrize("version", ["0.22.0-nredd.10", "1.2.3+build", "1.0.0", "2.0.0-rc.1+sha.5114f85"])
def test_exact_owned_versions_pass_the_shape_check(tmp_path: Path, version: str) -> None:
    """Full semver (prerelease and build metadata) is an exact pin: skip without, warn with evidence."""
    settings = {"packages": [f"npm:@nredd/pi-preset@{version}"]}
    assert check_owned_integrity(tmp_path, settings, None).status == "skip"
    # `model_construct`: the snapshot schema itself does not accept build metadata in evidence ids.
    evidence = [
        OwnedPackageEvidence.model_construct(package=f"@nredd/pi-preset@{version}", integrity=INTEGRITY_B)
    ]
    assert check_owned_integrity(tmp_path, settings, evidence).status == "warn"  # no npm lockfile


def test_missing_packages_key_is_empty_but_non_list_fails(tmp_path: Path) -> None:
    """No `packages` key means no owned packages; a present non-list value is malformed."""
    evidence: list[OwnedPackageEvidence] = []
    assert check_owned_integrity(tmp_path, {}, evidence).status == "warn"
    assert check_owned_integrity(tmp_path, {"packages": []}, evidence).status == "warn"
    assert check_owned_integrity(tmp_path, {"packages": "x"}, evidence).status == "fail"
    # A present non-list value is malformed even without a snapshot (no `--pin`).
    for bad in ("x", {"a": 1}, 3, None):
        assert check_owned_integrity(tmp_path, {"packages": bad}, None).status == "fail"
    assert check_owned_integrity(tmp_path, {}, None).status == "skip"


def test_non_owned_lookalike_is_ignored(tmp_path: Path) -> None:
    """Entries that do not mention `nredd` are never owned, next to a verified owned package."""
    agent, pin_path, schema, env = _strict_agent(tmp_path)
    write_json(
        agent / "settings.json",
        {"packages": ["npm:@nredd/pi-subagents@0.22.0-nredd.10", "npm:@acme/x", "npm:@acme/y@1.0.0"]},
    )
    results = run_doctor(agent, pin_path=pin_path, schema_path=schema, env=env, strict=True)
    assert _statuses(results)["owned-integrity"] == "pass"


def test_missing_lockfile_still_checks_snapshot_evidence(tmp_path: Path) -> None:
    """An owned id absent from the snapshot fails even without an npm lockfile; present ids only warn."""
    agent, pin_path, schema, env = _strict_agent(tmp_path)
    _no_lockfile(agent)
    kwargs: dict[str, Any] = {"pin_path": pin_path, "schema_path": schema, "env": env}
    assert _statuses(run_doctor(agent, **kwargs))["owned-integrity"] == "warn"

    write_json(
        agent / "settings.json",
        {"packages": ["npm:@nredd/pi-subagents@0.22.0-nredd.10", "npm:@nredd/pi-unknown@1.0.0"]},
    )
    result = {item.name: item for item in run_doctor(agent, **kwargs)}["owned-integrity"]
    assert result.status == "fail"
    assert "no snapshot evidence" in result.reason


def test_owned_integrity_only_retired_entries_is_not_reported_as_unselected(tmp_path: Path) -> None:
    """Retired-only owned entries fail instead of the misleading 'no owned npm packages selected'."""
    agent, pin_path, schema, env = _strict_agent(tmp_path)
    write_json(agent / "settings.json", {"packages": ["git:github.com/nredd/pi-plan-mode@v1.0.0"]})
    results = run_doctor(agent, pin_path=pin_path, schema_path=schema, env=env)
    result = {item.name: item for item in results}["owned-integrity"]
    assert result.status == "fail"
    assert "no owned npm packages" not in result.reason


def test_strict_green_when_every_required_check_verifies_items(tmp_path: Path) -> None:
    """With schema, pin, lockfile and tiers all present, strict passes and reports verified counts."""
    agent, pin_path, schema, env = _strict_agent(tmp_path)
    results = run_doctor(agent, pin_path=pin_path, schema_path=schema, env=env, strict=True)
    assert _statuses(results) == {
        "stack-shape": "pass",
        "managed-settings": "skip",
        "retired-sources": "pass",
        "enterprise-manifest": "skip",
        "settings-keys": "pass",
        "owned-integrity": "pass",
        "router-startup": "skip",
        "model-tiers": "warn",
        "tier-runtime": "skip",
        "memory-pins": "skip",
    }
    assert {item.name: item.verified for item in results}["owned-integrity"] == 1
    argv = ["--agent-dir", str(agent), "--pin", str(pin_path), "--schema", str(schema), "--strict"]
    assert main(argv, env) == 0


def _lockfile(agent: Path) -> Path:
    return npm_root(agent) / ".package-lock.json"


def _no_selection(agent: Path) -> None:
    write_json(agent / "settings.json", {"packages": ["npm:third-party@1.0.0"]})


def _no_lockfile(agent: Path) -> None:
    _lockfile(agent).unlink()


def _integrity_unavailable(agent: Path) -> None:
    write_json(
        _lockfile(agent), {"packages": {"node_modules/@nredd/pi-subagents": {"version": "0.22.0-nredd.10"}}}
    )


def _empty_subagents(agent: Path) -> None:
    write_json(agent / "subagents.json", {})


def _empty_model_tiers(agent: Path) -> None:
    write_json(agent / "subagents.json", {"modelTiers": {}, "agentModels": {}})


@pytest.mark.parametrize(
    ("mutate", "check", "default_status"),
    [
        (_no_selection, "owned-integrity", "warn"),
        (_no_lockfile, "owned-integrity", "warn"),
        (_integrity_unavailable, "owned-integrity", "warn"),
        (_empty_subagents, "model-tiers", "pass"),
        (_empty_model_tiers, "model-tiers", "pass"),
    ],
)
def test_strict_fails_zero_verification_paths(
    tmp_path: Path, mutate: Any, check: str, default_status: str
) -> None:
    """Each zero-verification path keeps its default status but fails under `--strict`."""
    agent, pin_path, schema, env = _strict_agent(tmp_path)
    mutate(agent)
    kwargs: dict[str, Any] = {"pin_path": pin_path, "schema_path": schema, "env": env}

    assert _statuses(run_doctor(agent, **kwargs))[check] == default_status
    strict = {item.name: item for item in run_doctor(agent, strict=True, **kwargs)}
    assert strict[check].status == "fail"
    assert "--strict" in strict[check].reason


def test_strict_critic_scenario_returns_nonzero(tmp_path: Path) -> None:
    """Valid pin and schema, no npm lockfile and an empty `subagents.json` must not exit 0 strictly."""
    agent, pin_path, schema, env = _strict_agent(tmp_path)
    _no_lockfile(agent)
    _empty_subagents(agent)
    argv = ["--agent-dir", str(agent), "--pin", str(pin_path), "--schema", str(schema)]
    assert main(argv, env) == 0
    assert main([*argv, "--strict"], env) == 1


def test_partially_unavailable_integrity_still_warns_under_strict(tmp_path: Path) -> None:
    """One verified package out of two satisfies strict; the warn stays."""
    agent, pin_path, schema, env = _strict_agent(tmp_path)
    write_json(
        agent / "settings.json",
        {"packages": ["npm:@nredd/pi-subagents@0.22.0-nredd.10", "npm:@nredd/pi-preset@1.0.0"]},
    )
    write_json(
        _lockfile(agent),
        {
            "packages": {
                "node_modules/@nredd/pi-subagents": {"version": "0.22.0-nredd.10", "integrity": INTEGRITY_A},
                "node_modules/@nredd/pi-preset": {"version": "1.0.0"},
            }
        },
    )
    results = run_doctor(agent, pin_path=pin_path, schema_path=schema, env=env, strict=True)
    assert _statuses(results)["owned-integrity"] == "warn"


def test_doctor_stack_pin_failure_never_echoes_snapshot_values(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """A cached snapshot carrying a sentinel value fails without the sentinel reaching output."""
    raw, pin = make_snapshot_bytes()
    document = json.loads(raw)
    document["schema_version"] = "SENTINEL-do-not-echo"
    poisoned = json.dumps(document).encode()
    pin = pin.model_copy(update={"snapshot_sha256": hashlib.sha256(poisoned).hexdigest()})
    pin_path = write_pin(tmp_path / "pin.json", pin)
    cache = tmp_path / "cache"
    cache.mkdir()
    (cache / f"{pin.snapshot_sha256}.json").write_bytes(poisoned)
    agent = tmp_path / "agent"
    write_json(agent / "settings.json", {"packages": []})

    env = {"PI_STACK_CACHE": str(cache)}
    assert main(["--agent-dir", str(agent), "--pin", str(pin_path), "--json"], env) == 1
    captured = capsys.readouterr()
    assert "stack-pin" in captured.out
    assert "SENTINEL" not in captured.out + captured.err


@pytest.mark.parametrize("mode", [[], ["--json"]], ids=["text", "json"])
@pytest.mark.parametrize("unreadable", [False, True], ids=["missing", "unreadable"])
@pytest.mark.parametrize(
    ("row", "reason"),
    [
        ("settings", "filesystem or URL unavailable"),
        ("settings-keys", "filesystem or URL unavailable"),
        ("stack-pin", "filesystem or URL unavailable"),
        ("cache", "filesystem or URL unavailable"),
        ("dev-stack", "filesystem or URL unavailable"),
        ("memory-pins", "filesystem or URL unavailable"),
    ],
)
def test_doctor_filesystem_failures_withhold_paths(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    mode: list[str],
    unreadable: bool,
    *,
    row: str,
    reason: str,
) -> None:
    """Missing and unreadable fixture inputs fail in both formats without echoing any path.

    Parameters:
        tmp_path (Path): isolated filesystem root.
        capsys (pytest.CaptureFixture[str]): captured output.
        mode (list[str]): output format arguments.
        unreadable (bool): whether to create an unreadable input.
        row (str): input fixture selector.
        reason (str): expected failure reason.
    """
    if unreadable and os.geteuid() == 0:
        pytest.skip("root can read mode-zero files")
    root = tmp_path / "local-path-canary"
    agent = root / "agent"
    agent.mkdir(parents=True)
    args = ["--agent-dir", str(agent), *mode]
    env: dict[str, str] = {}
    target = root / "input.json"
    if row != "settings":
        write_json(agent / "settings.json", {"packages": ["npm:pi-memory", "npm:pi-deferred-context-engine"]})
    if row == "settings":
        target = agent / "settings.json"
    elif row == "settings-keys":
        args += ["--schema", str(target)]
    elif row == "stack-pin":
        args += ["--pin", str(target)]
    elif row == "cache":
        _, pin = make_snapshot_bytes()
        args += ["--pin", str(write_pin(root / "pin.json", pin))]
        env["PI_STACK_CACHE"] = str(root)
        target = root / f"{pin.snapshot_sha256}.json"
        row = "stack-pin"
    elif row == "dev-stack":
        args += ["--stack", str(target)]
    else:
        env["PI_DEFERRED_TOOLS_CONFIG"] = str(target)
    if unreadable:
        write_json(target, {}).chmod(0)
        with pytest.raises(PermissionError):
            target.read_bytes()
    assert main(args, env) == 1
    captured = capsys.readouterr()
    assert captured.err == ""
    assert "local-path-canary" not in captured.out
    if mode:
        assert {"name": row, "status": "fail", "reason": reason, "verified": 0} in json.loads(captured.out)[
            "checks"
        ]
    else:
        assert f"FAIL  {row}: {reason}" in captured.out.splitlines()


@pytest.mark.parametrize("mode", [[], ["--json"]], ids=["text", "json"])
def test_inaccessible_subagents_produces_row(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], mode: list[str]
) -> None:
    """An inaccessible symlink target produces fixed rows without exposing the path.

    Parameters:
        tmp_path (Path): isolated filesystem root.
        capsys (pytest.CaptureFixture[str]): captured output.
        mode (list[str]): output format arguments.
    """
    if os.geteuid() == 0:
        pytest.skip("root can search mode-zero directories")
    write_json(tmp_path / "settings.json", {})
    private = tmp_path / "local-path-canary"
    private.mkdir()
    write_json(private / "config.json", {})
    (tmp_path / "subagents.json").symlink_to(private / "config.json")
    private.chmod(0)
    try:
        assert main(["--agent-dir", str(tmp_path), *mode], {}) == 1
        captured = capsys.readouterr()
        assert captured.err == ""
        assert "local-path-canary" not in captured.out
        assert "filesystem or URL unavailable" in captured.out
    finally:
        private.chmod(0o700)


def test_main_maps_unexpected_exceptions_to_fixed_message(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Unexpected failures exit nonzero with one fixed message and no detail."""

    def explode(*_args: Any, **_kwargs: Any) -> Any:
        raise KeyError("SENTINEL-do-not-echo")

    monkeypatch.setattr(doctor, "run_doctor", explode)
    assert main(["--agent-dir", str(tmp_path)]) == 1
    captured = capsys.readouterr()
    assert captured.err == f"pi-doctor: {stack_cli.UNEXPECTED_ERROR_MESSAGE}\n"
    assert captured.out == ""


def test_read_json_object_withholds_undecodable_bytes(tmp_path: Path) -> None:
    """A non-UTF-8 config yields the fixed path-free reason."""
    agent = tmp_path / "agent"
    agent.mkdir()
    (agent / "settings.json").write_bytes(b'{"k": "\xff\xfeSENTINEL"}')
    (result,) = run_doctor(agent)
    assert (result.name, result.status, result.reason) == (
        "settings",
        "fail",
        "filesystem or URL unavailable",
    )


def test_undecodable_agent_file_reason_is_fixed_text(tmp_path: Path) -> None:
    """A non-UTF-8 agent file yields the fixed path-free reason."""
    (tmp_path / "agents").mkdir()
    (tmp_path / "agents" / "bad.md").write_bytes(b"---\nmodel: SENTINEL\xff\xfe\n---\n")
    result = check_model_tiers(tmp_path, {})
    assert result.status == "fail"
    assert result.reason == "filesystem or URL unavailable"


DEV_PERSONAL = Path(__file__).resolve().parents[3] / "release" / "stacks" / "personal.json"


def _dev_stack_agent(tmp_path: Path) -> tuple[Path, Path, dict[str, Any]]:
    """Build an agent dir whose settings equal the managed render of a dev stack copy.

    Parameters:
        tmp_path (Path): test scratch directory.

    Returns:
        tuple[Path, Path, dict[str, Any]]: agent dir, dev stack file (a bundle-style copy) and the render.
    """
    stack_file = tmp_path / "bundle" / "release" / "stacks" / "personal.json"
    stack_file.parent.mkdir(parents=True)
    stack_file.write_bytes(DEV_PERSONAL.read_bytes())
    stack = Stack.model_validate_json(stack_file.read_bytes())
    agent = tmp_path / "agent"
    local = {"packages": ["npm:@example/local-extra@1.0.0"], "lastChangelogVersion": "9.9.9"}
    rendered = render_managed_settings(stack)
    write_json(agent / "settings.json", {**rendered, "packages": [*rendered["packages"], *local["packages"]]})
    return agent, stack_file, rendered


def test_managed_settings_skips_without_a_dev_stack(tmp_path: Path) -> None:
    """The row is opt-in: no `--stack` means `skip`."""
    agent, _stack_file, _rendered = _dev_stack_agent(tmp_path)
    assert _statuses(run_doctor(agent))["managed-settings"] == "skip"


def test_managed_settings_passes_for_the_dev_render_and_tolerates_local_extras(tmp_path: Path) -> None:
    """Installed settings equal to the dev render, plus local keys and packages, are not drift."""
    agent, stack_file, rendered = _dev_stack_agent(tmp_path)
    settings = json.loads((agent / "settings.json").read_text())
    settings["packages"].append({"localMetadata": True})
    write_json(agent / "settings.json", {**settings, "someLocalKey": 1})
    result = {item.name: item for item in run_doctor(agent, stack_path=stack_file)}["managed-settings"]
    assert result.status == "pass"
    assert result.verified == len(rendered["packages"]) + len(rendered) - 1


@pytest.mark.parametrize("drift", ["missing", "version", "setting", "duplicate"])
def test_managed_settings_fails_on_dev_stack_drift(tmp_path: Path, drift: str) -> None:
    """Missing or changed packages and changed managed settings fail without echoing values."""
    agent, stack_file, rendered = _dev_stack_agent(tmp_path)
    settings = json.loads((agent / "settings.json").read_text())
    packages = settings["packages"]
    key = next(iter(k for k in rendered if k != "packages"))
    if drift == "missing":
        packages.pop(0)
    elif drift == "version":
        first = packages[0]
        packages[0] = (
            {**first, "source": first["source"] + "-drift"} if isinstance(first, dict) else first + "-drift"
        )
    elif drift == "setting":
        settings[key] = "SECRET-drifted-value"
    else:
        packages.append(packages[0])
    write_json(agent / "settings.json", settings)
    result = {item.name: item for item in run_doctor(agent, stack_path=stack_file)}["managed-settings"]
    assert result.status == "fail"
    assert "SECRET" not in result.reason
    assert ("differs" in result.reason) or ("missing" in result.reason)


def test_managed_settings_fails_closed_on_bad_inputs(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """An invalid dev stack or non-array `packages` fails; `--stack` conflicts with `--pin`."""
    agent, stack_file, _rendered = _dev_stack_agent(tmp_path)
    bad = write_json(tmp_path / "bad.json", {"schema_version": 1})
    results = {item.name: item for item in run_doctor(agent, stack_path=bad)}
    assert results["dev-stack"].status == "fail"
    assert results["managed-settings"].status == "skip"
    write_json(agent / "settings.json", {"packages": "nope"})
    assert _statuses(run_doctor(agent, stack_path=stack_file))["managed-settings"] == "fail"
    with pytest.raises(SystemExit) as error:
        main(["--agent-dir", str(agent), "--stack", str(stack_file), "--pin", str(tmp_path / "pin.json")])
    assert error.value.code == 2
    assert "argument --stack: not allowed with argument --pin" in capsys.readouterr().err


def test_managed_settings_cli_reports_drift(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """`pi-doctor --stack` reports PASS on the render and exits 1 with a `managed-settings` FAIL on drift."""
    agent, stack_file, _rendered = _dev_stack_agent(tmp_path)
    argv = ["--agent-dir", str(agent), "--stack", str(stack_file)]
    main(argv, {})
    assert "PASS  managed-settings:" in capsys.readouterr().out
    settings = json.loads((agent / "settings.json").read_text())
    settings["packages"].pop(0)
    write_json(agent / "settings.json", settings)
    assert main(argv, {}) == 1
    assert "FAIL  managed-settings: package" in capsys.readouterr().out


def test_managed_settings_covers_packages_a_dev_stack_adds(tmp_path: Path) -> None:
    """A dev stack with a source the release pin lacks must be installed to pass (#1586)."""
    agent, stack_file, _rendered = _dev_stack_agent(tmp_path)
    document = json.loads(stack_file.read_text())
    document["sources"].append("npm:@example/dev-only@1.0.0")
    write_json(stack_file, document)
    result = {item.name: item for item in run_doctor(agent, stack_path=stack_file)}["managed-settings"]
    assert (result.status, result.reason) == ("fail", "package 'npm:@example/dev-only' is missing")
    settings = json.loads((agent / "settings.json").read_text())
    write_json(
        agent / "settings.json",
        {**settings, "packages": [*settings["packages"], "npm:@example/dev-only@1.0.0"]},
    )
    assert _statuses(run_doctor(agent, stack_path=stack_file))["managed-settings"] == "pass"


def _to_bundle_paths(agent: Path, bundle: Path) -> None:
    """Rewrite every owned `npm:@nredd/<name>@x` package into a dev-bundle path source."""
    settings = json.loads((agent / "settings.json").read_text())
    for index, entry in enumerate(settings["packages"]):
        source = entry if isinstance(entry, str) else entry["source"]
        if not source.startswith("npm:@nredd/"):
            continue
        path = str(bundle / "node_modules" / "@nredd" / source.removeprefix("npm:@nredd/").rsplit("@", 1)[0])
        settings["packages"][index] = path if isinstance(entry, str) else {**entry, "source": path}
    write_json(agent / "settings.json", settings)


def test_managed_settings_accepts_dev_bundle_path_sources(tmp_path: Path) -> None:
    """Owned packages installed as bundle paths match their `npm:@nredd/<name>` declarations."""
    agent, stack_file, _rendered = _dev_stack_agent(tmp_path)
    _to_bundle_paths(agent, tmp_path / "bundle")
    result = {item.name: item for item in run_doctor(agent, stack_path=stack_file)}["managed-settings"]
    assert (result.status, result.reason) == ("pass", "installed settings match the managed render")


def test_managed_settings_fails_on_wrong_dev_bundle_path(tmp_path: Path) -> None:
    """A path to another package, a non-bundle path, or a path plus npm duplicate is drift."""
    agent, stack_file, _rendered = _dev_stack_agent(tmp_path)
    _to_bundle_paths(agent, tmp_path / "bundle")
    pristine = json.loads((agent / "settings.json").read_text())
    todo = str(tmp_path / "bundle" / "node_modules" / "@nredd" / "pi-todo")
    other = str(tmp_path / "bundle" / "node_modules" / "@nredd" / "pi-other")
    for mutate, expected in (
        (lambda pk: pk.__setitem__(pk.index(todo), other), "package 'npm:@nredd/pi-todo' is missing"),
        (lambda pk: pk.__setitem__(pk.index(todo), "/elsewhere/pi-todo"), "pi-todo' is missing"),
        (lambda pk: pk.append("npm:@nredd/pi-todo@2.15.0"), "package 'npm:@nredd/pi-todo' differs"),
    ):
        packages = list(pristine["packages"])
        mutate(packages)
        write_json(agent / "settings.json", {**pristine, "packages": packages})
        result = {item.name: item for item in run_doctor(agent, stack_path=stack_file)}["managed-settings"]
        assert result.status == "fail"
        assert expected in result.reason


def test_managed_settings_path_source_keeps_filters(tmp_path: Path) -> None:
    """A path source is compared on package filters: dropped or changed filters are drift."""
    agent, stack_file, _rendered = _dev_stack_agent(tmp_path)
    _to_bundle_paths(agent, tmp_path / "bundle")
    pristine = json.loads((agent / "settings.json").read_text())
    index = next(i for i, entry in enumerate(pristine["packages"]) if isinstance(entry, dict))
    entry = pristine["packages"][index]
    for changed in (entry["source"], {**entry, "extensions": ["src/other.ts"]}):
        packages = list(pristine["packages"])
        packages[index] = changed
        write_json(agent / "settings.json", {**pristine, "packages": packages})
        result = {item.name: item for item in run_doctor(agent, stack_path=stack_file)}["managed-settings"]
        assert result.status == "fail"
        assert "pi-preset' differs" in result.reason


@pytest.mark.parametrize(
    ("source", "accepted"),
    [
        ("/abs/bundle/node_modules/@nredd/pi-todo", True),
        ("./bundle/node_modules/@nredd/pi-todo", True),
        ("bundle/node_modules/@nredd/pi-todo", True),
        ("~/bundle/node_modules/@nredd/pi-todo", False),
        ("bundle/node_modules/@nredd/pi-todo/", False),
        ("node_modules/@nredd/pi-todo", False),
        ("/node_modules/@nredd/pi-todo", False),
        ("/abs/SENTINEL:bundle/node_modules/@nredd/pi-todo", False),
        ("\ufeffbundle/node_modules/@nredd/pi-todo", False),
        ("/abs/SENTINEL\u00a0bundle/node_modules/@nredd/pi-todo", False),
        ("hop/../bundle/node_modules/@nredd/pi-todo", False),
        ("a/./b/node_modules/@nredd/pi-todo", False),
        ("././bundle/node_modules/@nredd/pi-todo", False),
        ("bundle//node_modules/@nredd/pi-todo", False),
        ("//bundle/node_modules/@nredd/pi-todo", False),
        ("bundle/node_modules/@nredd/..", False),
        ("bundle/node_modules/@other/pi-todo", False),
        ("bundle/modules/@nredd/pi-todo", False),
        ("git:github.com/x/node_modules/@nredd/pi-todo", False),
    ],
)
def test_managed_settings_local_source_spellings(tmp_path: Path, source: str, accepted: bool) -> None:
    """The row accepts only allowlisted local sources with the bundle layout."""
    agent, stack_file, settings = _dev_stack_agent(tmp_path)
    index = next(
        i for i, entry in enumerate(settings["packages"]) if str(entry).startswith("npm:@nredd/pi-todo@")
    )
    settings["packages"][index] = source
    write_json(agent / "settings.json", settings)
    result = doctor.check_managed_settings(agent, settings, doctor.read_dev_stack(stack_file))
    expected = (
        ("pass", "installed settings match the managed render")
        if accepted
        else ("fail", "package 'npm:@nredd/pi-todo' is missing")
    )
    assert (result.status, result.reason) == expected


@pytest.mark.parametrize(("expected", "actual"), [(True, True), (True, 1), (False, False), (False, 0)])
def test_managed_settings_compares_nested_json_types(
    tmp_path: Path, expected: bool, actual: bool | int
) -> None:
    """Bool and number differ inside nested arrays and objects; extra object keys are tolerated."""
    agent, stack_file, settings = _dev_stack_agent(tmp_path)
    document = json.loads(stack_file.read_text())
    document["settings"]["example"] = {"nested": [{"enabled": expected, "count": 1}]}
    write_json(stack_file, document)
    settings["example"] = {"nested": [{"enabled": actual, "count": 1.0}], "local": False}
    result = doctor.check_managed_settings(agent, settings, doctor.read_dev_stack(stack_file))
    verdict = (
        ("pass", "installed settings match the managed render")
        if actual is expected
        else ("fail", "setting 'example' differs")
    )
    assert (result.status, result.reason) == verdict


@pytest.mark.parametrize("case", ["mapped", "unmapped", "no-record", "no-table", "bad-record"])
def test_managed_settings_maps_bundle_extension_selectors(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], case: str
) -> None:
    """Only explicit extension selectors map; both CLI flags can run their independent checks."""
    agent, stack_file, _rendered = _dev_stack_agent(tmp_path)
    root = agent / "bundle"
    name = "@nredd/pi-preset"
    source = _make_dev_bundle(root, name)
    manifest = root / "manifest.json"
    bundle = json.loads(manifest.read_text())
    legacy = "extensions/expanded-footer.ts"
    mapped = "src/index.ts"
    document = json.loads(stack_file.read_text())
    preset = next(item for item in document["sources"] if isinstance(item, dict))
    preset["extensions"] = [legacy, "extensions/*.ts"]
    preset["skills"] = []
    write_json(stack_file, document)
    settings = render_managed_settings(doctor.read_dev_stack(stack_file))
    index = next(i for i, entry in enumerate(settings["packages"]) if isinstance(entry, dict))
    entry = settings["packages"][index]
    if case == "no-record":
        bundle["packages"].pop(name)
    elif case == "no-table":
        bundle.pop("packages")
    else:
        bundle["packages"][name]["filter_mapping"] = {legacy: mapped} if case != "bad-record" else []
    write_json(manifest, bundle)
    settings["packages"][index] = {
        **entry,
        "source": source.relative_to(agent).as_posix(),
        "extensions": [mapped, "extensions/*.ts"] if case != "unmapped" else entry["extensions"],
    }
    write_json(agent / "settings.json", settings)
    main(["--agent-dir", str(agent), "--stack", str(stack_file), "--dev-bundle", "--json"], {})
    checks = {row["name"]: row for row in json.loads(capsys.readouterr().out)["checks"]}
    if case == "mapped":
        assert checks["managed-settings"]["status"] == "pass"
        assert checks["owned-integrity"]["status"] == "warn"
    else:
        assert checks["managed-settings"]["status"] == "fail"
        assert checks["managed-settings"]["reason"] == "package 'npm:@nredd/pi-preset' differs"
