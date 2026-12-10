"""Exercise the nonshipping pinned-lock archive inventory boundary."""

from __future__ import annotations

import io
import json
import tarfile
from hashlib import sha256, sha512
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from pi_release import upstream_plan
from pi_release.runtime_lock import RuntimeLockError, sri
from pi_release.upstream_inputs import ReviewedAsset, ReviewedPin
from pi_release.upstream_plan import verify_core_inventory
from pydantic import ValidationError

ROOT = "node_modules/@earendil-works/pi-coding-agent"
SIBLING = "node_modules/@earendil-works/pi-ai"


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
            )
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
    calls: list[tuple[Path, bool]] = []
    monkeypatch.setattr(
        upstream_plan, "validate_archive", lambda path, *, strict_paths: calls.append((path, strict_paths))
    )
    verify_core_inventory(
        package, lock, coding_archive=root, bundle=Path("/bundle"), gh=Path("/gh"), pin=pin, archives={}
    )
    assert calls == [(root, True)]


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


def fixture(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[Path, Path, Path, Path, Path, ReviewedPin, dict[str, Path], dict[str, Any], dict[str, Any]]:
    """Create reviewed local inputs and stub only the gh subprocess.

    Parameters:
        tmp_path (Path): isolated fixture directory.
        monkeypatch (pytest.MonkeyPatch): subprocess replacement owner.

    Returns:
        tuple: pair, root archive, bundle, gh, pin, sibling paths, manifest and lock.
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
        """Accept only the gh attestation call and return its synthetic statement."""
        assert cmd[0] == str(gh)
        assert cmd[1:3] == ["attestation", "verify"]
        return json.dumps(response)

    monkeypatch.setattr("subprocess.check_output", gh_only)
    return package_path, lock_path, root, bundle, gh, pin, {SIBLING: sibling}, manifest, lock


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


@pytest.mark.parametrize(
    "target", ["package", "lock", "root", "sibling", "missing_archive", "root_directory"]
)
def test_substituted_or_missing_input_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: str
) -> None:
    """Reject substituted inputs or an incomplete archive inventory."""
    package, lock, root, bundle, gh, pin, archives, _, _ = fixture(tmp_path, monkeypatch)
    if target == "missing_archive":
        archives.clear()
    elif target == "root_directory":
        root = tmp_path
    else:
        {"package": package, "lock": lock, "root": root, "sibling": archives[SIBLING]}[target].write_bytes(
            b"substituted"
        )

    def refuse_gh(*args: Any, **kwargs: Any) -> str:
        """Reject a verifier invocation for a bad local input."""
        raise AssertionError("gh must not run for invalid local inputs")

    monkeypatch.setattr("subprocess.check_output", refuse_gh)
    with pytest.raises((ValueError, ValidationError, FileNotFoundError)):
        verify_core_inventory(
            package, lock, coding_archive=root, bundle=bundle, gh=gh, pin=pin, archives=archives
        )


@pytest.mark.parametrize(
    "failure", ["missing_sri", "origin", "root_sri", "subject", "missing_file", "false_bundle", "directory"]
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
    elif failure == "directory":
        archives[SIBLING] = tmp_path
    else:
        archives[SIBLING].unlink()
    pin = repin_lock(lock_path, pin, lock)

    def refuse_gh(*args: Any, **kwargs: Any) -> str:
        """Reject a verifier invocation for invalid local inputs."""
        raise AssertionError("gh must not run for invalid local inputs")

    monkeypatch.setattr("subprocess.check_output", refuse_gh)
    with pytest.raises((ValueError, ValidationError, FileNotFoundError, RuntimeLockError)):
        verify_core_inventory(
            package, lock_path, coding_archive=root, bundle=bundle, gh=gh, pin=pin, archives=archives
        )


def test_resolves_archive_symlinks_and_streams(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Resolve local archive paths and avoid unbounded archive reads."""
    package, lock, root, bundle, gh, pin, archives, _, _ = fixture(tmp_path, monkeypatch)
    sibling = archives[SIBLING]
    link = tmp_path / "sibling-link"
    link.symlink_to(sibling)
    archives[SIBLING] = link
    monkeypatch.setattr(Path, "read_bytes", lambda self: pytest.fail("unbounded archive read"))
    result = verify_core_inventory(
        package, lock, coding_archive=root, bundle=bundle, gh=gh, pin=pin, archives=archives
    )
    assert result.archives[SIBLING] == sibling.resolve()


def test_relative_coding_archive_rejected_before_gh(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the absolute coding archive contract even when a relative file exists."""
    package, lock, root, bundle, gh, pin, archives, _, _ = fixture(tmp_path, monkeypatch)
    monkeypatch.chdir(tmp_path)

    def refuse_gh(*args: Any, **kwargs: Any) -> str:
        """Reject a verifier invocation for a relative archive path."""
        raise AssertionError("gh must not run")

    monkeypatch.setattr("subprocess.check_output", refuse_gh)
    with pytest.raises(ValueError, match="absolute"):
        verify_core_inventory(
            package, lock, coding_archive=Path(root.name), bundle=bundle, gh=gh, pin=pin, archives=archives
        )
