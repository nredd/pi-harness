"""Exercise the nonshipping pinned-lock archive inventory boundary."""

from __future__ import annotations

import io
import json
import os
import pickle
import shutil
import subprocess
import sys
import tarfile
from dataclasses import dataclass, replace
from hashlib import sha256, sha512
from pathlib import Path
from textwrap import dedent
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast

import pytest
from pi_release import install, runtime_lock, upstream_plan
from pi_release.install import Layout
from pi_release.runtime_lock import RuntimeLockError, sri
from pi_release.stack_cli import StackPin
from pi_release.upstream_inputs import ArchiveAlias, ReviewedAsset, ReviewedNpm, ReviewedPin
from pi_release.upstream_plan import stage_core_inventory, verify_core_inventory, verify_reviewed_sibling
from pi_release.upstream_predecessor import stage_predecessor
from pydantic import ValidationError

from tests.test_upstream_transaction import predecessor_fixture, recover_in_fresh_process

if TYPE_CHECKING:
    from collections.abc import Callable


def write_inert_stock_archives(data: InventoryFixture) -> None:
    """Replace fixture archives with inert npm packages and a relative Pi bin."""
    for path, name in ((data.root, "pi-coding-agent"), (data.archives[SIBLING], "pi-ai")):
        manifest: dict[str, Any] = {"name": f"@earendil-works/{name}", "version": "1.0.0"}
        if name == "pi-coding-agent":
            manifest |= {"bin": {"pi": "index.js"}, "dependencies": {"@earendil-works/pi-ai": "1.0.0"}}
        with tarfile.open(path, "w:gz") as tar:
            for filename, contents in {
                "package.json": json.dumps(manifest).encode(),
                "index.js": b"// inert\n",
            }.items():
                info = tarfile.TarInfo(f"package/{filename}")
                info.size = len(contents)
                tar.addfile(info, io.BytesIO(contents))


def vary_stock_staging_inputs(
    case: str,
    snapshot: bytes,
    pin: StackPin,
    inventory: upstream_plan.CoreInventory,
    graphs: dict[str, dict[str, bytes]],
    *,
    tmp_path: Path,
    coding_archive: Path,
) -> tuple[bytes, StackPin, dict[str, Path]]:
    """Change one selected input, including a correctly pinned malformed agent archive."""
    if case == "snapshot":
        snapshot += b" "
    if case == "graph":
        graphs["linux-x64"]["agent"] += b" "
    if case in {"agent-archive", "agent-envelope"}:
        other = tmp_path / "other.tgz"
        if case == "agent-envelope":
            other.write_bytes(b"not a tar archive")
            changed = inventory.graph.model_dump()
            changed["lock"]["packages"][ROOT]["integrity"] = sri(other.read_bytes())
            changed_graph = json.dumps(changed).encode()
            graphs["linux-x64"]["agent"] = changed_graph
            selected = json.loads(snapshot)
            selected["graph_sha256"]["linux-x64"]["agent"] = sha256(changed_graph).hexdigest()
            snapshot = json.dumps(selected).encode()
            pin = pin.model_copy(update={"snapshot_sha256": sha256(snapshot).hexdigest()})
        else:
            archive(other)
        agent_archives = inventory.archives | {ROOT: other}
    else:
        agent_archives = inventory.archives
    if case == "core-archive":
        coding_archive.write_bytes(b"modified")
    return snapshot, pin, agent_archives


def vary_stock_paths(case: str, kwargs: dict[str, Any], staging: Path, tmp_path: Path) -> None:
    """Exercise invalid staging and input paths without starting replay."""
    if case == "outside":
        kwargs["staging"] = tmp_path / "outside"
    if case == "relative-npm":
        kwargs["npm"] = "npm"
    if case == "relative-input":
        kwargs["package"] = Path("relative")
    if case == "reviewed-pin":
        kwargs["reviewed_pin_bytes"] = b"changed"
    if case == "occupied":
        (staging / "existing").touch()


def configure_staging_swap(staging: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Swap the private staging directory while core archive verification runs."""
    original_validate = upstream_plan.validate_archive
    displaced = staging.with_name("displaced")

    def replace_staging(path: Path, **extra: Any) -> None:
        original_validate(path, **extra)
        if not displaced.exists():
            staging.rename(displaced)
            staging.mkdir()

    monkeypatch.setattr(upstream_plan, "validate_archive", replace_staging)
    return displaced


@pytest.mark.parametrize(
    "case",
    [
        "valid",
        "snapshot",
        "reviewed-pin",
        "agent-archive",
        "agent-envelope",
        "graph",
        "core-archive",
        "anchor-swap",
        "outside",
        "relative-npm",
        "relative-input",
        "occupied",
    ],
)
def test_stage_stock_selection_uses_verified_graphs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """Replay inert archives offline, rejecting changed selection bytes before npm."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    snapshot, pin = stock_bytes(document, "a")
    reviewed = ReviewedPin.model_validate_json(kwargs["reviewed_pin_bytes"])
    inventory = verify_core_inventory(
        kwargs["package"],
        kwargs["lock"],
        coding_archive=kwargs["coding_archive"],
        bundle=kwargs["bundle"],
        gh=kwargs["gh"],
        pin=reviewed,
        archives=kwargs["core_archives"],
    )
    graphs = kwargs["graphs"]
    monkeypatch.setattr(upstream_plan.platform, "system", lambda: "Linux")
    monkeypatch.setattr(upstream_plan.platform, "machine", lambda: "x86_64")
    staging = layout.root / "staging" / "test"
    staging.mkdir(parents=True)
    snapshot, pin, agent_archives = vary_stock_staging_inputs(
        case, snapshot, pin, inventory, graphs, tmp_path=tmp_path, coding_archive=kwargs["coding_archive"]
    )
    kwargs |= {"staging": staging, "agent_archives": agent_archives}
    if case != "valid":
        monkeypatch.setattr(
            upstream_plan, "stage_core_inventory", lambda *args, **kwargs: pytest.fail("npm ran")
        )
    if case in {"snapshot", "reviewed-pin"}:
        monkeypatch.setattr(
            upstream_plan, "verify_core_inventory", lambda *args, **kwargs: pytest.fail("verification ran")
        )
    if case == "anchor-swap":
        displaced = configure_staging_swap(staging, monkeypatch)
    with install.locked(layout) as anchors:
        journal = install.Journal(layout, layout.backups / "first", anchors=anchors)
        vary_stock_paths(case, kwargs, staging, tmp_path)
        if case != "valid":
            with pytest.raises(
                (ValueError, OSError, tarfile.TarError),
                match=r"snapshot|reviewed pin|graph|archive|tarball|gzip|changed|paths|empty",
            ):
                upstream_plan._transact_stock(
                    snapshot,
                    pin,
                    journal=journal,
                    consent=lambda plan: None,
                    post_check=lambda path: None,
                    **kwargs,
                )
            assert len(list(staging.iterdir())) == (1 if case == "occupied" else 0)
            if case == "anchor-swap":
                staging.rmdir()
                displaced.rename(staging)
            return
        approved: list[bool] = []

        def consent(plan: install.Plan) -> None:
            assert plan.install_core
            assert not (staging / "core").exists()
            assert not (staging / "agent").exists()
            approved.append(True)

        assert upstream_plan._transact_stock(
            snapshot,
            pin,
            journal=journal,
            consent=consent,
            post_check=lambda path: None,
            **kwargs,
        )
        assert approved == [True]
        prefix = layout.core(f"stock-{pin.snapshot_sha256}")
        assert layout.link.readlink() == prefix / "bin/pi"
        assert (prefix / ROOT / "index.js").read_bytes() == b"// inert\n"
        assert (layout.agent_dir / "npm" / ROOT / "index.js").read_bytes() == b"// inert\n"
        assert json.loads(layout.state.read_text())["snapshot_sha256"] == pin.snapshot_sha256
        again = layout.root / "staging" / "again"
        kwargs["staging"] = again
        monkeypatch.setattr(
            upstream_plan, "stage_core_inventory", lambda *args, **extra: pytest.fail("replayed")
        )
        journal = install.Journal(layout, layout.backups / "again", anchors=anchors)
        assert not upstream_plan._transact_stock(
            snapshot,
            pin,
            journal=journal,
            consent=lambda plan: pytest.fail("consent on repeat"),
            post_check=lambda path: None,
            **kwargs,
        )
        assert not again.exists()
        assert not layout.journal.exists()


def reject_stock_selection_mismatches(
    select: Any,
    document: dict[str, Any],
    graphs: dict[str, dict[str, bytes]],
    inventory: upstream_plan.CoreInventory,
    tmp_path: Path,
    *,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject malformed platform maps, host, archive type and changed locked root."""
    with pytest.raises(ValueError, match="every supported platform"):
        select(doc=document | {"graph_sha256": {}})
    malformed = {key: roots.copy() for key, roots in document["graph_sha256"].items()}
    del malformed["linux-x64"]["agent"]
    with pytest.raises(ValueError, match="core and agent"):
        select(doc=document | {"graph_sha256": malformed})
    with pytest.raises(ValueError, match="not a regular file"):
        select(archives=inventory.archives | {ROOT: tmp_path})
    monkeypatch.setattr(upstream_plan.platform, "machine", lambda: "unsupported")
    with pytest.raises(ValueError, match="unsupported"):
        select()
    monkeypatch.setattr(upstream_plan.platform, "machine", lambda: "x86_64")
    wrong_lock = inventory.graph.model_dump()
    wrong_lock["lock"]["packages"][ROOT]["version"] = "9.0.0"
    wrong_bytes = json.dumps(wrong_lock).encode()
    version_graphs = {key: roots.copy() for key, roots in graphs.items()}
    version_graphs["linux-x64"]["agent"] = wrong_bytes
    version_digests = {key: roots.copy() for key, roots in document["graph_sha256"].items()}
    version_digests["linux-x64"]["agent"] = sha256(wrong_bytes).hexdigest()
    with pytest.raises(ValueError, match="agent roots"):
        select(doc=document | {"graph_sha256": version_digests}, selected=version_graphs)
    wrong_lock["lock"]["packages"][ROOT]["version"] = "1.0.0"
    wrong_lock["lock"]["packages"][ROOT]["optional"] = True
    wrong_bytes = json.dumps(wrong_lock).encode()
    version_graphs["linux-x64"]["agent"] = wrong_bytes
    version_digests["linux-x64"]["agent"] = sha256(wrong_bytes).hexdigest()
    with pytest.raises(ValueError, match="agent roots"):
        select(doc=document | {"graph_sha256": version_digests}, selected=version_graphs)
    del wrong_lock["lock"]["packages"][ROOT]["optional"]
    wrong_lock["lock"]["packages"][ROOT]["integrity"] = sri(b"wrong core")
    wrong_lock["lock"]["packages"][ROOT]["version"] = "1.0.0"
    wrong_core = runtime_lock.NpmGraph.model_validate(wrong_lock)
    wrong_bytes = wrong_core.model_dump_json().encode()
    version_graphs = {key: roots.copy() for key, roots in graphs.items()}
    version_graphs["linux-x64"]["core"] = wrong_bytes
    version_digests = {key: roots.copy() for key, roots in document["graph_sha256"].items()}
    version_digests["linux-x64"]["core"] = sha256(wrong_bytes).hexdigest()
    wrong_inventory = upstream_plan.CoreInventory(wrong_core, inventory.archives)
    with pytest.raises(ValueError, match="core graph"):
        select(doc=document | {"graph_sha256": version_digests}, selected=version_graphs, inv=wrong_inventory)


def test_stock_snapshot_selection(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Select exact synthetic snapshot bytes and reject mismatched inputs before replay."""
    data = fixture(tmp_path, monkeypatch)
    inventory = verify_core_inventory(
        data.package,
        data.lock_path,
        coding_archive=data.root,
        bundle=data.bundle,
        gh=data.gh,
        pin=data.pin,
        archives=data.archives,
    )
    graph = inventory.graph.model_dump_json().encode()
    graphs = {key: {"core": graph, "agent": graph} for key in runtime_lock.PLATFORMS}
    reviewed_bytes = data.pin.model_dump_json().encode()
    document: dict[str, Any] = {
        "source_sha": "a" * 40,
        "installer_sha": "b" * 40,
        "reviewed_pin_sha256": sha256(reviewed_bytes).hexdigest(),
        "declarations": [{"source": "npm:@earendil-works/pi-coding-agent@1.0.0", "skills": []}],
        "graph_sha256": {
            key: {"core": sha256(graph).hexdigest(), "agent": sha256(graph).hexdigest()}
            for key in runtime_lock.PLATFORMS
        },
    }
    monkeypatch.setattr(upstream_plan.platform, "system", lambda: "Linux")
    monkeypatch.setattr(upstream_plan.platform, "machine", lambda: "x86_64")

    def select(
        *,
        doc: dict[str, Any] | None = None,
        selected: dict[str, dict[str, bytes]] | None = None,
        source: str = "a" * 40,
        installer: str = "b" * 40,
        pin_bytes: bytes = reviewed_bytes,
        archives: dict[str, Path] | None = None,
        inv: upstream_plan.CoreInventory = inventory,
        digest: str | None = None,
    ) -> upstream_plan._StockSelection:
        snapshot = json.dumps(document if doc is None else doc).encode()
        pin = StackPin(
            schema_version=1, source_sha=source, snapshot_sha256=digest or sha256(snapshot).hexdigest()
        )
        parsed = upstream_plan._parse_stock_snapshot(
            snapshot, pin, installer_sha=installer, reviewed_pin_bytes=pin_bytes
        )
        return upstream_plan._select_stock_snapshot(
            parsed,
            pin,
            reviewed=ReviewedPin.model_validate_json(pin_bytes),
            graphs=graphs if selected is None else selected,
            inventory=inv,
            agent_archives=inventory.archives if archives is None else archives,
        )

    result = select()
    assert result.platform == "linux-x64"
    assert result.core == inventory.graph
    assert result.agent == inventory.graph
    ordered = document | {"declarations": [*document["declarations"], "npm:example@1.0.0"]}
    reordered = ordered | {"declarations": list(reversed(ordered["declarations"]))}
    with pytest.raises(ValueError, match="snapshot bytes"):
        select(doc=reordered, digest=sha256(json.dumps(ordered).encode()).hexdigest())
    declaration = result.snapshot.declarations[0]
    assert not isinstance(declaration, str)
    assert declaration.model_dump(exclude_unset=True) == document["declarations"][0]
    cases: list[tuple[dict[str, Any], str]] = [
        ({"digest": "0" * 64}, "snapshot bytes"),
        ({"source": "c" * 40}, "source or installer"),
        ({"installer": "c" * 40}, "source or installer"),
        ({"pin_bytes": b"different"}, "reviewed pin"),
        ({"selected": {}}, "every supported platform"),
        ({"archives": {}}, "archive inventory"),
        ({"inv": upstream_plan.CoreInventory(inventory.graph, {})}, "archive inventory"),
    ]
    for kwargs, message in cases:
        with pytest.raises(ValueError, match=message):
            select(**kwargs)
    for declarations, message in (
        (["bad"], "exact npm"),
        (["npm:..@1.0.0"], "unsafe npm"),
        (["npm:example@1.0.0", "npm:example@2.0.0"], "duplicate"),
        (["npm:example@1.0.0"], "agent roots"),
    ):
        with pytest.raises(ValueError, match=message):
            select(doc=document | {"declarations": declarations})
    altered = {key: roots.copy() for key, roots in graphs.items()}
    altered["linux-x64"]["agent"] += b" "
    with pytest.raises(ValueError, match="graph bytes"):
        select(selected=altered)
    del altered["linux-x64"]["agent"]
    with pytest.raises(ValueError, match="core and agent"):
        select(selected=altered)
    changed = inventory.graph.model_copy(update={"manifest": {}})
    with pytest.raises(ValueError, match="core graph"):
        select(inv=upstream_plan.CoreInventory(changed, inventory.archives))

    reject_stock_selection_mismatches(select, document, graphs, inventory, tmp_path, monkeypatch=monkeypatch)
    data.root.write_bytes(b"not the original archive")
    with pytest.raises(ValueError, match="archive differs"):
        select()


ROOT = "node_modules/@earendil-works/pi-coding-agent"
SIBLING = "node_modules/@earendil-works/pi-ai"


@dataclass(frozen=True)
class InventoryFixture:
    """Synthetic reviewed inputs and their original lock documents."""

    package: Path
    lock_path: Path
    root: Path
    bundle: Path
    gh: Path
    pin: ReviewedPin
    archives: dict[str, Path]
    manifest: dict[str, Any]
    lock: dict[str, Any]


@pytest.mark.parametrize(
    "case", ["valid", "missing-bin", "empty-bin", "no-link", "escape", "wrong-link", "missing-target"]
)
def test_stage_replays_only_verified_inventory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """Replay the exact inventory and reject launchers outside the audited core."""
    data = fixture(tmp_path, monkeypatch)
    inventory = verify_core_inventory(
        data.package,
        data.lock_path,
        coding_archive=data.root,
        bundle=data.bundle,
        gh=data.gh,
        pin=data.pin,
        archives=data.archives,
    )
    calls: list[tuple[Any, ...]] = []

    def checkpoint() -> None:
        pass

    def replay(*args: Any, **kwargs: Any) -> None:
        calls.append((*args, kwargs["checkpoint"]))

    monkeypatch.setattr(upstream_plan, "install_graph", replay)
    prefix, scratch = tmp_path / "prefix", tmp_path / "scratch"
    package = prefix / ROOT
    package.mkdir(parents=True)
    target = "" if case == "empty-bin" else ("../../../../escape" if case == "escape" else "index.js")
    manifest = {} if case == "missing-bin" else {"bin": {"pi": target}}
    (package / "package.json").write_text(json.dumps(manifest))
    if case != "missing-target":
        (package / "index.js").write_text("fixture")
    link = prefix / "node_modules/.bin/pi"
    link.parent.mkdir()
    if case != "no-link":
        link.symlink_to(package / ("other.js" if case == "wrong-link" else target or "index.js"))
    if case == "valid":
        assert stage_core_inventory(inventory, prefix, scratch, "/trusted/npm", checkpoint=checkpoint) == link
    else:
        with pytest.raises(RuntimeLockError, match="launcher"):
            stage_core_inventory(inventory, prefix, scratch, "/trusted/npm", checkpoint=checkpoint)
    assert calls == [(inventory.graph, prefix, scratch, "/trusted/npm", inventory.archives, checkpoint)]


def test_fixture_core_replays_offline_and_runs_without_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Stage synthetic core bytes with native npm and execute its audited fixture launcher."""
    check_output = subprocess.check_output
    data = fixture(tmp_path, monkeypatch)
    monkeypatch.setattr(subprocess, "check_output", check_output)
    for path, name in ((data.root, "pi-coding-agent"), (data.archives[SIBLING], "pi-ai")):
        manifest: dict[str, Any] = {"name": f"@earendil-works/{name}", "version": "1.0.0"}
        if name == "pi-coding-agent":
            manifest |= {"bin": {"pi": "index.js"}, "dependencies": {"@earendil-works/pi-ai": "1.0.0"}}
        with tarfile.open(path, "w:gz") as tar:
            for filename, contents in {
                "package.json": json.dumps(manifest).encode(),
                "index.js": b"#!/usr/bin/env node\nconsole.log('synthetic-pi')\n",
            }.items():
                info = tarfile.TarInfo(f"package/{filename}")
                info.mode = 0o755
                info.size = len(contents)
                tar.addfile(info, io.BytesIO(contents))
    data.lock["packages"][ROOT]["bin"] = {"pi": "index.js"}
    data.lock["packages"][SIBLING]["integrity"] = sri(data.archives[SIBLING].read_bytes())
    pin = repin_lock(data.lock_path, data.pin, data.lock)
    pin = pin.model_copy(
        update={"npm": pin.npm.model_copy(update={"sha512": sha512(data.root.read_bytes()).hexdigest()})}
    )
    monkeypatch.setattr(upstream_plan, "verify_npm_attestation", lambda *args: None)
    inventory = verify_core_inventory(
        data.package,
        data.lock_path,
        coding_archive=data.root,
        bundle=data.bundle,
        gh=data.gh,
        pin=pin,
        archives=data.archives,
    )
    npm = shutil.which("npm")
    assert npm is not None
    executable = stage_core_inventory(
        inventory, tmp_path / "prefix", tmp_path / "scratch", npm, checkpoint=lambda: None
    )
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(tmp_path / "home"),
        "PI_CODING_AGENT_DIR": str(tmp_path / "pi"),
        "XDG_CACHE_HOME": str(tmp_path / "cache"),
    }
    result = subprocess.run(
        [str(executable)], env=env, capture_output=True, text=True, check=True, timeout=30
    )
    assert result.stdout == "synthetic-pi\n"


def write_aliased_core(data: InventoryFixture) -> ArchiveAlias:
    """Write synthetic core archives whose sibling carries one identical alias pair.

    Parameters:
        data (InventoryFixture): reviewed fixture whose archives are replaced.

    Returns:
        ArchiveAlias: the reviewed record for the sibling's alias pair.
    """
    index = b"#!/usr/bin/env node\nconsole.log('synthetic-pi')\n"
    for path, name in ((data.root, "pi-coding-agent"), (data.archives[SIBLING], "pi-ai")):
        manifest: dict[str, Any] = {"name": f"@earendil-works/{name}", "version": "1.0.0"}
        if name == "pi-coding-agent":
            manifest |= {"bin": {"pi": "index.js"}, "dependencies": {"@earendil-works/pi-ai": "1.0.0"}}
        members = {"package.json": json.dumps(manifest).encode(), "index.js": index}
        if name == "pi-ai":
            members = {"package.json": members["package.json"], "./index.js": index, "index.js": index}
        with tarfile.open(path, "w:gz") as tar:
            for filename, contents in members.items():
                info = tarfile.TarInfo(f"package/{filename}")
                info.mode, info.size, info.mtime = 0o644, len(contents), 499162500
                tar.addfile(info, io.BytesIO(contents))
    data.lock["packages"][ROOT]["bin"] = {"pi": "index.js"}
    data.lock["packages"][SIBLING]["integrity"] = sri(data.archives[SIBLING].read_bytes())
    return ArchiveAlias(
        integrity=data.lock["packages"][SIBLING]["integrity"],
        names=("package/./index.js", "package/index.js"),
        sha512=sha512(index).hexdigest(),
    )


def alias_pin(data: InventoryFixture, aliases: dict[str, ArchiveAlias]) -> ReviewedPin:
    """Repin the aliased fixture with reviewed alias records.

    Parameters:
        data (InventoryFixture): fixture with archives already written.
        aliases (dict[str, ArchiveAlias]): reviewed records by lock key.

    Returns:
        ReviewedPin: pin bound to the edited lock, root bytes and records.
    """
    pin = repin_lock(data.lock_path, data.pin, data.lock)
    npm = pin.npm.model_copy(update={"sha512": sha512(data.root.read_bytes()).hexdigest()})
    return pin.model_copy(update={"npm": npm, "aliases": aliases})


def verify_aliased(data: InventoryFixture, pin: ReviewedPin) -> upstream_plan.CoreInventory:
    """Run inventory verification on the aliased fixture.

    Parameters:
        data (InventoryFixture): fixture inputs.
        pin (ReviewedPin): pin to verify against.

    Returns:
        upstream_plan.CoreInventory: the verified inventory.
    """
    return verify_core_inventory(
        data.package,
        data.lock_path,
        coding_archive=data.root,
        bundle=data.bundle,
        gh=data.gh,
        pin=pin,
        archives=data.archives,
    )


def test_reviewed_alias_replays_offline_with_the_same_admissibility_recheck(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Admit the reviewed pair, replay it with native npm, and keep the pre-npm recheck strict."""
    check_output = subprocess.check_output
    data = fixture(tmp_path, monkeypatch)
    record = write_aliased_core(data)
    monkeypatch.setattr(upstream_plan, "verify_npm_attestation", lambda *args: None)
    with pytest.raises(RuntimeLockError, match="ambiguous extraction paths"):
        verify_aliased(data, alias_pin(data, {}))
    inventory = verify_aliased(data, alias_pin(data, {SIBLING: record}))
    assert inventory.aliases == {SIBLING: record}
    npm = shutil.which("npm")
    assert npm is not None
    monkeypatch.setattr(subprocess, "check_output", check_output)
    npm_calls: list[list[str]] = []
    original = runtime_lock.run_npm
    monkeypatch.setattr(
        runtime_lock, "run_npm", lambda *args: npm_calls.append(list(args[1])) or original(*args)
    )
    with pytest.raises(RuntimeLockError, match="ambiguous extraction paths"):
        stage_core_inventory(
            upstream_plan.CoreInventory(inventory.graph, inventory.archives),
            tmp_path / "unreviewed",
            tmp_path / "unreviewed-scratch",
            npm,
            checkpoint=lambda: None,
        )
    assert npm_calls == []
    executable = stage_core_inventory(
        inventory, tmp_path / "prefix", tmp_path / "scratch", npm, checkpoint=lambda: None
    )
    env = {"PATH": os.environ["PATH"], "HOME": str(tmp_path / "home")}
    result = subprocess.run(
        [str(executable)], env=env, capture_output=True, text=True, check=True, timeout=30
    )
    assert result.stdout == "synthetic-pi\n"
    assert npm_calls


def test_strict_replay_needs_the_complete_inventory_before_npm(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Refuse an inventory that omits a locked archive, aliased or not, before npm state exists."""
    data = fixture(tmp_path, monkeypatch)
    record = write_aliased_core(data)
    monkeypatch.setattr(upstream_plan, "verify_npm_attestation", lambda *args: None)
    inventory = verify_aliased(data, alias_pin(data, {SIBLING: record}))
    monkeypatch.setattr(runtime_lock, "run_npm", lambda *args: pytest.fail("reached npm"))
    short = upstream_plan.CoreInventory(inventory.graph, {ROOT: inventory.archives[ROOT]}, {})
    with pytest.raises(RuntimeLockError, match="complete locked archive inventory"):
        stage_core_inventory(
            short, tmp_path / "prefix", tmp_path / "scratch", "/trusted/npm", checkpoint=lambda: None
        )
    assert not (tmp_path / "prefix").exists()
    assert not (tmp_path / "scratch").exists()


@pytest.mark.parametrize("flag", ["true", "false", 1, 0, None, []])
def test_non_boolean_in_bundle_is_refused_with_complete_valid_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag: object
) -> None:
    """Fail closed on a non-boolean flag even when every archive, SRI and identity is valid."""
    data = fixture(tmp_path, monkeypatch)
    write_aliased_core(data)
    monkeypatch.setattr(upstream_plan, "verify_npm_attestation", lambda *args: pytest.fail("attested"))
    data.lock["packages"][SIBLING]["inBundle"] = flag
    reviewed = alias_pin(data, {})
    sibling = ReviewedNpm(
        subject="pkg:npm/%40earendil-works/pi-ai@1.0.0",
        sha512=sha512(data.archives[SIBLING].read_bytes()).hexdigest(),
        signer_workflow=reviewed.npm.signer_workflow,
    )
    with pytest.raises(RuntimeLockError, match="non-boolean `inBundle`"):
        verify_aliased(data, reviewed)
    with pytest.raises(RuntimeLockError, match="non-boolean `inBundle`"):
        verify_reviewed_sibling(
            data.package,
            data.lock_path,
            SIBLING,
            archive=data.archives[SIBLING],
            bundle=data.bundle,
            gh=data.gh,
            pin=reviewed.model_copy(update={"siblings": {SIBLING: sibling}}),
        )


@pytest.mark.parametrize("case", ["integrity", "extra-key"])
def test_handbuilt_inventory_records_are_rebound_before_npm(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """Recheck record-to-SRI binding at replay, not only at admission."""
    data = fixture(tmp_path, monkeypatch)
    record = write_aliased_core(data)
    monkeypatch.setattr(upstream_plan, "verify_npm_attestation", lambda *args: None)
    inventory = verify_aliased(data, alias_pin(data, {SIBLING: record}))
    if case == "integrity":
        aliases = {SIBLING: record.model_copy(update={"integrity": sri(b"another archive")})}
    else:
        aliases = {SIBLING: record, "node_modules/@earendil-works/pi-other": record}
    forged = upstream_plan.CoreInventory(inventory.graph, inventory.archives, aliases)
    monkeypatch.setattr(runtime_lock, "run_npm", lambda *args: pytest.fail("reached npm"))
    with pytest.raises(RuntimeLockError, match="differs from the locked archive identity"):
        stage_core_inventory(
            forged, tmp_path / "prefix", tmp_path / "scratch", "/trusted/npm", checkpoint=lambda: None
        )
    assert not (tmp_path / "prefix").exists()


@pytest.mark.parametrize("case", ["integrity", "unlocked-key", "missing-alias", "root-key"])
def test_stale_or_unmatched_alias_record_is_rejected_before_replay(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """Reject records for a different archive, an absent key, or an alias the archive lacks."""
    data = fixture(tmp_path, monkeypatch)
    record = write_aliased_core(data)
    monkeypatch.setattr(upstream_plan, "verify_npm_attestation", lambda *args: None)
    key = SIBLING
    if case == "integrity":
        record = record.model_copy(update={"integrity": sri(b"another archive")})
    elif case == "unlocked-key":
        key = "node_modules/@earendil-works/pi-other"
    elif case == "root-key":
        key = ROOT
    else:
        archive(data.archives[SIBLING])
        data.lock["packages"][SIBLING]["integrity"] = sri(data.archives[SIBLING].read_bytes())
        record = record.model_copy(update={"integrity": data.lock["packages"][SIBLING]["integrity"]})
    pin = alias_pin(data, {key: record})
    with pytest.raises(
        RuntimeLockError, match=r"differs from the locked archive identity|stale or unmatched"
    ):
        verify_aliased(data, pin)


def test_inventory_requests_strict_path_validation(monkeypatch: pytest.MonkeyPatch) -> None:
    """Require strict member identities for every inventory entry without archive files."""
    contents = b"abstract bytes"
    package, lock, root = Path("/package"), Path("/lock"), Path("/root")
    manifest = {"dependencies": {"@earendil-works/pi-coding-agent": "1.0.0"}}
    native_lock = {
        "lockfileVersion": 3,
        "packages": {
            "": {"dependencies": manifest["dependencies"]},
            ROOT: {
                "version": "1.0.0",
                "resolved": "https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-1.0.0.tgz",
            },
        },
    }
    pin = cast(
        "ReviewedPin",
        SimpleNamespace(
            npm=SimpleNamespace(
                subject="pkg:npm/%40earendil-works/pi-coding-agent@1.0.0", sha512=sha512(contents).hexdigest()
            ),
            siblings={},
            aliases={},
        ),
    )
    monkeypatch.setattr(upstream_plan, "verify_install_pair", lambda *args: None)
    monkeypatch.setattr(upstream_plan, "verify_npm_attestation", lambda *args: None)
    monkeypatch.setattr(
        Path, "read_text", lambda self: json.dumps(manifest if self == package else native_lock)
    )
    monkeypatch.setattr(Path, "resolve", lambda self, **kwargs: self)
    monkeypatch.setattr(Path, "is_file", lambda self: True)
    monkeypatch.setattr(Path, "open", lambda self, *args: io.BytesIO(contents))
    calls: list[tuple[Path, bool, object]] = []
    monkeypatch.setattr(
        upstream_plan,
        "validate_archive",
        lambda path, *, strict_paths, alias: calls.append((path, strict_paths, alias)),
    )
    verify_core_inventory(
        package, lock, coding_archive=root, bundle=Path("/bundle"), gh=Path("/gh"), pin=pin, archives={}
    )
    assert calls == [(root, True, None)]


def archive(path: Path) -> None:
    """Create a harmless synthetic npm archive.

    Parameters:
        path (Path): destination for the archive.
    """
    with tarfile.open(path, "w:gz") as tar:
        contents = b"{}"
        info = tarfile.TarInfo("package/package.json")
        info.size = len(contents)
        tar.addfile(info, io.BytesIO(contents))


def fixture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> InventoryFixture:
    """Create reviewed local inputs and stub only the gh subprocess.

    Parameters:
        tmp_path (Path): isolated fixture directory.
        monkeypatch (pytest.MonkeyPatch): subprocess replacement owner.

    Returns:
        InventoryFixture: named paths, identities and pinned documents.
    """
    root, sibling, bundle, gh = (tmp_path / name for name in ("root.tgz", "sibling.tgz", "bundle", "gh"))
    archive(root)
    archive(sibling)
    bundle.touch()
    gh.touch()
    manifest = {
        "name": "install",
        "version": "1.0.0",
        "private": True,
        "dependencies": {"@earendil-works/pi-coding-agent": "1.0.0"},
        "overrides": {"protobufjs": "7.5.0"},
        "description": "projected",
    }
    lock = {
        "lockfileVersion": 3,
        "packages": {
            "": {"dependencies": manifest["dependencies"]},
            ROOT: {
                "version": "1.0.0",
                "resolved": "https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-1.0.0.tgz",
                "dependencies": {"@earendil-works/pi-ai": "1.0.0"},
            },
            SIBLING: {
                "version": "1.0.0",
                "resolved": "https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-1.0.0.tgz",
                "integrity": sri(sibling.read_bytes()),
            },
        },
    }
    package_path, lock_path = tmp_path / "package.json", tmp_path / "package-lock.json"
    package_path.write_text(json.dumps(manifest))
    lock_path.write_text(json.dumps(lock))
    assets = {
        name: {"id": index, "size": path.stat().st_size, "sha256": sha256(path.read_bytes()).hexdigest()}
        for index, (name, path) in enumerate(
            (
                ("pi-coding-agent-install-package.json", package_path),
                ("pi-coding-agent-install-package-lock.json", lock_path),
            ),
            1,
        )
    }
    digest = sha512(root.read_bytes()).hexdigest()
    subject = "pkg:npm/%40earendil-works/pi-coding-agent@1.0.0"
    pin = ReviewedPin.model_validate(
        {
            "repository": "owner/repo",
            "commit": "a" * 40,
            "tag": "v1.0.0",
            "release_id": 1,
            "npm": {
                "subject": subject,
                "sha512": digest,
                "signer_workflow": "owner/repo/.github/workflows/build.yml",
            },
            "assets": assets,
        }
    )
    response = [
        {
            "verificationResult": {
                "statement": {
                    "predicateType": "https://slsa.dev/provenance/v1",
                    "subject": [{"name": subject, "digest": {"sha512": digest}}],
                }
            }
        }
    ]

    def gh_only(cmd: list[str], **kwargs: Any) -> str:
        """Accept only the gh attestation call and return its synthetic statement.

        Parameters:
            cmd (list[str]): verifier command arguments.
            **kwargs (Any): subprocess options.

        Returns:
            str: synthetic verified attestation JSON.

        Raises:
            AssertionError: the command does not invoke the expected verifier.
        """
        assert cmd[0] == str(gh)
        assert cmd[1:3] == ["attestation", "verify"]
        return json.dumps(response)

    monkeypatch.setattr("subprocess.check_output", gh_only)
    return InventoryFixture(
        package=package_path,
        lock_path=lock_path,
        root=root,
        bundle=bundle,
        gh=gh,
        pin=pin,
        archives={SIBLING: sibling},
        manifest=manifest,
        lock=lock,
    )


def repin_lock(path: Path, pin: ReviewedPin, lock: dict[str, Any]) -> ReviewedPin:
    """Model a different reviewed lock, never derive integrity from archive bytes.

    Parameters:
        path (Path): local lock to replace.
        pin (ReviewedPin): original synthetic reviewed pin.
        lock (dict[str, Any]): replacement lock document.

    Returns:
        ReviewedPin: synthetic pin bound to the replacement lock.
    """
    path.write_text(json.dumps(lock))
    original = pin.assets["pi-coding-agent-install-package-lock.json"]
    asset = ReviewedAsset(
        id=original.id, size=path.stat().st_size, sha256=sha256(path.read_bytes()).hexdigest()
    )
    return pin.model_copy(
        update={"assets": pin.assets | {"pi-coding-agent-install-package-lock.json": asset}}
    )


@pytest.mark.parametrize("lock_has_integrity", [False, True], ids=["missing-sri", "matching-sri"])
def test_sibling_authentication_is_independent_of_archive_admission(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, lock_has_integrity: bool
) -> None:
    """Authenticate reviewed bytes without granting unsafe archives replay eligibility."""
    data = fixture(tmp_path, monkeypatch)
    sibling = data.archives[SIBLING]
    npm = ReviewedNpm(
        subject="pkg:npm/%40earendil-works/pi-ai@1.0.0",
        sha512=sha512(sibling.read_bytes()).hexdigest(),
        signer_workflow=data.pin.npm.signer_workflow,
    )
    if not lock_has_integrity:
        del data.lock["packages"][SIBLING]["integrity"]
    pin = repin_lock(data.lock_path, data.pin, data.lock)
    pin = pin.model_copy(update={"siblings": {SIBLING: npm}})
    calls: list[tuple[Path, str]] = []
    monkeypatch.setattr(
        upstream_plan, "validate_archive", lambda *args, **kwargs: pytest.fail("archive admission")
    )
    monkeypatch.setattr(
        upstream_plan,
        "verify_npm_attestation",
        lambda artifact, bundle, gh, pin: calls.append((artifact, pin.npm.subject)),
    )
    verify_reviewed_sibling(
        data.package, data.lock_path, SIBLING, archive=sibling, bundle=data.bundle, gh=data.gh, pin=pin
    )
    assert calls == [(sibling, npm.subject)]


@pytest.mark.parametrize(
    "case",
    [
        "invalid-key",
        "root",
        "missing-pin",
        "missing-entry",
        "subject",
        "workflow",
        "origin",
        "bundled",
        "foreign",
        "invalid-sri",
        "null-sri",
        "conflicting-sri",
    ],
)
def test_independent_sibling_authentication_rejects_mixed_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """Reject mismatched reviewed identities before invoking the verifier."""
    data = fixture(tmp_path, monkeypatch)
    npm = ReviewedNpm(
        subject="pkg:npm/%40earendil-works/pi-ai@1.0.0",
        sha512=sha512(data.archives[SIBLING].read_bytes()).hexdigest(),
        signer_workflow=data.pin.npm.signer_workflow,
    )
    key = SIBLING
    if case == "invalid-key":
        key = "../bad"
    elif case == "root":
        key = ROOT
    elif case == "missing-entry":
        del data.lock["packages"][SIBLING]
    elif case == "foreign":
        key = "node_modules/foreign"
        data.lock["packages"][key] = {
            "version": "1.0.0",
            "resolved": "https://registry.npmjs.org/foreign/-/foreign-1.0.0.tgz",
        }
    elif case == "subject":
        npm = npm.model_copy(update={"subject": "pkg:npm/wrong@1.0.0"})
    elif case == "workflow":
        npm = npm.model_copy(update={"signer_workflow": "other"})
    elif case == "origin":
        data.lock["packages"][SIBLING]["resolved"] = "https://registry.npmjs.org/wrong.tgz"
    elif case == "bundled":
        data.lock["packages"][SIBLING]["inBundle"] = True
    elif case == "invalid-sri":
        data.lock["packages"][SIBLING]["integrity"] = "sha512-not-an-sri"
    elif case == "null-sri":
        data.lock["packages"][SIBLING]["integrity"] = None
    elif case == "conflicting-sri":
        data.lock["packages"][SIBLING]["integrity"] = sri(b"different reviewed bytes")
    pin = repin_lock(data.lock_path, data.pin, data.lock)
    pin = pin.model_copy(update={"siblings": {} if case == "missing-pin" else {key: npm}})
    monkeypatch.setattr(
        upstream_plan, "verify_npm_attestation", lambda *args: pytest.fail("unexpected verifier")
    )
    with pytest.raises(RuntimeLockError, match="Invalid reviewed sibling"):
        verify_reviewed_sibling(
            data.package,
            data.lock_path,
            key,
            archive=data.archives[SIBLING],
            bundle=data.bundle,
            gh=data.gh,
            pin=pin,
        )


@pytest.mark.parametrize("key", [ROOT, SIBLING])
def test_alias_requires_original_lock_integrity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, key: str
) -> None:
    """Do not bind an alias to an SRI filled from a separately reviewed identity."""
    data = fixture(tmp_path, monkeypatch)
    record = write_aliased_core(data)
    archive = data.root if key == ROOT else data.archives[SIBLING]
    record = record.model_copy(update={"integrity": sri(archive.read_bytes())})
    data.lock["packages"][ROOT]["integrity"] = sri(data.root.read_bytes())
    del data.lock["packages"][key]["integrity"]
    pin = alias_pin(data, {key: record})
    siblings = {}
    if key == SIBLING:
        npm = ReviewedNpm(
            subject="pkg:npm/%40earendil-works/pi-ai@1.0.0",
            sha512=sha512(archive.read_bytes()).hexdigest(),
            signer_workflow=pin.npm.signer_workflow,
        )
        pin = pin.model_copy(update={"siblings": {SIBLING: npm}})
        siblings = {SIBLING: data.bundle}
    monkeypatch.setattr(upstream_plan, "verify_npm_attestation", lambda *args: None)
    with pytest.raises(RuntimeLockError, match="alias differs from the locked archive identity"):
        verify_core_inventory(
            data.package,
            data.lock_path,
            coding_archive=data.root,
            bundle=data.bundle,
            gh=data.gh,
            pin=pin,
            archives=data.archives,
            sibling_bundles=siblings,
        )


def test_missing_sibling_integrity_requires_attested_reviewed_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Bind a missing sibling SRI to its own reviewed and verified npm subject."""
    data = fixture(tmp_path, monkeypatch)
    del data.lock["packages"][SIBLING]["integrity"]
    pin = repin_lock(data.lock_path, data.pin, data.lock)
    sibling = data.archives[SIBLING]
    npm = ReviewedNpm(
        subject="pkg:npm/%40earendil-works/pi-ai@1.0.0",
        sha512=sha512(sibling.read_bytes()).hexdigest(),
        signer_workflow=pin.npm.signer_workflow,
    )
    pin = pin.model_copy(update={"siblings": {SIBLING: npm}})
    calls: list[tuple[Path, str]] = []
    monkeypatch.setattr(
        upstream_plan,
        "verify_npm_attestation",
        lambda artifact, bundle, gh, pin: calls.append((artifact, pin.npm.subject)),
    )
    result = verify_core_inventory(
        data.package,
        data.lock_path,
        coding_archive=data.root,
        bundle=data.bundle,
        gh=data.gh,
        pin=pin,
        archives=data.archives,
        sibling_bundles={SIBLING: data.bundle},
    )
    assert result.graph.lock["packages"][SIBLING]["integrity"] == sri(sibling.read_bytes())
    assert calls == [(data.root, pin.npm.subject), (sibling, npm.subject)]
    with pytest.raises(RuntimeLockError, match="Invalid reviewed sibling identity"):
        verify_core_inventory(
            data.package,
            data.lock_path,
            coding_archive=data.root,
            bundle=data.bundle,
            gh=data.gh,
            pin=pin.model_copy(
                update={"siblings": {SIBLING: npm.model_copy(update={"subject": "pkg:npm/wrong@1.0.0"})}}
            ),
            archives=data.archives,
            sibling_bundles={SIBLING: data.bundle},
        )


@pytest.mark.parametrize("failure", ["missing", "extra", "workflow", "relative", "bytes"])
def test_sibling_identity_fails_closed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str) -> None:
    """Reject absent, extra, untrusted or mismatched sibling evidence before running gh."""
    data = fixture(tmp_path, monkeypatch)
    del data.lock["packages"][SIBLING]["integrity"]
    pin = repin_lock(data.lock_path, data.pin, data.lock)
    sibling = data.archives[SIBLING]
    npm = ReviewedNpm(
        subject="pkg:npm/%40earendil-works/pi-ai@1.0.0",
        sha512=sha512(sibling.read_bytes()).hexdigest(),
        signer_workflow=pin.npm.signer_workflow,
    )
    siblings = {SIBLING: npm}
    bundles = {SIBLING: data.bundle}
    if failure == "missing":
        bundles.clear()
    elif failure == "extra":
        bundles["node_modules/extra"] = data.bundle
    elif failure == "workflow":
        siblings[SIBLING] = npm.model_copy(update={"signer_workflow": "other"})
    elif failure == "relative":
        bundles[SIBLING] = Path("relative")
    else:
        sibling.write_bytes(b"wrong")
    pin = pin.model_copy(update={"siblings": siblings})
    monkeypatch.setattr(
        upstream_plan, "verify_npm_attestation", lambda *args: pytest.fail("unexpected verifier invocation")
    )
    with pytest.raises(RuntimeLockError, match=r"Reviewed sibling|Invalid reviewed sibling|Runtime tarball"):
        verify_core_inventory(
            data.package,
            data.lock_path,
            coding_archive=data.root,
            bundle=data.bundle,
            gh=data.gh,
            pin=pin,
            archives=data.archives,
            sibling_bundles=bundles,
        )


def test_verified_inventory_preserves_pinned_graph(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Preserve pinned edges and overrides while binding the attested archive."""
    data = fixture(tmp_path, monkeypatch)
    before = set(tmp_path.iterdir())
    result = verify_core_inventory(
        data.package,
        data.lock_path,
        coding_archive=data.root,
        bundle=data.bundle,
        gh=data.gh,
        pin=data.pin,
        archives=data.archives,
    )
    assert result.graph.manifest == {
        key: value for key, value in data.manifest.items() if key != "description"
    }
    assert result.graph.lock["packages"][ROOT] == data.lock["packages"][ROOT] | {
        "integrity": sri(data.root.read_bytes())
    }
    assert result.graph.lock["packages"][SIBLING] == data.lock["packages"][SIBLING]
    assert result.archives == data.archives | {ROOT: data.root}
    assert set(tmp_path.iterdir()) == before


@pytest.mark.parametrize(
    "target", ["package", "lock", "root", "sibling", "missing_archive", "root_directory"]
)
def test_substituted_or_missing_input_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: str
) -> None:
    """Reject substituted inputs or an incomplete archive inventory."""
    data = fixture(tmp_path, monkeypatch)
    root = data.root
    if target == "missing_archive":
        data.archives.clear()
    elif target == "root_directory":
        root = tmp_path
    else:
        {"package": data.package, "lock": data.lock_path, "root": root, "sibling": data.archives[SIBLING]}[
            target
        ].write_bytes(b"substituted")

    def refuse_gh(*args: Any, **kwargs: Any) -> str:
        """Reject a verifier invocation for a bad local input."""
        raise AssertionError("gh must not run for invalid local inputs")

    monkeypatch.setattr("subprocess.check_output", refuse_gh)
    with pytest.raises((ValueError, ValidationError, FileNotFoundError)):
        verify_core_inventory(
            data.package,
            data.lock_path,
            coding_archive=root,
            bundle=data.bundle,
            gh=data.gh,
            pin=data.pin,
            archives=data.archives,
        )


@pytest.mark.parametrize(
    "failure", ["missing_sri", "origin", "root_sri", "subject", "missing_file", "false_bundle", "directory"]
)
def test_untrusted_lock_or_archive_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    """Reject missing pinned integrity, incompatible origins and mismatched identities."""
    data = fixture(tmp_path, monkeypatch)
    lock = data.lock
    if failure == "missing_sri":
        del lock["packages"][SIBLING]["integrity"]
    elif failure == "origin":
        lock["packages"][SIBLING]["resolved"] = "https://github.com/nredd/pi/releases/download/v1/pi-ai.tgz"
    elif failure == "root_sri":
        lock["packages"][ROOT]["integrity"] = sri(b"wrong")
    elif failure == "subject":
        lock["packages"][ROOT]["version"] = "2.0.0"
    elif failure == "false_bundle":
        lock["packages"][SIBLING]["inBundle"] = "false"
        data.archives.clear()
    elif failure == "directory":
        data.archives[SIBLING] = tmp_path
    else:
        data.archives[SIBLING].unlink()
    pin = repin_lock(data.lock_path, data.pin, lock)

    def refuse_gh(*args: Any, **kwargs: Any) -> str:
        """Reject a verifier invocation for invalid local inputs."""
        raise AssertionError("gh must not run for invalid local inputs")

    monkeypatch.setattr("subprocess.check_output", refuse_gh)
    with pytest.raises((ValueError, ValidationError, FileNotFoundError, RuntimeLockError)):
        verify_core_inventory(
            data.package,
            data.lock_path,
            coding_archive=data.root,
            bundle=data.bundle,
            gh=data.gh,
            pin=pin,
            archives=data.archives,
        )


def test_resolves_archive_symlinks_and_streams(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Resolve local archive paths and avoid unbounded archive reads."""
    data = fixture(tmp_path, monkeypatch)
    sibling = data.archives[SIBLING]
    link = tmp_path / "sibling-link"
    link.symlink_to(sibling)
    data.archives[SIBLING] = link
    monkeypatch.setattr(Path, "read_bytes", lambda self: pytest.fail("unbounded archive read"))
    result = verify_core_inventory(
        data.package,
        data.lock_path,
        coding_archive=data.root,
        bundle=data.bundle,
        gh=data.gh,
        pin=data.pin,
        archives=data.archives,
    )
    assert result.archives[SIBLING] == sibling.resolve()


def make_stock_transaction_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[dict[str, Any], dict[str, Any], Layout]:
    """Create inert stock archives and exact snapshot material without external authentication."""
    check_output = subprocess.check_output
    data = fixture(tmp_path, monkeypatch)
    monkeypatch.setattr(subprocess, "check_output", check_output)
    monkeypatch.setattr(upstream_plan, "verify_npm_attestation", lambda *args: None)
    write_inert_stock_archives(data)
    data.lock["packages"][ROOT]["bin"] = {"pi": "index.js"}
    data.lock["packages"][SIBLING]["integrity"] = sri(data.archives[SIBLING].read_bytes())
    reviewed = repin_lock(data.lock_path, data.pin, data.lock)
    reviewed = reviewed.model_copy(
        update={"npm": reviewed.npm.model_copy(update={"sha512": sha512(data.root.read_bytes()).hexdigest()})}
    )
    inventory = verify_core_inventory(
        data.package,
        data.lock_path,
        coding_archive=data.root,
        bundle=data.bundle,
        gh=data.gh,
        pin=reviewed,
        archives=data.archives,
    )
    graph = inventory.graph.model_dump_json().encode()
    reviewed_bytes = reviewed.model_dump_json().encode()
    graphs = {key: {"core": graph, "agent": graph} for key in runtime_lock.PLATFORMS}
    document: dict[str, Any] = {
        "source_sha": "a" * 40,
        "installer_sha": "b" * 40,
        "reviewed_pin_sha256": sha256(reviewed_bytes).hexdigest(),
        "declarations": ["npm:@earendil-works/pi-coding-agent@1.0.0"],
        "graph_sha256": {
            key: {"core": sha256(graph).hexdigest(), "agent": sha256(graph).hexdigest()}
            for key in runtime_lock.PLATFORMS
        },
    }
    npm = shutil.which("npm")
    assert npm is not None
    layout = Layout.from_env({}, tmp_path, None)
    kwargs: dict[str, Any] = {
        "installer_sha": "b" * 40,
        "reviewed_pin_bytes": reviewed_bytes,
        "graphs": graphs,
        "package": data.package,
        "lock": data.lock_path,
        "coding_archive": data.root,
        "bundle": data.bundle,
        "gh": data.gh,
        "core_archives": data.archives,
        "agent_archives": inventory.archives,
        "sibling_bundles": {},
        "layout": layout,
        "npm": npm,
    }
    return document, kwargs, layout


def stock_bytes(document: dict[str, Any], source: str) -> tuple[bytes, StackPin]:
    """Create one synthetic exact source-selected candidate."""
    snapshot = json.dumps(document | {"source_sha": source * 40}).encode()
    return snapshot, StackPin(
        schema_version=1, source_sha=source * 40, snapshot_sha256=sha256(snapshot).hexdigest()
    )


def alternate_stock_inputs(
    document: dict[str, Any], kwargs: dict[str, Any], tmp_path: Path, *, wrong_name: bool = False
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Select a different package and archive to expose mixed rollback state."""
    path = tmp_path / "alternate.tgz"
    manifest = {"name": "other" if wrong_name else "alternate-fixture", "version": "2.0.0"}
    with tarfile.open(path, "w:gz") as tar:
        for name, content in {
            "package.json": json.dumps(manifest).encode(),
            "index.js": b"// alternate\n",
        }.items():
            info = tarfile.TarInfo(f"package/{name}")
            info.size = len(content)
            tar.addfile(info, io.BytesIO(content))
    dependencies = {"alternate-fixture": "2.0.0"}
    graph = (
        runtime_lock.NpmGraph(
            manifest={"dependencies": dependencies},
            lock={
                "lockfileVersion": 3,
                "packages": {
                    "": {"dependencies": dependencies},
                    "node_modules/alternate-fixture": {
                        "version": "2.0.0",
                        "resolved": "https://registry.npmjs.org/alternate-fixture/-/alternate-fixture-2.0.0.tgz",
                        "integrity": sri(path.read_bytes()),
                    },
                },
            },
        )
        .model_dump_json()
        .encode()
    )
    graphs = {key: roots | {"agent": graph} for key, roots in kwargs["graphs"].items()}
    digests = {
        key: roots | {"agent": sha256(graph).hexdigest()} for key, roots in document["graph_sha256"].items()
    }
    return (
        document | {"declarations": ["npm:alternate-fixture@2.0.0"], "graph_sha256": digests},
        kwargs | {"graphs": graphs, "agent_archives": {"node_modules/alternate-fixture": path}},
    )


def stage_and_switch_stock(
    layout: Layout,
    snapshot: bytes,
    pin: StackPin,
    kwargs: dict[str, Any],
    name: str,
    *,
    post_check: Any = lambda path: None,
) -> bool:
    """Run one isolated synthetic stock switch under the real lock and journal."""
    with install.locked(layout) as held:
        staging = layout.root / "staging" / name
        journal = install.Journal(layout, layout.backups / name, anchors=held)
        return upstream_plan._transact_stock(
            snapshot,
            pin,
            staging=staging,
            journal=journal,
            consent=lambda plan: None,
            post_check=post_check,
            **kwargs,
        )


def exercise_stock_repeat_repairs(
    layout: Layout, pin: StackPin, kwargs: dict[str, Any], snapshot: bytes, tmp_path: Path
) -> None:
    """Require corrupt bytes, launcher and symlinked directories to trigger replay."""
    (layout.core(f"stock-{pin.snapshot_sha256}") / ROOT / "index.js").write_bytes(b"tampered")
    assert stage_and_switch_stock(layout, snapshot, pin, kwargs, "repair")
    assert (layout.core(f"stock-{pin.snapshot_sha256}") / ROOT / "index.js").read_bytes() == b"// inert\n"
    launcher = layout.core(f"stock-{pin.snapshot_sha256}") / "bin/pi"
    launcher.unlink()
    launcher.symlink_to("../node_modules/elsewhere")
    assert stage_and_switch_stock(layout, snapshot, pin, kwargs, "repair-launcher")
    bin_dir = launcher.parent
    bin_dir.rename(bin_dir.with_name("bin-old"))
    redirect = tmp_path / "redirected-bin"
    redirect.mkdir()
    (redirect / "pi").symlink_to("../node_modules/.bin/pi")
    bin_dir.symlink_to(redirect, target_is_directory=True)
    assert stage_and_switch_stock(layout, snapshot, pin, kwargs, "repair-bin-symlink")
    prefix = layout.core(f"stock-{pin.snapshot_sha256}")
    moved = prefix.with_name("saved-fixture")
    prefix.rename(moved)
    prefix.symlink_to(moved, target_is_directory=True)
    assert stage_and_switch_stock(layout, snapshot, pin, kwargs, "repair-symlink")
    assert not prefix.is_symlink()


@pytest.mark.parametrize("stop", ["package:npm", "state"])
def test_stock_upgrade_crash_and_retained_predecessor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stop: str
) -> None:
    """Recover an interrupted stock switch in a fresh process and replay retained predecessor."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    first, first_pin = stock_bytes(document, "a")
    upgrade_document, upgrade_kwargs = alternate_stock_inputs(document, kwargs, tmp_path)
    upgrade, upgrade_pin = stock_bytes(upgrade_document, "b")
    interrupted, interrupted_pin = stock_bytes(document, "c")
    assert stage_and_switch_stock(layout, first, first_pin, kwargs, "first")
    assert not stage_and_switch_stock(layout, first, first_pin, kwargs, "repeat")
    exercise_stock_repeat_repairs(layout, first_pin, kwargs, first, tmp_path)
    assert stage_and_switch_stock(layout, upgrade, upgrade_pin, upgrade_kwargs, "upgrade")
    assert (
        layout.agent_dir / "npm/node_modules/alternate-fixture/index.js"
    ).read_bytes() == b"// alternate\n"
    assert not (layout.agent_dir / "npm" / ROOT).exists()
    assert json.loads((layout.agent_dir / "settings.json").read_text())["packages"] == [
        "npm:alternate-fixture@2.0.0"
    ]
    prior_state = layout.state.read_bytes()
    prior_settings = (layout.agent_dir / "settings.json").read_bytes()
    prior_link = layout.link.readlink()

    def fail_post_check(path: Path) -> None:
        raise ValueError(f"Synthetic post-check failure: '{path}'")

    with pytest.raises(ValueError, match="post-check failure"):
        stage_and_switch_stock(
            layout, interrupted, interrupted_pin, kwargs, "failed", post_check=fail_post_check
        )
    assert layout.state.read_bytes() == prior_state
    assert layout.link.readlink() == prior_link
    assert not layout.journal.exists()
    payload = pickle.dumps((layout, interrupted, interrupted_pin, kwargs, stop))
    script = dedent("""\
        import os, pickle, sys
        from pi_release import install, upstream_plan
        layout, snapshot, pin, kwargs, stop = pickle.load(sys.stdin.buffer)
        upstream_plan.verify_npm_attestation = lambda *args: None
        with install.locked(layout) as held:
            staging = layout.root / 'staging' / 'crash'
            journal = install.Journal(layout, layout.backups / 'crash', anchors=held)
            upstream_plan._transact_stock(snapshot, pin, staging=staging, journal=journal,
                consent=lambda plan: None, post_check=lambda path: None, **kwargs,
                after_switch_step=lambda step: os._exit(77) if step == stop else None)
        os._exit(78)
    """)
    result = subprocess.run(
        [sys.executable, "-c", script], input=payload, capture_output=True, check=False, timeout=60
    )
    assert result.returncode == 77, result.stderr.decode()
    assert layout.journal.exists()
    recover_in_fresh_process(tmp_path)
    assert layout.state.read_bytes() == prior_state
    assert (layout.agent_dir / "settings.json").read_bytes() == prior_settings
    assert layout.link.readlink() == prior_link
    assert not layout.core(f"stock-{interrupted_pin.snapshot_sha256}").exists()
    assert (
        layout.agent_dir / "npm/node_modules/alternate-fixture/index.js"
    ).read_bytes() == b"// alternate\n"
    assert not (layout.agent_dir / "npm" / ROOT).exists()
    assert stage_and_switch_stock(layout, first, first_pin, kwargs, "restore")
    assert json.loads(layout.state.read_text())["snapshot_sha256"] == first_pin.snapshot_sha256
    assert layout.link.readlink() == layout.core(f"stock-{first_pin.snapshot_sha256}") / "bin/pi"


def configure_launcher_mutation(
    case: str,
    staging: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    graphs: dict[str, Any],
    layout: Layout,
) -> None:
    """Alter a staged fixture launcher after offline package replay."""
    original_install = upstream_plan.install_graph

    def alter_launcher(*args: Any, **extra: Any) -> None:
        original_install(*args, **extra)
        if args[1] != staging / "agent" / "npm":
            return
        if case == "selection-after-replay":
            graphs["linux-arm64"]["agent"] += b" "
            return
        if case == "target-after-replay":
            layout.agent_dir.mkdir(parents=True, exist_ok=True)
            (layout.agent_dir / "settings.json").write_text("{}")
            return
        bin_dir = staging / "core" / "bin"
        if case == "launcher":
            launcher = bin_dir / "pi"
            launcher.unlink()
            launcher.symlink_to("elsewhere")
        else:
            bin_dir.rename(staging / "core" / "bin-old")
            redirected = tmp_path / "redirected"
            redirected.mkdir()
            (redirected / "pi").symlink_to("../node_modules/.bin/pi")
            bin_dir.symlink_to(redirected, target_is_directory=True)

    monkeypatch.setattr(upstream_plan, "install_graph", alter_launcher)


def configure_target_change(layout: Layout, monkeypatch: pytest.MonkeyPatch) -> None:
    """Change settings after their original content was captured."""
    original_targets = upstream_plan._stock_originals

    def alter_before_consent(targets: tuple[Path, ...]) -> Any:
        captured = original_targets(targets)
        layout.agent_dir.mkdir(parents=True, exist_ok=True)
        (layout.agent_dir / "settings.json").write_text('{"external": true}')
        return captured

    monkeypatch.setattr(upstream_plan, "_stock_originals", alter_before_consent)


def stock_test_consent(
    case: str, kwargs: dict[str, Any], layout: Layout, staging: Path
) -> Callable[[install.Plan], None]:
    """Create the selected consent callback for synthetic change tests."""

    def consent(plan: install.Plan) -> None:
        if case == "consent-refuse":
            raise ValueError("Consent refused")
        if case == "staging-after-consent":
            staging.mkdir(parents=True)
            (staging / "foreign").touch()
        if case == "selection":
            kwargs["graphs"]["linux-x64"]["agent"] += b" "
        if case == "archive-after-consent":
            kwargs["agent_archives"][ROOT].write_bytes(b"changed after consent")
        if case == "target-after-consent":
            layout.agent_dir.mkdir(parents=True, exist_ok=True)
            (layout.agent_dir / "settings.json").write_text("{}")

    return consent


def configure_selection_change(monkeypatch: pytest.MonkeyPatch) -> None:
    """Return a different selection after the initial identity was admitted."""
    original_select = upstream_plan._select_stock_snapshot
    selections: list[upstream_plan._StockSelection] = []

    def changed_selection(*args: Any, **extra: Any) -> upstream_plan._StockSelection:
        selected = original_select(*args, **extra)
        selections.append(selected)
        return replace(selected, platform="wrong") if len(selections) == 2 else selected

    monkeypatch.setattr(upstream_plan, "_select_stock_snapshot", changed_selection)


@pytest.mark.parametrize(
    "case",
    [
        "journal",
        "journal-symlink",
        "selection",
        "selection-object",
        "consent-refuse",
        "staging-after-consent",
        "archive-after-consent",
        "target-after-consent",
        "target-before-consent",
        "selection-after-replay",
        "target-after-replay",
        "launcher",
        "bin-symlink",
        "staging",
        "filtered",
        "audit",
        "early-failure",
    ],
)
def test_stock_switch_rejects_or_rolls_back_invalid_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    """Refuse changed inputs and restore a transaction whose post-switch audit fails."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    if case == "filtered":
        document["declarations"] = [{"source": "npm:@earendil-works/pi-coding-agent@1.0.0", "skills": []}]
    snapshot, pin = stock_bytes(document, "a")
    with install.locked(layout) as anchors:
        staging = layout.root / "staging" / "case"
        journal = install.Journal(layout, layout.backups / "case", anchors=anchors)
        if case == "journal":
            journal.steps.append({})
        if case == "journal-symlink":
            layout.journal.symlink_to(layout.root / "missing-journal")
        if case == "staging":
            staging = tmp_path / "outside"
        if case == "audit":
            monkeypatch.setattr(upstream_plan, "_stock_is_ready", lambda *args, **extra: False)
        if case == "target-before-consent":
            configure_target_change(layout, monkeypatch)
        if case == "selection-object":
            configure_selection_change(monkeypatch)
        if case == "early-failure":

            def fail_placement(*args: Any, **extra: Any) -> None:
                raise ValueError("Synthetic pre-journal failure")

            monkeypatch.setattr(install, "_switch_placement", fail_placement)
        if case in {"launcher", "bin-symlink", "selection-after-replay", "target-after-replay"}:
            configure_launcher_mutation(
                case, staging, tmp_path, monkeypatch, graphs=kwargs["graphs"], layout=layout
            )

        consent = stock_test_consent(case, kwargs, layout, staging)
        if case == "filtered":
            assert upstream_plan._transact_stock(
                snapshot,
                pin,
                staging=staging,
                journal=journal,
                consent=consent,
                post_check=lambda path: None,
                **kwargs,
            )
            assert json.loads((layout.agent_dir / "subagents.json").read_text())["packageAgents"] is False
        else:
            with pytest.raises(
                (ValueError, OSError),
                match=r"journal|graph|archive|launcher|paths|post-switch|changed|Consent refused|empty",
            ):
                upstream_plan._transact_stock(
                    snapshot,
                    pin,
                    staging=staging,
                    journal=journal,
                    consent=consent,
                    post_check=lambda path: None,
                    **kwargs,
                )
            assert not layout.journal.exists()
            if case in {
                "selection",
                "selection-object",
                "consent-refuse",
                "archive-after-consent",
                "target-after-consent",
                "target-before-consent",
            }:
                assert not staging.exists()
            if case == "journal-symlink":
                assert layout.journal.is_symlink()
            if case == "bin-symlink":
                bin_dir = staging / "core" / "bin"
                bin_dir.unlink()
                (staging / "core" / "bin-old").rename(bin_dir)
            assert not layout.state.exists()


def test_stock_stage_rejects_mismatched_installed_package_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A graph-matching archive cannot impersonate a declared root package."""
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    document, kwargs = alternate_stock_inputs(document, kwargs, tmp_path, wrong_name=True)
    snapshot, pin = stock_bytes(document, "c")
    with pytest.raises(ValueError, match="installed package identity"):
        stage_and_switch_stock(layout, snapshot, pin, kwargs, "wrong-name")
    assert not layout.state.exists()
    assert not layout.journal.exists()


def test_stock_upgrade_can_replay_retained_fork_predecessor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Restore the separately captured complete predecessor as a new offline transaction."""
    predecessor, archives = predecessor_fixture(tmp_path / "predecessor", "1.0.0")
    document, kwargs, layout = make_stock_transaction_inputs(tmp_path, monkeypatch)
    npm = kwargs["npm"]
    with install.locked(layout) as anchors:
        staged = stage_predecessor(
            predecessor, archives, layout, layout.root / "staging/old", npm, anchors=anchors
        )
        old_tag = staged.verified.stack.core.tag
        plan = install.plan_install(layout, staged.verified)
        journal = install.Journal(layout, layout.backups / "old", anchors=anchors)
        install.switch(layout, staged.verified, plan, staged.agent, journal, staged_core=staged.core)
        journal.commit()
    old_settings = install.read_json(layout.agent_dir / "settings.json")
    old_subagents = install.read_json(layout.agent_dir / "subagents.json")
    snapshot, pin = stock_bytes(document, "b")
    assert stage_and_switch_stock(layout, snapshot, pin, kwargs, "stock")
    assert layout.link.readlink() == layout.core(f"stock-{pin.snapshot_sha256}") / "bin/pi"
    with install.locked(layout) as anchors:
        restored = stage_predecessor(
            predecessor, archives, layout, layout.root / "staging/restored", npm, anchors=anchors
        )
        restore_plan = install.plan_install(layout, restored.verified)
        journal = install.Journal(layout, layout.backups / "restored", anchors=anchors)
        install.switch(
            layout, restored.verified, restore_plan, restored.agent, journal, staged_core=restored.core
        )
        journal.commit()
    assert layout.link.readlink() == layout.core(old_tag) / "bin/pi"
    assert json.loads(layout.state.read_text())["source_sha"] == predecessor.pin.source_sha
    assert install.read_json(layout.agent_dir / "settings.json") == old_settings
    assert install.read_json(layout.agent_dir / "subagents.json") == old_subagents
    install.audit_runtime(restored.verified, "core", layout.core(old_tag))
    install.audit_runtime(restored.verified, "agent", layout.agent_dir / "npm")


@pytest.mark.parametrize("relative", ["coding_archive", "bundle", "gh"])
def test_relative_path_rejected_before_pair(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, relative: str
) -> None:
    """Reject each relative verifier input before checking a missing pair."""
    data = fixture(tmp_path, monkeypatch)
    monkeypatch.chdir(tmp_path)
    data.package.unlink()

    def refuse_gh(*args: Any, **kwargs: Any) -> str:
        """Reject a verifier invocation for a relative archive path."""
        raise AssertionError("gh must not run")

    monkeypatch.setattr("subprocess.check_output", refuse_gh)
    with pytest.raises(ValueError, match="absolute"):
        verify_core_inventory(
            data.package,
            data.lock_path,
            coding_archive=Path(data.root.name) if relative == "coding_archive" else data.root,
            bundle=Path(data.bundle.name) if relative == "bundle" else data.bundle,
            gh=Path(data.gh.name) if relative == "gh" else data.gh,
            pin=data.pin,
            archives=data.archives,
        )
