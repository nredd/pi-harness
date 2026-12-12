"""Test reviewed upstream asset identity without executing the downloaded files."""

from __future__ import annotations

import json
import subprocess
from hashlib import sha256, sha512
from pathlib import Path
from typing import Any

import pytest
from pi_release.upstream_inputs import (
    ReviewedPin,
    select_release_asset,
    verify_bytes,
    verify_install_pair,
    verify_npm_attestation,
)
from pydantic import ValidationError

# Published SHA-256 example for the message `abc`.
ABC_SHA256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"


def reviewed_pin(**overrides: Any) -> ReviewedPin:
    """Build a validated synthetic reviewed pin."""
    data = {
        "repository": "owner/repo",
        "tag": "v1",
        "commit": "a" * 40,
        "release_id": 1,
        "npm": {
            "signer_workflow": "owner/repo/.github/workflows/build.yml",
            "subject": "pkg:npm/example@1",
            "sha512": sha512(b"abc").hexdigest(),
        },
        "assets": {"a": {"id": 2, "size": 3, "sha256": ABC_SHA256}},
    }
    return ReviewedPin.model_validate(data | overrides)


def test_reviewed_pin_validation() -> None:
    """Load the reviewed file and reject malformed typed identities."""
    path = Path(__file__).resolve().parents[3] / "release/upstream/pi-1.9.0.json"
    pin = ReviewedPin.model_validate_json(path.read_text())
    assert pin.tag == "v1.9.0"
    assert sorted(pin.aliases) == ["node_modules/agent-base", "node_modules/https-proxy-agent"]
    assert {tuple(record.names) for record in pin.aliases.values()} == {
        ("package/./dist/index.js", "package/dist/index.js")
    }
    for overrides in (
        {"commit": "abc"},
        {"release_id": True},
        {"assets": {}},
        {"npm": {"subject": "x", "sha512": "bad", "signer_workflow": "x"}},
    ):
        with pytest.raises(ValidationError):
            reviewed_pin(**overrides)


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
    for path in (tmp_path / "absent.tar.gz", tmp_path):
        with pytest.raises(FileNotFoundError):
            verify_bytes(path, size=3, sha256=ABC_SHA256)


def test_resolves_regular_file_symlinks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Pass resolved regular paths to gh and accept a resolved byte input."""
    artifact, bundle, gh = (tmp_path / name for name in ("artifact", "bundle", "gh"))
    artifact.write_bytes(b"abc")
    bundle.touch()
    gh.touch()
    links = [tmp_path / f"link-{path.name}" for path in (artifact, bundle, gh)]
    for link, path in zip(links, (artifact, bundle, gh), strict=True):
        link.symlink_to(path)
    verify_bytes(links[0], size=3, sha256=ABC_SHA256)

    def run(cmd: list[str], **kwargs: Any) -> str:
        assert cmd[0] == str(gh.resolve())
        assert cmd[3] == str(artifact.resolve())
        assert cmd[5] == str(bundle.resolve())
        raise subprocess.CalledProcessError(1, cmd)

    monkeypatch.setattr(subprocess, "check_output", run)
    with pytest.raises(subprocess.CalledProcessError):
        verify_npm_attestation(links[0], links[1], links[2], reviewed_pin())


def test_release_selection() -> None:
    """Require the exact release, unique name, ID, size and digest."""
    asset = {"name": "a", "id": 2, "size": 3, "digest": f"sha256:{ABC_SHA256}"}
    pin = reviewed_pin()
    release = {"id": 1, "tag_name": "v1", "assets": [asset]}
    assert select_release_asset(release, pin, "a") == asset
    for bad in (
        release | {"id": 0},
        release | {"id": 1.0},
        release | {"tag_name": "v2"},
        release | {"assets": None},
        release | {"assets": []},
        release | {"assets": [asset, asset]},
        *(
            release | {"assets": [asset | {key: value}]}
            for key, value in (("id", 0), ("id", 2.0), ("size", 0), ("size", 3.0), ("digest", "sha256:bad"))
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
    lock.write_bytes(b"def")
    pin = reviewed_pin(
        assets={
            "pi-coding-agent-install-package.json": {"id": 1, "size": 3, "sha256": ABC_SHA256},
            "pi-coding-agent-install-package-lock.json": {
                "id": 2,
                "size": 3,
                "sha256": sha256(b"def").hexdigest(),
            },
        }
    )
    verify_install_pair(package, lock, pin)
    package.write_bytes(b"def")
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        verify_install_pair(package, lock, pin)
    package.write_bytes(b"abc")
    lock.write_bytes(b"abc")
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        verify_install_pair(package, lock, pin)


def test_npm_attestation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Require gh success, fixed verification policy and matching verified subject."""
    pin = reviewed_pin()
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
    bundle.touch()
    gh.touch()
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
            "a" * 40,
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
        [{"verificationResult": {"statement": statement | {"subject": None}}}],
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
    relative = tmp_path.relative_to(tmp_path) / "relative"
    for args in ((artifact, bundle, relative), (relative, bundle, gh), (artifact, relative, gh)):
        with pytest.raises(ValueError, match="absolute"):
            verify_npm_attestation(*args, pin)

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
    responses[0] = [
        {
            "verificationResult": {
                "statement": statement
                | {
                    "subject": [
                        statement["subject"][0],
                        {"name": "pkg:npm/example@1", "digest": {"sha512": sha512(b"other").hexdigest()}},
                    ]
                }
            }
        }
    ]
    with pytest.raises(ValueError, match="Attestation subject mismatch"):
        verify_npm_attestation(artifact, bundle, gh, pin)
    artifact.write_bytes(b"other")
    previous_calls = len(calls)
    with pytest.raises(ValueError, match="SHA-512 mismatch"):
        verify_npm_attestation(artifact, bundle, gh, pin)
    assert len(calls) == previous_calls


@pytest.mark.parametrize("index", [0, 1, 2])
@pytest.mark.parametrize("missing", [False, True])
def test_npm_requires_regular_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, index: int, missing: bool
) -> None:
    """Reject each absent or non-regular input before invoking the verifier."""
    paths = [tmp_path / "artifact", tmp_path / "bundle", tmp_path / "gh"]
    for path in paths:
        path.touch()
    paths[index] = tmp_path / "missing" if missing else tmp_path

    def unexpected(*args: Any, **kwargs: Any) -> str:
        pytest.fail("verifier must not run for invalid inputs")

    monkeypatch.setattr(subprocess, "check_output", unexpected)
    with pytest.raises(FileNotFoundError):
        verify_npm_attestation(paths[0], paths[1], paths[2], reviewed_pin())


def test_npm_verifier_failures(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Refuse wrong source and propagate unavailable verifier and artifact failures."""
    pin = reviewed_pin()
    artifact, bundle, gh = tmp_path / "npm.tgz", tmp_path / "bundle.json", tmp_path / "gh"
    artifact.write_bytes(b"abc")
    bundle.touch()
    gh.touch()

    def fail(cmd: list[str], **kwargs: Any) -> str:
        expected_ref = cmd[cmd.index("--source-ref") + 1]
        expected_digest = cmd[cmd.index("--source-digest") + 1]
        assert (expected_ref, expected_digest) == ("refs/tags/v1", "a" * 40)
        synthetic_source = ("refs/tags/v2", "b" * 40)
        if synthetic_source != (expected_ref, expected_digest):
            raise subprocess.CalledProcessError(1, cmd)
        return "[]"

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
