"""Offline synthetic predecessor replay and journaled restoration.

No package in these fixtures represents a published or qualified runtime.
"""

from __future__ import annotations

import hashlib
import io
import json
import shutil
import tarfile
from pathlib import Path

import pytest
from pi_release import install
from pi_release.install_paths import AnchoredStore
from pi_release.promotion import CoreEvidence, GateEvidence, StackSnapshot, stack_bytes
from pi_release.release import release_package_urls
from pi_release.runtime_lock import DependencyGraph, NpmGraph, RuntimeLocks, root_manifest, sri
from pi_release.stack import Stack
from pi_release.stack_cli import StackPin
from pi_release.upstream_predecessor import Predecessor, capture_predecessor, stage_predecessor

ROOT = Path(__file__).resolve().parents[3]


def archive(path: Path, name: str, version: str, marker: str, *, executable: bool = False) -> None:
    """Write inert synthetic package bytes to one private archive."""
    manifest: dict[str, object] = {"name": name, "version": version}
    if executable:
        manifest["bin"] = {"pi": "index.js"}
    with tarfile.open(path, "w:gz") as tar:
        for filename, data in {
            "package.json": json.dumps(manifest).encode(),
            "index.js": f"#!/usr/bin/env node\nconsole.log('{marker}')\n".encode(),
        }.items():
            member = tarfile.TarInfo(f"package/{filename}")
            member.mode = 0o755
            member.size = len(data)
            tar.addfile(member, io.BytesIO(data))


def predecessor_fixture(directory: Path, version: str) -> tuple[Predecessor, dict[str, dict[str, Path]]]:
    """Freeze a synthetic personal stack, both platform graphs, and archive bytes."""
    directory.mkdir()
    core_archive, agent_archive = directory / "core.tgz", directory / "agent.tgz"
    archive(core_archive, "@earendil-works/pi-coding-agent", "1.0.0", "synthetic-core", executable=True)
    archive(agent_archive, "@nredd/pi-preset", version, f"synthetic-{version}")
    original = Stack.model_validate_json((ROOT / "release/stacks/personal.json").read_bytes())
    core_asset = release_package_urls(original.core.tag)["pi-coding-agent"].rsplit("/", 1)[-1]
    core = original.core.model_copy(
        update={"integrity": {core_asset: hashlib.sha256(core_archive.read_bytes()).hexdigest()}}
    )
    stack = Stack(schema_version=1, name="personal", core=core, sources=[f"npm:@nredd/pi-preset@{version}"])
    graphs: dict[str, NpmGraph] = {}
    inventories: dict[str, dict[str, Path]] = {}
    for kind, name, path, package_version in (
        ("core", "@earendil-works/pi-coding-agent", core_archive, "1.0.0"),
        ("agent", "@nredd/pi-preset", agent_archive, version),
    ):
        manifest = root_manifest(stack, kind)
        key = f"node_modules/{name}"
        url = (
            manifest["dependencies"][name]
            if kind == "core"
            else f"https://registry.npmjs.org/{name}/-/pi-preset-{version}.tgz"
        )
        entry: dict[str, object] = {
            "version": package_version,
            "resolved": url,
            "integrity": sri(path.read_bytes()),
        }
        if kind == "core":
            entry["bin"] = {"pi": "index.js"}
        graphs[kind] = NpmGraph(
            manifest=manifest,
            lock={
                "name": manifest["name"],
                "version": "1.0.0",
                "lockfileVersion": 3,
                "packages": {
                    "": {
                        "name": manifest["name"],
                        "version": "1.0.0",
                        "dependencies": manifest["dependencies"],
                    },
                    key: entry,
                },
            },
        )
        inventories[kind] = {key: path}
    runtime = RuntimeLocks(
        schema_version=1,
        stack_sha256=stack_bytes(stack).sha256,
        platforms=dict.fromkeys(("darwin-arm64", "linux-arm64", "linux-x64"), graphs),
    )
    snapshot = StackSnapshot(
        schema_version=1,
        source_sha=("a" if version == "1.0.0" else "b") * 40,
        stack_sha256=stack_bytes(stack).sha256,
        stack=stack,
        gates=GateEvidence(
            required_checks=["fixture"],
            stack_run_ids=[1],
            owned_packages=[
                {"package": f"@nredd/pi-preset@{version}", "integrity": sri(agent_archive.read_bytes())}
            ],
            core=CoreEvidence(tag=core.tag, integrity=core.integrity),
        ),
    )
    snapshot_bytes = snapshot.model_dump_json().encode()
    graph = (
        DependencyGraph(schema_version=1, source_sha=snapshot.source_sha, runtime=runtime)
        .model_dump_json()
        .encode()
    )
    pin = StackPin(
        schema_version=1,
        source_sha=snapshot.source_sha,
        snapshot_sha256=hashlib.sha256(snapshot_bytes).hexdigest(),
    )
    return capture_predecessor(pin, snapshot_bytes, graph), inventories


@pytest.mark.parametrize("failure", ["core-bytes", "agent-bytes", "missing-archive", "missing-core-pin"])
def test_invalid_predecessor_never_switches(tmp_path: Path, failure: str) -> None:
    """Fail before switch when predecessor artifacts are missing, mixed or altered."""
    npm = shutil.which("npm")
    assert npm is not None
    predecessor, archives = predecessor_fixture(tmp_path / "old", "1.0.0")
    home = tmp_path / "home"
    home.mkdir()
    layout = install.Layout.from_env({}, home, None)
    if failure == "core-bytes":
        next(iter(archives["core"].values())).write_bytes(b"altered")
    elif failure == "agent-bytes":
        next(iter(archives["agent"].values())).write_bytes(b"altered")
    elif failure == "missing-archive":
        archives["agent"].clear()
    else:
        snapshot = json.loads(predecessor.snapshot)
        snapshot["stack"]["core"]["integrity"] = {"other.tgz": "0" * 64}
        snapshot["gates"]["core"]["integrity"] = {"other.tgz": "0" * 64}
        parsed = Stack.model_validate(snapshot["stack"])
        snapshot["stack_sha256"] = stack_bytes(parsed).sha256
        graph = json.loads(predecessor.graph)
        graph["runtime"]["stack_sha256"] = snapshot["stack_sha256"]
        snapshot_bytes = json.dumps(snapshot).encode()
        pin = predecessor.pin.model_copy(
            update={"snapshot_sha256": hashlib.sha256(snapshot_bytes).hexdigest()}
        )
        predecessor = capture_predecessor(pin, snapshot_bytes, json.dumps(graph).encode())
    with (
        AnchoredStore() as held,
        pytest.raises(
            (ValueError, install.InstallError),
            match=r"[Pp]redecessor|[Ss]tag|[Rr]untime|[Aa]rchive|[Ss]napshot",
        ),
    ):
        stage_predecessor(predecessor, archives, layout, layout.root / "staging/refused", npm, anchors=held)
    assert not layout.state.exists()
    assert not layout.journal.exists()
    assert not layout.agent_dir.exists()


def test_offline_predecessor_switch_upgrade_and_restore(tmp_path: Path) -> None:
    """Replay exact private inventories and restore the complete prior selection offline."""
    npm = shutil.which("npm")
    assert npm is not None
    original, old_archives = predecessor_fixture(tmp_path / "old", "1.0.0")
    candidate, new_archives = predecessor_fixture(tmp_path / "new", "2.0.0")
    home = tmp_path / "home"
    home.mkdir()
    layout = install.Layout.from_env({}, home, None)
    plan = install.Plan(install_core=True, install_packages=True)
    with AnchoredStore() as held:
        old = stage_predecessor(
            original, old_archives, layout, layout.root / "staging/old", npm, anchors=held
        )
        journal = install.Journal(layout, layout.backups / "old", anchors=held)
        install.switch(layout, old.verified, plan, old.agent, journal, staged_core=old.core)
        journal.commit()
        before = layout.state.read_bytes()
        upgrade = stage_predecessor(
            candidate, new_archives, layout, layout.root / "staging/new", npm, anchors=held
        )
        journal = install.Journal(layout, layout.backups / "new", anchors=held)
        install.switch(layout, upgrade.verified, plan, upgrade.agent, journal, staged_core=upgrade.core)
        journal.commit()
        assert json.loads(layout.state.read_text())["source_sha"] == candidate.pin.source_sha
    assert json.loads(before)["source_sha"] == original.pin.source_sha
    candidate_state = layout.state.read_bytes()

    def interrupt(step: str) -> None:
        if step == "state":
            raise RuntimeError("fixture interruption")

    with AnchoredStore() as held:
        interrupted = stage_predecessor(
            original, old_archives, layout, layout.root / "staging/interrupted", npm, anchors=held
        )
        journal = install.Journal(layout, layout.backups / "interrupted", anchors=held)
        with pytest.raises(RuntimeError, match="fixture interruption"):
            install.switch(
                layout,
                interrupted.verified,
                plan,
                interrupted.agent,
                journal,
                staged_core=interrupted.core,
                after_switch_step=interrupt,
            )
        assert install.rollback(layout, anchors=held)
    assert layout.state.read_bytes() == candidate_state
    package = layout.agent_dir / "npm/node_modules/@nredd/pi-preset/package.json"
    assert json.loads(package.read_text())["version"] == "2.0.0"
    with AnchoredStore() as held:
        restored = stage_predecessor(
            original, old_archives, layout, layout.root / "staging/restore", npm, anchors=held
        )
        journal = install.Journal(layout, layout.backups / "restore", anchors=held)
        install.switch(layout, restored.verified, plan, restored.agent, journal, staged_core=restored.core)
        journal.commit()
    assert json.loads(layout.state.read_text())["source_sha"] == original.pin.source_sha
    assert restored.verified.snapshot.stack_sha256 == json.loads(original.snapshot)["stack_sha256"]
    install.audit_runtime(restored.verified, "core", layout.core(restored.verified.stack.core.tag))
    install.audit_runtime(restored.verified, "agent", layout.agent_dir / "npm")
    package = layout.agent_dir / "npm/node_modules/@nredd/pi-preset/package.json"
    assert json.loads(package.read_text())["version"] == "1.0.0"
    assert (
        (
            layout.core(restored.verified.stack.core.tag)
            / "node_modules/@earendil-works/pi-coding-agent/index.js"
        )
        .read_text()
        .endswith("console.log('synthetic-core')\n")
    )
