"""Test reviewed upstream asset identity without executing the downloaded files."""

from __future__ import annotations

import json
import subprocess
from hashlib import sha512
from typing import TYPE_CHECKING, Any

import pytest
from pi_release.upstream_inputs import (
    select_release_asset,
    verify_bytes,
    verify_install_pair,
    verify_npm_attestation,
)

if TYPE_CHECKING:
    from pathlib import Path


# Published SHA-256 example for the message `abc`.
ABC_SHA256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"


@pytest.mark.parametrize(
    ("payload", "error"),
    [(b"abc", None), (b"abd", "SHA-256 mismatch"), (b"abcd", "size mismatch")],
)
def test_verify_bytes(tmp_path: Path, payload: bytes, error: str | None) -> None:
    """Accept matching bytes and reject either kind of mismatch."""
    asset = tmp_path / "asset.tar.gz"
    asset.write_bytes(payload)
    if error is None:
        verify_bytes(asset, size=3, sha256=ABC_SHA256)
    else:
        with pytest.raises(ValueError, match=error):
            verify_bytes(asset, size=3, sha256=ABC_SHA256)


def test_verify_bytes_requires_asset(tmp_path: Path) -> None:
    """Refuse to treat unavailable evidence as a byte match."""
    with pytest.raises(FileNotFoundError):
        verify_bytes(tmp_path / "absent.tar.gz", size=3, sha256=ABC_SHA256)


def test_release_selection() -> None:
    """Require the exact release, unique name, ID, size and digest."""
    asset = {"name": "a", "id": 2, "size": 3, "digest": f"sha256:{ABC_SHA256}"}
    pin = {"release_id": 1, "tag": "v1", "assets": {"a": {"id": 2, "size": 3, "sha256": ABC_SHA256}}}
    release = {"id": 1, "tag_name": "v1", "assets": [asset]}
    assert select_release_asset(release, pin, "a") == asset
    for bad in (
        release | {"id": 0},
        release | {"tag_name": "v2"},
        release | {"assets": None},
        release | {"assets": []},
        release | {"assets": [asset, asset]},
        *(
            release | {"assets": [asset | {key: value}]}
            for key, value in (("id", 0), ("size", 0), ("digest", "sha256:bad"))
        ),
    ):
        with pytest.raises(ValueError, match=r"Release|release"):
            select_release_asset(bad, pin, "a")
    with pytest.raises(KeyError):
        select_release_asset(release, pin, "unknown")


def test_install_pair(tmp_path: Path) -> None:
    """Both files must match their reviewed identity independently."""
    package, lock = tmp_path / "package", tmp_path / "lock"
    package.write_bytes(b"abc")
    lock.write_bytes(b"abc")
    spec = {"size": 3, "sha256": ABC_SHA256}
    pin = {
        "assets": {
            "pi-coding-agent-install-package.json": spec,
            "pi-coding-agent-install-package-lock.json": spec,
        }
    }
    verify_install_pair(package, lock, pin)
    lock.write_bytes(b"abd")
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        verify_install_pair(package, lock, pin)


def test_npm_attestation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Require gh success, fixed verification policy and matching verified subject."""
    pin = {
        "repository": "owner/repo",
        "tag": "v1",
        "commit": "abc",
        "npm": {
            "signer_workflow": "owner/repo/.github/workflows/build.yml",
            "subject": "pkg:npm/example@1",
            "sha512": sha512(b"abc").hexdigest(),
        },
    }
    statement = {
        "predicateType": "https://slsa.dev/provenance/v1",
        "subject": [{"name": "pkg:npm/example@1", "digest": {"sha512": sha512(b"abc").hexdigest()}}],
    }
    responses: list[Any] = [[{"verificationResult": {"statement": statement}}]]
    calls: list[list[str]] = []
    monkeypatch.setenv("GH_TOKEN", "synthetic-token")
    monkeypatch.setenv("GITHUB_TOKEN", "synthetic-token")

    def run(cmd: list[str], **kwargs: Any) -> str:
        calls.append(cmd)
        assert kwargs["timeout"] == 60
        assert "GH_TOKEN" not in kwargs["env"]
        assert "GITHUB_TOKEN" not in kwargs["env"]
        return json.dumps(responses[0])

    monkeypatch.setattr(subprocess, "check_output", run)
    artifact, bundle, gh = tmp_path / "npm.tgz", tmp_path / "bundle.json", tmp_path / "gh"
    artifact.write_bytes(b"abc")
    verify_npm_attestation(artifact, bundle, gh, pin)
    assert calls == [
        [
            str(gh),
            "attestation",
            "verify",
            str(artifact),
            "--bundle",
            str(bundle),
            "--repo",
            "owner/repo",
            "--signer-workflow",
            "owner/repo/.github/workflows/build.yml",
            "--source-ref",
            "refs/tags/v1",
            "--source-digest",
            "abc",
            "--deny-self-hosted-runners",
            "--digest-alg",
            "sha512",
            "--predicate-type",
            "https://slsa.dev/provenance/v1",
            "--format",
            "json",
        ]
    ]
    for response in (
        [],
        [{}],
        [{"verificationResult": {"statement": statement | {"predicateType": "bad"}}}],
        [{"verificationResult": {"statement": statement | {"subject": []}}}],
        [
            {
                "verificationResult": {
                    "statement": statement
                    | {"subject": [{"name": "pkg:npm/example@1", "digest": {"sha512": "bad"}}]}
                }
            }
        ],
    ):
        responses[0] = response
        with pytest.raises(ValueError, match=r"attestation|Attestation"):
            verify_npm_attestation(artifact, bundle, gh, pin)
    with pytest.raises(ValueError, match="absolute"):
        verify_npm_attestation(artifact, bundle, tmp_path.relative_to(tmp_path) / "gh", pin)

    responses[0] = [
        {
            "verificationResult": {
                "statement": statement
                | {
                    "subject": [
                        statement["subject"][0],
                        {"name": "other", "digest": {"sha512": sha512(b"other").hexdigest()}},
                    ]
                }
            }
        }
    ]
    verify_npm_attestation(artifact, bundle, gh, pin)
    artifact.write_bytes(b"other")
    previous_calls = len(calls)
    with pytest.raises(ValueError, match="SHA-512 mismatch"):
        verify_npm_attestation(artifact, bundle, gh, pin)
    assert len(calls) == previous_calls
    artifact.write_bytes(b"abc")

    def fail(cmd: list[str], **kwargs: Any) -> str:
        raise subprocess.CalledProcessError(1, cmd)

    monkeypatch.setattr(subprocess, "check_output", fail)
    with pytest.raises(subprocess.CalledProcessError):
        verify_npm_attestation(artifact, bundle, gh, pin)

    def timeout(cmd: list[str], **kwargs: Any) -> str:
        raise subprocess.TimeoutExpired(cmd, kwargs["timeout"])

    monkeypatch.setattr(subprocess, "check_output", timeout)
    with pytest.raises(subprocess.TimeoutExpired):
        verify_npm_attestation(artifact, bundle, gh, pin)

    def invalid_json(cmd: list[str], **kwargs: Any) -> str:
        return "{"

    monkeypatch.setattr(subprocess, "check_output", invalid_json)
    with pytest.raises(ValueError, match="Invalid verified attestation output"):
        verify_npm_attestation(artifact, bundle, gh, pin)
    artifact.unlink()
    with pytest.raises(FileNotFoundError):
        verify_npm_attestation(artifact, bundle, gh, pin)
