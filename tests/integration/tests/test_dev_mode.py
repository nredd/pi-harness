"""Dev-mode stack contract: `pi-stack show --stack` and `pi-stack-install --dev-bundle`.

Dev mode is UNATTESTED and for local developer machines only. These tests pin its shape to the
pinned contract and prove it can never satisfy a pinned verification.

References:
- https://github.com/nredd/pi-harness/issues/1583
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import tarfile
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest
from pi_release import install, stack_cli
from pi_release.dev_bundle import STACK_FILE, BuiltSource, Bundle, PackedPackage
from pi_release.install import (
    MODE_DEV,
    ExitCode,
    InstallError,
    Options,
    UnsupportedError,
    VerificationError,
    plan_install,
    verify_dev_bundle,
)
from pi_release.install_paths import AnchoredStore
from pi_release.runtime_lock import sri
from pi_release.stack import canonical_stack_bytes, stack_digest

from tests.runtime_fixtures import native_npm
from tests.stack_fixtures import make_snapshot_bytes, write_pin
from tests.test_install import Harness, fake_pi

if TYPE_CHECKING:
    from collections.abc import Callable

RELEASE = Path(__file__).resolve().parents[3] / "release"
PERSONAL = RELEASE / "stacks" / "personal.json"
SOURCE_SHA = "d" * 40
CORE_TAG = "v1.3.0-nredd.13"


def show(argv: list[str], capsys: pytest.CaptureFixture[str], env: dict[str, str] | None = None) -> Any:
    """Run `pi-stack show` and decode its stdout.

    Parameters:
        argv (list[str]): arguments after `show`.
        capsys (pytest.CaptureFixture[str]): output capture.
        env (dict[str, str] | None): process environment.

    Returns:
        Any: decoded JSON summary.
    """
    assert stack_cli.main(["show", *argv], env or {}) == 0
    return json.loads(capsys.readouterr().out)


def test_dev_show_has_the_pinned_shape_and_labels_itself(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Same keys as the pinned `show` plus `mode`; digest is `stack_digest`; no evidence is claimed."""
    raw, pin = make_snapshot_bytes()
    cache = tmp_path / "cache"
    cache.mkdir()
    (cache / f"{pin.snapshot_sha256}.json").write_bytes(raw)
    pinned = show(
        ["--pin", str(write_pin(tmp_path / "pin.json", pin))], capsys, {"PI_STACK_CACHE": str(cache)}
    )
    dev = show(["--stack", str(PERSONAL)], capsys)
    assert "mode" not in pinned
    assert set(dev) == set(pinned) | {"mode"}
    assert dev["mode"] == "dev"
    assert dev["source_sha"] is None
    assert dev["owned_packages"] == []
    assert dev["snapshot_sha256"] == stack_digest(PERSONAL)
    personal = json.loads(PERSONAL.read_text())
    assert dev["sources"] == personal["sources"]
    assert dev["settings"] == personal["settings"]
    todo = next(
        source
        for source in (item["source"] if isinstance(item, dict) else item for item in personal["sources"])
        if source.startswith("npm:@nredd/pi-todo@")
    )
    assert dev["pins"]["npm:@nredd/pi-todo"] == todo
    assert len(dev["declarations"]) == len(personal["sources"])


@pytest.mark.parametrize("argv", [["--stack", "s", "--pin", "p"], []])
def test_show_needs_exactly_one_of_stack_and_pin(argv: list[str]) -> None:
    """`--stack` and `--pin` are mutually exclusive, and one is required."""
    with pytest.raises(SystemExit) as raised:
        stack_cli.main(["show", *argv], {})
    assert raised.value.code == 2


@pytest.mark.parametrize("case", ["link", "directory", "fifo", "missing", "invalid", "local", "other-name"])
def test_dev_show_refuses_links_special_files_and_unshippable_stacks(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], case: str
) -> None:
    """A symlinked or special stack path and an invalid or local stack fail with withheld details."""
    path = tmp_path / "personal.json"
    document = json.loads(PERSONAL.read_text())
    if case == "link":
        path.symlink_to(PERSONAL)
    elif case == "directory":
        path.mkdir()
    elif case == "fifo":
        os.mkfifo(path)
    elif case == "invalid":
        path.write_text('{"schema_version": 1, "secret": "leak"}')
    elif case == "local":
        document["sources"].append("./packages/local")
        path.write_text(json.dumps(document))
    elif case == "other-name":
        path.write_text(json.dumps(document | {"name": "work"}))
    assert stack_cli.main(["show", "--stack", str(path)], {}) == 1
    err = capsys.readouterr().err
    assert err.startswith("pi-stack: Invalid dev stack")
    assert "leak" not in err


def test_dev_stack_cannot_satisfy_a_pinned_show(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """A pin naming the dev digest over the stack bytes is a rejected cache, never a pinned summary."""
    digest = show(["--stack", str(PERSONAL)], capsys)["snapshot_sha256"]
    cache = tmp_path / "cache"
    cache.mkdir()
    (cache / f"{digest}.json").write_bytes(PERSONAL.read_bytes())
    pin = stack_cli.StackPin(schema_version=1, source_sha=SOURCE_SHA, snapshot_sha256=digest)
    pin_path = write_pin(tmp_path / "pin.json", pin)
    assert stack_cli.main(["show", "--pin", str(pin_path)], {"PI_STACK_CACHE": str(cache)}) == 3
    assert "Cached stack rejected" in capsys.readouterr().err


def tarball(path: Path, manifest: dict[str, Any] | None) -> bytes:
    """Write an npm-style package tarball and return its bytes.

    Parameters:
        path (Path): destination.
        manifest (dict[str, Any] | None): `package/package.json`, or `None` to omit it.

    Returns:
        bytes: the tarball.
    """
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        members = {"package/index.js": b"module.exports = {};\n"}
        if manifest is not None:
            members["package/package.json"] = json.dumps(manifest).encode()
        for name, content in members.items():
            member = tarfile.TarInfo(name)
            member.size = len(content)
            archive.addfile(member, io.BytesIO(content))
    path.write_bytes(buffer.getvalue())
    return buffer.getvalue()


def make_bundle(
    root: Path,
    *,
    sources: list[Any] | None = None,
    owned: dict[str, str] | None = None,
    edit: Callable[[Path, dict[str, Any]], None] | None = None,
) -> Path:
    """Build a fake `pi-dev-bundle` output: manifest, `release/` stack copy and owned tarballs.

    Parameters:
        root (Path): bundle directory to create.
        sources (list[Any] | None): stack sources, default two owned packages.
        owned (dict[str, str] | None): bundle package name -> version, default the stack's owned ones.
        edit (Callable[[Path, dict[str, Any]], None] | None): mutate the bundle and raw manifest last.

    Returns:
        Path: the bundle.
    """
    document = json.loads(PERSONAL.read_text())
    document["sources"] = sources or [
        {"source": "npm:@nredd/pi-preset@0.5.0", "extensions": ["src/index.ts"]},
        "npm:@nredd/pi-todo@2.15.0",
    ]
    document["disabled_extensions"] = {}
    stack = root / STACK_FILE
    stack.parent.mkdir(parents=True)
    stack.write_text(json.dumps(document))
    packages: dict[str, PackedPackage] = {}
    # The dev tarballs may run ahead of the stack pins; the installer uses the tarball versions.
    for name, version in (owned or {"@nredd/pi-preset": "0.6.0", "@nredd/pi-todo": "2.16.0"}).items():
        file = f"{name.removeprefix('@').replace('/', '-')}-{version}.tgz"
        contents = tarball(root / file, {"name": name, "version": version})
        packages[name] = PackedPackage(
            version=version,
            tarball=file,
            integrity=sri(contents),
            sha256=hashlib.sha256(contents).hexdigest(),
            extensions=[],
        )
    core = root / "core.tgz"
    core_bytes = tarball(core, {"name": "x", "version": "1.0.0"})
    packages["@earendil-works/pi-ai"] = PackedPackage(
        version="1.0.0",
        tarball="core.tgz",
        integrity=sri(core_bytes),
        sha256=hashlib.sha256(core_bytes).hexdigest(),
        extensions=[],
    )
    bundle = Bundle(
        source_sha=SOURCE_SHA,
        source=BuiltSource(sha=SOURCE_SHA),
        core_sha="e" * 40,
        stack_sha256=stack_digest(stack),
        packages=packages,
        core_bin="core.tgz",
    )
    raw = bundle.model_dump(mode="json")
    if edit is not None:
        edit(root, raw)
    (root / "manifest.json").write_text(json.dumps(raw))
    return root


def test_verify_dev_bundle_uses_tarball_versions_and_integrity(tmp_path: Path) -> None:
    """Owned sources move to their tarball versions; evidence is the tarball SHA-512, not a gate."""
    bundle = make_bundle(tmp_path / "bundle")
    verified = verify_dev_bundle(bundle)
    assert verified.dev
    assert verified.label == f"DEV bundle `{SOURCE_SHA}` (UNATTESTED)"
    assert verified.sources == ["npm:@nredd/pi-preset@0.6.0", "npm:@nredd/pi-todo@2.16.0"]
    snapshot = verified.snapshot
    assert isinstance(snapshot, install.DevSnapshot)
    assert snapshot.source_sha == SOURCE_SHA
    assert snapshot.stack_sha256 == stack_digest(bundle / STACK_FILE)
    assert [item.package for item in snapshot.owned] == ["@nredd/pi-preset@0.6.0", "@nredd/pi-todo@2.16.0"]
    assert snapshot.owned[0].integrity == sri((bundle / "nredd-pi-preset-0.6.0.tgz").read_bytes())
    assert set(snapshot.tarballs) == {"@nredd/pi-preset", "@nredd/pi-todo"}


def test_verify_dev_bundle_keeps_third_party_sources_exact(tmp_path: Path) -> None:
    """Sources the harness does not own stay at their exact stack pins and carry no evidence."""
    bundle = make_bundle(tmp_path / "bundle", sources=["npm:pi-memory@0.4.2", "npm:@nredd/pi-todo@2.15.0"])
    verified = verify_dev_bundle(bundle)
    assert verified.sources == ["npm:pi-memory@0.4.2", "npm:@nredd/pi-todo@2.16.0"]
    assert isinstance(verified.snapshot, install.DevSnapshot)
    assert [item.package for item in verified.snapshot.owned] == ["@nredd/pi-todo@2.16.0"]


def corrupt_tarball(root: Path, raw: dict[str, Any]) -> None:
    """Change owned tarball bytes after the manifest recorded them."""
    (root / raw["packages"]["@nredd/pi-todo"]["tarball"]).write_bytes(b"replaced")


def unnamed_tarball(root: Path, raw: dict[str, Any]) -> None:
    """Record a tarball without `package.json`."""
    raw["packages"]["@nredd/pi-todo"]["integrity"] = sri(tarball(root / "t.tgz", None))
    raw["packages"]["@nredd/pi-todo"]["tarball"] = "t.tgz"


def directory_manifest(root: Path, raw: dict[str, Any]) -> None:
    """Record a tarball whose `package/package.json` is a directory member."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        member = tarfile.TarInfo("package/package.json")
        member.type = tarfile.DIRTYPE
        archive.addfile(member)
    (root / "t.tgz").write_bytes(buffer.getvalue())
    raw["packages"]["@nredd/pi-todo"]["integrity"] = sri(buffer.getvalue())
    raw["packages"]["@nredd/pi-todo"]["tarball"] = "t.tgz"


def renamed_tarball(root: Path, raw: dict[str, Any]) -> None:
    """Record another package's tarball under an owned name."""
    raw["packages"]["@nredd/pi-todo"]["integrity"] = sri(tarball(root / "t.tgz", {"name": "@nredd/x"}))
    raw["packages"]["@nredd/pi-todo"]["tarball"] = "t.tgz"


def unversioned_tarball(root: Path, raw: dict[str, Any]) -> None:
    """Record a tarball whose manifest has no usable version."""
    raw["packages"]["@nredd/pi-todo"]["integrity"] = sri(tarball(root / "t.tgz", {"name": "@nredd/pi-todo"}))
    raw["packages"]["@nredd/pi-todo"]["tarball"] = "t.tgz"


def short_sha(root: Path, raw: dict[str, Any]) -> None:
    """Record an abbreviated built commit."""
    raw["source"]["sha"] = "abc"


@pytest.mark.parametrize(
    ("kwargs", "match"),
    [
        ({"edit": corrupt_tarball}, "do not match"),
        ({"edit": unnamed_tarball}, "package.json"),
        ({"edit": directory_manifest}, "no `package.json` file"),
        ({"edit": renamed_tarball}, "another package"),
        ({"edit": unversioned_tarball}, "validation error"),
        ({"edit": short_sha}, "validation error"),
        ({"owned": {"@nredd/pi-preset": "0.6.0"}}, "no tarball for owned source"),
        ({"sources": ["git:github.com/example/other@v1.0.0"]}, "npm sources only"),
    ],
)
def test_verify_dev_bundle_fails_closed(tmp_path: Path, kwargs: dict[str, Any], match: str) -> None:
    """Changed bytes, bad tarballs, a short SHA, missing owned tarballs and git sources refuse."""
    bundle = make_bundle(tmp_path / "bundle", **kwargs)
    with pytest.raises(VerificationError, match=match):
        verify_dev_bundle(bundle)


def test_verify_dev_bundle_refuses_a_symlinked_bundle(tmp_path: Path) -> None:
    """The bundle path itself must be a real directory."""
    link = tmp_path / "link"
    link.symlink_to(make_bundle(tmp_path / "bundle"))
    with pytest.raises(VerificationError, match="real directory"):
        verify_dev_bundle(link)


def test_install_dev_packages_with_native_npm(tmp_path: Path) -> None:
    """Real npm installs the owned tarballs offline-capable and records their SHA-512 in the lock."""
    verified = verify_dev_bundle(make_bundle(tmp_path / "bundle"))
    staging = tmp_path / "staging"
    with AnchoredStore() as anchors:
        anchors.directory(staging, create=True)
        agent = install.install_packages(verified, native_npm(), staging, anchors=anchors)
    lock = json.loads((agent / "npm" / "package-lock.json").read_text())["packages"]
    assert lock["node_modules/@nredd/pi-todo"]["version"] == "2.16.0"
    assert lock["node_modules/@nredd/pi-todo"]["integrity"] == sri(
        (tmp_path / "bundle" / "nredd-pi-todo-2.16.0.tgz").read_bytes()
    )
    manifest = json.loads((agent / "npm" / "package.json").read_text())
    assert (
        manifest["overrides"]["@nredd/pi-todo"]
        == f"file:{(tmp_path / 'bundle').resolve()}/nredd-pi-todo-2.16.0.tgz"
    )


def test_install_dev_packages_failures_are_install_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A failing npm and a mismatched installed identity both refuse the staging."""
    verified = verify_dev_bundle(make_bundle(tmp_path / "bundle"))
    with AnchoredStore() as anchors, pytest.raises(InstallError, match="Dev package staging failed"):
        install.install_packages(verified, "/usr/bin/false", tmp_path / "one", anchors=anchors)

    def mismatch(*args: object) -> None:
        """Model an installed manifest that differs from the dev source."""
        raise ValueError("different")

    monkeypatch.setattr(install, "installed_identities", mismatch)
    with AnchoredStore() as anchors, pytest.raises(InstallError, match="do not match the dev bundle"):
        install.install_packages(verified, native_npm(), tmp_path / "two", anchors=anchors)


def dev_harness(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Harness, Path]:
    """A HOME whose installer stages with real npm and whose caller-owned `pi` reports 1.3.0.

    Parameters:
        tmp_path (Path): private directory.
        monkeypatch (pytest.MonkeyPatch): module patcher.

    Returns:
        tuple[Harness, Path]: the harness and a fake bundle.
    """
    real_install_packages = install.install_packages
    harness = Harness(tmp_path, monkeypatch)
    monkeypatch.setattr(install, "install_packages", real_install_packages)
    fake_pi(tmp_path / "bin", monkeypatch)
    npm = native_npm()
    tools = {"gh": "/bin/gh", "node": "/bin/node", "npm": npm, "pi": str(tmp_path / "bin" / "pi")}
    monkeypatch.setattr(install, "preflight", lambda *args, **kwargs: tools)
    return harness, make_bundle(tmp_path / "bundle")


def dev_options(bundle: Path | None, *, yes: bool = True, plan_only: bool = False) -> Options:
    """Build `--packages-only --dev-bundle` options."""
    return Options(None, yes, plan_only, None, True, bundle)


def test_dev_install_end_to_end_records_its_own_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Dev install writes the trees and a `dev-packages-only` state; a pinned plan must switch modes."""
    harness, bundle = dev_harness(tmp_path, monkeypatch)
    layout = harness.layout
    caplog.set_level("INFO")
    assert install.run(dev_options(bundle, plan_only=True), harness.env, None) == ExitCode.OK
    assert not layout.state.exists()
    assert install.run(dev_options(bundle), harness.env, None) == ExitCode.OK
    state = json.loads(layout.state.read_text())
    assert state["mode"] == MODE_DEV
    assert state["source_sha"] == SOURCE_SHA
    assert (layout.agent_dir / "npm" / "node_modules" / "@nredd" / "pi-todo" / "package.json").is_file()
    assert "UNATTESTED" in caplog.text
    assert f"Installed DEV bundle `{SOURCE_SHA}` (UNATTESTED) packages" in caplog.text
    assert install.run(dev_options(bundle), harness.env, None) == ExitCode.OK
    assert f"Already installed: DEV bundle `{SOURCE_SHA}` (UNATTESTED)" in caplog.text
    verified = verify_dev_bundle(bundle)
    assert install.state_ready(state, layout, verified, packages_only=True)
    pinned = install.Verified(
        harness.snapshot.model_copy(update={"stack_sha256": state["stack_sha256"]}), verified.sources, {}
    )
    assert not install.state_ready(state, layout, pinned, packages_only=True)
    plan = plan_install(layout, harness.verified, packages_only=True)
    assert any(f"switch install mode '{MODE_DEV}' -> 'packages-only'" in line for line in plan.overwrites)


def test_dev_install_without_a_source_refuses(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Programmatic options naming neither a SHA nor a dev bundle refuse before any change."""
    harness, _ = dev_harness(tmp_path, monkeypatch)
    with pytest.raises(UnsupportedError, match="dev-bundle"):
        install.run(dev_options(None), harness.env, None)
    assert not harness.layout.root.exists() or not harness.layout.state.exists()


@pytest.mark.parametrize(
    "argv",
    [
        ["--dev-bundle", "b"],
        ["--packages-only", "--dev-bundle", "b", "a" * 40],
        ["--packages-only"],
        [],
    ],
)
def test_dev_bundle_argument_rules(argv: list[str], capsys: pytest.CaptureFixture[str]) -> None:
    """`--dev-bundle` needs `--packages-only` and never takes a SHA; a SHA is otherwise required."""
    with pytest.raises(SystemExit) as raised:
        install.parse(argv)
    assert raised.value.code == 2
    assert "dev-bundle" in capsys.readouterr().err


def test_dev_bundle_parses_without_a_sha() -> None:
    """The accepted dev form carries the bundle path and no SHA."""
    opts = install.parse(["--packages-only", "--dev-bundle", "/b"])
    assert (opts.source_sha, opts.packages_only, opts.dev_bundle) == (None, True, Path("/b"))
    assert install.parse(["a" * 40]).dev_bundle is None


def test_dev_summary_digest_matches_the_bundle_manifest(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """`show --stack <bundle>/release/stacks/personal.json` agrees with the manifest digest."""
    bundle = make_bundle(tmp_path / "bundle")
    summary = show(["--stack", str(bundle / STACK_FILE)], capsys)
    manifest = json.loads((bundle / "manifest.json").read_text())
    assert summary["snapshot_sha256"] == manifest["stack_sha256"]
    assert manifest["source"]["sha"] == SOURCE_SHA
    assert (
        summary["snapshot_sha256"]
        == hashlib.sha256(canonical_stack_bytes(verify_dev_bundle(bundle).stack)).hexdigest()
    )
