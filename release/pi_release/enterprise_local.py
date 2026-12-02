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
from pathlib import Path
from typing import TYPE_CHECKING, Any, NoReturn

from pydantic import BaseModel, ConfigDict, ValidationError, field_validator

if TYPE_CHECKING:
    from collections.abc import Mapping

MANIFEST_NAME = "enterprise.local.json"
MANIFEST_VERSION = 1
_SYMLINK = "must be a regular file, not a symlink"
_NOT_REGULAR = "must be a regular file"
_PERMISSIONS = "permissions must not grant group or other access"
_UNREADABLE = "cannot be read"
_NOT_JSON = "not valid JSON"
_NOT_OBJECT = "expected a JSON object"
_VERSION = f"unsupported manifest version (expected {MANIFEST_VERSION})"


class EnterpriseLocalError(ValueError):
    """The manifest is unusable; `reason` is a fixed string that never quotes the file."""

    def __init__(self, reason: str) -> None:
        """Record the fixed reason.

        Parameters:
            reason (str): one of the fixed reason strings of this module.
        """
        super().__init__(f"{type(self).__name__}: {reason}")
        self.reason = reason


def _refuse(reason: str) -> NoReturn:
    """Raise the one typed error.

    Parameters:
        reason (str): fixed reason.

    Raises:
        EnterpriseLocalError: always.
    """
    raise EnterpriseLocalError(reason)


def _present(value: object) -> object:
    """Refuse an explicit JSON `null` where a section object may only be absent.

    Parameters:
        value (object): the raw section value.

    Returns:
        object: `value`.

    Raises:
        ValueError: `value` is `None`.
    """
    if value is None:
        raise ValueError("null")
    return value


class Models(BaseModel):
    """The `models` section; unknown keys are kept."""

    model_config = ConfigDict(extra="allow")

    providers: dict[str, Any] | None = None

    _providers_not_null = field_validator("providers", mode="before")(_present)


class Manifest(BaseModel):
    """A validated manifest. Unknown top-level keys are allowed, like the TypeScript readers."""

    model_config = ConfigDict(extra="allow")

    version: int
    settings: dict[str, Any] | None = None
    models: Models | None = None
    subagents: dict[str, Any] | None = None

    _sections_not_null = field_validator("settings", "models", "subagents", mode="before")(_present)

    @field_validator("version", mode="before")
    @classmethod
    def _exactly_one(cls, value: object) -> int:
        """Accept the number `1` (also `1.0`, as `JSON.parse` does) but not `true` or a string.

        Parameters:
            value (object): the raw `version`.

        Returns:
            int: `1`.

        Raises:
            ValueError: anything else.
        """
        if isinstance(value, bool) or not isinstance(value, int | float) or value != MANIFEST_VERSION:
            raise ValueError("version")
        return MANIFEST_VERSION


def _reject_constant(_name: str) -> NoReturn:
    """Refuse `NaN` / `Infinity`, which `JSON.parse` also rejects.

    Parameters:
        _name (str): the literal; never quoted.

    Raises:
        EnterpriseLocalError: always.
    """
    _refuse(_NOT_JSON)


def _read(path: Path) -> str | None:
    """Read a regular, owner-only file without following a symlink; one `lstat`, one open.

    Every refusal is raised outside any `except` block, so no parser or OS exception stays attached
    as `__context__` for a traceback or `logging.exception` to render.

    Parameters:
        path (Path): manifest path.

    Returns:
        str | None: the file text, or `None` when the path does not exist.

    Raises:
        EnterpriseLocalError: not a regular file, group/other accessible, or unreadable.
    """
    reason: str | None = None
    text: str | None = None
    fd = -1
    try:
        if stat.S_ISLNK(path.lstat().st_mode):
            reason = _SYMLINK
        else:
            fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    except FileNotFoundError:
        return None
    except OSError:
        reason = _UNREADABLE
    if reason is None:
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                reason = _NOT_REGULAR
            elif stat.S_IMODE(info.st_mode) & 0o077:
                reason = _PERMISSIONS
            else:
                with os.fdopen(fd, "rb") as handle:
                    fd = -1
                    text = handle.read().decode("utf-8")
        except (OSError, UnicodeDecodeError):
            reason = _UNREADABLE
        finally:
            if fd >= 0:
                os.close(fd)
    if reason is not None:
        _refuse(reason)
    return text


def _reason(error: ValidationError) -> str:
    """Name the first failed field as a fixed reason, never echoing its input.

    Parameters:
        error (ValidationError): the model failure.

    Returns:
        str: the fixed reason.
    """
    first = error.errors(include_input=False, include_context=False)[0]
    location = first["loc"]
    if first["type"] == "string_unicode":
        # A lone surrogate in an unknown key: JSON-valid, but not encodable.
        return _NOT_JSON
    if not location:
        return _NOT_OBJECT
    if location == ("version",):
        return _VERSION
    return f'section "{".".join(str(part) for part in location)}" must be an object'


def _parse(text: str) -> Manifest:
    """Parse and validate manifest text.

    Python's JSON limits (extreme nesting, integers over 4300 digits) and lone surrogates in unknown
    keys refuse documents `JSON.parse` accepts; all surface as `not valid JSON`.

    Parameters:
        text (str): the decoded file.

    Returns:
        Manifest: the manifest.

    Raises:
        EnterpriseLocalError: any rule fails.
    """
    reason: str
    try:
        return Manifest.model_validate(json.loads(text, parse_constant=_reject_constant))
    except ValidationError as error:
        reason = _reason(error)
    except (ValueError, UnicodeError, RecursionError):
        reason = _NOT_JSON
    # Raised after the handler: the pydantic error would otherwise stay attached as `__context__`,
    # and its rendering quotes the input (providers carry command-backed credentials).
    _refuse(reason)


def validate(path: Path) -> Manifest:
    """Validate the manifest at `path`.

    Parameters:
        path (Path): the manifest file.

    Returns:
        Manifest: the parsed manifest.

    Raises:
        EnterpriseLocalError: any rule fails or the file is absent; the message never includes contents.
    """
    text = _read(path)
    if text is None:
        _refuse(_UNREADABLE)
    return _parse(text)


def default_agent_dir(env: Mapping[str, str]) -> Path:
    """Resolve the Pi agent directory from the environment or home."""
    configured = env.get("PI_CODING_AGENT_DIR")
    if configured:
        return Path(configured).expanduser().resolve()
    return (Path(env.get("HOME") or str(Path.home())) / ".pi" / "agent").resolve()


def load(agent_dir: Path) -> Manifest | None:
    """Load `<agent_dir>/enterprise.local.json`.

    Parameters:
        agent_dir (Path): the pi agent directory.

    Returns:
        Manifest | None: the manifest, or `None` when the file is absent.

    Raises:
        EnterpriseLocalError: the file exists but is invalid.
    """
    text = _read(agent_dir / MANIFEST_NAME)
    return None if text is None else _parse(text)
