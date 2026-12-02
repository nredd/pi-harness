"""Dev bundle consumer contract.

References:
- https://github.com/nredd/pi-harness/issues/888
"""

from __future__ import annotations

import hashlib
import io
import json
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path
from typing import Any

import pytest
from pi_release.dev_bundle import (
    STACK_FILE,
    Bundle,
    build_bundle,
    main,
    pack_package,
    read_bundle,
    relative_entry,
    run,
)
from pi_release.runtime_lock import sri
from pi_release.stack import stack_digest

RELEASE = Path(__file__).resolve().parents[3] / "release"
HARNESS_SHA = "c" * 40


def test_pack_checks_declared_entries(tmp_path: Path) -> None:
    """Reject an extension absent from the actual npm tarball."""
    package = tmp_path / "source"
    package.mkdir()
    (package / "package.json").write_text(
        json.dumps({"name": "@nredd/example", "version": "1.0.0", "pi": {"extensions": ["./missing.ts"]}})
    )
    output = tmp_path / "output"
    output.mkdir()
    with pytest.raises(ValueError, match=r"missing\.ts"):
        pack_package(package, output)
    assert not (output / "manifest.json").exists()


def test_pack_records_real_payload(tmp_path: Path) -> None:
    """Read extension metadata from the packed manifest, including directory entries."""
    package = tmp_path / "source"
    package.mkdir()
    (package / "package.json").write_text(
        json.dumps({"name": "@nredd/example", "version": "1.0.0", "pi": {"extensions": ["./src"]}})
    )
    (package / "src").mkdir()
    (package / "src/index.ts").write_text("export default () => {};\n")
    output = tmp_path / "output"
    output.mkdir()
    result = pack_package(package, output)
    assert result.extensions == ["src"]
    assert result.tarball == "nredd-example-1.0.0.tgz"
    with tarfile.open(output / result.tarball) as archive:
        assert archive.extractfile("package/src/index.ts") is not None


@pytest.mark.parametrize("entry", ["", ".", "/absolute", "../escape", "src/../escape", "src\\\\escape"])
def test_reject_unsafe_entries(entry: str) -> None:
    """A bundle never exports paths outside its package."""
    with pytest.raises(ValueError, match="Unsafe"):
        relative_entry(entry)


def test_missing_tool(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Missing build prerequisites fail before a command can run."""
    monkeypatch.setattr("shutil.which", lambda _: None)
    with pytest.raises(FileNotFoundError, match="unavailable"):
        run(tmp_path, "npm", "pack")


def archive_file(archive: tarfile.TarFile, name: str, content: bytes) -> None:
    """Write a literal fixture member without extracting arbitrary paths."""
    member = tarfile.TarInfo(name)
    member.size = len(content)
    archive.addfile(member, io.BytesIO(content))


class Toolchain:
    """Synthetic subprocess boundary; packages still pass through real tar inspection."""

    def __init__(self, root: Path) -> None:
        """Create a clean synthetic Gitlink and public-safe package inventory."""
        self.root = root
        self.gitlink = "160000 commit abc forks/pi"
        self.core_sha = "abc"
        self.dirty = ""
        self.cli = True
        self.commands: list[tuple[Path, list[str]]] = []
        self.entries: Any = ["./src/index.ts"]
        self.directory_manifest = False
        self.mapped = True
        self.fail = False
        self.prebuilts = {arch: f"{arch} bridge".encode() for arch in ("arm64", "x64")}
        self.shadow_app = False
        project = root / "release"
        (project / "stacks").mkdir(parents=True)
        (project / "pi_release" / "__pycache__").mkdir(parents=True)
        (project / ".venv" / "bin").mkdir(parents=True)
        for name in (
            "pyproject.toml",
            "uv.lock",
            "README.md",
            "stacks/personal.json",
            "stacks/runtime-locks.json",
        ):
            (project / name).write_bytes((RELEASE / name).read_bytes())
        (project / "pi_release" / "__init__.py").write_text("")
        (project / "pi_release" / "__pycache__" / "x.pyc").write_bytes(b"cache")
        (project / ".venv" / "bin" / "python").write_text("venv")
        for directory, name in [
            ("packages/computer-use", "@nredd/pi-computer-use"),
            ("packages/preset", "@nredd/pi-preset"),
            ("packages/unowned", "other-package"),
            ("forks/pi/packages/coding-agent", "@earendil-works/pi-coding-agent"),
            ("forks/pi/packages/tui", "@earendil-works/pi-tui"),
            ("forks/pi/packages/agent", "@earendil-works/pi-agent-core"),
            ("forks/pi/packages/ai", "@earendil-works/pi-ai"),
        ]:
            path = root / directory
            path.mkdir(parents=True)
            (path / "package.json").write_text(json.dumps({"name": name, "version": "1.0.0"}))

    def __call__(self, cmd: list[str], *, cwd: Path, text: bool, stderr: int) -> str:
        """Emulate only external command results, writing actual packed bytes."""
        assert text
        assert stderr == subprocess.STDOUT
        args = cmd[1:]
        self.commands.append((cwd, args))
        if args[:2] == ["ls-tree", "HEAD"]:
            return self.gitlink
        if args == ["rev-parse", "HEAD"]:
            return self.core_sha if cwd.name == "pi" else HARNESS_SHA
        if args == ["status", "--porcelain"]:
            return self.dirty
        if self.fail:
            raise subprocess.CalledProcessError(1, cmd, output="synthetic build failure")
        if args[0] == "pack":
            destination = Path(args[-1])
            registry = args[1].startswith("@earendil")
            data: dict[str, Any] = (
                {"name": "models", "version": "1.0.0"}
                if registry
                else json.loads((cwd / "package.json").read_text())
            )
            if data["name"] == "@nredd/pi-preset":
                data["pi"] = {"extensions": self.entries}
                if not self.mapped:
                    data["pi"] = {"extensions": []}
            filename = data["name"].replace("@", "").replace("/", "-") + ".tgz"
            with tarfile.open(destination / filename, "w:gz") as archive:
                if self.directory_manifest and not registry:
                    member = tarfile.TarInfo("package/package.json")
                    member.type = tarfile.DIRTYPE
                    archive.addfile(member)
                else:
                    archive_file(archive, "package/package.json", json.dumps(data).encode())
                archive_file(archive, "package/src/index.ts", b"export default () => {};")
                if data["name"] == "@nredd/pi-computer-use":
                    for arch, content in self.prebuilts.items():
                        archive_file(archive, f"package/prebuilt/macos/{arch}/bridge", content)
                    if self.shadow_app:
                        archive_file(
                            archive,
                            "package/prebuilt/macos/universal/pi-computer-use.app/Contents/MacOS/bridge",
                            b"release",
                        )
                if registry:
                    archive_file(archive, "package/dist/providers/data/models.json", b"{}")
            return json.dumps([{"filename": filename}])
        if args[0] == "install" and self.cli:
            cli = cwd / "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
            cli.parent.mkdir(parents=True)
            cli.write_text("// synthetic CLI\n")
        return ""


@pytest.fixture
def toolchain(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Toolchain:
    """Replace subprocesses, not bundle-building collaborators."""
    tools = Toolchain(tmp_path / "checkout")
    monkeypatch.setattr(subprocess, "check_output", tools)
    return tools


def test_doctor_cli_consumes_producer_bundle(
    toolchain: Toolchain, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Run the CLI against the actual output of the bundle producer."""
    output = tmp_path / "bundle"
    bundle = build_bundle(toolchain.root, output)
    monkeypatch.undo()
    name = "@nredd/pi-preset"
    (output / "package.json").write_text(
        json.dumps({"private": True, "dependencies": {name: f"file:{bundle.packages[name].tarball}"}})
    )
    npm = shutil.which("npm")
    assert npm is not None
    subprocess.check_output(
        [npm, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"],
        cwd=output,
        text=True,
        stderr=subprocess.STDOUT,
    )
    agent = tmp_path / "agent"
    agent.mkdir()
    (agent / "settings.json").write_text(json.dumps({"packages": [str(output / "node_modules" / name)]}))
    result = subprocess.check_output(
        [
            sys.executable,
            "-c",
            "from pi_release.doctor import main; raise SystemExit(main())",
            "--agent-dir",
            str(agent),
            "--dev-bundle",
            "--json",
        ],
        text=True,
        stderr=subprocess.STDOUT,
    )
    rows = {row["name"]: row["status"] for row in json.loads(result)["checks"]}
    assert rows["owned-integrity"] == "warn"


def test_build_portable_bundle(toolchain: Toolchain, tmp_path: Path) -> None:
    """Build, inspect and consume the complete manifest without source layout knowledge."""
    output = tmp_path / "bundle"
    bundle = build_bundle(toolchain.root, output)
    assert Bundle.model_validate_json((output / "manifest.json").read_text()) == bundle
    assert bundle.source_sha == HARNESS_SHA
    assert manifest_source(output) == {"sha": HARNESS_SHA}
    release = output / "release"
    for name in ("pyproject.toml", "uv.lock", "stacks/personal.json", "stacks/runtime-locks.json"):
        assert (release / name).read_bytes() == (toolchain.root / "release" / name).read_bytes()
    assert not (release / ".venv").exists()
    assert not (release / "pi_release" / "__pycache__").exists()
    assert bundle.stack_sha256 == stack_digest(output / STACK_FILE)
    assert read_bundle(output) == (bundle, read_bundle(output)[1])
    assert all(
        package.integrity == sri((output / package.tarball).read_bytes())
        for package in bundle.packages.values()
    )
    assert bundle.core_sha == "abc"
    assert set(bundle.packages) == {
        "@nredd/pi-preset",
        "@nredd/pi-computer-use",
        "@earendil-works/pi-coding-agent",
        "@earendil-works/pi-tui",
        "@earendil-works/pi-agent-core",
        "@earendil-works/pi-ai",
    }
    manifest = json.loads((output / "manifest.json").read_text())
    assert manifest["packages"]["@nredd/pi-computer-use"]["prebuilt_sha256"] == {
        f"prebuilt/macos/{arch}/bridge": hashlib.sha256(content).hexdigest()
        for arch, content in toolchain.prebuilts.items()
    }
    assert (output / bundle.core_bin).is_file()
    assert bundle.packages["@nredd/pi-preset"].filter_mapping == {
        "extensions/expanded-footer.ts": "src/index.ts"
    }
    assert all((output / package.tarball).is_file() for package in bundle.packages.values())
    assert (toolchain.root, ["run", "build"]) in toolchain.commands
    assert (toolchain.root / "forks/pi", ["run", "build:offline"]) in toolchain.commands
    runtime = json.loads((output / "core/package.json").read_text())
    assert len(runtime["overrides"]) == 4
    assert runtime["overrides"] == runtime["dependencies"]


@pytest.mark.parametrize("arch", ["arm64", "x64"])
def test_missing_computer_use_prebuilt_refuses_bundle(
    toolchain: Toolchain, tmp_path: Path, arch: str
) -> None:
    """Refuse a bundle before postinstall could fetch a released helper."""
    del toolchain.prebuilts[arch]
    output = tmp_path / "bundle"
    with pytest.raises(ValueError, match=rf"prebuilt/macos/{arch}/bridge"):
        build_bundle(toolchain.root, output)
    assert not output.exists()
    assert not list(tmp_path.glob(".dev-bundle-*"))
    assert not any(args[0] == "install" for _, args in toolchain.commands)


def test_unreadable_computer_use_prebuilt(
    toolchain: Toolchain, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An unreadable packed prebuilt fails rather than recording a hash."""
    extract = tarfile.TarFile.extractfile

    def extractfile(archive: tarfile.TarFile, member: Any) -> Any:
        """Simulate an unreadable prebuilt without changing the manifest read."""
        if isinstance(member, tarfile.TarInfo) and member.name.endswith("/arm64/bridge"):
            return None
        return extract(archive, member)

    monkeypatch.setattr(tarfile.TarFile, "extractfile", extractfile)
    with pytest.raises(ValueError, match="prebuilt/macos/arm64/bridge"):
        pack_package(toolchain.root / "packages/computer-use", tmp_path)


def test_missing_computer_use_package_refuses_bundle(toolchain: Toolchain, tmp_path: Path) -> None:
    """A missing package cannot silently omit the helper provenance."""
    (toolchain.root / "packages/computer-use/package.json").unlink()
    output = tmp_path / "bundle"
    with pytest.raises(ValueError, match="computer-use package"):
        build_bundle(toolchain.root, output)
    assert not output.exists()


def test_shadow_app_refuses_bundle(toolchain: Toolchain, tmp_path: Path) -> None:
    """An app preferred by setup must not shadow the hashed built helpers."""
    toolchain.shadow_app = True
    output = tmp_path / "bundle"
    with pytest.raises(ValueError, match="prebuilt app"):
        build_bundle(toolchain.root, output)
    assert not output.exists()


@pytest.mark.parametrize(
    "failure", ["existing", "inside", "gitlink", "mismatch", "dirty", "empty", "cli", "command"]
)
def test_build_fails_closed(toolchain: Toolchain, tmp_path: Path, failure: str) -> None:
    """Reject invalid input or failed tools without publishing a manifest."""
    output = tmp_path / "bundle"
    if failure == "existing":
        output.mkdir()
    if failure == "inside":
        output = toolchain.root / "bundle"
    if failure == "gitlink":
        toolchain.gitlink = ""
    if failure == "mismatch":
        toolchain.core_sha = "wrong"
    if failure == "dirty":
        toolchain.dirty = " M tracked-file"
    if failure == "empty":
        (toolchain.root / "packages/preset/package.json").unlink()
        (toolchain.root / "packages/computer-use/package.json").unlink()
    if failure == "cli":
        toolchain.cli = False
    if failure == "command":
        toolchain.fail = True
    with pytest.raises((ValueError, FileExistsError, subprocess.CalledProcessError)):
        build_bundle(toolchain.root, output)
    assert not (output / "manifest.json").exists()
    assert not list(tmp_path.glob(".dev-bundle-*"))


@pytest.mark.parametrize("entries", ["src/index.ts", [42]])
def test_packed_extensions_must_be_strings(toolchain: Toolchain, tmp_path: Path, entries: Any) -> None:
    """Malformed packed metadata cannot silently turn off extension auditing."""
    toolchain.entries = entries
    with pytest.raises(ValueError, match="array of strings"):
        pack_package(toolchain.root / "packages/preset", tmp_path)


def test_packed_manifest_must_be_file(toolchain: Toolchain, tmp_path: Path) -> None:
    """Reject a directory substituted for the packed package manifest."""
    toolchain.directory_manifest = True
    with pytest.raises(ValueError, match="not a file"):
        pack_package(toolchain.root / "packages/preset", tmp_path)


def test_missing_preset_mapping(toolchain: Toolchain, tmp_path: Path) -> None:
    """Refuse a stale filter alias instead of activating unfiltered resources."""
    toolchain.mapped = False
    with pytest.raises(ValueError, match="mapping"):
        pack_package(toolchain.root / "packages/preset", tmp_path)


def test_command_success(toolchain: Toolchain, tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    """The CLI reports its single manifest location and never activates it."""
    with caplog.at_level("INFO"):
        assert main(["--root", str(toolchain.root), "--output", str(tmp_path / "bundle")]) == 0
    assert "manifest.json" in caplog.text


def test_command_failure(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    """The CLI returns a nonzero status for a rejected destination."""
    assert main(["--output", str(tmp_path)]) == 1
    assert "Dev bundle failed" in caplog.text


def manifest_source(output: Path) -> object:
    """Read the raw `source` object consumers key on, not the parsed model."""
    return json.loads((output / "manifest.json").read_text())["source"]


def test_short_source_sha_refuses_bundle(
    toolchain: Toolchain, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`source.sha` is the full commit; an abbreviated or odd HEAD never publishes a manifest."""
    real = toolchain.__call__

    def short(cmd: list[str], **kwargs: Any) -> str:
        """Answer the harness HEAD with an abbreviated SHA."""
        return (
            "abc1234"
            if cmd[1:] == ["rev-parse", "HEAD"] and kwargs["cwd"].name != "pi"
            else real(cmd, **kwargs)
        )

    monkeypatch.setattr(subprocess, "check_output", short)
    with pytest.raises(ValueError, match="sha"):
        build_bundle(toolchain.root, tmp_path / "bundle")
    assert not (tmp_path / "bundle").exists()


@pytest.mark.parametrize("case", ["link", "file", "escape", "stack-link", "digest", "manifest"])
def test_read_bundle_fails_closed(toolchain: Toolchain, tmp_path: Path, case: str) -> None:
    """A bundle consumer refuses links, escapes, special files and a stack that differs from its digest."""
    output = tmp_path / "bundle"
    build_bundle(toolchain.root, output)
    target = output
    stack = output / STACK_FILE
    if case == "link":
        target = tmp_path / "link"
        target.symlink_to(output)
    elif case == "file":
        target = output / "manifest.json"
    elif case == "escape":
        outside = tmp_path / "outside"
        (output / "release").rename(outside)
        (output / "release").symlink_to(outside)
    elif case == "stack-link":
        moved = tmp_path / "personal.json"
        stack.rename(moved)
        stack.symlink_to(moved)
    elif case == "digest":
        original = stack.read_text()
        assert '"quietStartup": "header"' in original
        stack.write_text(original.replace('"quietStartup": "header"', '"quietStartup": false'))
    else:
        (output / "manifest.json").unlink()
        (output / "manifest.json").mkdir()
    with pytest.raises((ValueError, OSError)):
        read_bundle(target)
