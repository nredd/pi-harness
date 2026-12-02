"""Validate the machine-local `<agentDir>/enterprise.local.json` manifest.

The format is a harness contract; `packages/subagents/README.md` documents it. The TypeScript
readers (`packages/subagents/src/enterprise-local.ts`, `packages/session-kit/src/titles/`) must agree
with this validator on every case in `tests/lib/tests/fixtures/enterprise-local/`.

Providers can carry command-backed credentials, so no error ever contains manifest contents: each
failure is one `EnterpriseLocalError` whose message is the class plus a fixed reason.
"""

from __future__ import annotations

import json
import os
import stat
from typing import TYPE_CHECKING, Any, NoReturn

from pydantic import BaseModel, ConfigDict

if TYPE_CHECKING:
    from pathlib import Path

MANIFEST_NAME = "enterprise.local.json"
MANIFEST_VERSION = 1


class EnterpriseLocalError(ValueError):
    """The manifest is unusable; `reason` is a fixed string that never quotes the file."""

    def __init__(self, reason: str) -> None:
        """Record the fixed reason.

        Parameters:
            reason (str): one of the fixed reason strings of this module.
        """
        super().__init__(f"{type(self).__name__}: {reason}")
        self.reason = reason


class Models(BaseModel):
    """The `models` section; unknown keys are kept."""

    model_config = ConfigDict(extra="allow")

    providers: dict[str, Any] | None = None


class Manifest(BaseModel):
    """A validated manifest. Unknown top-level keys are allowed, like the TypeScript readers."""

    model_config = ConfigDict(extra="allow")

    version: int
    settings: dict[str, Any] | None = None
    models: Models | None = None
    subagents: dict[str, Any] | None = None


def _refuse(reason: str) -> NoReturn:
    """Raise the one typed error.

    Parameters:
        reason (str): fixed reason.

    Raises:
        EnterpriseLocalError: always.
    """
    raise EnterpriseLocalError(reason)


def _reject_constant(_name: str) -> NoReturn:
    """Refuse `NaN` / `Infinity`, which `JSON.parse` also rejects.

    Parameters:
        _name (str): the literal; never quoted.

    Raises:
        EnterpriseLocalError: always.
    """
    _refuse("not valid JSON")


def _is_object(value: object) -> bool:
    """Return whether `value` is a JSON object.

    Parameters:
        value (object): parsed JSON.

    Returns:
        bool: `True` for a `dict`.
    """
    return isinstance(value, dict)


def _read(path: Path) -> str:
    """Read a regular, owner-only file without following a symlink.

    Parameters:
        path (Path): manifest path.

    Returns:
        str: the file text.

    Raises:
        EnterpriseLocalError: not a regular file, group/other accessible, or unreadable.
    """
    try:
        if stat.S_ISLNK(path.lstat().st_mode):
            _refuse("must be a regular file, not a symlink")
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    except OSError:
        _refuse("cannot be read")
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            _refuse("must be a regular file")
        if stat.S_IMODE(info.st_mode) & 0o077:
            _refuse("permissions must not grant group or other access")
        with os.fdopen(fd, "rb") as handle:
            fd = -1
            return handle.read().decode("utf-8")
    except (OSError, UnicodeDecodeError):
        _refuse("cannot be read")
    finally:
        if fd >= 0:
            os.close(fd)


def validate(path: Path) -> Manifest:
    """Validate the manifest at `path`.

    Parameters:
        path (Path): the manifest file.

    Returns:
        Manifest: the parsed manifest.

    Raises:
        EnterpriseLocalError: any rule fails; the message never includes file contents.
    """
    text = _read(path)
    try:
        raw = json.loads(text, parse_constant=_reject_constant)
    except (ValueError, RecursionError):
        _refuse("not valid JSON")
    if not _is_object(raw):
        _refuse("expected a JSON object")
    version = raw.get("version")
    if isinstance(version, bool) or not isinstance(version, int | float) or version != MANIFEST_VERSION:
        _refuse(f"unsupported manifest version (expected {MANIFEST_VERSION})")
    for section in ("settings", "models", "subagents"):
        if section in raw and not _is_object(raw[section]):
            _refuse(f'section "{section}" must be an object')
    models = raw.get("models")
    if models is not None and "providers" in models and not _is_object(models["providers"]):
        _refuse('section "models.providers" must be an object')
    return Manifest.model_validate({**raw, "version": MANIFEST_VERSION})


def load(agent_dir: Path) -> Manifest | None:
    """Load `<agent_dir>/enterprise.local.json`.

    Parameters:
        agent_dir (Path): the pi agent directory.

    Returns:
        Manifest | None: the manifest, or `None` when the file is absent.

    Raises:
        EnterpriseLocalError: the file exists but is invalid.
    """
    path = agent_dir / MANIFEST_NAME
    try:
        path.lstat()
    except FileNotFoundError:
        return None
    except OSError:
        _refuse("cannot be read")
    return validate(path)
