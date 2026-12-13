"""CLI for syncing, verifying, caching and inspecting promoted Pi stack snapshots.

Reuses `pi_release.promotion` and `pi_release.release` so downstream consumers (such as
dotfiles) keep only thin configuration glue rather than duplicating snapshot verification,
attestation checking and retired-source repinning.

References:
- https://github.com/nredd/pi-harness/issues/1505
- https://cli.github.com/manual/gh_attestation_verify
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, NamedTuple

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from pi_release import enterprise_local
from pi_release.files import read_regular_bytes
from pi_release.promotion import (
    GIT_SHA_LENGTH,
    SHA256_HEX_LENGTH,
    SHA_PATTERN,
    SNAPSHOT_ASSET,
    SNAPSHOT_REPO,
    SNAPSHOT_SIGNER_WORKFLOW,
    SNAPSHOT_SOURCE_REF,
    load_promoted_snapshot,
    snapshot_url,
)
from pi_release.release import FetchError, child_environment, fetch_bytes, verify_public_attestation
from pi_release.stack import (
    Stack,
    canonical_stack_bytes,
    package_agents_policy,
    package_declarations,
    source_string,
    validate_shipped_stack,
)
from pi_release.stock_snapshot import StockSnapshot

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

    from pi_release.promotion import StackSnapshot

FetchFn = Callable[[str], bytes]
VerifyFn = Callable[[Path, str, str, str], None]
CACHE_MISS_EXIT_CODE = 3
MAX_DEV_STOCK_BYTES = 1024 * 1024
OWNED_MARKER = "nredd"
OWNED_NPM_SCOPE = f"@{OWNED_MARKER}/"
NPM_SCHEME = "npm:"
GIT_SCHEME = "git:"
OWNED_NPM_PREFIX = f"{NPM_SCHEME}{OWNED_NPM_SCOPE}"
UNEXPECTED_ERROR_MESSAGE = "unexpected internal error; details withheld"
_RETIRED_GIT_PREFIX = f"{GIT_SCHEME}github.com/{OWNED_MARKER}/"
RETIRED_SOURCE_IDENTITIES: dict[str, str | None] = {
    # npm migration: issue/PR unknown (commit 2778013e).
    f"{_RETIRED_GIT_PREFIX}pi-subagents": f"{OWNED_NPM_PREFIX}pi-subagents",
    # npm migration: issue/PR unknown (commit 2778013e).
    f"{_RETIRED_GIT_PREFIX}pi-plan-mode": f"{OWNED_NPM_PREFIX}pi-plan-mode",
    # npm migration: issue/PR unknown (commit 2778013e).
    f"{_RETIRED_GIT_PREFIX}rpiv-todo": f"{OWNED_NPM_PREFIX}pi-todo",
    # npm migration: issue/PR unknown (commit 2778013e).
    f"{_RETIRED_GIT_PREFIX}pi-computer-use": f"{OWNED_NPM_PREFIX}pi-computer-use",
    # Core rendering replaced this renderer: issue/PR unknown (dotfiles commit 13137371).
    "npm:@vanillagreen/pi-tool-renderer": None,
}


@dataclass(frozen=True)
class _Repinned:
    """One repinned `packages` entry with its managed identity and retired-source replacement."""

    pkg: Any
    identity: str | None
    replacement: str | None


class StackCliError(Exception):
    """A fail-closed stack pin, snapshot or attestation error."""


class CacheMissError(StackCliError):
    """The pinned snapshot is absent or its cached copy was rejected; `sync` can repair it."""


class StackPin(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    schema_version: Literal[1] = Field(description="Version of the consumer stack pin file schema")
    source_sha: str = Field(
        pattern=rf"^[0-9a-f]{{{GIT_SHA_LENGTH}}}$",
        description="Exact promoted `main` commit SHA",
    )
    snapshot_sha256: str = Field(
        pattern=rf"^[0-9a-f]{{{SHA256_HEX_LENGTH}}}$",
        description="Exact SHA-256 digest of `stack-snapshot.json`",
    )


def cache_dir(env: Mapping[str, str] | None = None) -> Path:
    """Return the digest-keyed snapshot cache directory.

    Parameters:
        env (Mapping[str, str] | None): process environment, or `None` for `os.environ`.

    Returns:
        Path: resolved cache directory path.
    """
    values = os.environ if env is None else env
    explicit = values.get("PI_STACK_CACHE")
    if explicit:
        return Path(explicit).resolve()
    xdg = values.get("XDG_CACHE_HOME")
    base = Path(xdg) if xdg else Path(values.get("HOME") or str(Path.home())) / ".cache"
    return (base / "pi-stack").resolve()


def read_pin(pin_path: Path) -> StackPin:
    """Read and strictly validate a consumer stack pin file.

    Parameters:
        pin_path (Path): path to the pin JSON document.

    Returns:
        StackPin: validated pin record.

    Raises:
        StackCliError: the pin cannot be read or fails schema validation.
    """
    try:
        raw = pin_path.read_bytes()
    except OSError as exc:
        raise StackCliError(f"Cannot read pin '{pin_path}': {exc}") from exc
    try:
        return StackPin.model_validate_json(raw)
    except ValidationError as exc:
        raise StackCliError(f"Invalid pin '{pin_path}': {type(exc).__name__} (details withheld)") from exc


def source_identity(source: str) -> str:
    """Return a package source identity without its pinned version suffix.

    Parameters:
        source (str): npm or git package source string.

    Returns:
        str: identity without `@version`, preserving scoped npm `@` prefixes.
    """
    colon = source.find(":") + 1
    at = source.rfind("@")
    return source[:at] if at > colon else source


def is_owned_source(source: str) -> bool:
    """Return whether `source` is an owned package, in any spelling.

    Ownership is fail-closed: any source mentioning the owner marker, case-insensitively (any
    scheme, `.git` suffix, host/owner case or npm scope), is owned.

    Parameters:
        source (str): package source string.

    Returns:
        bool: `True` when `source` mentions the owner marker.
    """
    return OWNED_MARKER in source.lower()


def entry_source(entry: object) -> str | None:
    """Extract the package source string from a settings `packages` entry.

    Parameters:
        entry (object): string or package-object entry.

    Returns:
        str | None: source string, or `None` if absent or non-string.
    """
    if isinstance(entry, str):
        return entry
    if isinstance(entry, dict) and isinstance(entry.get("source"), str):
        return entry["source"]
    return None


def _verified_snapshot(contents: bytes, pin: StackPin) -> StackSnapshot:
    """Validate snapshot bytes against `pin` and return the typed snapshot.

    Parameters:
        contents (bytes): raw `stack-snapshot.json` bytes.
        pin (StackPin): expected commit and digest pin.

    Returns:
        StackSnapshot: validated promoted snapshot.

    Raises:
        StackCliError: the digest, schema, `source_sha`, or owned-package coverage fails.
    """
    if hashlib.sha256(contents).hexdigest() != pin.snapshot_sha256:
        raise StackCliError("Snapshot digest differs from the pinned digest")
    try:
        snapshot = load_promoted_snapshot(contents, pin.source_sha)
    except (ValidationError, ValueError) as exc:
        raise StackCliError(f"Invalid promoted snapshot: {type(exc).__name__} (details withheld)") from exc

    owned_sources = [
        source.removeprefix(NPM_SCHEME)
        for entry in snapshot.stack.sources
        if (source := source_string(entry)).startswith(OWNED_NPM_PREFIX)
    ]
    owned_evidence = {item.package for item in snapshot.gates.owned_packages}
    if len(owned_sources) != len(owned_evidence) or set(owned_sources) != owned_evidence:
        raise StackCliError("Owned package gate evidence does not cover exactly the stack owned packages")
    return snapshot


def _summarize(snapshot: StackSnapshot, snapshot_sha256: str) -> dict[str, Any]:
    """Return the consumer-ready JSON summary of a verified snapshot."""
    return _summarize_stack(
        snapshot.stack,
        snapshot.source_sha,
        snapshot_sha256,
        [item.model_dump(mode="json") for item in snapshot.gates.owned_packages],
    )


def _summarize_stack(
    stack: Stack, source_sha: str | None, digest: str, owned_packages: list[dict[str, str]]
) -> dict[str, Any]:
    """Return the consumer-ready JSON summary of one stack and its identity."""
    sources = [source_string(entry) for entry in stack.sources]
    pins = {source_identity(source): source for source in sources}
    policy = package_agents_policy(stack)
    return {
        "source_sha": source_sha,
        "snapshot_sha256": digest,
        "core": {
            "tag": stack.core.tag,
            "integrity": dict(stack.core.integrity),
        },
        "sources": [
            entry if isinstance(entry, str) else entry.model_dump(mode="json", exclude_unset=True)
            for entry in stack.sources
        ],
        "pins": pins,
        "settings": stack.settings,
        "disabled_extensions": stack.disabled_extensions,
        "declarations": package_declarations(stack, sources),
        **({"package_agents": policy["packageAgents"]} if policy else {}),
        "owned_packages": owned_packages,
    }


def read_dev_stack(stack_path: Path) -> Stack:
    """Load a source-tree stack file for a local developer machine, WITHOUT attestation.

    Parameters:
        stack_path (Path): `release/stacks/personal.json`, or a bundle's copy; a regular file,
            never a symlink.

    Returns:
        Stack: the validated, shippable stack.

    Raises:
        StackCliError: the path is not a regular file, or the stack is invalid or not shippable.
    """
    try:
        stack = Stack.model_validate_json(read_regular_bytes(stack_path))
        validate_shipped_stack(stack)
    except (OSError, ValueError) as exc:
        raise StackCliError(
            f"Invalid dev stack '{stack_path}': {type(exc).__name__} (details withheld)"
        ) from exc
    return stack


def load_dev_stack(stack_path: Path) -> dict[str, Any]:
    """Summarize a source-tree stack file for a local developer machine, WITHOUT attestation.

    The summary has the pinned `show` shape plus `"mode": "dev"`. `source_sha` is `null` (no
    promoted commit; a `pi-dev-bundle` manifest records the built one), `snapshot_sha256` is the
    canonical stack digest (`stack_digest`) and `owned_packages` is empty: no gate verified any
    owned package. Nothing here can satisfy a pinned verification.

    Parameters:
        stack_path (Path): `release/stacks/personal.json`, or a bundle's copy; a regular file,
            never a symlink.

    Returns:
        dict[str, Any]: the labelled development summary.

    Raises:
        StackCliError: the path is not a regular file, or the stack is invalid or not shippable.
    """
    stack = read_dev_stack(stack_path)
    digest = hashlib.sha256(canonical_stack_bytes(stack)).hexdigest()
    return {"mode": "dev", **_summarize_stack(stack, None, digest, [])}


def load_dev_stock(stock_path: Path) -> dict[str, Any]:
    """Summarize a local stock snapshot file for development ONLY. UNVERIFIED.

    Nothing here is verified: there is no pin, cache, attestation, producer identity or
    binding of the declared installer, reviewed pin or graphs. The only checks are that the
    file is well formed and that its own `stack_sha256` matches its own selection, which is
    self-consistency of author-provided bytes, not authentication. The summary is labelled
    `"mode": "dev-stock"`, `owned_packages` is empty (no gate verified any package) and
    every identity the file claims is reported only under `declared`. No pin, sync, repin
    or doctor path accepts a stock snapshot; they reject it as an invalid promoted snapshot.

    Parameters:
        stock_path (Path): local schema 2 snapshot of at most `MAX_DEV_STOCK_BYTES`. The final
            path component must be a regular file, not a symlink; parent directories are not
            checked.

    Returns:
        dict[str, Any]: the labelled development summary.

    Raises:
        StackCliError: the file is not regular, is too large, or the document is invalid.
    """
    try:
        contents = read_regular_bytes(stock_path, limit=MAX_DEV_STOCK_BYTES)
        snapshot = StockSnapshot.model_validate_json(contents)
    except (OSError, ValueError, RecursionError) as exc:
        raise StackCliError(
            f"Invalid dev stock snapshot '{stock_path}': {type(exc).__name__} (details withheld)"
        ) from exc
    sources = [source_string(entry) for entry in snapshot.sources]
    policy = package_agents_policy(snapshot)
    return {
        "mode": "dev-stock",
        "verified": False,
        "source_sha": None,
        "snapshot_sha256": hashlib.sha256(contents).hexdigest(),
        "sources": [
            entry if isinstance(entry, str) else entry.model_dump(mode="json", exclude_unset=True)
            for entry in snapshot.sources
        ],
        "pins": {source_identity(source): source for source in sources},
        "settings": snapshot.settings,
        "disabled_extensions": snapshot.disabled_extensions,
        "declarations": package_declarations(snapshot, sources),
        **({"package_agents": policy["packageAgents"]} if policy else {}),
        "owned_packages": [],
        "declared": snapshot.model_dump(
            mode="json",
            exclude_unset=True,
            include={"source_sha", "installer_sha", "reviewed_pin_sha256", "owned_packages", "graph_sha256"},
        ),
    }


def parse_cached_snapshot(contents: bytes, pin: StackPin) -> dict[str, Any]:
    """Validate snapshot bytes against `pin` and return the consumer summary.

    Parameters:
        contents (bytes): raw `stack-snapshot.json` bytes.
        pin (StackPin): expected commit and digest pin.

    Returns:
        dict[str, Any]: consumer-ready stack summary including `pins` and `owned_packages`.

    Raises:
        StackCliError: the digest, schema, `source_sha`, or owned-package coverage fails.
    """
    return _summarize(_verified_snapshot(contents, pin), pin.snapshot_sha256)


def _load_cached(pin: StackPin, env: Mapping[str, str] | None) -> StackSnapshot:
    """Re-verify the cached snapshot for `pin` without touching the network.

    Parameters:
        pin (StackPin): validated pin record.
        env (Mapping[str, str] | None): process environment, or `None` for `os.environ`.

    Returns:
        StackSnapshot: the verified snapshot.

    Raises:
        StackCliError: the cache file cannot be read.
        CacheMissError: the cached snapshot is missing or rejected.
    """
    cached = cache_dir(env) / f"{pin.snapshot_sha256}.json"
    if not cached.is_file():
        raise CacheMissError("Pinned stack is not cached; run `pi-stack sync`")
    try:
        contents = cached.read_bytes()
    except OSError as exc:
        raise StackCliError(f"Cannot read cached snapshot '{cached}': {exc}") from exc
    try:
        return _verified_snapshot(contents, pin)
    except StackCliError as exc:
        raise CacheMissError(f"Cached stack rejected: {exc}") from exc


def load_cached_snapshot(pin_path: Path, env: Mapping[str, str] | None = None) -> StackSnapshot:
    """Return the typed, re-verified cached snapshot for `pin_path`.

    Parameters:
        pin_path (Path): path to the pin JSON document.
        env (Mapping[str, str] | None): process environment, or `None` for `os.environ`.

    Returns:
        StackSnapshot: validated promoted snapshot.

    Raises:
        StackCliError: the pin is invalid or the cache file cannot be read.
        CacheMissError: the cached snapshot is missing or rejected.
    """
    return _load_cached(read_pin(pin_path), env)


def load_cached_stack(pin_path: Path, env: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Read and re-verify the cached snapshot for `pin_path` without touching the network.

    Parameters:
        pin_path (Path): path to the pin JSON document.
        env (Mapping[str, str] | None): process environment, or `None` for `os.environ`.

    Returns:
        dict[str, Any]: validated consumer stack summary.

    Raises:
        StackCliError: the pin is invalid or the cache file cannot be read.
        CacheMissError: the cached snapshot is missing or rejected.
    """
    pin = read_pin(pin_path)
    return _summarize(_load_cached(pin, env), pin.snapshot_sha256)


def _download_and_verify(
    source_sha: str,
    expected_digest: str | None,
    network: _Network,
) -> tuple[bytes, StackPin]:
    """Download, validate and verify public attestation for one promoted snapshot.

    Parameters:
        source_sha (str): promoted `main` commit SHA.
        expected_digest (str | None): pinned SHA-256 digest, or `None` when recording a new pin.
        network (_Network): URL byte fetcher and public attestation verifier.

    Returns:
        tuple[bytes, StackPin]: verified snapshot bytes and matching `StackPin`.

    Raises:
        StackCliError: download, digest, schema or attestation verification fails.
    """
    try:
        contents = network.fetch(snapshot_url(source_sha))
    except (FetchError, OSError) as exc:
        raise StackCliError(
            f"Cannot download snapshot for '{source_sha}': {type(exc).__name__} (details withheld)"
        ) from exc

    digest = hashlib.sha256(contents).hexdigest()
    pin = StackPin(schema_version=1, source_sha=source_sha, snapshot_sha256=expected_digest or digest)
    _verified_snapshot(contents, pin)

    with tempfile.TemporaryDirectory(prefix="pi-stack-") as temp_dir:
        verified_file = Path(temp_dir) / f"verified-{SNAPSHOT_ASSET}"
        fd = os.open(verified_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(contents)
        try:
            network.verify(verified_file, SNAPSHOT_REPO, SNAPSHOT_SIGNER_WORKFLOW, SNAPSHOT_SOURCE_REF)
        except (FileNotFoundError, RuntimeError, OSError) as exc:
            raise StackCliError(
                f"Snapshot attestation verification failed: {type(exc).__name__} (details withheld)"
            ) from exc

    return contents, pin


def _store_cached(contents: bytes, pin: StackPin, env: Mapping[str, str] | None) -> Path:
    """Atomically store verified snapshot bytes in the digest-keyed cache.

    Parameters:
        contents (bytes): verified snapshot bytes.
        pin (StackPin): matching pin record.
        env (Mapping[str, str] | None): process environment, or `None` for `os.environ`.

    Returns:
        Path: stored cache file path.

    Raises:
        StackCliError: the cache directory or file cannot be written.
    """
    directory = cache_dir(env)
    target = directory / f"{pin.snapshot_sha256}.json"
    temp = directory / f"{pin.snapshot_sha256}.json.{os.getpid()}.tmp"
    try:
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(contents)
        temp.replace(target)
    except OSError as exc:
        with contextlib.suppress(OSError):
            temp.unlink(missing_ok=True)
        raise StackCliError(f"Cannot store cached snapshot '{target}': {exc}") from exc
    return target


class _Network(NamedTuple):
    """The snapshot fetcher and attestation verifier used for one operation."""

    fetch: FetchFn
    verify: VerifyFn


def _resolve_network(fetch: FetchFn | None, verify: VerifyFn | None) -> _Network:
    """Return the `fetch`/`verify` pair with the real implementations as defaults."""
    return _Network(
        fetch_bytes if fetch is None else fetch,
        verify_public_attestation if verify is None else verify,
    )


def sync_stack(
    pin_path: Path,
    env: Mapping[str, str] | None = None,
    *,
    fetch: FetchFn | None = None,
    verify: VerifyFn | None = None,
) -> Literal["cached", "fetched"]:
    """Verify and cache the snapshot referenced by `pin_path`.

    Parameters:
        pin_path (Path): path to the pin JSON document.
        env (Mapping[str, str] | None): process environment, or `None` for `os.environ`.
        fetch (FetchFn | None): URL byte fetcher, default `fetch_bytes`.
        verify (VerifyFn | None): public attestation verifier.

    Returns:
        Literal["cached", "fetched"]: whether a valid cache entry was reused or fetched anew.

    Raises:
        StackCliError: the pin is invalid, download/attestation fails, or caching fails.
    """
    pin = read_pin(pin_path)
    try:
        _load_cached(pin, env)
    except CacheMissError:
        pass
    else:
        return "cached"

    network = _resolve_network(fetch, verify)
    contents, verified_pin = _download_and_verify(
        pin.source_sha,
        pin.snapshot_sha256,
        network,
    )
    _store_cached(contents, verified_pin, env)
    return "fetched"


def record_pin(
    pin_path: Path,
    source_sha: str,
    env: Mapping[str, str] | None = None,
    *,
    fetch: FetchFn | None = None,
    verify: VerifyFn | None = None,
) -> StackPin:
    """Download, attest, cache and record a new promoted stack pin.

    Parameters:
        pin_path (Path): destination path for the pin JSON file.
        source_sha (str): exact 40-character lowercase hex commit SHA.
        env (Mapping[str, str] | None): process environment, or `None` for `os.environ`.
        fetch (FetchFn | None): URL byte fetcher, default `fetch_bytes`.
        verify (VerifyFn | None): public attestation verifier.

    Returns:
        StackPin: recorded pin.

    Raises:
        StackCliError: `source_sha` is malformed, verification fails, or `pin_path` cannot be written.
    """
    if SHA_PATTERN.fullmatch(source_sha) is None:
        raise StackCliError("Pin needs an exact 40-character lowercase source SHA")

    network = _resolve_network(fetch, verify)
    contents, pin = _download_and_verify(
        source_sha,
        None,
        network,
    )
    _store_cached(contents, pin, env)
    try:
        pin_path.parent.mkdir(parents=True, exist_ok=True)
        pin_path.write_text(json.dumps(pin.model_dump(mode="json"), indent=2) + "\n", encoding="utf-8")
    except OSError as exc:
        raise StackCliError(f"Cannot write pin '{pin_path}': {exc}") from exc
    return pin


def _resource_filter(pkg: object) -> str | None:
    """Return canonical JSON for a package object's resource filter fields, if any.

    Parameters:
        pkg (object): raw package entry from settings.

    Returns:
        str | None: canonical filter string, or `None` when unfiltered.
    """
    if not isinstance(pkg, dict):
        return None
    filters = {key: value for key, value in pkg.items() if key != "source"}
    return json.dumps(filters, sort_keys=True, separators=(",", ":")) if filters else None


def _collapsed_entry(entries: list[_Repinned], identity: str) -> _Repinned:
    """Select the single surviving entry when collapsing a retired package with its replacement.

    Parameters:
        entries (list[_Repinned]): repinned entries sharing `identity`.
        identity (str): managed package identity.

    Returns:
        _Repinned: winning entry.

    Raises:
        StackCliError: conflicting resource filters exist across entries for `identity`.
    """
    filtered = [entry for entry in entries if _resource_filter(entry.pkg) is not None]
    if not filtered:
        return next((entry for entry in entries if isinstance(entry.pkg, dict)), entries[0])
    distinct = {_resource_filter(entry.pkg) for entry in filtered}
    if len(distinct) > 1:
        raise StackCliError(
            f"Conflicting resource filters for retired package '{identity}'; "
            "remove one filter or make the package objects equivalent"
        )
    return filtered[0]


def repin_packages(packages: object, pins: Mapping[str, str]) -> object:
    """Force every managed npm/git package in `packages` onto its stack-pinned version.

    Maps retired git fork identities to their managed npm replacements and collapses retired
    duplicates while preserving identical resource filters and failing closed on conflicts.

    Parameters:
        packages (object): raw `packages` value from a settings document.
        pins (Mapping[str, str]): `source_identity -> exact_source` map from a verified stack.

    Returns:
        object: repinned package list, or `packages` unchanged when not a list.

    Raises:
        StackCliError: a retired package has no replacement in `pins`, or duplicate retired
            entries carry conflicting resource filters.
    """
    if not isinstance(packages, list):
        return packages

    repinned: list[_Repinned] = []
    for pkg in packages:
        source = entry_source(pkg)
        identity = None if source is None else source_identity(source)
        replacement = None if identity is None else RETIRED_SOURCE_IDENTITIES.get(identity)
        pinned = None if identity is None else pins.get(replacement or identity)
        if replacement is not None and pinned is None:
            raise StackCliError(
                f"Retired package '{identity}' has no managed stack replacement '{replacement}'"
            )
        next_source = pinned or source
        next_pkg: Any
        if pinned is None:
            next_pkg = pkg
        elif isinstance(pkg, str):
            next_pkg = pinned
        else:
            next_pkg = {**pkg, "source": pinned}
        repinned.append(
            _Repinned(
                pkg=next_pkg,
                identity=None if next_source is None else source_identity(next_source),
                replacement=replacement,
            )
        )

    retired_targets = {entry.replacement for entry in repinned if entry.replacement is not None}
    result: list[Any] = []
    for entry in repinned:
        identity = entry.identity
        if identity is None or (entry.replacement is None and identity not in retired_targets):
            result.append(entry.pkg)
            continue
        same = [other for other in repinned if other.identity == identity]
        if entry is _collapsed_entry(same, identity):
            result.append(entry.pkg)
    return result


def audit_prefix(agent_dir: Path, env: Mapping[str, str]) -> int:
    """Audit the installed lock without changing the prefix or printing registry diagnostics.

    Parameters:
        agent_dir (Path): Pi agent directory containing the npm prefix.
        env (Mapping[str, str]): process environment filtered for the npm child.

    Returns:
        int: `0` when clean, `1` for moderate or higher findings, `3` when unavailable.
    """
    prefix = agent_dir / "npm"
    if not (prefix / "package-lock.json").is_file():
        sys.stderr.write("pi-stack: audit unavailable (missing lockfile)\n")
        return 3
    npm = shutil.which("npm", path=env.get("PATH", os.defpath))
    if npm is None:
        sys.stderr.write("pi-stack: audit unavailable (npm not found)\n")
        return 3
    try:
        with tempfile.TemporaryDirectory(prefix="pi-stack-audit-") as scratch:
            root = Path(scratch)
            child_env = child_environment(
                env,
                overrides={
                    "npm_config_userconfig": str(root / "user.npmrc"),
                    "npm_config_globalconfig": str(root / "global.npmrc"),
                    "npm_config_cache": str(root / "cache"),
                    "npm_config_ignore_scripts": "true",
                },
            )
            result = subprocess.run(
                [
                    str(Path(npm).absolute()),
                    "audit",
                    "--json",
                    "--audit-level=moderate",
                    "--prefix",
                    str(prefix),
                ],
                cwd=root,
                env=child_env,
                capture_output=True,
                text=True,
                timeout=120,
                check=False,
            )
        data = json.loads(result.stdout)
        counts = data["metadata"]["vulnerabilities"]
        entries = data["vulnerabilities"]
        severities = ("moderate", "high", "critical")
        if not isinstance(entries, dict) or any(
            type(counts[s]) is not int or counts[s] < 0 for s in severities
        ):
            raise ValueError
        findings = [
            (name, item["severity"]) for name, item in entries.items() if item["severity"] in severities
        ]
        if any(
            not isinstance(name, str)
            or re.fullmatch(r"(?:@[A-Za-z0-9._~-]+/)?[A-Za-z0-9._~-]+", name) is None
            for name, _ in findings
        ):
            raise ValueError
        total = sum(counts[s] for s in severities)
        if result.returncode != (1 if total else 0) or len(findings) != total:
            raise ValueError
    except (OSError, subprocess.SubprocessError, UnicodeError, ValueError, KeyError, TypeError) as exc:
        sys.stderr.write(f"pi-stack: audit unavailable ({type(exc).__name__})\n")
        return 3
    for name, severity in sorted(findings):
        sys.stdout.write(f"{name}: {severity}\n")
    sys.stdout.write(" ".join(f"{s}: {counts[s]}" for s in severities) + "\n")
    return 1 if total else 0


def _agent_dir(path: Path | None, env: Mapping[str, str]) -> Path:
    """Resolve an explicit agent directory or the environment-dependent default."""
    return path.resolve() if path is not None else enterprise_local.default_agent_dir(env)


def _parser() -> argparse.ArgumentParser:
    """Build the `pi-stack` argument parser."""
    parser = argparse.ArgumentParser(
        prog="pi-stack",
        description="Sync, verify, cache and inspect promoted Pi stack snapshots.",
    )
    sub = parser.add_subparsers(dest="command", required=True)
    show_parser = sub.add_parser("show", help="Print the verified cached stack snapshot as JSON")
    show_source = show_parser.add_mutually_exclusive_group(required=True)
    show_source.add_argument("--pin", type=Path, help="Path to stack pin JSON file")
    show_source.add_argument(
        "--stock-dev",
        type=Path,
        help='DEV ONLY, UNVERIFIED: summarize a local stock snapshot file (`"mode": "dev-stock"`). '
        "No producer identity or input binding exists; never for pins, installs or promotion",
    )
    show_source.add_argument(
        "--stack",
        type=Path,
        help='DEV ONLY, UNATTESTED: summarize a source-tree stack file (`"mode": "dev"`)',
    )
    for name, help_text in (
        ("sync", "Download, attest and cache the pinned stack snapshot"),
        ("repin", "Read a JSON packages array from stdin and repin it to the cached stack"),
    ):
        cmd_parser = sub.add_parser(name, help=help_text)
        cmd_parser.add_argument("--pin", type=Path, required=True, help="Path to stack pin JSON file")

    pin_parser = sub.add_parser("pin", help="Download, attest, cache and write a new stack pin")
    pin_parser.add_argument("--pin", type=Path, required=True, help="Path to stack pin JSON file")
    pin_parser.add_argument("source_sha", help="Exact 40-character lowercase promoted commit SHA")

    overlay_parser = sub.add_parser("overlay", help="Print a validated enterprise manifest section")
    overlay_parser.add_argument("section", choices=("settings", "models", "subagents"))
    overlay_source = overlay_parser.add_mutually_exclusive_group()
    overlay_source.add_argument("--agent-dir", type=Path, help="Pi agent directory")
    overlay_source.add_argument("--manifest", type=Path, help="Explicit enterprise manifest path")

    audit_parser = sub.add_parser("audit", help="Audit the installed npm prefix without modifying it")
    audit_parser.add_argument("--agent-dir", type=Path, help="Pi agent directory")
    return parser


def main(argv: Sequence[str] | None = None, env: Mapping[str, str] | None = None) -> int:
    """Run the `pi-stack` CLI.

    Parameters:
        argv (Sequence[str] | None): CLI arguments, or `None` for `sys.argv[1:]`.
        env (Mapping[str, str] | None): process environment, or `None` for `os.environ`.

    Returns:
        int: `0` on success, `3` on cache miss for `show`/`repin`, `1` on other errors.
        For `audit`, `1` means moderate or higher findings and `3` means the audit could not run.
        Usage errors exit `2`. Diagnostics never echo fetched or parsed input values, and
        unexpected exceptions map to one fixed message.
    """
    args = _parser().parse_args(argv)
    try:
        if args.command == "audit":
            values = os.environ if env is None else env
            return audit_prefix(_agent_dir(args.agent_dir, values), values)
        if args.command == "overlay":
            try:
                manifest = (
                    enterprise_local.validate(args.manifest)
                    if args.manifest is not None
                    else enterprise_local.load(_agent_dir(args.agent_dir, os.environ if env is None else env))
                )
            except enterprise_local.EnterpriseLocalError as exc:
                raise StackCliError("invalid enterprise manifest") from exc
            section = (
                {}
                if manifest is None
                else manifest.model_dump(mode="json", exclude_unset=True).get(args.section, {})
            )
            sys.stdout.write(json.dumps(section) + "\n")
        elif args.command == "show":
            if args.stock_dev is not None:
                summary = load_dev_stock(args.stock_dev)
            elif args.pin is None:
                summary = load_dev_stack(args.stack)
            else:
                summary = load_cached_stack(args.pin, env)
            sys.stdout.write(json.dumps(summary) + "\n")
        elif args.command == "sync":
            status = sync_stack(args.pin, env)
            pin = read_pin(args.pin)
            sys.stdout.write(f"pi stack {status}: {pin.source_sha}\n")
        elif args.command == "repin":
            try:
                packages = json.loads(sys.stdin.read())
            except (json.JSONDecodeError, UnicodeDecodeError) as exc:
                raise StackCliError("Invalid JSON on stdin (details withheld)") from exc
            stack = load_cached_stack(args.pin, env)
            sys.stdout.write(json.dumps(repin_packages(packages, stack["pins"])) + "\n")
        else:
            pin = record_pin(args.pin, args.source_sha, env)
            sys.stdout.write(f"pinned stack/{pin.source_sha}\n")
    except CacheMissError as exc:
        sys.stderr.write(f"pi-stack: {exc}\n")
        return CACHE_MISS_EXIT_CODE
    except StackCliError as exc:
        sys.stderr.write(f"pi-stack: {exc}\n")
        return 1
    except Exception:
        sys.stderr.write(f"pi-stack: {UNEXPECTED_ERROR_MESSAGE}\n")
        return 1
    return 0
