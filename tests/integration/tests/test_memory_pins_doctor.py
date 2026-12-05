"""Static memory pin checks for pi-doctor.

References:
- https://github.com/nredd/pi-harness/issues/1520
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from pi_release.doctor import MANIFEST_MAX_BYTES, _deferred_tools_path, join_lexical, run_doctor

TOOLS = ["memory_write", "memory_read", "memory_search", "memory_status", "scratchpad"]
PACKAGES = ["npm:pi-deferred-context-engine@0.5.0", {"source": "npm:pi-memory@0.4.2"}]


def write_json(path: Path, data: object) -> None:
    """Write a JSON fixture."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


def result(agent: Path, env: dict[str, str]) -> str:
    """Return the memory check status."""
    return next(row.status for row in run_doctor(agent, env=env, strict=True) if row.name == "memory-pins")


def valid() -> dict[str, object]:
    """Return a valid deferred-tools config."""
    return {"promotionLifetime": "session", "alwaysActive": TOOLS, "neverDefer": TOOLS}


@pytest.mark.parametrize("packages", [[], PACKAGES[:1], PACKAGES[1:]])
def test_skip(tmp_path: Path, packages: list[object]) -> None:
    """Both packages are required to run the check."""
    write_json(tmp_path / "settings.json", {"packages": packages})
    assert result(tmp_path, {}) == "skip"


@pytest.mark.parametrize(
    "change",
    [
        {"promotionLifetime": "run"},
        {"alwaysActive": []},
        {"neverDefer": []},
        {"blockedTools": ["memory_read"]},
        {"blockedPrefixes": ["memory_"]},
        {"blockedTools": "memory_read"},
        {"blockedPrefixes": [4]},
    ],
)
def test_bad_config(tmp_path: Path, change: dict[str, object]) -> None:
    """Missing, blocked or malformed pins fail."""
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    write_json(tmp_path / "deferred-tools.json", valid() | change)
    assert result(tmp_path, {}) == "fail"


def test_config_paths(tmp_path: Path) -> None:
    """Overrides and nested config precedence follow the engine, including dangling links."""
    agent = tmp_path / "home-agent"
    write_json(agent / "settings.json", {"packages": PACKAGES})
    write_json(agent / "deferred-tools.json", valid())
    assert result(agent, {}) == "pass"
    override = tmp_path / "override.json"
    write_json(override, valid())
    assert (
        result(agent, {"PI_DEFERRED_TOOLS_CONFIG": str(override), "OMP_DEFERRED_TOOLS_CONFIG": "missing"})
        == "pass"
    )
    assert result(agent, {"OMP_DEFERRED_TOOLS_CONFIG": str(override)}) == "pass"
    root = tmp_path / "root"
    write_json(root / "deferred-tools.json", valid())
    assert result(agent, {"PI_CONFIG_DIR": str(root), "OMP_CONFIG_DIR": "missing"}) == "pass"
    assert result(agent, {"OMP_CONFIG_DIR": str(root)}) == "pass"
    nested = root / "agent" / "deferred-tools.json"
    write_json(nested, valid() | {"promotionLifetime": "run"})
    assert result(agent, {"PI_CONFIG_DIR": str(root)}) == "fail"
    nested.unlink()
    nested.symlink_to(root / "missing")
    assert result(agent, {"PI_CONFIG_DIR": str(root)}) == "fail"
    nested.unlink()
    (root / "deferred-tools.json").unlink()
    assert result(agent, {"PI_CONFIG_DIR": str(root)}) == "fail"
    assert result(agent, {"PI_CODING_AGENT_DIR": str(agent)}) == "pass"
    assert result(agent, {"PI_CODING_AGENT_DIR": agent.as_uri()}) == "pass"


@pytest.mark.parametrize("key", ["PI_CONFIG_DIR", "OMP_CONFIG_DIR"])
@pytest.mark.parametrize("absolute", [False, True])
def test_cfg_root_joins_lexically(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, key: str, absolute: bool
) -> None:
    """The engine collapses `link/..` before looking up either config candidate.

    Parameters:
        tmp_path (Path): isolated filesystem root.
        monkeypatch (pytest.MonkeyPatch): environment isolation fixture.
        key (str): config directory override name.
        absolute (bool): whether the override is absolute.
    """
    monkeypatch.chdir(tmp_path)
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    (tmp_path / "real" / "deep").mkdir(parents=True)
    (tmp_path / "link").symlink_to(tmp_path / "real" / "deep", target_is_directory=True)
    write_json(tmp_path / "real" / "cfg" / "agent" / "deferred-tools.json", valid())
    flat = tmp_path / "cfg" / "deferred-tools.json"
    write_json(flat, valid() | {"alwaysActive": []})
    root = f"//{str(tmp_path).lstrip('/')}/link/../cfg" if absolute else "link/../cfg"
    assert result(tmp_path, {key: root}) == "fail"
    write_json(flat, valid())
    nested = flat.parent / "agent" / flat.name
    write_json(nested, valid() | {"neverDefer": []})
    assert result(tmp_path, {key: root}) == "fail"
    nested.unlink()
    assert result(tmp_path, {key: root}) == "pass"
    literal = f"{root}/agent/deferred-tools.json"
    assert result(tmp_path, {"PI_DEFERRED_TOOLS_CONFIG": literal}) == "pass"
    assert result(tmp_path, {"PI_DEFERRED_TOOLS_CONFIG": f"{literal}/"}) == "fail"


def test_agent_dir_joins_lexically(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The agent directory join collapses dot segments before following links.

    Parameters:
        tmp_path (Path): isolated filesystem root.
        monkeypatch (pytest.MonkeyPatch): working directory fixture.
    """
    monkeypatch.chdir(tmp_path)
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    (tmp_path / "real" / "deep").mkdir(parents=True)
    (tmp_path / "link").symlink_to(tmp_path / "real" / "deep", target_is_directory=True)
    write_json(tmp_path / "real" / "cfg" / "deferred-tools.json", valid())
    write_json(tmp_path / "cfg" / "deferred-tools.json", valid() | {"alwaysActive": []})
    assert result(tmp_path, {"PI_CODING_AGENT_DIR": "link/../cfg"}) == "fail"


def test_agent_dir_remote_file_url_fails(tmp_path: Path) -> None:
    """Reject a remote file URL even if its path names a valid local config.

    Parameters:
        tmp_path (Path): isolated filesystem root.
    """
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    write_json(tmp_path / "deferred-tools.json", valid())
    assert result(tmp_path, {"PI_CODING_AGENT_DIR": f"file://remote{tmp_path}"}) == "fail"


@pytest.mark.parametrize("escape", ["%zz", "%ff", "%2f"])
def test_agent_dir_malformed_file_url_fails(tmp_path: Path, escape: str) -> None:
    """Reject invalid URL escapes even when the literal directory exists."""
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    agent = tmp_path / f"agent{escape}"
    write_json(agent / "deferred-tools.json", valid())
    assert result(tmp_path, {"PI_CODING_AGENT_DIR": agent.as_uri().replace("%25", "%")}) == "fail"


def test_encoded_slash_is_rejected_even_when_target_exists(tmp_path: Path) -> None:
    """An encoded slash cannot select an otherwise valid policy."""
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    agent = tmp_path / "agent" / "child"
    write_json(agent / "deferred-tools.json", valid())
    assert result(tmp_path, {"PI_CODING_AGENT_DIR": agent.as_uri().replace("/child", "%2fchild")}) == "fail"


def test_file_url_dot_segments_cannot_false_pass(tmp_path: Path) -> None:
    """A URL whose normalization differs from Node cannot select a valid wrong policy."""
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    write_json(tmp_path / "cfg" / "deferred-tools.json", valid())
    write_json(tmp_path / "a" / "cfg" / "deferred-tools.json", valid() | {"alwaysActive": []})
    url = f"file://{tmp_path}/a//../cfg"
    row = next(
        row for row in run_doctor(tmp_path, env={"PI_CODING_AGENT_DIR": url}) if row.name == "memory-pins"
    )
    assert (row.status, row.reason) == ("fail", "filesystem or URL unavailable")


def test_file_url_localhost_root_is_absolute(tmp_path: Path) -> None:
    """A host-only file URL resolves to the filesystem root, not the working directory."""
    assert _deferred_tools_path(tmp_path, {"PI_CODING_AGENT_DIR": "file://localhost"}) == Path(
        "/deferred-tools.json"
    )


def test_file_url_normalization_matches_node(tmp_path: Path) -> None:
    """Ambiguous file URLs cannot select a different policy from Node's URL parser."""
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    good = tmp_path / "good"
    write_json(good / "deferred-tools.json", valid())
    assert result(tmp_path, {"PI_CODING_AGENT_DIR": f"file://LOCALHOST{good}"}) == "pass"
    write_json(tmp_path / "good " / "deferred-tools.json", valid())
    write_json(good / "deferred-tools.json", valid() | {"alwaysActive": []})
    assert result(tmp_path, {"PI_CODING_AGENT_DIR": f"file://{good} "}) == "fail"
    write_json(tmp_path / "good\\child" / "deferred-tools.json", valid())
    assert result(tmp_path, {"PI_CODING_AGENT_DIR": f"file://{good}\\child"}) == "fail"


def test_lexical_root_matches_node() -> None:
    """An absolute filesystem root never gains a second leading slash."""
    assert str(join_lexical("/", "agent/deferred-tools.json")) == "/agent/deferred-tools.json"


def test_nonstandard_json_constants_fail(tmp_path: Path) -> None:
    """Reject constants that Python accepts but Node's JSON.parse rejects."""
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    write_json(tmp_path / "deferred-tools.json", valid() | {"extra": float("nan")})
    assert result(tmp_path, {}) == "fail"


def test_nested_candidate_not_directory_fails_without_flat_fallback(tmp_path: Path) -> None:
    """An ENOTDIR probe fails rather than falling back to the flat configuration."""
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    root = tmp_path / "config"
    write_json(root / "deferred-tools.json", valid())
    (root / "agent").write_text("not a directory", encoding="utf-8")
    assert result(tmp_path, {"PI_CONFIG_DIR": str(root)}) == "fail"


@pytest.mark.parametrize("bytes_hex", ["ff", "c328"])
def test_invalid_utf8_fails(tmp_path: Path, bytes_hex: str) -> None:
    """Invalid UTF-8 is reported as a failed check."""
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    (tmp_path / "deferred-tools.json").write_bytes(bytes.fromhex(bytes_hex))
    assert result(tmp_path, {}) == "fail"


def test_oversized_config_fails(tmp_path: Path) -> None:
    """A valid JSON object exceeding the byte cap fails."""
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    raw = json.dumps(valid()).encode()
    (tmp_path / "deferred-tools.json").write_bytes(raw + b" " * (MANIFEST_MAX_BYTES + 1 - len(raw)))
    assert result(tmp_path, {}) == "fail"


def test_fifo_config_fails_promptly(tmp_path: Path) -> None:
    """A FIFO cannot block a doctor invocation."""
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    os.mkfifo(tmp_path / "deferred-tools.json")
    script = (
        "from pathlib import Path; from pi_release.doctor import run_doctor; import sys; "
        "print(next(x.status for x in run_doctor(Path(sys.argv[1]), env={}) if x.name == 'memory-pins'))"
    )
    proc = subprocess.run(
        [sys.executable, "-c", script, str(tmp_path)], capture_output=True, text=True, timeout=3, check=False
    )
    assert proc.returncode == 0
    assert proc.stdout.strip() == "fail"


def test_tilde_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Only Pi's literal tilde and slash-prefixed tilde expand."""
    monkeypatch.setattr("pi_release.doctor.Path.home", lambda: tmp_path)
    write_json(tmp_path / "settings.json", {"packages": PACKAGES})
    write_json(tmp_path / "deferred-tools.json", valid())
    assert result(tmp_path, {"PI_CODING_AGENT_DIR": "~"}) == "pass"
    assert result(tmp_path, {"PI_CODING_AGENT_DIR": "~/missing"}) == "fail"
