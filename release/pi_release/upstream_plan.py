"""Verify a nonshipping upstream core lock's local archive inventory.

References:
- https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json
"""

from __future__ import annotations

import base64
import copy
import json
import os
import platform
import stat
from dataclasses import dataclass, field
from datetime import UTC, datetime
from hashlib import sha256
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import quote

from pydantic import BaseModel, ConfigDict, Field

from pi_release import install
from pi_release.runtime_lock import (
    NODE_KEY,
    PLATFORM_KEYS,
    PLATFORMS,
    NpmGraph,
    RuntimeLockError,
    archive_keys,
    audit_install,
    bind_alias_records,
    install_graph,
    is_bundled,
    stream_digest,
    validate_archive,
)
from pi_release.stack import PINNED_NPM, PackageSource, package_manifest, source_string
from pi_release.upstream_inputs import ReviewedPin, verify_install_pair, verify_npm_attestation

if TYPE_CHECKING:
    from collections.abc import Callable

    from pi_release.install import Layout
    from pi_release.install_paths import AnchoredStore
    from pi_release.stack_cli import StackPin
    from pi_release.upstream_inputs import ArchiveAlias

CODING_AGENT = "@earendil-works/pi-coding-agent"
ROOT_KEY = f"node_modules/{CODING_AGENT}"


@dataclass(frozen=True)
class CoreInventory:
    """Structurally checked pinned graph, verified local archive paths and reviewed alias records.

    Only `verify_core_inventory` produces a trustworthy value. Replay rebinds the records to the
    locked SRIs and requires the complete archive inventory, but a hand-built inventory carries no
    provenance: its graph, archives and records are whatever the caller supplied.
    """

    graph: NpmGraph
    archives: dict[str, Path]
    aliases: dict[str, ArchiveAlias] = field(default_factory=dict)


class _StockSnapshot(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    source_sha: str = Field(pattern=r"^[0-9a-f]{40}$", description="Selected harness source commit.")
    installer_sha: str = Field(pattern=r"^[0-9a-f]{40}$", description="Frozen installer commit.")
    reviewed_pin_sha256: str = Field(pattern=r"^[0-9a-f]{64}$", description="Reviewed pin byte digest.")
    declarations: list[str | PackageSource] = Field(description="Ordered exact package declarations.")
    graph_sha256: dict[str, dict[str, str]] = Field(
        description="Exact graph byte digests per platform and root."
    )


@dataclass(frozen=True)
class _StockSelection:
    """Private selected snapshot and validated host graphs, not an authentication receipt."""

    snapshot: _StockSnapshot
    snapshot_sha256: str
    platform: str
    core: NpmGraph
    agent: NpmGraph


def _parse_stock_snapshot(
    snapshot_bytes: bytes, pin: StackPin, *, installer_sha: str, reviewed_pin_bytes: bytes
) -> _StockSnapshot:
    """Bind exact snapshot and reviewed-pin bytes before external verification.

    Parameters:
        snapshot_bytes (bytes): exact snapshot bytes.
        pin (StackPin): independently authenticated consumer pin.
        installer_sha (str): independently authenticated installer commit.
        reviewed_pin_bytes (bytes): exact reviewed upstream pin bytes.

    Returns:
        _StockSnapshot: parsed and identity-bound snapshot.

    Raises:
        ValueError: a digest, source or installer identity differs.
    """
    if sha256(snapshot_bytes).hexdigest() != pin.snapshot_sha256:
        raise ValueError("Stock snapshot bytes differ from the trusted pin")
    snapshot = _StockSnapshot.model_validate_json(snapshot_bytes)
    if snapshot.source_sha != pin.source_sha or snapshot.installer_sha != installer_sha:
        raise ValueError("Stock source or installer identity differs from selection")
    if sha256(reviewed_pin_bytes).hexdigest() != snapshot.reviewed_pin_sha256:
        raise ValueError("Stock reviewed pin differs from selection")
    return snapshot


def _select_stock_snapshot(
    snapshot: _StockSnapshot,
    pin: StackPin,
    *,
    reviewed: ReviewedPin,
    graphs: dict[str, dict[str, bytes]],
    inventory: CoreInventory,
    agent_archives: dict[str, Path],
) -> _StockSelection:
    """Validate exact selection and local archive bytes without executing a package.

    The caller independently authenticates the pin, reviewed pin, and inventory, and protects
    all inputs against concurrent writes through staging and replay. This function cannot
    authenticate a hand-built inventory or establish source and installer commit provenance.

    Parameters:
        snapshot (_StockSnapshot): identity-bound parsed snapshot.
        pin (StackPin): independently authenticated consumer pin.
        reviewed (ReviewedPin): identity-bound reviewed upstream pin.
        graphs (dict[str, dict[str, bytes]]): platform and kind to exact graph bytes.
        inventory (CoreInventory): independently verified host core inventory.
        agent_archives (dict[str, Path]): complete host agent archive inventory.

    Returns:
        _StockSelection: selected host and validated graph values.

    Raises:
        OSError | ValueError: an input cannot be read or does not match the selection.
    """
    snapshot_digest = pin.snapshot_sha256
    if set(graphs) != PLATFORMS or set(snapshot.graph_sha256) != PLATFORMS:
        raise ValueError("Stock graphs must cover every supported platform")
    dependencies: dict[str, str] = {}
    for declaration in snapshot.declarations:
        source = source_string(declaration)
        if not PINNED_NPM.fullmatch(source):
            raise ValueError("Stock declarations require exact npm sources")
        name, version = source.removeprefix("npm:").rsplit("@", 1)
        if any(part in {".", ".."} for part in name.split("/")):
            raise ValueError("Stock declaration has an unsafe npm name")
        if name in dependencies:
            raise ValueError("Stock declarations contain duplicate npm names")
        dependencies[name] = version
    selected_platform = PLATFORM_KEYS.get((platform.system(), platform.machine()))
    if selected_platform is None:
        raise ValueError("Stock host platform is unsupported")
    selected: dict[str, NpmGraph] = {}
    for target, roots in graphs.items():
        expected = snapshot.graph_sha256[target]
        if set(roots) != {"core", "agent"} or set(expected) != {"core", "agent"}:
            raise ValueError("Stock platform requires core and agent graphs")
        for kind, data in roots.items():
            if sha256(data).hexdigest() != expected[kind]:
                raise ValueError("Stock graph bytes differ from selection")
            graph = NpmGraph.model_validate_json(data)
            if kind == "agent" and (
                graph.manifest.get("dependencies") != dependencies
                or any(
                    graph.lock["packages"][f"node_modules/{name}"].get("version") != version
                    or graph.lock["packages"][f"node_modules/{name}"].get("optional") is True
                    for name, version in dependencies.items()
                )
            ):
                raise ValueError("Stock agent roots differ from declarations")
            if target == selected_platform:
                selected[kind] = graph
    core = selected["core"]
    sri = "sha512-" + base64.b64encode(bytes.fromhex(reviewed.npm.sha512)).decode("ascii")
    if (
        core != inventory.graph
        or inventory.aliases != reviewed.aliases
        or core.lock["packages"].get(ROOT_KEY, {}).get("integrity") != sri
    ):
        raise ValueError("Stock core graph or alias policy differs from reviewed inventory")
    for kind, graph, archives in (
        ("core", core, inventory.archives),
        ("agent", selected["agent"], agent_archives),
    ):
        if set(archives) != archive_keys(graph.lock["packages"]):
            raise ValueError(f"Stock {kind} archive inventory is incomplete")
        for key, path in archives.items():
            resolved = path.resolve(strict=True)
            if not resolved.is_file():
                raise ValueError(f"Stock {kind} archive is not a regular file")
            with resolved.open("rb") as source:
                actual = "sha512-" + base64.b64encode(stream_digest(source)).decode("ascii")
            if actual != graph.lock["packages"][key]["integrity"]:
                raise ValueError(f"Stock {kind} archive differs from graph SRI")
    return _StockSelection(snapshot, snapshot_digest, selected_platform, core, selected["agent"])


def _check_stock_agents(selection: _StockSelection, agent: Path) -> None:
    """Require installed package names and versions to match the selected declarations.

    Parameters:
        selection (_StockSelection): validated stock selection.
        agent (Path): staged or installed agent directory.

    Raises:
        OSError | ValueError: a manifest is absent, invalid or names different bytes.
    """
    for declaration in selection.snapshot.declarations:
        source = source_string(declaration)
        name, version = source.removeprefix("npm:").rsplit("@", 1)
        manifest = package_manifest(agent / "npm" / "node_modules" / name)
        if manifest.get("name") != name or manifest.get("version") != version:
            raise ValueError(f"Stock installed package identity differs from '{source}'")


def _stock_settings(
    selection: _StockSelection, layout: Layout
) -> tuple[dict[str, object], dict[str, object]]:
    """Derive ordered declarations and filtered-agent policy without changing unrelated settings.

    Parameters:
        selection (_StockSelection): validated snapshot selection.
        layout (Layout): isolated installer paths.

    Returns:
        tuple[dict[str, object], dict[str, object]]: desired settings and subagent policy.

    Raises:
        OSError | ValueError: existing settings cannot be read.
    """
    declarations = [
        item.model_dump(exclude_unset=True) if isinstance(item, PackageSource) else item
        for item in selection.snapshot.declarations
    ]
    settings = install.read_json(layout.agent_dir / install.SETTINGS_FILE) | {"packages": declarations}
    subagents = install.read_json(layout.agent_dir / install.SUBAGENTS_FILE)
    if any(isinstance(item, PackageSource) for item in selection.snapshot.declarations):
        subagents |= {"packageAgents": False}
    return settings, subagents


def _stock_launcher_matches(prefix: Path) -> bool:
    """Check a real launcher directory and the audited npm executable target.

    Parameters:
        prefix (Path): staged or installed core prefix.

    Returns:
        bool: wrapper is a relative link resolving to the npm launcher.

    Raises:
        OSError: an inspected path cannot be read.
    """
    launcher = prefix / "bin" / "pi"
    return (
        install.entry_kind(prefix / "bin") == "directory"
        and launcher.is_symlink()
        and launcher.readlink() == Path("../node_modules/.bin/pi")
        and launcher.resolve(strict=True) == (prefix / "node_modules" / ".bin" / "pi").resolve(strict=True)
    )


def _stock_is_ready(
    selection: _StockSelection,
    layout: Layout,
    *,
    inventory: CoreInventory,
    agent_archives: dict[str, Path],
    settings: dict[str, object],
    subagents: dict[str, object],
    anchors: AnchoredStore,
) -> bool:
    """Treat a repeat as unchanged only after identity, link, settings and byte audits agree.

    Parameters:
        selection (_StockSelection): verified stock selection.
        layout (Layout): isolated installer paths.
        inventory (CoreInventory): verified core archive inventory.
        agent_archives (dict[str, Path]): retained agent archives.
        settings (dict[str, object]): expected settings.
        subagents (dict[str, object]): expected subagent policy.
        anchors (AnchoredStore): caller-held directory anchors.

    Returns:
        bool: the installed state is an exact audited repeat.

    Raises:
        OSError | ValueError: settings or anchored directories cannot be read safely.
    """
    digest = selection.snapshot_sha256
    prefix = layout.core(f"stock-{digest}")
    state = install.read_marker(layout.state)
    expected = {
        "mode": "stock",
        "source_sha": selection.snapshot.source_sha,
        "snapshot_sha256": digest,
        "platform": selection.platform,
        "core": str(prefix),
        "link": str(layout.link),
        "agent_dir": str(layout.agent_dir),
    }
    if (
        not isinstance(state, dict)
        or any(state.get(key) != value for key, value in expected.items())
        or install.entry_kind(prefix) != "directory"
        or not layout.link.is_symlink()
        or layout.link.readlink() != prefix / "bin" / "pi"
        or install.read_json(layout.agent_dir / install.SETTINGS_FILE) != settings
        or install.read_json(layout.agent_dir / install.SUBAGENTS_FILE) != subagents
        or any(
            (layout.agent_dir / tree).exists(follow_symlinks=False)
            for tree in install.PACKAGE_TREES
            if tree != "npm"
        )
    ):
        return False
    anchors.check()
    try:
        audit_install(selection.core, prefix, inventory.archives)
        audit_install(selection.agent, layout.agent_dir / "npm", agent_archives)
        _check_stock_agents(selection, layout.agent_dir)
        if not _stock_launcher_matches(prefix):
            return False
    except (OSError, ValueError):
        return False
    anchors.check()
    return True


def _replay_stock(
    selection: _StockSelection,
    inventory: CoreInventory,
    staging: Path,
    *,
    agent_archives: dict[str, Path],
    npm: str,
    anchors: AnchoredStore,
) -> tuple[Path, Path]:
    """Stage selected graphs after admission and consent.

    Parameters:
        selection (_StockSelection): exact selected graphs.
        inventory (CoreInventory): verified core archives and aliases.
        staging (Path): private staging directory.
        agent_archives (dict[str, Path]): retained agent archives.
        npm (str): trusted absolute npm executable.
        anchors (AnchoredStore): caller-held directory anchors.

    Returns:
        tuple[Path, Path]: staged core and agent trees.

    Raises:
        OSError | ValueError: staging or byte audit fails.
    """
    anchors.directory(staging, create=True)
    if any(staging.iterdir()):
        raise ValueError("Stock staging directory must be empty")
    core, agent = staging / "core", staging / "agent"
    stage_core_inventory(inventory, core, staging / "core-npm", npm, checkpoint=anchors.check)
    anchors.directory(core)
    bin_fd = anchors.directory(core / "bin", create=True)
    os.symlink("../node_modules/.bin/pi", "pi", dir_fd=bin_fd)
    anchors.directory(agent / "npm", create=True)
    install_graph(
        selection.agent,
        agent / "npm",
        staging / "agent-npm",
        npm,
        agent_archives,
        checkpoint=anchors.check,
        strict_paths=True,
    )
    _check_stock_agents(selection, agent)
    anchors.check()
    return core, agent


def _stock_originals(
    targets: tuple[Path, ...],
) -> dict[Path, tuple[tuple[int, int, int, str | None], str] | None]:
    """Capture exact existing targets before consent or placement.

    Parameters:
        targets (tuple[Path, ...]): installer paths that may be replaced.

    Returns:
        dict[Path, tuple[tuple[int, int, int, str | None], str] | None]: identities and content digests.

    Raises:
        OSError: an existing target cannot be inspected or safely hashed.
    """
    return {
        target: (install.retirement_identity(target), install.hash_original(target))
        if target.exists(follow_symlinks=False)
        else None
        for target in targets
    }


def _revalidate_stock(
    selection: _StockSelection,
    snapshot_bytes: bytes,
    pin: StackPin,
    *,
    installer_sha: str,
    reviewed_pin_bytes: bytes,
    graphs: dict[str, dict[str, bytes]],
    inventory: CoreInventory,
    agent_archives: dict[str, Path],
) -> None:
    """Rebind the selection to protected input bytes at a consumption boundary.

    Parameters:
        selection (_StockSelection): initially verified selection.
        snapshot_bytes (bytes): exact pinned snapshot.
        pin (StackPin): independently authenticated consumer pin.
        installer_sha (str): independently authenticated installer commit.
        reviewed_pin_bytes (bytes): reviewed upstream pin bytes.
        graphs (dict[str, dict[str, bytes]]): exact platform graph bytes.
        inventory (CoreInventory): previously authenticated core inventory.
        agent_archives (dict[str, Path]): retained agent archives.

    Raises:
        OSError | ValueError: an input cannot be read or differs from the selection.
    """
    snapshot = _parse_stock_snapshot(
        snapshot_bytes, pin, installer_sha=installer_sha, reviewed_pin_bytes=reviewed_pin_bytes
    )
    current = _select_stock_snapshot(
        snapshot,
        pin,
        reviewed=ReviewedPin.model_validate_json(reviewed_pin_bytes),
        graphs=graphs,
        inventory=inventory,
        agent_archives=agent_archives,
    )
    if current != selection:
        raise ValueError("Stock selection changed before use")


def _place_stock(
    selection: _StockSelection,
    layout: Layout,
    plan: install.Plan,
    journal: install.Journal,
    *,
    core: Path,
    agent: Path,
    inventory: CoreInventory,
    agent_archives: dict[str, Path],
    settings: dict[str, object],
    subagents: dict[str, object],
    post_check: Callable[[Path], None],
    after_switch_step: Callable[[str], None] | None,
) -> bool:
    """Journal selected staged trees and restore the prior state on failure.

    Parameters:
        selection (_StockSelection): revalidated selected identity.
        layout (Layout): isolated installer paths.
        plan (install.Plan): approved placement plan.
        journal (install.Journal): fresh caller-owned journal and anchors.
        core (Path): audited staged core tree.
        agent (Path): audited staged agent tree.
        inventory (CoreInventory): verified core archive inventory.
        agent_archives (dict[str, Path]): retained agent archives.
        settings (dict[str, object]): selected settings.
        subagents (dict[str, object]): selected subagent policy.
        post_check (Callable[[Path], None]): isolated launcher check.
        after_switch_step (Callable[[str], None] | None): interruption checkpoint.

    Returns:
        bool: true after the journal commits.

    Raises:
        OSError | ValueError: placement, verification or recovery fails.
    """
    anchors = journal.anchors
    prefix = layout.core(f"stock-{selection.snapshot_sha256}")
    state = {
        "mode": "stock",
        "source_sha": selection.snapshot.source_sha,
        "snapshot_sha256": selection.snapshot_sha256,
        "platform": selection.platform,
        "core": str(prefix),
        "link": str(layout.link),
        "agent_dir": str(layout.agent_dir),
        "installed_at": datetime.now(UTC).isoformat(timespec="seconds"),
    }
    try:
        with journal.open_backups():
            install._switch_placement(
                layout,
                plan,
                agent,
                journal,
                core_name=prefix.name,
                state=state,
                staged_core=core,
                after_switch_step=after_switch_step,
            )
            post_check(layout.link)
            if not _stock_is_ready(
                selection,
                layout,
                inventory=inventory,
                agent_archives=agent_archives,
                settings=settings,
                subagents=subagents,
                anchors=anchors,
            ):
                raise ValueError("Stock installed state failed the post-switch audit")
        journal.commit()
    except BaseException:
        if journal.path.exists():
            install.rollback(layout, anchors=anchors)
        raise
    return True


def _plan_stock(
    selection: _StockSelection,
    layout: Layout,
    settings: dict[str, object],
    subagents: dict[str, object],
) -> tuple[install.Plan, dict[Path, tuple[tuple[int, int, int, str | None], str] | None]]:
    """Classify and capture the exact targets before asking for consent.

    Parameters:
        selection (_StockSelection): authenticated stock selection.
        layout (Layout): isolated installer paths.
        settings (dict[str, object]): selected settings.
        subagents (dict[str, object]): selected subagent policy.

    Returns:
        tuple[install.Plan, dict[Path, tuple[tuple[int, int, int, str | None], str] | None]]:
            approval plan and exact original target identities.

    Raises:
        OSError | ValueError: a target is unsafe, unreadable or changed during planning.
    """
    prefix = layout.core(f"stock-{selection.snapshot_sha256}")
    targets = (
        prefix,
        layout.link,
        layout.state,
        *(layout.agent_dir / tree for tree in install.PACKAGE_TREES),
        layout.agent_dir / install.SETTINGS_FILE,
        layout.agent_dir / install.SUBAGENTS_FILE,
    )
    for target in targets:
        install.require_restorable_kind(layout, target)
    originals = _stock_originals(targets)
    if _stock_settings(selection, layout) != (settings, subagents):
        raise ValueError("Stock settings changed during planning")
    install.require_backup_store(layout)
    plan = install.Plan(
        install_core=True,
        install_packages=True,
        link=str(prefix / "bin" / "pi"),
        settings=settings,
        subagents=subagents,
    )
    for target in targets:
        (plan.overwrites if target.exists(follow_symlinks=False) else plan.creates).append(str(target))
    return plan, originals


def _stock_consent(plan: install.Plan, consent: Callable[[install.Plan], None]) -> None:
    """Ask consent on a detached copy and refuse any change to the approved plan."""
    preview = copy.deepcopy(plan)
    consent(preview)
    if preview != plan:
        raise ValueError("Stock consent changed the approval plan")


def _first_missing(path: Path) -> Path | None:
    """Return the first absent entry below an existing parent without suppressing other errors."""
    for entry in reversed((path, *path.parents)):
        try:
            entry.lstat()
        except FileNotFoundError:
            return entry
    return None


def _same_existing(left: Path, right: Path) -> bool:
    """Compare filesystem identity; only absent entries are not comparable."""
    try:
        return os.path.samestat(left.stat(), right.stat())
    except FileNotFoundError:
        return False


def _launcher_traverses(launcher: Path, trees: tuple[Path, ...]) -> bool:
    """Follow every launcher path component, refusing replacement-tree hops and symlink loops."""
    launcher = launcher.absolute()
    current = Path(launcher.anchor)
    pending = list(launcher.parts[1:])
    agent = trees[0].parent
    missing_agent = _first_missing(agent)
    missing_tree = any(_first_missing(tree) is not None for tree in trees)
    links = 0
    while pending:
        part = pending.pop(0)
        if part == "..":
            current = current.parent
            continue
        current /= part
        if any(current.is_relative_to(tree) for tree in trees):
            return True
        for tree in trees:
            try:
                if os.path.samestat(current.lstat(), tree.lstat()):
                    return True
            except FileNotFoundError:
                continue
        try:
            entry = current.lstat()
        except FileNotFoundError:
            entry = None
            if missing_tree and _same_existing(current.parent, agent):
                return True
            if missing_agent is not None and pending and _same_existing(current.parent, missing_agent.parent):
                return True
        if entry is not None and stat.S_ISLNK(entry.st_mode):
            links += 1
            if links > 40:
                raise ValueError("Stock launcher has too many symbolic links")
            target = current.readlink()
            current = Path(target.anchor) if target.is_absolute() else current.parent
            pending = list(target.parts[1:] if target.is_absolute() else target.parts) + pending
    return False


def _stock_layout_guard(layout: Layout) -> None:
    """Refuse overlapping installer roots or a launcher inside a replaced tree."""
    root, agent = layout.root.resolve(), layout.agent_dir.resolve()
    if (
        root.is_relative_to(agent)
        or agent.is_relative_to(root)
        or any(
            _same_existing(endpoint, ancestor)
            for endpoint, other in ((root, agent), (agent, root))
            for ancestor in (other, *other.parents)
        )
    ):
        raise ValueError("Stock installer and agent roots overlap")
    trees = tuple(layout.agent_dir / name for name in install.PACKAGE_TREES)
    if _launcher_traverses(layout.link, (*trees, *(tree.resolve() for tree in trees))):
        raise ValueError("Stock launcher overlaps a package tree")


def _stock_packages_guard(layout: Layout) -> object:
    """Refuse unknown ownership or a managed core before packages-only placement."""
    _stock_layout_guard(layout)
    state = install.read_marker(layout.state)
    if (state is None and layout.state.exists(follow_symlinks=False)) or (
        state is not None
        and (
            not isinstance(state, dict)
            or state.get("mode") != "stock-packages-only"
            or "core" in state
            or "link" in state
        )
    ):
        raise ValueError("Stock packages-only refuses previous managed core state")
    core_dir = layout.root / "core"
    if (
        core_dir.is_symlink()
        or (core_dir.exists() and (not core_dir.is_dir() or any(core_dir.iterdir())))
        or (layout.link.is_symlink() and layout.link.resolve().is_relative_to(core_dir))
    ):
        raise ValueError("Stock packages-only refuses existing managed core directory or link")
    return state


def _transact_stock_packages(
    selection: _StockSelection,
    layout: Layout,
    staging: Path,
    journal: install.Journal,
    *,
    agent_archives: dict[str, Path],
    npm: str,
    revalidate: Callable[[], None],
    consent: Callable[[install.Plan], None],
    after_switch_step: Callable[[str], None] | None,
) -> bool:
    """Journal only packages for a clean or previously packages-only stock layout.

    Existing managed core ownership is deliberately refused: this transaction cannot
    retire it safely in the unsupported-platform journal namespace.
    """
    state = _stock_packages_guard(layout)
    expected = {
        "mode": "stock-packages-only",
        "source_sha": selection.snapshot.source_sha,
        "snapshot_sha256": selection.snapshot_sha256,
        "platform": selection.platform,
        "agent_dir": str(layout.agent_dir),
    }
    anchors = journal.anchors
    if isinstance(state, dict) and all(state.get(key) == value for key, value in expected.items()):
        try:
            if any(
                (layout.agent_dir / tree).exists(follow_symlinks=False)
                for tree in install.PACKAGE_TREES
                if tree != "npm"
            ):
                raise ValueError("Unexpected package tree")
            anchors.check()
            audit_install(selection.agent, layout.agent_dir / "npm", agent_archives)
            _check_stock_agents(selection, layout.agent_dir)
            anchors.check()
            return False
        except (OSError, ValueError):
            pass
    targets = (layout.state, *(layout.agent_dir / tree for tree in install.PACKAGE_TREES))
    for target in targets:
        install.require_restorable_kind(layout, target)
    originals = _stock_originals(targets)
    install.require_backup_store(layout)
    plan = install.Plan(install_packages=True, packages_only=True)
    for target in targets:
        (plan.overwrites if target.exists(follow_symlinks=False) else plan.creates).append(str(target))
    _stock_consent(plan, consent)
    anchors.check()
    if _stock_originals(targets) != originals:
        raise ValueError("Stock packages-only targets changed after consent")
    revalidate()
    anchors.directory(staging, create=True)
    if any(staging.iterdir()):
        raise ValueError("Stock staging directory must be empty")
    agent = staging / "agent"
    anchors.directory(agent / "npm", create=True)
    install_graph(
        selection.agent,
        agent / "npm",
        staging / "agent-npm",
        npm,
        agent_archives,
        checkpoint=anchors.check,
        strict_paths=True,
    )
    revalidate()
    audit_install(selection.agent, agent / "npm", agent_archives)
    _check_stock_agents(selection, agent)
    if _stock_originals(targets) != originals:
        raise ValueError("Stock packages-only targets changed during staging")
    _stock_packages_guard(layout)
    try:
        with journal.open_backups():
            install._switch_placement(
                layout,
                plan,
                agent,
                journal,
                core_name=f"stock-{selection.snapshot_sha256}",
                state=expected | {"installed_at": datetime.now(UTC).isoformat(timespec="seconds")},
                staged_core=None,
                after_switch_step=after_switch_step,
            )
            audit_install(selection.agent, layout.agent_dir / "npm", agent_archives)
            _check_stock_agents(selection, layout.agent_dir)
            anchors.check()
        journal.commit()
    except BaseException:
        if journal.path.exists():
            install.rollback(layout, anchors=anchors)
        raise
    return True


def _transact_stock(
    snapshot_bytes: bytes,
    pin: StackPin,
    *,
    installer_sha: str,
    reviewed_pin_bytes: bytes,
    graphs: dict[str, dict[str, bytes]],
    package: Path,
    lock: Path,
    coding_archive: Path,
    bundle: Path,
    gh: Path,
    core_archives: dict[str, Path],
    agent_archives: dict[str, Path],
    sibling_bundles: dict[str, Path],
    layout: Layout,
    staging: Path,
    npm: str,
    journal: install.Journal,
    consent: Callable[[install.Plan], None],
    post_check: Callable[[Path], None],
    after_switch_step: Callable[[str], None] | None = None,
    packages_only: bool = False,
) -> bool:
    """Verify, audit or stage and journal one private stock transaction.

    The caller holds the installer lock, authenticates inputs independently, protects all input
    and staging bytes from concurrent writes, and supplies consent and an isolated post-check.
    Directory anchors detect pathname replacement, not file mutation. This does not authorize
    live installation or shipping.

    Parameters:
        snapshot_bytes (bytes): exact independently pinned snapshot.
        pin (StackPin): independently authenticated consumer pin.
        installer_sha (str): independently authenticated installer commit.
        reviewed_pin_bytes (bytes): reviewed upstream pin bytes.
        graphs (dict[str, dict[str, bytes]]): exact platform graph bytes.
        package (Path): reviewed upstream install manifest.
        lock (Path): reviewed upstream npm lock.
        coding_archive (Path): upstream core archive.
        bundle (Path): core attestation bundle.
        gh (Path): trusted verifier executable.
        core_archives (dict[str, Path]): non-root core archives by lock key.
        agent_archives (dict[str, Path]): complete agent archives by lock key.
        sibling_bundles (dict[str, Path]): upstream sibling attestations by lock key.
        layout (Layout): isolated installer paths.
        staging (Path): private staging directory, absent or empty.
        npm (str): trusted absolute npm executable.
        journal (install.Journal): fresh journal using caller-held anchors.
        consent (Callable[[install.Plan], None]): caller's explicit plan approval.
        post_check (Callable[[Path], None]): isolated launcher check.
        after_switch_step (Callable[[str], None] | None): optional interruption checkpoint.
        packages_only (bool): stage only agent packages using a packages-only journal; refuse
            existing managed core ownership rather than retire it.

    Returns:
        bool: whether a switch occurred instead of an audited repeat.

    Raises:
        OSError | ValueError: invalid inputs, failed replay, placement or verification.
    """
    unsupported = install.require_unix_runtime(packages_only=packages_only)
    if (
        layout.unsupported_platform != unsupported
        or journal.path != layout.journal
        or journal.unmanaged != ({layout.root / "core", layout.bin_dir} if packages_only else set())
        or journal.layout != layout
        or journal.backups.parent != layout.backups
        or journal.steps
        or journal.path.exists(follow_symlinks=False)
    ):
        raise ValueError("Stock switch requires the full layout and an unused journal")
    _stock_layout_guard(layout)
    if staging.parent != layout.root / "staging" or not staging.is_absolute() or not Path(npm).is_absolute():
        raise ValueError("Stock staging and npm must use absolute private paths")
    inputs = (
        package,
        lock,
        coding_archive,
        bundle,
        gh,
        *core_archives.values(),
        *agent_archives.values(),
        *sibling_bundles.values(),
    )
    if any(not path.is_absolute() for path in inputs):
        raise ValueError("Stock input paths must be absolute")
    anchors = journal.anchors
    if staging.exists(follow_symlinks=False):
        anchors.directory(staging)
        if any(staging.iterdir()):
            raise ValueError("Stock staging directory must be empty")
    for path in inputs:
        anchors.directory(path.resolve(strict=True).parent)
    anchors.check()
    snapshot, reviewed = (
        _parse_stock_snapshot(
            snapshot_bytes, pin, installer_sha=installer_sha, reviewed_pin_bytes=reviewed_pin_bytes
        ),
        ReviewedPin.model_validate_json(reviewed_pin_bytes),
    )
    inventory = verify_core_inventory(
        package,
        lock,
        coding_archive=coding_archive,
        bundle=bundle,
        gh=gh,
        pin=reviewed,
        archives=core_archives,
        sibling_bundles=sibling_bundles,
    )
    retained_agent = {key: path.resolve(strict=True) for key, path in agent_archives.items()}
    selection = _select_stock_snapshot(
        snapshot,
        pin,
        reviewed=reviewed,
        graphs=graphs,
        inventory=inventory,
        agent_archives=retained_agent,
    )
    for path in retained_agent.values():
        validate_archive(path, strict_paths=True)
    anchors.check()
    if packages_only:
        install.require_one_filesystem(layout, packages_only=True)
        return _transact_stock_packages(
            selection,
            layout,
            staging,
            journal,
            agent_archives=retained_agent,
            npm=npm,
            revalidate=lambda: _revalidate_stock(
                selection,
                snapshot_bytes,
                pin,
                installer_sha=installer_sha,
                reviewed_pin_bytes=reviewed_pin_bytes,
                graphs=graphs,
                inventory=inventory,
                agent_archives=retained_agent,
            ),
            consent=consent,
            after_switch_step=after_switch_step,
        )
    install.require_one_filesystem(layout)
    settings, subagents = _stock_settings(selection, layout)
    if _stock_is_ready(
        selection,
        layout,
        inventory=inventory,
        agent_archives=retained_agent,
        settings=settings,
        subagents=subagents,
        anchors=anchors,
    ):
        return False
    plan, originals = _plan_stock(selection, layout, settings, subagents)
    targets = tuple(originals)
    _stock_consent(plan, consent)
    anchors.check()
    if _stock_originals(targets) != originals:
        raise ValueError("Stock replacement targets changed after consent")
    _revalidate_stock(
        selection,
        snapshot_bytes,
        pin,
        installer_sha=installer_sha,
        reviewed_pin_bytes=reviewed_pin_bytes,
        graphs=graphs,
        inventory=inventory,
        agent_archives=retained_agent,
    )
    for path in retained_agent.values():
        validate_archive(path, strict_paths=True)
    anchors.check()
    core, agent = _replay_stock(
        selection, inventory, staging, agent_archives=retained_agent, npm=npm, anchors=anchors
    )
    _revalidate_stock(
        selection,
        snapshot_bytes,
        pin,
        installer_sha=installer_sha,
        reviewed_pin_bytes=reviewed_pin_bytes,
        graphs=graphs,
        inventory=inventory,
        agent_archives=retained_agent,
    )
    anchors.check()
    audit_install(selection.core, core, inventory.archives)
    audit_install(selection.agent, agent / "npm", retained_agent)
    _check_stock_agents(selection, agent)
    if not _stock_launcher_matches(core):
        raise ValueError("Stock staged launcher differs from selected core")
    if _stock_originals(targets) != originals:
        raise ValueError("Stock replacement targets changed during staging")
    install.require_backup_store(layout)
    anchors.check()
    _stock_layout_guard(layout)
    return _place_stock(
        selection,
        layout,
        plan,
        journal,
        core=core,
        agent=agent,
        inventory=inventory,
        agent_archives=retained_agent,
        settings=settings,
        subagents=subagents,
        post_check=post_check,
        after_switch_step=after_switch_step,
    )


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
        or is_bundled(key, entry)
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
    bind_alias_records(pin.aliases, entries, set(archives) | {ROOT_KEY})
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
    missing = {key for key in archive_keys(entries) if "integrity" not in entries[key]}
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
        if name.startswith("@earendil-works/") and not is_bundled(key, entry):
            short = name.split("/", 1)[1]
            expected = f"https://registry.npmjs.org/{name}/-/{short}-{entry['version']}.tgz"
            if entry.get("resolved") != expected:
                raise RuntimeLockError(f"Upstream package has incompatible origin: '{key}'")
    needed = archive_keys(entries) - {ROOT_KEY}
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
        validate_archive(path, strict_paths=True, alias=pin.aliases.get(key))
    verify_npm_attestation(inventory[ROOT_KEY], bundle, gh, pin)
    for key, sibling_bundle in sibling_bundles.items():
        verify_npm_attestation(
            inventory[key], sibling_bundle, gh, pin.model_copy(update={"npm": pin.siblings[key]})
        )
    return CoreInventory(graph=graph, archives=inventory, aliases=dict(pin.aliases))
