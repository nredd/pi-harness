"""Tests for the local, development-only, UNVERIFIED stock snapshot and its isolation.

Stock identities are declared claims: no producer identity or input binding exists. These
tests pin that only `pi-stack show --stock-dev` reads schema 2 and that every production pin,
sync, repin and doctor consumer rejects it.

References:
- https://github.com/nredd/pi-harness/issues/1715
"""

from __future__ import annotations

import copy
import hashlib
import io
import json
from typing import TYPE_CHECKING, Any

import pytest
from pi_release import files
from pi_release.doctor import npm_root, run_doctor
from pi_release.stack import PackageSource
from pi_release.stack_cli import (
    CACHE_MISS_EXIT_CODE,
    MAX_DEV_STOCK_BYTES,
    CacheMissError,
    StackCliError,
    load_cached_snapshot,
    load_cached_stack,
    load_dev_stock,
    main,
    parse_cached_snapshot,
    record_pin,
    sync_stack,
)
from pi_release.stock_snapshot import StockSnapshot, selection_sha256
from pydantic import ValidationError

from tests.stack_fixtures import (
    INSTALLER_SHA,
    INTEGRITY_A,
    SOURCE_SHA,
    make_stock_bytes,
    make_stock_document,
    refresh_stock_digest,
    write_pin,
)

if TYPE_CHECKING:
    from pathlib import Path

DEEP = b"[" * 200_000 + b"]" * 200_000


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
    snapshot = StockSnapshot.model_validate_json(make_stock_bytes()[0])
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


def write_stock(tmp_path: Path, raw: bytes | None = None, name: str = "stock.json") -> Path:
    """Write stock snapshot bytes to a local file and return its path."""
    path = tmp_path / name
    path.write_bytes(make_stock_bytes()[0] if raw is None else raw)
    return path


def test_dev_stock_is_labelled_unverified_and_keeps_the_selection(tmp_path: Path) -> None:
    """The dev summary is unverified, has no core or owned evidence, and keeps claims under `declared`."""
    raw = make_stock_bytes()[0]
    summary = load_dev_stock(write_stock(tmp_path, raw))
    assert summary["mode"] == "dev-stock"
    assert summary["verified"] is False
    assert summary["source_sha"] is None
    assert summary["snapshot_sha256"] == hashlib.sha256(raw).hexdigest()
    assert "core" not in summary
    assert summary["owned_packages"] == []
    assert "installer_sha" not in summary
    assert summary["declared"]["source_sha"] == SOURCE_SHA
    assert summary["declared"]["installer_sha"] == INSTALLER_SHA
    assert set(summary["declared"]["graph_sha256"]) == {"darwin-arm64", "linux-x64", "linux-arm64"}
    assert summary["declared"]["owned_packages"][0]["package"] == "@nredd/pi-subagents@0.22.0-nredd.10"
    assert summary["declarations"] == [
        "npm:@nredd/pi-subagents@0.22.0-nredd.10",
        {"source": "npm:@nredd/pi-preset@1.0.0", "extensions": ["src/index.ts"]},
        {"source": "npm:@nredd/pi-todo@1.0.0", "skills": []},
        "npm:example@1.0.0",
    ]
    assert summary["package_agents"] is False
    assert summary["pins"]["npm:@nredd/pi-todo"] == "npm:@nredd/pi-todo@1.0.0"


def test_dev_stock_unfiltered_and_disabled_extension(tmp_path: Path) -> None:
    """Unfiltered selections have no package-agent policy; exclusions declare `extensions: []`."""
    plain = make_stock_document(sources=["npm:example@1.0.0"], owned_packages=[])
    summary = load_dev_stock(write_stock(tmp_path, json.dumps(plain).encode()))
    assert "package_agents" not in summary
    disabled = make_stock_document(
        sources=["npm:example@1.0.0"],
        owned_packages=[],
        disabled_extensions={"npm:example@1.0.0": "headless"},
    )
    summary = load_dev_stock(write_stock(tmp_path, json.dumps(disabled).encode()))
    assert summary["declarations"] == [{"source": "npm:example@1.0.0", "extensions": []}]


def test_dev_stock_fails_closed_on_bad_input(tmp_path: Path) -> None:
    """Missing, nonregular, symlinked, malformed, invalid and hostile files are all refused."""
    good = write_stock(tmp_path)
    raw = good.read_bytes()
    link = tmp_path / "link.json"
    link.symlink_to(good)
    invalid = json.dumps(make_stock_document(stack_sha256="0" * 64)).encode()
    for path in (
        tmp_path / "missing.json",
        tmp_path,
        link,
        write_stock(tmp_path, b"not json", "malformed.json"),
        write_stock(tmp_path, DEEP, "deep.json"),
        write_stock(tmp_path, invalid, "invalid.json"),
        write_stock(tmp_path, raw + b" " * MAX_DEV_STOCK_BYTES, "oversized.json"),
    ):
        with pytest.raises(StackCliError, match="Invalid dev stock snapshot"):
            load_dev_stock(path)


def test_show_stock_dev_cli(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """`show --stock-dev` prints the labelled summary, refuses bad files, and excludes other sources."""
    path = write_stock(tmp_path)
    assert main(["show", "--stock-dev", str(path)], {}) == 0
    assert json.loads(capsys.readouterr().out)["mode"] == "dev-stock"
    path.write_bytes(DEEP)
    assert main(["show", "--stock-dev", str(path)], {}) == 1
    assert "Invalid dev stock snapshot" in capsys.readouterr().err
    pin_path = write_pin(tmp_path / "pin.json", make_stock_bytes()[1])
    with pytest.raises(SystemExit):
        main(["show", "--stock-dev", str(path), "--pin", str(pin_path)], {})


def stock_cache(tmp_path: Path) -> tuple[bytes, Path, dict[str, str], Any]:
    """Put stock bytes at their digest-keyed cache path behind a matching pin."""
    raw, pin = make_stock_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)
    cache = tmp_path / "cache"
    cache.mkdir()
    (cache / f"{pin.snapshot_sha256}.json").write_bytes(raw)
    return raw, pin_path, {"PI_STACK_CACHE": str(cache)}, pin


def test_production_pin_consumers_reject_schema_2(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Even with a matching digest pin and a populated cache, no pin consumer accepts stock."""
    raw, pin_path, env, pin = stock_cache(tmp_path)
    with pytest.raises(StackCliError, match="Invalid promoted snapshot"):
        parse_cached_snapshot(raw, pin)
    with pytest.raises(CacheMissError, match="Cached stack rejected"):
        load_cached_stack(pin_path, env)
    with pytest.raises(CacheMissError, match="Cached stack rejected"):
        load_cached_snapshot(pin_path, env)
    assert main(["show", "--pin", str(pin_path)], env) == CACHE_MISS_EXIT_CODE
    monkeypatch.setattr("sys.stdin", io.StringIO("[]"))
    assert main(["repin", "--pin", str(pin_path)], env) == CACHE_MISS_EXIT_CODE
    capsys.readouterr()

    attested: list[Path] = []
    empty = {"PI_STACK_CACHE": str(tmp_path / "empty")}
    with pytest.raises(StackCliError, match="Invalid promoted snapshot"):
        sync_stack(pin_path, empty, fetch=lambda _url: raw, verify=lambda path, *_a: attested.append(path))
    assert not (tmp_path / "empty").exists()
    new_pin = tmp_path / "new-pin.json"
    with pytest.raises(StackCliError, match="Invalid promoted snapshot"):
        record_pin(new_pin, SOURCE_SHA, empty, fetch=lambda _url: raw, verify=lambda *_a: None)
    assert not new_pin.exists()
    assert attested == []


def test_production_pin_consumers_reject_hostile_bytes(tmp_path: Path) -> None:
    """Deep JSON fails on the pinned digest, or as an invalid promoted snapshot when pinned."""
    _raw, pin = make_stock_bytes()
    with pytest.raises(StackCliError, match="digest differs"):
        parse_cached_snapshot(DEEP, pin)
    pinned = pin.model_copy(update={"snapshot_sha256": hashlib.sha256(DEEP).hexdigest()})
    with pytest.raises(StackCliError, match="Invalid promoted snapshot"):
        parse_cached_snapshot(DEEP, pinned)

    pin_path = write_pin(tmp_path / "pin.json", pin)
    cache = tmp_path / "cache"
    cache.mkdir()
    (cache / f"{pin.snapshot_sha256}.json").write_bytes(DEEP)
    env = {"PI_STACK_CACHE": str(cache)}
    with pytest.raises(CacheMissError, match="Cached stack rejected"):
        load_cached_stack(pin_path, env)
    assert main(["show", "--pin", str(pin_path)], env) == CACHE_MISS_EXIT_CODE


def test_doctor_does_not_verify_a_stock_pin(tmp_path: Path) -> None:
    """Doctor fails `stack-pin`, never passes the snapshot checks, and fails strict."""
    raw, pin = make_stock_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)
    cache = tmp_path / "cache"
    cache.mkdir()
    (cache / f"{pin.snapshot_sha256}.json").write_bytes(raw)
    agent = tmp_path / "agent"
    agent.mkdir()
    (agent / "settings.json").write_text(
        json.dumps({"packages": ["npm:@nredd/pi-todo@1.0.0"]}), encoding="utf-8"
    )
    lock = npm_root(agent) / ".package-lock.json"
    lock.parent.mkdir(parents=True)
    lock.write_text(
        json.dumps(
            {"packages": {"node_modules/@nredd/pi-todo": {"version": "1.0.0", "integrity": INTEGRITY_A}}}
        ),
        encoding="utf-8",
    )
    env = {"PI_STACK_CACHE": str(cache)}
    for strict in (False, True):
        rows = {row.name: row.status for row in run_doctor(agent, pin_path=pin_path, env=env, strict=strict)}
        assert rows["stack-pin"] == "fail"
        assert rows["stack-shape"] != "pass"
        assert rows["owned-integrity"] != "pass"


def test_read_regular_bytes_cap_is_exact_and_rejects_negative_limits(tmp_path: Path) -> None:
    """A file of exactly `limit` bytes reads; one more byte or a negative limit is refused."""
    path = tmp_path / "data"
    path.write_bytes(b"x" * 8)
    assert files.read_regular_bytes(path, limit=8) == b"x" * 8
    assert files.read_regular_bytes(path) == b"x" * 8
    with pytest.raises(ValueError, match="exceeds 7 bytes"):
        files.read_regular_bytes(path, limit=7)
    with pytest.raises(ValueError, match="must not be negative"):
        files.read_regular_bytes(path, limit=-1)
    with pytest.raises(ValueError, match="must not be negative"):
        files.read_regular_bytes(tmp_path / "missing", limit=-1)
    empty = tmp_path / "empty"
    empty.write_bytes(b"")
    assert files.read_regular_bytes(empty, limit=0) == b""


def test_dev_stock_cap_boundary(tmp_path: Path) -> None:
    """The dev cap is inclusive: a valid document padded to exactly the cap loads, one more byte fails."""
    raw = make_stock_bytes()[0]
    exact = write_stock(tmp_path, raw + b" " * (MAX_DEV_STOCK_BYTES - len(raw)), "exact.json")
    assert exact.stat().st_size == MAX_DEV_STOCK_BYTES
    assert load_dev_stock(exact)["mode"] == "dev-stock"
    over = write_stock(tmp_path, exact.read_bytes() + b" ", "over.json")
    with pytest.raises(StackCliError, match="Invalid dev stock snapshot"):
        load_dev_stock(over)
