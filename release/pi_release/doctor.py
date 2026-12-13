"""Read-only harness health checks for an installed Pi agent directory.

Absorbs the harness-owned checks (settings schema validation, owned npm integrity against a
digest-pinned promoted or stock stack snapshot, `@nredd/pi-subagents` model-tier and tier-runtime validation, and
`@nredd/pi-subscription-router` config and startup-order checks, and memory-pins) without touching
credentials, network resources, or dotfiles-specific state. This doctor is POSIX-only.

References:
- https://github.com/nredd/pi-harness/issues/1505
- https://github.com/nredd/pi-harness/issues/1519
- https://github.com/nredd/pi-harness/issues/1520
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import re
import stat
import sys
import tarfile
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, NamedTuple
from urllib.parse import unquote, urlparse

from pi_release import enterprise_local
from pi_release.dev_bundle import PackedPackage, relative_entry
from pi_release.local_source import normalize_local_source
from pi_release.managed_settings import managed_settings_drift
from pi_release.runtime_lock import sri
from pi_release.stack import package_agents_policy, package_declarations, source_string
from pi_release.stack_cli import (
    NPM_SCHEME,
    OWNED_NPM_SCOPE,
    RETIRED_SOURCE_IDENTITIES,
    UNEXPECTED_ERROR_MESSAGE,
    StackCliError,
    entry_source,
    is_owned_source,
    load_cached_snapshot,
    read_dev_stack,
    source_identity,
)
from pi_release.stock_snapshot import StockSnapshot

if TYPE_CHECKING:
    from collections.abc import Iterator, Mapping, Sequence

    from pi_release.promotion import OwnedPackageEvidence, StackSnapshot
    from pi_release.stack import SourceSelection
    from pi_release.stack import Stack

Status = Literal["pass", "warn", "fail", "skip"]

NPM_PIN = re.compile(rf"^{re.escape(NPM_SCHEME)}((?:@[^/@\s]+/)?[^/@\s]+)@(\S*)$")
_NUMERIC = r"0|[1-9][0-9]*"
_PRERELEASE_ID = rf"(?:{_NUMERIC}|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)"
EXACT_VERSION = re.compile(
    rf"^(?:{_NUMERIC})\.(?:{_NUMERIC})\.(?:{_NUMERIC})"
    rf"(?:-{_PRERELEASE_ID}(?:\.{_PRERELEASE_ID})*)?"
    r"(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$",
    re.ASCII,
)
TIER_ID = re.compile(r"^[a-z0-9][a-z0-9._-]*$")
PROVIDER_ID = re.compile(r"^[^\s/]+$")
INVALID_URL_ESCAPE = re.compile(r"%(?![0-9a-fA-F]{2})")
MODEL_REF = re.compile(r"^[^\s/]+/\S+$")
FRONTMATTER_MODEL = re.compile(r"""^model:\s*["']?(@[^\s"']*)["']?\s*$""", re.MULTILINE)
VALID_THINKING_LEVELS = frozenset({"off", "minimal", "low", "medium", "high", "xhigh", "max"})
VALID_STRATEGIES = frozenset({"ordered", "balanced"})
VALID_EXHAUSTION_POLICIES = frozenset({"wait", "fail"})
VALID_POLICY_KINDS = frozenset({"strict-priority", "remaining-balanced", "lexicographic"})
VALID_POLICY_KEYS = frozenset({"version", "kind", "by", "switchMargin", "stickiness"})
VALID_PROVIDER_KEYS = frozenset(
    {"label", "quotaGroup", "evidence", "fallbackOnReadError", "failure", "windows", "collector"}
)
ROUTER_PACKAGE = f"{OWNED_NPM_SCOPE}pi-subscription-router"
ROUTER_PREFIX = f"{NPM_SCHEME}{ROUTER_PACKAGE}@"
IDENTITY_DISPLAY_LIMIT = 80
SETTINGS_KEYS = "settings-keys"
OWNED_INTEGRITY = "owned-integrity"
ROUTER_STARTUP = "router-startup"
MODEL_TIERS = "model-tiers"
MANAGED_SETTINGS = "managed-settings"
STRICT_REQUIRED_CHECKS = frozenset({SETTINGS_KEYS, OWNED_INTEGRITY, MODEL_TIERS})
INVALID_ROUTER_CONFIG = "routed model tier is unavailable: invalid router config"

# Tiers first shipped in @nredd/pi-subagents 0.22.0-nredd.10.
TIER_RUNTIME_FLOOR = 10
TIER_RUNTIME_LINE = "0.22.0-nredd"
TIER_RUNTIME_VERSION = re.compile(rf"^{re.escape(TIER_RUNTIME_LINE)}\.(0|[1-9][0-9]*)$", re.ASCII)
TIER_RUNTIME = "tier-runtime"
SUBAGENTS_PACKAGE = f"{OWNED_NPM_SCOPE}pi-subagents"
MEMORY_PINS = "memory-pins"
ENTERPRISE_MANIFEST = "enterprise-manifest"
# pi-memory 0.4.2 in release/stacks/personal.json.
MEMORY_TOOLS = frozenset({"memory_write", "memory_read", "memory_search", "memory_status", "scratchpad"})
MANIFEST_MAX_BYTES = 1024 * 1024
DEV_ARCHIVE_COMPRESSED_LIMIT = 64 * 1024 * 1024
DEV_ARCHIVE_DECODED_LIMIT = 256 * 1024 * 1024
DEV_ARCHIVE_MEMBER_LIMIT = 100_000
AGENT_DIR_SPELLING_MESSAGE = "agent directory spelling is ambiguous"
PACKAGE_SOURCE_SCHEME = re.compile(
    r"^(?:[A-Za-z][A-Za-z0-9+.-]*://|(?:npm|git|github|https|http|ssh|git\+[A-Za-z0-9+.-]+):)",
    re.IGNORECASE,
)


class _Finding(Exception):
    """Internal fail-closed check failure converted into a `CheckResult`."""


def _path_failure() -> _Finding:
    """Map filesystem and file-URL failures to one path-free diagnostic.

    Returns:
        _Finding: fixed diagnostic without local path or exception details.
    """
    return _Finding("filesystem or URL unavailable")


@dataclass(frozen=True)
class CheckResult:
    """Outcome of one read-only harness doctor check."""

    name: str
    status: Status
    reason: str
    verified: int = 0


class _ValidatedDevIntegrity(CheckResult):
    """Mark successful dev validation without counting it as attested integrity."""


def _require(condition: bool, reason: str) -> None:
    """Raise `_Finding(reason)` when `condition` is false.

    Parameters:
        condition (bool): invariant to enforce.
        reason (str): diagnostic message when violated.

    Raises:
        _Finding: `condition` is false.
    """
    if not condition:
        raise _Finding(reason)


def _read_regular_text(path: Path) -> str:
    """Read a UTF-8 regular file without blocking on special files.

    Parameters:
        path (Path): file to read.

    Returns:
        str: decoded file contents.

    Raises:
        _Finding: the opened input is not a regular file.
        OSError: the input cannot be opened or read.
        UnicodeDecodeError: the input is not UTF-8.
    """
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise _path_failure()
        with os.fdopen(fd, "r", encoding="utf-8", closefd=False) as stream:
            return stream.read()
    finally:
        os.close(fd)


def _read_json_object(path: Path, label: str) -> dict[str, Any]:
    """Read a JSON object from `path`, raising `_Finding` on I/O, syntax or type errors.

    Parameters:
        path (Path): JSON file to read.
        label (str): human-readable label for diagnostics.

    Returns:
        dict[str, Any]: parsed JSON object.

    Raises:
        _Finding: the file cannot be read or decoded, is invalid JSON, or is not a JSON object.
    """
    try:
        parsed = json.loads(_read_regular_text(path))
    except (OSError, ValueError, RecursionError) as exc:
        raise _path_failure() from exc
    _require(isinstance(parsed, dict), f"{label} must be a JSON object")
    return parsed


def npm_root(agent_dir: Path) -> Path:
    """Return the agent directory's npm `node_modules` install root."""
    return agent_dir / "npm" / "node_modules"


def _label(name: str) -> str:
    """Return a package identity safe to print: capped to `IDENTITY_DISPLAY_LIMIT` and ASCII-escaped."""
    return ascii(name[:IDENTITY_DISPLAY_LIMIT])


def join_lexical(base: str | Path, rel: str) -> Path:
    """Join POSIX path segments without resolving symlinks, matching Node's path.join.

    Parameters:
        base (str | Path): base path.
        rel (str): relative path segment.

    Returns:
        Path: lexically normalized path.
    """
    base = str(base)
    base = "/" + base.lstrip("/") if base.startswith("/") else base
    joined = f"{base.rstrip('/')}/{rel}" if base.startswith("/") else f"{base}/{rel}" if base else rel
    return Path(os.path.normpath(joined))


def resolve_contained(base: Path, rel: Path) -> Path:
    """Resolve a bundle member and require it to remain under its real root.

    Parameters:
        base (Path): bundle root.
        rel (Path): member relative to the root.

    Returns:
        Path: resolved contained member.

    Raises:
        _Finding: the member escapes the root.
        OSError: the root or member cannot be resolved.
    """
    resolved = (base / rel).resolve(strict=True)
    _require(resolved.is_relative_to(base.resolve(strict=True)), "dev bundle path escapes root")
    return resolved


def _bundle_path(root: Path, path: Path) -> Path:
    """Resolve a bundle member and reject escapes.

    Parameters:
        root (Path): bundle root.
        path (Path): member path.
    Returns:
        Path: resolved contained member.
    Raises:
        _Finding: the root or member is unavailable or escapes the root.
    """
    try:
        if not root.is_dir() or root.is_symlink():
            raise _path_failure()
        return resolve_contained(root, path.relative_to(root))
    except (OSError, RuntimeError, ValueError) as exc:
        raise _path_failure() from exc


@contextmanager
def _bundle_root(root: Path) -> Iterator[int]:
    """Hold a real bundle directory open while its members are inspected.

    Parameters:
        root (Path): bundle root.
    Returns:
        Iterator[int]: held directory descriptor.
    Raises:
        _Finding: the root cannot be opened.
    """
    try:
        if not root.is_dir() or root.is_symlink():
            raise _path_failure()
        fd = os.open(root.resolve(strict=True), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except (OSError, ValueError, RuntimeError) as exc:
        raise _path_failure() from exc
    try:
        yield fd
    finally:
        try:
            os.close(fd)
        except OSError as exc:
            raise _path_failure() from exc


def _bundle_read(root: Path, root_fd: int, path: Path, limit: int | None = None) -> bytes:
    """Read a regular bundle member using no-follow directory descriptors.

    Parameters:
        root (Path): bundle root.
        root_fd (int): held bundle directory descriptor.
        path (Path): member path.
        limit (int | None): optional maximum byte count.
    Returns:
        bytes: member contents.
    Raises:
        _Finding: the member is invalid, unavailable, or exceeds the limit.
    """
    _bundle_path(root, path)
    try:
        parts = path.relative_to(root).parts
        _require(bool(parts) and all(part not in {"", ".", ".."} for part in parts), "invalid bundle path")
        fd = os.dup(root_fd)
        try:
            for part in parts[:-1]:
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                os.close(fd)
                fd = child
            child = os.open(parts[-1], os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=fd)
            try:
                _require(stat.S_ISREG(os.fstat(child).st_mode), "dev bundle member is not regular")
                with os.fdopen(child, "rb", closefd=False) as stream:
                    data = stream.read() if limit is None else stream.read(limit + 1)
                _require(limit is None or len(data) <= limit, "dev bundle member too large")
                return data
            finally:
                os.close(child)
        finally:
            os.close(fd)
    except (OSError, ValueError) as exc:
        raise _path_failure() from exc


@dataclass(frozen=True)
class _DevPackage:
    """An unattested bundle package whose archive identity was checked."""

    name: str
    version: str


@dataclass(frozen=True)
class _DevFailure:
    """A cached failure reason without an exception traceback."""

    reason: str


_DEV_PACKAGE_CACHE: ContextVar[dict[tuple[Path, str], _DevPackage | _DevFailure | None] | None] = ContextVar(
    "dev_package_cache", default=None
)


def _dev_package(agent_dir: Path, source: str) -> _DevPackage | None:
    """Reuse a package validation only within the current doctor run.

    Parameters:
        agent_dir (Path): agent directory for relative paths.
        source (str): configured package source.
    Returns:
        _DevPackage | None: validated package, or None for a non-bundle source.
    Raises:
        _Finding: bundle validation fails.
    """
    cache = _DEV_PACKAGE_CACHE.get()
    key = (agent_dir, source)
    if cache is None:
        return _load_dev_package(agent_dir, source)
    if key not in cache:
        try:
            cache[key] = _load_dev_package(agent_dir, source)
        except _Finding as exc:
            cache[key] = _DevFailure(str(exc))
    result = cache[key]
    if isinstance(result, _DevFailure):
        raise _Finding(result.reason)
    return result


def _load_dev_package(agent_dir: Path, source: str) -> _DevPackage | None:
    """Validate an unattested bundle package path against its manifest and lockfile.

    Parameters:
        agent_dir (Path): agent directory for relative paths.
        source (str): configured package source.
    Returns:
        _DevPackage | None: validated package, or None for a non-bundle source.
    Raises:
        _Finding: bundle validation fails.
    """
    if PACKAGE_SOURCE_SCHEME.match(source):
        return None
    tail = source.rstrip("/").split("/")[-3:-1]
    if tail != ["node_modules", "@nredd"]:
        return None
    normalized = normalize_local_source(source)
    if normalized is None:
        raise _Finding("dev package path spelling ambiguous")
    path = Path(normalized)
    if not path.is_absolute():
        path = agent_dir / path
    path = path.absolute()
    name = f"@nredd/{path.name}"
    root = path.parent.parent.parent
    try:
        _bundle_path(root, path)
        with _bundle_root(root) as root_fd:
            return _inspect_dev_package(root, root_fd, path, name)
    except _Finding:
        raise
    except Exception as exc:
        raise _Finding("dev bundle invalid") from exc


def _unique_json_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """Reject duplicate object keys while decoding package JSON.

    Parameters:
        pairs (list[tuple[str, Any]]): object members in input order.
    Returns:
        dict[str, Any]: decoded object.
    Raises:
        ValueError: an object key is repeated.
    """
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def _bundle_json(root: Path, root_fd: int, path: Path) -> dict[str, Any]:
    """Read a bounded JSON object from an already held bundle directory.

    Parameters:
        root (Path): bundle root.
        root_fd (int): held bundle directory descriptor.
        path (Path): member path.
    Returns:
        dict[str, Any]: decoded object.
    Raises:
        _Finding: the member or its JSON is invalid.
    """
    try:
        value = json.loads(
            _bundle_read(root, root_fd, path, MANIFEST_MAX_BYTES).decode("utf-8"),
            parse_constant=_reject_json_constant,
            object_pairs_hook=_unique_json_pairs,
        )
    except (ValueError, UnicodeDecodeError, RecursionError) as exc:
        raise _Finding("dev bundle JSON invalid") from exc
    _require(isinstance(value, dict), "dev bundle JSON invalid")
    return value


def _inspect_dev_package(root: Path, root_fd: int, path: Path, name: str) -> _DevPackage:
    """Validate a selected package using its held bundle directory.

    Parameters:
        root (Path): bundle root.
        root_fd (int): held bundle directory descriptor.
        path (Path): selected package directory.
        name (str): expected package name.
    Returns:
        _DevPackage: validated unattested package identity.
    Raises:
        _Finding: package, lock, or archive validation fails.
    """
    package = _bundle_json(root, root_fd, path / "package.json")
    bundle = _bundle_json(root, root_fd, root / "manifest.json")
    lock = _bundle_json(root, root_fd, root / "package-lock.json")
    entries = lock.get("packages")
    packages = bundle.get("packages")
    version = package.get("version")
    _require(package.get("name") == name, "dev package name differs")
    if not isinstance(version, str) or EXACT_VERSION.fullmatch(version) is None:
        raise _Finding("dev package version invalid")
    if not isinstance(packages, dict) or name not in packages:
        raise _Finding("dev bundle package missing")
    installed = entries.get(f"node_modules/{name}") if isinstance(entries, dict) else None
    _require(
        isinstance(installed, dict) and installed.get("version") == version,
        "dev package version differs",
    )
    try:
        record = PackedPackage.model_validate(packages[name])
        content = _bundle_read(
            root, root_fd, root / relative_entry(record.tarball), DEV_ARCHIVE_COMPRESSED_LIMIT
        )
        _require(sri(content) == record.integrity, "dev archive integrity differs")
        _require(
            hashlib.sha256(content).hexdigest() == record.sha256 and record.version == version,
            "dev archive record differs",
        )
        _require(
            len(content) >= 4 and content[:3] == b"\x1f\x8b\x08" and content[3] & 0xE0 == 0,
            "dev archive gzip header invalid",
        )
        with gzip.GzipFile(fileobj=io.BytesIO(content)) as compressed:
            decoded = compressed.read(DEV_ARCHIVE_DECODED_LIMIT + 1)
        _require(len(decoded) <= DEV_ARCHIVE_DECODED_LIMIT, "dev archive decoded size exceeded")
        with tarfile.open(fileobj=io.BytesIO(decoded), mode="r:") as archive:
            members = []
            for count, member in enumerate(archive, start=1):
                _require(count <= DEV_ARCHIVE_MEMBER_LIMIT, "dev archive member count exceeded")
                _require(member.isfile() or member.size == 0, "dev archive non-file member has data")
                padded_size = ((member.size + 511) // 512) * 512
                _require(
                    0 <= member.offset_data <= len(decoded)
                    and 0 <= member.size <= padded_size <= len(decoded) - member.offset_data,
                    "dev archive member exceeds decoded input",
                )
                if member.name == "package/package.json":
                    members.append(member)
            _require(
                decoded[archive.offset : archive.offset + 1024] == bytes(1024),
                "dev archive terminator invalid",
            )
            _require(
                len(members) == 1 and members[0].isfile() and members[0].size <= MANIFEST_MAX_BYTES,
                "dev archive package manifest invalid",
            )
            stream = archive.extractfile(members[0])
            if stream is None:
                raise _Finding("dev archive package manifest invalid")
            packed = json.loads(
                stream.read().decode("utf-8"),
                parse_constant=_reject_json_constant,
                object_pairs_hook=_unique_json_pairs,
            )
        _require(
            isinstance(packed, dict) and packed.get("name") == name and packed.get("version") == version,
            "dev archive identity differs",
        )
    except _Finding:
        raise
    except Exception as exc:
        raise _Finding("dev archive invalid") from exc
    return _DevPackage(name, version)


def _regular_file(path: Path) -> bool:
    """Inspect a file without silently treating access errors as absence.

    Parameters:
        path (Path): file to inspect.

    Returns:
        bool: whether the path names a regular file.

    Raises:
        _Finding: the file cannot be inspected.
    """
    try:
        return stat.S_ISREG(path.stat().st_mode)
    except FileNotFoundError as exc:
        try:
            path.lstat()
        except (FileNotFoundError, NotADirectoryError):
            return False
        except OSError as probe_error:
            raise _path_failure() from probe_error
        raise _path_failure() from exc
    except NotADirectoryError:
        return False
    except (OSError, ValueError) as exc:
        raise _path_failure() from exc


def _router_installed(agent_dir: Path, settings: Mapping[str, Any], dev_bundle: bool = False) -> bool:
    """Return whether `@nredd/pi-subscription-router` is both configured and installed.

    Parameters:
        agent_dir (Path): Pi agent directory.
        settings (Mapping[str, Any]): parsed `settings.json`.
        dev_bundle (bool): allow validated unattested bundle paths.

    Returns:
        bool: `True` when a registered npm or opted-in bundle router is installed.
    """
    packages = settings.get("packages")
    if not isinstance(packages, list):
        return False
    for pkg in packages:
        source = entry_source(pkg)
        if source is None:
            continue
        if source.startswith(ROUTER_PREFIX) and _regular_file(
            npm_root(agent_dir) / ROUTER_PACKAGE / "package.json"
        ):
            return True
        if not dev_bundle:
            continue
        try:
            dev = _dev_package(agent_dir, source)
            if dev is not None and dev.name == ROUTER_PACKAGE:
                return True
        except (_Finding, OSError, ValueError, RuntimeError):
            continue
    return False


def check_settings_keys(settings: Mapping[str, Any], schema_path: Path | None) -> CheckResult:
    """Verify every top-level key in `settings` is declared by the Pi settings JSON schema.

    Parameters:
        settings (Mapping[str, Any]): parsed `settings.json`.
        schema_path (Path | None): path to `schemas/settings.schema.json`.

    Returns:
        CheckResult: `skip`, `pass`, or `fail`; `verified` counts the settings keys checked.
    """
    if schema_path is None:
        return CheckResult(SETTINGS_KEYS, "skip", "no settings schema supplied")
    try:
        schema = _read_json_object(schema_path, "settings schema")
        properties = schema.get("properties")
        if not isinstance(properties, dict) or not properties:
            raise _Finding("settings schema has no properties")
        unknown = sorted(set(settings) - set(properties))
        _require(not unknown, f"unknown settings keys: {', '.join(unknown)}")
    except _Finding as exc:
        return CheckResult(SETTINGS_KEYS, "fail", str(exc))
    return CheckResult(SETTINGS_KEYS, "pass", "all settings keys match schema", len(settings))


class _OwnedPin(NamedTuple):
    """An exact owned npm pin: package name and version."""

    name: str
    version: str

    @property
    def id(self) -> str:
        """Return the `name@version` id used by snapshot evidence."""
        return f"{self.name}@{self.version}"


def _verify_owned_entries(
    selected: list[_OwnedPin],
    lock_entries: Mapping[str, Any],
    evidence: Mapping[str, str],
) -> int:
    """Validate installed lockfile entries against snapshot integrity evidence.

    Parameters:
        selected (list[_OwnedPin]): selected exact owned pins.
        lock_entries (Mapping[str, Any]): `packages` map from `.package-lock.json`.
        evidence (Mapping[str, str]): `package -> sha512-...` map from the snapshot.

    Returns:
        int: count of selected packages whose lockfile entry lacked an `integrity` string.

    Raises:
        _Finding: package is uninstalled, or version/integrity differs.
    """
    unavailable = 0
    for name, version in selected:
        expected_integrity = evidence[f"{name}@{version}"]
        installed = lock_entries.get(f"node_modules/{name}")
        if not isinstance(installed, dict):
            raise _Finding(f"owned npm package {_label(name)} is not installed")
        _require(installed.get("version") == version, f"owned npm version differs for {_label(name)}")
        actual_integrity = installed.get("integrity")
        if not isinstance(actual_integrity, str):
            unavailable += 1
        else:
            _require(
                actual_integrity == expected_integrity, f"owned npm integrity differs for {_label(name)}"
            )
    return unavailable


def _select_owned_packages(
    agent_dir: Path, packages: list[Any], dev_bundle: bool
) -> tuple[list[_OwnedPin], int]:
    """Select exact owned npm pins and count validated unattested dev package paths.

    Parameters:
        agent_dir (Path): Pi agent directory used to resolve relative paths.
        packages (list[Any]): raw `packages` array from `settings.json`.
        dev_bundle (bool): allow validated unattested bundle paths.

    Returns:
        tuple[list[_OwnedPin], int]: npm pins and validated dev package count.

    Raises:
        _Finding: an owned entry is neither an exact npm pin nor a valid dev package.
    """
    pins: list[_OwnedPin] = []
    dev_count = 0
    for entry in packages:
        source = entry_source(entry)
        if source is None or not is_owned_source(source):
            continue
        dev = _dev_package(agent_dir, source) if dev_bundle else None
        if dev is not None:
            dev_count += 1
            continue
        match = NPM_PIN.fullmatch(source)
        if (
            match is None
            or not match.group(1).startswith(OWNED_NPM_SCOPE)
            or EXACT_VERSION.fullmatch(match.group(2)) is None
        ):
            shown = f" {_label(source_identity(source))}" if source.startswith(NPM_SCHEME) else ""
            raise _Finding(f"owned package{shown} is not pinned to an exact snapshot version")
        pins.append(_OwnedPin(match.group(1), match.group(2)))
    return pins, dev_count


def check_owned_integrity(
    agent_dir: Path,
    settings: Mapping[str, Any],
    owned_evidence: Sequence[OwnedPackageEvidence] | None,
    *,
    dev_bundle: bool = False,
    pin_supplied: bool = False,
) -> CheckResult:
    """Verify installed `@nredd/*` npm packages match the promoted or stock snapshot's SHA-512 evidence.

    The exact-pin shape of every owned `packages` entry needs no snapshot and is checked
    (fail closed) even when `owned_evidence` is `None`; only the evidence comparison is skipped.

    Parameters:
        agent_dir (Path): Pi agent directory.
        settings (Mapping[str, Any]): parsed `settings.json`.
        owned_evidence (Sequence[OwnedPackageEvidence] | None): snapshot evidence, or `None` when no
            verified snapshot was supplied.
        dev_bundle (bool): opt in to validating unattested local bundle paths.
        pin_supplied (bool): reject local paths when a promoted pin was supplied.

    Returns:
        CheckResult: `skip`, `warn`, `pass`, or `fail`; dev paths warn without attestation and
            `verified` counts packages whose installed integrity matched the snapshot.
    """
    try:
        packages = settings.get("packages", [])
        if not isinstance(packages, list):
            raise _Finding("`packages` must be an array")
        selected, dev_count = _select_owned_packages(
            agent_dir, packages, dev_bundle and not pin_supplied and owned_evidence is None
        )
        if dev_count:
            return _ValidatedDevIntegrity(
                OWNED_INTEGRITY, "warn", f"{dev_count} dev packages validated (unattested)"
            )
        if owned_evidence is None:
            return CheckResult(OWNED_INTEGRITY, "skip", "no verified stack snapshot supplied")
        if not selected:
            return CheckResult(OWNED_INTEGRITY, "warn", "no owned npm packages selected")

        evidence = {item.package: item.integrity for item in owned_evidence}
        for pin in selected:
            _require(
                pin.id in evidence,
                f"selected owned package {_label(pin.id)} has no snapshot evidence",
            )

        lock_path = npm_root(agent_dir) / ".package-lock.json"
        if not _regular_file(lock_path):
            return CheckResult(OWNED_INTEGRITY, "warn", "installed integrity unavailable (no npm lockfile)")
        lock_doc = _read_json_object(lock_path, "npm hidden lockfile")
        lock_entries = lock_doc.get("packages")
        if not isinstance(lock_entries, dict):
            raise _Finding("npm hidden lockfile has no `packages` object")
        unavailable = _verify_owned_entries(selected, lock_entries, evidence)
    except _Finding as exc:
        return CheckResult(OWNED_INTEGRITY, "fail", str(exc))

    return CheckResult(
        OWNED_INTEGRITY,
        "warn" if unavailable else "pass",
        (
            f"installed integrity unavailable for {unavailable} of {len(selected)} owned packages"
            if unavailable
            else f"verified integrity of {len(selected)} owned packages"
        ),
        len(selected) - unavailable,
    )


def check_router_startup(
    agent_dir: Path, settings: Mapping[str, Any], *, dev_bundle: bool = False
) -> CheckResult:
    """Verify router startup defaults have the router installed and ordered ahead of physical models.

    Parameters:
        agent_dir (Path): Pi agent directory.
        settings (Mapping[str, Any]): parsed `settings.json`.
        dev_bundle (bool): allow validated unattested local bundle paths.

    Returns:
        CheckResult: `skip`, `pass`, or `fail`.
    """
    if settings.get("defaultProvider") != "router":
        return CheckResult(ROUTER_STARTUP, "skip", "defaultProvider is not `router`")
    try:
        default_model = settings.get("defaultModel")
        _require(isinstance(default_model, str) and bool(default_model), "`defaultModel` must be nonempty")
        _require(
            _router_installed(agent_dir, settings, dev_bundle),
            f"startup model `router/{default_model}` needs `{ROUTER_PACKAGE}` registered and installed",
        )
        profiles = _load_valid_router_profiles(agent_dir)
        _require(
            default_model in profiles,
            f"startup model `router/{default_model}` references unknown profile '{default_model}'",
        )
        if "enabledModels" not in settings:
            return CheckResult(ROUTER_STARTUP, "pass", "router installed for startup default")
        models = settings["enabledModels"]
        _require(
            isinstance(models, list) and all(isinstance(item, str) for item in models),
            "`enabledModels` must be a list of strings",
        )
        startup = f"router/{default_model}"
        _require(startup in models, f"`{startup}` must be present in `enabledModels`")
        first_physical = next((idx for idx, ref in enumerate(models) if not ref.startswith("router/")), -1)
        _require(
            first_physical == -1
            or not any(ref.startswith("router/") and idx > first_physical for idx, ref in enumerate(models)),
            "all `router/*` entries must precede the first physical model in `enabledModels`",
        )
    except _Finding as exc:
        return CheckResult(ROUTER_STARTUP, "fail", str(exc))
    return CheckResult(ROUTER_STARTUP, "pass", f"`{startup}` is enabled and ordered ahead of physical models")


def _valid_chain(chain: object) -> bool:
    """Validate a router profile's `chain` array.

    Parameters:
        chain (object): raw `chain` field value.

    Returns:
        bool: `True` when `chain` is a non-empty list of unique non-router model entries.
    """
    if not isinstance(chain, list) or not chain:
        return False
    seen_models: set[str] = set()
    for entry in chain:
        if not isinstance(entry, dict):
            return False
        model = entry.get("model")
        thinking = entry.get("thinking")
        if (
            not isinstance(model, str)
            or not MODEL_REF.fullmatch(model)
            or model.startswith("router/")
            or model in seen_models
            or (thinking is not None and thinking not in VALID_THINKING_LEVELS)
        ):
            return False
        seen_models.add(model)
    return True


def _valid_policy(policy: object) -> bool:
    """Validate a router profile's `policy` v1 object.

    Parameters:
        policy (object): raw `policy` field value.

    Returns:
        bool: `True` when `policy` is a valid v1 policy object.
    """
    if not isinstance(policy, dict) or not (policy.keys() <= VALID_POLICY_KEYS):
        return False
    version = policy.get("version")
    return type(version) is int and version == 1 and policy.get("kind") in VALID_POLICY_KINDS


def _valid_providers(providers: object) -> bool:
    """Validate the optional top-level `providers` mapping in `subscription-router.json`.

    Parameters:
        providers (object): raw `providers` field value.

    Returns:
        bool: `True` when `providers` maps valid provider IDs to objects with known keys.
    """
    if not isinstance(providers, dict):
        return False
    return all(
        PROVIDER_ID.fullmatch(provider_id) is not None
        and isinstance(entry, dict)
        and entry.keys() <= VALID_PROVIDER_KEYS
        for provider_id, entry in providers.items()
    )


def _valid_router_profile(profile_id: str, profile: object) -> bool:
    """Validate one `subscription-router.json` profile entry.

    Parameters:
        profile_id (str): profile key.
        profile (object): raw profile value.

    Returns:
        bool: `True` when the profile satisfies the router schema.
    """
    if not TIER_ID.fullmatch(profile_id) or not isinstance(profile, dict):
        return False
    name = profile.get("name")
    strategy = profile.get("strategy")
    policy = profile.get("policy")
    policy_by_caller = profile.get("policyByCaller")
    exhaustion_policy = profile.get("exhaustionPolicy")
    max_wait = profile.get("maxWaitMinutes")
    if policy is not None and (
        strategy is not None or policy_by_caller is not None or not _valid_policy(policy)
    ):
        return False
    return (
        (name is None or isinstance(name, str))
        and _valid_chain(profile.get("chain"))
        and (strategy is None or strategy in VALID_STRATEGIES)
        and (exhaustion_policy is None or exhaustion_policy in VALID_EXHAUSTION_POLICIES)
        and (
            max_wait is None
            or (isinstance(max_wait, (int, float)) and not isinstance(max_wait, bool) and max_wait > 0)
        )
    )


def _load_valid_router_profiles(agent_dir: Path) -> dict[str, Any]:
    """Read and validate every profile and optional `providers` section in `subscription-router.json`.

    Parameters:
        agent_dir (Path): Pi agent directory.

    Returns:
        dict[str, Any]: validated `profiles` mapping.

    Raises:
        _Finding: the file is missing, unreadable, or contains any invalid profile or provider config.
    """
    cfg = _read_json_object(agent_dir / "subscription-router.json", "subscription-router.json")
    providers = cfg.get("providers")
    if providers is not None:
        _require(_valid_providers(providers), INVALID_ROUTER_CONFIG)
    profiles = cfg.get("profiles")
    if not isinstance(profiles, dict) or not all(
        _valid_router_profile(profile_id, profile) for profile_id, profile in profiles.items()
    ):
        raise _Finding(INVALID_ROUTER_CONFIG)
    return profiles


def _requested_tiers(agent_dir: Path, agent_models: Mapping[str, Any]) -> set[str]:
    """Collect `@tier` names referenced by `agentModels` and agent markdown frontmatter.

    Parameters:
        agent_dir (Path): Pi agent directory.
        agent_models (Mapping[str, Any]): `agentModels` mapping from `subagents.json`.

    Returns:
        set[str]: referenced `@tier` strings.

    Raises:
        _Finding: an agent markdown file cannot be read or decoded as UTF-8.
    """
    requested = {value for value in agent_models.values() if isinstance(value, str) and value.startswith("@")}
    agents_dir = agent_dir / "agents"
    try:
        agents_dir.lstat()
    except FileNotFoundError:
        return requested
    except OSError as exc:
        raise _path_failure() from exc
    try:
        if not stat.S_ISDIR(agents_dir.stat().st_mode):
            return requested
        agent_files = sorted(path for path in agents_dir.iterdir() if path.name.endswith(".md"))
    except OSError as exc:
        raise _path_failure() from exc
    for md_path in agent_files:
        try:
            content = _read_regular_text(md_path)
        except (OSError, UnicodeDecodeError) as exc:
            raise _path_failure() from exc
        normalized = content.removeprefix("\ufeff").replace("\r\n", "\n")
        header = normalized.split("\n---", 1)[0] if normalized.startswith("---\n") else ""
        match = FRONTMATTER_MODEL.search(header)
        if match is not None:
            requested.add(match.group(1))
    return requested


def _validate_tiers(
    agent_dir: Path,
    settings: Mapping[str, Any],
    tiers: Mapping[str, Any],
    requested: set[str],
    dev_bundle: bool = False,
) -> bool:
    """Validate all requested and declared model tiers, returning whether static tiers exist.

    Parameters:
        agent_dir (Path): Pi agent directory.
        settings (Mapping[str, Any]): parsed `settings.json`.
        tiers (Mapping[str, Any]): `modelTiers` mapping.
        requested (set[str]): `@tier` references collected from `agentModels` and `agents/*.md`.
        dev_bundle (bool): allow validated unattested bundle paths.

    Returns:
        bool: `True` when at least one non-routed static tier is configured.

    Raises:
        _Finding: any requested tier is unmapped or any tier binding/router profile is invalid.
    """
    for ref in sorted(requested):
        _require(ref[1:] in tiers, f"model tier '{ref}' is unmapped")

    has_static = False
    router_profiles: dict[str, Any] | None = None
    for tier, members in tiers.items():
        _require(
            TIER_ID.fullmatch(tier) is not None
            and isinstance(members, list)
            and bool(members)
            and all(isinstance(ref, str) and MODEL_REF.fullmatch(ref) is not None for ref in members),
            f"model tier binding '{tier}' is invalid",
        )
        if not any(ref.startswith("router/") for ref in members):
            has_static = True
            continue
        _require(len(members) == 1, f"model tier '{tier}' cannot mix router and static members")
        _require(
            _router_installed(agent_dir, settings, dev_bundle),
            "routed model tier is unavailable: router not installed",
        )
        if router_profiles is None:
            router_profiles = _load_valid_router_profiles(agent_dir)
        profile_name = members[0].removeprefix("router/")
        _require(
            profile_name in router_profiles,
            f"routed model tier '{tier}' references unknown profile '{profile_name}'",
        )
    return has_static


def _has_subagents(agent_dir: Path) -> bool:
    """Inspect the subagents file without exposing filesystem errors in doctor rows.

    Parameters:
        agent_dir (Path): Pi agent directory.

    Returns:
        bool: whether the subagents file is regular.

    Raises:
        _Finding: the file cannot be inspected.
    """
    return _regular_file(agent_dir / "subagents.json")


@dataclass(frozen=True)
class _Subagents:
    """Presence and configurations for the effective subagents file."""

    present: bool
    base: dict[str, Any]
    effective: dict[str, Any]


def _effective_subagents(agent_dir: Path, overlay_path: Path | None) -> _Subagents:
    """Read and validate the base and effective subagents configuration.

    Parameters:
        agent_dir (Path): Pi agent directory.
        overlay_path (Path | None): optional overlay file.

    Returns:
        _Subagents: file presence, base and effective configurations.

    Raises:
        _Finding: an explicit overlay is not a regular file or configuration is invalid.
    """
    path = agent_dir / "subagents.json"
    has_subagents = _has_subagents(agent_dir)
    base = _read_json_object(path, "subagents.json") if has_subagents else {}
    effective = base
    if overlay_path is not None:
        try:
            overlay = enterprise_local.validate(overlay_path)
        except enterprise_local.EnterpriseLocalError as exc:
            if exc.reason == "cannot be read":
                raise _path_failure() from exc
            raise _Finding("invalid enterprise overlay") from exc
        effective = base | (overlay.subagents or {})
    _require(
        isinstance(effective.get("agentModels", {}), dict),
        "`modelTiers` and `agentModels` must be objects",
    )
    return _Subagents(has_subagents, base, effective)


def check_model_tiers(
    agent_dir: Path,
    settings: Mapping[str, Any],
    overlay_path: Path | None = None,
    *,
    dev_bundle: bool = False,
) -> CheckResult:
    """Validate `subagents.json` model-tier bindings and any referenced router profiles.

    Parameters:
        agent_dir (Path): Pi agent directory.
        settings (Mapping[str, Any]): parsed `settings.json`.
        overlay_path (Path | None): optional local enterprise manifest (versioned, owner-only
            `enterprise.local.json` shape); loaded through the shared validator.
        dev_bundle (bool): allow validated unattested local bundle paths.

    Returns:
        CheckResult: `skip`, `warn`, `pass`, or `fail`; `verified` counts the tiers defined by
            `subagents.json` itself that were validated. Overlay tiers never count, and it is `0`
            when `subagents.json` is missing.
    """
    has_overlay = overlay_path is not None
    try:
        subagents = _effective_subagents(agent_dir, overlay_path)
        file_tiers = subagents.base.get("modelTiers", {})
        tiers = subagents.effective.get("modelTiers", {})
        models = subagents.effective.get("agentModels", {})
        _require(isinstance(tiers, dict), "`modelTiers` and `agentModels` must be objects")
        requested = _requested_tiers(agent_dir, models)
        if not subagents.present and not has_overlay and not requested:
            return CheckResult(MODEL_TIERS, "skip", "no `subagents.json` present")
        has_static = _validate_tiers(agent_dir, settings, tiers, requested, dev_bundle)
    except _Finding as exc:
        return CheckResult(MODEL_TIERS, "fail", str(exc))
    # Only tiers the file itself defines and that survived the overlay merge unchanged count.
    own_tiers = file_tiers if isinstance(file_tiers, dict) else {}
    verified = sum(1 for name, binding in own_tiers.items() if tiers.get(name) == binding)

    if has_static:
        return CheckResult(
            MODEL_TIERS,
            "warn",
            "static tier credential availability requires a Pi dispatch; doctor never runs resolvers",
            verified,
        )
    return CheckResult(MODEL_TIERS, "pass", "all configured model tiers are valid", verified)


def _reject_json_constant(value: str) -> None:
    """Reject nonstandard JSON numeric constants in package manifests.

    Raises:
        ValueError: always, because `value` is a nonstandard constant.
    """
    raise ValueError(f"invalid JSON constant: {value}")


def _read_package_manifest(path: Path) -> dict[str, Any]:
    """Read a bounded regular package manifest without blocking on FIFOs.

    Parameters:
        path (Path): package manifest path, including a possible symlink.

    Returns:
        dict[str, Any]: parsed manifest object.

    Raises:
        _Finding: the manifest is unavailable, nonregular, oversized or invalid.
    """
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        try:
            _require(stat.S_ISREG(os.fstat(fd).st_mode), "subagents package manifest unavailable")
            with os.fdopen(fd, "rb", closefd=False) as stream:
                content = stream.read(MANIFEST_MAX_BYTES + 1)
        finally:
            os.close(fd)
        _require(len(content) <= MANIFEST_MAX_BYTES, "subagents package manifest unavailable")
        parsed = json.loads(content.decode("utf-8"), parse_constant=_reject_json_constant)
        _require(isinstance(parsed, dict), "subagents package manifest unavailable")
        return parsed
    except (OSError, ValueError, RecursionError) as exc:
        raise _path_failure() from exc


def check_tier_runtime(
    agent_dir: Path, settings: Mapping[str, Any], overlay_path: Path | None = None
) -> CheckResult:
    """Check the installed subagents release when effective agent models reference tiers.

    Parameters:
        agent_dir (Path): Pi agent directory.
        settings (Mapping[str, Any]): parsed `settings.json`.
        overlay_path (Path | None): optional local enterprise manifest (versioned, owner-only
            `enterprise.local.json` shape); loaded through the shared validator.

    Returns:
        CheckResult: `skip`, `pass`, or `fail`; `verified` is one for a supported runtime, else zero.
    """
    try:
        effective = _effective_subagents(agent_dir, overlay_path).effective
        models = effective.get("agentModels", {})
        if not any(isinstance(value, str) and value.startswith("@") for value in models.values()):
            return CheckResult(TIER_RUNTIME, "skip", "no agent model references a tier")
        packages = settings.get("packages", [])
        _require(isinstance(packages, list), "`packages` must be an array")
        for entry in packages:
            source = entry_source(entry)
            if source is None:
                continue
            pin = NPM_PIN.fullmatch(source)
            if source == f"{NPM_SCHEME}{SUBAGENTS_PACKAGE}" or (
                pin is not None and pin.group(1) == SUBAGENTS_PACKAGE
            ):
                manifest = _read_package_manifest(npm_root(agent_dir) / SUBAGENTS_PACKAGE / "package.json")
                _require(manifest.get("name") == SUBAGENTS_PACKAGE, "subagents package name does not match")
            elif not PACKAGE_SOURCE_SCHEME.match(source):
                normalized = normalize_local_source(source)
                if normalized is None:
                    continue
                try:
                    manifest = _read_package_manifest(agent_dir / normalized / "package.json")
                except (_Finding, OSError):
                    continue
                if manifest.get("name") != SUBAGENTS_PACKAGE:
                    continue
            else:
                continue
            version = manifest.get("version")
            match = TIER_RUNTIME_VERSION.fullmatch(version) if isinstance(version, str) else None
            # Python int() refuses digit strings over its conversion limit; compare lengths first.
            _require(
                match is not None
                and (
                    len(match.group(1)) > len(str(TIER_RUNTIME_FLOOR))
                    or int(match.group(1)) >= TIER_RUNTIME_FLOOR
                ),
                f"tier runtime requires `{TIER_RUNTIME_LINE}.{TIER_RUNTIME_FLOOR}` "
                "or later in that release line",
            )
            return CheckResult(TIER_RUNTIME, "pass", "subagents runtime supports tiers", 1)
        raise _Finding("subagents package is not registered or its package.json is unavailable")
    except _Finding as exc:
        return CheckResult(TIER_RUNTIME, "fail", str(exc))


def _file_url_path(url: str) -> str:
    """Accept only file URLs whose Python and Node path interpretations agree.

    Parameters:
        url (str): file URL from the agent directory override.

    Returns:
        str: decoded absolute path.

    Raises:
        _Finding: the URL is invalid or its normalization is ambiguous.
    """
    try:
        parsed = urlparse(url)
        if (
            parsed.netloc.lower() not in ("", "localhost")
            or "%2f" in parsed.path.lower()
            or INVALID_URL_ESCAPE.search(parsed.path)
            or "\\" in url
            or url != url.strip()
            or any(ord(char) < 0x20 for char in url)
        ):
            raise _path_failure()
        path = unquote(parsed.path, errors="strict") or "/"
        if "//" in path or any(part in {".", ".."} for part in path.split("/")):
            raise _path_failure()
        return path
    except (ValueError, UnicodeDecodeError) as exc:
        raise _path_failure() from exc


def _deferred_tools_path(agent_dir: Path, env: Mapping[str, str]) -> str | Path:
    """Resolve the Pi config path as pi-deferred-context-engine 0.5.0 does.

    Parameters:
        agent_dir (Path): default Pi agent directory.
        env (Mapping[str, str]): process environment.

    Returns:
        str | Path: literal file override or selected deferred-tools config path.
    Raises:
        _Finding: a file URL is malformed or ambiguous.
        OSError: a config candidate cannot be inspected for reasons other than absence.
    """
    override = env.get("PI_DEFERRED_TOOLS_CONFIG") or env.get("OMP_DEFERRED_TOOLS_CONFIG")
    if override:
        return override
    root = env.get("PI_CONFIG_DIR") or env.get("OMP_CONFIG_DIR")
    if root:
        nested = join_lexical(root, "agent/deferred-tools.json")
        flat = join_lexical(root, "deferred-tools.json")
        for candidate in (nested, flat):
            try:
                candidate.lstat()
            except FileNotFoundError:
                continue
            return candidate
        return nested
    configured = env.get("PI_CODING_AGENT_DIR")
    if configured:
        if configured == "~" or configured.startswith("~/"):
            configured = str(Path.home()) + configured[1:]
        elif configured.startswith("file://"):
            # The engine uses Node's fileURLToPath before path.join.
            configured = _file_url_path(configured)
        return join_lexical(configured, "deferred-tools.json")
    return agent_dir / "deferred-tools.json"


def check_memory_pins(agent_dir: Path, settings: Mapping[str, Any], env: Mapping[str, str]) -> CheckResult:
    """Verify the static deferred-tool invariants for selected memory and engine packages.

    Parameters:
        agent_dir (Path): Pi agent directory.
        settings (Mapping[str, Any]): parsed settings.
        env (Mapping[str, str]): process environment.

    Returns:
        CheckResult: `skip`, `fail`, or `pass`; `verified` counts pinned memory tools.
    """
    packages = settings.get("packages", [])
    if not isinstance(packages, list):
        return CheckResult(MEMORY_PINS, "skip", "packages are not an array")
    selected = set()
    for entry in packages:
        source = entry_source(entry)
        if source is not None:
            match = NPM_PIN.fullmatch(source)
            selected.add(match.group(1) if match else source.removeprefix(NPM_SCHEME))
    if not {"pi-deferred-context-engine", "pi-memory"} <= selected:
        return CheckResult(MEMORY_PINS, "skip", "memory and deferred engine are not both selected")
    try:
        path = _deferred_tools_path(agent_dir, env)
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        try:
            _require(stat.S_ISREG(os.fstat(fd).st_mode), "deferred-tools.json is not a regular file")
            with os.fdopen(fd, "rb", closefd=False) as stream:
                content = stream.read(MANIFEST_MAX_BYTES + 1)
        finally:
            os.close(fd)
        _require(len(content) <= MANIFEST_MAX_BYTES, "deferred-tools.json exceeds size limit")
        cfg = json.loads(content.decode("utf-8"), parse_constant=_reject_json_constant)
        _require(isinstance(cfg, dict), "deferred-tools.json must be a JSON object")
        _require(cfg.get("promotionLifetime") == "session", "`promotionLifetime` must be session")
        for key in ("alwaysActive", "neverDefer", "blockedTools", "blockedPrefixes"):
            values = cfg.get(key, [])
            _require(
                isinstance(values, list) and all(isinstance(v, str) for v in values),
                f"`{key}` must be an array of strings",
            )
            if key in ("alwaysActive", "neverDefer"):
                _require(set(values) >= MEMORY_TOOLS, f"`{key}` is missing memory pins")
            elif key == "blockedTools":
                _require(not MEMORY_TOOLS.intersection(values), "memory tool is blocked")
            else:
                _require(
                    not any(tool.startswith(prefix) for prefix in values if prefix for tool in MEMORY_TOOLS),
                    "memory tool matches blocked prefix",
                )
    except _Finding as exc:
        return CheckResult(MEMORY_PINS, "fail", str(exc))
    except (OSError, ValueError, RecursionError):
        return CheckResult(MEMORY_PINS, "fail", str(_path_failure()))
    return CheckResult(MEMORY_PINS, "pass", "memory tools are pinned", len(MEMORY_TOOLS))


def check_enterprise_manifest(agent_dir: Path) -> CheckResult:
    """Check the local manifest without disclosing its contents."""
    try:
        manifest = enterprise_local.load(agent_dir)
    except enterprise_local.EnterpriseLocalError as exc:
        reason = str(_path_failure()) if exc.reason == "cannot be read" else "invalid enterprise manifest"
        return CheckResult(ENTERPRISE_MANIFEST, "fail", reason)
    if manifest is None:
        return CheckResult(ENTERPRISE_MANIFEST, "skip", "no enterprise manifest present")
    return CheckResult(ENTERPRISE_MANIFEST, "pass", "enterprise manifest is valid", 1)


def check_stack_shape(
    agent_dir: Path,
    settings: Mapping[str, Any],
    snapshot: StackSnapshot | StockSnapshot | None,
    overlay_path: Path | None = None,
) -> CheckResult:
    """Compare filtered installed declarations with the verified promoted or stock snapshot."""
    if snapshot is None:
        return CheckResult("stack-shape", "skip", "no verified stack snapshot supplied")
    try:
        packages = settings.get("packages", [])
        _require(isinstance(packages, list), "`packages` must be an array")
        stack: SourceSelection = snapshot if isinstance(snapshot, StockSnapshot) else snapshot.stack
        declarations = package_declarations(stack, [source_string(entry) for entry in stack.sources])
        filtered = [item for item in declarations if isinstance(item, dict)]
        for expected in filtered:
            identity = source_identity(expected["source"])
            matches = [
                entry
                for entry in packages
                if (source := entry_source(entry)) is not None and source_identity(source) == identity
            ]
            _require(
                len(matches) == 1 and matches[0] == expected,
                f"filtered source {_label(identity)} differs from snapshot",
            )
        if package_agents_policy(stack):
            fixed_manifest = agent_dir / enterprise_local.MANIFEST_NAME
            effective_overlay = overlay_path
            if effective_overlay is None and os.path.lexists(fixed_manifest):
                effective_overlay = fixed_manifest
            subagents = _effective_subagents(agent_dir, effective_overlay).effective
            value = subagents.get("packageAgents", True)
            preset_names: set[str] = set()
            for entry in stack.sources:
                source = source_string(entry)
                identity = source_identity(source)
                if identity == f"{NPM_SCHEME}{OWNED_NPM_SCOPE}pi-preset":
                    full_name = identity.removeprefix(NPM_SCHEME)
                    preset_names |= {source.lower(), full_name.lower(), full_name.rsplit("/", 1)[-1].lower()}
            values = [value] if isinstance(value, str) else value
            _require(
                value is False
                or (
                    isinstance(values, list)
                    and all(isinstance(item, str) and item.strip().lower() in preset_names for item in values)
                ),
                "`packageAgents` must be false or allow only the snapshot preset",
            )
    except _Finding as exc:
        return CheckResult("stack-shape", "fail", str(exc))
    return CheckResult("stack-shape", "pass", "filtered declarations match snapshot", len(filtered))


def _bundle_filter_mapping(root: Path, package: str) -> dict[str, str]:
    """Read extension selector aliases without treating the manifest as integrity evidence.

    Parameters:
        root (Path): bundle directory from the configured package source.
        package (str): scoped package name.

    Returns:
        dict[str, str]: aliases, or an empty mapping when no usable package record is available.
    """
    try:
        with _bundle_root(root) as root_fd:
            records = _bundle_json(root, root_fd, root / "manifest.json").get("packages")
        if not isinstance(records, dict) or package not in records:
            return {}
        return PackedPackage.model_validate(records[package]).filter_mapping
    except (_Finding, ValueError):
        return {}


def check_managed_settings(agent_dir: Path, settings: Mapping[str, Any], stack: Stack | None) -> CheckResult:
    """Compare installed settings with the settings a stack manages (opt-in via `--stack`).

    Parameters:
        agent_dir (Path): agent directory for resolving relative package sources.
        settings (Mapping[str, Any]): parsed `settings.json`.
        stack (Stack | None): stack to render, or `None` when no dev stack was supplied.

    Returns:
        CheckResult: `skip`, `pass`, or `fail`; `verified` counts the managed keys and packages.
    """
    if stack is None:
        return CheckResult(MANAGED_SETTINGS, "skip", "no usable dev stack supplied")
    drift = managed_settings_drift(
        settings, stack, lambda root, package: _bundle_filter_mapping(agent_dir / root, package)
    )
    if drift:
        return CheckResult(MANAGED_SETTINGS, "fail", "; ".join(drift))
    verified = len(stack.sources) + len(stack.settings)
    return CheckResult(MANAGED_SETTINGS, "pass", "installed settings match the managed render", verified)


def check_retired_sources(settings: Mapping[str, Any]) -> CheckResult:
    """Reject retired package source identities independently of snapshot availability."""
    packages = settings.get("packages", [])
    if not isinstance(packages, list):
        return CheckResult("retired-sources", "fail", "`packages` must be an array")
    retired = RETIRED_SOURCE_IDENTITIES
    for entry in packages:
        source = entry_source(entry)
        if source is not None and (
            source_identity(source) in retired or "pi-tool-renderer" in source_identity(source).lower()
        ):
            shown = f" {_label(source_identity(source))}" if source.startswith(NPM_SCHEME) else ""
            return CheckResult("retired-sources", "fail", f"retired source{shown}")
    return CheckResult("retired-sources", "pass", "no retired sources selected", len(packages))


def run_doctor(
    agent_dir: Path,
    *,
    pin_path: Path | None = None,
    schema_path: Path | None = None,
    overlay_path: Path | None = None,
    stack_path: Path | None = None,
    env: Mapping[str, str] | None = None,
    strict: bool = False,
    dev_bundle: bool = False,
) -> list[CheckResult]:
    """Run all read-only harness checks against `agent_dir`.

    Parameters:
        agent_dir (Path): Pi agent directory containing `settings.json`.
        pin_path (Path | None): optional stack pin file for owned-package integrity verification.
        schema_path (Path | None): optional `settings.schema.json` for settings key validation.
        overlay_path (Path | None): optional local enterprise manifest (versioned, owner-only
            `enterprise.local.json` shape); loaded through the shared validator.
        stack_path (Path | None): UNATTESTED dev stack file (e.g. a bundle's
            `release/stacks/personal.json`) rendered for `managed-settings`. Opt-in: with no stack the row
            is `skip`, so `--pin` runs are unchanged. Mutually exclusive with `pin_path` in the CLI.
        env (Mapping[str, str] | None): process environment, or `None` for `os.environ`.
        dev_bundle (bool): opt in to unattested local bundle paths; ignored when `pin_path` is supplied.
        strict (bool): require every check in `STRICT_REQUIRED_CHECKS` to have verified at least one
            item. A required check that skipped, or passed/warned having verified nothing (no
            schema, pin, lockfile, owned selection, `subagents.json` or tier), becomes `fail`.
            With `dev_bundle`, successfully validated unattested dev packages keep their
            `owned-integrity` warning with zero verified.
            `tier-runtime` is required only when effective agent models reference a tier;
            `memory-pins` is required only when both memory and the deferred engine are selected.
            Their skips remain legal.
            Nothing else is guaranteed: `router-startup` stays conditional.

    Returns:
        list[CheckResult]: ordered check outcomes.
    """
    try:
        settings = _read_json_object(agent_dir / "settings.json", "settings.json")
    except _Finding as exc:
        return [CheckResult("settings", "fail", str(exc))]

    results: list[CheckResult] = []
    owned_evidence: Sequence[OwnedPackageEvidence] | None = None
    snapshot: StackSnapshot | StockSnapshot | None = None
    if pin_path is not None:
        try:
            snapshot = load_cached_snapshot(pin_path, env)
            owned_evidence = (
                snapshot.owned_packages
                if isinstance(snapshot, StockSnapshot)
                else snapshot.gates.owned_packages
            )
        except (StackCliError, OSError, ValueError):
            results.append(CheckResult("stack-pin", "fail", str(_path_failure())))

    managed_stack: Stack | None = None
    if stack_path is not None:
        try:
            managed_stack = read_dev_stack(stack_path)
        except StackCliError:
            results.append(CheckResult("dev-stack", "fail", str(_path_failure())))

    token = _DEV_PACKAGE_CACHE.set({})
    try:
        results.extend(
            [
                check_stack_shape(agent_dir, settings, snapshot, overlay_path),
                check_managed_settings(agent_dir, settings, managed_stack),
                check_retired_sources(settings),
                check_enterprise_manifest(agent_dir),
                check_settings_keys(settings, schema_path),
                check_owned_integrity(
                    agent_dir,
                    settings,
                    owned_evidence,
                    dev_bundle=dev_bundle,
                    pin_supplied=pin_path is not None,
                ),
                check_router_startup(agent_dir, settings, dev_bundle=dev_bundle and pin_path is None),
                check_model_tiers(
                    agent_dir, settings, overlay_path, dev_bundle=dev_bundle and pin_path is None
                ),
                check_tier_runtime(agent_dir, settings, overlay_path),
                check_memory_pins(agent_dir, settings, os.environ if env is None else env),
            ]
        )
    finally:
        _DEV_PACKAGE_CACHE.reset(token)
    if strict:
        required = STRICT_REQUIRED_CHECKS
        for conditional in (TIER_RUNTIME, MEMORY_PINS):
            if any(result.name == conditional and result.status != "skip" for result in results):
                required = required | {conditional}
        results = [
            CheckResult(result.name, "fail", f"{result.reason} (--strict: nothing was verified)")
            if result.name in required
            and result.status != "fail"
            and result.verified == 0
            and not isinstance(result, _ValidatedDevIntegrity)
            else result
            for result in results
        ]
    return results


def _default_agent_dir(env: Mapping[str, str]) -> Path | None:
    """Build the default Pi agent directory from `HOME` without resolving symlinks.

    Parameters:
        env (Mapping[str, str]): process environment.

    Returns:
        Path | None: lexical agent directory, or `None` for an ambiguous `HOME`.
    """
    home = env.get("HOME")
    if home is None:
        home = str(Path.home())
    if not home.startswith("/") or ".." in home.split("/"):
        return None
    return Path(home) / ".pi" / "agent"


def _agent_dir(explicit: str | None, env: Mapping[str, str]) -> Path | None:
    """Resolve the agent directory, rejecting spellings Pi would resolve differently.

    An explicit `--agent-dir` or `PI_CODING_AGENT_DIR` must pass `normalize_local_source` before
    any filesystem access, because Pi collapses `..` lexically while `Path.resolve` follows
    symlinks first. The `~/.pi/agent` default is built from the home directory, not user spelling.

    Parameters:
        explicit (str | None): `--agent-dir` value as written, or `None`.
        env (Mapping[str, str]): process environment.

    Returns:
        Path | None: lexical agent directory, or `None` for an ambiguous spelling.
    """
    configured = explicit if explicit is not None else env.get("PI_CODING_AGENT_DIR")
    if configured is None:
        return _default_agent_dir(env)
    normalized = normalize_local_source(configured)
    return None if normalized is None else Path(normalized)


def main(argv: Sequence[str] | None = None, env: Mapping[str, str] | None = None) -> int:
    """Run the `pi-doctor` CLI.

    Parameters:
        argv (Sequence[str] | None): CLI arguments, or `None` for `sys.argv[1:]`.
        env (Mapping[str, str] | None): process environment, or `None` for `os.environ`.

    Returns:
        int: `0` when no check fails, `1` when any check reports `fail`.
    """
    parser = argparse.ArgumentParser(
        prog="pi-doctor",
        description="Run read-only Pi harness health checks.",
    )
    parser.add_argument(
        "--agent-dir", help="Pi agent directory (default: $PI_CODING_AGENT_DIR or ~/.pi/agent)"
    )
    source = parser.add_mutually_exclusive_group()
    source.add_argument(
        "--pin", type=Path, help="Promoted or stock stack pin JSON file for owned integrity checks"
    )
    source.add_argument("--dev-bundle", action="store_true", help="Allow unattested dev-bundle package paths")
    parser.add_argument("--schema", type=Path, help="Path to Pi settings.schema.json")
    parser.add_argument(
        "--stack",
        type=Path,
        help="DEV ONLY, UNATTESTED: source-tree or dev-bundle stack file rendered for `managed-settings` "
        "(mutually exclusive with --pin)",
    )
    parser.add_argument(
        "--overlay",
        type=Path,
        help="Optional local enterprise manifest (versioned, owner-only `enterprise.local.json` shape); "
        "loaded through the shared validator",
    )
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit structured JSON output")
    parser.add_argument(
        "--strict",
        action="store_true",
        help="Fail any required check that verified zero items (skipped, or no schema, pin, lockfile, "
        "owned package, subagents.json or tier); require tier-runtime for agent model tiers and "
        "memory-pins when memory and the deferred engine are selected. With --dev-bundle, "
        "keep the owned-integrity warning for successfully validated unattested dev packages",
    )
    args = parser.parse_args(argv)
    if args.stack is not None and args.pin is not None:
        parser.error("argument --stack: not allowed with argument --pin")

    values = os.environ if env is None else env
    agent_dir = _agent_dir(args.agent_dir, values)
    if agent_dir is None:
        sys.stderr.write(f"pi-doctor: {AGENT_DIR_SPELLING_MESSAGE}\n")
        return 1
    try:
        results = run_doctor(
            agent_dir,
            pin_path=args.pin,
            schema_path=args.schema,
            overlay_path=args.overlay,
            stack_path=args.stack,
            env=values,
            strict=args.strict,
            dev_bundle=args.dev_bundle,
        )
    except Exception:
        sys.stderr.write(f"pi-doctor: {UNEXPECTED_ERROR_MESSAGE}\n")
        return 1
    ok = all(result.status != "fail" for result in results)
    if args.as_json:
        sys.stdout.write(
            json.dumps({"ok": ok, "checks": [asdict(result) for result in results]}, indent=2) + "\n"
        )
    else:
        lines = [f"{result.status.upper():4s}  {result.name}: {result.reason}" for result in results]
        sys.stdout.write("\n".join(lines) + "\n")
    return 0 if ok else 1
