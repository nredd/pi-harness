"""Explicit-stack validation and isolation tests; no Pi process or live state.

References:
- https://docs.pydantic.dev/latest/concepts/strict_mode/
- https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import runpy
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from pi_release.doctor import check_settings_keys
from pi_release.release import release_asset_url, release_checksums, verify_root_overrides
from pi_release.stack import (
    PRESET_IDENTITY,
    LocalStackDocument,
    PackageSource,
    Stack,
    canonical_stack_bytes,
    derive_local_stack,
    find_package,
    installed_identities,
    load_stack,
    localize_source,
    package_directory,
    package_manifest,
    source_string,
    stack_digest,
    validate_release_identity,
    validate_shipped_stack,
)
from pi_release.upstream_inputs import ReviewedPin
from pydantic import ValidationError

from harness import sandbox
from harness.paths import pi_command
from harness.stack_fixture import FIXTURE_PATH, golden_fixture, golden_stack

CORE = {
    "tag": "v1.3.0-nredd.7",
    "integrity": {
        "earendil-works-pi-coding-agent-1.3.0.tgz": (
            "16479a0cb393c7820d8b1fbcdc5c941ceb5a271dc64ecb4b8be6574df3a2e617"
        ),
        "earendil-works-pi-tui-1.3.0.tgz": (
            "dd8ac6c221bfd8e76fcc5b93418ba8feffd63dd705bde814aea6d4b1b46938e0"
        ),
    },
}


def stack_document(**overrides: Any) -> dict[str, Any]:
    """Return a minimal valid stack document with selective test overrides.

    Parameters:
        **overrides (Any): document fields to replace.

    Returns:
        dict[str, Any]: strict stack document fixture.
    """
    return {"schema_version": 1, "name": "unit", "core": CORE, "sources": ["./pkg"]} | overrides


@pytest.mark.parametrize(
    "change",
    [
        {"name": ""},
        {"name": "../escape"},
        {"sources": []},
        {"sources": ["npm:pkg"]},
        {"sources": ["npm:pkg@latest"]},
        {"sources": ["git:github.com/x/y"]},
        {"sources": ["git:github.com/x/y@main"]},
        {"sources": ["~/code/pkg"]},
        {"sources": ["./pkg", "./pkg"]},
        {"sources": ["./pkg", {"source": "./pkg", "skills": []}]},
        {"sources": [{"source": "./pkg"}, {"source": "./pkg", "themes": []}]},
        {"sources": [{"source": "npm:pkg@latest"}]},
        {"sources": [{"source": "~/pkg"}]},
        {"sources": [{"source": ""}]},
        {"sources": [{"source": 12}]},
        {"sources": [{"skills": []}]},
        {"sources": [{"source": "./pkg", "agents": []}]},
        {"sources": [{"source": "./pkg", "autoload": False}]},
        {"sources": [{"source": "./pkg", "extensions": None}]},
        {"sources": [{"source": "./pkg", "skills": "skills/*"}]},
        {"sources": [{"source": "./pkg", "prompts": [False]}]},
        {"sources": [{"source": "./pkg", "themes": [1]}]},
        {"sources": [{"source": "./pkg", "extensions": {}}]},
        {"settings": {"packages": []}},
        {"unknown": True},
        {"name": 123},
        {"disabled_extensions": {"./missing": "unlisted"}},
        {"disabled_extensions": {"./pkg": ""}},
        {"disabled_extensions": {"./pkg": "   "}},
    ],
)
def test_stack_rejects_implicit_or_ambiguous_inputs(change: dict[str, Any]) -> None:
    """Reject invalid source shapes, floating identities and implicit machine state.

    Parameters:
        change (dict[str, Any]): invalid overlay on a minimal explicit stack.
    """
    with pytest.raises(ValidationError):
        Stack.model_validate(stack_document() | change)


@pytest.mark.parametrize(
    ("settings", "path"),
    [
        ({"temperature": 1.0}, "$.settings.temperature"),
        ({"model": {"temperature": [1.0]}}, "$.settings.model.temperature[0]"),
        ({"model": {"a.b": [1.0]}}, '$.settings.model["a.b"][0]'),
        ({"number": float("nan")}, "$.settings.number"),
        ({"number": float("inf")}, "$.settings.number"),
        ({"number": float("-inf")}, "$.settings.number"),
    ],
)
def test_stack_rejects_floats_in_settings(settings: dict[str, Any], path: str) -> None:
    """Reject floats before Python and JavaScript can canonicalize them differently.

    Parameters:
        settings (dict[str, Any]): settings overlay containing a float.
        path (str): expected JSON path in the validation error.
    """
    with pytest.raises(ValidationError, match=rf"Float at `{re.escape(path)}` is not supported"):
        Stack.model_validate(stack_document(settings=settings))


@pytest.mark.parametrize(
    ("value", "path"),
    [
        (2**53, "$.settings.number"),
        (-(2**53), "$.settings.number"),
        ({"nested": {"number": [2**53]}}, "$.settings.nested.number[0]"),
        ({"nested": {"number": [-(2**53)]}}, "$.settings.nested.number[0]"),
    ],
)
def test_stack_rejects_unsafe_integers_in_settings(value: Any, path: str) -> None:
    """Reject integers JavaScript cannot parse and reproduce exactly.

    Parameters:
        value (Any): unsafe integer or nested container containing one.
        path (str): expected JSON path in the validation error.
    """
    settings = value if isinstance(value, dict) else {"number": value}
    with pytest.raises(ValidationError, match=rf"Integer at `{re.escape(path)}` is outside"):
        Stack.model_validate(stack_document(settings=settings))


@pytest.mark.parametrize(
    "settings",
    [
        {"lone": "\ud800"},
        {"\ud800": "lone key"},
    ],
)
def test_stack_rejects_lone_surrogates_before_pydantic_normalizes_them(settings: dict[str, Any]) -> None:
    """Reject lone surrogates instead of silently replacing them during JSON serialization."""
    with pytest.raises(ValidationError, match=r"String at `\$\.settings.*` contains a lone surrogate"):
        Stack.model_validate(stack_document(settings=settings))


@pytest.mark.parametrize(
    ("change", "pattern"),
    [
        (
            {"sources": [{"source": "./pkg", "extensions": ["\ud800"]}]},
            r"`\$\.sources\[0\]\.extensions\[0\]`",
        ),
        ({"name": "unit\ud800"}, r"`\$\.name`"),
        ({"disabled_extensions": {"./pkg": "why\ud800"}}, r"`\$\.disabled_extensions\[\"\./pkg\"\]`"),
        ({"schema_version": 1.0}, r"`\$\.schema_version`"),
    ],
)
def test_stack_rejects_noncanonical_values_outside_settings(change: dict[str, Any], pattern: str) -> None:
    """Apply the canonical-JSON guard to every field, not only `settings`."""
    with pytest.raises(ValidationError, match=pattern):
        Stack.model_validate(stack_document(**change))


def test_stack_rejects_non_string_nested_object_keys_before_json_normalizes_them() -> None:
    """Reject nested keys that could collide after a JSON serializer stringifies them."""
    for settings in (
        {"nested": {1: "integer", "1": "string"}},
        {"nested": {True: "boolean", "true": "string"}},
    ):
        with pytest.raises(ValidationError, match=r"Object key at `\$\.settings\.nested` must be a string"):
            Stack.model_validate(stack_document(settings=settings))


def test_stack_rejects_an_integer_key_at_any_nested_depth() -> None:
    """Reject a non-string nested key even when no normalized-key collision exists."""
    with pytest.raises(ValidationError, match=r"Object key at `\$\.settings\.nested` must be a string"):
        Stack.model_validate(stack_document(settings={"nested": {1: "integer"}}))


def test_stack_accepts_bools_before_rejecting_a_later_unsafe_integer() -> None:
    """Keep bools out of the integer guard while still finding later unsafe integers."""
    with pytest.raises(ValidationError, match=r"Integer at `\$\.settings\.values\[2\]` is outside"):
        Stack.model_validate(stack_document(settings={"values": [True, False, 2**53]}))


def test_stack_accepts_canonical_scalar_and_nested_settings() -> None:
    """Accept JSON values whose Python and JavaScript encodings agree."""
    settings = {
        "false": False,
        "negative": -(2**53 - 1),
        "null": None,
        "nested": [True, 0, 2**53 - 1, {"value": 1}],
    }
    assert Stack.model_validate(stack_document(settings=settings)).settings == settings


def test_producer_canonical_fixture_is_generated_from_the_real_serializer() -> None:
    """Lock the shared fixture to the bytes and digest the producer actually emits."""
    root = Path(__file__).resolve().parents[1]
    fixture = json.loads((root / "tests/fixtures/stack-canonical-golden.json").read_bytes())
    assert fixture == golden_fixture()
    assert fixture["sha256"] == "cd9eadbcd7ae585f17b86dad2af279daf83b5e83cd98f117e0fbf55b89deea61"
    assert hashlib.sha256(canonical_stack_bytes(golden_stack())).hexdigest() == fixture["sha256"]


def test_fixture_module_entrypoint_writes_the_committed_bytes(monkeypatch: pytest.MonkeyPatch) -> None:
    """`python -m harness.stack_fixture` regenerates exactly the committed fixture, at its path.

    The write is captured so a parallel reader of the committed file never sees a truncated copy.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): captured `Path.write_text` and a fresh module import.
    """
    writes: list[tuple[Path, str]] = []
    monkeypatch.setattr(Path, "write_text", lambda path, text, *_, **__: writes.append((path, text)))
    monkeypatch.delitem(sys.modules, "harness.stack_fixture")
    runpy.run_module("harness.stack_fixture", run_name="__main__")
    assert writes == [(FIXTURE_PATH, FIXTURE_PATH.read_text())]


def test_stack_file_resolves_relative_to_document_not_cwd(tmp_path: Path) -> None:
    """Resolve local sources against the document and require real package manifests.

    Parameters:
        tmp_path (Path): private stack and local package tree.
    """
    package = tmp_path / "pkg"
    package.mkdir()
    (package / "package.json").write_text('{"name":"@test/pkg","version":"1.2.3"}')
    path = tmp_path / "stack.json"
    path.write_text(
        json.dumps(stack_document(sources=["./pkg", "npm:@scope/pkg@1.2.3", "git:github.com/x/y@v1.2.3"]))
    )
    stack = load_stack(path)
    assert stack.resolved_sources(path) == [
        str(package),
        "npm:@scope/pkg@1.2.3",
        "git:github.com/x/y@v1.2.3",
    ]
    assert (
        stack_digest(path)
        == hashlib.sha256(
            json.dumps(stack.model_dump(mode="json"), sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()
    )
    assert find_package("pkg", [str(package)], tmp_path) == package
    with pytest.raises(FileNotFoundError, match=r"no `package\.json`"):
        Stack.model_validate(stack_document(sources=["./missing"])).resolved_sources(path)


def _fork_baseline() -> dict[str, Any]:
    """Read the historical manifest only after checking its exact bytes.

    Returns:
        dict[str, Any]: Frozen fork release evidence.
    """
    root = Path(__file__).resolve().parents[3]
    path = root / "release/manifests/2026-11-18-core-nredd.13.json"
    assert path.is_file(), path
    baseline = path.read_bytes()
    assert hashlib.sha256(baseline).hexdigest() == (
        "4677bbe17d069787f11b7cc22e99061bf9351e6d301d624caedd4a7df9a49f84"
    )
    return json.loads(baseline)


def test_archived_fork_check_script_digest() -> None:
    """Check the archived package.json scripts.check bytes for the frozen fork commit."""
    (fork,) = _fork_baseline()["forks"]
    script = Path(__file__).resolve().parent / "fixtures" / f"fork-check-{fork['commit']}.txt"
    assert script.is_file(), script
    assert hashlib.sha256(script.read_bytes()).hexdigest() == (
        "e5a6b847c47bcce786f73f9ee0268872e57c5ddeab30884cbc960b91c6b6c0cd"
    )


def test_published_fork_checksums_match_baseline() -> None:
    """Keep the published release check separate from offline stack validation."""
    manifest = _fork_baseline()
    published = release_checksums(manifest["forks"][0]["tag"])
    for item in manifest["artifacts"]:
        assert published[item["url"]] == item["sha256"]


def test_stock_root_overrides_match_reviewed_pin() -> None:
    """Check the reviewed stock commit and locked root graph."""
    root = Path(__file__).resolve().parents[3]
    pin = ReviewedPin.model_validate_json((root / "release/upstream/pi-1.9.0.json").read_bytes())
    assert (pin.repository, pin.commit, pin.tag) == (
        "earendil-works/pi",
        "1a6ac0bd5f435e21e35f1f9314ac24765664820d",
        "v1.9.0",
    )
    overrides = json.loads((root / "package.json").read_bytes())["overrides"]
    assert overrides["@earendil-works/pi-coding-agent"] == "1.9.0"
    verify_root_overrides(root)


@pytest.mark.parametrize("name", ["personal", "local"])
@pytest.mark.parametrize(
    ("source", "digest"),
    [
        ("fork", "3e5cd4672d1fff30c6e0059dbad9b77a898826945668508fc79185dbbbf358ac"),
        ("stock", "3a8e441d447b328b4e371873eb8646e4b41885f25444c8531f426930e0db4fec"),
    ],
)
def test_shipped_stack_setting_keys_are_in_schema(name: str, source: str, digest: str) -> None:
    """Check selected fork settings and stock compatibility with the doctor's settings check.

    Parameters:
        name (str): shipped stack name.
        source (str): schema origin documented in the integration README.
        digest (str): exact schema SHA-256 at the reviewed commit.
    """
    root = Path(__file__).resolve().parents[3]
    stack = load_stack(root / "release/stacks" / f"{name}.json")
    schema = Path(__file__).resolve().parent / "fixtures" / f"{source}-settings.schema.json"
    assert schema.is_file(), schema
    assert hashlib.sha256(schema.read_bytes()).hexdigest() == digest
    checked = check_settings_keys(stack.settings, schema)
    assert checked.status == "pass", f"{name} ({source}): {checked.reason}"


def test_shipped_stack_is_semantically_valid_and_matches_the_core_gitlink() -> None:
    """Validate exact pins, exclusions, core identity and the generated local selection."""
    root = Path(__file__).resolve().parents[1]
    personal_path = root.parents[1] / "release/stacks/personal.json"
    personal = load_stack(personal_path)
    local = load_stack(root.parents[1] / "release/stacks/local.json")

    validate_shipped_stack(personal)
    # Read the committed gitlink, not the potentially absent or unrelated submodule checkout.
    entry = subprocess.check_output(
        ["/usr/bin/git", "--no-replace-objects", "-C", str(root.parents[1]), "ls-tree", "HEAD", "forks/pi"],
        env={key: value for key, value in os.environ.items() if not key.startswith("GIT_")},
        stderr=subprocess.STDOUT,
        text=True,
    )
    manifest = _fork_baseline()
    (fork,) = manifest["forks"]
    assert entry == f"160000 commit {fork['commit']}\tforks/pi\n"
    checksums = {item["url"]: item["sha256"] for item in manifest["artifacts"]}
    assert len(checksums) == 4
    validate_release_identity(personal, fork["tag"], checksums)
    assert local.core.tag == fork["tag"]
    # Local is personal with each owned npm package and each nredd fork tag swapped for its
    # workspace path, in order, except the footer-only preset: local moves the full unfiltered
    # preset last.
    localized = [localize_source(source_string(source)) for source in personal.sources]
    preset = localize_source(f"npm:{PRESET_IDENTITY}@0.0.0")
    expected = [source for source in localized if source != preset] + [preset]
    assert [source_string(source) for source in local.sources] == expected, (
        f"local derivation diverged from personal: {expected}"
    )
    assert len(local.sources) == len(personal.sources)
    assert local.settings == personal.settings
    assert local.disabled_extensions == {
        localize_source(key): reason for key, reason in (personal.disabled_extensions or {}).items()
    }
    for stack in (personal, local):
        sources = {source_string(source) for source in stack.sources}
        for key, reason in (stack.disabled_extensions or {}).items():
            assert key in sources, f"{stack.name}: exclusion '{key}' names no source"
            assert reason.strip(), f"{stack.name}: exclusion '{key}' has no reason"
    assert isinstance(personal.sources[0], PackageSource)
    assert local.sources[-1] == "../../packages/preset"
    local_sources = [source_string(source) for source in local.sources]
    assert all(not source.startswith("git:github.com/nredd/") for source in local_sources)
    assert all(not source.startswith("npm:@nredd/") for source in local_sources)
    third_party = [
        source_string(source)
        for source in personal.sources
        if not source_string(source).startswith(("npm:@nredd/", "git:github.com/nredd/"))
    ]
    assert [source for source in local_sources if not source.startswith("../../")] == third_party
    for stack in (personal, local):
        declared = {source_string(source) for source in stack.sources}
        assert stack.disabled_extensions.keys() <= declared
        assert all(reason.strip() for reason in stack.disabled_extensions.values())
    assert (
        stack_digest(root.parents[1] / "release/stacks/local.json")
        == hashlib.sha256(
            json.dumps(local.model_dump(mode="json"), sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()
    )


@pytest.mark.parametrize(
    ("core", "message"),
    [
        ({"tag": "v1.3.0", "integrity": CORE["integrity"]}, "tag"),
        ({"tag": CORE["tag"], "integrity": {"bad.txt": "0" * 64}}, "filename"),
        ({"tag": CORE["tag"], "integrity": {"good.tgz": "bad"}}, "SHA-256"),
    ],
)
def test_core_release_rejects_malformed_identities(core: dict[str, Any], message: str) -> None:
    """Reject malformed tags, filenames and digests before release verification."""
    with pytest.raises(ValidationError, match=message):
        Stack.model_validate(stack_document(core=core))


def test_local_derivation_rejects_missing_or_duplicate_presets() -> None:
    """Require one personal preset before deriving the development preset."""
    without_preset = Stack.model_validate(stack_document(name="personal", sources=["npm:pi-memory@0.4.2"]))
    duplicate_preset = Stack.model_validate(
        stack_document(name="personal", sources=["npm:@nredd/pi-preset@0.2.0", "npm:@nredd/pi-preset@0.2.1"])
    )
    for personal in (without_preset, duplicate_preset):
        with pytest.raises(ValueError, match="exactly one"):
            derive_local_stack(personal)


def test_local_descriptor_and_personal_file_fail_closed(tmp_path: Path) -> None:
    """Reject malformed descriptors and missing or nested personal documents."""
    with pytest.raises(ValidationError):
        LocalStackDocument.model_validate(
            {"schema_version": 1, "name": "personal", "derived_from": "personal.json"}
        )
    with pytest.raises(ValidationError):
        LocalStackDocument.model_validate(
            {"schema_version": 1, "name": "local", "derived_from": "personal.json", "extra": True}
        )
    descriptor = tmp_path / "local.json"
    descriptor.write_text(json.dumps({"schema_version": 1, "name": "local", "derived_from": "personal.json"}))
    with pytest.raises(FileNotFoundError):
        load_stack(descriptor)
    (tmp_path / "personal.json").write_text(descriptor.read_text())
    with pytest.raises(ValidationError):
        load_stack(descriptor)


@pytest.mark.parametrize(
    ("source", "local"),
    [
        ("npm:@nredd/pi-session-kit@0.7.0", "../../packages/session-kit"),
        ("npm:@nredd/pi-preset@0.2.0", "../../packages/preset"),
        ("npm:@nredd/pi-subagents@0.22.0-nredd.6", "../../packages/subagents"),
        ("npm:@nredd/pi-todo@2.13.10", "../../packages/todo"),
        ("npm:@nredd/pi-plan-mode@0.59.3-nredd.2", "../../packages/plan-mode"),
        ("npm:@nredd/pi-computer-use@0.5.2", "../../packages/computer-use"),
        ("npm:pi-memory@0.4.2", "npm:pi-memory@0.4.2"),
        ("npm:@gotgenes/pi-anthropic-auth@3.4.3", "npm:@gotgenes/pi-anthropic-auth@3.4.3"),
        ("git:github.com/someone/pi-subagents@v1.0.0", "git:github.com/someone/pi-subagents@v1.0.0"),
    ],
)
def test_localize_source_maps_only_owned_identities(source: str, local: str) -> None:
    """Pin the owned-package and fork mappings with literal inputs, independent of the stacks.

    Parameters:
        source (str): personal stack source.
        local (str): expected local development source.
    """
    assert localize_source(source) == local


def test_semantic_validators_reject_tampered_stack_documents() -> None:
    """Exercise the shipped and release validators without literal package pin tables."""
    personal = Stack.model_validate(stack_document(name="personal", sources=["npm:@nredd/pi-preset@0.2.0"]))
    with pytest.raises(ValueError, match="local path"):
        validate_shipped_stack(Stack.model_validate(stack_document(name="personal")))
    with pytest.raises(ValueError, match=r"^Shipped stack must be named 'personal'$"):
        validate_shipped_stack(Stack.model_validate(stack_document(sources=["npm:@nredd/pi-preset@0.2.0"])))
    with pytest.raises(ValueError, match="does not match Gitlink tag"):
        validate_release_identity(personal, "v1.3.0-nredd.6", {})
    wrong = {release_asset_url("v1.3.0-nredd.7", "good.tgz"): "0" * 64}
    with pytest.raises(ValueError, match="integrity does not match"):
        validate_release_identity(personal, "v1.3.0-nredd.7", wrong)


def test_no_pi_path_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    """Require an explicit CLI command instead of discovering the owner's installation.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): control the explicit PI_BIN input.
    """
    monkeypatch.delenv("PI_BIN", raising=False)
    with pytest.raises(FileNotFoundError, match="explicit `PI_BIN`"):
        pi_command()
    monkeypatch.setenv("PI_BIN", "/tmp/node /tmp/candidate.js")
    assert pi_command() == ["/tmp/node", "/tmp/candidate.js"]


def test_installer_uses_pi_install_then_overlay(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Verify install isolation, evidence and fixture policy without launching Pi.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): replace the installer and plant forbidden environment values.
        tmp_path (Path): private package-set document and installation roots.
    """
    stack_path = tmp_path / "stack.json"
    stack_path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "name": "fixture",
                "core": CORE,
                "sources": ["npm:one@1.2.3", "git:github.com/x/two@v1.2.3"],
                "settings": {"quietStartup": True},
                "disabled_extensions": {"git:github.com/x/two@v1.2.3": "GUI needs TCC"},
            }
        )
    )
    calls: list[list[str]] = []
    monkeypatch.setenv("PI_BIN", "/explicit/pi")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "must-not-leak")
    monkeypatch.setenv("NODE_OPTIONS", "must-not-leak")

    def fake_install(argv: list[str], *, cwd: Path, env: dict[str, str], **kwargs: Any) -> str:
        """Model installer writes only, never launch Pi.

        Parameters:
            argv (list[str]): expected explicit Pi installation command.
            cwd (Path): private installation working directory.
            env (dict[str, str]): scrubbed installer environment.
            **kwargs (Any): subprocess capture and deadline options.

        Returns:
            str: simulated installer output.
        """
        assert cwd.is_dir()
        assert "ANTHROPIC_API_KEY" not in env
        assert "NODE_OPTIONS" not in env
        assert env["HOME"].startswith(str(tmp_path))
        assert env["PI_OFFLINE"] == "0"
        assert "shims" not in env["PATH"]
        assert kwargs["timeout"] == 600
        calls.append(argv)
        agent = Path(env["PI_CODING_AGENT_DIR"])
        source = argv[-1]
        assert env.get("npm_config_ignore_scripts") == ("true" if source.startswith("git:") else None)
        target = agent / ("npm/node_modules/one" if source.startswith("npm:") else "git/github.com/x/two")
        target.mkdir(parents=True)
        (target / "package.json").write_text(
            json.dumps({"name": "one" if source.startswith("npm:") else "two", "version": "1.2.3"})
        )
        settings = json.loads((agent / "settings.json").read_text())
        settings["packages"] = [*settings.get("packages", []), {"source": source, "autoload": True}]
        (agent / "settings.json").write_text(json.dumps(settings))
        return "installed"

    monkeypatch.setattr(subprocess, "check_output", fake_install)
    box = sandbox.install_stack(tmp_path / "install", stack_path)
    assert calls == [["/explicit/pi", "install", source] for source in load_stack(stack_path).sources]
    assert box.settings()["quietStartup"] is True
    assert box.settings()["packages"][0] == "npm:one@1.2.3"
    assert json.loads((box.agent_dir / "subagents.json").read_text())["workflowsEnabled"] is False
    assert box.settings()["packages"][-1] == {"source": "git:github.com/x/two@v1.2.3", "extensions": []}
    assert (box.agent_dir / "stack-name").read_text() == "fixture"
    box.patch_json("settings.json", {"retry": {"enabled": True}})
    other = sandbox.build_sandbox(tmp_path / "other", box.home)
    assert other.settings()["retry"] == {"enabled": True}
    sentinel = package_directory("npm:one@1.2.3", other.agent_dir) / "sentinel"
    sentinel.write_text("private")
    assert not (package_directory("npm:one@1.2.3", box.agent_dir) / "sentinel").exists()
    assert other.env()["TMPDIR"] != box.env()["TMPDIR"]
    assert other.env()["XDG_CONFIG_HOME"] != box.env()["XDG_CONFIG_HOME"]


@pytest.mark.parametrize("disabled", [False, True])
def test_installer_preserves_object_filters_and_omissions(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, disabled: bool
) -> None:
    """Install string identities, then restore exact filters for Pi's loader to interpret.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): replace process execution, never launch Pi.
        tmp_path (Path): private local package and agent directories.
        disabled (bool): headless exclusion overrides only the extension filter.
    """
    local = tmp_path / "pkg"
    local.mkdir()
    (local / "package.json").write_text('{"name":"local","version":"1.2.3"}')
    filters = ["extensions/*.ts", "!extensions/old.ts", "+extensions/exact.ts", "-extensions/off.ts"]
    entries: list[Any] = [
        {"source": "./pkg", "extensions": filters, "skills": [], "prompts": ["prompts/review.md"]},
        {"source": "npm:@scope/pkg@1.2.3", "themes": []},
        "git:github.com/x/y@v1.2.3",
    ]
    stack_path = tmp_path / "stack.json"
    stack_path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "name": "filtered",
                "core": CORE,
                "sources": entries,
                "disabled_extensions": {"./pkg": "headless only"} if disabled else {},
            }
        )
    )
    calls: list[str] = []
    monkeypatch.setenv("PI_BIN", "/explicit/pi")

    def fake_install(argv: list[str], **kwargs: Any) -> str:
        """Simulate installed manifests and deliberately discard installer-written settings.

        Parameters:
            argv (list[str]): source-string installation command.
            **kwargs (Any): subprocess arguments including the private install environment.

        Returns:
            str: installer output.
        """
        source = argv[-1]
        calls.append(source)
        env = kwargs["env"]
        assert env.get("npm_config_ignore_scripts") == ("true" if disabled and source == str(local) else None)
        agent = Path(env["PI_CODING_AGENT_DIR"])
        if source != str(local):
            directory = agent / (
                "npm/node_modules/@scope/pkg" if source.startswith("npm:") else "git/github.com/x/y"
            )
            directory.mkdir(parents=True)
            name = "@scope/pkg" if source.startswith("npm:") else "fixture"
            (directory / "package.json").write_text(json.dumps({"name": name, "version": "1.2.3"}))
        (agent / "settings.json").write_text('{"packages":["installer-written-string"]}')
        return "installed"

    monkeypatch.setattr(subprocess, "check_output", fake_install)
    box = sandbox.install_stack(tmp_path / "install", stack_path)
    assert calls == [str(local), entries[1]["source"], entries[2]]
    expected = [
        {**entries[0], "source": str(local), "extensions": [] if disabled else filters},
        entries[1],
        entries[2],
    ]
    assert box.settings()["packages"] == expected
    subagents = json.loads((box.agent_dir / "subagents.json").read_text())
    assert subagents == {"workflowsEnabled": False, "packageAgents": False}
    # Missing themes/extensions MUST remain missing, not become [] during model serialization.
    assert "themes" not in expected[0]
    assert "extensions" not in expected[1]
    evidence = json.loads((box.agent_dir / "stack-evidence.json").read_text())
    assert evidence["configured_packages"] == expected
    assert find_package("local", box.settings()["packages"], box.agent_dir) == local
    assert isinstance(load_stack(stack_path).sources[0], PackageSource)
    copied = sandbox.build_sandbox(tmp_path / "copy", box.home)
    assert copied.settings()["packages"] == expected


@pytest.mark.parametrize(
    ("source", "name", "accepted"),
    [
        pytest.param("npm:@scope/pkg@1.2.3", "@scope/pkg", True, id="scoped-match"),
        pytest.param("npm:@scope/pkg@1.2.3", "fixture", False, id="scoped-wrong-name"),
        pytest.param("npm:pkg@1.2.3", "pkg", True, id="unscoped-match"),
        pytest.param("npm:pkg@1.2.3", "fixture", False, id="unscoped-wrong-name"),
        pytest.param("git:github.com/x/repo@v1.2.3", "@different/package", True, id="git-not-name"),
        pytest.param("./local", "@different/package", True, id="local-not-name"),
    ],
)
def test_installed_manifest_name_follows_source_kind(
    tmp_path: Path, source: str, name: str, accepted: bool
) -> None:
    """Registry pins require their name; Git repository/local path names are not package names.

    Parameters:
        tmp_path (Path): private installed package tree.
        source (str): schema-valid pinned registry, Git or local source.
        name (str): installed manifest identity, independent of its directory.
        accepted (bool): whether the source actually pins this manifest name.
    """
    stack = Stack.model_validate(stack_document(sources=[source]))
    if source.startswith("npm:"):
        directory = tmp_path / "agent/npm/node_modules" / source[4:].rsplit("@", 1)[0]
    elif source.startswith("git:"):
        directory = tmp_path / "agent/git/github.com/x/repo"
    else:
        directory = tmp_path / "local"
    directory.mkdir(parents=True)
    (directory / "package.json").write_text(json.dumps({"name": name, "version": "1.2.3"}))
    resolved = stack.resolved_sources(tmp_path / "stack.json")
    if not accepted:
        with pytest.raises(ValueError, match="Installed npm `name` differs"):
            installed_identities(stack, resolved, tmp_path / "agent")
        return
    assert installed_identities(stack, resolved, tmp_path / "agent") == [
        {"name": name, "version": "1.2.3", "source": resolved[0]}
    ]


@pytest.mark.parametrize(
    "source",
    [
        pytest.param("npm:alias@npm:real@1.2.3", id="pi-prefixed-alias"),
        pytest.param("alias@npm:real@1.2.3", id="npm-alias"),
        pytest.param("npm:alias@npm:@scope/real@1.2.3", id="scoped-alias"),
        pytest.param("git+https://github.com/x/repo.git#v1.2.3", id="npm-git-url"),
        pytest.param("file:./local", id="npm-file"),
        pytest.param("npm:pkg@file:./local", id="npm-named-file"),
        pytest.param("https://example.com/pkg-1.2.3.tgz", id="tarball-url"),
        pytest.param("npm:pkg@https://example.com/pkg-1.2.3.tgz", id="npm-named-tarball"),
    ],
)
def test_non_stack_npm_specs_are_refused_before_manifest_name_comparison(source: str) -> None:
    """Other npm spec kinds are unsupported, not registry names to compare with manifests.

    npm aliases retain the real package's manifest name, not the install alias. Supporting them
    would require resolving that target separately; the stack intentionally admits neither aliases
    nor npm file/Git/tarball specs. Use tagged `git:` sources or explicit local directories instead.
    """
    with pytest.raises(ValidationError, match="Source must be pinned or an explicit local path"):
        Stack.model_validate(stack_document(sources=[source]))


def test_package_lookup_does_not_guess_an_owner_checkout(tmp_path: Path) -> None:
    """Fail lookup without guessing live package or checkout locations.

    Parameters:
        tmp_path (Path): empty private package root.
    """
    with pytest.raises(FileNotFoundError, match="not installed"):
        package_directory("npm:@scope/missing@1.2.3", tmp_path)
    with pytest.raises(LookupError, match="not declared"):
        find_package("missing", [], tmp_path)


def test_package_agents_gate_follows_filtered_sources_not_stack_name() -> None:
    """A filtered object source disables package agents under any name; plain strings do not."""
    plain = Stack.model_validate(stack_document(name="personal", sources=["npm:@scope/pkg@1.2.3"]))
    filtered = Stack.model_validate(
        stack_document(name="renamed", sources=[PackageSource(source="npm:@scope/pkg@1.2.3", skills=[])])
    )
    assert sandbox.subagents_policy(plain) == {"workflowsEnabled": False}
    assert sandbox.subagents_policy(filtered) == {"workflowsEnabled": False, "packageAgents": False}


def test_failed_pi_install_carries_the_installer_output(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A real failing installer stops the stack with the tail of its own diagnostics.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): explicit failing `PI_BIN`.
        tmp_path (Path): private package-set document, installer and installation root.
    """
    stack_path = tmp_path / "stack.json"
    stack_path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "name": "fixture",
                "core": CORE,
                "sources": ["npm:one@1.2.3", "npm:two@1.2.3"],
                "settings": {},
                "disabled_extensions": {},
            }
        )
    )
    installer = tmp_path / "fake-pi"
    log = tmp_path / "installer.log"
    installer.write_text(f'#!/bin/sh\necho "$*" >> "{log}"\necho "npm error 404 Not Found: $2" >&2\nexit 1\n')
    installer.chmod(0o755)
    monkeypatch.setenv("PI_BIN", str(installer))
    with pytest.raises(
        RuntimeError, match=r"`pi install` failed for 'npm:one@1\.2\.3': npm error 404"
    ) as failure:
        sandbox.install_stack(tmp_path / "install", stack_path)
    assert isinstance(failure.value.__cause__, subprocess.CalledProcessError)
    assert log.read_text() == "install npm:one@1.2.3\n"


def test_enable_faux_models_appends_once_and_keeps_existing(tmp_path: Path) -> None:
    """Declared faux models join `enabledModels` in order, without duplicates or losing settings.

    Parameters:
        tmp_path (Path): private sandbox root.
    """
    box = sandbox.build_sandbox(tmp_path / "box")
    sandbox.enable_faux_models(box, ["faux/main", "fauxchild/child", "faux/main"])
    assert box.settings()["enabledModels"] == ["faux/main", "fauxchild/child"]
    box.patch_json("settings.json", {"enabledModels": ["anthropic/claude-opus-5-5", "faux/main"]})
    sandbox.enable_faux_models(box, ["fauxchild/child", "faux/main"])
    settings = box.settings()
    assert settings["enabledModels"] == ["anthropic/claude-opus-5-5", "faux/main", "fauxchild/child"]
    assert settings["retry"] == {"enabled": False}


def test_package_manifest_refuses_an_absent_or_non_object_document(tmp_path: Path) -> None:
    """A missing `package.json` and one holding a non-object are refused, naming the file."""
    with pytest.raises(FileNotFoundError, match=r"^Package manifest is absent: '.*package\.json'$"):
        package_manifest(tmp_path)
    (tmp_path / "package.json").write_text("[]")
    with pytest.raises(
        ValueError, match=r"^Package manifest `root` is not a JSON object: '.*package\.json'$"
    ):
        package_manifest(tmp_path)
