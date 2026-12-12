"""Test complete predecessor identity without publishing or resolving inputs."""

from __future__ import annotations

import hashlib
from dataclasses import replace
from pathlib import Path

import pytest
from pi_release import install, upstream_predecessor
from pi_release.promotion import CoreEvidence, GateEvidence, StackSnapshot, stack_bytes
from pi_release.runtime_lock import DependencyGraph, RuntimeLocks
from pi_release.stack import Stack
from pi_release.stack_cli import StackPin
from pi_release.upstream_predecessor import capture_predecessor, stage_predecessor

ROOT = Path(__file__).resolve().parents[3]


def fixture() -> tuple[StackPin, bytes, bytes]:
    """Build an internally consistent snapshot and full source graph."""
    stack = Stack.model_validate_json((ROOT / "release/stacks/personal.json").read_bytes())
    runtime = RuntimeLocks.model_validate_json((ROOT / "release/stacks/runtime-locks.json").read_bytes())
    name = "@nredd/pi-preset"
    preset = next(iter(runtime.platforms.values()))["agent"].lock["packages"][f"node_modules/{name}"]
    snapshot = StackSnapshot(
        schema_version=1,
        source_sha="a" * 40,
        stack_sha256=stack_bytes(stack).sha256,
        stack=stack,
        gates=GateEvidence(
            required_checks=["fixture"],
            stack_run_ids=[1],
            owned_packages=[{"package": f"{name}@{preset['version']}", "integrity": preset["integrity"]}],
            core=CoreEvidence(tag=stack.core.tag, integrity=stack.core.integrity),
        ),
    )
    snapshot_bytes = snapshot.model_dump_json().encode()
    graph_bytes = (
        DependencyGraph(schema_version=1, source_sha=snapshot.source_sha, runtime=runtime)
        .model_dump_json()
        .encode()
    )
    pin = StackPin(
        schema_version=1,
        source_sha=snapshot.source_sha,
        snapshot_sha256=hashlib.sha256(snapshot_bytes).hexdigest(),
    )
    return pin, snapshot_bytes, graph_bytes


def test_capture_preserves_pin_snapshot_and_all_graph_bytes() -> None:
    """Capture exact bytes, not just version names or a newly resolved graph."""
    pin, snapshot, graph = fixture()
    result = capture_predecessor(pin, snapshot, graph)
    assert result.pin == pin
    assert set(pin.model_dump()) == {"schema_version", "source_sha", "snapshot_sha256"}
    assert result.snapshot == snapshot
    assert result.graph == graph
    assert result.graph_sha256 == hashlib.sha256(graph).hexdigest()
    changed = capture_predecessor(pin, snapshot, graph + b" ")
    assert changed.graph_sha256 != result.graph_sha256
    assert changed.graph != result.graph


def test_stage_predecessor_passes_original_selection_and_complete_archives(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Stage both roots from the captured graph, without resolver or pin reconstruction."""
    pin, snapshot, graph = fixture()
    predecessor = capture_predecessor(pin, snapshot, graph)
    graph_model = DependencyGraph.model_validate_json(graph)
    graphs = next(iter(graph_model.runtime.platforms.values()))
    monkeypatch.setattr(upstream_predecessor, "selected_graphs", lambda runtime: graphs)
    archives = {
        kind: {
            key: tmp_path / kind / str(index)
            for index, (key, entry) in enumerate(item.lock["packages"].items())
            if key and not entry.get("inBundle")
        }
        for kind, item in graphs.items()
    }
    calls: list[tuple[install.Plan, object]] = []

    def stage(
        layout: object, verified: install.Verified, plan: install.Plan, staging: Path, **kwargs: object
    ) -> Path:
        calls.append((plan, kwargs["tools"]))
        return staging / "agent"

    monkeypatch.setattr(install, "stage", stage)
    monkeypatch.setattr(upstream_predecessor, "verify_snapshot_pinned_assets", lambda *args: archives)
    layout = install.Layout.from_env({}, tmp_path, None)
    with install.AnchoredStore() as anchors:
        prepared = stage_predecessor(
            predecessor, archives, layout, tmp_path / "stage", "/trusted/npm", anchors=anchors
        )
    assert prepared.verified.snapshot.source_sha == pin.source_sha
    assert prepared.verified.archives == archives
    assert prepared.core == tmp_path / "stage/core"
    assert prepared.agent == tmp_path / "stage/agent"
    assert calls[0][0].install_core
    assert calls[0][0].install_packages
    assert calls[0][1] == {"npm": "/trusted/npm"}


@pytest.mark.parametrize("case", ["graph_digest", "missing_kind", "missing_entry", "no_agent"])
def test_stage_predecessor_refuses_incomplete_input(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """Never stage a mixed capture, missing inventory or absent staged agent."""
    pin, snapshot, graph = fixture()
    predecessor = capture_predecessor(pin, snapshot, graph)
    graphs = next(iter(DependencyGraph.model_validate_json(graph).runtime.platforms.values()))
    monkeypatch.setattr(upstream_predecessor, "selected_graphs", lambda runtime: graphs)
    archives = {
        kind: {
            key: tmp_path / "archive"
            for key, entry in item.lock["packages"].items()
            if key and not entry.get("inBundle")
        }
        for kind, item in graphs.items()
    }
    monkeypatch.setattr(upstream_predecessor, "verify_snapshot_pinned_assets", lambda *args: archives)
    monkeypatch.setattr(install, "stage", lambda *args, **kwargs: None)
    if case == "graph_digest":
        predecessor = replace(predecessor, graph_sha256="0" * 64)
    elif case == "missing_kind":
        del archives["core"]
    elif case == "missing_entry":
        archives["agent"].clear()
    layout = install.Layout.from_env({}, tmp_path, None)
    with install.AnchoredStore() as anchors, pytest.raises(ValueError, match="Predecessor"):
        stage_predecessor(predecessor, archives, layout, tmp_path / "stage", "/trusted/npm", anchors=anchors)


@pytest.mark.parametrize("case", ["snapshot", "pin_source", "graph_source", "graph_stack"])
def test_capture_rejects_mixed_predecessors(case: str) -> None:
    """Reject altered snapshot bytes and graph or pin identity from another candidate."""
    pin, snapshot, graph = fixture()
    if case == "snapshot":
        snapshot += b" "
    elif case == "pin_source":
        pin = pin.model_copy(update={"source_sha": "b" * 40})
    elif case == "graph_source":
        graph = graph.replace(b'"source_sha":"' + b"a" * 40, b'"source_sha":"' + b"b" * 40)
    else:
        original = DependencyGraph.model_validate_json(graph)
        graph = graph.replace(original.runtime.stack_sha256.encode(), b"0" * 64)
    with pytest.raises(ValueError, match=r"[Pp]redecessor|[Ss]napshot|[Ss]ource|Runtime"):
        capture_predecessor(pin, snapshot, graph)
