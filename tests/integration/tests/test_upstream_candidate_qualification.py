"""Exercise the stock transaction with synthetic, independently pinned candidate inputs.

These local tests are not hosted platform receipts or evidence of upstream authentication.
"""

from __future__ import annotations

import json
import os
import pickle
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from textwrap import dedent
from typing import TYPE_CHECKING, Any

import pytest
from pi_release import install, upstream_plan

if TYPE_CHECKING:
    from collections.abc import Callable

    from pi_release.runtime_lock import NpmGraph

from tests.test_upstream_plan import (
    alternate_stock_inputs,
    make_stock_transaction_inputs,
    stage_and_switch_stock,
    stock_bytes,
)


@pytest.mark.parametrize("mismatch", ["pin", "snapshot", "graph", "installer"])
def test_candidate_rejects_mixed_selection_before_replay(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mismatch: str
) -> None:
    """Reject substituted candidate inputs without staging or changing the synthetic home."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    snapshot, pin = stock_bytes(document, "a")
    if mismatch == "pin":
        _, pin = stock_bytes(document, "b")
    elif mismatch == "snapshot":
        snapshot += b" "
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
        stage_and_switch_stock(layout, snapshot, pin, kwargs, "rejected")
    assert not layout.state.exists()
    assert not layout.link.exists()
    assert not layout.journal.exists()


@pytest.mark.parametrize("packages_only", [False, True])
def test_stock_rejects_mutated_consent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, packages_only: bool
) -> None:
    """Refuse an altered preview before staging in either transaction mode."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    snapshot, pin = stock_bytes(document, "a")

    def mutate(plan: install.Plan) -> None:
        plan.settings = {"packages": ["unapproved"]}

    with install.locked(layout) as anchors:
        journal = install.Journal(
            layout, layout.backups / "test", anchors=anchors, packages_only=packages_only
        )
        with pytest.raises(ValueError, match="consent changed"):
            upstream_plan._transact_stock(
                snapshot,
                pin,
                staging=layout.root / "staging/test",
                journal=journal,
                consent=mutate,
                post_check=lambda path: None,
                packages_only=packages_only,
                **kwargs,
            )
    assert not (layout.root / "staging/test").exists()
    assert not layout.journal.exists()
    assert not (layout.agent_dir / "settings.json").exists()


@pytest.mark.parametrize(
    "case",
    [
        "namespace",
        "journal-path",
        "agent-under-root",
        "root-under-agent",
        "launcher",
        "target",
        "indirect-npm",
        "indirect-git",
        "alias-npm",
        "alias-git",
        "missing-alias",
        "missing-relative",
    ],
)
def test_stock_rejects_unsafe_layout_before_staging(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """Reject incorrect namespaces and unsafe missing or existing paths before staging."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    if case == "namespace":
        monkeypatch.setattr(upstream_plan.platform, "system", lambda: "Linux")
        monkeypatch.setattr(upstream_plan.platform, "machine", lambda: "aarch64")
    elif case == "agent-under-root":
        layout = replace(layout, agent_dir=layout.root / "core/missing")
    elif case == "root-under-agent":
        layout = replace(layout, agent_dir=layout.root.parent)
    elif case == "launcher":
        layout = replace(layout, bin_dir=layout.agent_dir / "npm/bin")
    elif case == "target":
        layout.bin_dir.mkdir(parents=True)
        layout.link.symlink_to(layout.agent_dir / "npm/bin/pi")
    elif case in {"missing-alias", "missing-relative"}:
        layout.agent_dir.mkdir(parents=True)
        layout.bin_dir.mkdir(parents=True)
        target = layout.agent_dir / "NPM/bin/pi"
        layout.link.symlink_to(
            os.path.relpath(target, layout.bin_dir) if case == "missing-relative" else target
        )
    elif case.startswith(("indirect-", "alias-")):
        tree = layout.agent_dir / case.split("-", 1)[1]
        tree.mkdir(parents=True)
        (tree / "forward").symlink_to(tmp_path / "external-pi")
        layout.bin_dir.mkdir(parents=True)
        if case.startswith("alias-"):
            alias = tree.with_name(tree.name.upper())
            original_lstat = Path.lstat

            def lstat(path: Path) -> os.stat_result:
                return original_lstat(tree if path == alias else path)

            monkeypatch.setattr(Path, "lstat", lstat)
            layout.link.symlink_to(alias / "forward")
        else:
            layout.link.symlink_to(tree / "forward")
    kwargs["layout"] = layout
    snapshot, pin = stock_bytes(document, "a")
    with install.locked(layout) as anchors:
        journal = install.Journal(layout, layout.backups / "test", anchors=anchors, packages_only=True)
        if case == "journal-path":
            journal.path = layout.foreign_journal
        with pytest.raises(ValueError, match=r"layout|overlap"):
            upstream_plan._transact_stock(
                snapshot,
                pin,
                staging=layout.root / "staging/test",
                journal=journal,
                consent=lambda plan: pytest.fail("consent"),
                post_check=lambda path: None,
                packages_only=True,
                **kwargs,
            )
    assert not (layout.root / "staging/test").exists()
    assert not layout.journal.exists()


@pytest.mark.parametrize("reverse", [False, True])
def test_stock_layout_rejects_alias_ancestor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reverse: bool
) -> None:
    """Compare endpoint identity against an aliased ancestor in both directions."""
    existing = tmp_path / "root"
    existing.mkdir()
    alias = tmp_path / "ROOT"
    original_stat = Path.stat

    def fake_stat(path: Path, *, follow_symlinks: bool = True) -> os.stat_result:
        return original_stat(existing if path == alias else path, follow_symlinks=follow_symlinks)

    monkeypatch.setattr(Path, "stat", fake_stat)
    layout = install.Layout(
        root=alias / "missing" if reverse else existing,
        agent_dir=existing if reverse else alias / "missing",
        bin_dir=tmp_path / "bin",
    )
    with pytest.raises(ValueError, match="roots overlap"):
        upstream_plan._stock_layout_guard(layout)


def test_stock_layout_allows_existing_siblings(tmp_path: Path) -> None:
    """Do not mistake a shared ancestor for overlapping endpoints."""
    root, agent = tmp_path / "root", tmp_path / "agent"
    root.mkdir()
    agent.mkdir()
    upstream_plan._stock_layout_guard(install.Layout(root, agent, tmp_path / "bin"))


@pytest.mark.parametrize("case", ["missing-tree", "missing-agent", "unrelated", "existing-child"])
def test_stock_launcher_missing_path_policy(tmp_path: Path, case: str) -> None:
    """Refuse local ambiguity while allowing unrelated paths and existing distinct children."""
    agent = tmp_path / "agent"
    if case != "missing-agent":
        agent.mkdir()
    trees = (agent / "npm", agent / "git")
    if case == "missing-tree":
        launcher = agent / "NPM/bin/pi"
    elif case == "missing-agent":
        launcher = tmp_path / "AGENT/npm/bin/pi"
    elif case == "existing-child":
        (agent / "bin").mkdir()
        launcher = agent / "bin/pi"
    else:
        launcher = tmp_path / "unrelated/bin/pi"
    assert upstream_plan._launcher_traverses(launcher, trees) == (case not in {"existing-child", "unrelated"})


def test_stock_launcher_propagates_inspection_error(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """An unreadable tree is not treated as absent or safe."""
    tree = tmp_path / "npm"
    original = Path.lstat

    def denied(path: Path) -> os.stat_result:
        if path == tree:
            raise PermissionError("fixture denied")
        return original(path)

    monkeypatch.setattr(Path, "lstat", denied)
    with pytest.raises(PermissionError, match="fixture denied"):
        upstream_plan._launcher_traverses(tmp_path / "bin/pi", (tree,))


def test_stock_launcher_rejects_symlink_loop(tmp_path: Path) -> None:
    """Fail closed when a launcher resolution chain never terminates."""
    launcher = tmp_path / "pi"
    launcher.symlink_to("pi")
    with pytest.raises(ValueError, match="too many symbolic links"):
        upstream_plan._launcher_traverses(launcher, (tmp_path / "npm",))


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

    with pytest.raises(install.UnsupportedError, match="not supported"):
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

    with pytest.raises(ValueError, match=r"journal|changed|empty|post audit|pre switch|managed core|overlap"):
        run("test", approve)
    assert not layout.journal.exists()


@pytest.mark.parametrize("case", ["core", "launcher", "indirect", "alias", "missing-alias"])
def test_stock_packages_only_rechecks_ownership(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """Refuse a changed ownership boundary after staging but before placement."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    layout = replace(layout, unsupported_platform=True)
    kwargs["layout"] = layout
    monkeypatch.setattr(upstream_plan.platform, "system", lambda: "Linux")
    monkeypatch.setattr(upstream_plan.platform, "machine", lambda: "aarch64")
    snapshot, pin = stock_bytes(document, "a")
    original_install = upstream_plan.install_graph
    if case == "missing-alias":
        layout.agent_dir.mkdir(parents=True)
    if case in {"indirect", "alias"}:
        tree = layout.agent_dir / "npm"
        tree.mkdir(parents=True)
        (tree / "forward").symlink_to(tmp_path / "external-pi")
        if case == "alias":
            original_lstat = Path.lstat

            def lstat(path: Path) -> os.stat_result:
                return original_lstat(tree if path == tree.with_name("NPM") else path)

            monkeypatch.setattr(Path, "lstat", lstat)

    def mutate(*args: Any, **extra: Any) -> None:
        original_install(*args, **extra)
        if case == "core":
            (layout.root / "core").mkdir(parents=True)
            (layout.root / "core/old").touch()
        else:
            layout.bin_dir.mkdir(parents=True, exist_ok=True)
            if case in {"indirect", "alias", "missing-alias"}:
                layout.link.symlink_to(
                    layout.agent_dir / ("NPM" if case != "indirect" else "npm") / "forward"
                )
            else:
                layout.link.symlink_to(layout.agent_dir / "npm/bin/pi")

    monkeypatch.setattr(upstream_plan, "install_graph", mutate)
    with install.locked(layout) as anchors:
        journal = install.Journal(layout, layout.backups / "test", anchors=anchors, packages_only=True)
        with pytest.raises(ValueError, match=r"managed core|overlap"):
            upstream_plan._transact_stock(
                snapshot,
                pin,
                staging=layout.root / "staging/test",
                journal=journal,
                consent=lambda plan: None,
                post_check=lambda path: None,
                packages_only=True,
                **kwargs,
            )
    assert not layout.journal.exists()
    assert not layout.state.exists()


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
