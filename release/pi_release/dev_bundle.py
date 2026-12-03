"""Build a non-release bundle from an owned checkout and its core Gitlink.

References:
- https://github.com/nredd/pi-harness/issues/888
- https://docs.npmjs.com/cli/commands/npm-pack
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import logging
import os
import platform
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from pi_release.files import entry_kind, read_regular_bytes
from pi_release.runtime_lock import sri
from pi_release.stack import Stack, canonical_stack_bytes, stack_digest

LOGGER = logging.getLogger(__name__)
PACKED_MANIFEST_REFUSAL = "Packed `package.json` is not a readable JSON object"
CORE_PACKAGES = ("coding-agent", "tui", "agent", "ai")
PRESET_FILTERS = {"extensions/expanded-footer.ts": "src/index.ts"}
COMPUTER_USE_PREBUILTS = tuple(f"prebuilt/macos/{arch}/bridge" for arch in ("arm64", "x64"))
# The checkout's `release/` project, copied in because consumers outlive the throwaway build
# clone: they run its `pi-stack`, `pi-stack-install` and `pi-doctor` against this bundle.
RELEASE_PROJECT = "release"
RELEASE_IGNORE = shutil.ignore_patterns(
    ".venv", "__pycache__", ".pytest_cache", ".ruff_cache", ".ty_cache", "coverage", ".coverage*"
)
STACK_FILE = f"{RELEASE_PROJECT}/stacks/personal.json"
# The schema stays 1 because the dotfiles consumer requires it. Per-package `version` and
# `sha256` are additive required fields; records missing them are refused with a rebuild
# message in `read_bundle`.
MANIFEST_SCHEMA_VERSION = 1


class PackedPackage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: str = Field(description="Packed `package.json` version")
    tarball: str = Field(description="Tarball path relative to bundle root")
    integrity: str = Field(description="npm SHA-512 SRI of the tarball bytes")
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$", description="Hex SHA-256 of the tarball bytes")
    extensions: list[str] = Field(description="Validated pi.extensions paths relative to package root")
    prebuilt_sha256: dict[str, str] = Field(
        default_factory=dict, description="Packed prebuilt SHA-256 hashes"
    )
    filter_mapping: dict[str, str] = Field(
        default_factory=dict, description="Legacy extension filter aliases"
    )


class BuiltSource(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sha: str = Field(pattern=r"^[0-9a-f]{40}$", description="Full harness commit the bundle was built from")


class Bundle(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: int = Field(default=MANIFEST_SCHEMA_VERSION, description="Manifest format version")
    source_sha: str = Field(description="Harness checkout HEAD")
    source: BuiltSource = Field(description="Built harness commit, validated full SHA")
    core_sha: str = Field(description="Verified core Gitlink commit")
    stack_sha256: str = Field(
        description=f"Canonical digest of `{STACK_FILE}`, as `stack_digest` computes it"
    )
    packages: dict[str, PackedPackage] = Field(description="Owned and core package tarballs")
    core_bin: str = Field(description="Runnable core CLI relative to bundle root")


def run(cwd: Path, *args: str) -> str:
    """Run a checked argv command with an absolute executable.

    Parameters:
        cwd (Path): working directory.
        args (str): executable and arguments.
    Returns:
        str: combined command output.
    Raises:
        FileNotFoundError: required executable is unavailable.
        subprocess.CalledProcessError: command failed.
    """
    executable = shutil.which(args[0])
    if executable is None:
        raise FileNotFoundError(f"Required executable unavailable: '{args[0]}'")
    return subprocess.check_output([executable, *args[1:]], cwd=cwd, text=True, stderr=subprocess.STDOUT)


def relative_entry(entry: str) -> str:
    """Validate a package-relative resource path.

    Parameters:
        entry (str): resource path.
    Returns:
        str: normalized POSIX path.
    Raises:
        ValueError: unsafe or empty path.
    """
    path = PurePosixPath(entry)
    if not entry or path.is_absolute() or ".." in path.parts or str(path) == "." or "\\" in entry:
        raise ValueError(f"Unsafe package entry: '{entry}'")
    return str(path)


def pack_package(package: Path, output: Path) -> PackedPackage:
    """Pack and audit the shipped manifest, never a dry-run file list.

    Parameters:
        package (Path): package source directory.
        output (Path): existing output directory.
    Returns:
        PackedPackage: validated tarball metadata.
    Raises:
        ValueError: declared extension is missing, unsafe or malformed.
    """
    packed = json.loads(
        run(package, "npm", "pack", "--ignore-scripts", "--json", "--pack-destination", str(output))
    )
    tarball = relative_entry(packed[0]["filename"])
    contents = (output / tarball).read_bytes()
    with tarfile.open(output / tarball) as archive:
        member = archive.extractfile("package/package.json")
        if member is None:
            raise ValueError("Packed `package.json` is not a file")
        manifest = json.load(member)
        entries = manifest.get("pi", {}).get("extensions", [])
        if not isinstance(entries, list) or any(not isinstance(entry, str) for entry in entries):
            raise ValueError("Packed `pi.extensions` must be an array of strings")
        files = {item.name for item in archive.getmembers() if item.isfile()}
        extensions = [relative_entry(entry) for entry in entries]
        for entry in extensions:
            if f"package/{entry}" not in files and f"package/{entry}/index.ts" not in files:
                raise ValueError(f"Packed `pi.extensions` entry absent: '{entry}'")
        hashes: dict[str, str] = {}
        if manifest["name"] == "@nredd/pi-computer-use":
            for arch in ("universal", "arm64", "x64"):
                app = f"package/prebuilt/macos/{arch}/pi-computer-use.app"
                if any(item.name == app or item.name.startswith(f"{app}/") for item in archive.getmembers()):
                    raise ValueError(f"Packed computer-use prebuilt app shadows built helper: '{app}'")
            if platform.system() == "Darwin":
                for entry in COMPUTER_USE_PREBUILTS:
                    members = [item for item in archive.getmembers() if item.name == f"package/{entry}"]
                    if len(members) != 1 or not members[0].isfile():
                        raise ValueError(f"Missing packed computer-use prebuilt: '{entry}'")
                    payload = archive.extractfile(members[0])
                    if payload is None:
                        raise ValueError(f"Missing packed computer-use prebuilt: '{entry}'")
                    hashes[entry] = hashlib.sha256(payload.read()).hexdigest()
    mapping = PRESET_FILTERS if manifest["name"] == "@nredd/pi-preset" else {}
    if any(entry not in extensions for entry in mapping.values()):
        raise ValueError("Preset filter mapping does not resolve to a packed extension")
    return PackedPackage(
        version=manifest["version"],
        tarball=tarball,
        integrity=sri(contents),
        sha256=hashlib.sha256(contents).hexdigest(),
        extensions=extensions,
        filter_mapping=mapping,
        prebuilt_sha256=hashes,
    )


def build_core(core: Path, scratch: Path) -> None:
    """Restore released model data and build offline, matching `Fork release`.

    Parameters:
        core (Path): initialized core checkout.
        scratch (Path): temporary artifact directory.
    """
    run(core, "npm", "ci", "--ignore-scripts")
    version = json.loads((core / "packages/ai/package.json").read_text())["version"]
    data_dir = scratch / "model-data"
    data_dir.mkdir()
    packed = json.loads(
        run(
            core,
            "npm",
            "pack",
            f"@earendil-works/pi-ai@{version}",
            "--ignore-scripts",
            "--json",
            "--pack-destination",
            str(data_dir),
        )
    )
    with tarfile.open(data_dir / packed[0]["filename"]) as archive:
        archive.extractall(data_dir, filter="data")
    target = core / "packages/ai/src/providers/data"
    shutil.rmtree(target, ignore_errors=True)
    shutil.copytree(data_dir / "package/dist/providers/data", target)
    run(core, "npm", "run", "build:offline")


def build_bundle(root: Path, output: Path) -> Bundle:
    """Build atomically; a failure never leaves an apparently usable bundle.

    Parameters:
        root (Path): initialized harness checkout, dependencies installed.
        output (Path): new bundle directory, outside the checkout.
    Returns:
        Bundle: persisted consumer manifest.
    Raises:
        ValueError: checkout, Gitlink or output is invalid.
        FileExistsError: output already exists.
    """
    root, output = root.resolve(), output.resolve()
    if output.exists():
        raise FileExistsError(f"Bundle destination exists: '{output}'")
    if output.is_relative_to(root):
        raise ValueError("Bundle destination must be outside the source checkout")
    core = root / "forks/pi"
    gitlink = run(root, "git", "ls-tree", "HEAD", "forks/pi").split()
    if len(gitlink) != 4 or gitlink[0] != "160000":
        raise ValueError("Missing `forks/pi` Gitlink")
    core_sha = run(core, "git", "rev-parse", "HEAD").strip()
    if core_sha != gitlink[2] or run(core, "git", "status", "--porcelain").strip():
        raise ValueError("Core checkout must be clean and match the Gitlink")
    owned = sorted((root / "packages").glob("*/package.json"))
    manifests: list[tuple[Path, dict[str, Any]]] = [
        (path.parent, json.loads(path.read_text())) for path in owned
    ]
    manifests = [(path, data) for path, data in manifests if data["name"].startswith("@nredd/")]
    if not manifests:
        raise ValueError("No owned packages found")
    if not any(data["name"] == "@nredd/pi-computer-use" for _, data in manifests):
        raise ValueError("Missing computer-use package")
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".dev-bundle-", dir=output.parent) as scratch:
        staging = Path(scratch) / "bundle"
        staging.mkdir()
        run(root, "npm", "run", "build")
        build_core(core, Path(scratch))
        shutil.copytree(root / RELEASE_PROJECT, staging / RELEASE_PROJECT, ignore=RELEASE_IGNORE)
        packages = {data["name"]: pack_package(path, staging) for path, data in manifests}
        core_deps: dict[str, str] = {}
        for name in CORE_PACKAGES:
            path = core / "packages" / name
            data = json.loads((path / "package.json").read_text())
            record = pack_package(path, staging)
            packages[data["name"]] = record
            core_deps[data["name"]] = f"file:../{record.tarball}"
        runtime = staging / "core"
        runtime.mkdir()
        (runtime / "package.json").write_text(
            json.dumps({"private": True, "dependencies": core_deps, "overrides": core_deps})
        )
        run(runtime, "npm", "install", "--ignore-scripts", "--no-audit", "--no-fund")
        cli = "core/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
        if not (staging / cli).is_file():
            raise ValueError("Installed core CLI is missing")
        source_sha = run(root, "git", "rev-parse", "HEAD").strip()
        bundle = Bundle(
            source_sha=source_sha,
            source=BuiltSource(sha=source_sha),
            core_sha=core_sha,
            stack_sha256=stack_digest(staging / STACK_FILE),
            packages=packages,
            core_bin=cli,
        )
        (staging / "manifest.json").write_text(bundle.model_dump_json(indent=2) + "\n")
        # Self-check before publishing: a failure discards staging, so no manifest survives.
        verify_bundle(staging, checkout=root)
        staging.rename(output)
    return bundle


def bundle_file(root: Path, entry: str) -> tuple[Path, bytes]:
    """Read one manifest-named regular file that really lives inside the bundle.

    Parameters:
        root (Path): resolved bundle directory.
        entry (str): bundle-relative path from the manifest.

    Returns:
        tuple[Path, bytes]: the file and its exact bytes.

    Raises:
        ValueError: the entry is unsafe, a link, not a regular file or resolves outside `root`.
        OSError: the file cannot be read.
    """
    path = root / relative_entry(entry)
    if not path.resolve().is_relative_to(root):
        raise ValueError(f"Bundle entry escapes the bundle: '{entry}'")
    return path, read_regular_bytes(path)


def read_bundle(directory: Path) -> tuple[Bundle, Stack]:
    """Load a built bundle's manifest and its stack copy for a development consumer.

    This is UNATTESTED development input: it proves only that the bundle is internally
    consistent, never that a release gate passed.

    Parameters:
        directory (Path): `pi-dev-bundle --output` directory; must be a real directory.

    Returns:
        tuple[Bundle, Stack]: the manifest and the validated stack it carries.

    Raises:
        ValueError: the directory, manifest (including one lacking per-package fields) or stack is invalid,
            or the stack digest differs.
        OSError: a file cannot be read.
    """
    if entry_kind(directory) != "directory":
        raise ValueError(f"Dev bundle is not a real directory: '{directory}'")
    root = directory.resolve()
    manifest = read_regular_bytes(root / "manifest.json")
    try:
        records = json.loads(manifest).get("packages")
    except (ValueError, AttributeError, RecursionError):
        records = None  # malformed: let the model validation below report it
    if isinstance(records, dict) and any(
        isinstance(record, dict) and not {"version", "sha256"} <= record.keys() for record in records.values()
    ):
        raise ValueError(
            "Dev bundle manifest predates per-package `version`/`sha256`, "
            "rebuild the bundle with `pi-dev-bundle`"
        )
    bundle = Bundle.model_validate_json(manifest)
    _, contents = bundle_file(root, STACK_FILE)
    stack = Stack.model_validate_json(contents)
    if hashlib.sha256(canonical_stack_bytes(stack)).hexdigest() != bundle.stack_sha256:
        raise ValueError("Dev bundle stack differs from its manifest `stack_sha256`")
    return bundle, stack


class PackedManifestError(ValueError):
    """A packed manifest could not be read or is not a JSON object."""


def tarball_identity(contents: bytes) -> tuple[object, object]:
    """Read the packed `package.json` name and version from tarball bytes.

    Parameters:
        contents (bytes): tarball bytes.

    Returns:
        tuple[object, object]: packed `name` and `version`.

    Raises:
        ValueError: the packed `package.json` is not a readable JSON object.
        tarfile.TarError: the bytes are not a readable archive.
    """
    try:
        with tarfile.open(fileobj=io.BytesIO(contents)) as archive:
            try:
                info = archive.getmember("package/package.json")
                member = archive.extractfile(info)
                manifest = json.load(member) if member is not None else None
            except tarfile.ReadError as exc:
                raise PackedManifestError(f"{PACKED_MANIFEST_REFUSAL}: '{exc}'") from exc
    except PackedManifestError:
        raise
    except (EOFError, KeyError, RecursionError, ValueError) as exc:
        raise PackedManifestError(f"{PACKED_MANIFEST_REFUSAL}: '{exc}'") from exc
    if not isinstance(manifest, dict):
        raise PackedManifestError(PACKED_MANIFEST_REFUSAL)
    return manifest.get("name"), manifest.get("version")


def check_contained_links(root: Path) -> None:
    """Refuse any symlink under `root` that resolves outside it.

    Parameters:
        root (Path): resolved bundle directory.

    Raises:
        ValueError: a link escapes the bundle.
    """
    for current, directories, files in os.walk(root, followlinks=False):
        for name in (*directories, *files):
            path = Path(current) / name
            if path.is_symlink() and not path.resolve().is_relative_to(root):
                raise ValueError(f"Bundle link escapes the bundle: '{path.relative_to(root)}'")


def verify_bundle(directory: Path, *, checkout: Path | None = None) -> Bundle:
    """Prove a bundle is internally consistent and runnable; the producer calls this before exit 0.

    Checks the manifest and stack digest (`read_bundle`), every tarball (non-empty, regular,
    contained, SHA-256 and SHA-512 match, packed name and version match the manifest), that no
    link escapes the bundle, that `core_bin` is not the consumer-owned `core/pi` and the `core/`
    runtime provides the `node_modules/.bin/pi` shim, and that the core CLI reports the packed
    coding-agent version. With `checkout`, `source_sha` and `core_sha` must match its HEADs.
    This is UNATTESTED development evidence, never a release gate.

    Parameters:
        directory (Path): bundle directory.
        checkout (Path | None): harness checkout the bundle claims to be built from.

    Returns:
        Bundle: the verified manifest.

    Raises:
        ValueError: any check fails.
        OSError: a file cannot be read.
        subprocess.CalledProcessError: the core CLI fails to run.
        tarfile.TarError: a tarball is unreadable.
    """
    bundle, _ = read_bundle(directory)
    root = directory.resolve()
    if bundle.source.sha != bundle.source_sha:
        raise ValueError("Manifest `source.sha` differs from `source_sha`")
    check_contained_links(root)
    for name, packed in bundle.packages.items():
        _, contents = bundle_file(root, packed.tarball)
        if not contents:
            raise ValueError(f"Bundle tarball for '{name}' is empty")
        if sri(contents) != packed.integrity or hashlib.sha256(contents).hexdigest() != packed.sha256:
            raise ValueError(f"Bundle tarball for '{name}' differs from its manifest digest")
        if tarball_identity(contents) != (name, packed.version):
            raise ValueError(f"Bundle tarball for '{name}' packs another name or version")
    if relative_entry(bundle.core_bin) == "core/pi":
        raise ValueError("`core_bin` must not be `core/pi`, the consumer's launcher path")
    cli, _ = bundle_file(root, bundle.core_bin)
    shim = root / "core/node_modules/.bin/pi"
    if not shim.is_file() or not shim.resolve(strict=True).is_relative_to(root):
        raise ValueError("Core runtime lacks the `core/node_modules/.bin/pi` shim")
    expected = bundle.packages["@earendil-works/pi-coding-agent"].version
    reported = run(root, "node", str(cli), "--version").strip()
    if reported != expected:
        raise ValueError(f"Core CLI reports '{reported}', expected '{expected}'")
    if checkout is not None:
        harness = checkout.resolve()
        for label, actual, claimed in (
            ("source_sha", run(harness, "git", "rev-parse", "HEAD").strip(), bundle.source_sha),
            ("core_sha", run(harness / "forks/pi", "git", "rev-parse", "HEAD").strip(), bundle.core_sha),
        ):
            if actual != claimed:
                raise ValueError(f"Manifest `{label}` '{claimed}' differs from the checkout '{actual}'")
    return bundle


def main(argv: list[str] | None = None) -> int:
    """Build a development bundle without changing settings or install state.

    Parameters:
        argv (list[str] | None): command-line arguments.
    Returns:
        int: zero on success, one on a build or validation failure.
    """
    arguments = sys.argv[1:] if argv is None else argv
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    if arguments[:1] == ["verify"]:
        checker = argparse.ArgumentParser(prog="pi-dev-bundle verify", description=verify_bundle.__doc__)
        checker.add_argument("directory", type=Path)
        checker.add_argument(
            "--root", type=Path, help="also match `source_sha` and `core_sha` to this checkout"
        )
        options = checker.parse_args(arguments[1:])
        try:
            verify_bundle(options.directory, checkout=options.root)
        except PackedManifestError:
            LOGGER.error(f"Dev bundle verification failed: {PACKED_MANIFEST_REFUSAL}")
            return 1
        except (OSError, ValueError, KeyError, subprocess.CalledProcessError, tarfile.TarError) as exc:
            LOGGER.error(f"Dev bundle verification failed: {exc}")
            return 1
        LOGGER.info(f"Dev bundle verified: '{options.directory.resolve() / 'manifest.json'}'")
        return 0
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(arguments)
    try:
        build_bundle(args.root, args.output)
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError, tarfile.TarError) as exc:
        LOGGER.error(f"Dev bundle failed: {exc}")
        return 1
    LOGGER.info(f"Dev bundle ready: '{args.output.resolve() / 'manifest.json'}'")
    return 0
