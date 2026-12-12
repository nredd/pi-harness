"""Capture complete predecessor selection bytes for nonshipping transactions.

References:
- https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from pi_release import install
from pi_release.promotion import load_promoted_snapshot
from pi_release.release import release_asset_url, release_package_urls
from pi_release.runtime_lock import (
    DependencyGraph,
    NpmGraph,
    archive_keys,
    is_bundled,
    selected_graphs,
)
from pi_release.stack import source_string

if TYPE_CHECKING:
    from pathlib import Path

    from pi_release.install_paths import AnchoredStore
    from pi_release.stack import Stack
    from pi_release.stack_cli import StackPin


ASSET_FILENAME = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9._-]*\.tgz")


@dataclass(frozen=True)
class Predecessor:
    """Original consumer pin and exact snapshot and all platform graph bytes.

    This captures identity only. It does not authenticate the graph, retain archive bytes,
    or guarantee an offline reinstall; the caller must verify and retain those separately.
    """

    pin: StackPin
    snapshot: bytes
    graph: bytes
    graph_sha256: str


@dataclass(frozen=True)
class PreparedPredecessor:
    """Exact prior verified selection and its private staged core and agent trees."""

    verified: install.Verified
    core: Path
    agent: Path


def stage_predecessor(
    predecessor: Predecessor,
    archives: dict[str, dict[str, Path]],
    layout: install.Layout,
    staging: Path,
    npm: str,
    *,
    anchors: AnchoredStore,
) -> PreparedPredecessor:
    """Stage both predecessor graphs offline without switching or resolving packages.

    Caller must independently authenticate the retained graph and snapshot, protect every
    input and staging path from concurrent writes, and hold the installer lock and anchors.
    `install.stage` rechecks SRI and audits installed bytes. This is an internal nonshipping
    interface; it does not grant admission to a live installation or attest the inputs.

    Parameters:
        predecessor (Predecessor): captured original pin, snapshot and all-platform graph.
        archives (dict[str, dict[str, Path]]): complete core and agent inventories for this host.
        layout (install.Layout): caller's isolated installer layout.
        staging (Path): private empty staging directory.
        npm (str): trusted native npm executable selected by the caller.
        anchors (AnchoredStore): caller-held directory identity owner.

    Returns:
        PreparedPredecessor: verified selection and private staged tree paths.

    Raises:
        ValueError: identity, platform or inventory is inconsistent.
        install.InstallError: authenticated staging fails.
        OSError: input or staging files cannot be read or written.
    """
    if hashlib.sha256(predecessor.graph).hexdigest() != predecessor.graph_sha256:
        raise ValueError("Predecessor graph bytes differ from captured identity")
    checked = capture_predecessor(predecessor.pin, predecessor.snapshot, predecessor.graph)
    snapshot = load_promoted_snapshot(checked.snapshot, checked.pin.source_sha)
    graph = DependencyGraph.model_validate_json(checked.graph)
    graphs = selected_graphs(graph.runtime)
    if set(archives) != {"core", "agent"} or any(
        set(archives[kind]) != archive_keys(item.lock["packages"]) for kind, item in graphs.items()
    ):
        raise ValueError("Predecessor archive inventory differs from selected graphs")
    retained = verify_snapshot_pinned_assets(snapshot.stack, graphs, archives)
    install.verify_owned_graph(snapshot, graphs["agent"])
    verified = install.Verified(
        snapshot, [source_string(item) for item in snapshot.stack.sources], {}, graph, retained
    )
    plan = install.Plan(install_core=True, install_packages=True)
    agent = install.stage(layout, verified, plan, staging, tools={"npm": npm}, anchors=anchors)
    if agent is None:
        raise ValueError("Predecessor agent staging did not return a tree")
    return PreparedPredecessor(verified, staging / "core", agent)


def verify_snapshot_pinned_assets(
    stack: Stack, graphs: dict[str, NpmGraph], archives: dict[str, dict[str, Path]]
) -> dict[str, dict[str, Path]]:
    """Check both graphs' fork URLs and archive types before comparing pinned digests.

    Parameters:
        stack (Stack): captured predecessor stack.
        graphs (dict[str, NpmGraph]): selected core and agent graphs.
        archives (dict[str, dict[str, Path]]): selected local archive inventories.

    Returns:
        dict[str, dict[str, Path]]: resolved regular archives to use for replay.

    Raises:
        ValueError: a URL or archive is invalid, a required pin is absent, or pinned bytes differ.
        OSError: archive metadata or pinned bytes cannot be read.
    """
    urls = release_package_urls(stack.core.tag)
    tarballs = [urls[package].rsplit("/", 1)[-1] for package in install.INSTALLED_PACKAGES]
    missing = [name for name in tarballs if name not in stack.core.integrity]
    if missing:
        raise ValueError(
            f"Predecessor snapshot records no integrity for installed asset(s) {', '.join(missing)}"
        )
    if not all(ASSET_FILENAME.fullmatch(name) for name in stack.core.integrity):
        raise ValueError("Noncanonical predecessor snapshot asset filename")
    expected = {
        release_asset_url(stack.core.tag, name): digest for name, digest in stack.core.integrity.items()
    }
    pinned: list[tuple[str, str, str]] = []
    for kind, graph in graphs.items():
        for key, entry in graph.lock["packages"].items():
            if not key or is_bundled(key, entry):
                continue
            url = entry["resolved"]
            if urlsplit(url).hostname == "registry.npmjs.org":
                continue
            name = url.rsplit("/", 1)[-1]
            if not ASSET_FILENAME.fullmatch(name) or url != release_asset_url(stack.core.tag, name):
                raise ValueError(f"Noncanonical predecessor fork release URL for '{key}'")
            if url in expected:
                pinned.append((kind, key, expected[url]))
    retained: dict[str, dict[str, Path]] = {}
    for kind, inventory in archives.items():
        retained[kind] = {}
        for key, archive in inventory.items():
            resolved = archive.resolve()
            if not resolved.is_file():
                raise ValueError(f"Expected regular predecessor archive for '{kind}': '{archive}'")
            retained[kind][key] = resolved
    for kind, key, expected_digest in pinned:
        with retained[kind][key].open("rb") as source:
            digest = hashlib.file_digest(source, "sha256").hexdigest()
        if digest != expected_digest:
            raise ValueError("Predecessor archive differs from snapshot asset")
    return retained


def capture_predecessor(pin: StackPin, snapshot: bytes, graph: bytes) -> Predecessor:
    """Bind the existing pin, snapshot and complete source-selected runtime graph.

    The caller must authenticate the snapshot and graph independently and retain the graph's
    referenced archives for offline replay. This function does not promote, resolve or install.

    Parameters:
        pin (StackPin): existing consumer pin, unchanged.
        snapshot (bytes): exact pinned snapshot bytes.
        graph (bytes): exact separately authenticated dependency graph bytes.

    Returns:
        Predecessor: original bytes and graph digest for identity comparison.

    Raises:
        ValueError: the pin, snapshot and graph do not identify the same source and stack.
    """
    if hashlib.sha256(snapshot).hexdigest() != pin.snapshot_sha256:
        raise ValueError("Predecessor snapshot differs from pin")
    selected = load_promoted_snapshot(snapshot, pin.source_sha)
    runtime = DependencyGraph.model_validate_json(graph)
    if runtime.source_sha != pin.source_sha:
        raise ValueError("Predecessor graph differs from pin source")
    runtime.runtime.bind(selected.stack)
    return Predecessor(pin, snapshot, graph, hashlib.sha256(graph).hexdigest())
