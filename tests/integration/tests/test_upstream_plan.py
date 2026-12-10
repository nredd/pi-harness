"""Exercise the nonshipping pinned-lock archive inventory boundary."""

from __future__ import annotations

import io
import json
import tarfile
from hashlib import sha256, sha512
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from pathlib import Path

import pytest
from pi_release.runtime_lock import RuntimeLockError, sri
from pi_release.upstream_inputs import ReviewedAsset, ReviewedPin
from pi_release.upstream_plan import verify_core_inventory
from pydantic import ValidationError

ROOT = "node_modules/@earendil-works/pi-coding-agent"
SIBLING = "node_modules/@earendil-works/pi-ai"


def archive(path: Path) -> None:
    """Create a harmless synthetic npm archive."""
    with tarfile.open(path, "w:gz") as tar:
        contents = b"{}"
        info = tarfile.TarInfo("package/package.json")
        info.size = len(contents)
        tar.addfile(info, io.BytesIO(contents))


def fixture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Any, ...]:
    """Create reviewed local inputs and stub only the gh subprocess."""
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
        assert cmd[0] == str(gh)
        assert cmd[1:3] == ["attestation", "verify"]
        return json.dumps(response)

    monkeypatch.setattr("subprocess.check_output", gh_only)
    return package_path, lock_path, root, bundle, gh, pin, {SIBLING: sibling}, manifest, lock


def repin_lock(path: Path, pin: ReviewedPin, lock: dict[str, Any]) -> ReviewedPin:
    """Model a different reviewed lock, never derive integrity from archive bytes."""
    path.write_text(json.dumps(lock))
    original = pin.assets["pi-coding-agent-install-package-lock.json"]
    asset = ReviewedAsset(
        id=original.id, size=path.stat().st_size, sha256=sha256(path.read_bytes()).hexdigest()
    )
    return pin.model_copy(
        update={"assets": pin.assets | {"pi-coding-agent-install-package-lock.json": asset}}
    )


def test_verified_inventory_preserves_pinned_graph(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Preserve pinned edges and overrides while binding the attested archive."""
    package, lock_path, root, bundle, gh, pin, archives, manifest, lock = fixture(tmp_path, monkeypatch)
    before = set(tmp_path.iterdir())
    result = verify_core_inventory(
        package, lock_path, coding_archive=root, bundle=bundle, gh=gh, pin=pin, archives=archives
    )
    assert result.graph.manifest == {key: value for key, value in manifest.items() if key != "description"}
    assert result.graph.lock["packages"][ROOT] == lock["packages"][ROOT] | {
        "integrity": sri(root.read_bytes())
    }
    assert result.graph.lock["packages"][SIBLING] == lock["packages"][SIBLING]
    assert result.archives == archives | {ROOT: root}
    assert set(tmp_path.iterdir()) == before


@pytest.mark.parametrize("target", ["package", "lock", "root", "sibling", "missing_archive"])
def test_substituted_or_missing_input_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: str
) -> None:
    """Reject substituted inputs or an incomplete archive inventory."""
    package, lock, root, bundle, gh, pin, archives, _, _ = fixture(tmp_path, monkeypatch)
    if target == "missing_archive":
        archives.clear()
    else:
        {"package": package, "lock": lock, "root": root, "sibling": archives[SIBLING]}[target].write_bytes(
            b"substituted"
        )
    with pytest.raises((ValueError, ValidationError)):
        verify_core_inventory(
            package, lock, coding_archive=root, bundle=bundle, gh=gh, pin=pin, archives=archives
        )


@pytest.mark.parametrize(
    "failure", ["missing_sri", "origin", "root_sri", "subject", "missing_file", "false_bundle"]
)
def test_untrusted_lock_or_archive_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    """Reject missing pinned integrity, incompatible origins and mismatched identities."""
    package, lock_path, root, bundle, gh, pin, archives, _, lock = fixture(tmp_path, monkeypatch)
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
        archives.clear()
    else:
        archives[SIBLING].unlink()
    pin = repin_lock(lock_path, pin, lock)
    with pytest.raises((ValueError, ValidationError, FileNotFoundError, RuntimeLockError)):
        verify_core_inventory(
            package, lock_path, coding_archive=root, bundle=bundle, gh=gh, pin=pin, archives=archives
        )
