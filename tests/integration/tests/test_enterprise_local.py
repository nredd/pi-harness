"""`pi_release.enterprise_local` against the shared conformance corpus and its failure paths.

The corpus in `tests/lib/tests/fixtures/enterprise-local/` is also run by the `pi-subagents` and
`pi-session-kit` readers; a disagreement is fixed in the reader, not encoded in the corpus.
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from pathlib import Path
from typing import Any

import pytest
from pi_release import enterprise_local
from pi_release.enterprise_local import EnterpriseLocalError, Manifest, load, validate

CORPUS = Path(__file__).resolve().parents[2] / "lib" / "tests" / "fixtures" / "enterprise-local"
CASES: list[dict[str, Any]] = json.loads((CORPUS / "cases.json").read_text())["cases"]

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="POSIX mode bits and symlinks")


def materialize(case: dict[str, Any], agent_dir: Path) -> None:
    """Create the case's manifest in `agent_dir`.

    Parameters:
        case (dict[str, Any]): one `cases.json` entry.
        agent_dir (Path): empty directory.
    """
    if case["kind"] == "absent":
        return
    path = agent_dir / enterprise_local.MANIFEST_NAME
    if case["kind"] == "directory":
        path.mkdir(mode=0o700)
        return
    data = bytes.fromhex(case["bytes_hex"]) if "bytes_hex" in case else (CORPUS / case["file"]).read_bytes()
    if case["kind"] == "symlink":
        target = agent_dir / "target.json"
        target.write_bytes(data)
        target.chmod(int(case["mode"], 8))
        path.symlink_to(target)
        return
    path.write_bytes(data)
    path.chmod(int(case["mode"], 8))


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_corpus(case: dict[str, Any], tmp_path: Path) -> None:
    """`load` matches the corpus verdict, and an error never quotes the manifest."""
    materialize(case, tmp_path)
    if case["verdict"] == "invalid":
        with pytest.raises(EnterpriseLocalError) as raised:
            load(tmp_path)
        assert raised.value.reason == case["reason"]
        assert str(raised.value) == f"EnterpriseLocalError: {case['reason']}"
        assert raised.value.__context__ is None
        assert raised.value.__cause__ is None
        rendered = "".join(traceback.format_exception(raised.value))
        for secret in ("example-credential-command", "example.invalid", "example-provider"):
            assert secret not in str(raised.value)
            assert secret not in rendered
        return
    manifest = load(tmp_path)
    if case["verdict"] == "absent":
        assert manifest is None
        return
    assert isinstance(manifest, Manifest)
    assert manifest.version == 1


def test_valid_full_sections(tmp_path: Path) -> None:
    """Sections and unknown top-level keys survive validation."""
    (tmp_path / "enterprise.local.json").write_bytes((CORPUS / "valid_unknown_keys.json").read_bytes())
    (tmp_path / "enterprise.local.json").chmod(0o600)
    manifest = load(tmp_path)
    assert manifest is not None
    assert manifest.subagents == {"modelAliases": {"fast": ["example-provider/example-model"]}}
    assert manifest.model_extra == {"future": {"anything": [1, 2, 3]}}
    (tmp_path / "enterprise.local.json").write_bytes((CORPUS / "valid_full.json").read_bytes())
    full = validate(tmp_path / "enterprise.local.json")
    assert full.models is not None
    assert full.models.providers is not None
    assert "example-provider" in full.models.providers


def write(path: Path, data: bytes) -> Path:
    """Write an owner-only manifest.

    Parameters:
        path (Path): destination.
        data (bytes): contents.

    Returns:
        Path: `path`.
    """
    path.write_bytes(data)
    path.chmod(0o600)
    return path


@pytest.mark.parametrize(
    ("data", "reason"),
    [
        pytest.param(b"\xff\xfe{}", "cannot be read", id="non-utf8"),
        pytest.param(b"[" * 200_000, "not valid JSON", id="unclosed-nesting"),
        # Integer conversion limits can reject inputs accepted by `JSON.parse`.
        pytest.param(b'{"version":1,"x":' + b"9" * 5000 + b"}", "not valid JSON", id="huge-int"),
        # pydantic cannot encode a lone surrogate in an unknown key.
        pytest.param(b'{"version":1,"\\ud800":1}', "not valid JSON", id="lone-surrogate-key"),
    ],
)
def test_parser_limits_are_one_typed_error(tmp_path: Path, data: bytes, reason: str) -> None:
    """Undecodable bytes, parser limits and surrogates never escape as another exception type."""
    with pytest.raises(EnterpriseLocalError) as raised:
        validate(write(tmp_path / "m.json", data))
    assert raised.value.reason == reason


def test_parser_recursion_error_is_typed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Map a parser recursion failure without assuming a runtime-specific nesting limit."""

    def fail(*_args: object, **_kwargs: object) -> None:
        raise RecursionError("sensitive input")

    monkeypatch.setattr(enterprise_local.json, "loads", fail)
    with pytest.raises(EnterpriseLocalError) as raised:
        validate(write(tmp_path / "m.json", b'{"version":1}'))
    assert raised.value.reason == "not valid JSON"
    assert raised.value.__context__ is None
    assert "sensitive input" not in "".join(traceback.format_exception(raised.value))


def test_validate_refuses_an_absent_path(tmp_path: Path) -> None:
    """`validate` has no absent verdict; only `load` returns `None`."""
    with pytest.raises(EnterpriseLocalError, match="cannot be read"):
        validate(tmp_path / "missing.json")


def test_directory_and_fifo_are_not_regular(tmp_path: Path) -> None:
    """A directory or FIFO at the manifest path is refused without blocking."""
    (tmp_path / "enterprise.local.json").mkdir()
    with pytest.raises(EnterpriseLocalError, match="regular file"):
        load(tmp_path)
    fifo_dir = tmp_path / "fifo"
    fifo_dir.mkdir()
    os.mkfifo(fifo_dir / "enterprise.local.json", 0o600)
    with pytest.raises(EnterpriseLocalError, match="regular file"):
        load(fifo_dir)


def test_unreadable_paths_are_typed_errors(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """lstat, open and read failures all surface as the typed error."""
    blocker = tmp_path / "file"
    blocker.write_text("x")
    with pytest.raises(EnterpriseLocalError, match="cannot be read"):
        load(blocker)
    manifest = write(tmp_path / "m.json", b"{}")

    def deny(*_args: object, **_kwargs: object) -> int:
        raise PermissionError("secret path")

    with monkeypatch.context() as patch:
        patch.setattr(os, "open", deny)
        with pytest.raises(EnterpriseLocalError, match="cannot be read") as raised:
            validate(manifest)
        assert "secret" not in str(raised.value)

    class Broken:
        """A handle whose read fails after a successful open."""

        def __init__(self, handle: Any) -> None:
            self.handle = handle

        def __enter__(self) -> Broken:
            return self

        def __exit__(self, *_exc: object) -> None:
            self.handle.close()

        def fileno(self) -> int:
            return self.handle.fileno()

        def read(self) -> bytes:
            raise OSError("secret read")

    real = os.fdopen
    with monkeypatch.context() as patch:
        patch.setattr(os, "fdopen", lambda fd, mode: Broken(real(fd, mode)))
        with pytest.raises(EnterpriseLocalError, match="cannot be read"):
            validate(manifest)


SECRET = "real-credential-command"


@pytest.mark.parametrize(
    "document",
    [
        pytest.param('{"version":1,"apiKey":"!%s","models":{"providers":[]}}', id="bad-section"),
        pytest.param('{"version":2,"apiKey":"!%s"}', id="bad-version"),
        pytest.param('["!%s"]', id="root-array"),
        pytest.param('{"version":1,"apiKey":"!%s",}', id="bad-json"),
        pytest.param('{"version":1,"apiKey":"!%s","n":NaN}', id="nan"),
        pytest.param('{"version":1,"apiKey":"!%s","\\ud800":1}', id="lone-surrogate-key"),
    ],
)
def test_refusal_never_renders_credentials(tmp_path: Path, document: str) -> None:
    """A normal traceback or `logging.exception` of a refusal never prints manifest text.

    The pydantic and JSON errors quote their input, so none may stay attached as `__context__`.
    """
    with pytest.raises(EnterpriseLocalError) as raised:
        validate(write(tmp_path / "m.json", (document % SECRET).encode()))
    assert raised.value.__context__ is None
    assert raised.value.__cause__ is None
    assert SECRET not in "".join(traceback.format_exception(raised.value))
