"""Verify a nonshipping upstream core lock's local archive inventory.

References:
- https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json
"""

from __future__ import annotations

import base64
import json
from dataclasses import dataclass, field
from typing import TYPE_CHECKING
from urllib.parse import quote

from pi_release.runtime_lock import (
    NODE_KEY,
    NpmGraph,
    RuntimeLockError,
    install_graph,
    stream_digest,
    validate_archive,
)
from pi_release.upstream_inputs import verify_install_pair, verify_npm_attestation

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path
    from typing import Any

    from pi_release.upstream_inputs import ArchiveAlias, ReviewedPin

CODING_AGENT = "@earendil-works/pi-coding-agent"
ROOT_KEY = f"node_modules/{CODING_AGENT}"


@dataclass(frozen=True)
class CoreInventory:
    """Structurally checked pinned graph and its verified local archive paths."""

    graph: NpmGraph
    archives: dict[str, Path]
    aliases: dict[str, ArchiveAlias] = field(default_factory=dict)


def verify_reviewed_sibling(
    package: Path, lock: Path, key: str, *, archive: Path, bundle: Path, gh: Path, pin: ReviewedPin
) -> None:
    """Authenticate one sibling independently of archive extraction or replay admission.

    The caller must protect all inputs from concurrent writes until their subsequent use.
    Successful authentication does not validate an archive's extraction envelope or graph.

    Parameters:
        package (Path): reviewed upstream install manifest.
        lock (Path): reviewed upstream npm lock.
        key (str): sibling lock entry key.
        archive (Path): absolute sibling tarball path.
        bundle (Path): absolute attestation bundle path.
        gh (Path): trusted absolute verifier executable.
        pin (ReviewedPin): reviewed release and sibling identity.

    Raises:
        ValueError: inputs or verified identity disagree.
        OSError: an input cannot be read.
        subprocess.SubprocessError: attestation verification fails.
    """
    verify_install_pair(package, lock, pin)
    entries = json.loads(lock.read_text())["packages"]
    if NODE_KEY.fullmatch(key) is None or key == ROOT_KEY or key not in pin.siblings or key not in entries:
        raise RuntimeLockError("Invalid reviewed sibling key")
    name = key.rsplit("node_modules/", 1)[-1]
    entry = entries[key]
    npm = pin.siblings[key]
    subject = f"pkg:npm/{quote(name, safe='/')}@{entry['version']}"
    expected_url = f"https://registry.npmjs.org/{name}/-/{name.split('/', 1)[-1]}-{entry['version']}.tgz"
    if (
        not name.startswith("@earendil-works/")
        or npm.subject != subject
        or npm.signer_workflow != pin.npm.signer_workflow
        or entry.get("resolved") != expected_url
        or entry.get("inBundle") is True
    ):
        raise RuntimeLockError("Invalid reviewed sibling identity")
    integrity = "sha512-" + base64.b64encode(bytes.fromhex(npm.sha512)).decode("ascii")
    if entry.get("integrity", integrity) != integrity:
        raise RuntimeLockError(
            "Invalid reviewed sibling integrity: lock SRI differs from reviewed npm digest"
        )
    verify_npm_attestation(archive, bundle, gh, pin.model_copy(update={"npm": npm}))


def stage_core_inventory(
    inventory: CoreInventory,
    prefix: Path,
    scratch: Path,
    npm: str,
    *,
    checkpoint: Callable[[], None],
) -> Path:
    """Replay the verified core offline and return its audited Pi executable.

    The caller must keep the inputs and staging directories protected from concurrent writes,
    supply a trusted npm executable, and retain its checkpoint through any subsequent use.
    This is nonshipping and performs neither a live switch nor platform qualification.

    Parameters:
        inventory (CoreInventory): verified lock and complete archive inventory.
        prefix (Path): empty private staged prefix.
        scratch (Path): private npm scratch directory.
        npm (str): trusted preflight-selected npm executable.
        checkpoint (Callable[[], None]): caller's directory identity check.

    Returns:
        Path: the staged Pi executable, after offline replay and byte audit.

    Raises:
        OSError | ValueError: offline replay or installed-byte audit fails.
    """
    install_graph(
        inventory.graph,
        prefix,
        scratch,
        npm,
        inventory.archives,
        checkpoint=checkpoint,
        strict_paths=True,
        aliases=inventory.aliases,
    )
    checkpoint()
    package = prefix / ROOT_KEY
    manifest = json.loads((package / "package.json").read_bytes())
    bins = manifest.get("bin")
    target = bins.get("pi") if isinstance(bins, dict) else None
    executable = prefix / "node_modules" / ".bin" / "pi"
    if not isinstance(target, str) or not target or not executable.is_symlink():
        raise RuntimeLockError("Staged core has no authenticated Pi launcher")
    resolved = (package / target).resolve()
    if (
        not resolved.is_relative_to(package.resolve())
        or executable.resolve() != resolved
        or not resolved.is_file()
    ):
        raise RuntimeLockError("Staged Pi launcher differs from the core package")
    checkpoint()
    return executable


def bind_alias_records(pin: ReviewedPin, entries: dict[str, Any], inventory: dict[str, Path]) -> None:
    """Require every reviewed alias record to name a locked archive with the recorded SRI.

    Parameters:
        pin (ReviewedPin): reviewed identities and alias records.
        entries (dict[str, Any]): locked package entries with integrity filled in.
        inventory (dict[str, Path]): resolved local archives by lock key.

    Raises:
        RuntimeLockError: a record names an absent archive or a different SRI.
    """
    for key, record in pin.aliases.items():
        if key not in inventory or entries[key].get("integrity") != record.integrity:
            raise RuntimeLockError("Reviewed archive alias differs from the locked archive identity")


def verify_core_inventory(
    package: Path,
    lock: Path,
    *,
    coding_archive: Path,
    bundle: Path,
    gh: Path,
    pin: ReviewedPin,
    archives: dict[str, Path],
    sibling_bundles: dict[str, Path] | None = None,
) -> CoreInventory:
    """Verify the reviewed pair, attested root and every local pinned archive.

    This does not validate dependency edges, npm version or override semantics, or
    establish that the graph can be installed. Callers must protect all inputs from
    concurrent modification until their subsequent use.

    Parameters:
        package (Path): reviewed local install manifest.
        lock (Path): reviewed local native npm lock.
        coding_archive (Path): absolute local coding-agent archive.
        bundle (Path): absolute local attestation bundle.
        gh (Path): absolute trusted gh executable.
        pin (ReviewedPin): reviewed identities and producer policy.
        archives (dict[str, Path]): local archives keyed by non-root lock entry.
        sibling_bundles (dict[str, Path] | None): attestation bundles keyed by sibling lock entry;
            their reviewed identities must be present in `pin`.

    Returns:
        CoreInventory: structural graph and verified archive inventory.

    Raises:
        ValueError: identities, graph, origins, inventory or bytes disagree.
        OSError: a local input cannot be read.
        KeyError, TypeError: the reviewed JSON has an invalid shape.
    """
    if not coding_archive.is_absolute() or not bundle.is_absolute() or not gh.is_absolute():
        raise ValueError("`coding_archive`, `bundle`, and `gh` must be absolute paths")
    verify_install_pair(package, lock, pin)
    manifest = json.loads(package.read_text())
    native_lock = json.loads(lock.read_text())
    projected = {
        key: manifest[key]
        for key in ("name", "version", "private", "dependencies", "overrides")
        if key in manifest
    }
    entries = native_lock["packages"]
    root = entries[ROOT_KEY]
    version = root["version"]
    subject = f"pkg:npm/{quote(CODING_AGENT, safe='/')}@{version}"
    if pin.npm.subject != subject or projected.get("dependencies", {}).get(CODING_AGENT) != version:
        raise RuntimeLockError("Coding-agent root does not match reviewed npm subject")
    integrity = "sha512-" + base64.b64encode(bytes.fromhex(pin.npm.sha512)).decode("ascii")
    if root.get("integrity", integrity) != integrity:
        raise RuntimeLockError("Coding-agent lock integrity differs from reviewed npm subject")
    root["integrity"] = integrity
    sibling_bundles = sibling_bundles or {}
    missing = {
        key
        for key, entry in entries.items()
        if key and entry.get("inBundle") is not True and "integrity" not in entry
    }
    if set(sibling_bundles) != missing or set(pin.siblings) != missing:
        raise RuntimeLockError("Reviewed sibling identities differ from missing lock integrity")
    for key, sibling_bundle in sibling_bundles.items():
        npm = pin.siblings[key]
        name = key.rsplit("node_modules/", 1)[-1]
        expected_subject = f"pkg:npm/{quote(name, safe='/')}@{entries[key]['version']}"
        if (
            not name.startswith("@earendil-works/")
            or npm.subject != expected_subject
            or npm.signer_workflow != pin.npm.signer_workflow
            or not sibling_bundle.is_absolute()
        ):
            raise RuntimeLockError("Invalid reviewed sibling identity")
        entries[key]["integrity"] = "sha512-" + base64.b64encode(bytes.fromhex(npm.sha512)).decode("ascii")
    graph = NpmGraph(manifest=projected, lock=native_lock)
    for key, entry in entries.items():
        name = key.rsplit("node_modules/", 1)[-1]
        if name.startswith("@earendil-works/") and entry.get("inBundle") is not True:
            short = name.split("/", 1)[1]
            expected = f"https://registry.npmjs.org/{name}/-/{short}-{entry['version']}.tgz"
            if entry.get("resolved") != expected:
                raise RuntimeLockError(f"Upstream package has incompatible origin: '{key}'")
    needed = {key for key, entry in entries.items() if key and entry.get("inBundle") is not True} - {ROOT_KEY}
    if set(archives) != needed:
        raise RuntimeLockError("Local archive inventory differs from pinned lock")
    inventory = {}
    for key, path in (archives | {ROOT_KEY: coding_archive}).items():
        resolved = path.resolve(strict=True)
        if not resolved.is_file():
            raise FileNotFoundError(f"Expected regular archive: '{resolved}'")
        inventory[key] = resolved
    bind_alias_records(pin, entries, inventory)
    for key, path in inventory.items():
        with path.open("rb") as source:
            actual = "sha512-" + base64.b64encode(stream_digest(source)).decode("ascii")
        if actual != entries[key]["integrity"]:
            raise RuntimeLockError("Runtime tarball bytes do not match authenticated npm SRI")
        validate_archive(path, strict_paths=True, alias=pin.aliases.get(key))
    verify_npm_attestation(inventory[ROOT_KEY], bundle, gh, pin)
    for key, sibling_bundle in sibling_bundles.items():
        verify_npm_attestation(
            inventory[key], sibling_bundle, gh, pin.model_copy(update={"npm": pin.siblings[key]})
        )
    return CoreInventory(graph=graph, archives=inventory, aliases=dict(pin.aliases))
