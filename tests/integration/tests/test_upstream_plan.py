"""Exercise the nonshipping pinned-lock archive inventory boundary."""

from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
import tarfile
from dataclasses import dataclass
from hashlib import sha256, sha512
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from pi_release import runtime_lock, upstream_plan
from pi_release.runtime_lock import RuntimeLockError, sri
from pi_release.upstream_inputs import ArchiveAlias, ReviewedAsset, ReviewedNpm, ReviewedPin
from pi_release.upstream_plan import stage_core_inventory, verify_core_inventory, verify_reviewed_sibling
from pydantic import ValidationError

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
