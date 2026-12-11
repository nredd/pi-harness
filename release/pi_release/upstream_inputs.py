"""Check reviewed upstream Pi inputs without installing or executing them.

References:
    https://github.com/earendil-works/pi/releases/tag/v1.9.0
"""

from __future__ import annotations

import json
import os
import subprocess
from hashlib import file_digest
from os import fstat
from pathlib import PurePosixPath
from typing import TYPE_CHECKING, Any, Self, TypedDict

from pydantic import BaseModel, ConfigDict, Field, model_validator

from pi_release.release import child_environment
from pi_release.runtime_lock import SRI

if TYPE_CHECKING:
    from pathlib import Path


class ReviewedAsset(BaseModel):
    """Reviewed asset byte and API identity."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    id: int = Field(gt=0, description="Reviewed release asset ID.")
    size: int = Field(ge=0, description="Reviewed asset byte length.")
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$", description="Reviewed asset SHA-256.")


class ReviewedNpm(BaseModel):
    """Reviewed npm subject and producer identity."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    subject: str = Field(min_length=1, description="Expected signed npm subject.")
    sha512: str = Field(pattern=r"^[0-9a-f]{128}$", description="Reviewed npm artifact SHA-512.")
    signer_workflow: str = Field(min_length=1, description="Expected producer workflow.")


class ArchiveAlias(BaseModel):
    """Reviewed identical-alias record bound to one locked archive's original SRI.

    Exactly two raw member names may normalize to one path, and only when both are regular files
    with these exact bytes and tar metadata. Anything else stays a rejected duplicate.
    """

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    integrity: str = Field(pattern=SRI.pattern, description="Original archive SRI this record is bound to.")
    names: tuple[str, str] = Field(description="The two exact raw member names that alias one path.")
    size: int = Field(ge=0, description="Reviewed member byte length.")
    sha512: str = Field(pattern=r"^[0-9a-f]{128}$", description="Reviewed member content SHA-512.")
    mode: int = Field(ge=0, description="Reviewed tar mode.")
    uid: int = Field(ge=0, description="Reviewed tar owner ID.")
    gid: int = Field(ge=0, description="Reviewed tar group ID.")
    uname: str = Field(description="Reviewed tar owner name.")
    gname: str = Field(description="Reviewed tar group name.")
    mtime: int = Field(ge=0, description="Reviewed tar modification time.")

    @model_validator(mode="after")
    def validate_names(self) -> Self:
        """Require two distinct raw names that share one normalized path.

        Returns:
            Self: the validated record.

        Raises:
            ValueError: the names are equal, unsafe, or do not alias one path.
        """
        first, second = (PurePosixPath(name).parts for name in self.names)
        if self.names[0] == self.names[1] or first != second or not first or ".." in first:
            raise ValueError("`names` must be two distinct raw names of one safe normalized path")
        return self


class ReviewedPin(BaseModel):
    """Validated reviewed release inputs, not producer authentication."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    repository: str = Field(min_length=1, description="Expected upstream repository.")
    commit: str = Field(pattern=r"^[0-9a-f]{40}$", description="Reviewed source commit.")
    tag: str = Field(min_length=1, description="Reviewed release tag.")
    release_id: int = Field(gt=0, description="Reviewed GitHub release ID.")
    npm: ReviewedNpm = Field(description="Reviewed npm artifact and producer.")
    siblings: dict[str, ReviewedNpm] = Field(
        default_factory=dict, description="Reviewed sibling npm identities by lock key."
    )
    aliases: dict[str, ArchiveAlias] = Field(
        default_factory=dict, description="Reviewed identical-alias records by lock key."
    )
    assets: dict[str, ReviewedAsset] = Field(min_length=1, description="Reviewed release assets by name.")


def _regular_file(path: Path) -> Path:
    """Resolve a local input and require an existing regular file."""
    resolved = path.resolve(strict=True)
    if not resolved.is_file():
        raise FileNotFoundError(f"Expected regular file: '{resolved}'")
    return resolved


class SelectedAsset(TypedDict):
    """Validated selected release asset identity."""

    name: str
    id: int
    size: int
    digest: str


def select_release_asset(release: dict[str, Any], pin: ReviewedPin, name: str) -> SelectedAsset:
    """Select a unique asset matching a reviewed pin.

    Parameters:
        release (dict[str, Any]): untrusted release metadata.
        pin (ReviewedPin): reviewed release identity.
        name (str): pinned asset name.

    Returns:
        SelectedAsset: validated asset identity.

    Raises:
        KeyError: asset name is not pinned.
        ValueError: release or selected asset does not match.
    """
    if (
        type(release.get("id")) is not int
        or release.get("id") != pin.release_id
        or release.get("tag_name") != pin.tag
    ):
        raise ValueError("Release identity mismatch")
    expected = pin.assets[name]
    assets = release.get("assets")
    if not isinstance(assets, list):
        raise ValueError("Invalid release assets")
    matches = [asset for asset in assets if isinstance(asset, dict) and asset.get("name") == name]
    if len(matches) != 1:
        raise ValueError("Release asset selection is ambiguous or missing")
    asset = matches[0]
    if (
        type(asset.get("id")) is not int
        or type(asset.get("size")) is not int
        or asset.get("id") != expected.id
        or asset.get("size") != expected.size
        or asset.get("digest") != f"sha256:{expected.sha256}"
    ):
        raise ValueError("Release asset identity mismatch")
    return {"name": name, "id": expected.id, "size": expected.size, "digest": f"sha256:{expected.sha256}"}


def verify_install_pair(package: Path, lock: Path, pin: ReviewedPin) -> None:
    """Verify the install pair against reviewed bytes associated with the pinned commit.

    This verifies bytes only; it does not authenticate their transport or producer.

    Parameters:
        package (Path): local package manifest.
        lock (Path): local package lock.
        pin (ReviewedPin): reviewed identities.

    Raises:
        KeyError: an install pair identity is missing from the pin.
        OSError: an input cannot be read.
        ValueError: an input does not match its identity.
    """
    for path, name in (
        (package, "pi-coding-agent-install-package.json"),
        (lock, "pi-coding-agent-install-package-lock.json"),
    ):
        expected = pin.assets[name]
        verify_bytes(path, size=expected.size, sha256=expected.sha256)


def verify_npm_attestation(artifact: Path, bundle: Path, gh: Path, pin: ReviewedPin) -> None:
    """Authenticate an npm artifact with gh and check its verified statement subject.

    `gh` must be a trusted absolute executable. The caller must protect the artifact,
    bundle, executable and reviewed pin from concurrent modification throughout the call
    and until any subsequent use of the artifact.

    Parameters:
        artifact (Path): absolute path to the npm tarball.
        bundle (Path): absolute path to the attestation bundle.
        gh (Path): absolute path to trusted gh executable.
        pin (ReviewedPin): reviewed producer and subject identity.

    Raises:
        OSError: an input or executable cannot be accessed.
        ValueError: a path, artifact, or verified statement does not match.
        subprocess.CalledProcessError: gh rejects verification.
        subprocess.TimeoutExpired: gh exceeds the timeout.
    """
    if not gh.is_absolute() or not artifact.is_absolute() or not bundle.is_absolute():
        raise ValueError("`gh`, `artifact`, and `bundle` must be absolute paths")
    artifact = _regular_file(artifact)
    bundle = _regular_file(bundle)
    gh = _regular_file(gh)
    npm = pin.npm
    with artifact.open("rb") as source:
        if file_digest(source, "sha512").hexdigest() != npm.sha512:
            raise ValueError(f"Artifact SHA-512 mismatch for '{artifact.name}'")
    result = subprocess.check_output(
        [
            str(gh),
            "attestation",
            "verify",
            str(artifact),
            "--bundle",
            str(bundle),
            "--repo",
            pin.repository,
            "--signer-workflow",
            npm.signer_workflow,
            "--source-ref",
            f"refs/tags/{pin.tag}",
            "--source-digest",
            pin.commit,
            "--deny-self-hosted-runners",
            "--digest-alg",
            "sha512",
            "--predicate-type",
            "https://slsa.dev/provenance/v1",
            "--format",
            "json",
        ],
        text=True,
        # Keep stdout pure JSON; never log untrusted verifier diagnostics.
        stderr=subprocess.PIPE,
        timeout=60,
        env=child_environment(os.environ, github_tokens=False),
    )
    try:
        verified = json.loads(result)
        if not isinstance(verified, list) or len(verified) != 1:
            raise ValueError("Expected exactly one verified attestation")
        statement = verified[0]["verificationResult"]["statement"]
        if statement["predicateType"] != "https://slsa.dev/provenance/v1":
            raise ValueError("Attestation predicate mismatch")
        subjects = statement["subject"]
        if not isinstance(subjects, list):
            raise ValueError("Attestation subject mismatch")
        matching = [
            subject
            for subject in subjects
            if isinstance(subject, dict) and subject.get("name") == npm.subject
        ]
        if not matching or any(subject.get("digest") != {"sha512": npm.sha512} for subject in matching):
            raise ValueError("Attestation subject mismatch")
    except (KeyError, TypeError, IndexError, json.JSONDecodeError) as e:
        raise ValueError("Invalid verified attestation output") from e


def verify_bytes(path: Path, *, size: int, sha256: str) -> None:
    """Require exact agreement with a reviewed size and SHA-256, not producer provenance.

    Parameters:
        path (Path): local artifact to read without unpacking or executing it.
        size (int): reviewed byte length.
        sha256 (str): reviewed lowercase hex digest.

    Raises:
        OSError: the artifact could not be opened or read.
        ValueError: the byte length or digest disagrees with the reviewed input.
    """
    path = _regular_file(path)
    with path.open("rb") as artifact:
        actual_size = fstat(artifact.fileno()).st_size
        if actual_size != size:
            raise ValueError(f"Asset size mismatch for '{path.name}': got {actual_size}, expected {size}")
        if file_digest(artifact, "sha256").hexdigest() != sha256:
            raise ValueError(f"Asset SHA-256 mismatch for '{path.name}'")
