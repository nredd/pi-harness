"""Tests for `pi_release.stack_cli` snapshot verification, caching, repinning and CLI.

References:
- https://github.com/nredd/pi-harness/issues/1505
"""

from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path
from typing import Any

import pytest
from pi_release import stack_cli
from pi_release.promotion import SNAPSHOT_REPO, SNAPSHOT_SIGNER_WORKFLOW, SNAPSHOT_SOURCE_REF, stack_bytes
from pi_release.release import FetchError
from pi_release.stack import Stack
from pi_release.stack_cli import (
    CACHE_MISS_EXIT_CODE,
    CacheMissError,
    StackCliError,
    StackPin,
    cache_dir,
    entry_source,
    is_owned_source,
    load_cached_snapshot,
    load_cached_stack,
    main,
    parse_cached_snapshot,
    read_pin,
    record_pin,
    repin_packages,
    source_identity,
    sync_stack,
)

from tests.stack_fixtures import SOURCE_SHA, make_snapshot_bytes, write_pin
from tests.test_enterprise_local import CASES, materialize


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
@pytest.mark.parametrize("section", ["settings", "models", "subagents"])
def test_overlay_corpus(
    case: dict[str, Any], section: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Each CLI section follows the shared manifest corpus."""
    materialize(case, tmp_path)
    result = main(["overlay", section], {"PI_CODING_AGENT_DIR": str(tmp_path)})
    output = capsys.readouterr()
    if case["verdict"] == "invalid":
        assert result == 1
        assert output.out == ""
        assert output.err == "pi-stack: invalid enterprise manifest\n"
    else:
        assert result == 0
        assert isinstance(json.loads(output.out), dict)
        assert output.err == ""


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_overlay_explicit_manifest_corpus(
    case: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """An explicit parked path applies the same corpus, except absence is an error."""
    materialize(case, tmp_path)
    active = tmp_path / "enterprise.local.json"
    parked = tmp_path / "enterprise.disabled.local.json"
    if active.is_symlink() or active.exists():
        active.rename(parked)
    result = main(["overlay", "settings", "--manifest", str(parked)], {})
    output = capsys.readouterr()
    if case["verdict"] != "valid":
        assert result == 1
        assert output.out == ""
        assert output.err == "pi-stack: invalid enterprise manifest\n"
    else:
        assert result == 0
        assert isinstance(json.loads(output.out), dict)
        assert output.err == ""


def test_overlay_manifest_excludes_agent_dir(tmp_path: Path) -> None:
    """Explicit manifest and agent directory cannot be combined."""
    with pytest.raises(SystemExit) as raised:
        main(["overlay", "settings", "--manifest", str(tmp_path / "m"), "--agent-dir", str(tmp_path)], {})
    assert raised.value.code == 2


def test_overlay_sections(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """Return exact present sections, preserve unknown keys and default missing sections to empty."""
    manifest = tmp_path / "enterprise.local.json"
    manifest.write_text(json.dumps({"version": 1, "models": {"future": 2}, "settings": {"x": 1}}))
    manifest.chmod(0o600)
    for section, expected in (("settings", {"x": 1}), ("models", {"future": 2}), ("subagents", {})):
        assert main(["overlay", section, "--agent-dir", str(tmp_path)], {}) == 0
        assert json.loads(capsys.readouterr().out) == expected
    assert main(["overlay", "settings"], {"HOME": str(tmp_path)}) == 0
    assert json.loads(capsys.readouterr().out) == {}


def test_cache_dir_precedence(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """`cache_dir` honors `PI_STACK_CACHE`, `XDG_CACHE_HOME`, `HOME`, and `os.environ`."""
    explicit = tmp_path / "custom"
    assert cache_dir({"PI_STACK_CACHE": str(explicit)}) == explicit.resolve()

    xdg = tmp_path / "xdg"
    assert cache_dir({"XDG_CACHE_HOME": str(xdg)}) == (xdg / "pi-stack").resolve()

    home = tmp_path / "home"
    assert cache_dir({"HOME": str(home)}) == (home / ".cache" / "pi-stack").resolve()

    monkeypatch.setenv("PI_STACK_CACHE", str(explicit))
    assert cache_dir() == explicit.resolve()


def test_read_pin_validation(tmp_path: Path) -> None:
    """`read_pin` validates schema and wraps I/O and validation failures."""
    _, pin = make_snapshot_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)
    assert read_pin(pin_path) == pin

    with pytest.raises(StackCliError, match="Cannot read pin"):
        read_pin(tmp_path / "missing.json")

    bad_pin = tmp_path / "bad.json"
    bad_pin.write_text('{"schema_version": 1, "source_sha": "short", "snapshot_sha256": "bad"}')
    with pytest.raises(StackCliError, match="Invalid pin"):
        read_pin(bad_pin)


def test_source_identity_variants() -> None:
    """`source_identity` strips version suffixes while preserving scoped npm prefixes."""
    assert source_identity("npm:@nredd/pi-subagents@1.2.3") == "npm:@nredd/pi-subagents"
    assert source_identity("npm:plain-pkg@1.0.0") == "npm:plain-pkg"
    assert source_identity("git:github.com/nredd/pi-subagents@v1.0.0") == "git:github.com/nredd/pi-subagents"
    assert source_identity("npm:@nredd/pi-subagents") == "npm:@nredd/pi-subagents"
    assert source_identity("./local/pkg") == "./local/pkg"


def test_is_owned_source() -> None:
    """`is_owned_source` identifies owned npm sources."""
    assert is_owned_source("npm:@nredd/pi-preset@1.0.0")
    assert not is_owned_source("npm:example@1.0.0")


def test_parse_cached_snapshot_checks_digest_schema_and_owned_coverage() -> None:
    """`parse_cached_snapshot` returns consumer summary and rejects digest/schema/owned mismatches."""
    raw, pin = make_snapshot_bytes()
    summary = parse_cached_snapshot(raw, pin)
    assert summary["settings"] == {"quietStartup": "header"}
    assert summary["disabled_extensions"] == {}
    assert summary["declarations"] == [
        "npm:@nredd/pi-subagents@0.22.0-nredd.10",
        {"source": "npm:@nredd/pi-preset@1.0.0", "extensions": ["src/index.ts"]},
        {"source": "npm:@nredd/pi-todo@1.0.0", "skills": []},
        "git:github.com/example/other@v1.0.0",
    ]
    assert summary["package_agents"] is False
    assert summary["source_sha"] == SOURCE_SHA
    assert summary["snapshot_sha256"] == pin.snapshot_sha256
    assert summary["core"]["tag"] == "v1.0.0-nredd.1"
    assert summary["pins"]["npm:@nredd/pi-subagents"] == "npm:@nredd/pi-subagents@0.22.0-nredd.10"
    # Omitted resource fields remain omitted (inherit manifest); explicit `[]` is preserved (disable).
    assert summary["sources"][1] == {"source": "npm:@nredd/pi-preset@1.0.0", "extensions": ["src/index.ts"]}
    assert summary["sources"][2] == {"source": "npm:@nredd/pi-todo@1.0.0", "skills": []}

    wrong_digest_pin = pin.model_copy(update={"snapshot_sha256": "0" * 64})
    with pytest.raises(StackCliError, match="digest differs"):
        parse_cached_snapshot(raw, wrong_digest_pin)

    bad_json = b"not json"
    bad_pin = pin.model_copy(update={"snapshot_sha256": hashlib.sha256(bad_json).hexdigest()})
    with pytest.raises(StackCliError, match="Invalid promoted snapshot"):
        parse_cached_snapshot(bad_json, bad_pin)

    extra_raw, extra_pin = make_snapshot_bytes(extra_owned_evidence=True)
    with pytest.raises(StackCliError, match="does not cover exactly"):
        parse_cached_snapshot(extra_raw, extra_pin)


def test_load_cached_stack_miss_corrupt_and_io_error(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """`load_cached_stack` distinguishes cache miss/corruption from OS read failures."""
    raw, pin = make_snapshot_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)
    env = {"PI_STACK_CACHE": str(tmp_path / "cache")}

    with pytest.raises(CacheMissError, match="not cached"):
        load_cached_stack(pin_path, env)

    cache_file = (tmp_path / "cache") / f"{pin.snapshot_sha256}.json"
    cache_file.parent.mkdir(parents=True)
    cache_file.write_bytes(b"corrupted")
    with pytest.raises(CacheMissError, match="Cached stack rejected"):
        load_cached_stack(pin_path, env)

    cache_file.write_bytes(raw)
    assert load_cached_stack(pin_path, env)["source_sha"] == SOURCE_SHA
    assert load_cached_snapshot(pin_path, env).source_sha == SOURCE_SHA

    original_read_bytes = Path.read_bytes

    def fail_cache_read(self: Path) -> bytes:
        if self == cache_file.resolve():
            raise OSError("simulated read error")
        return original_read_bytes(self)

    monkeypatch.setattr(Path, "read_bytes", fail_cache_read)
    with pytest.raises(StackCliError, match="Cannot read cached snapshot"):
        load_cached_stack(pin_path, env)


def test_sync_stack_fetches_attests_caches_and_handles_failures(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`sync_stack` verifies attestation before caching and reuses verified cache hits."""
    raw, pin = make_snapshot_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)
    env = {"PI_STACK_CACHE": str(tmp_path / "cache")}
    verified_calls: list[tuple[Path, str, str, str]] = []

    def fake_verify(path: Path, repo: str, workflow: str, ref: str) -> None:
        assert path.read_bytes() == raw
        verified_calls.append((path, repo, workflow, ref))

    assert sync_stack(pin_path, env, fetch=lambda _url: raw, verify=fake_verify) == "fetched"
    assert len(verified_calls) == 1
    assert verified_calls[0][1:] == (SNAPSHOT_REPO, SNAPSHOT_SIGNER_WORKFLOW, SNAPSHOT_SOURCE_REF)

    # Second sync hits cache without calling fetch or verify.
    def fail_if_called(*_args: Any) -> Any:
        raise AssertionError("should not touch network on verified cache hit")

    assert sync_stack(pin_path, env, fetch=fail_if_called, verify=fail_if_called) == "cached"

    # Fetch error and attestation failure both fail closed.
    empty_env = {"PI_STACK_CACHE": str(tmp_path / "cache2")}
    with pytest.raises(StackCliError, match="Cannot download snapshot"):
        sync_stack(
            pin_path,
            empty_env,
            fetch=lambda url: (_ for _ in ()).throw(FetchError(url, OSError("network down"))),
            verify=fake_verify,
        )

    with pytest.raises(StackCliError, match="attestation verification failed"):
        sync_stack(
            pin_path,
            empty_env,
            fetch=lambda _url: raw,
            verify=lambda *_args: (_ for _ in ()).throw(RuntimeError("bad sig")),
        )

    # Cache storage OSError fails closed.
    def fail_mkdir(self: Path, *_args: Any, **_kwargs: Any) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(Path, "mkdir", fail_mkdir)
    with pytest.raises(StackCliError, match="Cannot store cached snapshot"):
        sync_stack(pin_path, empty_env, fetch=lambda _url: raw, verify=fake_verify)


def test_record_pin_validates_writes_and_handles_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`record_pin` validates SHA, caches the snapshot, writes the pin, and wraps write errors."""
    raw, expected_pin = make_snapshot_bytes()
    env = {"PI_STACK_CACHE": str(tmp_path / "cache")}
    pin_path = tmp_path / "nested" / "pi-stack.pin.json"

    with pytest.raises(StackCliError, match="exact 40-character"):
        record_pin(pin_path, "not-a-sha", env)

    recorded = record_pin(pin_path, SOURCE_SHA, env, fetch=lambda _url: raw, verify=lambda *_a: None)
    assert recorded == expected_pin
    assert read_pin(pin_path) == expected_pin

    def fail_write_text(self: Path, *_args: Any, **_kwargs: Any) -> int:
        raise OSError("read-only")

    monkeypatch.setattr(Path, "write_text", fail_write_text)
    with pytest.raises(StackCliError, match="Cannot write pin"):
        record_pin(pin_path, SOURCE_SHA, env, fetch=lambda _url: raw, verify=lambda *_a: None)


def test_repin_packages_handles_retired_filters_and_conflicts() -> None:
    """`repin_packages` repins managed sources, collapses retired replacements, and fails on conflicts."""
    pins = {
        "npm:@nredd/pi-subagents": "npm:@nredd/pi-subagents@0.22.0-nredd.10",
        "npm:@nredd/pi-preset": "npm:@nredd/pi-preset@1.0.0",
        "npm:third-party": "npm:third-party@2.0.0",
    }
    assert repin_packages("not-a-list", pins) == "not-a-list"

    # Repin strings, objects, unmanaged entries, and non-string entries; preserve non-retired duplicates.
    entries: list[Any] = [
        "npm:third-party@1.0.0",
        "npm:third-party@1.5.0",
        {"source": "npm:@nredd/pi-preset@0.9.0", "extensions": ["src/index.ts"]},
        "npm:unmanaged@1.0.0",
        42,
    ]
    assert repin_packages(entries, pins) == [
        "npm:third-party@2.0.0",
        "npm:third-party@2.0.0",
        {"source": "npm:@nredd/pi-preset@1.0.0", "extensions": ["src/index.ts"]},
        "npm:unmanaged@1.0.0",
        42,
    ]

    # Collapse retired git + managed npm: object wins over string when unfiltered.
    assert repin_packages(
        [
            "git:github.com/nredd/pi-subagents@v0.1.0",
            {"source": "npm:@nredd/pi-subagents@0.22.0-nredd.9"},
        ],
        pins,
    ) == [{"source": "npm:@nredd/pi-subagents@0.22.0-nredd.10"}]

    # Collapse retired git + managed npm: both strings keep one string.
    assert repin_packages(
        [
            "git:github.com/nredd/pi-subagents@v0.1.0",
            "npm:@nredd/pi-subagents@0.22.0-nredd.9",
        ],
        pins,
    ) == ["npm:@nredd/pi-subagents@0.22.0-nredd.10"]

    # Equivalent resource filters collapse; filtered wins over unfiltered.
    assert repin_packages(
        [
            "git:github.com/nredd/pi-subagents@v0.1.0",
            {"source": "npm:@nredd/pi-subagents@0.22.0-nredd.9", "skills": ["a"]},
            {"source": "git:github.com/nredd/pi-subagents@v0.2.0", "skills": ["a"]},
        ],
        pins,
    ) == [{"source": "npm:@nredd/pi-subagents@0.22.0-nredd.10", "skills": ["a"]}]

    # Conflicting resource filters fail closed.
    with pytest.raises(StackCliError, match="Conflicting resource filters"):
        repin_packages(
            [
                {"source": "git:github.com/nredd/pi-subagents@v0.1.0", "skills": ["a"]},
                {"source": "npm:@nredd/pi-subagents@0.22.0-nredd.9", "skills": ["b"]},
            ],
            pins,
        )

    # Retired source without managed replacement in pins fails closed.
    with pytest.raises(StackCliError, match="no managed stack replacement"):
        repin_packages(["git:github.com/nredd/pi-plan-mode@v1.0.0"], pins)


def test_upstream_shaped_snapshot_fails_closed_at_consumer_boundary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """An upstream tag cannot be smuggled into the current fork-only snapshot contract."""
    raw, pin = make_snapshot_bytes()
    document = json.loads(raw)
    canonical_stack = Stack.model_validate(document["stack"]).model_dump(mode="json")
    document["stack"]["core"]["tag"] = "v1.9.0"
    document["gates"]["core"]["tag"] = "v1.9.0"
    canonical_stack["core"]["tag"] = "v1.9.0"
    canonical = json.dumps(canonical_stack, sort_keys=True, separators=(",", ":")).encode()
    document["stack_sha256"] = hashlib.sha256(canonical).hexdigest()
    raw = json.dumps(document, sort_keys=True, separators=(",", ":")).encode()
    pin = pin.model_copy(update={"snapshot_sha256": hashlib.sha256(raw).hexdigest()})
    pin_path = write_pin(tmp_path / "pin.json", pin)
    new_pin_path = tmp_path / "new-pin.json"
    env = {"PI_STACK_CACHE": str(tmp_path / "cache")}
    calls: list[str] = []
    monkeypatch.setattr(stack_cli, "fetch_bytes", lambda _url: raw)
    monkeypatch.setattr(stack_cli, "verify_public_attestation", lambda *_args: calls.append("verify"))

    assert main(["sync", "--pin", str(pin_path)], env) == 1
    capsys.readouterr()
    assert main(["pin", "--pin", str(new_pin_path), SOURCE_SHA], env) == 1
    capsys.readouterr()
    assert not calls
    assert not new_pin_path.exists()
    assert not (tmp_path / "cache" / f"{pin.snapshot_sha256}.json").exists()
    assert main(["show", "--pin", str(pin_path)], env) == CACHE_MISS_EXIT_CODE
    capsys.readouterr()
    monkeypatch.setattr("sys.stdin", io.StringIO('["npm:@nredd/pi-subagents@0.1.0"]'))
    assert main(["repin", "--pin", str(pin_path)], env) == CACHE_MISS_EXIT_CODE
    assert capsys.readouterr().out == ""


def test_main_cli_subcommands(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Exercise `show`, `sync`, `repin`, `pin` and error exit codes through `main`."""
    raw, pin = make_snapshot_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)
    env = {"PI_STACK_CACHE": str(tmp_path / "cache")}

    # `show` on empty cache exits with CACHE_MISS_EXIT_CODE (3).
    assert main(["show", "--pin", str(pin_path)], env) == CACHE_MISS_EXIT_CODE
    assert "not cached" in capsys.readouterr().err

    # `sync` fetches and populates cache.
    monkeypatch.setattr(stack_cli, "fetch_bytes", lambda _url: raw)
    monkeypatch.setattr(stack_cli, "verify_public_attestation", lambda *_args: None)
    assert main(["sync", "--pin", str(pin_path)], env) == 0
    assert f"pi stack fetched: {SOURCE_SHA}" in capsys.readouterr().out

    # `show` now prints the verified JSON summary.
    assert main(["show", "--pin", str(pin_path)], env) == 0
    shown = json.loads(capsys.readouterr().out)
    assert shown["source_sha"] == SOURCE_SHA

    # `repin` reads stdin and prints repinned array.
    monkeypatch.setattr("sys.stdin", io.StringIO('["npm:@nredd/pi-subagents@0.1.0"]'))
    assert main(["repin", "--pin", str(pin_path)], env) == 0
    assert json.loads(capsys.readouterr().out) == ["npm:@nredd/pi-subagents@0.22.0-nredd.10"]

    # `repin` rejects invalid JSON on stdin with exit code 1.
    monkeypatch.setattr("sys.stdin", io.StringIO("{not json"))
    assert main(["repin", "--pin", str(pin_path)], env) == 1
    assert "Invalid JSON on stdin" in capsys.readouterr().err

    # `pin` records a new pin file.
    new_pin_path = tmp_path / "new-pin.json"
    assert main(["pin", "--pin", str(new_pin_path), SOURCE_SHA], env) == 0
    assert f"pinned stack/{SOURCE_SHA}" in capsys.readouterr().out
    assert read_pin(new_pin_path) == pin


def test_entry_source_variants() -> None:
    """`entry_source` reads string and object entries and ignores everything else."""
    assert entry_source("npm:a@1") == "npm:a@1"
    assert entry_source({"source": "npm:a@1", "skills": []}) == "npm:a@1"
    assert entry_source({"source": 3}) is None
    assert entry_source({}) is None
    assert entry_source(42) is None


def test_store_cached_removes_temp_file_on_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A failed atomic replace leaves no `<digest>.json.<pid>.tmp` behind."""
    raw, pin = make_snapshot_bytes()
    env = {"PI_STACK_CACHE": str(tmp_path / "cache")}

    def fail_replace(self: Path, _target: Path) -> Path:
        raise OSError("replace failed")

    monkeypatch.setattr(Path, "replace", fail_replace)
    with pytest.raises(StackCliError, match="Cannot store cached snapshot"):
        stack_cli._store_cached(raw, pin, env)
    assert list((tmp_path / "cache").iterdir()) == []


@pytest.mark.parametrize(
    ("payload", "exit_code", "expected"),
    [
        (
            '{"vulnerabilities": {}, "metadata": {"vulnerabilities": '
            '{"moderate": 0, "high": 0, "critical": 0}}}',
            0,
            0,
        ),
        (
            '{"vulnerabilities": {"example": {"severity": "high"}}, "metadata": '
            '{"vulnerabilities": {"moderate": 0, "high": 1, "critical": 0}}}',
            1,
            1,
        ),
        (
            '{"vulnerabilities": {"JSONStream": {"severity": "high"}}, "metadata": '
            '{"vulnerabilities": {"moderate": 0, "high": 1, "critical": 0}}}',
            1,
            1,
        ),
        ("not-json-secret", 1, 3),
        ('{"error": "secret"}', 1, 3),
        (
            '{"vulnerabilities": [], "metadata": {"vulnerabilities": '
            '{"moderate": 0, "high": 0, "critical": 0}}}',
            0,
            3,
        ),
        (
            '{"vulnerabilities": {"BAD NAME": {"severity": "high"}}, "metadata": '
            '{"vulnerabilities": {"moderate": 0, "high": 1, "critical": 0}}}',
            1,
            3,
        ),
        (
            '{"vulnerabilities": {}, "metadata": {"vulnerabilities": '
            '{"moderate": 0, "high": 0, "critical": 0}}}',
            1,
            3,
        ),
    ],
)
def test_audit_fake_npm(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], payload: str, exit_code: int, expected: int
) -> None:
    """Run an audit without modifying the prefix or leaking npm diagnostics."""
    prefix = tmp_path / "agent" / "npm"
    prefix.mkdir(parents=True)
    (prefix / "package-lock.json").write_text("{}")
    npm = tmp_path / "npm"
    args_file = tmp_path / "args.json"
    npm.write_text(
        "#!/usr/bin/python3\nimport json, sys\nfrom pathlib import Path\n"
        f"Path({str(args_file)!r}).write_text(json.dumps(sys.argv[1:]))\n"
        f"print({payload!r})\nsys.exit({exit_code})\n"
    )
    npm.chmod(0o755)
    before = {p.name: p.read_bytes() for p in prefix.iterdir()}
    result = main(["audit", "--agent-dir", str(prefix.parent)], os.environ | {"PATH": str(tmp_path)})
    output = capsys.readouterr()
    assert result == expected
    if "JSONStream" in payload:
        assert "JSONStream: high" in output.out
    assert "secret" not in output.out + output.err
    assert {p.name: p.read_bytes() for p in prefix.iterdir()} == before
    assert json.loads(args_file.read_text()) == [
        "audit",
        "--json",
        "--audit-level=moderate",
        "--prefix",
        str(prefix),
    ]


def test_audit_missing_lock_and_npm(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """Missing lock or executable is advisory failure, not a repair."""
    prefix = tmp_path / "npm"
    prefix.mkdir()
    assert main(["audit", "--agent-dir", str(tmp_path)], {"PATH": ""}) == 3
    (prefix / "package-lock.json").write_text("{}")
    assert main(["audit", "--agent-dir", str(tmp_path)], {"PATH": ""}) == 3
    assert "fix" not in capsys.readouterr().out


SENTINEL = "SENTINEL-d34db33f-do-not-echo"


def _snapshot_with(mutate: Any) -> tuple[bytes, StackPin]:
    """Return digest-matched snapshot bytes whose document was changed by `mutate`."""
    raw, pin = make_snapshot_bytes()
    document = json.loads(raw)
    mutate(document)
    mutated = json.dumps(document, sort_keys=True, separators=(",", ":")).encode()
    return mutated, pin.model_copy(update={"snapshot_sha256": hashlib.sha256(mutated).hexdigest()})


def test_show_disabled_and_unfiltered_contract(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """The cached CLI reports disabled declarations and omits an absent agent policy."""
    raw, pin = make_snapshot_bytes()
    document = json.loads(raw)
    document["stack"]["sources"] = [
        "npm:@nredd/pi-subagents@0.22.0-nredd.10",
        "npm:@nredd/pi-preset@1.0.0",
        "npm:@nredd/pi-todo@1.0.0",
        "git:github.com/example/other@v1.0.0",
    ]
    document["stack"]["disabled_extensions"] = {"npm:@nredd/pi-todo@1.0.0": "disabled for test"}
    document["stack_sha256"] = stack_bytes(Stack.model_validate(document["stack"])).sha256
    raw = json.dumps(document).encode()
    pin = pin.model_copy(update={"snapshot_sha256": hashlib.sha256(raw).hexdigest()})
    pin_path = write_pin(tmp_path / "pin.json", pin)
    cache = tmp_path / "cache"
    cache.mkdir()
    (cache / f"{pin.snapshot_sha256}.json").write_bytes(raw)
    assert main(["show", "--pin", str(pin_path)], {"PI_STACK_CACHE": str(cache)}) == 0
    shown = json.loads(capsys.readouterr().out)
    assert shown["disabled_extensions"] == {"npm:@nredd/pi-todo@1.0.0": "disabled for test"}
    assert shown["declarations"][2] == {"source": "npm:@nredd/pi-todo@1.0.0", "extensions": []}
    assert "package_agents" not in shown


def _poison_schema(document: dict[str, Any]) -> None:
    document["schema_version"] = SENTINEL


def _poison_source_sha(document: dict[str, Any]) -> None:
    document["source_sha"] = "c" * 40


@pytest.mark.parametrize(("mutate", "sentinel"), [(_poison_schema, SENTINEL), (_poison_source_sha, "c" * 40)])
def test_cli_diagnostics_never_echo_fetched_content(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    mutate: Any,
    sentinel: str,
) -> None:
    """Invalid fetched/cached snapshots fail with fixed text on `sync`, `show` and `pin`."""
    raw, pin = _snapshot_with(mutate)
    pin_path = write_pin(tmp_path / "pin.json", pin)
    env = {"PI_STACK_CACHE": str(tmp_path / "cache")}
    monkeypatch.setattr(stack_cli, "fetch_bytes", lambda _url: raw)
    monkeypatch.setattr(stack_cli, "verify_public_attestation", lambda *_args: None)

    assert main(["sync", "--pin", str(pin_path)], env) == 1
    assert main(["pin", "--pin", str(tmp_path / "new.json"), SOURCE_SHA], env) == 1

    cached = tmp_path / "cache" / f"{pin.snapshot_sha256}.json"
    cached.parent.mkdir(parents=True)
    cached.write_bytes(raw)
    assert main(["show", "--pin", str(pin_path)], env) == CACHE_MISS_EXIT_CODE

    captured = capsys.readouterr()
    assert "details withheld" in captured.err
    assert sentinel not in captured.out + captured.err


def test_cli_pin_and_stdin_diagnostics_never_echo_input(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Invalid pin documents and stdin JSON do not echo their values."""
    bad_pin = tmp_path / "bad.json"
    bad_pin.write_text(json.dumps({"schema_version": SENTINEL, "source_sha": SENTINEL}), encoding="utf-8")
    assert main(["show", "--pin", str(bad_pin)], {}) == 1
    monkeypatch.setattr("sys.stdin", io.StringIO("{" + SENTINEL))
    _, pin = make_snapshot_bytes()
    assert main(["repin", "--pin", str(write_pin(tmp_path / "pin.json", pin))], {}) == 1
    captured = capsys.readouterr()
    assert "Invalid pin" in captured.err
    assert SENTINEL not in captured.out + captured.err


def test_cli_download_and_attestation_failures_withhold_error_text(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Fetch and attestation errors report only their class, never their message."""
    raw, pin = make_snapshot_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)
    env = {"PI_STACK_CACHE": str(tmp_path / "cache")}

    def boom_fetch(_url: str) -> bytes:
        raise OSError(SENTINEL)

    monkeypatch.setattr(stack_cli, "fetch_bytes", boom_fetch)
    assert main(["sync", "--pin", str(pin_path)], env) == 1

    def boom_verify(*_args: Any) -> None:
        raise RuntimeError(SENTINEL)

    monkeypatch.setattr(stack_cli, "fetch_bytes", lambda _url: raw)
    monkeypatch.setattr(stack_cli, "verify_public_attestation", boom_verify)
    assert main(["sync", "--pin", str(pin_path)], env) == 1
    captured = capsys.readouterr()
    assert "OSError" in captured.err
    assert "RuntimeError" in captured.err
    assert SENTINEL not in captured.out + captured.err


def test_cli_maps_unexpected_exceptions_to_fixed_message(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Unexpected exceptions exit nonzero with one fixed message and no traceback or detail."""
    _, pin = make_snapshot_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)

    def explode(*_args: Any, **_kwargs: Any) -> Any:
        raise KeyError(SENTINEL)

    monkeypatch.setattr(stack_cli, "load_cached_stack", explode)
    assert main(["show", "--pin", str(pin_path)], {}) == 1
    captured = capsys.readouterr()
    assert captured.err == f"pi-stack: {stack_cli.UNEXPECTED_ERROR_MESSAGE}\n"
    assert captured.out == ""


def test_repin_stdin_rejects_non_utf8_with_fixed_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Undecodable stdin gets the fixed invalid-JSON error, not the unexpected-error message."""
    _, pin = make_snapshot_bytes()
    pin_path = write_pin(tmp_path / "pin.json", pin)
    monkeypatch.setattr("sys.stdin", io.TextIOWrapper(io.BytesIO(b"\xff["), encoding="utf-8"))
    assert main(["repin", "--pin", str(pin_path)], {}) == 1
    assert capsys.readouterr().err == "pi-stack: Invalid JSON on stdin (details withheld)\n"
