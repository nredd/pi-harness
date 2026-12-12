"""Exercise the stock transaction with synthetic, independently pinned candidate inputs.

These local tests are not hosted platform receipts or evidence of upstream authentication.
"""

from __future__ import annotations

import json
import pickle
import subprocess
import sys
from dataclasses import dataclass, replace
from textwrap import dedent
from typing import TYPE_CHECKING, Any

import pytest
from pi_release import install, upstream_plan

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from pi_release.runtime_lock import NpmGraph
    from pi_release.stack_cli import StackPin

from tests.test_upstream_plan import (
    alternate_stock_inputs,
    make_stock_transaction_inputs,
    stage_and_switch_stock,
    stock_bytes,
)
from tests.test_upstream_transaction import recover_in_fresh_process


@dataclass(frozen=True)
class SyntheticCandidate:
    """Carry fixture snapshot bytes and the independently selected trusted pin.

    The fixture substitutes for authentication; it does not authenticate upstream artifacts.
    """

    snapshot: bytes
    pin: StackPin


@pytest.mark.parametrize("mismatch", ["pin", "snapshot", "graph", "installer"])
def test_candidate_rejects_mixed_selection_before_replay(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mismatch: str
) -> None:
    """Reject substituted candidate inputs without staging or changing the synthetic home."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    snapshot, pin = stock_bytes(document, "a")
    candidate = SyntheticCandidate(snapshot, pin)
    if mismatch == "pin":
        _, pin = stock_bytes(document, "b")
        candidate = SyntheticCandidate(snapshot, pin)
    elif mismatch == "snapshot":
        candidate = SyntheticCandidate(snapshot + b" ", pin)
    elif mismatch == "graph":
        kwargs["graphs"] = {
            platform: graphs | {"agent": graphs["agent"] + b" "}
            for platform, graphs in kwargs["graphs"].items()
        }
    else:
        kwargs["installer_sha"] = "c" * 40
    monkeypatch.setattr(
        upstream_plan, "stage_core_inventory", lambda *args, **kw: pytest.fail("replay started")
    )
    with pytest.raises(ValueError, match=r"snapshot bytes|graph bytes|installer identity"):
        stage_and_switch_stock(layout, candidate.snapshot, candidate.pin, kwargs, "rejected")
    assert not layout.state.exists()
    assert not layout.link.exists()
    assert not layout.journal.exists()


def test_stock_packages_only_linux_arm(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Install and repeat packages with the unsupported-platform journal, refusing full mode."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    layout = replace(layout, unsupported_platform=True)
    kwargs["layout"] = layout
    monkeypatch.setattr(upstream_plan.platform, "system", lambda: "Linux")
    monkeypatch.setattr(upstream_plan.platform, "machine", lambda: "aarch64")
    snapshot, pin = stock_bytes(document, "a")
    layout.bin_dir.mkdir(parents=True)
    layout.link.symlink_to(tmp_path / "external-pi")
    layout.agent_dir.mkdir(parents=True)
    settings = layout.agent_dir / "settings.json"
    settings.write_text('{"packages":["prior"]}')

    def run(name: str, packages_only: bool) -> bool:
        with install.locked(layout) as anchors:
            journal = install.Journal(layout, layout.backups / name, anchors=anchors, packages_only=True)
            return upstream_plan._transact_stock(
                snapshot,
                pin,
                staging=layout.root / "staging" / name,
                journal=journal,
                consent=lambda plan: None,
                post_check=lambda path: pytest.fail("core post-check"),
                packages_only=packages_only,
                **kwargs,
            )

    with pytest.raises(ValueError, match="layout"):
        run("full", False)
    assert run("first", True)
    assert not run("repeat", True)
    assert layout.link.readlink() == tmp_path / "external-pi"
    assert settings.read_text() == '{"packages":["prior"]}'
    assert json.loads(layout.state.read_text())["snapshot_sha256"] == pin.snapshot_sha256
    assert not (layout.root / "core").exists()


def test_stock_packages_only_refuses_managed_core(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Do not orphan a previous managed installation or alter it on refusal."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    layout = replace(layout, unsupported_platform=True)
    kwargs["layout"] = layout
    monkeypatch.setattr(upstream_plan.platform, "system", lambda: "Linux")
    monkeypatch.setattr(upstream_plan.platform, "machine", lambda: "aarch64")
    snapshot, pin = stock_bytes(document, "a")
    layout.root.mkdir(parents=True)
    state = b'{"mode":"stock","core":"prior","link":"prior"}'
    layout.state.write_bytes(state)
    with install.locked(layout) as anchors:
        journal = install.Journal(layout, layout.backups / "refused", anchors=anchors, packages_only=True)
        with pytest.raises(ValueError, match="managed core state"):
            upstream_plan._transact_stock(
                snapshot,
                pin,
                staging=layout.root / "staging/refused",
                journal=journal,
                consent=lambda plan: pytest.fail("consent"),
                post_check=lambda path: None,
                packages_only=True,
                **kwargs,
            )
    assert layout.state.read_bytes() == state
    assert not layout.journal.exists()


@pytest.mark.parametrize("case", ["malformed", "non-object", "core", "link", "directory", "core-link"])
def test_stock_packages_only_guard(tmp_path: Path, case: str) -> None:
    """Refuse ambiguous ownership and unmanaged links into the managed core store."""
    layout = install.Layout.from_env({}, tmp_path, None, unsupported_platform=True)
    layout.root.mkdir(parents=True)
    if case in {"malformed", "non-object", "core", "link"}:
        content = {
            "malformed": "not json",
            "non-object": "[]",
            "core": '{"mode":"stock-packages-only","core":"old"}',
            "link": '{"mode":"stock-packages-only","link":"old"}',
        }
        layout.state.write_text(content[case])
    elif case == "directory":
        (layout.root / "core").mkdir()
        (layout.root / "core" / "old").touch()
    else:
        layout.bin_dir.mkdir(parents=True)
        layout.link.symlink_to(layout.root / "core/old/bin/pi")
    with pytest.raises(ValueError, match="managed core"):
        upstream_plan._stock_packages_guard(layout)


@pytest.mark.parametrize(
    "case",
    [
        "wrong-journal",
        "repair",
        "extra-tree",
        "consent",
        "occupied",
        "occupied-after",
        "stage",
        "post",
        "pre",
    ],
)
def test_stock_packages_only_failure_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """Do not accept changed targets or failed audits, and repair package drift."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    layout = replace(layout, unsupported_platform=True)
    kwargs["layout"] = layout
    monkeypatch.setattr(upstream_plan.platform, "system", lambda: "Linux")
    monkeypatch.setattr(upstream_plan.platform, "machine", lambda: "aarch64")
    snapshot, pin = stock_bytes(document, "a")

    def run(name: str, consent: Callable[[install.Plan], None] = lambda plan: None) -> bool:
        with install.locked(layout) as anchors:
            journal = install.Journal(
                layout, layout.backups / name, anchors=anchors, packages_only=case != "wrong-journal"
            )
            return upstream_plan._transact_stock(
                snapshot,
                pin,
                staging=layout.root / "staging" / name,
                journal=journal,
                consent=consent,
                post_check=lambda path: None,
                packages_only=True,
                **kwargs,
            )

    if case in {"repair", "extra-tree", "post"}:
        assert run("first")
        if case == "extra-tree":
            (layout.agent_dir / "git").mkdir()
        else:
            (layout.agent_dir / "npm/node_modules/@earendil-works/pi-coding-agent/index.js").write_text("bad")
        if case != "post":
            assert run("repair")
            return
        original = upstream_plan.audit_install

        def fail_installed(graph: NpmGraph, root: Path, archives: dict[str, Path]) -> None:
            if root == layout.agent_dir / "npm":
                raise ValueError("post audit")
            original(graph, root, archives)

        monkeypatch.setattr(upstream_plan, "audit_install", fail_installed)
    if case == "occupied":
        staging = layout.root / "staging/test"
        staging.mkdir(parents=True)
        (staging / "occupied").touch()
    if case == "stage":
        original_install = upstream_plan.install_graph

        def mutate(*args: Any, **kwargs: Any) -> None:
            original_install(*args, **kwargs)
            layout.state.write_text("changed")

        monkeypatch.setattr(upstream_plan, "install_graph", mutate)

    if case == "pre":

        def fail_before_switch(*args: Any, **kwargs: Any) -> None:
            raise ValueError("pre switch")

        monkeypatch.setattr(install, "_switch_placement", fail_before_switch)

    def approve(plan: install.Plan) -> None:
        if case == "consent":
            layout.state.write_text("changed")
        if case == "occupied-after":
            staging = layout.root / "staging/test"
            staging.mkdir(parents=True)
            (staging / "occupied").touch()

    with pytest.raises(ValueError, match=r"journal|changed|empty|post audit|pre switch"):
        run("test", approve)
    assert not layout.journal.exists()


@pytest.mark.parametrize("stop", ["package:npm", "state"])
def test_stock_packages_only_recovers(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stop: str) -> None:
    """Restore prior package bytes after a process exits at either durable checkpoint."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    layout = replace(layout, unsupported_platform=True)
    kwargs["layout"] = layout
    monkeypatch.setattr(upstream_plan.platform, "system", lambda: "Linux")
    monkeypatch.setattr(upstream_plan.platform, "machine", lambda: "aarch64")
    snapshot, pin = stock_bytes(document, "a")
    with install.locked(layout) as anchors:
        journal = install.Journal(layout, layout.backups / "first", anchors=anchors, packages_only=True)
        assert upstream_plan._transact_stock(
            snapshot,
            pin,
            staging=layout.root / "staging/first",
            journal=journal,
            consent=lambda plan: None,
            post_check=lambda path: None,
            packages_only=True,
            **kwargs,
        )
    previous = layout.state.read_bytes()
    alternate, alternate_kwargs = alternate_stock_inputs(document, kwargs, tmp_path)
    snapshot, pin = stock_bytes(alternate, "b")
    script = dedent("""\
        import os, pickle, sys
        from pi_release import install, upstream_plan
        layout, snapshot, pin, kwargs, stop = pickle.load(sys.stdin.buffer)
        upstream_plan.verify_npm_attestation = lambda *args: None
        upstream_plan.platform.system = lambda: 'Linux'
        upstream_plan.platform.machine = lambda: 'aarch64'
        with install.locked(layout) as anchors:
            journal = install.Journal(layout, layout.backups / 'crash', anchors=anchors, packages_only=True)
            upstream_plan._transact_stock(snapshot, pin, staging=layout.root / 'staging/crash',
                journal=journal, consent=lambda plan: None, post_check=lambda path: None,
                packages_only=True, after_switch_step=lambda step: os._exit(77) if step == stop else None,
                **kwargs)
        os._exit(78)
    """)
    result = subprocess.run(
        [sys.executable, "-c", script],
        input=pickle.dumps((layout, snapshot, pin, alternate_kwargs, stop)),
        capture_output=True,
        check=False,
        timeout=60,
    )
    assert result.returncode == 77, result.stderr.decode()
    assert layout.journal.exists()
    with install.locked(layout) as anchors:
        assert install.rollback(layout, anchors=anchors)
    assert not layout.journal.exists()
    assert layout.state.read_bytes() == previous
    assert (
        layout.agent_dir / "npm/node_modules/@earendil-works/pi-coding-agent/index.js"
    ).read_bytes() == b"// inert\n"


def test_candidate_transaction_recovers_previous_selection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Install, repeat and recover an interrupted upgrade using the durable journal."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    snapshot, pin = stock_bytes(document, "a")
    original = SyntheticCandidate(snapshot, pin)
    new_document, new_kwargs = alternate_stock_inputs(document, kwargs, tmp_path)
    snapshot, pin = stock_bytes(new_document, "b")
    candidate = SyntheticCandidate(snapshot, pin)
    assert stage_and_switch_stock(layout, original.snapshot, original.pin, kwargs, "first")
    assert not stage_and_switch_stock(layout, original.snapshot, original.pin, kwargs, "repeat")
    previous_state = layout.state.read_bytes()
    previous_link = layout.link.readlink()
    payload = pickle.dumps((layout, candidate.snapshot, candidate.pin, new_kwargs))
    script = dedent("""\
        import os, pickle, sys
        from pi_release import install, upstream_plan
        layout, snapshot, pin, kwargs = pickle.load(sys.stdin.buffer)
        upstream_plan.verify_npm_attestation = lambda *args: None
        with install.locked(layout) as held:
            journal = install.Journal(layout, layout.backups / 'crash', anchors=held)
            upstream_plan._transact_stock(snapshot, pin, staging=layout.root / 'staging/crash',
                journal=journal, consent=lambda plan: None, post_check=lambda path: None,
                after_switch_step=lambda step: os._exit(77) if step == 'state' else None, **kwargs)
        os._exit(78)
    """)
    result = subprocess.run(
        [sys.executable, "-c", script], input=payload, capture_output=True, check=False, timeout=60
    )
    assert result.returncode == 77, result.stderr.decode()
    assert layout.journal.exists()
    recover_in_fresh_process(tmp_path)
    assert not layout.journal.exists()
    assert layout.state.read_bytes() == previous_state
    assert layout.link.readlink() == previous_link
    assert json.loads(layout.state.read_text())["snapshot_sha256"] == original.pin.snapshot_sha256
    assert stage_and_switch_stock(layout, candidate.snapshot, candidate.pin, new_kwargs, "upgrade")
    assert json.loads(layout.state.read_text())["snapshot_sha256"] == candidate.pin.snapshot_sha256
