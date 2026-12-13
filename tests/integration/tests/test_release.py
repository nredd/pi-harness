"""Formula-equivalent release input, checksum and prebuild-selection tests, no binary execution.

References:
- https://github.com/nredd/homebrew-tap/blob/main/Formula/pi-coding-agent.rb
- https://docs.python.org/3/library/hashlib.html
"""

from __future__ import annotations

import base64
import errno
import gzip
import hashlib
import io
import json
import os
import re
import runpy
import shlex
import shutil
import subprocess
import sys
import tarfile
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from email.message import Message
from functools import partial
from http.client import HTTPConnection, IncompleteRead
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from socket import gaierror
from threading import Thread
from types import MappingProxyType
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import HTTPSHandler, ProxyHandler, Request, build_opener

import pytest
from pi_release import install, promotion, release
from pi_release.release import (
    ATTESTATION_VERIFY_ATTEMPTS,
    ATTESTATION_WORKFLOW,
    FETCH_ATTEMPTS,
    FETCH_RETRY_AFTER_CAP_SECONDS,
    FETCH_RETRY_BACKOFF_SECONDS,
    GITHUB_TOKEN_VARIABLES,
    RELEASE_PACKAGES,
    STAGED_PACKAGES,
    VERIFIER_INIT_FAILURE,
    AttestationRateLimitedError,
    attestation_bundle,
    fetch_release,
    gitlink_tag,
    prune_native,
    release_checksums,
    release_package_urls,
    release_tarballs,
    verify_asset,
    verify_attestation,
    verify_provenance,
    verify_public_attestation,
    verify_root_overrides,
)

from tests.runtime_fixtures import model_supported_platform


class HTTPBody(io.BytesIO):
    """Minimal HTTP response with real header lookup for offline downloader units."""

    headers = Message()


# The root overrides' core release: the first non-legacy (attested) tag. Each asset maps to the
# sha256 its release `SHA256SUMS` publishes and the npm SRI sha512 of the same downloaded bytes.
# Re-derive both from one download: `gh release download <tag> --repo nredd/pi -p <asset>`, then
# `shasum -a 256 <asset>` and `printf 'sha512-%s' "$(openssl dgst -sha512 -binary <asset> | base64)"`.
ROOT_OVERRIDE_TAG = "v1.3.0-nredd.13"
ROOT_OVERRIDE_DIGESTS = MappingProxyType(
    {
        "earendil-works-pi-coding-agent-1.3.0.tgz": (
            "17374c272841b6d688020d1b7b6fa8412afd59d45d4e9529075ea716cf5107e4",
            "sha512-awhGLXGRGVT8RDExBKT3XSs3T0BXBh3z+ZN5vs784XMhuK3wZ8PpuHoTTIDfSQJBLmHhzFdRKXAqUVkOMwQIvQ==",
        ),
        "earendil-works-pi-tui-1.3.0.tgz": (
            "882a979b8c26be39f5f63cf5f905b1ebe423ab48417b35e2812840e5654a2f57",
            "sha512-oT/3Lq24JnYPdCKaO533o7o6ZRt90FnIs7x4JS1WmvzO9EQ5mKNlSoZDnnZqkQA0TfiQTqpE5m1gPkxtxED7qw==",
        ),
        "earendil-works-pi-agent-core-1.3.0.tgz": (
            "c28b52160d62b902ff25322d10b279f97b7378f065d79ae8c1260f4e14246655",
            "sha512-rMqFVJ6z2ZkxTlj8j8a+KUWKA/SV69LgbV9UFQwJIV6GzMn72tpFzqeYhjeeoqt5uzQ/sCGkE6ps8BadTjwjZg==",
        ),
        "earendil-works-pi-ai-1.3.0.tgz": (
            "b2a16082dcbb9e7895b186492c0a8220b2dae61cf0f715ec0f93f740dd563cf9",
            "sha512-sLiOeLXHlAQllMWyRbGqo8C1TFR7wRBoBRhYyBBnSo7Yf29eFLNKMJceXfZRzHgqE3Wza/tsogMoJaR8RZ0ydA==",
        ),
    }
)


def checksums_for(tag: str, contents: bytes) -> dict[str, str]:
    """Record one digest for every package a new release must publish.

    Parameters:
        tag (str): new (non-legacy) release tag.
        contents (bytes): bytes served for every asset.

    Returns:
        dict[str, str]: asset URL -> sha256 for all `RELEASE_PACKAGES`.
    """
    base = f"https://github.com/nredd/pi/releases/download/{tag}/"
    return {
        base + f"earendil-works-{package}-1.3.0.tgz": hashlib.sha256(contents).hexdigest()
        for package in RELEASE_PACKAGES
    }


def test_exact_gitlink_tag_or_clear_failure(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Require an exact tag and retain git diagnostics plus exception chaining on failure.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): substitute successful and failing git output.
        tmp_path (Path): explicit Gitlink directory.

    Returns:
        None: exact lookup succeeds and failures retain sanitized diagnostic causes.

    Raises:
        AssertionError: the command, operation message or detached cause contract changes.
    """
    calls = []

    def tagged(argv: list[str], **kwargs: Any) -> str:
        """Return an exact tag while recording the requested git command.

        Parameters:
            argv (list[str]): git command and arguments.
            **kwargs (Any): subprocess capture options.

        Returns:
            str: simulated tagged git output.

        Raises:
            AssertionError: subprocess capture options differ from the contract.
        """
        calls.append(argv)
        assert kwargs["text"]
        assert kwargs["stderr"] == subprocess.STDOUT
        return "v1.3.0-nredd.4\n"

    monkeypatch.setattr(subprocess, "check_output", tagged)
    assert gitlink_tag(tmp_path) == "v1.3.0-nredd.4"
    assert calls[0][-3:] == ["describe", "--tags", "--exact-match"]

    def untagged(*args: Any, **kwargs: Any) -> str:
        """Simulate git's diagnostic for an untagged checkout.

        Parameters:
            *args (Any): subprocess positional arguments.
            **kwargs (Any): subprocess capture options.

        Returns:
            str: never returned by this failure fixture.

        Raises:
            subprocess.CalledProcessError: exact tag lookup failed with captured output.
        """
        raise subprocess.CalledProcessError(128, args[0], output="fatal: no tag exactly matches")

    monkeypatch.setattr(subprocess, "check_output", untagged)
    with pytest.raises(RuntimeError, match=r"untagged; release it.*fatal: no tag exactly matches") as caught:
        gitlink_tag(tmp_path)
    assert isinstance(caught.value.__cause__, RuntimeError)
    assert "CalledProcessError" in str(caught.value.__cause__)
    assert caught.value.__context__ is None


def test_gitlink_tag_scrubs_hostile_environment(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """An independent literal denylist catches Git redirects, askpass and credentials in the child."""
    hostile = (
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "GH_ENTERPRISE_TOKEN",
        "GITHUB_ENTERPRISE_TOKEN",
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_KEY_0",
        "GIT_CONFIG_VALUE_0",
        "GIT_CONFIG_GLOBAL",
        "GIT_ASKPASS",
        "SSH_ASKPASS",
    )
    binary = tmp_path / "git"
    binary.write_text(
        f"#!{sys.executable}\nimport os,pathlib\n"
        f"assert not set(os.environ).intersection({hostile!r})\n"
        f"assert os.environ['HOME'] != {str(tmp_path)!r}\n"
        "assert list(pathlib.Path(os.environ['HOME']).iterdir()) == []\n"
        "assert os.environ['XDG_CONFIG_HOME'] == os.environ['HOME']\n"
        "assert os.environ['GIT_CONFIG_NOSYSTEM'] == '1'\n"
        "assert os.environ['GIT_TERMINAL_PROMPT'] == '0'\n"
        "print('v1.3.0-nredd.7')\n"
    )
    binary.chmod(0o700)
    monkeypatch.setattr(release, "GIT_BIN", str(binary))
    monkeypatch.setenv("HOME", str(tmp_path))
    for name in hostile:
        monkeypatch.setenv(name, "sentinel-not-a-real-token")
    assert gitlink_tag(tmp_path) == "v1.3.0-nredd.7"


@pytest.mark.parametrize("poison_home", [False, True])
def test_gitlink_tag_ignores_decoy_git_dir_and_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, poison_home: bool
) -> None:
    """Real git must describe the requested core, never GIT_DIR's differently tagged decoy or HOME config."""
    home, core, decoy = (tmp_path / name for name in ("home", "core", "decoy"))
    home.mkdir()
    env = {"PATH": os.defpath, "HOME": str(home), "XDG_CONFIG_HOME": str(home), "GIT_CONFIG_NOSYSTEM": "1"}
    for repo, tag in ((core, "v1.3.0-nredd.7"), (decoy, "v9.9.9-nredd.99")):
        repo.mkdir()
        for args in (
            ["init", "-q"],
            [
                "-c",
                "user.name=fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "fixture",
            ],
            ["-c", "tag.gpgsign=false", "tag", tag],
        ):
            subprocess.check_output(
                [release.GIT_BIN, "-C", str(repo), *args], env=env, text=True, stderr=subprocess.STDOUT
            )
    if poison_home:
        (home / ".gitconfig").write_text("[invalid config\n")
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("GIT_DIR", str(decoy / ".git"))
    monkeypatch.setenv("GIT_WORK_TREE", str(decoy))
    assert gitlink_tag(core) == "v1.3.0-nredd.7"


def test_verify_asset_fails_closed(tmp_path: Path) -> None:
    """Accept matching bytes only, refusing mismatches and unrecorded assets.

    Parameters:
        tmp_path (Path): private downloaded asset.
    """
    url = "https://github.com/nredd/pi/releases/download/v1.3.0-nredd.8/core.tgz"
    asset = tmp_path / "core.tgz"
    asset.write_bytes(b"actual bytes")
    sha = hashlib.sha256(asset.read_bytes()).hexdigest()
    verify_asset(asset, url, {url: sha})
    with pytest.raises(ValueError, match="mismatch"):
        verify_asset(asset, url, {url: "0" * 64})
    with pytest.raises(ValueError, match="No recorded release checksum"):
        verify_asset(asset, url + "missing", {url: sha})
    with pytest.raises(ValueError, match="No recorded release checksum"):
        verify_asset(asset, url, {})


def test_legacy_checksums_are_frozen_and_complete() -> None:
    """Freeze the legacy map and record every asset each legacy release shipped."""
    assert isinstance(release.LEGACY_CHECKSUMS, MappingProxyType)
    assert all(isinstance(assets, MappingProxyType) for assets in release.LEGACY_CHECKSUMS.values())
    core_only = {release.CODING_AGENT_TARBALL, release.TUI_TARBALL}
    for tag, assets in release.LEGACY_CHECKSUMS.items():
        expected = (
            core_only
            if tag in {"v1.3.0-nredd.3", "v1.3.0-nredd.7"}
            else core_only
            | {
                release.AGENT_CORE_TARBALL,
                release.AI_TARBALL,
            }
        )
        assert set(assets) == expected, tag


def test_legacy_checksums_are_the_recorded_urls() -> None:
    """Read the hard-coded legacy release identities as canonical asset URLs."""
    tag = "v1.3.0-nredd.6"
    checksums = release_checksums(tag)
    assert checksums == {
        f"https://github.com/nredd/pi/releases/download/{tag}/{name}": digest
        for name, digest in release.LEGACY_CHECKSUMS[tag].items()
    }
    assert release.LEGACY_CHECKSUMS[tag][release.CODING_AGENT_TARBALL] == (
        "0c1b9549cfed58c19f03b642cb259bf52f83beb1a339f154e5616c9b28c939b8"
    )
    assert release.LEGACY_CHECKSUMS[tag][release.TUI_TARBALL] == (
        "dd8ac6c221bfd8e76fcc5b93418ba8feffd63dd705bde814aea6d4b1b46938e0"
    )


def test_release_checksums_require_release_file_except_named_legacy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Trust only committed legacy identities or a strict release `SHA256SUMS` file.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): replace release checksum download.
    """
    tag = "v1.3.0-nredd.8"
    base = f"https://github.com/nredd/pi/releases/download/{tag}/"
    monkeypatch.setattr(
        release,
        "urlopen",
        lambda url, **kwargs: HTTPBody(f"{'a' * 64}  earendil-works-pi-coding-agent-1.3.0.tgz\n".encode()),
    )
    assert release_checksums(tag) == {base + "earendil-works-pi-coding-agent-1.3.0.tgz": "a" * 64}
    monkeypatch.setattr(release, "urlopen", lambda url, **kwargs: HTTPBody(b"not a checksum\n"))
    with pytest.raises(ValueError, match="Invalid"):
        release_checksums(tag)


def test_provenance_verification_pins_workflow_and_tag(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Pass exact provenance identity arguments to the GitHub CLI.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): replace GitHub CLI discovery and execution.
        tmp_path (Path): private release artifact.
    """
    artifact = tmp_path / "core.tgz"
    artifact.write_bytes(b"core")
    calls = []

    def gh(argv: list[str], **kwargs: Any) -> str:
        """Record a successful provenance invocation.

        Parameters:
            argv (list[str]): GitHub CLI command and arguments.
            **kwargs (Any): subprocess options.

        Returns:
            str: simulated verification output.
        """
        calls.append(argv)
        assert kwargs["timeout"] == 120
        return "verified"

    gh_bin = tmp_path / "gh"
    gh_bin.touch()
    monkeypatch.setattr(release, "GH_BIN", str(gh_bin))
    monkeypatch.setattr(subprocess, "check_output", gh)
    verify_provenance(artifact, "v1.3.0-nredd.8")
    assert calls == [
        [
            str(gh_bin),
            "attestation",
            "verify",
            str(artifact),
            "--repo",
            "nredd/pi",
            "--signer-workflow",
            ATTESTATION_WORKFLOW,
            "--source-ref",
            "refs/tags/v1.3.0-nredd.8",
            "--deny-self-hosted-runners",
        ]
    ]


@pytest.mark.parametrize("missing_gh", [True, False])
def test_fetch_aborts_when_provenance_cannot_verify(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, missing_gh: bool
) -> None:
    """Stop new-release installation before npm when provenance verification fails.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): replace checksum, download, and CLI operations.
        tmp_path (Path): isolated release prefix and binaries.
        missing_gh (bool): simulate an absent CLI or a failed verification command.
    """
    tag = "v1.3.0-nredd.8"
    contents = b"core release bytes"
    checksums = checksums_for(tag, contents)
    npm_bin = tmp_path / "npm"
    npm_bin.touch()
    npm_calls: list[list[str]] = []
    monkeypatch.setattr(release, "NPM_BIN", str(npm_bin))
    monkeypatch.setattr(release, "release_checksums", lambda *_: checksums)
    monkeypatch.setattr(release, "urlopen", lambda *_args, **_kwargs: HTTPBody(contents))
    if missing_gh:
        monkeypatch.setattr(release, "GH_BIN", str(tmp_path / "missing-gh"))
        error = FileNotFoundError
    else:
        gh_bin = tmp_path / "gh"
        gh_bin.touch()
        monkeypatch.setattr(release, "GH_BIN", str(gh_bin))

        def gh_fails(argv: list[str], **_kwargs: Any) -> str:
            """Fail provenance verification, recording any npm install that follows.

            Parameters:
                argv (list[str]): GitHub CLI or npm command.
                **_kwargs (Any): subprocess options.

            Raises:
                subprocess.CalledProcessError: always.
            """
            if argv[0] == str(npm_bin):
                npm_calls.append(argv)
            raise subprocess.CalledProcessError(1, argv, output="bad provenance")

        monkeypatch.setattr(subprocess, "check_output", gh_fails)
        error = RuntimeError
    prefix = tmp_path / "prefix"
    with pytest.raises(error, match=r"provenance|requires `gh`"):
        fetch_release(tag, prefix)
    assert npm_calls == []
    assert not (prefix / "lib").exists()
    assert not (prefix / "bin").exists()


def test_legacy_fetch_enforces_checksum_without_provenance(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Reject bad legacy bytes before attempting provenance verification.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): serve wrong release bytes and record provenance calls.
        tmp_path (Path): isolated release prefix.
    """
    provenance: list[tuple[Path, str]] = []
    monkeypatch.setattr(release, "urlopen", lambda *_args, **_kwargs: HTTPBody(b"wrong bytes"))
    monkeypatch.setattr(release, "verify_provenance", lambda path, tag: provenance.append((path, tag)))
    with pytest.raises(ValueError, match="checksum mismatch"):
        fetch_release("v1.3.0-nredd.7", tmp_path / "prefix")
    assert provenance == []


def test_prune_matches_formula_platform_spellings(tmp_path: Path) -> None:
    """Retain only native prebuilds using each dependency's platform spelling.

    Parameters:
        tmp_path (Path): private fake nested node_modules tree.
    """
    for system, arch in (("darwin", "arm64"), ("linux", "x64")):
        (tmp_path / f"koffi/build/koffi/{system}_{arch}").mkdir(parents=True)
        (tmp_path / f"@earendil-works/pi-tui/native/tui/prebuilds/{system}-{arch}").mkdir(parents=True)
    prune_native(tmp_path, "darwin", "arm64")
    assert (tmp_path / "koffi/build/koffi/darwin_arm64").is_dir()
    assert not (tmp_path / "koffi/build/koffi/linux_x64").exists()
    assert (tmp_path / "@earendil-works/pi-tui/native/tui/prebuilds/darwin-arm64").is_dir()
    assert not (tmp_path / "@earendil-works/pi-tui/native/tui/prebuilds/linux-x64").exists()


def package_tarball(package: str, marker: str | None) -> bytes:
    """Build a release-shaped tgz, optionally holding the package's fork-only token.

    Parameters:
        package (str): `STAGED_PACKAGES` key, or any other package name.
        marker (str | None): text written to the fork marker file; `None` omits the file.

    Returns:
        bytes: gzip tarball with a `package/` root.
    """
    output = io.BytesIO()
    # mtime=0 keeps the bytes (and so the recorded sha256) deterministic across calls.
    with (
        gzip.GzipFile(fileobj=output, mode="wb", mtime=0) as gz,
        tarfile.open(fileobj=gz, mode="w") as archive,
    ):
        files = {"package/package.json": json.dumps({"name": f"@earendil-works/{package}"}).encode()}
        if marker is not None and package in STAGED_PACKAGES:
            files[f"package/{STAGED_PACKAGES[package][0]}"] = marker.encode()
        for name, data in files.items():
            member = tarfile.TarInfo(name)
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
    return output.getvalue()


def run_fetch(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    tag: str,
    *,
    registry_copy: bool = True,
    marker_for: Callable[[str], str | None] = lambda package: (
        STAGED_PACKAGES[package][1] if package in STAGED_PACKAGES else None
    ),
    checksums: dict[str, str] | None = None,
) -> tuple[Path, Path, list[str]]:
    """Run `fetch_release` against fake per-package downloads and a fake npm.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): substitute network downloads, npm discovery and execution.
        tmp_path (Path): private release prefix and fake npm.
        tag (str): release tag to fetch.
        registry_copy (bool): whether npm leaves stale registry copies of every staged package.
        marker_for (Callable[[str], str | None]): per-package marker text served in the tgz.
        checksums (dict[str, str] | None): override recorded checksums; default matches served bytes.

    Returns:
        tuple[Path, Path, list[str]]: prefix, nested `@earendil-works` directory, downloaded filenames.
    """
    served = {
        release_package_urls(tag)[package]: package_tarball(package, marker_for(package))
        for package in RELEASE_PACKAGES
    }
    names: list[str] = []
    prefix = tmp_path / "prefix"
    scope = prefix / "lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works"

    def download(url: str, **kwargs: Any) -> io.BytesIO:
        """Serve the per-package tarball instead of contacting GitHub.

        Parameters:
            url (str): canonical release asset URL.
            **kwargs (Any): network timeout options.

        Returns:
            io.BytesIO: in-memory download stream.
        """
        names.append(url.rsplit("/", 1)[1])
        assert kwargs["timeout"] == 120
        return HTTPBody(served[url])

    def npm(argv: list[str], **kwargs: Any) -> str:
        """Write the formula's nested registry layout without executing npm.

        Parameters:
            argv (list[str]): npm install command.
            **kwargs (Any): isolated subprocess environment and capture options.

        Returns:
            str: simulated npm output.
        """
        assert kwargs["stderr"] == subprocess.STDOUT
        assert argv[-1] == str(prefix / "earendil-works-pi-coding-agent-1.3.0.tgz")
        assert argv[1:6] == ["install", "--global", "--prefix", str(prefix), "--min-release-age=0"]
        assert {"--build-from-source", "--ignore-scripts", "--loglevel=silly"} <= set(argv)
        assert kwargs["env"]["HOME"] == str(prefix / "fetch-home")
        assert kwargs["env"]["npm_config_userconfig"] == str(prefix / "npmrc-user")
        assert kwargs["env"]["npm_config_globalconfig"] == str(prefix / "npmrc-global")
        assert (prefix / "npmrc-user").read_text() == ""
        assert (prefix / "npmrc-global").read_text() == ""
        if registry_copy:
            for package in STAGED_PACKAGES:
                (scope / package).mkdir(parents=True)
                (scope / package / "stale").write_text("registry copy must go away")
        return "installed"

    recorded = checksums or {url: hashlib.sha256(body).hexdigest() for url, body in served.items()}
    npm_bin = tmp_path / "npm"
    npm_bin.touch()
    provenance: list[tuple[str, str]] = []
    monkeypatch.setattr(release, "urlopen", download)
    monkeypatch.setattr(release, "release_checksums", lambda *_: recorded)
    monkeypatch.setattr(
        release, "verify_provenance", lambda path, release_tag: provenance.append((path.name, release_tag))
    )
    monkeypatch.setattr(release, "NPM_BIN", str(npm_bin))
    monkeypatch.setattr(subprocess, "check_output", npm)
    fetch_release(tag, prefix)
    # Legacy tags carry no attestations; their bytes are bound by the frozen checksum map.
    expected = [] if tag in release.LEGACY_RELEASE_TAGS else [(name, tag) for name in names]
    assert sorted(provenance) == sorted(expected)
    return prefix, scope, names


@pytest.mark.parametrize("registry_copy", [True, False])
def test_fetch_stages_all_fork_packages_over_registry_copies(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, registry_copy: bool
) -> None:
    """Stage `pi-agent-core`, `pi-ai` and `pi-tui` from the verified assets, like the formula.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): substitute network downloads, npm discovery and execution.
        tmp_path (Path): private release prefix and recorded checksum directory.
        registry_copy (bool): whether npm leaves registry copies that must be replaced.
    """
    prefix, scope, names = run_fetch(monkeypatch, tmp_path, "v1.3.0-nredd.8", registry_copy=registry_copy)
    assert names == [f"earendil-works-{p}-1.3.0.tgz" for p in RELEASE_PACKAGES]
    for package, (relative, token) in STAGED_PACKAGES.items():
        assert not (scope / package / "stale").exists()
        assert json.loads((scope / package / "package.json").read_text())["name"] == (
            f"@earendil-works/{package}"
        )
        assert token in (scope / package / relative).read_text()
    assert not (prefix / "release-resources" / "pi-ai" / "package").exists()


def test_fetch_fails_when_a_stage_is_skipped(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """A stage that never replaces the registry copy leaves no fork marker and must fail.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): substitute network downloads, npm discovery and execution.
        tmp_path (Path): private release prefix.
    """
    real = release.stage_package

    def skip_ai(package: str, *args: Any) -> Path:
        """Skip staging `pi-ai` only.

        Parameters:
            package (str): package being staged.
            *args (Any): remaining `stage_package` arguments.

        Returns:
            Path: staged directory, or the untouched registry copy when skipped.
        """
        if package == "pi-ai":
            return args[1] / "@earendil-works" / package
        return real(package, *args)

    monkeypatch.setattr(release, "stage_package", skip_ai)
    with pytest.raises(RuntimeError, match="`pi-ai` lacks fork marker `DEFAULT_REASONING_SUMMARY`"):
        run_fetch(monkeypatch, tmp_path, "v1.3.0-nredd.8")


@pytest.mark.parametrize("package", list(STAGED_PACKAGES))
def test_fetch_fails_when_a_release_asset_lacks_its_marker(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, package: str
) -> None:
    """A registry-shaped asset (no fork-only token) for any one package fails the install.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): substitute network downloads, npm discovery and execution.
        tmp_path (Path): private release prefix.
        package (str): package whose served asset is missing the token.
    """

    def marker(name: str) -> str | None:
        """Serve every token except the chosen package's.

        Parameters:
            name (str): package name.

        Returns:
            str | None: token text or registry-like text.
        """
        return "registry build" if name == package else STAGED_PACKAGES[name][1]

    with pytest.raises(RuntimeError, match=f"`{package}` lacks fork marker"):
        run_fetch(
            monkeypatch,
            tmp_path,
            "v1.3.0-nredd.8",
            marker_for=lambda n: marker(n) if n in STAGED_PACKAGES else None,
        )


@pytest.mark.parametrize("tag", ["v1.3.0-nredd.4", "v1.3.0-nredd.7"])
def test_fetch_legacy_tags_stage_present_assets_without_markers(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, tag: str
) -> None:
    """Legacy tags stage the assets they published and are not held to the fork markers.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): substitute network downloads, npm discovery and execution.
        tmp_path (Path): private release prefix.
        tag (str): legacy tag with a recorded checksum set.
    """
    served = {
        release_package_urls(tag)[package]: package_tarball(package, "registry build")
        for package in RELEASE_PACKAGES
    }
    legacy = {url: hashlib.sha256(served[url]).hexdigest() for url in release_checksums(tag)}
    _, scope, names = run_fetch(
        monkeypatch, tmp_path, tag, marker_for=lambda _: "registry build", checksums=legacy
    )
    assert sorted(names) == sorted(url.rsplit("/", 1)[1] for url in legacy)
    for package in STAGED_PACKAGES:
        staged = (scope / package / "package.json").exists()
        assert staged == (release_package_urls(tag)[package] in legacy)


def test_fetch_refuses_bad_tag_or_reused_prefix_before_network(tmp_path: Path) -> None:
    """Reject floating tags and nonempty destinations before touching network or npm.

    Parameters:
        tmp_path (Path): private prefix and sentinel file.
    """
    with pytest.raises(ValueError, match="release tag"):
        fetch_release("main", tmp_path / "new")
    (tmp_path / "sentinel").write_text("do not overwrite")
    with pytest.raises(ValueError, match="must be empty"):
        fetch_release("v1.3.0-nredd.4", tmp_path)


@pytest.mark.parametrize("stage", ["provenance", "npm"])
def test_subprocess_timeouts_become_chained_runtime_errors(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, stage: str
) -> None:
    """Turn hung `gh`/`npm` into a `RuntimeError` with a detached sanitized timeout cause.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): make the chosen subprocess time out.
        tmp_path (Path): isolated prefix and fake binaries.
        stage (str): which subprocess hangs.

    Returns:
        None: partial output is retained without chaining the original timeout object.

    Raises:
        AssertionError: the error text, sanitized cause or context contract changes.
    """
    gh_bin = tmp_path / "gh"
    gh_bin.touch()
    npm_bin = tmp_path / "npm"
    npm_bin.touch()
    monkeypatch.setattr(release, "GH_BIN", str(gh_bin))
    monkeypatch.setattr(release, "NPM_BIN", str(npm_bin))

    def hang(argv: list[str], **kwargs: Any) -> str:
        """Time out the targeted command, succeeding for the other one.

        Parameters:
            argv (list[str]): GitHub CLI or npm command.
            **kwargs (Any): subprocess options.

        Returns:
            str: simulated success output.

        Raises:
            subprocess.TimeoutExpired: the targeted command hung, with partial bytes output.
        """
        if (argv[0] == str(gh_bin)) == (stage == "provenance"):
            raise subprocess.TimeoutExpired(argv, kwargs["timeout"], output=b"partial \xff output")
        return "ok"

    monkeypatch.setattr(subprocess, "check_output", hang)
    tag = "v1.3.0-nredd.8"
    contents = b"core"
    monkeypatch.setattr(release, "release_checksums", lambda *_: checksums_for(tag, contents))
    monkeypatch.setattr(release, "urlopen", lambda *_args, **_kwargs: HTTPBody(contents))
    with pytest.raises(RuntimeError, match=r"partial .* output") as caught:
        fetch_release(tag, tmp_path / "prefix")
    assert isinstance(caught.value.__cause__, RuntimeError)
    assert "TimeoutExpired" in str(caught.value.__cause__)
    assert caught.value.__context__ is None
    if stage == "provenance":
        assert "provenance" in str(caught.value)
    else:
        assert "npm installation" in str(caught.value)


def test_error_tail_keeps_last_6000_characters() -> None:
    """Decode bytes and truncate to the tail, tolerating absent output."""
    long = "x" * 7000 + "tail"
    assert release._error_tail(subprocess.CalledProcessError(1, "gh", output=long)) == long[-6000:]
    assert release._error_tail(subprocess.TimeoutExpired("gh", 1, output=b"bytes")) == "bytes"
    assert release._error_tail(subprocess.TimeoutExpired("gh", 1)) == ""


def test_new_release_must_publish_every_consumed_asset(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Refuse a new release whose `SHA256SUMS` omits `pi-agent-core` or `pi-ai`.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): serve an incomplete checksum set.
        tmp_path (Path): isolated prefix.
    """
    tag = "v1.3.0-nredd.8"
    checksums = {url: digest for url, digest in checksums_for(tag, b"x").items() if "pi-ai" not in url}
    monkeypatch.setattr(release, "release_checksums", lambda *_: checksums)
    with pytest.raises(ValueError, match=r"No recorded release checksum.*pi-ai"):
        fetch_release(tag, tmp_path / "prefix")


@pytest.mark.parametrize("tag", sorted(release.LEGACY_RELEASE_TAGS))
def test_legacy_fetch_verifies_exactly_the_recorded_assets(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, tag: str
) -> None:
    """Download and checksum every recorded legacy asset, and nothing else.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): serve per-asset bytes and stub installation.
        tmp_path (Path): isolated prefix.
        tag (str): legacy release.
    """
    recorded = release_checksums(tag)
    payloads = {url: url.encode() for url in recorded}
    seen: list[str] = []

    def download(url: str, **_kwargs: Any) -> io.BytesIO:
        """Record the request and serve that asset's bytes.

        Parameters:
            url (str): asset URL.
            **_kwargs (Any): network options.

        Returns:
            io.BytesIO: the asset's bytes.
        """
        seen.append(url)
        return HTTPBody(payloads[url])

    def install(*_args: Any, **_kwargs: Any) -> None:
        """Stop after verification; installation is covered elsewhere.

        Parameters:
            *_args (Any): ignored.
            **_kwargs (Any): ignored.

        Raises:
            _Installed: always.
        """
        raise _Installed

    monkeypatch.setattr(
        release,
        "release_checksums",
        lambda _tag: {url: hashlib.sha256(data).hexdigest() for url, data in payloads.items()},
    )
    npm_bin = tmp_path / "npm"
    npm_bin.touch()
    monkeypatch.setattr(release, "NPM_BIN", str(npm_bin))
    monkeypatch.setattr(release, "urlopen", download)
    monkeypatch.setattr(release.subprocess, "check_output", install)
    with pytest.raises(_Installed):
        fetch_release(tag, tmp_path / "prefix")
    assert sorted(seen) == sorted(recorded)


@pytest.mark.parametrize("tag", sorted(release.LEGACY_RELEASE_TAGS))
def test_legacy_fetch_rejects_a_wrong_asset(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, tag: str
) -> None:
    """Serve wrong bytes for the last recorded asset; `fetch_release` must abort before npm.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): serve per-asset bytes and trap installation.
        tmp_path (Path): isolated prefix.
        tag (str): legacy release.
    """
    recorded = list(release_checksums(tag))
    payloads = {url: url.encode() for url in recorded}

    def download(url: str, **_kwargs: Any) -> io.BytesIO:
        """Serve the asset's bytes, corrupting the last one.

        Parameters:
            url (str): asset URL.
            **_kwargs (Any): network options.

        Returns:
            io.BytesIO: the asset's bytes, or wrong bytes for the last asset.
        """
        return HTTPBody(b"wrong" if url == recorded[-1] else payloads[url])

    def install(*_args: Any, **_kwargs: Any) -> None:
        """Fail the test if installation is reached.

        Parameters:
            *_args (Any): ignored.
            **_kwargs (Any): ignored.

        Returns:
            None: never returned.

        Raises:
            pytest.fail.Exception: npm installation was unexpectedly reached.
        """
        pytest.fail("npm install reached despite a checksum mismatch")

    npm_bin = tmp_path / "npm"
    npm_bin.touch()
    monkeypatch.setattr(release, "NPM_BIN", str(npm_bin))
    monkeypatch.setattr(
        release,
        "release_checksums",
        lambda _tag: {url: hashlib.sha256(data).hexdigest() for url, data in payloads.items()},
    )
    monkeypatch.setattr(release, "urlopen", download)
    monkeypatch.setattr(release.subprocess, "check_output", install)
    with pytest.raises(ValueError, match="checksum mismatch"):
        fetch_release(tag, tmp_path / "prefix")


class _Installed(Exception):
    """Raised by the stubbed installer once every asset verified."""


def test_root_overrides_stay_tied_to_the_attested_core_release() -> None:
    """npm resolves the root overrides from the lockfile, NOT through `fetch_release`.

    Each override tarball is covered only by the lockfile's sha512. Require all four nredd/pi
    overrides to name the one recorded non-legacy release, match the lockfile `resolved` URL,
    and carry an `integrity` equal to the sha512 of the very bytes whose sha256 that release's
    `SHA256SUMS` publishes. `verify_root_overrides` re-downloads them against `SHA256SUMS` plus
    `fork-release.yml` provenance before every install; this pin keeps the two paths from
    silently diverging. Legacy checksum-only tags are no longer accepted here.
    """
    root = Path(__file__).resolve().parents[3]
    root = root / "release" / "baselines" / "fork-nredd.13"
    overrides = json.loads((root / "package.json").read_text())["overrides"]
    lock = json.loads((root / "package-lock.json").read_text())["packages"]
    prefix = "https://github.com/nredd/pi/releases/download/"
    pinned = {name: url for name, url in overrides.items() if isinstance(url, str) and url.startswith(prefix)}
    assert set(pinned) == {f"@earendil-works/{package}" for package in RELEASE_PACKAGES}
    assert ROOT_OVERRIDE_TAG not in release.LEGACY_RELEASE_TAGS
    assert set(ROOT_OVERRIDE_DIGESTS) == set(release_tarballs(ROOT_OVERRIDE_TAG))
    for name, url in pinned.items():
        tag, asset = url.removeprefix(prefix).split("/")
        assert tag == ROOT_OVERRIDE_TAG, f"{name} moved to {tag}: verify it and update the pin first"
        assert asset in ROOT_OVERRIDE_DIGESTS, f"{name}: {tag} never shipped {asset}"
        entry = lock[f"node_modules/{name}"]
        assert entry["resolved"] == url
        assert entry["integrity"] == ROOT_OVERRIDE_DIGESTS[asset][1]
    core = json.loads(
        (Path(__file__).resolve().parents[3] / "release" / "stacks" / "personal.json").read_text()
    )["core"]
    if core["tag"] == ROOT_OVERRIDE_TAG:
        for asset, sha256 in core["integrity"].items():
            assert sha256 == ROOT_OVERRIDE_DIGESTS[asset][0], f"stack and override pins disagree on {asset}"


@pytest.fixture
def no_backoff(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """Record retry delays instead of sleeping.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): replace `release.retry_sleep`, never the global `time.sleep`.

    Returns:
        list[float]: every requested delay, in order.
    """
    delays: list[float] = []
    monkeypatch.setattr(release, "retry_sleep", delays.append)
    return delays


def test_no_backoff_ignores_subprocess_timed_wait_polling(no_backoff: list[float]) -> None:
    """A slow child under a timed wait never lands in the recorded retry delays (#544).

    `subprocess`'s timed wait polls with `time.sleep`; patching that globally recorded hundreds of
    polls whenever a scripted `gh` child was slow to exit.

    Parameters:
        no_backoff (list[float]): recorded retry delays.

    Returns:
        None.
    """
    subprocess.run([sys.executable, "-c", "import time; time.sleep(0.2)"], check=True, timeout=30)
    assert no_backoff == []


def test_retry_sleep_really_waits() -> None:
    """The unpatched seam waits at least the requested backoff.

    Returns:
        None.
    """
    started = time.monotonic()
    release.retry_sleep(0.05)
    assert time.monotonic() - started >= 0.05


def serve_attestations(monkeypatch: pytest.MonkeyPatch, outcome: bytes | int) -> list[str]:
    """Answer the attestations API with a body or an HTTP status, recording requests.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): module patcher.
        outcome (bytes | int): response body, or an HTTP error status.

    Returns:
        list[str]: requested URLs; each request is also checked to carry no credentials.
    """
    requests: list[str] = []

    def fake_urlopen(request: Any, timeout: int) -> io.BytesIO:
        """Serve the configured outcome.

        Parameters:
            request (Any): `urllib.request.Request`.
            timeout (int): seconds.

        Returns:
            io.BytesIO: the body.

        Raises:
            HTTPError: the configured status.
        """
        requests.append(request.full_url)
        assert not request.has_header("Authorization")
        if isinstance(outcome, int):
            raise HTTPError(request.full_url, outcome, "refused", Message(), None)
        return HTTPBody(outcome)

    monkeypatch.setattr(release, "urlopen", fake_urlopen)
    return requests


def test_attestation_bundle_writes_every_bundle_anonymously(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Bundles are looked up by the artifact digest, without credentials, one JSON line each."""
    artifact = tmp_path / "a.json"
    artifact.write_bytes(b"snapshot")
    body = json.dumps({"attestations": [{"bundle": {"n": 1}}, {"bundle": {"n": 2}}]}).encode()
    requests = serve_attestations(monkeypatch, body)
    bundle = attestation_bundle("o/r", artifact, tmp_path / "b.jsonl")
    digest = hashlib.sha256(b"snapshot").hexdigest()
    assert requests == [f"https://api.github.com/repos/o/r/attestations/sha256:{digest}"]
    assert [json.loads(line) for line in bundle.read_text().splitlines()] == [{"n": 1}, {"n": 2}]


@pytest.mark.parametrize(
    ("outcome", "error"),
    [
        (403, AttestationRateLimitedError),
        (429, AttestationRateLimitedError),
        (404, RuntimeError),
        (b'{"attestations": []}', RuntimeError),
        (b"not json", RuntimeError),
    ],
)
def test_attestation_bundle_failures(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    no_backoff: list[float],
    outcome: bytes | int,
    error: type[Exception],
) -> None:
    """Rate limits are distinguishable; every other failure is a plain verification error."""
    artifact = tmp_path / "a.json"
    artifact.write_bytes(b"snapshot")
    requests = serve_attestations(monkeypatch, outcome)
    with pytest.raises(error) as caught:
        attestation_bundle("o/r", artifact, tmp_path / "b.jsonl")
    assert (type(caught.value) is AttestationRateLimitedError) == (error is AttestationRateLimitedError)
    # Only a 429 is a transient fetch failure; a 403 rate limit falls back on the first attempt.
    assert len(requests) == (FETCH_ATTEMPTS if outcome == 429 else 1)


@pytest.mark.parametrize(
    ("outcome", "with_bundle"), [(b'{"attestations":[{"bundle":{}}]}', True), (403, False)]
)
def test_public_attestation_falls_back_to_gh_login_only_when_rate_limited(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, outcome: bytes | int, with_bundle: bool
) -> None:
    """The anonymous bundle is preferred; only a rate limit hands the lookup to `gh` itself."""
    artifact = tmp_path / "a.json"
    artifact.write_bytes(b"snapshot")
    serve_attestations(monkeypatch, outcome)
    calls: list[tuple[list[str], dict[str, str] | None]] = []
    gh_bin = tmp_path / "gh"
    gh_bin.touch()
    monkeypatch.setattr(release, "GH_BIN", str(gh_bin))
    monkeypatch.setenv("GH_TOKEN", "ghp_sentinel-not-a-real-token")
    monkeypatch.setattr(
        subprocess, "check_output", lambda argv, **kwargs: calls.append((argv, kwargs["env"])) or ""
    )
    verify_public_attestation(artifact, "o/r", "o/r/.github/workflows/w.yml", "refs/heads/main")
    ((argv, env),) = calls
    assert ("--bundle" in argv) == with_bundle
    # The bundle path needs no API call, so `gh` only inherits a token for the login fallback.
    if with_bundle:
        assert env is not None
        assert not GITHUB_TOKEN_VARIABLES & set(env)
        assert "ghp_sentinel-not-a-real-token" not in env.values()
    else:
        assert env is not None
        assert env["GH_TOKEN"] == "ghp_sentinel-not-a-real-token"
        assert all(Path(entry).is_absolute() for entry in env["PATH"].split(os.pathsep))
    assert argv[argv.index("--signer-workflow") + 1] == "o/r/.github/workflows/w.yml"
    assert argv[argv.index("--source-ref") + 1] == "refs/heads/main"
    assert "--deny-self-hosted-runners" in argv


INIT_ERROR = (
    "Error: failed to choose verifier based on provided bundle issuer: "
    "public good verifier is not available (initialization may have failed)"
)


def scripted_gh(tmp_path: Path, outcomes: list[tuple[int, str]]) -> tuple[Path, Path]:
    """Write an executable fake `gh` that answers successive calls from a fixed script.

    Call `n` prints `outcomes[n]`'s message and exits with its code; calls past the end repeat
    the last outcome. The child environment is scrubbed, so state lives at absolute paths.

    Parameters:
        tmp_path (Path): private directory for the script and its call log.
        outcomes (list[tuple[int, str]]): exit code and output per call.

    Returns:
        tuple[Path, Path]: the executable and its one-line-per-call log.
    """
    calls = tmp_path / "gh-calls"
    cases = "".join(
        f"  {index}) printf '%s\\n' {shlex.quote(message)}; exit {code} ;;\n"
        for index, (code, message) in enumerate(outcomes, start=1)
    )
    last_code, last_message = outcomes[-1]
    gh_bin = tmp_path / "gh"
    gh_bin.write_text(
        "#!/bin/sh\n"
        f'echo "$*" >> {shlex.quote(str(calls))}\n'
        f"n=$(wc -l < {shlex.quote(str(calls))} | tr -d ' ')\n"
        'case "$n" in\n'
        f"{cases}"
        f"  *) printf '%s\\n' {shlex.quote(last_message)}; exit {last_code} ;;\n"
        "esac\n"
    )
    gh_bin.chmod(0o755)
    return gh_bin, calls


def verify_with(gh_bin: Path, artifact: Path) -> None:
    """Run the shared verification path against a scripted `gh`.

    Parameters:
        gh_bin (Path): fake GitHub CLI.
        artifact (Path): artifact under verification.

    Raises:
        RuntimeError: the scripted `gh` rejected the artifact.
    """
    verify_attestation(artifact, "o/r", "o/r/.github/workflows/w.yml", "refs/tags/t", gh_bin=str(gh_bin))


@pytest.mark.parametrize("transient", [1, ATTESTATION_VERIFY_ATTEMPTS - 1])
def test_verifier_init_failure_is_retried_then_passes(
    tmp_path: Path, no_backoff: list[float], caplog: pytest.LogCaptureFixture, transient: int
) -> None:
    """A transient Sigstore trust-root fetch failure retries with backoff and a logged attempt."""
    artifact = tmp_path / "pi-tui"
    artifact.write_bytes(b"core")
    gh_bin, calls = scripted_gh(tmp_path, [(1, INIT_ERROR)] * transient + [(0, "verified")])
    with caplog.at_level("WARNING", logger=release.LOGGER.name):
        verify_with(gh_bin, artifact)
    assert len(calls.read_text().splitlines()) == transient + 1
    assert no_backoff == [release.ATTESTATION_RETRY_BACKOFF_SECONDS * 2**n for n in range(transient)]
    assert caplog.messages == [
        "Sigstore verifier initialization failed verifying 'pi-tui' "
        f"(attempt {n}/{ATTESTATION_VERIFY_ATTEMPTS}); retrying in {delay:g}s"
        for n, delay in enumerate(no_backoff, start=1)
    ]


def test_verifier_init_failure_on_every_attempt_fails_with_the_original_message(
    tmp_path: Path, no_backoff: list[float]
) -> None:
    """Retries are bounded; exhausting them reports gh's own initialization error."""
    artifact = tmp_path / "pi-tui"
    artifact.write_bytes(b"core")
    gh_bin, calls = scripted_gh(tmp_path, [(1, INIT_ERROR)])
    with pytest.raises(RuntimeError, match=re.escape(VERIFIER_INIT_FAILURE)) as caught:
        verify_with(gh_bin, artifact)
    assert str(caught.value).startswith(f"GitHub provenance verification failed for '{artifact}': ")
    assert len(calls.read_text().splitlines()) == ATTESTATION_VERIFY_ATTEMPTS
    assert len(no_backoff) == ATTESTATION_VERIFY_ATTEMPTS - 1


@pytest.mark.parametrize(
    "message",
    [
        'Error: verifying with issuer "sigstore.dev": expected SourceRepositoryRef to be '
        "refs/tags/t, got refs/heads/main",
        'Error: expected SAN value to match regex "^https://github.com/o/r/.github/workflows/w.yml"',
        "Error: no attestations found for subject digest sha256:" + "0" * 64,
        "Error: failed to fetch attestations from o/r: HTTP 404: Not Found",
        "Error: failed to choose verifier based on provided bundle issuer: "
        "GitHub verifier is not available (initialization may have failed)",
        "",
    ],
)
def test_real_verification_failure_is_never_retried(
    tmp_path: Path, no_backoff: list[float], caplog: pytest.LogCaptureFixture, message: str
) -> None:
    """Signer, ref, digest and lookup failures fail closed on the first attempt."""
    artifact = tmp_path / "pi-tui"
    artifact.write_bytes(b"core")
    gh_bin, calls = scripted_gh(tmp_path, [(1, message), (0, "verified")])
    with (
        caplog.at_level("WARNING", logger=release.LOGGER.name),
        pytest.raises(RuntimeError, match="GitHub provenance verification failed") as caught,
    ):
        verify_with(gh_bin, artifact)
    assert message in str(caught.value)
    assert len(calls.read_text().splitlines()) == 1
    assert no_backoff == []
    assert caplog.messages == []


def test_verifier_init_message_on_timeout_is_not_a_retry(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, no_backoff: list[float]
) -> None:
    """Only a nonzero `gh` exit is classified; a timeout fails closed even with the text."""
    artifact = tmp_path / "pi-tui"
    artifact.write_bytes(b"core")
    gh_bin = tmp_path / "gh"
    gh_bin.touch()
    calls: list[list[str]] = []

    def timeout(argv: list[str], **_kwargs: Any) -> str:
        """Time out after printing the initialization error.

        Parameters:
            argv (list[str]): GitHub CLI command and arguments.
            **_kwargs (Any): subprocess options.

        Raises:
            subprocess.TimeoutExpired: always.
        """
        calls.append(argv)
        raise subprocess.TimeoutExpired(argv, 120, output=INIT_ERROR)

    monkeypatch.setattr(subprocess, "check_output", timeout)
    with pytest.raises(RuntimeError, match=re.escape(VERIFIER_INIT_FAILURE)):
        verify_with(gh_bin, artifact)
    assert len(calls) == 1
    assert no_backoff == []


def test_fetch_release_binds_bytes_to_explicit_checksums(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Explicit digests (the installer's snapshot) win over a re-read `SHA256SUMS`, before npm runs."""
    tag = "v1.3.0-nredd.8"
    served = b"republished bytes"
    monkeypatch.setattr(release, "urlopen", lambda *_args, **_kwargs: HTTPBody(served))
    monkeypatch.setattr(release, "release_checksums", lambda *_: checksums_for(tag, served))
    monkeypatch.setattr(release, "verify_provenance", lambda path, release_tag: None)
    npm_bin = tmp_path / "npm"
    npm_bin.touch()
    monkeypatch.setattr(release, "NPM_BIN", str(npm_bin))
    npm_calls: list[list[str]] = []
    monkeypatch.setattr(subprocess, "check_output", lambda argv, **kwargs: npm_calls.append(argv) or "")
    with pytest.raises(ValueError, match="checksum mismatch"):
        fetch_release(tag, tmp_path / "prefix", checksums=checksums_for(tag, b"snapshot bytes"))
    assert npm_calls == []


def test_release_tarballs_names_installed_asset_first() -> None:
    """The first name is the coding-agent tarball npm installs; the rest are staged over it."""
    names = release_tarballs("v1.3.0-nredd.8")
    assert names[0] == "earendil-works-pi-coding-agent-1.3.0.tgz"
    assert {f"earendil-works-{p}-1.3.0.tgz" for p in STAGED_PACKAGES} == set(names[1:])
    with pytest.raises(ValueError, match="Not a core fork release tag"):
        release_tarballs("main")


NEW_TAG = "v1.3.0-nredd.8"
NEW_BYTES = b"new core release bytes"


def sri(contents: bytes) -> str:
    """Return the npm SRI sha512 of bytes.

    Parameters:
        contents (bytes): tarball bytes.

    Returns:
        str: `sha512-<base64>`.
    """
    return "sha512-" + base64.b64encode(hashlib.sha512(contents).digest()).decode("ascii")


def write_root(root: Path, tag: str = NEW_TAG, contents: bytes = NEW_BYTES) -> dict[str, str]:
    """Write a root `package.json` and lockfile pinning all four core overrides.

    Parameters:
        root (Path): repository root fixture.
        tag (str): core tag every override names.
        contents (bytes): bytes whose sha512 the lock records.

    Returns:
        dict[str, str]: override name -> URL.
    """
    urls = {f"@earendil-works/{package}": url for package, url in release.release_package_urls(tag).items()}
    (root / "package.json").write_text(json.dumps({"overrides": urls}))
    packages = {
        f"node_modules/{name}": {"resolved": url, "integrity": sri(contents)} for name, url in urls.items()
    }
    (root / "package-lock.json").write_text(json.dumps({"packages": packages}))
    return urls


Edit = Callable[[dict[str, Any]], object]


def merge_at(*path: str, values: dict[str, Any]) -> Edit:
    """Build a fixture edit that merges `values` into the JSON object at `path`.

    Parameters:
        *path (str): keys leading from the document root to the object to extend.
        values (dict[str, Any]): entries to add or replace.

    Returns:
        Edit: callable mutating a parsed document in place.
    """

    def edit(document: dict[str, Any]) -> None:
        """Merge entries into the targeted fixture object.

        Parameters:
            document (dict[str, Any]): parsed fixture to mutate.

        Returns:
            None: selected entries are merged in place.

        Raises:
            KeyError: the fixture lacks the selected path.
        """
        target = document
        for key in path:
            target = target[key]
        target |= values

    return edit


def rewrite(path: Path, edit: Edit) -> None:
    """Apply an in-place edit to a JSON fixture.

    Parameters:
        path (Path): JSON file.
        edit (Edit): callable mutating the parsed document.

    Returns:
        None: the edited fixture is written in place.

    Raises:
        OSError: fixture read or write failed.
        ValueError: fixture is not JSON.
    """
    document = json.loads(path.read_text())
    edit(document)
    path.write_text(json.dumps(document))


@pytest.fixture
def new_release(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> tuple[Path, list[list[str]]]:
    """Serve a non-legacy release offline, recording each `gh` invocation.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): replace checksums, download and `gh`.
        tmp_path (Path): root fixture parent.

    Returns:
        tuple[Path, list[list[str]]]: fixture root and recorded `gh` commands.
    """
    root = tmp_path / "root"
    root.mkdir()
    write_root(root)
    gh_bin = tmp_path / "gh"
    gh_bin.touch()
    gh_calls: list[list[str]] = []
    monkeypatch.setattr(release, "GH_BIN", str(gh_bin))
    monkeypatch.setattr(release, "release_checksums", lambda tag: checksums_for(tag, NEW_BYTES))
    monkeypatch.setattr(release, "urlopen", lambda *_a, **_k: HTTPBody(NEW_BYTES))
    monkeypatch.setattr(subprocess, "check_output", lambda argv, **_k: gh_calls.append(argv) or "ok")
    return root, gh_calls


def test_root_override_gate_passes_all_four_with_exact_provenance(
    new_release: tuple[Path, list[list[str]]],
) -> None:
    """Verify every override's checksum, lock sha512 and provenance at the exact tag."""
    root, gh_calls = new_release
    verify_root_overrides(root)
    assert len(gh_calls) == len(RELEASE_PACKAGES)
    for call in gh_calls:
        assert call[1:3] == ["attestation", "verify"]
        assert call[call.index("--signer-workflow") + 1] == ATTESTATION_WORKFLOW
        assert call[call.index("--source-ref") + 1] == f"refs/tags/{NEW_TAG}"
        assert "--deny-self-hosted-runners" in call


def test_root_override_gate_rejects_resolved_url_mismatch_before_any_download(
    monkeypatch: pytest.MonkeyPatch, new_release: tuple[Path, list[list[str]]]
) -> None:
    """A lock that resolves elsewhere than the override fails without touching the network."""
    root, gh_calls = new_release

    def forbidden(*_args: Any, **_kwargs: Any) -> None:
        """Fail if the gate downloads anything.

        Parameters:
            *_args (Any): ignored positional arguments.
            **_kwargs (Any): ignored keyword arguments.

        Raises:
            AssertionError: always.
        """
        raise AssertionError("downloaded before the lockfile agreed")

    monkeypatch.setattr(release, "urlopen", forbidden)
    rewrite(
        root / "package-lock.json",
        merge_at(
            "packages",
            "node_modules/@earendil-works/pi-ai",
            values={"resolved": "https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-1.3.0.tgz"},
        ),
    )
    with pytest.raises(ValueError, match=r"`resolved` for '@earendil-works/pi-ai'"):
        verify_root_overrides(root)
    assert gh_calls == []


@pytest.mark.parametrize("breakage", ["missing_entry", "no_packages", "no_integrity", "weak_integrity"])
def test_root_override_gate_rejects_missing_or_weak_lock_metadata(
    new_release: tuple[Path, list[list[str]]], breakage: str
) -> None:
    """Missing `packages` metadata or a non-sha512 integrity can never pass."""
    root, _ = new_release
    lock = root / "package-lock.json"
    key = "node_modules/@earendil-works/pi-tui"
    edits: dict[str, Edit] = {
        "missing_entry": lambda doc: doc["packages"].pop(key),
        "no_packages": lambda doc: doc.pop("packages"),
        "no_integrity": lambda doc: doc["packages"][key].pop("integrity"),
        "weak_integrity": merge_at("packages", key, values={"integrity": "sha1-AAAA"}),
    }
    rewrite(lock, edits[breakage])
    with pytest.raises(ValueError, match=r"packages|integrity"):
        verify_root_overrides(root)


def test_root_override_gate_rejects_sha512_mismatch_with_matching_sha256(
    new_release: tuple[Path, list[list[str]]],
) -> None:
    """Bytes recorded by `SHA256SUMS` must also equal the lockfile's sha512."""
    root, _ = new_release
    rewrite(
        root / "package-lock.json",
        merge_at("packages", "node_modules/@earendil-works/pi-ai", values={"integrity": sri(b"other")}),
    )
    with pytest.raises(ValueError, match=r"integrity` mismatch for '@earendil-works/pi-ai'"):
        verify_root_overrides(root)


def test_root_override_gate_rejects_altered_tarball_bytes(
    monkeypatch: pytest.MonkeyPatch, new_release: tuple[Path, list[list[str]]]
) -> None:
    """Served bytes that differ from the recorded sha256 fail before provenance."""
    root, gh_calls = new_release
    monkeypatch.setattr(release, "urlopen", lambda *_a, **_k: HTTPBody(NEW_BYTES + b"tampered"))
    with pytest.raises(ValueError, match="Release checksum mismatch"):
        verify_root_overrides(root)
    assert gh_calls == []


def test_root_override_gate_rejects_altered_legacy_bytes(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Frozen legacy sha256 values still bind the bytes; nothing is skipped for legacy tags."""
    write_root(tmp_path, "v1.3.0-nredd.6")
    monkeypatch.setattr(release, "urlopen", lambda *_a, **_k: HTTPBody(b"altered"))
    monkeypatch.setattr(release, "verify_provenance", lambda *_a: pytest.fail("legacy has no provenance"))
    with pytest.raises(ValueError, match="Release checksum mismatch"):
        verify_root_overrides(tmp_path)


@pytest.mark.parametrize("missing_gh", [True, False])
def test_root_override_gate_fails_on_provenance_failure_or_missing_gh(
    monkeypatch: pytest.MonkeyPatch,
    new_release: tuple[Path, list[list[str]]],
    tmp_path: Path,
    missing_gh: bool,
) -> None:
    """A non-legacy tag without verifiable provenance, or without `gh`, is a hard failure."""
    root, _ = new_release
    if missing_gh:
        monkeypatch.setattr(release, "GH_BIN", str(tmp_path / "absent-gh"))
        with pytest.raises(FileNotFoundError, match="requires `gh`"):
            verify_root_overrides(root)
        return

    def refuse(argv: list[str], **_kwargs: Any) -> str:
        """Simulate `gh attestation verify` rejecting the artifact.

        Parameters:
            argv (list[str]): GitHub CLI command.
            **_kwargs (Any): ignored subprocess options.

        Raises:
            subprocess.CalledProcessError: always.
        """
        raise subprocess.CalledProcessError(1, argv, output="no matching attestation")

    monkeypatch.setattr(subprocess, "check_output", refuse)
    with pytest.raises(RuntimeError, match=r"provenance verification failed.*no matching attestation"):
        verify_root_overrides(root)


def test_root_override_gate_requires_every_core_asset_in_sha256sums(
    monkeypatch: pytest.MonkeyPatch, new_release: tuple[Path, list[list[str]]]
) -> None:
    """A new tag whose `SHA256SUMS` omits one of the four assets is rejected."""
    root, _ = new_release
    partial = dict(list(checksums_for(NEW_TAG, NEW_BYTES).items())[:-1])
    monkeypatch.setattr(release, "release_checksums", lambda _tag: partial)
    with pytest.raises(ValueError, match="does not publish checksums"):
        verify_root_overrides(root)


@pytest.mark.parametrize("breakage", ["extra", "missing", "blanket", "foreign_url", "wrong_asset", "nested"])
def test_root_override_gate_rejects_unexpected_override_shapes(
    new_release: tuple[Path, list[list[str]]], breakage: str
) -> None:
    """No extra, blanket, foreign or mismatched override and no nested lock copy is tolerated."""
    root, _ = new_release
    url = release.release_package_urls(NEW_TAG)["pi-tui"]
    edits: dict[str, Edit] = {
        "extra": merge_at("overrides", values={"@earendil-works/pi-mcp": url}),
        "missing": lambda doc: doc["overrides"].pop("@earendil-works/pi-tui"),
        "blanket": merge_at("overrides", values={"@earendil-works/pi-tui": {".": url}}),
        "foreign_url": merge_at(
            "overrides", values={"@earendil-works/pi-tui": "https://example.com/pi-tui.tgz"}
        ),
        "wrong_asset": merge_at(
            "overrides",
            values={"@earendil-works/pi-tui": release.release_package_urls(NEW_TAG)["pi-ai"]},
        ),
    }
    if breakage == "nested":
        rewrite(
            root / "package-lock.json",
            merge_at(
                "packages",
                values={
                    "node_modules/x/node_modules/@earendil-works/pi-tui": {"resolved": "https://e/x.tgz"}
                },
            ),
        )
        match = "Nested lock entries"
    else:
        rewrite(root / "package.json", edits[breakage])
        match = "overrides|Override"
    with pytest.raises(ValueError, match=match):
        verify_root_overrides(root)


STOCK_VERSION = "1.9.0"
STOCK_PACKAGES = ("pi-agent-core", "pi-ai", "pi-codemode", "pi-coding-agent", "pi-mcp", "pi-tui")


def write_stock_root(root: Path) -> None:
    """Write a stock root: exact-version overrides, a reviewed pin and a lock matching it.

    Parameters:
        root (Path): repository root fixture.

    Returns:
        None: the fixture files are written in place.
    """
    digests = {package: hashlib.sha512(package.encode()).hexdigest() for package in STOCK_PACKAGES}
    pin = {
        "tag": f"v{STOCK_VERSION}",
        "npm": {"sha512": digests["pi-coding-agent"]},
        "siblings": {
            f"node_modules/@earendil-works/{package}": {"sha512": digest}
            for package, digest in digests.items()
            if package != "pi-coding-agent"
        },
    }
    (root / "release" / "upstream").mkdir(parents=True)
    (root / "release" / "upstream" / f"pi-{STOCK_VERSION}.json").write_text(json.dumps(pin))
    overrides = {f"@earendil-works/{package}": STOCK_VERSION for package in release.RELEASE_PACKAGES}
    (root / "package.json").write_text(json.dumps({"overrides": overrides}))
    packages = {
        f"node_modules/@earendil-works/{package}": {
            "version": STOCK_VERSION,
            "resolved": f"https://registry.npmjs.org/@earendil-works/{package}/-/{package}-{STOCK_VERSION}.tgz",
            "integrity": "sha512-" + base64.b64encode(bytes.fromhex(digest)).decode(),
        }
        for package, digest in digests.items()
    }
    (root / "package-lock.json").write_text(json.dumps({"packages": packages}))


@pytest.fixture
def stock_root(tmp_path: Path) -> Path:
    """Build a passing stock root fixture.

    Parameters:
        tmp_path (Path): root fixture parent.

    Returns:
        Path: the fixture root.
    """
    write_stock_root(tmp_path)
    return tmp_path


def test_stock_root_gate_passes_offline_against_the_reviewed_pin(
    monkeypatch: pytest.MonkeyPatch, stock_root: Path
) -> None:
    """Exact-version overrides verify from the lock and reviewed pin alone, with no download or `gh`."""
    monkeypatch.setattr(release, "urlopen", lambda *_a, **_k: pytest.fail("stock gate must stay offline"))
    monkeypatch.setattr(subprocess, "check_output", lambda *_a, **_k: pytest.fail("no `gh` for stock"))
    verify_root_overrides(stock_root)


def test_real_roots_pass_the_gate_for_stock_and_the_retained_fork_baseline() -> None:
    """The repository root verifies offline as stock; the baseline keeps fork URLs and a lock for them."""
    root = Path(__file__).resolve().parents[3]
    verify_root_overrides(root)
    baseline = json.loads((root / "release/baselines/fork-nredd.13/package.json").read_text())
    pins = release._root_override_pins(baseline)
    assert {tag for tag, _url in pins.values()} == {ROOT_OVERRIDE_TAG}
    assert release._stock_override_version(baseline) is None


@pytest.mark.parametrize(
    ("breakage", "match"),
    [
        ("integrity", r"`integrity` for '@earendil-works/pi-ai'.*reviewed"),
        ("sibling_integrity", r"`integrity` for '@earendil-works/pi-mcp'"),
        ("resolved", r"`resolved` for '@earendil-works/pi-tui'"),
        ("version", r"`version` for '@earendil-works/pi-tui'"),
        ("fork_url", r"still resolve fork release assets"),
        ("nested", r"Nested lock entries"),
        ("missing_entry", r"no `packages` entry for 'node_modules/@earendil-works/pi-codemode'"),
        ("bad_digest", r"has no SHA-512"),
        ("wrong_tag", r"not a `v1.9.0` pin"),
        ("unreviewed", r"does not review overrides"),
        ("no_packages", r"no `packages` metadata"),
    ],
)
def test_stock_root_gate_rejects_drift_from_the_reviewed_pin(
    stock_root: Path, breakage: str, match: str
) -> None:
    """Any lock, pin or override disagreement fails closed."""
    lock, pin = stock_root / "package-lock.json", stock_root / "release/upstream/pi-1.9.0.json"
    key = "node_modules/@earendil-works/"
    edits: dict[str, tuple[Path, Edit]] = {
        "integrity": (lock, merge_at("packages", key + "pi-ai", values={"integrity": sri(b"x")})),
        "sibling_integrity": (lock, merge_at("packages", key + "pi-mcp", values={"integrity": sri(b"x")})),
        "resolved": (lock, merge_at("packages", key + "pi-tui", values={"resolved": "https://e/x.tgz"})),
        "version": (lock, merge_at("packages", key + "pi-tui", values={"version": "1.3.0"})),
        "fork_url": (
            lock,
            merge_at("packages", values={"x": {"resolved": release.RELEASE_URL_PREFIX + "v1/x.tgz"}}),
        ),
        "nested": (lock, merge_at("packages", values={"node_modules/a/" + key + "pi-ai": {}})),
        "missing_entry": (lock, lambda doc: doc["packages"].pop(key + "pi-codemode")),
        "bad_digest": (pin, merge_at("npm", values={"sha512": "zz"})),
        "wrong_tag": (pin, merge_at(values={"tag": "v1.3.0"})),
        "unreviewed": (pin, lambda doc: doc["siblings"].pop(key + "pi-ai")),
        "no_packages": (lock, lambda doc: doc.pop("packages")),
    }
    target, edit = edits[breakage]
    rewrite(target, edit)
    with pytest.raises(ValueError, match=match):
        verify_root_overrides(stock_root)


def test_stock_root_gate_requires_a_reviewed_pin_file(stock_root: Path) -> None:
    """An exact version with no `release/upstream/pi-<version>.json` cannot pass."""
    (stock_root / "release/upstream/pi-1.9.0.json").unlink()
    with pytest.raises(ValueError, match="Could not read JSON"):
        verify_root_overrides(stock_root)


def test_mixed_or_blanket_overrides_fall_through_to_the_fork_shape_check(stock_root: Path) -> None:
    """Mixed versions or non-string overrides are never stock; the fork verifier names the problem."""
    rewrite(stock_root / "package.json", merge_at("overrides", values={"@earendil-works/pi-tui": "1.8.0"}))
    with pytest.raises(ValueError, match="Override '@earendil-works/pi-coding-agent' must be a"):
        verify_root_overrides(stock_root)
    rewrite(stock_root / "package.json", merge_at("overrides", values={"@earendil-works/pi-tui": "latest"}))
    with pytest.raises(ValueError, match="must be a"):
        verify_root_overrides(stock_root)


def test_root_override_gate_runs_before_install_and_blocks_it(tmp_path: Path) -> None:
    """`make install` verifies first: a bad lock stops it before `npm` or `uv` ever run."""
    root = tmp_path / "root"
    root.mkdir()
    shutil.copy(Path(__file__).resolve().parents[3] / "Makefile", root / "Makefile")
    (root / "release").symlink_to(Path(__file__).resolve().parents[3] / "release")
    write_root(root, "v1.3.0-nredd.6")
    rewrite(
        root / "package-lock.json",
        merge_at("packages", "node_modules/@earendil-works/pi-ai", values={"resolved": "https://e/x.tgz"}),
    )
    commands, marker = tmp_path / "commands", tmp_path / "ran"
    commands.mkdir()
    for tool in ("npm", "uv"):
        (commands / tool).write_text(f"#!/bin/sh\necho {shlex.quote(tool)} >> {shlex.quote(str(marker))}\n")
        (commands / tool).chmod(0o755)
    env = os.environ | {"PATH": f"{commands}{os.pathsep}{os.environ['PATH']}"}
    completed = subprocess.run(
        ["make", "install"], cwd=root, env=env, capture_output=True, text=True, check=False
    )
    assert completed.returncode != 0
    assert "Root core override verification failed" in completed.stderr
    assert not marker.exists()


def test_make_install_hides_token_from_installers_but_not_preflight(tmp_path: Path) -> None:
    """Only the preflight sees `GH_TOKEN`; npm, uv sync and lint bootstrap run without it."""
    root = tmp_path / "root"
    root.mkdir()
    shutil.copy(Path(__file__).resolve().parents[3] / "Makefile", root / "Makefile")
    (root / "release").symlink_to(Path(__file__).resolve().parents[3] / "release")
    (root / "tests/integration").mkdir(parents=True)
    commands, log = tmp_path / "commands", tmp_path / "seen"
    commands.mkdir()
    for tool in ("python3", "npm", "uv"):
        (commands / tool).write_text(
            f'#!/bin/sh\necho "{tool}=${{GH_TOKEN:-unset}}" >> {shlex.quote(str(log))}\n'
        )
        (commands / tool).chmod(0o755)
    env = os.environ | {"PATH": f"{commands}{os.pathsep}{os.environ['PATH']}", "GH_TOKEN": "fixture-token"}
    completed = subprocess.run(
        ["make", "install"], cwd=root, env=env, capture_output=True, text=True, check=False
    )
    assert completed.returncode == 0, completed.stderr
    assert log.read_text().splitlines() == [
        "python3=fixture-token",
        "npm=unset",
        "npm=unset",
        "uv=unset",
        "uv=unset",
        "uv=unset",
    ]


NPM_FETCH_RETRY = MappingProxyType(
    {
        "fetch-retries": "7",
        "fetch-retry-factor": "2",
        "fetch-retry-mintimeout": "5000",
        "fetch-retry-maxtimeout": "30000",
    }
)


def test_root_npmrc_bounds_npm_fetch_retries_for_every_workspace() -> None:
    """The one root `.npmrc` pins bounded fetch retries, and npm reads it from a workspace dir too.

    Raises:
        AssertionError: the pins drift, the worst-case backoff grows, or npm ignores the file.
    """
    root = Path(__file__).resolve().parents[3]
    settings = dict(
        line.split("=", 1)
        for line in (root / ".npmrc").read_text().splitlines()
        if line.strip() and not line.startswith("#")
    )
    assert settings == NPM_FETCH_RETRY
    minimum, maximum = int(settings["fetch-retry-mintimeout"]), int(settings["fetch-retry-maxtimeout"])
    delays = [
        min(minimum * int(settings["fetch-retry-factor"]) ** n, maximum)
        for n in range(int(settings["fetch-retries"]))
    ]
    assert sum(delays) == 155_000
    # One window for npm and `release.fetch_bytes` (#531).
    assert int(settings["fetch-retries"]) == FETCH_ATTEMPTS - 1
    assert delays == [release.fetch_retry_backoff(attempt) * 1000 for attempt in range(1, FETCH_ATTEMPTS)]
    # Ambient `npm_config_*` would override the file; drop it so this observes `.npmrc` alone.
    env = {key: value for key, value in os.environ.items() if not key.lower().startswith("npm_config_")}
    seen = subprocess.run(
        [
            release.NPM_BIN,
            "exec",
            "--offline",
            "-c",
            'echo "$npm_config_local_prefix $npm_config_fetch_retries $npm_config_fetch_retry_factor '
            '$npm_config_fetch_retry_mintimeout $npm_config_fetch_retry_maxtimeout"',
        ],
        cwd=root / "packages" / "subagents",
        env=env,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split()
    assert seen == [str(root.resolve()), *NPM_FETCH_RETRY.values()]


def test_cli_verify_flag_reports_failure_and_rejects_prefix(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The CLI exits with the failure text and refuses the fetch-only `--prefix`."""
    monkeypatch.setattr(sys, "argv", ["release", "--verify-root-overrides", "--root", str(tmp_path)])
    with pytest.raises(SystemExit, match="Root core override verification failed"):
        release.main()
    monkeypatch.setattr(sys, "argv", ["release", "--verify-root-overrides", "--prefix", str(tmp_path)])
    with pytest.raises(SystemExit) as caught:
        release.main()
    assert caught.value.code == 2


@pytest.mark.parametrize("caller", ["fetch", "snapshot", "checksums", "asset", "promotion", "attestation"])
@pytest.mark.parametrize(
    ("failure", "reason", "status"),
    [
        (HTTPError("https://error.invalid/", 404, "Not Found", Message(), None), "HTTP 404 Not Found", 404),
        (HTTPError("https://error.invalid/", 403, "Forbidden", Message(), None), "HTTP 403 Forbidden", 403),
        (
            HTTPError("https://error.invalid/", 500, "Internal Server Error", Message(), None),
            "HTTP 500 Internal Server Error",
            500,
        ),
        (
            HTTPError("https://error.invalid/", 429, "Too Many Requests", Message(), None),
            "HTTP 429 Too Many Requests",
            429,
        ),
        (HTTPError("https://error.invalid/", 404, "", Message(), None), "HTTP 404 Not Found", 404),
        (HTTPError("https://error.invalid/", 599, "", Message(), None), "HTTP 599 Unknown reason", 599),
        (HTTPError("https://error.invalid/", 504, "", Message(), None), "HTTP 504 Gateway Timeout", 504),
        (
            ConnectionResetError(errno.ECONNRESET, "Connection reset by peer"),
            "I/O error: Connection reset by peer",
            None,
        ),
        (URLError(gaierror(-2, "platform-specific DNS detail")), "DNS lookup failed", None),
        (TimeoutError("platform-specific timeout detail"), "Request timed out", None),
        (URLError(TimeoutError("wrapped timeout detail")), "Request timed out", None),
        (IncompleteRead(b"abc", 7), "Incomplete response: received 3 bytes, expected 7 more", None),
        (IncompleteRead(b"abc"), "Incomplete response: received 3 bytes", None),
    ],
)
def test_shared_fetch_diagnostics_are_stable(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    no_backoff: list[float],
    *,
    caller: str,
    failure: Exception,
    reason: str,
    status: int | None,
) -> None:
    """Preserve one clean URL/reason across every shared download boundary and rate-limit fallback.

    Parameters:
        tmp_path (Path): isolated artifact and output paths.
        monkeypatch (pytest.MonkeyPatch): deterministic failed network boundary.
        no_backoff (list[float]): recorded retry delays; transient failures exhaust every attempt.
        caller (str): shared-fetch consumer under test.
        failure (Exception): concrete urllib/protocol failure.
        reason (str): literal public diagnostic contract, independent of exception repr.
        status (int | None): HTTP status retained for rate-limit decisions.

    Returns:
        None: exact text, URL cardinality, status and exception chaining match the contract.

    Raises:
        AssertionError: a consumer changes the normalized text, status or sanitized exception graph.
    """
    artifact = tmp_path / "snapshot.json"
    artifact.write_bytes(b"snapshot")
    destination = tmp_path / "download"
    url = "https://downloads.example.invalid/core.tgz"
    if caller == "checksums":
        url = f"https://github.com/nredd/pi/releases/download/{NEW_TAG}/SHA256SUMS"
    elif caller == "attestation":
        url = (
            "https://api.github.com/repos/o/r/attestations/sha256:" + hashlib.sha256(b"snapshot").hexdigest()
        )
    requests: list[str] = []

    def failed(request: Any, **kwargs: Any) -> Any:
        """Raise the selected real exception before a response can be consumed.

        Parameters:
            request (Any): public URL or request.
            **kwargs (Any): ignored transport options.

        Returns:
            Any: never returned.

        Raises:
            Exception: selected HTTP, DNS, timeout or incomplete-read fixture.
        """
        requests.append(request.full_url if isinstance(request, Request) else request)
        raise failure

    monkeypatch.setattr(release, "urlopen", failed)
    calls = {
        "fetch": partial(release.fetch_bytes, url),
        "snapshot": partial(install.download, url, destination),
        "checksums": partial(release.release_checksums, NEW_TAG),
        "asset": partial(release.download_verified_asset, url, NEW_TAG, {}, destination),
        "promotion": partial(promotion._fetch_asset, url, destination),
        "attestation": partial(release.attestation_bundle, "o/r", artifact, destination),
    }
    expected_types = {
        "fetch": release.FetchError,
        "snapshot": install.VerificationError,
        "checksums": ValueError,
        "asset": release.FetchError,
        "promotion": promotion.EvidenceError,
        "attestation": AttestationRateLimitedError if status in {403, 429} else RuntimeError,
    }
    expected = f"Could not fetch '{url}': {reason}"
    if caller == "attestation":
        expected = (
            "Anonymous attestations API refused: "
            if status in {403, 429}
            else "Attestation lookup failed for 'snapshot.json': "
        ) + expected
    with pytest.raises(expected_types[caller]) as caught:
        calls[caller]()
    assert str(caught.value) == expected
    assert str(caught.value).count(url) == 1
    transient = status in {429, 504} or reason in {"Request timed out", "I/O error: Connection reset by peer"}
    assert requests == [url] * (FETCH_ATTEMPTS if transient else 1)
    assert len(no_backoff) == len(requests) - 1
    error = caught.value if isinstance(caught.value, release.FetchError) else caught.value.__cause__
    assert isinstance(error, release.FetchError)
    assert error.status == status
    assert isinstance(error.__cause__, RuntimeError)
    assert error.__cause__ is not failure
    assert error.__context__ is None
    assert error.__cause__.__context__ is None
    assert type(failure).__name__ in str(error.__cause__)
    assert not destination.exists()


@pytest.mark.parametrize("caller", ["snapshot", "promotion"])
def test_local_write_diagnostics_stay_separate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caller: str,
) -> None:
    """A successful fetch followed by denied output must remain a local-I/O domain failure.

    Parameters:
        tmp_path (Path): output destination.
        monkeypatch (pytest.MonkeyPatch): successful network and failed write boundaries.
        caller (str): snapshot or promotion consumer.

    Returns:
        None: output failure retains its own operation and original non-FetchError cause.
    """
    url = "https://downloads.example.invalid/core.tgz"
    failure = PermissionError(errno.EACCES, "output denied")

    def denied(path: Path, data: bytes) -> int:
        """Refuse the local output write after the response body has been read.

        Parameters:
            path (Path): output destination.
            data (bytes): successfully downloaded bytes.

        Returns:
            int: never returned.

        Raises:
            PermissionError: fixture output permission was denied.
            AssertionError: fetched bytes differ from the fixture body.
        """
        assert data == b"downloaded"
        raise failure

    monkeypatch.setattr(release, "urlopen", lambda *args, **kwargs: HTTPBody(b"downloaded"))
    monkeypatch.setattr(Path, "write_bytes", denied)
    error_type = install.VerificationError if caller == "snapshot" else promotion.EvidenceError
    download = install.download if caller == "snapshot" else promotion._fetch_asset
    with pytest.raises(error_type) as caught:
        download(url, tmp_path / "output")
    assert str(caught.value) == f"Could not download '{url}': [Errno {errno.EACCES}] output denied"
    assert caught.value.__cause__ is failure
    assert not isinstance(caught.value.__cause__, release.FetchError)


class LocalHTTPTransport(HTTPSHandler):
    """Replace only TLS transport, keeping real HTTP parsing and redirect policy in tests."""

    def https_open(self, req: Request) -> Any:
        """Connect to the loopback HTTP server for a logical HTTPS request.

        Parameters:
            req (Request): logical HTTPS URL with the fixture's host and port.

        Returns:
            Any: real urllib HTTP response, not an injected stream or exception.
        """
        return self.do_open(HTTPConnection, req)


HTTPReply = Callable[[str], tuple[dict[str, str], bytes]]


@contextmanager
def http_responses(
    reply: HTTPReply, *, received: list[dict[str, str]] | None = None
) -> Iterator[tuple[str, Callable[..., Any], list[str]]]:
    """Serve controlled wire responses with the production HTTPS redirect handler.

    Parameters:
        reply (HTTPReply): response headers and wire body selected by path.
        received (list[dict[str, str]] | None): optional captured request headers.

    Yields:
        tuple[str, Callable[..., Any], list[str]]: logical base URL, opener and requested paths.
    """
    requests: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        """Serve exact malformed headers/bodies and silence request logs."""

        def do_GET(self) -> None:
            """Write one controlled response and close it, as urllib requests.

            Returns:
                None: response headers and body were written.

            Raises:
                OSError: response socket write failed.
            """
            requests.append(self.path)
            if received is not None:
                received.append(dict(self.headers.items()))
            headers, body = reply(self.path)
            self.send_response(302 if "Location" in headers else 200)
            for key, value in headers.items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)
            self.close_connection = True

        def log_message(self, format: str, *args: Any) -> None:
            """Suppress the fixture's HTTP access log.

            Parameters:
                format (str): ignored log format.
                *args (Any): ignored log values.

            Returns:
                None: no log output is emitted.
            """

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    opener = build_opener(ProxyHandler({}), LocalHTTPTransport(), release.HTTPSRedirectHandler())
    try:
        yield f"https://127.0.0.1:{server.server_port}", opener.open, requests
    finally:
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()
        assert not thread.is_alive()


@pytest.mark.parametrize(
    "header", ["Authorization", "Cookie", "Proxy-Authorization", "X-Api-Key", "X-Auth-Token", "Accept"]
)
@pytest.mark.parametrize("unredirected", [False, True])
def test_public_fetch_redirect_header_contract(
    monkeypatch: pytest.MonkeyPatch, header: str, unredirected: bool
) -> None:
    """Real different-port origins may receive Accept, never arbitrary caller credential headers."""
    received: list[dict[str, str]] = []
    with (
        http_responses(lambda path: ({"Content-Length": "2"}, b"ok"), received=received) as (
            target,
            _,
            target_paths,
        ),
        http_responses(lambda path: ({"Location": target + "/asset"}, b"")) as (
            origin,
            opener,
            origin_paths,
        ),
    ):
        monkeypatch.setattr(release, "urlopen", opener)
        request = Request(origin + "/redirect")
        if unredirected:
            request.add_unredirected_header(header, "sentinel")
        else:
            request.add_header(header, "sentinel")
        if header == "Accept":
            assert release.fetch_bytes(request) == b"ok"
            assert origin_paths == ["/redirect"]
            assert target_paths == ["/asset"]
            assert received[0].get("Accept") == (None if unredirected else "sentinel")
        else:
            with pytest.raises(release.FetchError, match="only the `Accept`"):
                release.fetch_bytes(request)
            assert origin_paths == target_paths == []
            assert received == []


WireReply = tuple[int, dict[str, str], bytes]


@contextmanager
def scripted_http(replies: list[WireReply]) -> Iterator[tuple[str, Callable[..., Any], list[str]]]:
    """Serve successive status/header/body replies from a real loopback HTTP server.

    Request `n` gets `replies[n]`; requests past the end repeat the last reply.

    Parameters:
        replies (list[WireReply]): status, headers and body per request.

    Yields:
        tuple[str, Callable[..., Any], list[str]]: logical asset URL, opener and requested paths.
    """
    requests: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        """Answer from the script and silence request logs."""

        def do_GET(self) -> None:
            """Write the next scripted response and close the connection.

            Returns:
                None: response headers and body were written.

            Raises:
                OSError: response socket write failed.
            """
            requests.append(self.path)
            status, headers, body = replies[min(len(requests), len(replies)) - 1]
            self.send_response(status)
            for key, value in {"Content-Length": str(len(body)), **headers}.items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)
            self.close_connection = True

        def log_message(self, format: str, *args: Any) -> None:
            """Suppress the fixture's HTTP access log.

            Parameters:
                format (str): ignored log format.
                *args (Any): ignored log values.

            Returns:
                None: no log output is emitted.
            """

    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    opener = build_opener(ProxyHandler({}), LocalHTTPTransport(), release.HTTPSRedirectHandler())
    try:
        yield f"https://127.0.0.1:{server.server_port}/asset.tgz", opener.open, requests
    finally:
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()
        assert not thread.is_alive()


@pytest.mark.parametrize(
    ("status", "phrase"),
    [
        (502, "Bad Gateway"),
        (503, "Service Unavailable"),
        (504, "Gateway Timeout"),
        (429, "Too Many Requests"),
    ],
)
def test_transient_status_is_retried_from_scratch_then_passes(
    monkeypatch: pytest.MonkeyPatch,
    no_backoff: list[float],
    caplog: pytest.LogCaptureFixture,
    status: int,
    phrase: str,
) -> None:
    """A transient status restarts the whole download; the error body is never kept."""
    with scripted_http([(status, {}, b"partial"), (200, {}, b"complete")]) as (url, opener, requests):
        monkeypatch.setattr(release, "urlopen", opener)
        with caplog.at_level("WARNING", logger=release.LOGGER.name):
            assert release.fetch_bytes(url) == b"complete"
    assert requests == ["/asset.tgz"] * 2
    assert no_backoff == [FETCH_RETRY_BACKOFF_SECONDS]
    assert caplog.messages == [
        f"Transient fetch failure for '{url}': HTTP {status} {phrase} "
        f"(attempt 1/{FETCH_ATTEMPTS}); retrying in {FETCH_RETRY_BACKOFF_SECONDS:g}s"
    ]


def test_transient_status_on_every_attempt_fails_with_the_original_message(
    monkeypatch: pytest.MonkeyPatch, no_backoff: list[float], caplog: pytest.LogCaptureFixture
) -> None:
    """Retries are bounded, back off, and exhausting them reports the last attempt's status."""
    with scripted_http([(504, {}, b"")]) as (url, opener, requests):
        monkeypatch.setattr(release, "urlopen", opener)
        with (
            caplog.at_level("WARNING", logger=release.LOGGER.name),
            pytest.raises(release.FetchError) as caught,
        ):
            release.fetch_bytes(url)
    assert str(caught.value) == f"Could not fetch '{url}': HTTP 504 Gateway Timeout"
    assert caught.value.status == 504
    assert len(requests) == FETCH_ATTEMPTS
    assert no_backoff == [release.fetch_retry_backoff(attempt) for attempt in range(1, FETCH_ATTEMPTS)]
    assert len(caplog.messages) == FETCH_ATTEMPTS - 1


def test_transient_retries_stop_at_the_wall_clock_deadline(
    monkeypatch: pytest.MonkeyPatch, no_backoff: list[float]
) -> None:
    """Slow transient failures (`FETCH_TIMEOUT_SECONDS` stalls) stop at `FETCH_RETRY_DEADLINE_SECONDS`.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Replace clock and transport.
        no_backoff (list[float]): Recorded retry delays.
    """
    clock = [0.0]
    monkeypatch.setattr(release.time, "monotonic", lambda: clock[0])

    def timed_out(request: object, timeout: float) -> object:
        """Spend one full socket timeout, then fail like a stalled CDN.

        Parameters:
            request (object): ignored request.
            timeout (float): the per-attempt socket timeout.

        Returns:
            object: never returns.

        Raises:
            TimeoutError: always.
        """
        clock[0] += timeout
        raise TimeoutError("timed out")

    monkeypatch.setattr(release, "urlopen", timed_out)
    with pytest.raises(release.FetchError, match="timed out"):
        release.fetch_bytes("https://downloads.example.invalid/core.tgz")
    # 120s + 5s + 120s + 10s + 120s = 375s: a third retry would start past 300s.
    assert release.FETCH_TIMEOUT_SECONDS == 120
    assert no_backoff == [release.fetch_retry_backoff(1), release.fetch_retry_backoff(2)]
    assert (
        sum(release.fetch_retry_backoff(attempt) for attempt in range(1, FETCH_ATTEMPTS))
        <= release.FETCH_RETRY_DEADLINE_SECONDS
    )


@pytest.mark.parametrize("status", [400, 401, 403, 404, 408, 410, 500, 501, 505])
def test_permanent_status_is_never_retried(
    monkeypatch: pytest.MonkeyPatch, no_backoff: list[float], caplog: pytest.LogCaptureFixture, status: int
) -> None:
    """Every status outside the transient set fails on the first attempt with no warning."""
    with scripted_http([(status, {}, b""), (200, {}, b"complete")]) as (url, opener, requests):
        monkeypatch.setattr(release, "urlopen", opener)
        with (
            caplog.at_level("WARNING", logger=release.LOGGER.name),
            pytest.raises(release.FetchError) as caught,
        ):
            release.fetch_bytes(url)
    assert caught.value.status == status
    assert requests == ["/asset.tgz"]
    assert no_backoff == []
    assert caplog.messages == []


@pytest.mark.parametrize(
    ("reply", "match"),
    [
        ((200, {}, b"wrong bytes"), "Release checksum mismatch"),
        ((200, {"Content-Length": "99"}, b"short"), "Content-Length mismatch"),
        ((302, {"Location": "http://127.0.0.1/asset.tgz"}, b""), "Redirect requires HTTPS"),
    ],
)
def test_integrity_refusals_are_never_retried(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    no_backoff: list[float],
    reply: WireReply,
    match: str,
) -> None:
    """A digest, size or redirect refusal fails once; the sha256 check stays the final word."""
    with scripted_http([reply, (200, {}, NEW_BYTES)]) as (url, opener, requests):
        monkeypatch.setattr(release, "urlopen", opener)
        checksums = {url: hashlib.sha256(NEW_BYTES).hexdigest()}
        with pytest.raises((release.FetchError, ValueError), match=match):
            release.download_verified_asset(
                url, NEW_TAG, checksums, tmp_path / "asset.tgz", provenance=lambda *_: None
            )
    assert requests == ["/asset.tgz"]
    assert no_backoff == []


@pytest.mark.parametrize(
    ("retry_after", "delay"),
    [
        ("1", 1.0),
        ("0", 0.0),
        ("3600", FETCH_RETRY_AFTER_CAP_SECONDS),
        ("Wed, 21 Oct 2015 07:28:00 GMT", FETCH_RETRY_BACKOFF_SECONDS),
        ("-5", FETCH_RETRY_BACKOFF_SECONDS),
    ],
)
def test_rate_limit_honors_capped_retry_after(
    monkeypatch: pytest.MonkeyPatch, no_backoff: list[float], retry_after: str, delay: float
) -> None:
    """429's delta-seconds `Retry-After` replaces the backoff, capped; anything else is ignored."""
    with scripted_http([(429, {"Retry-After": retry_after}, b""), (200, {}, b"complete")]) as (
        url,
        opener,
        requests,
    ):
        monkeypatch.setattr(release, "urlopen", opener)
        assert release.fetch_bytes(url) == b"complete"
    assert len(requests) == 2
    assert no_backoff == [delay]


@pytest.mark.parametrize("status", [502, 503, 504])
def test_server_error_ignores_retry_after(
    monkeypatch: pytest.MonkeyPatch, no_backoff: list[float], status: int
) -> None:
    """Only 429 honors `Retry-After`; a 5xx keeps the fixed doubling backoff."""
    with scripted_http([(status, {"Retry-After": "30"}, b"")]) as (url, opener, requests):
        monkeypatch.setattr(release, "urlopen", opener)
        with pytest.raises(release.FetchError):
            release.fetch_bytes(url)
    assert len(requests) == FETCH_ATTEMPTS
    assert no_backoff == [release.fetch_retry_backoff(attempt) for attempt in range(1, FETCH_ATTEMPTS)]


@pytest.mark.parametrize(
    "failure",
    [
        ConnectionResetError(errno.ECONNRESET, "Connection reset by peer"),
        URLError(ConnectionResetError(errno.ECONNRESET, "Connection reset by peer")),
        TimeoutError("The read operation timed out"),
        URLError(TimeoutError("timed out")),
    ],
)
def test_reset_and_timeout_are_retried(
    monkeypatch: pytest.MonkeyPatch, no_backoff: list[float], failure: Exception
) -> None:
    """A connection reset or socket timeout, raw or urllib-wrapped, restarts the download."""
    outcomes: list[Exception | bytes] = [failure, b"complete"]

    def flaky(request: Any, **kwargs: Any) -> Any:
        """Fail once with the selected transport error, then serve the body.

        Parameters:
            request (Any): ignored URL/request.
            **kwargs (Any): ignored transport options.

        Returns:
            Any: the complete response.

        Raises:
            Exception: the selected transport failure, on the first call only.
        """
        outcome = outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return HTTPBody(outcome)

    monkeypatch.setattr(release, "urlopen", flaky)
    assert release.fetch_bytes("https://downloads.example.invalid/core.tgz") == b"complete"
    assert outcomes == []
    assert no_backoff == [FETCH_RETRY_BACKOFF_SECONDS]


def test_nonlegacy_core_truncation_is_exit_three(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """The real non-legacy checksum/asset verification path normalizes a broken chunked transfer."""
    model_supported_platform(monkeypatch)
    snapshot = promotion.load_promoted_snapshot(
        (Path(__file__).parent / "fixtures" / "stack-snapshot-24889f7.json").read_bytes(),
        "24889f7896be7157bf9077a41465a3b29620879f",
    )
    core = snapshot.stack.core.model_copy(update={"tag": NEW_TAG})
    snapshot = snapshot.model_copy(update={"stack": snapshot.stack.model_copy(update={"core": core})})
    # The release publishes all four core tarballs; the stack records digests for only two of them.
    agent_core = "earendil-works-pi-agent-core-1.3.0.tgz"
    unrecorded = {agent_core: "a" * 64, "earendil-works-pi-ai-1.3.0.tgz": "b" * 64}
    published = {**core.integrity, **unrecorded}
    sums = "".join(f"{digest}  {name}\n" for name, digest in published.items()).encode()

    def reply(path: str) -> tuple[dict[str, str], bytes]:
        """Serve valid checksums, then a genuinely truncated chunked asset.

        Parameters:
            path (str): requested URL path.

        Returns:
            tuple[dict[str, str], bytes]: framing headers and controlled wire body.
        """
        if path.endswith("SHA256SUMS"):
            return {"Content-Length": str(len(sums))}, sums
        return {"Transfer-Encoding": "chunked"}, b"10\r\npartial"

    with http_responses(reply) as (base, opener, requests):
        monkeypatch.setattr(release, "RELEASE_URL_PREFIX", base + "/")
        monkeypatch.setattr(release, "urlopen", opener)
        # Keep the old downloader local too when this test is run with finding 1 reverted.
        monkeypatch.setattr(promotion, "urlopen", opener, raising=False)
        monkeypatch.setattr(install, "preflight", lambda *args: {"node": "node"})
        monkeypatch.setattr(install, "verify_snapshot", lambda *args, **kwargs: snapshot)
        monkeypatch.setattr(
            install, "verify_provenance_anonymously", lambda *args: pytest.fail("attested partial bytes")
        )
        monkeypatch.setattr(install.Path, "home", classmethod(lambda cls: tmp_path))
        monkeypatch.setattr(install, "is_wsl", lambda: False)
        for key in ("XDG_DATA_HOME", "PI_CODING_AGENT_DIR"):
            monkeypatch.delenv(key, raising=False)
        assert install.main([snapshot.source_sha, "--plan"]) == install.ExitCode.VERIFICATION
        assert len(requests) == 2
        assert requests[0].endswith("SHA256SUMS")
        assert requests[1].endswith(".tgz")
    # Assets are verified in name order, so the first (and truncated) download is pi-agent-core.
    url = f"{base}/{NEW_TAG}/{agent_core}"
    assert caplog.messages == [
        f"VERIFICATION FAILED, nothing changed: Core release '{NEW_TAG}' rejected: "
        f"Could not fetch '{url}': Incomplete response: received 0 bytes"
    ]
    assert not (tmp_path / ".local").exists()


@pytest.mark.parametrize(
    ("length", "body", "reason"),
    [
        ("bad", b"abcdef", "Invalid Content-Length: '['bad']'"),
        ("-1", b"abcdef", "Invalid Content-Length: '['-1']'"),
        ("1", b"abcdef", "Content-Length mismatch: expected 1 bytes, received 6"),
        ("10", b"abcdef", "Content-Length mismatch: expected 10 bytes, received 6"),
        ("33", b"x" * 33, "Content-Length exceeds 32 bytes"),
        (None, b"x" * 33, "Response exceeds 32 bytes"),
    ],
    ids=["bad", "negative", "short", "truncated", "oversized-header", "oversized-body"],
)
def test_wire_content_length_failure_is_exit_three(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    *,
    length: str | None,
    body: bytes,
    reason: str,
) -> None:
    """Real HTTP framing failures must retain exact bounded-read diagnostics.

    Parameters:
        tmp_path (Path): output fixture.
        monkeypatch (pytest.MonkeyPatch): real wire transport and CLI download seam.
        caplog (pytest.LogCaptureFixture): actual CLI diagnostic.
        length (str | None): wire length header.
        body (bytes): response body.
        reason (str): literal expected framing/size reason.

    Returns:
        None: exact diagnostics and non-mutation hold for malformed, mismatched and oversized bodies.
    """
    headers = {"Content-Length": length} if length is not None else {}
    destination = tmp_path / "asset"
    monkeypatch.setattr(release, "MAX_FETCH_BYTES", 32)
    with http_responses(lambda path: (headers, body)) as (base, opener, requests):
        monkeypatch.setattr(release, "urlopen", opener)

        def run(*args: Any) -> install.ExitCode:
            """Run the real download and CLI error boundary without other verification setup.

            Parameters:
                *args (Any): ignored installer invocation arguments.

            Returns:
                install.ExitCode: successful download status.

            Raises:
                install.VerificationError: invalid wire response.
            """
            install.download(base + "/asset", destination)
            return install.ExitCode.OK

        monkeypatch.setattr(install, "run", run)
        assert install.main(["a" * 40]) == install.ExitCode.VERIFICATION
        assert requests == ["/asset"]
    assert caplog.messages == [
        f"VERIFICATION FAILED, nothing changed: Could not fetch '{base}/asset': {reason}"
    ]
    assert not destination.exists()


@pytest.mark.parametrize("redirect", [False, True], ids=["plain-http", "redirect-downgrade"])
def test_insecure_download_is_exit_three(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, redirect: bool
) -> None:
    """Reject a plain URL and a real cross-origin HTTPS-to-HTTP redirect before opening its target."""
    target = ""

    def reply(path: str) -> tuple[dict[str, str], bytes]:
        """Make the insecure target reachable so an unsafe follow would actually succeed.

        Parameters:
            path (str): requested URL path.

        Returns:
            tuple[dict[str, str], bytes]: redirect or successful target response.
        """
        if path == "/redirect":
            return {"Location": target}, b""
        return {"Content-Length": "2"}, b"ok"

    with http_responses(reply) as (base, opener, requests):
        target = base.replace("https://127.0.0.1", "http://localhost") + "/forbidden"
        monkeypatch.setattr(release, "urlopen", opener)
        url = base + "/redirect" if redirect else base.replace("https:", "http:") + "/plain"

        def run(*args: Any) -> install.ExitCode:
            """Exercise download's normal exit-3 mapping.

            Parameters:
                *args (Any): ignored installer invocation arguments.

            Returns:
                install.ExitCode: successful download status.

            Raises:
                install.VerificationError: insecure URL or redirect.
            """
            install.download(url, tmp_path / "asset")
            return install.ExitCode.OK

        monkeypatch.setattr(install, "run", run)
        assert install.main(["a" * 40]) == install.ExitCode.VERIFICATION
        assert requests == (["/redirect"] if redirect else [])
    reason = f"Redirect requires HTTPS, refused '{target}'" if redirect else "Download requires HTTPS"
    assert caplog.messages == [f"VERIFICATION FAILED, nothing changed: Could not fetch '{url}': {reason}"]
    assert caplog.messages[0].count(url) == 1
    assert not (tmp_path / "asset").exists()


@pytest.mark.parametrize("length", [None, "6"], ids=["eof-framed", "length-framed"])
def test_valid_wire_body_is_complete(monkeypatch: pytest.MonkeyPatch, length: str | None) -> None:
    """Guard the actual successful HTTP parser path with and without a length header."""
    headers = {"Content-Length": length} if length is not None else {}
    with http_responses(lambda path: (headers, b"abcdef")) as (base, opener, requests):
        monkeypatch.setattr(release, "urlopen", opener)
        assert release.fetch_bytes(base + "/asset") == b"abcdef"
        assert requests == ["/asset"]


def test_detached_exception_requires_a_distinct_replacement() -> None:
    """Detaching an exception from itself would keep its raw chain, so it is refused."""
    error = ValueError("raw")
    with pytest.raises(ValueError, match=r"^A detached exception requires a distinct replacement$"):
        release.detached_exception(error, error)


def test_redaction_ignores_an_at_sign_outside_the_proxy_authority(monkeypatch: pytest.MonkeyPatch) -> None:
    """An `@` only in a proxy URL's path is not userinfo, so nothing from it is masked."""
    for key in release.PROXY_ENVIRONMENT_KEYS:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("ALL_PROXY", "http://proxy.invalid/route@edge")
    assert (
        release.redact_diagnostic("via proxy.invalid/route@edge: refused")
        == "via proxy.invalid/route@edge: refused"
    )


def test_replace_diagnostic_token_refuses_an_empty_token() -> None:
    """An empty token would match between every character, so it is refused."""
    with pytest.raises(ValueError, match=r"^A redaction token must not be empty$"):
        release.replace_diagnostic_token("text", "")


def test_connectivity_environment_drops_a_ca_path_that_cannot_resolve(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """A relative CA path under a vanished working directory is dropped with a warning, not raised."""
    gone = tmp_path / "gone"
    gone.mkdir()
    monkeypatch.chdir(gone)
    gone.rmdir()
    with pytest.raises(FileNotFoundError):
        Path("ca.pem").resolve()
    with caplog.at_level("WARNING", logger=release.LOGGER.name):
        assert release.connectivity_environment({"SSL_CERT_FILE": "ca.pem"}) == {}
    assert caplog.messages == ["Dropping `SSL_CERT_FILE`: expected an absolute existing CA path"]


@pytest.mark.parametrize(
    ("body", "message"),
    [
        (b"\xff\n", "^Could not decode release checksums for 'v1.3.0-nredd.8': "),
        (b"single-field\n", "^Malformed release checksum line for 'v1.3.0-nredd.8': 'single-field'$"),
        (
            f"{'a' * 64}  pi.tgz\n{'b' * 64}  pi.tgz\n".encode(),
            "^Duplicate release checksum for 'https://github.com/nredd/pi/releases/download/v1.3.0-nredd.8/pi.tgz'$",
        ),
        (b"", "^No release checksums for 'v1.3.0-nredd.8'$"),
    ],
)
def test_release_checksums_refuse_unusable_files(
    monkeypatch: pytest.MonkeyPatch, body: bytes, message: str
) -> None:
    """Undecodable, malformed, duplicated or empty `SHA256SUMS` never yields a checksum map.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): serve the release checksum file offline.
        body (bytes): served `SHA256SUMS` bytes.
        message (str): expected refusal.
    """
    monkeypatch.setattr(release, "urlopen", lambda *_args, **_kwargs: HTTPBody(body))
    with pytest.raises(ValueError, match=message):
        release_checksums(NEW_TAG)


@pytest.mark.parametrize(
    ("manifest", "message"),
    [
        ("[]", "^Expected a JSON object in '.*package\\.json'$"),
        ("{}", "^Root `package.json` has no `overrides` object$"),
    ],
)
def test_root_override_gate_refuses_a_manifest_without_overrides(
    tmp_path: Path, manifest: str, message: str
) -> None:
    """A root manifest that is not an object, or has no `overrides`, fails before any lock or release read.

    Parameters:
        tmp_path (Path): fixture root.
        manifest (str): root `package.json` contents.
        message (str): expected refusal.
    """
    (tmp_path / "package.json").write_text(manifest)
    with pytest.raises(ValueError, match=message):
        verify_root_overrides(tmp_path)


def test_fetch_release_requires_the_selected_npm(tmp_path: Path) -> None:
    """A missing npm dispatcher is refused after the offline legacy checksums, before the prefix exists."""
    npm = tmp_path / "absent" / "npm"
    with pytest.raises(
        FileNotFoundError, match=f"^Release installation requires `npm` at '{re.escape(str(npm))}'$"
    ):
        fetch_release("v1.3.0-nredd.7", tmp_path / "prefix", npm_bin=str(npm))
    assert not (tmp_path / "prefix").exists()


def test_cli_verifies_root_overrides_or_fetches_the_selected_tag(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A clean verification returns; `--tag`/`--gitlink` need `--prefix` and install the resolved tag."""
    calls: list[tuple[str, Path]] = []
    monkeypatch.setattr(release, "verify_root_overrides", lambda root: calls.append(("verify", root)))
    monkeypatch.setattr(release, "gitlink_tag", lambda directory: f"tag-of-{directory.name}")
    monkeypatch.setattr(release, "fetch_release", lambda tag, prefix: calls.append((tag, prefix)))
    for argv in (
        ["--verify-root-overrides", "--root", str(tmp_path)],
        ["--tag", "v1.3.0-nredd.8", "--prefix", str(tmp_path / "a")],
        ["--gitlink", str(tmp_path / "pi"), "--prefix", str(tmp_path / "b")],
    ):
        monkeypatch.setattr(sys, "argv", ["release", *argv])
        release.main()
    assert calls == [
        ("verify", tmp_path.resolve()),
        ("v1.3.0-nredd.8", (tmp_path / "a").resolve()),
        ("tag-of-pi", (tmp_path / "b").resolve()),
    ]
    monkeypatch.setattr(sys, "argv", ["release", "--tag", "v1.3.0-nredd.8"])
    with pytest.raises(SystemExit) as caught:
        release.main()
    assert caught.value.code == 2
    assert len(calls) == 3


def test_module_entrypoint_rejects_a_fetch_without_prefix(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """`python -m pi_release.release --tag` without `--prefix` is a usage error before any download."""
    monkeypatch.setattr(sys, "argv", ["release", "--tag", "v1.3.0-nredd.8"])
    monkeypatch.delitem(sys.modules, "pi_release.release")
    with pytest.raises(SystemExit) as caught:
        runpy.run_module("pi_release.release", run_name="__main__")
    assert caught.value.code == 2
    assert "`--prefix` is required with `--tag` or `--gitlink`" in capsys.readouterr().err


def test_staged_packages_are_release_packages() -> None:
    """Every staged package is a verified release asset, so the two tables cannot drift."""
    assert set(STAGED_PACKAGES) <= set(RELEASE_PACKAGES)
