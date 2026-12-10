"""Verify a nonshipping upstream core lock's local archive inventory.

References:
- https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json
"""

from __future__ import annotations

import base64
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING
from urllib.parse import quote

from pi_release.runtime_lock import NpmGraph, RuntimeLockError, stream_digest, validate_archive
from pi_release.upstream_inputs import verify_install_pair, verify_npm_attestation

if TYPE_CHECKING:
    from pathlib import Path

    from pi_release.upstream_inputs import ReviewedPin

CODING_AGENT = "@earendil-works/pi-coding-agent"
ROOT_KEY = f"node_modules/{CODING_AGENT}"


@dataclass(frozen=True)
class CoreInventory:
    """Structurally checked pinned graph and its verified local archive paths."""

    graph: NpmGraph
    archives: dict[str, Path]


def verify_core_inventory(
    package: Path,
    lock: Path,
    *,
    coding_archive: Path,
    bundle: Path,
    gh: Path,
    pin: ReviewedPin,
    archives: dict[str, Path],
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
    for key, path in inventory.items():
        with path.open("rb") as source:
            actual = "sha512-" + base64.b64encode(stream_digest(source)).decode("ascii")
        if actual != entries[key]["integrity"]:
            raise RuntimeLockError("Runtime tarball bytes do not match authenticated npm SRI")
        validate_archive(path, strict_paths=True)
    verify_npm_attestation(inventory[ROOT_KEY], bundle, gh, pin)
    return CoreInventory(graph=graph, archives=inventory)
