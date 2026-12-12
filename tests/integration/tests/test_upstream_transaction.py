"""Offline synthetic predecessor replay and journaled restoration.

No package in these fixtures represents a published or qualified runtime.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import pickle
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path
from textwrap import dedent

import pytest
from pi_release import install
from pi_release.install_paths import AnchoredStore
from pi_release.promotion import CoreEvidence, GateEvidence, StackSnapshot, stack_bytes
from pi_release.release import release_asset_url, release_package_urls
from pi_release.runtime_lock import DependencyGraph, NpmGraph, RuntimeLocks, root_manifest, sri
from pi_release.stack import Stack
from pi_release.stack_cli import StackPin
from pi_release.upstream_predecessor import (
    Predecessor,
    PreparedPredecessor,
    capture_predecessor,
    stage_predecessor,
    verify_snapshot_pinned_assets,
)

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
    archive(
        core_archive, "@earendil-works/pi-coding-agent", "1.0.0", f"synthetic-core-{version}", executable=True
    )
    archive(agent_archive, "@nredd/pi-preset", version, f"synthetic-{version}")
    original = Stack.model_validate_json((ROOT / "release/stacks/personal.json").read_bytes())
    tag = f"v1.0.0-nredd.{1 if version == '1.0.0' else 2}"
    urls = release_package_urls(tag)
    core_asset = urls["pi-coding-agent"].rsplit("/", 1)[-1]
    tui_asset = urls["pi-tui"].rsplit("/", 1)[-1]
    core = original.core.model_copy(
        update={
            "tag": tag,
            "integrity": {
                core_asset: hashlib.sha256(core_archive.read_bytes()).hexdigest(),
                tui_asset: "0" * 64,
            },
        }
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


@pytest.mark.parametrize("kind", ["core", "agent"])
def test_snapshot_pinned_nonroot_archive_is_not_replaced_by_graph_sri(
    tmp_path: Path, kind: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Refuse graph-matching bytes that differ from a separately pinned release asset."""
    predecessor, archives = predecessor_fixture(tmp_path / "old", "1.0.0")
    snapshot = StackSnapshot.model_validate_json(predecessor.snapshot)
    graph = DependencyGraph.model_validate_json(predecessor.graph)
    graphs = next(iter(graph.runtime.platforms.values()))
    name = "pi-tui.tgz"
    alternate = tmp_path / "alternate.tgz"
    archive(alternate, "@earendil-works/pi-tui", "1.0.0", "different")
    integrity = snapshot.stack.core.integrity | {name: "0" * 64}
    stack = snapshot.stack.model_copy(
        update={"core": snapshot.stack.core.model_copy(update={"integrity": integrity})}
    )
    key = "node_modules/@earendil-works/pi-tui"
    lock = graphs[kind].lock
    lock["packages"][key] = {
        "version": "1.0.0",
        "resolved": release_asset_url(stack.core.tag, name),
        "integrity": sri(alternate.read_bytes()),
    }
    archives[kind][key] = alternate
    with pytest.raises(ValueError, match="differs from snapshot"):
        verify_snapshot_pinned_assets(stack, graphs, archives)
    stack.core.integrity[name] = hashlib.sha256(alternate.read_bytes()).hexdigest()
    verify_snapshot_pinned_assets(stack, graphs, archives)
    canonical = release_asset_url(stack.core.tag, name)
    archives[kind][key] = tmp_path  # URL rejection must win even with a nonregular retained path.
    for equivalent in (
        canonical.replace("github.com", "github.com:443"),
        canonical.replace("github.com", "GitHub.com"),
        canonical.replace("https:", "HTTPS:"),
        canonical.replace(name, f"./{name}"),
        canonical.replace(name, "%70i-tui.tgz"),
        canonical + "?",
    ):
        lock["packages"][key]["resolved"] = equivalent
        with monkeypatch.context() as guard:
            guard.setattr(hashlib, "file_digest", lambda *_: pytest.fail("hashed before URL validation"))
            with pytest.raises(ValueError, match="Noncanonical"):
                verify_snapshot_pinned_assets(stack, graphs, archives)
    lock["packages"][key]["resolved"] = canonical
    archives[kind][key] = alternate
    del stack.core.integrity[name]
    verify_snapshot_pinned_assets(stack, graphs, archives)
    stack.core.integrity["%70i-tui.tgz"] = "0" * 64
    with pytest.raises(ValueError, match="Noncanonical predecessor snapshot asset filename"):
        verify_snapshot_pinned_assets(stack, graphs, archives)


@pytest.mark.parametrize("flag", ["true", 1, None])
def test_predecessor_graph_rejects_non_boolean_in_bundle(tmp_path: Path, flag: object) -> None:
    """Refuse a retained graph whose otherwise valid entry carries a non-boolean flag."""
    predecessor, _ = predecessor_fixture(tmp_path / "old", "1.0.0")
    graph = json.loads(predecessor.graph)
    for graphs in graph["runtime"]["platforms"].values():
        graphs["agent"]["lock"]["packages"]["node_modules/@nredd/pi-preset"]["inBundle"] = flag
    with pytest.raises(ValueError, match="non-boolean `inBundle`"):
        capture_predecessor(predecessor.pin, predecessor.snapshot, json.dumps(graph).encode())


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


def test_missing_tui_pin_rejected_before_replay(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Reject a captured predecessor missing an installed asset pin before replay."""
    predecessor, archives = predecessor_fixture(tmp_path / "old", "1.0.0")
    snapshot = json.loads(predecessor.snapshot)
    tui = release_package_urls(snapshot["stack"]["core"]["tag"])["pi-tui"].rsplit("/", 1)[-1]
    del snapshot["stack"]["core"]["integrity"][tui]
    del snapshot["gates"]["core"]["integrity"][tui]
    snapshot["stack_sha256"] = stack_bytes(Stack.model_validate(snapshot["stack"])).sha256
    graph = json.loads(predecessor.graph)
    graph["runtime"]["stack_sha256"] = snapshot["stack_sha256"]
    snapshot_bytes = json.dumps(snapshot).encode()
    pin = predecessor.pin.model_copy(update={"snapshot_sha256": hashlib.sha256(snapshot_bytes).hexdigest()})
    predecessor = capture_predecessor(pin, snapshot_bytes, json.dumps(graph).encode())
    layout = install.Layout.from_env({}, tmp_path, None)
    monkeypatch.setattr(install, "stage", lambda *args, **kwargs: pytest.fail("started replay"))
    with (
        AnchoredStore() as held,
        pytest.raises(ValueError, match=r"no integrity for installed asset.*pi-tui"),
    ):
        stage_predecessor(predecessor, archives, layout, layout.root / "refused", "/unused/npm", anchors=held)


def test_owned_sri_must_agree_before_replay(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Reject graph-matching agent bytes that disagree with snapshot-owned provenance."""
    predecessor, archives = predecessor_fixture(tmp_path / "old", "1.0.0")
    snapshot = json.loads(predecessor.snapshot)
    snapshot["gates"]["owned_packages"][0]["integrity"] = sri(b"different snapshot-owned archive")
    snapshot_bytes = json.dumps(snapshot).encode()
    pin = predecessor.pin.model_copy(update={"snapshot_sha256": hashlib.sha256(snapshot_bytes).hexdigest()})
    predecessor = capture_predecessor(pin, snapshot_bytes, predecessor.graph)
    layout = install.Layout.from_env({}, tmp_path, None)
    monkeypatch.setattr(install, "stage", lambda *args, **kwargs: pytest.fail("started replay"))
    with AnchoredStore() as held, pytest.raises(ValueError, match="differs from owned provenance"):
        stage_predecessor(predecessor, archives, layout, layout.root / "refused", "/unused/npm", anchors=held)


def test_relative_archives_replay_from_absolute_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Replay from a different npm cwd using the same files the caller verified."""
    npm = shutil.which("npm")
    assert npm is not None
    predecessor, archives = predecessor_fixture(tmp_path / "old", "1.0.0")
    relative = {
        kind: {key: Path("..") / path.relative_to(tmp_path) for key, path in inventory.items()}
        for kind, inventory in archives.items()
    }
    cwd = tmp_path / "caller"
    cwd.mkdir()
    monkeypatch.chdir(cwd)
    layout = install.Layout.from_env({}, tmp_path, None)
    with install.locked(layout) as held:
        staged = stage_predecessor(predecessor, relative, layout, layout.root / "stage", npm, anchors=held)
    assert staged.verified.archives == archives
    install.audit_runtime(staged.verified, "core", staged.core)
    install.audit_runtime(staged.verified, "agent", staged.agent / "npm")


@pytest.mark.parametrize("kind", ["core", "agent"])
@pytest.mark.parametrize("special", ["fifo", "directory"])
def test_predecessor_rejects_nonregular_archive(
    tmp_path: Path, kind: str, special: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reject real special files before hashing or creating offline staging paths."""
    npm = shutil.which("npm")
    assert npm is not None
    predecessor, archives = predecessor_fixture(tmp_path / "old", "1.0.0")
    path = next(iter(archives[kind].values()))
    path.unlink()
    if special == "fifo":
        os.mkfifo(path)
    else:
        path.mkdir()
    if kind == "agent":
        next(iter(archives["core"].values())).write_bytes(b"core bytes that must not be hashed")
    home = tmp_path / "home"
    home.mkdir()
    layout = install.Layout.from_env({}, home, None)
    staging = layout.root / "staging/refused"
    message = f"Expected regular predecessor archive for '{kind}': '{path}'"
    if special == "fifo":
        assert rejected_fifo(predecessor, archives, layout, staging, npm, home=home) == message
    else:
        monkeypatch.setattr(hashlib, "file_digest", lambda *_: pytest.fail("hashed before type validation"))
        with (
            install.locked(layout) as held,
            pytest.raises(ValueError, match="Expected regular predecessor archive") as error,
        ):
            stage_predecessor(predecessor, archives, layout, staging, npm, anchors=held)
        assert str(error.value) == message
    assert not staging.exists()
    assert not layout.state.exists()
    assert not layout.journal.exists()


def rejected_fifo(
    predecessor: Predecessor,
    archives: dict[str, dict[str, Path]],
    layout: install.Layout,
    staging: Path,
    npm: str,
    *,
    home: Path,
) -> str:
    """Report a real FIFO rejection from a child killed on timeout if hashing stalls."""
    script = dedent(
        """\
        import pickle, sys
        from pi_release import install
        from pi_release.upstream_predecessor import stage_predecessor
        predecessor, archives, layout, staging, npm = pickle.load(sys.stdin.buffer)
        with install.locked(layout) as held:
            try:
                stage_predecessor(predecessor, archives, layout, staging, npm, anchors=held)
            except ValueError as error:
                print(error)
            else:
                sys.exit('Nonregular archive was accepted')
        """
    )
    result = subprocess.check_output(
        [sys.executable, "-c", script],
        input=pickle.dumps((predecessor, archives, layout, staging, npm)),
        env={"PATH": os.environ["PATH"], "HOME": str(home), "PYTHONPATH": str(ROOT / "release")},
        timeout=10,
    )
    return result.decode().strip()


def assert_launcher(layout: install.Layout, tag: str, version: str) -> None:
    """Check the managed link's exact target and run the synthetic Pi behind it."""
    prefix = layout.core(tag)
    assert layout.link.readlink() == prefix / "bin" / "pi"
    assert layout.link.resolve(strict=True) == (
        prefix / "node_modules/@earendil-works/pi-coding-agent/index.js"
    )
    result = subprocess.check_output(
        [str(layout.link)],
        env={"PATH": os.environ["PATH"]},
        timeout=10,
        text=True,
    )
    assert result == f"synthetic-core-{version}\n"


def recover_in_fresh_process(home: Path) -> None:
    """Recover using only the fixture home and the durable journal on disk."""
    recovery = dedent(
        """\
        from pathlib import Path
        from pi_release import install
        layout = install.Layout.from_env({}, Path.home(), None)
        with install.locked(layout) as held:
            assert install.rollback(layout, anchors=held)
        """
    )
    subprocess.run(
        [sys.executable, "-c", recovery],
        stdin=subprocess.DEVNULL,
        env={"PATH": os.environ["PATH"], "HOME": str(home), "PYTHONPATH": str(ROOT / "release")},
        timeout=30,
        check=True,
    )


def interrupt_switch(
    layout: install.Layout, home: Path, staged: PreparedPredecessor, plan: install.Plan, stop: str
) -> None:
    """Exit at a durable switch checkpoint without unwinding the installer."""
    script = dedent(
        """\
        import os, pickle, sys
        from pi_release import install
        layout, verified, plan, agent, core, stop = pickle.load(sys.stdin.buffer)
        with install.locked(layout) as held:
            journal = install.Journal(layout, layout.backups / 'interrupted', anchors=held)
            install.switch(layout, verified, plan, agent, journal, staged_core=core,
                           after_switch_step=lambda step: os._exit(77) if step == stop else None)
        os._exit(78)
        """
    )
    result = subprocess.run(
        [sys.executable, "-c", script],
        input=pickle.dumps((layout, staged.verified, plan, staged.agent, staged.core, stop)),
        env={"PATH": os.environ["PATH"], "HOME": str(home), "PYTHONPATH": str(ROOT / "release")},
        timeout=30,
        check=False,
    )
    assert result.returncode == 77


def assert_interrupted_selection(
    layout: install.Layout, interrupted: PreparedPredecessor, candidate_state: bytes, stop: str
) -> None:
    """Prove the journal is live and both replacements occurred at the expected steps."""
    assert layout.journal.is_file()
    install.audit_runtime(interrupted.verified, "agent", layout.agent_dir / "npm")
    state = layout.state.read_bytes()
    if stop == "package:npm":
        assert state == candidate_state
    else:
        assert state != candidate_state
        installed = json.loads(state)
        assert installed["source_sha"] == interrupted.verified.snapshot.source_sha
        assert installed["stack_sha256"] == interrupted.verified.snapshot.stack_sha256


def interrupt_and_recover(
    layout: install.Layout,
    home: Path,
    interrupted: PreparedPredecessor,
    plan: install.Plan,
    stop: str,
    *,
    candidate_state: bytes,
    candidate_tag: str,
) -> None:
    """Prove replacement of the old core prefix and its recovery from the journal."""
    tag = interrupted.verified.stack.core.tag
    prefix = layout.core(tag)
    previous, staged = prefix.stat(), interrupted.core.stat()
    assert not os.path.samestat(previous, staged)
    interrupt_switch(layout, home, interrupted, plan, stop)
    assert os.path.samestat(prefix.stat(), staged)
    assert_interrupted_selection(layout, interrupted, candidate_state, stop)
    assert layout.link.readlink() == layout.core(tag if stop == "state" else candidate_tag) / "bin" / "pi"
    if stop == "state":
        assert_launcher(layout, tag, "1.0.0")
    recover_in_fresh_process(home)
    assert os.path.samestat(prefix.stat(), previous)
    install.audit_runtime(interrupted.verified, "core", prefix)


@pytest.mark.parametrize("stop", ["package:npm", "state"])
def test_offline_predecessor_switch_upgrade_and_restore(tmp_path: Path, stop: str) -> None:
    """Replay exact private inventories and restore the complete prior selection offline."""
    npm = shutil.which("npm")
    assert npm is not None
    original, old_archives = predecessor_fixture(tmp_path / "old", "1.0.0")
    candidate, new_archives = predecessor_fixture(tmp_path / "new", "2.0.0")
    home = tmp_path / "home"
    home.mkdir()
    layout = install.Layout.from_env({}, home, None)
    old_tag = StackSnapshot.model_validate_json(original.snapshot).stack.core.tag
    new_tag = StackSnapshot.model_validate_json(candidate.snapshot).stack.core.tag
    old_plan, new_plan = (
        install.Plan(install_core=True, install_packages=True, link=str(layout.core(tag) / "bin" / "pi"))
        for tag in (old_tag, new_tag)
    )
    with install.locked(layout) as held:
        old = stage_predecessor(
            original, old_archives, layout, layout.root / "staging/old", npm, anchors=held
        )
        journal = install.Journal(layout, layout.backups / "old", anchors=held)
        install.switch(layout, old.verified, old_plan, old.agent, journal, staged_core=old.core)
        journal.commit()
        assert_launcher(layout, old_tag, "1.0.0")
        before = layout.state.read_bytes()
        upgrade = stage_predecessor(
            candidate, new_archives, layout, layout.root / "staging/new", npm, anchors=held
        )
        journal = install.Journal(layout, layout.backups / "new", anchors=held)
        install.switch(layout, upgrade.verified, new_plan, upgrade.agent, journal, staged_core=upgrade.core)
        journal.commit()
        assert_launcher(layout, new_tag, "2.0.0")
        candidate_state = layout.state.read_bytes()
    assert (json.loads(before)["source_sha"], json.loads(candidate_state)["source_sha"]) == (
        original.pin.source_sha,
        candidate.pin.source_sha,
    )

    with install.locked(layout) as held:
        interrupted = stage_predecessor(
            original, old_archives, layout, layout.root / "staging/interrupted", npm, anchors=held
        )
    interrupt_and_recover(
        layout, home, interrupted, old_plan, stop, candidate_state=candidate_state, candidate_tag=new_tag
    )
    assert not layout.journal.exists()
    assert layout.state.read_bytes() == candidate_state
    install.audit_runtime(upgrade.verified, "core", layout.core(upgrade.verified.stack.core.tag))
    install.audit_runtime(upgrade.verified, "agent", layout.agent_dir / "npm")
    package = layout.agent_dir / "npm/node_modules/@nredd/pi-preset/package.json"
    assert json.loads(package.read_text())["version"] == "2.0.0"
    assert_launcher(layout, upgrade.verified.stack.core.tag, "2.0.0")
    with install.locked(layout) as held:
        restored = stage_predecessor(
            original, old_archives, layout, layout.root / "staging/restore", npm, anchors=held
        )
        journal = install.Journal(layout, layout.backups / "restore", anchors=held)
        install.switch(
            layout, restored.verified, old_plan, restored.agent, journal, staged_core=restored.core
        )
        journal.commit()
    assert json.loads(layout.state.read_text())["source_sha"] == original.pin.source_sha
    assert restored.verified.snapshot.stack_sha256 == json.loads(original.snapshot)["stack_sha256"]
    install.audit_runtime(restored.verified, "core", layout.core(restored.verified.stack.core.tag))
    install.audit_runtime(restored.verified, "agent", layout.agent_dir / "npm")
    package = layout.agent_dir / "npm/node_modules/@nredd/pi-preset/package.json"
    assert json.loads(package.read_text())["version"] == "1.0.0"
    assert_launcher(layout, restored.verified.stack.core.tag, "1.0.0")
