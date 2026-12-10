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
from typing import TYPE_CHECKING, Any

from pi_release.release import child_environment

if TYPE_CHECKING:
    from pathlib import Path


def select_release_asset(release: dict[str, Any], pin: dict[str, Any], name: str) -> dict[str, Any]:
    """Select exactly one reviewed asset from the pinned release metadata."""
    if release.get("id") != pin["release_id"] or release.get("tag_name") != pin["tag"]:
        raise ValueError("Release identity mismatch")
    expected = pin["assets"][name]
    assets = release.get("assets")
    if not isinstance(assets, list):
        raise ValueError("Invalid release assets")
    matches = [asset for asset in assets if isinstance(asset, dict) and asset.get("name") == name]
    if len(matches) != 1:
        raise ValueError("Release asset selection is ambiguous or missing")
    asset = matches[0]
    if (
        asset.get("id") != expected["id"]
        or asset.get("size") != expected["size"]
        or asset.get("digest") != f"sha256:{expected['sha256']}"
    ):
        raise ValueError("Release asset identity mismatch")
    return asset


def verify_install_pair(package: Path, lock: Path, pin: dict[str, Any]) -> None:
    """Verify the install pair against reviewed bytes associated with the pinned commit.

    This verifies bytes only; it does not authenticate their transport or producer.
    """
    for path, name in (
        (package, "pi-coding-agent-install-package.json"),
        (lock, "pi-coding-agent-install-package-lock.json"),
    ):
        expected = pin["assets"][name]
        verify_bytes(path, size=expected["size"], sha256=expected["sha256"])


def verify_npm_attestation(artifact: Path, bundle: Path, gh: Path, pin: dict[str, Any]) -> None:
    """Authenticate an npm artifact with gh and check its verified statement subject.

    `gh` must be a trusted absolute executable. The caller must protect the artifact,
    bundle, executable and reviewed pin from concurrent modification throughout the call
    and until any subsequent use of the artifact.
    """
    if not gh.is_absolute():
        raise ValueError("`gh` must be an absolute path")
    npm = pin["npm"]
    with artifact.open("rb") as source:
        if file_digest(source, "sha512").hexdigest() != npm["sha512"]:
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
            pin["repository"],
            "--signer-workflow",
            npm["signer_workflow"],
            "--source-ref",
            f"refs/tags/{pin['tag']}",
            "--source-digest",
            pin["commit"],
            "--deny-self-hosted-runners",
            "--digest-alg",
            "sha512",
            "--predicate-type",
            "https://slsa.dev/provenance/v1",
            "--format",
            "json",
        ],
        text=True,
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
        if not isinstance(subjects, list) or not any(
            isinstance(subject, dict)
            and subject.get("name") == npm["subject"]
            and subject.get("digest") == {"sha512": npm["sha512"]}
            for subject in subjects
        ):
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
    with path.open("rb") as artifact:
        actual_size = fstat(artifact.fileno()).st_size
        if actual_size != size:
            raise ValueError(f"Asset size mismatch for '{path.name}': got {actual_size}, expected {size}")
        if file_digest(artifact, "sha256").hexdigest() != sha256:
            raise ValueError(f"Asset SHA-256 mismatch for '{path.name}'")
