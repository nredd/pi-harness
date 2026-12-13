"""Tests for the digest-pinned stock snapshot contract and its `pi-stack` and doctor consumers.

Stock installer, reviewed-pin and graph identities are declared claims here, not authenticated.

References:
- https://github.com/nredd/pi-harness/issues/1715
"""

from __future__ import annotations

import copy
import hashlib
import json
from typing import TYPE_CHECKING, Any

import pytest
from pi_release.doctor import npm_root, run_doctor
from pi_release.promotion import SNAPSHOT_REPO, SNAPSHOT_SIGNER_WORKFLOW, SNAPSHOT_SOURCE_REF
from pi_release.stack import PackageSource
from pi_release.stack_cli import (
    CACHE_MISS_EXIT_CODE,
    CacheMissError,
    StackCliError,
    load_cached_snapshot,
    load_cached_stack,
    main,
    parse_cached_snapshot,
    sync_stack,
)
from pi_release.stock_snapshot import (
    StockSnapshot,
    bind_stock_inputs,
    is_stock_snapshot,
    load_stock_snapshot,
    selection_sha256,
)
from pydantic import ValidationError

from tests.stack_fixtures import (
    INSTALLER_SHA,
    INTEGRITY_A,
    INTEGRITY_B,
    REVIEWED_PIN,
    SOURCE_SHA,
    make_snapshot_bytes,
    make_stock_bytes,
    make_stock_document,
    refresh_stock_digest,
    write_pin,
)

if TYPE_CHECKING:
    from pathlib import Path


def mutate(path: str, value: object) -> dict[str, object]:
    """Return a valid stock document with the dotted `path` replaced and its digest refreshed.

    Only a direct `stack_sha256` mutation keeps the stale digest, so each case fails for its own reason.
    """
    document = make_stock_document()
    node: Any = document
    *parents, leaf = path.split(".")
    for part in parents:
        node = node[int(part)] if part.isdigit() else node[part]
    node[int(leaf) if leaf.isdigit() else leaf] = value
    if path != "stack_sha256":
        refresh_stock_digest(document)
    return document


def test_valid_document_round_trips_filters_and_order() -> None:
    """Order, omitted-versus-empty filters and owned evidence survive parse and digest binding."""
    raw, pin = make_stock_bytes()
    snapshot = load_stock_snapshot(raw, pin.source_sha, pin.snapshot_sha256)
    assert [item if isinstance(item, str) else item.source for item in snapshot.sources] == [
        "npm:@nredd/pi-subagents@0.22.0-nredd.10",
        "npm:@nredd/pi-preset@1.0.0",
        "npm:@nredd/pi-todo@1.0.0",
        "npm:example@1.0.0",
    ]
    todo = snapshot.sources[2]
    assert isinstance(todo, PackageSource)
    assert todo.model_dump(exclude_unset=True) == {"source": "npm:@nredd/pi-todo@1.0.0", "skills": []}
    assert snapshot.stack_sha256 == selection_sha256(
        snapshot.sources, snapshot.settings, snapshot.disabled_extensions
    )


def test_selection_digest_distinguishes_order_filters_settings_and_exclusions() -> None:
    """Each component of the selection changes the bound digest."""
    sources: list[str | PackageSource] = ["npm:a@1.0.0", PackageSource(source="npm:b@1.0.0")]
    base = selection_sha256(sources, {}, {})
    explicit_empty = [sources[0], PackageSource(source="npm:b@1.0.0", extensions=[])]
    assert selection_sha256(sources[::-1], {}, {}) != base
    assert selection_sha256(explicit_empty, {}, {}) != base
    assert selection_sha256(sources, {"k": 1}, {}) != base
    assert selection_sha256(sources, {}, {"npm:a@1.0.0": "why"}) != base


@pytest.mark.parametrize(
    ("path", "value"),
    [
        ("schema_version", 1),
        ("source_sha", "A" * 40),
        ("installer_sha", "short"),
        ("reviewed_pin_sha256", "0" * 63),
        ("stack_sha256", "0" * 64),
        ("sources", []),
        ("sources.3", "npm:@nredd/pi-todo@1.0.0"),
        ("sources.3", "npm:example@^1.0.0"),
        ("sources.3", "git:github.com/example/other@v1.0.0"),
        ("sources.3", "./local"),
        ("sources.3", "npm:@nredd/pi-preset@2.0.0"),
        ("settings", {"packages": []}),
        ("settings", {"n": 1.5}),
        ("settings", {"n": 2**53}),
        ("disabled_extensions", {"npm:undeclared@1.0.0": "why"}),
        ("disabled_extensions", {"npm:example@1.0.0": "  "}),
        ("owned_packages", []),
        ("owned_packages.0.package", "@nredd/pi-other@1.0.0"),
        ("owned_packages.0.integrity", "sha512-short"),
        ("graph_sha256", {}),
        ("graph_sha256.linux-arm64", {"core": "d" * 64}),
        ("graph_sha256.linux-arm64.agent", "E" * 64),
        ("graph_sha256.freebsd-x64", {"core": "d" * 64, "agent": "e" * 64}),
        ("unexpected", True),
    ],
)
def test_invalid_documents_fail_closed(path: str, value: object) -> None:
    """Every identity, evidence and ordering field is validated, never defaulted."""
    document = mutate(path, value)
    with pytest.raises((ValidationError, ValueError)):
        StockSnapshot.model_validate_json(json.dumps(document))


def test_duplicate_source_and_name_and_unsafe_name_rejected() -> None:
    """Duplicate sources, duplicate npm names and path-like names cannot pass."""
    base = make_stock_document()["sources"]
    assert isinstance(base, list)
    for extra in ("npm:example@1.0.0", "npm:example@2.0.0", "npm:@scope/..@1.0.0"):
        document = make_stock_document(sources=[*copy.deepcopy(base), extra])
        with pytest.raises((ValidationError, ValueError)):
            StockSnapshot.model_validate_json(json.dumps(document))


def test_disabled_extension_and_duplicate_owned_evidence() -> None:
    """A declared exclusion is accepted; duplicated evidence is not."""
    ok = make_stock_document(disabled_extensions={"npm:example@1.0.0": "headless"})
    assert StockSnapshot.model_validate_json(json.dumps(ok)).disabled_extensions == {
        "npm:example@1.0.0": "headless"
    }
    owned = make_stock_document()["owned_packages"]
    assert isinstance(owned, list)
    with pytest.raises((ValidationError, ValueError)):
        StockSnapshot.model_validate_json(json.dumps(make_stock_document(owned_packages=[*owned, owned[0]])))


@pytest.mark.parametrize(
    ("contents", "expected"),
    [
        (make_stock_bytes()[0], True),
        (make_snapshot_bytes()[0], False),
        (b"not json", False),
        (b"[2]", False),
        (b'{"schema_version":"2"}', False),
        (b'{"schema_version":true}', False),
        (b'{"schema_version":2.0}', False),
        (b"{}", False),
        (b"[" * 200_000, False),
    ],
)
def test_schema_dispatch(contents: bytes, expected: bool) -> None:
    """Only an explicit integer schema 2 selects the stock path."""
    assert is_stock_snapshot(contents) is expected


def test_load_requires_pinned_digest_and_source() -> None:
    """Both the pinned bytes and the pinned commit must match."""
    raw, pin = make_stock_bytes()
    with pytest.raises(ValueError, match="pinned digest"):
        load_stock_snapshot(raw, pin.source_sha, "0" * 64)
    with pytest.raises(ValueError, match="another source"):
        load_stock_snapshot(raw, "f" * 40, pin.snapshot_sha256)


def test_bind_inputs_requires_installer_and_reviewed_pin() -> None:
    """Caller-supplied installer commit and reviewed-pin bytes must match the declared values."""
    raw, pin = make_stock_bytes()
    snapshot = load_stock_snapshot(raw, pin.source_sha, pin.snapshot_sha256)
    bind_stock_inputs(snapshot, installer_sha=INSTALLER_SHA, reviewed_pin_bytes=REVIEWED_PIN)
    with pytest.raises(ValueError, match="installer"):
        bind_stock_inputs(snapshot, installer_sha="0" * 40, reviewed_pin_bytes=REVIEWED_PIN)
    with pytest.raises(ValueError, match="reviewed pin"):
        bind_stock_inputs(snapshot, installer_sha=INSTALLER_SHA, reviewed_pin_bytes=REVIEWED_PIN + b" ")


def test_summary_has_no_core_identity_and_preserves_selection() -> None:
    """Stock summaries keep ordered declarations and filters and never invent a fork core."""
    raw, pin = make_stock_bytes()
    summary = parse_cached_snapshot(raw, pin)
    assert "core" not in summary
    assert summary["mode"] == "stock"
    assert summary["source_sha"] == SOURCE_SHA
    assert summary["snapshot_sha256"] == pin.snapshot_sha256
    assert summary["declared"]["installer_sha"] == INSTALLER_SHA
    assert "installer_sha" not in summary
    assert summary["declarations"] == [
        "npm:@nredd/pi-subagents@0.22.0-nredd.10",
        {"source": "npm:@nredd/pi-preset@1.0.0", "extensions": ["src/index.ts"]},
        {"source": "npm:@nredd/pi-todo@1.0.0", "skills": []},
        "npm:example@1.0.0",
    ]
    assert summary["package_agents"] is False
    assert summary["pins"]["npm:@nredd/pi-todo"] == "npm:@nredd/pi-todo@1.0.0"
    assert summary["owned_packages"][0]["package"] == "@nredd/pi-subagents@0.22.0-nredd.10"
    assert set(summary["declared"]["graph_sha256"]) == {"darwin-arm64", "linux-x64", "linux-arm64"}


def test_unfiltered_stock_has_no_package_agents_policy() -> None:
    """Without filtered sources the package-agent policy stays absent, as for promoted stacks."""
    document = make_stock_document(
        sources=["npm:example@1.0.0"],
        owned_packages=[],
    )
    raw = json.dumps(document, sort_keys=True, separators=(",", ":")).encode()
    summary = parse_cached_snapshot(
        raw, make_stock_bytes()[1].model_copy(update={"snapshot_sha256": hashlib.sha256(raw).hexdigest()})
    )
    assert "package_agents" not in summary
    assert summary["declarations"] == ["npm:example@1.0.0"]


def test_disabled_extension_declared_with_empty_extensions() -> None:
    """Exclusions keep the package installed and declared, with `extensions: []`."""
    raw, pin = make_stock_bytes(disabled_extensions={"npm:example@1.0.0": "headless"})
    summary = parse_cached_snapshot(raw, pin)
    assert summary["declarations"][-1] == {"source": "npm:example@1.0.0", "extensions": []}
    assert summary["disabled_extensions"] == {"npm:example@1.0.0": "headless"}


def test_consumer_rejects_digest_pin_and_does_not_fall_back() -> None:
    """Digest and source pins bind stock bytes; schema 2 errors never reach the promoted parser."""
    raw, pin = make_stock_bytes()
    with pytest.raises(StackCliError, match="digest differs"):
        parse_cached_snapshot(raw, pin.model_copy(update={"snapshot_sha256": "0" * 64}))
    with pytest.raises(StackCliError, match="Invalid stock snapshot"):
        parse_cached_snapshot(raw, pin.model_copy(update={"source_sha": "f" * 40}))
    bad, bad_pin = make_stock_bytes(stack_sha256="0" * 64)
    with pytest.raises(StackCliError, match="Invalid stock snapshot"):
        parse_cached_snapshot(bad, bad_pin)
    promoted, promoted_pin = make_snapshot_bytes()
    broken = promoted.replace(b'"schema_version":1,"source_sha"', b'"schema_version":3,"source_sha"')
    assert broken != promoted
    with pytest.raises(StackCliError, match="Invalid promoted snapshot"):
        parse_cached_snapshot(
            broken, promoted_pin.model_copy(update={"snapshot_sha256": hashlib.sha256(broken).hexdigest()})
        )


def test_promoted_snapshot_is_unchanged() -> None:
    """Historical snapshots keep their core identity and summary."""
    raw, pin = make_snapshot_bytes()
    summary = parse_cached_snapshot(raw, pin)
    assert summary["core"]["tag"] == "v1.0.0-nredd.1"
    assert "mode" not in summary
    assert list(summary)[:3] == ["source_sha", "snapshot_sha256", "core"]


def test_cache_show_repin_and_doctor_seam(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Cached stock pins serve `show`, `repin` and the typed doctor loader."""
    raw, pin = make_stock_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)
    env = {"PI_STACK_CACHE": str(tmp_path / "cache")}
    with pytest.raises(CacheMissError, match="not cached"):
        load_cached_stack(pin_path, env)
    cache_file = tmp_path / "cache" / f"{pin.snapshot_sha256}.json"
    cache_file.parent.mkdir()
    cache_file.write_bytes(raw.replace(b"header", b"HEADER"))
    with pytest.raises(CacheMissError, match="Cached stack rejected"):
        load_cached_stack(pin_path, env)
    cache_file.write_bytes(raw)

    assert main(["show", "--pin", str(pin_path)], env) == 0
    assert json.loads(capsys.readouterr().out)["mode"] == "stock"

    monkeypatch.setattr("sys.stdin", __import__("io").StringIO(json.dumps(["npm:@nredd/pi-todo@0.1.0"])))
    assert main(["repin", "--pin", str(pin_path)], env) == 0
    assert json.loads(capsys.readouterr().out) == ["npm:@nredd/pi-todo@1.0.0"]

    assert isinstance(load_cached_snapshot(pin_path, env), StockSnapshot)


def test_sync_attests_stock_bytes_with_the_snapshot_producer_identity(tmp_path: Path) -> None:
    """Download verifies the same repository, workflow and ref, caches, and reuses a valid cache."""
    raw, pin = make_stock_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)
    env = {"PI_STACK_CACHE": str(tmp_path / "cache")}
    verified: list[tuple[str, str, str, bytes]] = []

    def verify(path: Path, repo: str, workflow: str, ref: str) -> None:
        verified.append((repo, workflow, ref, path.read_bytes()))

    assert sync_stack(pin_path, env, fetch=lambda _url: raw, verify=verify) == "fetched"
    assert verified == [(SNAPSHOT_REPO, SNAPSHOT_SIGNER_WORKFLOW, SNAPSHOT_SOURCE_REF, raw)]
    assert sync_stack(pin_path, env, fetch=lambda _url: b"unused", verify=verify) == "cached"

    other = tmp_path / "other"
    env_other = {"PI_STACK_CACHE": str(other)}

    def reject(_path: Path, _repo: str, _workflow: str, _ref: str) -> None:
        raise RuntimeError("untrusted")

    with pytest.raises(StackCliError, match="attestation verification failed"):
        sync_stack(pin_path, env_other, fetch=lambda _url: raw, verify=reject)
    assert not other.exists()
    with pytest.raises(StackCliError, match="digest differs"):
        sync_stack(pin_path, env_other, fetch=lambda _url: raw + b" ", verify=verify)


PRESET = {"source": "npm:@nredd/pi-preset@1.0.0", "extensions": ["src/index.ts"]}
TODO = {"source": "npm:@nredd/pi-todo@1.0.0", "skills": []}


def stock_doctor_agent(
    tmp_path: Path, *, todo_integrity: str = INTEGRITY_A
) -> tuple[Path, Path, dict[str, str]]:
    """Build an agent directory installed from the stock fixture, with its pin and cache."""
    raw, pin = make_stock_bytes()
    tmp_path.mkdir(parents=True, exist_ok=True)
    pin_path = write_pin(tmp_path / "pin.json", pin)
    cache = tmp_path / "cache"
    cache.mkdir()
    (cache / f"{pin.snapshot_sha256}.json").write_bytes(raw)
    agent = tmp_path / "agent"
    agent.mkdir()
    packages = ["npm:@nredd/pi-subagents@0.22.0-nredd.10", PRESET, TODO]
    (agent / "settings.json").write_text(json.dumps({"packages": packages}), encoding="utf-8")
    (agent / "subagents.json").write_text(json.dumps({"packageAgents": False}), encoding="utf-8")
    lock = npm_root(agent) / ".package-lock.json"
    lock.parent.mkdir(parents=True)
    entries = {
        "node_modules/@nredd/pi-subagents": {"version": "0.22.0-nredd.10", "integrity": INTEGRITY_A},
        "node_modules/@nredd/pi-preset": {"version": "1.0.0", "integrity": INTEGRITY_B},
        "node_modules/@nredd/pi-todo": {"version": "1.0.0", "integrity": todo_integrity},
    }
    lock.write_text(json.dumps({"packages": entries}), encoding="utf-8")
    return agent, pin_path, {"PI_STACK_CACHE": str(cache)}


def test_doctor_verifies_stock_pin_declarations_and_owned_integrity(tmp_path: Path) -> None:
    """The doctor consumes a stock pin: no `stack-pin` failure, and both snapshot checks run."""
    agent, pin_path, env = stock_doctor_agent(tmp_path)
    rows = {row.name: row for row in run_doctor(agent, pin_path=pin_path, env=env)}
    assert "stack-pin" not in rows
    assert rows["stack-shape"].status == "pass"
    assert rows["owned-integrity"].status == "pass"
    assert rows["owned-integrity"].verified == 3


def test_doctor_fails_closed_on_stock_mismatches(tmp_path: Path) -> None:
    """Integrity, filter, policy and cache mismatches each fail their own row."""
    agent, pin_path, env = stock_doctor_agent(tmp_path / "integrity", todo_integrity=INTEGRITY_B)
    rows = {row.name: row.status for row in run_doctor(agent, pin_path=pin_path, env=env)}
    assert rows["owned-integrity"] == "fail"

    agent, pin_path, env = stock_doctor_agent(tmp_path / "filter")
    settings = json.loads((agent / "settings.json").read_text())
    settings["packages"][1] = {**PRESET, "extensions": []}
    (agent / "settings.json").write_text(json.dumps(settings), encoding="utf-8")
    assert {row.name: row.status for row in run_doctor(agent, pin_path=pin_path, env=env)}[
        "stack-shape"
    ] == "fail"

    (agent / "settings.json").write_text(json.dumps({"packages": [PRESET, TODO]}), encoding="utf-8")
    (agent / "subagents.json").write_text(json.dumps({"packageAgents": True}), encoding="utf-8")
    assert {row.name: row.status for row in run_doctor(agent, pin_path=pin_path, env=env)}[
        "stack-shape"
    ] == "fail"

    cached = next((tmp_path / "filter" / "cache").iterdir())
    cached.write_bytes(cached.read_bytes().replace(b"header", b"HEADER"))
    rows = {row.name: row.status for row in run_doctor(agent, pin_path=pin_path, env=env)}
    assert rows["stack-pin"] == "fail"
    assert rows["stack-shape"] == "skip"


DEEP = b"[" * 200_000 + b"]" * 200_000


@pytest.mark.parametrize("pinned", [make_stock_bytes, make_snapshot_bytes])
def test_hostile_bytes_fail_on_digest_before_any_parse(pinned: Any) -> None:
    """Deeply nested bytes that are not the pinned ones never reach a JSON parser."""
    _raw, pin = pinned()
    with pytest.raises(StackCliError, match="digest differs"):
        parse_cached_snapshot(DEEP, pin)


def test_tampered_deep_cache_is_a_cache_miss_and_sync_recovers(tmp_path: Path) -> None:
    """A hostile cache entry is rejected as a miss, so `sync` refetches the same pinned identity."""
    raw, pin = make_stock_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)
    env = {"PI_STACK_CACHE": str(tmp_path / "cache")}
    cache_file = tmp_path / "cache" / f"{pin.snapshot_sha256}.json"
    cache_file.parent.mkdir()
    cache_file.write_bytes(DEEP)
    with pytest.raises(CacheMissError, match="Cached stack rejected"):
        load_cached_stack(pin_path, env)
    assert main(["show", "--pin", str(pin_path)], env) == CACHE_MISS_EXIT_CODE
    assert sync_stack(pin_path, env, fetch=lambda _url: raw, verify=lambda *_args: None) == "fetched"
    assert load_cached_stack(pin_path, env)["mode"] == "stock"
