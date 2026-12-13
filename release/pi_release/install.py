"""Install one attested, promoted `stack/<sha>` into a user's Pi home, independent of any dotfiles.

Order of operations, every step fail-closed:

0. Restore an interrupted switch from its journal, offline and with consent (`--plan` only reports it).
1. Check the platform, prerequisites and one-filesystem layout, all at once, before touching anything.
2. Download `stack-snapshot.json` and its public attestation bundle, verify the attestation
   against `promote-stack.yml` on `refs/heads/main`, then validate it with `StackSnapshot` and
   require its `source_sha` to equal the pin.
3. Verify the core release assets (recorded digests, plus provenance for non-legacy tags) and
   the Node.js engine the core declares.
4. Print the plan. Anything that would overwrite existing state needs consent.
5. Stage the core and every package outside the live tree, verify installed versions and owned
   npm integrity against the snapshot, then switch over under a journal that a rerun rolls back.

Only the stack's own state is managed: the core prefix, a `pi` link, the agent `npm`/`git`
package trees, the `packages` and stack settings keys, and `subagents.json` `packageAgents`.
Credentials, models, sessions, memory and every other file are never read or written.

`--packages-only` manages just the agent package trees for a caller that owns core and
`settings.json` itself: no core, no `pi` link, no `settings.json`/`subagents.json` access.

`--packages-only --dev-bundle DIR` replaces steps 2-3 with a local `pi-dev-bundle` output:
the stack copy it carries and its owned tarballs, checked only against the bundle's own
manifest (stack digest, tarball SHA-512). It is UNATTESTED, for local developer machines only,
and records its own install mode so a pinned run never mistakes it for a verified install.

References:
- https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md
- https://docs.github.com/rest/users/attestations
- https://cli.github.com/manual/gh_attestation_verify
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import logging
import os
import platform
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import uuid
from contextlib import contextmanager, nullcontext, suppress
from dataclasses import asdict, dataclass, field, replace
from datetime import UTC, datetime
from enum import IntEnum
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any

# Native Windows has no fcntl: let platform/lock admission refuse it without an import traceback.
try:
    import fcntl
except ModuleNotFoundError:
    fcntl = None

from pi_release.dev_bundle import bundle_file, read_bundle
from pi_release.files import NonRegularFileError, entry_kind
from pi_release.files import read_regular as read_regular_file
from pi_release.install_paths import AnchoredStore, anchoring
from pi_release.paths import is_wsl
from pi_release.promotion import (
    SHA_PATTERN,
    SNAPSHOT_ASSET,
    SNAPSHOT_REPO,
    SNAPSHOT_SIGNER_WORKFLOW,
    SNAPSHOT_SOURCE_REF,
    OwnedPackageEvidence,
    PromotionError,
    StackSnapshot,
    load_promoted_snapshot,
    snapshot_url,
    verify_core_assets,
)
from pi_release.release import (
    FetchError,
    child_environment,
    detached_exception,
    fetch_bytes,
    pinned_child_path,
    redact_diagnostic,
    release_asset_url,
    release_checksums,
    release_package_urls,
    verify_asset,
    verify_provenance_anonymously,
    verify_public_attestation,
)
from pi_release.runtime_lock import ASSET as DEPENDENCY_ASSET
from pi_release.runtime_lock import (
    DependencyGraph,
    RuntimeLockError,
    acquire,
    audit_install,
    check_sri,
    install_graph,
    npm_env,
    root_manifest,
    run_npm,
    selected_graphs,
)
from pi_release.settings import deep_merge
from pi_release.stack import (
    CORE_TAG,
    SHA256_HEX,
    installed_identities,
    npm_identity,
    package_agents_policy,
    package_declarations,
    source_string,
    validate_release_identity,
    validate_shipped_stack,
)

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator, Mapping
    from contextlib import AbstractContextManager

    from pi_release.runtime_lock import NpmGraph
    from pi_release.stack import Stack

LOGGER = logging.getLogger(__name__)
SEMVER = re.compile(r"(\d+)\.(\d+)\.(\d+)")
NODE_ENGINE = re.compile(r"^>=\s*(\d+\.\d+\.\d+)$")
STOCK_CORE = re.compile(r"stock-[0-9a-f]{64}")
# Only platforms an installer run was recorded on. Others are refused, not guessed.
SUPPORTED_PLATFORMS = {("Darwin", "arm64"): "macOS on Apple silicon", ("Linux", "x86_64"): "Linux x86-64"}
REQUIRED_TOOLS = {
    "gh": "GitHub CLI verifies the snapshot and core attestations (no login needed): https://cli.github.com",
    "node": "Node.js runs Pi: https://nodejs.org",
    "npm": "npm installs the core and packages; it ships with Node.js",
}
PI_REASON = "`--packages-only` needs the caller-owned core; install the matching core first"
PACKAGE_TREES = ("npm", "git")
# Core packages npm installs (the rest are staged over nested copies); coding-agent first.
INSTALLED_PACKAGES = ("pi-coding-agent", "pi-tui")
# The documented `uvx --exclude-newer` bound: the installer's own Python dependencies resolve as
# of this instant, never "latest". Bump it deliberately with the installer's dependencies.
EXCLUDE_NEWER = "2026-10-23T00:00:00Z"
# The documented `uvx --python`: the interpreter `ty` and the unit gate check, not the newest one.
INSTALLER_PYTHON = "3.13"
INSTALL_TIMEOUT = 600
VERSION_TIMEOUT = 60
STATE_FILE = "installed.json"
MODE_FULL = "full"
MODE_PACKAGES_ONLY = "packages-only"
MODE_DEV = "dev-packages-only"
OWNED_SCOPE = "@nredd/"
JOURNAL_FILE = "transaction.json"
# `--packages-only` on a platform a full install refuses journals here, never in `JOURNAL_FILE`.
UNSUPPORTED_JOURNAL_FILE = "transaction-unsupported-platform.json"
FOREIGN_JOURNAL = (
    "Pending transaction '{journal}' belongs to the other platform admission (full-install supported "
    "vs `--packages-only` on a platform a full install refuses); rerun where it started to restore it. "
    "Only the installer lock file may have been created; the install and both journals are unchanged"
)
# Only the owner may write or read the journal: it names every path a restore deletes.
JOURNAL_MODE = 0o600
MAX_JOURNAL_BYTES = 1024 * 1024
# Bound recovery hashing, including tree names and link targets; never follow symlinks.
MAX_RESTORE_BYTES = 8 * 1024**3
MAX_RESTORE_ENTRIES = 100_000
MAX_RESTORE_DEPTH = 128
RESTORE_READ_SIZE = 1024 * 1024
RESTORE_ASIDE_ID = re.compile(r"[0-9a-f]{32}")
LINK_BACKUP = "bin-pi"
CORE_MARKER = "pi-stack-core.json"
SETTINGS_FILE = "settings.json"
SUBAGENTS_FILE = "subagents.json"
SELF_CONFIGURED = (
    "provider login (`pi`, then `/login`) and any API keys",
    "default model, enabled models and router profiles",
    "memory, sessions, MCP servers, themes and personal prompts or skills",
)


class ExitCode(IntEnum):
    """Process exit status, one per outcome a caller may branch on."""

    OK = 0
    FAILED = 1
    UNSUPPORTED = 2
    VERIFICATION = 3
    CONSENT = 4


class InstallError(Exception):
    """The installation could not complete; the live tree is unchanged or was restored."""


class UnsupportedError(InstallError):
    """Unusable input, platform, filesystem layout or prerequisite; nothing was changed.

    A malformed stack SHA is a usage error and shares this status with argparse's own usage
    errors (`2`).
    """


class VerificationError(InstallError):
    """The snapshot, its attestation or the core release failed verification; nothing was changed."""


class ConsentError(InstallError):
    """The plan overwrites existing state and the user did not agree; nothing was changed."""


class RollbackError(InstallError):
    """An interrupted switch could not be fully restored; the journal and backups are kept."""


def expand_tilde(value: str, home: Path) -> Path:
    """Expand a leading `~` or `~/` the way Pi expands `PI_CODING_AGENT_DIR`.

    Pi (`expandTildePath` in `packages/coding-agent/src/config.ts`, which delegates to
    `normalizePath` in `packages/coding-agent/src/utils/paths.ts`) maps `~` to the home
    directory and `~/<rest>` to `<home>/<rest>`. Nothing else is expanded: not `~user`, not
    `$VAR`, not a `~` anywhere but the start. Pi also converts a value matching `^file://` with
    Node's `fileURLToPath`; that is refused here rather than reimplemented, so the installer
    never writes somewhere Pi does not read. Any other `file:` value is a relative path to both.

    Parameters:
        value (str): the raw environment value.
        home (Path): the user's home directory, injected rather than read from the environment.

    Returns:
        Path: the expanded path, or `value` unchanged.

    Raises:
        UnsupportedError: `value` is a `file://` URL.
    """
    if value.startswith("file://"):
        raise UnsupportedError(
            f"`PI_CODING_AGENT_DIR` '{value}' is a `file://` URL; set it to the plain path, nothing changed"
        )
    if value == "~":
        return home
    if value.startswith("~/"):
        # Like `path.join(home, rest)`: a leading `/` in the rest must not make it absolute.
        return home / value[2:].lstrip("/")
    return Path(value)


@dataclass(frozen=True)
class Layout:
    """Every path the installer owns or edits.

    `unsupported_platform` selects the transaction namespace once per run: a packages-only run on
    a platform a full install refuses journals in its own file, and `locked` refuses the other.
    """

    root: Path
    agent_dir: Path
    bin_dir: Path
    unsupported_platform: bool = False

    @classmethod
    def from_env(
        cls, env: Mapping[str, str], home: Path, bin_dir: Path | None, *, unsupported_platform: bool = False
    ) -> Layout:
        """Resolve the layout from the environment Pi itself honors.

        Parameters:
            env (Mapping[str, str]): process environment.
            home (Path): the user's home directory.
            bin_dir (Path | None): explicit link directory, default `~/.local/bin`.
            unsupported_platform (bool): packages-only on a platform a full install refuses.

        Returns:
            Layout: the resolved paths.
        """
        # Real paths: npm records lockfile keys relative to symlinked parents (e.g. macOS `/tmp`),
        # which would hide the packages it installed from the integrity check.
        home = home.resolve()
        data = Path(env.get("XDG_DATA_HOME", ""))
        if not data.is_absolute():
            data = home / ".local" / "share"
        agent = (
            expand_tilde(env["PI_CODING_AGENT_DIR"], home)
            if env.get("PI_CODING_AGENT_DIR")
            else home / ".pi" / "agent"
        )
        links = bin_dir or home / ".local" / "bin"
        return cls((data / "pi-stack").resolve(), agent.resolve(), links.resolve(), unsupported_platform)

    @property
    def backups(self) -> Path:
        """Store holding one directory per run of everything that run replaced."""
        return self.root / "backups"

    def core(self, tag: str) -> Path:
        """Return the immutable prefix of one core release.

        Parameters:
            tag (str): core tag.

        Returns:
            Path: the prefix.
        """
        return self.root / "core" / tag

    @property
    def parents(self) -> tuple[Path, ...]:
        """Live directories every transaction anchors, outermost first."""
        return (self.root, self.agent_dir, self.bin_dir, self.root / "core", self.backups)

    @property
    def link(self) -> Path:
        """The `pi` executable link."""
        return self.bin_dir / "pi"

    @property
    def state(self) -> Path:
        """Record of the last completed installation."""
        return self.root / STATE_FILE

    @property
    def journal(self) -> Path:
        """Switch-over journal of this run's namespace; present only while a switch is incomplete."""
        return self.root / (UNSUPPORTED_JOURNAL_FILE if self.unsupported_platform else JOURNAL_FILE)

    @property
    def foreign_journal(self) -> Path:
        """The other namespace's journal, which only `locked` may look at, and only to refuse."""
        return self.root / (JOURNAL_FILE if self.unsupported_platform else UNSUPPORTED_JOURNAL_FILE)


@dataclass(frozen=True)
class DevSnapshot:
    """An UNATTESTED stack from a local `pi-dev-bundle`, for developer machines only.

    Only the bundle's internal consistency was checked: its stack digest and the SHA-512 of
    each owned tarball. No release gate, attestation or registry evidence stands behind it.
    """

    source_sha: str
    stack_sha256: str
    stack: Stack
    # Integrity of the bundle tarballs the stack's owned sources install from.
    owned: list[OwnedPackageEvidence]
    # Every owned bundle package -> its checked tarball, so owned dependencies resolve to it too.
    tarballs: dict[str, Path]
    # Exact stock Pi version the bundle packs, which the caller's `pi` must report.
    core_version: str = ""


@dataclass(frozen=True)
class Verified:
    """A snapshot whose attestation, schema, pin and core release all verified, or a dev bundle."""

    snapshot: StackSnapshot | DevSnapshot
    sources: list[str]
    # Release URL -> SHA-256 the staged core download must match. Every asset the snapshot
    # records carries the snapshot's digest, so the installed bytes are the verified ones.
    core_checksums: dict[str, str]
    dependency_graph: DependencyGraph | None = None
    archives: dict[str, dict[str, Path]] = field(default_factory=dict)

    @property
    def stack(self) -> Stack:
        """The promoted stack."""
        return self.snapshot.stack

    @property
    def dev(self) -> bool:
        """Whether this is an unattested development bundle."""
        return isinstance(self.snapshot, DevSnapshot)

    @property
    def label(self) -> str:
        """Name the install source in messages, flagging a dev bundle as unattested."""
        sha = self.snapshot.source_sha
        return f"DEV bundle `{sha}` (UNATTESTED)" if self.dev else f"`stack/{sha}`"


@dataclass
class Plan:
    """Changes one run would make, split into additions and overwrites of existing state."""

    install_core: bool = False
    install_packages: bool = False
    packages_only: bool = False
    retire_core: Path | None = None
    retire_core_identity: tuple[int, int, int, str | None] | None = None
    retire_core_digest: str | None = None
    retire_link_target: Path | None = None  # set when the installer's link is retired: its launcher
    link: str | None = None
    settings: dict[str, Any] | None = None
    subagents: dict[str, Any] | None = None
    creates: list[str] = field(default_factory=list)
    overwrites: list[str] = field(default_factory=list)

    @property
    def empty(self) -> bool:
        """Whether the installation already matches the snapshot."""
        return not (self.creates or self.overwrites)


def node_version(node: str) -> tuple[int, int, int]:
    """Return the installed Node.js version.

    Parameters:
        node (str): absolute `node` path.

    Returns:
        tuple[int, int, int]: major, minor, patch.

    Raises:
        UnsupportedError: `node --version` failed or printed no version.
    """
    try:
        output = subprocess.check_output(
            [node, "--version"],
            text=True,
            stderr=subprocess.STDOUT,
            timeout=VERSION_TIMEOUT,
            env=child_environment(os.environ),
        )
        match = SEMVER.search(output)
        if match is None:
            raise UnsupportedError(
                redact_diagnostic(f"`node --version` printed no version: '{output.strip()}'")
            )
        major, minor, patch = (int(part) for part in match.groups())
        return major, minor, patch
    except (OSError, subprocess.SubprocessError) as error:
        failure = detached_exception(UnsupportedError(f"Could not run '{node} --version': {error}"), error)
    raise failure from failure.__cause__


def is_glibc() -> bool:
    """Report whether this process runs on glibc, the only supported Linux libc.

    musl (Alpine) exposes no `CS_GNU_LIBC_VERSION`, so it is refused rather than left to fail late.

    Returns:
        bool: True when the C library identifies itself as glibc, or the host is not Linux.
    """
    if sys.platform != "linux":
        return True
    try:
        return (os.confstr("CS_GNU_LIBC_VERSION") or "").startswith("glibc")
    except (OSError, ValueError):
        return False


def platform_problems(system: str, machine: str, *, wsl: bool | None) -> list[str]:
    """Return why a full install refuses this platform, in order.

    Parameters:
        system (str): operating system name.
        machine (str): architecture name.
        wsl (bool | None): injected WSL result, or `None` to detect it.

    Returns:
        list[str]: admission failures, empty on a full-install supported platform.
    """
    problems = []
    if (system, machine) not in SUPPORTED_PLATFORMS:
        supported = ", ".join(f"{name} ({os_}/{arch})" for (os_, arch), name in SUPPORTED_PLATFORMS.items())
        problems.append(f"platform '{system}/{machine}' is not supported; tested: {supported}")
    if wsl if wsl is not None else system == "Linux" and is_wsl():
        problems.append("Windows Subsystem for Linux (WSL) is not supported; use native Linux or macOS")
    return problems


def preflight(
    system: str,
    machine: str,
    which: Callable[[str], str | None] = shutil.which,
    *,
    wsl: bool | None = None,
    packages_only: bool = False,
    glibc: bool | None = None,
) -> dict[str, str]:
    """Check the platform and every prerequisite, reporting all problems at once.

    Full installs refuse unsupported platforms and WSL; packages-only skips those checks.

    Parameters:
        system (str): `platform.system()`.
        machine (str): `platform.machine()`.
        which (Callable[[str], str | None]): executable lookup.
        wsl (bool | None): whether this is WSL; `None` detects it on Linux. Tests inject it.
        packages_only (bool): also require the caller-owned `pi` core.
        glibc (bool | None): whether Linux runs glibc; `None` detects it. Tests inject it.

    Returns:
        dict[str, str]: tool name -> absolute path as discovered, links not followed.

    Raises:
        UnsupportedError: the platform is unsupported, this is WSL, or a tool is missing.
    """
    problems = [] if packages_only else platform_problems(system, machine, wsl=wsl)
    if system == "Linux" and not (is_glibc() if glibc is None else glibc):
        problems.append("unsupported libc: only glibc Linux is supported (musl, e.g. Alpine, is not)")
    tools = {}
    required = REQUIRED_TOOLS | ({"pi": PI_REASON} if packages_only else {})
    for name, reason in required.items():
        path = which(name)
        if path is None:
            problems.append(f"`{name}` not found on PATH: {reason}")
        else:
            # Absolute, not resolved: Volta, mise and similar managers link `node` to one dispatcher
            # that picks the runtime from its own name (`argv[0]`), so the link target is not Node.js.
            tools[name] = str(Path(path).absolute())
    if problems:
        raise UnsupportedError("Prerequisites not met, nothing changed:\n- " + "\n- ".join(problems))
    return tools


def which_skipping_installer_link(layout: Layout, name: str) -> str | None:
    """Find `name` on `PATH` exactly like `shutil.which`, skipping this installer's own core link.

    A leftover `pi` link from a full install is retired by the packages-only switch, so testing it
    would check the wrong core. Empty entries, modes and the default path follow `shutil.which`;
    the first match that is not a symlink into `core/` wins.

    Parameters:
        layout (Layout): installer paths.
        name (str): executable name.

    Returns:
        str | None: the path found, links not followed, or `None`.
    """
    path = os.environ.get("PATH", os.defpath)
    # An empty entry means the working directory; `.` keeps it searchable when it is the last one left.
    entries = [entry or "." for entry in path.split(os.pathsep)] if path else []
    while (found := shutil.which(name, path=os.pathsep.join(entries))) is not None:
        link = Path(found)
        if not (link.is_symlink() and link.resolve().is_relative_to(layout.root / "core")):
            return found
        entries = entries[next(i for i, entry in enumerate(entries) if Path(entry, name) == link) + 1 :]
    return None


def core_base_version(tag: str) -> str:
    """Return the `major.minor.patch` a core tag's `pi --version` reports.

    Parameters:
        tag (str): core tag such as `v1.3.0-nredd.13`.

    Returns:
        str: the base version, `1.3.0` for the example.

    Raises:
        UnsupportedError: the tag carries no base version.
    """
    match = SEMVER.match(tag.removeprefix("v"))
    if match is None:
        raise UnsupportedError(f"Core tag '{tag}' has no base version, nothing changed")
    return ".".join(match.groups())


def require_core_compat(pi: str, layout: Layout, stack: Stack, wanted: str | None = None) -> str:
    """Refuse unless the caller-owned `pi` reports the stack core's base version, or `wanted`.

    `pi --version` omits the `-nredd.N` suffix, so exact fork identity stays the core owner's check.

    Parameters:
        pi (str): absolute `pi` path.
        layout (Layout): installer paths, for the agent directory the child sees.
        stack (Stack): verified stack.
        wanted (str | None): exact version to require instead of the stack core's; a dev bundle passes
            the stock version it packs.

    Returns:
        str: the reported version.

    Raises:
        UnsupportedError: `pi` does not run or reports another version; nothing was changed.
    """
    wanted = wanted or core_base_version(stack.core.tag)
    try:
        output = run_pi_version(pi, layout, "Caller-owned")
    except InstallError as error:
        failure = detached_exception(
            UnsupportedError(f"`pi --version` failed, nothing changed: {error}"), error
        )
    else:
        failure = None
    if failure is not None:
        raise failure from failure.__cause__
    # The version is the last stdout line; earlier lines are launcher noise.
    reported = output.splitlines()[-1].strip() if output else ""
    if reported != wanted:
        raise UnsupportedError(
            f"`pi --version` reports '{reported}' but core '{stack.core.tag}' needs '{wanted}'; "
            "install the matching core first, nothing changed"
        )
    return reported


def require_unix_runtime(*, wsl: bool | None = None, packages_only: bool = False) -> bool:
    """Admit the platform and required Unix primitives before any layout or journal access.

    Recovery deliberately precedes external-tool preflight, but must never bypass this gate.
    This is the run's only admission decision; its result selects the `Layout` namespace.

    Parameters:
        wsl (bool | None): test injection; `None` physically detects WSL on Linux.
        packages_only (bool): admit a platform a full install refuses, never missing primitives.

    Returns:
        bool: a full install refuses this platform, so only packages-only got this far.

    Raises:
        UnsupportedError: the platform or a required Unix primitive is unavailable.
    """
    system, machine = platform.system(), platform.machine()
    problems = platform_problems(system, machine, wsl=wsl)
    if problems and not packages_only:
        raise UnsupportedError(f"{problems[0].partition('; tested:')[0]}, nothing changed")
    required = ("O_NOFOLLOW", "O_DIRECTORY", "O_NONBLOCK", "O_NOCTTY", "getuid", "fchmod")
    missing = [f"os.{name}" for name in required if not hasattr(os, name)]
    if fcntl is None:
        missing.append("fcntl")
    else:
        missing.extend(
            f"fcntl.{name}" for name in ("flock", "LOCK_EX", "LOCK_NB") if not hasattr(fcntl, name)
        )
    if missing:
        raise UnsupportedError(f"Required Unix primitives unavailable: {', '.join(missing)}; nothing changed")
    return bool(problems)


def required_node(tarball: Path) -> tuple[int, int, int]:
    """Read the minimum Node.js version from a verified core tarball's `engines`.

    Parameters:
        tarball (Path): verified `pi-coding-agent` release tarball.

    Returns:
        tuple[int, int, int]: minimum major, minor, patch.

    Raises:
        VerificationError: the manifest has malformed consumed fields or an unsupported Node range.
    """
    try:
        with tarfile.open(tarball) as archive:
            member = archive.extractfile("package/package.json")
            manifest = json.loads(member.read()) if member is not None else {}
    except (OSError, KeyError, tarfile.TarError, ValueError) as error:
        raise VerificationError(f"Could not read the core manifest from '{tarball.name}': {error}") from error
    label = f"Core `package.json` from '{tarball.name}'"
    if not isinstance(manifest, dict):
        raise VerificationError(f"{label} `root` must be an object")
    if manifest.get("name") != "@earendil-works/pi-coding-agent":
        raise VerificationError(f"{label} must name '@earendil-works/pi-coding-agent' in `name`")
    version = manifest.get("version")
    if not isinstance(version, str) or SEMVER.fullmatch(version) is None:
        raise VerificationError(f"{label} must declare a numeric major.minor.patch string in `version`")
    binaries = manifest.get("bin")
    if not isinstance(binaries, dict):
        raise VerificationError(f"{label} must declare a `bin` object mapping `pi` to its CLI path")
    binary = binaries.get("pi")
    if not isinstance(binary, str) or not binary.strip():
        raise VerificationError(f"{label} must declare a nonempty CLI path string in `bin.pi`")
    engines = manifest.get("engines")
    if not isinstance(engines, dict):
        raise VerificationError(f"{label} must declare an `engines` object with a `node` range")
    engine = engines.get("node")
    match = NODE_ENGINE.fullmatch(engine) if isinstance(engine, str) else None
    if match is None:
        raise VerificationError(f"{label} must declare a supported `engines.node` range, e.g. '>=22.19.0'")
    major, minor, patch = (int(part) for part in match.group(1).split("."))
    return major, minor, patch


def download(url: str, destination: Path) -> Path:
    """Download one public URL without credentials.

    Parameters:
        url (str): HTTPS URL.
        destination (Path): file to write.

    Returns:
        Path: `destination`.

    Raises:
        VerificationError: the URL does not exist or could not be read.
    """
    try:
        destination.write_bytes(fetch_bytes(url))
    except FetchError as error:
        raise VerificationError(str(error)) from error
    except OSError as error:
        raise VerificationError(f"Could not download '{url}': {error}") from error
    return destination


def verify_snapshot(source_sha: str, workdir: Path, *, gh_bin: str | None = None) -> StackSnapshot:
    """Download a promoted snapshot, verify its attestation, then validate it against the pin.

    Parameters:
        source_sha (str): pinned promoted commit.
        workdir (Path): private temporary directory.
        gh_bin (str | None): preflight-selected GitHub CLI dispatcher.

    Returns:
        StackSnapshot: the verified snapshot.

    Raises:
        VerificationError: the release is missing, unattested, attested by another identity, invalid
            or for another commit.
    """
    path = download(snapshot_url(source_sha), workdir / SNAPSHOT_ASSET)
    try:
        verify_public_attestation(
            path,
            SNAPSHOT_REPO,
            SNAPSHOT_SIGNER_WORKFLOW,
            SNAPSHOT_SOURCE_REF,
            gh_bin=gh_bin,
        )
    except (OSError, RuntimeError) as error:
        failure = detached_exception(VerificationError(f"Snapshot attestation rejected: {error}"), error)
    else:
        failure = None
    if failure is not None:
        raise failure from failure.__cause__
    try:
        snapshot = load_promoted_snapshot(path.read_bytes(), source_sha)
        validate_shipped_stack(snapshot.stack)
    except ValueError as error:
        raise VerificationError(f"Snapshot rejected: {error}") from error
    LOGGER.info(
        f"Verified `stack/{source_sha}`: attested by {SNAPSHOT_SIGNER_WORKFLOW} on {SNAPSHOT_SOURCE_REF}"
    )
    return snapshot


def verify_dev_bundle(directory: Path) -> Verified:
    """Load a local `pi-dev-bundle` output as UNATTESTED install input (developer machines only).

    The stack is the bundle's copy of `release/stacks/personal.json`, checked against the
    manifest's canonical digest and the shipped-stack rules. Each stack source owned by the
    harness installs from the bundle tarball, checked against its recorded SHA-512, at the
    tarball's own version. Nothing is downloaded or attested.

    Parameters:
        directory (Path): bundle directory, a real directory.

    Returns:
        Verified: dev input with owned sources at their tarball versions.

    Raises:
        VerificationError: the bundle, its stack or a tarball is invalid or inconsistent.
    """
    try:
        bundle, stack = read_bundle(directory)
        validate_shipped_stack(stack)
        root = directory.resolve()
        tarballs: dict[str, Path] = {}
        evidence: dict[str, OwnedPackageEvidence] = {}
        for name, packed in bundle.packages.items():
            if not name.startswith(OWNED_SCOPE):
                continue
            path, contents = bundle_file(root, packed.tarball)
            check_sri(contents, packed.integrity)
            with tarfile.open(fileobj=io.BytesIO(contents)) as archive:
                member = archive.extractfile("package/package.json")
                if member is None:
                    raise ValueError(f"Bundle tarball for '{name}' has no `package.json` file")
                manifest = json.load(member)
            if manifest.get("name") != name:
                raise ValueError(f"Bundle tarball for '{name}' is another package")
            tarballs[name] = path
            evidence[name] = OwnedPackageEvidence(
                package=f"{name}@{manifest.get('version')}", integrity=packed.integrity
            )
        sources, owned = [], []
        for package in stack.sources:
            source = source_string(package)
            name = npm_identity(source)
            if name is None:
                raise ValueError(f"Dev installs support exact npm sources only: '{source}'")
            if name.startswith(OWNED_SCOPE):
                if name not in evidence:
                    raise ValueError(f"Dev bundle has no tarball for owned source '{source}'")
                owned.append(evidence[name])
                source = f"npm:{evidence[name].package}"
            sources.append(source)
    except (OSError, ValueError, KeyError, RuntimeLockError, tarfile.TarError) as error:
        failure = detached_exception(VerificationError(f"Dev bundle rejected: {error}"), error)
    else:
        failure = None
    if failure is not None:
        raise failure from failure.__cause__
    snapshot = DevSnapshot(bundle.source.sha, bundle.stack_sha256, stack, owned, tarballs, bundle.core_sha)
    LOGGER.warning(
        f"DEV bundle '{root}' built from `{snapshot.source_sha}`: UNATTESTED, for local developer "
        "machines only. No release gate, attestation or registry evidence stands behind it"
    )
    return Verified(snapshot, sources, {})


def verify_release(
    snapshot: StackSnapshot, node: str, workdir: Path, *, gh_bin: str | None = None
) -> Verified:
    """Verify the snapshot's core release and that the installed Node.js can run it.

    Parameters:
        snapshot (StackSnapshot): verified snapshot.
        node (str): absolute `node` path.
        workdir (Path): private temporary directory.
        gh_bin (str | None): preflight-selected GitHub CLI dispatcher.

    Returns:
        Verified: the verified installation input.

    Raises:
        VerificationError: core digests or provenance disagree.
        UnsupportedError: Node.js is older than the core requires.
    """
    stack = snapshot.stack
    tag = stack.core.tag
    try:
        checksums = release_checksums(tag)
        validate_release_identity(stack, tag, checksums)
        urls = release_package_urls(tag)
        tarballs = [urls[package].rsplit("/", 1)[1] for package in INSTALLED_PACKAGES]
        missing = [name for name in tarballs if name not in stack.core.integrity]
        if missing:
            raise ValueError(f"the snapshot records no integrity for installed asset(s) {', '.join(missing)}")
        verify_core_assets(
            stack,
            workdir / "core",
            attest=partial(verify_provenance_anonymously, gh_bin=gh_bin),
            checksums=checksums,
        )
    except (OSError, ValueError, PromotionError, RuntimeError) as error:
        failure = detached_exception(VerificationError(f"Core release '{tag}' rejected: {error}"), error)
    else:
        failure = None
    if failure is not None:
        raise failure from failure.__cause__
    core_checksums = checksums | {
        release_asset_url(tag, name): digest for name, digest in stack.core.integrity.items()
    }
    name = tarballs[0]
    tarball = workdir / "core" / name
    if not tarball.is_file():
        # Legacy tags verify against frozen digests without downloading; fetch the manifest's tarball.
        url = release_asset_url(tag, name)
        tarball = download(url, workdir / name)
        try:
            verify_asset(tarball, url, core_checksums)
        except ValueError as error:
            raise VerificationError(f"Core asset '{name}' rejected: {error}") from error
    minimum, installed = required_node(tarball), node_version(node)
    if installed < minimum:
        raise UnsupportedError(
            f"Node.js {'.'.join(map(str, installed))} is older than the {'.'.join(map(str, minimum))} "
            f"core '{stack.core.tag}' requires; upgrade Node.js, nothing changed"
        )
    LOGGER.info(
        f"Verified core '{stack.core.tag}' assets; Node.js {'.'.join(map(str, installed))} is supported"
    )
    graph, archives = verify_runtime(snapshot, workdir, core_checksums, gh_bin=gh_bin)
    return Verified(
        snapshot, [source_string(package) for package in stack.sources], core_checksums, graph, archives
    )


def select_runtime(graph: DependencyGraph, stack: Stack, source_sha: str) -> dict[str, NpmGraph]:
    """Bind an authenticated graph to the pinned promotion and select this host's core/agent graphs.

    This is the exact step `--packages-only` runs after the graph attestation; `pi-verify-host`
    calls it too, so a host with no graph fails acceptance, not only the real install.

    Parameters:
        graph (DependencyGraph): parsed dependency graph asset.
        stack (Stack): the pinned promotion's stack.
        source_sha (str): the pinned promotion's source commit.

    Returns:
        dict[str, NpmGraph]: `core` and `agent` graphs for this OS and CPU.

    Raises:
        RuntimeLockError: the graph names another source, differs from the stack, or has no graph here.
    """
    if graph.source_sha != source_sha:
        raise RuntimeLockError("Dependency graph source SHA differs from the pinned promotion")
    graph.runtime.bind(stack)
    return selected_graphs(graph.runtime)


def verify_owned_graph(snapshot: StackSnapshot, agent: NpmGraph) -> None:
    """Require the agent lock to match snapshot-owned package versions and SRI.

    Parameters:
        snapshot (StackSnapshot): independently authenticated release selection.
        agent (NpmGraph): selected agent lock.

    Raises:
        RuntimeLockError: an owned package is missing or disagrees with provenance.
    """
    for owned in snapshot.gates.owned_packages:
        name, version = owned.package.rsplit("@", 1)
        entry = agent.lock["packages"].get(f"node_modules/{name}", {})
        if entry.get("version") != version or entry.get("integrity") != owned.integrity:
            raise RuntimeLockError(f"Runtime lock differs from owned provenance for '{name}'")


def verify_runtime(
    snapshot: StackSnapshot, workdir: Path, core_checksums: dict[str, str], *, gh_bin: str | None = None
) -> tuple[DependencyGraph, dict[str, dict[str, Path]]]:
    """Require the separately attested source-selected graph and authenticate every runtime tarball.

    Legacy snapshots remain valid evidence, but missing graphs are never an install fallback.

    Parameters:
        snapshot (StackSnapshot): authenticated source selection.
        workdir (Path): private verification directory.
        core_checksums (dict[str, str]): authenticated core URL-to-SHA-256 map.
        gh_bin (str | None): preflight-selected GitHub CLI.

    Returns:
        tuple[DependencyGraph, dict[str, dict[str, Path]]]: authenticated graph and verified archives.

    Raises:
        VerificationError: required graph identity, bindings or runtime bytes fail verification.
    """
    try:
        path = download(
            snapshot_url(snapshot.source_sha).removesuffix(SNAPSHOT_ASSET) + DEPENDENCY_ASSET,
            workdir / DEPENDENCY_ASSET,
        )
        verify_public_attestation(
            path, SNAPSHOT_REPO, SNAPSHOT_SIGNER_WORKFLOW, SNAPSHOT_SOURCE_REF, gh_bin=gh_bin
        )
        graph = DependencyGraph.model_validate_json(path.read_bytes())
        graphs = select_runtime(graph, snapshot.stack, snapshot.source_sha)
        verify_owned_graph(snapshot, graphs["agent"])
        archives = {
            kind: acquire(item, workdir / "runtime" / kind, core_checksums) for kind, item in graphs.items()
        }
        return graph, archives
    except (OSError, ValueError, RuntimeError, VerificationError) as error:
        failure = detached_exception(
            VerificationError(f"Authenticated runtime dependency graph required: {error}"), error
        )
    raise failure from failure.__cause__


def require_runtime(verified: Verified) -> DependencyGraph:
    """Refuse installation or executable health checks without the authenticated graph.

    Parameters:
        verified (Verified): installer verification result.

    Returns:
        DependencyGraph: the separately authenticated complete runtime graph.

    Raises:
        VerificationError: only legacy evidence is available.
    """
    if verified.dependency_graph is None:
        raise VerificationError("Authenticated runtime dependency graph required; legacy install refused")
    return verified.dependency_graph


def device(path: Path) -> int:
    """Return the filesystem device of a path, or of its nearest existing ancestor.

    Parameters:
        path (Path): absolute path that may not exist yet.

    Returns:
        int: `st_dev`.
    """
    while not path.exists() and path != path.parent:
        path = path.parent
    return path.stat().st_dev


def require_one_filesystem(
    layout: Layout, *, packages_only: bool = False, extra: tuple[Path, ...] = ()
) -> None:
    """Refuse a layout whose switch-over renames would cross filesystems.

    Staging and backups live under the installer root and are moved into the agent and link
    directories with `rename(2)`, which fails with `EXDEV` across filesystems. That is refused
    here, before anything changes, instead of failing mid-switch.

    Parameters:
        layout (Layout): installer paths.
        packages_only (bool): the `pi` link and core prefix are not touched, so neither is checked.
        extra (tuple[Path, ...]): further paths the run renames (retirements), checked too.

    Raises:
        UnsupportedError: the installer root, agent dir and link dir are not on one filesystem.
    """
    # The installer directory's own `staging`, `backups` and `core` may be mount points.
    paths = (layout.root, layout.root / "staging", layout.backups, layout.agent_dir, *extra)
    if not packages_only:
        paths = (*paths, layout.root / "core", layout.bin_dir)
    if len({device(path) for path in paths}) > 1:
        choices = (
            "`XDG_DATA_HOME` or `PI_CODING_AGENT_DIR`"
            if packages_only
            else ("`XDG_DATA_HOME`, `PI_CODING_AGENT_DIR` or `--bin-dir`")
        )
        raise UnsupportedError(
            f"Installer paths must be on one filesystem ('{layout.root}', '{layout.agent_dir}', "
            f"'{layout.bin_dir}'); move {choices} so they share one, nothing changed"
        )


def is_real_directory_or_absent(path: Path) -> bool:
    """Report whether a path is a real directory (not a link) or does not exist yet.

    Shared by the journal reader and the backup writer so they can never disagree.

    Parameters:
        path (Path): store or backup directory.

    Returns:
        bool: `True` for a directory or an absent path.
    """
    return entry_kind(path) in {None, "directory"}


def require_backup_store(layout: Layout) -> None:
    """Refuse a backup store the journal reader would refuse, before anything is written to it.

    This is the early planning check. The switch also anchors writes to open, no-follow directory
    descriptors, since a path-only check cannot protect the later rename.

    Parameters:
        layout (Layout): installer paths.

    Raises:
        UnsupportedError: the store exists as anything but a real directory.
    """
    if not is_real_directory_or_absent(layout.backups):
        raise UnsupportedError(
            f"Backup store '{layout.backups}' is a {entry_kind(layout.backups)}; the installer keeps "
            "backups only in a real directory there. Move it aside yourself, nothing changed"
        )


def refuse_symlink(path: Path) -> None:
    """Refuse to replace a symlinked settings file before anything changes.

    The atomic replace would turn the link into a regular file and its backup into a copy of the
    target, so rollback could not restore the link. The user's own link stays theirs to resolve.

    Parameters:
        path (Path): settings file the plan would write.

    Raises:
        InstallError: `path` is a symlink.
    """
    if path.is_symlink():
        raise InstallError(
            f"'{path}' is a symlink to '{path.readlink()}'; the installer would replace the link, not "
            "its target. Replace it with a regular file or move it, nothing changed"
        )


def read_json(path: Path) -> dict[str, Any]:
    """Read a JSON object, treating a missing file as empty.

    Parameters:
        path (Path): file.

    Returns:
        dict[str, Any]: the object.

    Raises:
        InstallError: the file exists but is not a JSON object; it is never overwritten blindly.
        UnsupportedError: the path, or its link target, is not a regular file.
    """
    try:
        text = read_regular(path, follow=True)
        if text is None:
            return {}
        value = json.loads(text)
    except (OSError, ValueError) as error:
        raise InstallError(
            f"Existing '{path}' is not readable JSON; fix or move it, nothing changed: {error}"
        ) from error
    if not isinstance(value, dict):
        raise InstallError(f"Existing '{path}' `root` is not a JSON object; fix or move it, nothing changed")
    return value


def core_ready(layout: Layout, stack: Stack) -> bool:
    """Report whether a previously installed core prefix matches the stack's verified identity.

    Parameters:
        layout (Layout): installer paths.
        stack (Stack): verified stack.

    Returns:
        bool: whether the prefix carries a matching marker and its `pi` executable.
    """
    prefix = layout.core(stack.core.tag)
    marker = read_marker(prefix / CORE_MARKER)
    return marker == stack.core.model_dump(mode="json") and (prefix / "bin" / "pi").is_file()


def read_marker(path: Path) -> object:
    """Read an installer-written JSON marker, `None` when absent, unreadable or not a regular file.

    A link or special file is never followed or opened for reading; whoever plans a replacement
    of the path refuses its kind (`require_restorable_kind`).

    Parameters:
        path (Path): marker file.

    Returns:
        object: decoded JSON, or `None`.
    """
    try:
        text = read_regular(path, follow=False)
        return None if text is None else json.loads(text)
    except (OSError, ValueError, UnsupportedError):
        return None


def read_regular(path: Path, *, follow: bool) -> str | None:
    """Read a regular file, refusing any other kind before opening it.

    Opening a FIFO for reading blocks until a writer appears, and a socket cannot be opened at
    all, so the kind is checked first, without following a final link unless `follow` allows
    one to a regular file. The open is non-blocking and re-checked with `fstat` in case the
    entry changed in between.

    Parameters:
        path (Path): file.
        follow (bool): accept a symlink whose target is a regular file; a dangling one is absent.

    Returns:
        str | None: contents, `None` when absent.

    Raises:
        UnsupportedError: the path, or the target it is allowed to follow, is not a regular file.
        OSError: the file cannot be read.
    """
    try:
        return read_regular_file(path, follow=follow)
    except NonRegularFileError as error:
        raise UnsupportedError(str(error)) from error


def install_mode(packages_only: bool, *, dev: bool = False) -> str:
    """Name the install mode a run requests.

    Parameters:
        packages_only (bool): `--packages-only` was passed.
        dev (bool): the input is an unattested dev bundle (always packages-only).

    Returns:
        str: `dev-packages-only`, `packages-only` or `full`.
    """
    if dev:
        return MODE_DEV
    return MODE_PACKAGES_ONLY if packages_only else MODE_FULL


def state_mode(state: object) -> str | None:
    """Read the install mode of a parsed `installed.json`; records without one are `full`.

    Parameters:
        state (object): the decoded record, or `None` when absent or unusable.

    Returns:
        str | None: the recorded mode, `None` without a usable record.
    """
    return state.get("mode", MODE_FULL) if isinstance(state, dict) else None


def state_ready(state: object, layout: Layout, verified: Verified, *, packages_only: bool) -> bool:
    """Report whether the live package trees already hold this snapshot's exact packages.

    Parameters:
        state (object): the decoded record, or `None`.
        layout (Layout): installer paths.
        verified (Verified): verified installation input.
        packages_only (bool): the run is `--packages-only`.

    Returns:
        bool: whether the last completed install was this snapshot in this mode and every version
            still matches.
    """
    if not isinstance(state, dict) or state.get("stack_sha256") != verified.snapshot.stack_sha256:
        return False
    if state_mode(state) != install_mode(packages_only, dev=verified.dev):
        return False
    try:
        installed_identities(verified.stack, verified.sources, layout.agent_dir)
        verify_owned_integrity(verified.snapshot, layout.agent_dir)
        if not verified.dev:
            # A dev bundle has no authenticated graph; owned tarball integrity is all it carries.
            audit_runtime(verified, "agent", layout.agent_dir / "npm")
    except (OSError, ValueError, InstallError):
        return False
    return True


def plan_install(
    layout: Layout,
    verified: Verified,
    *,
    missing_before_lock: frozenset[Path] = frozenset(),
    packages_only: bool = False,
) -> Plan:
    """Compare the live installation with the snapshot and list every change.

    Parameters:
        layout (Layout): installer paths.
        verified (Verified): verified installation input.
        missing_before_lock (frozenset[Path]): absent permanent directories before locking.
        packages_only (bool): plan only the agent package trees; core, link, `settings.json` and
            `subagents.json` are neither read nor planned.

    Returns:
        Plan: additions and overwrites, empty when already installed.

    Raises:
        InstallError: an existing settings file is unreadable, or an original a switch would
            replace is too large or unreadable to hash (checked before staging).
    """
    stack, plan = verified.stack, Plan(packages_only=packages_only)
    prefix = layout.core(stack.core.tag)
    if packages_only:
        plan_packages(layout, verified, plan)
        return finish_plan(layout, plan, missing_before_lock, plan.retire_core)
    if not core_ready(layout, stack) or not runtime_ready(verified, "core", prefix):
        require_restorable_kind(layout, prefix)
        plan.install_core = True
        # A dangling link is still replaced, so it counts as existing state (consent required).
        target = plan.overwrites if prefix.exists(follow_symlinks=False) else plan.creates
        target.append(f"install core '{stack.core.tag}' into '{prefix}'")
    executable = str(prefix / "bin" / "pi")
    if not (layout.link.is_symlink() and str(layout.link.readlink()) == executable):
        plan.link = executable
        if layout.link.exists() or layout.link.is_symlink():
            plan.overwrites.append(
                f"replace '{layout.link}' (now '{describe(layout.link)}') with a link to '{executable}'"
            )
        else:
            plan.creates.append(f"link '{layout.link}' -> '{executable}'")
    plan_packages(layout, verified, plan)
    settings_path = layout.agent_dir / SETTINGS_FILE
    current = read_json(settings_path)
    desired = deep_merge(current, stack.settings) | {
        "packages": package_declarations(stack, verified.sources)
    }
    if desired != current:
        refuse_symlink(settings_path)
        plan.settings = desired
        changed = sorted(key for key in desired if desired.get(key) != current.get(key))
        message = f"set {', '.join(f'`{key}`' for key in changed)} in '{settings_path}'"
        (plan.overwrites if settings_path.exists(follow_symlinks=False) else plan.creates).append(message)
        existing = current.get("packages")
        existing = existing if isinstance(existing, list) else []
        dropped = sorted(set(map(declared_source, existing)) - set(verified.sources))
        if dropped:
            plan.overwrites.append(f"stop loading packages not in the stack: {', '.join(dropped)}")
    subagents_path = layout.agent_dir / SUBAGENTS_FILE
    current_subagents = read_json(subagents_path)
    desired_subagents = deep_merge(current_subagents, package_agents_policy(stack))
    if desired_subagents != current_subagents:
        refuse_symlink(subagents_path)
        plan.subagents = desired_subagents
        message = f"set `packageAgents: false` in '{subagents_path}' so filtered packages stay filtered"
        (plan.overwrites if subagents_path.exists(follow_symlinks=False) else plan.creates).append(message)
    return finish_plan(layout, plan, missing_before_lock, prefix if plan.install_core else None)


def plan_packages(layout: Layout, verified: Verified, plan: Plan) -> None:
    """Plan the agent package trees, the one part both install modes share.

    Parameters:
        layout (Layout): installer paths.
        verified (Verified): verified installation input.
        plan (Plan): receives the package changes; `plan.packages_only` selects the mode.
    """
    state = read_marker(layout.state)
    if state_ready(state, layout, verified, packages_only=plan.packages_only):
        return
    plan.install_packages = True
    # Foreign files (e.g. a chezmoi-managed `.npmrc`) are not carried over: the trees are replaced whole.
    note = " (backed up; foreign files in it are not carried over)" if plan.packages_only else " (backed up)"
    for tree in PACKAGE_TREES:
        if (layout.agent_dir / tree).exists(follow_symlinks=False):
            plan.overwrites.append(f"replace package tree '{layout.agent_dir / tree}'{note}")
    plan.creates.append(f"install {len(verified.sources)} packages in stack order into '{layout.agent_dir}'")
    recorded, mode = state_mode(state), install_mode(plan.packages_only, dev=verified.dev)
    if recorded not in {None, mode}:
        plan.overwrites.append(f"switch install mode '{recorded}' -> '{mode}' in '{layout.state}'")
        if plan.packages_only:
            plan_retire(layout, plan, state)


def plan_retire(layout: Layout, plan: Plan, state: object) -> None:
    """Retire the core prefix and `pi` link a full install recorded, so they cannot shadow the caller's core.

    Only paths the installer itself created are retired: the recorded versioned core prefix and the
    link pointing at it. A link recorded elsewhere (a full install made with `--bin-dir`) cannot be
    journaled by this mode, so the switch is REFUSED until the owner removes it: retiring only the
    core would leave that link dangling, and recording the new mode would orphan the core.
    Everything retired is journaled and backed up like any replaced state, and re-checked at switch
    time (`require_retire_unchanged`).

    Parameters:
        layout (Layout): installer paths.
        plan (Plan): receives the retirements as overwrites.
        state (object): the decoded `installed.json` of the full install being left.

    Raises:
        UnsupportedError: the recorded link lives outside the default link directory and still points
            at the core, or a retirement would cross filesystems (nothing changed).
    """
    fields = state if isinstance(state, dict) else {}
    recorded = Path(str(fields.get("core", "")))
    if recorded.parent != layout.root / "core" or not CORE_TAG.fullmatch(recorded.name):
        return
    launcher = recorded / "bin" / "pi"
    if (
        layout.link.is_symlink()
        and layout.link.resolve().is_relative_to(layout.root / "core")
        and layout.link.readlink() != launcher
    ):
        raise UnsupportedError(
            f"Installer link '{layout.link}' points at a different core; remove it yourself, "
            "then rerun, nothing changed"
        )
    other = Path(str(fields.get("link", layout.link)))
    if other != layout.link and other.is_symlink() and other.readlink() == launcher:
        raise UnsupportedError(
            f"The full install recorded its `pi` link at '{other}' (made with `--bin-dir`), which "
            "`--packages-only` cannot retire. Remove that link yourself, then rerun; "
            "nothing changed and nothing recorded"
        )
    if recorded.exists(follow_symlinks=False):
        require_restorable_kind(layout, recorded)
        try:
            identity = retirement_identity(recorded)
            digest = hash_original(recorded)
        except OSError as error:
            raise InstallError(f"{error}; nothing was changed") from error
        plan.retire_core = recorded
        plan.retire_core_identity = identity
        plan.retire_core_digest = digest
        plan.overwrites.append(f"retire installer core '{recorded}' (backed up): the caller owns core now")
    if layout.link.is_symlink() and layout.link.readlink() == launcher:
        plan.retire_link_target = launcher
        plan.overwrites.append(f"remove installer link '{layout.link}' (backed up): the caller owns `pi` now")
    # The retired entries are renamed into `backups/`: only those paths must share its filesystem.
    renamed = tuple(
        path
        for path, planned in (
            (layout.root / "core", plan.retire_core is not None),
            (layout.bin_dir, plan.retire_link_target is not None),
        )
        if planned
    )
    if renamed:
        require_one_filesystem(layout, packages_only=True, extra=renamed)


def retirement_identity(path: Path) -> tuple[int, int, int, str | None]:
    """Capture a retirement target's device, inode, kind and symlink target without following it."""
    info = path.lstat()
    return (
        info.st_dev,
        info.st_ino,
        stat.S_IFMT(info.st_mode),
        str(path.readlink()) if stat.S_ISLNK(info.st_mode) else None,
    )


def require_retire_unchanged(layout: Layout, plan: Plan) -> None:
    """Re-check, just before the switch journals them, that the planned retirements are still ours.

    Consent and npm staging take minutes: a link or core replaced meanwhile by the caller must
    never be backed up and removed.

    Parameters:
        layout (Layout): installer paths.
        plan (Plan): planned retirements.

    Raises:
        InstallError: a planned core or link changed since planning (nothing applied yet).
    """
    core = plan.retire_core
    if core is not None:
        try:
            unchanged = (
                retirement_identity(core) == plan.retire_core_identity
                and hash_original(core) == plan.retire_core_digest
            )
        except OSError:
            unchanged = False
        if not unchanged:
            raise InstallError(f"Core '{core}' changed since planning; nothing was changed, rerun")
    if plan.retire_link_target is not None and not (
        layout.link.is_symlink() and layout.link.readlink() == plan.retire_link_target
    ):
        raise InstallError(f"Link '{layout.link}' changed since planning; nothing was changed, rerun")


def finish_plan(layout: Layout, plan: Plan, missing_before_lock: frozenset[Path], core: Path | None) -> Plan:
    """Vet every replaced original and declare permanent creations for a nonempty plan.

    Parameters:
        layout (Layout): installer paths.
        plan (Plan): planned changes.
        missing_before_lock (frozenset[Path]): absent permanent directories before locking.
        core (Path | None): core prefix when this plan replaces it.

    Returns:
        Plan: the same plan, with `overwrites` and `creates` completed.

    Raises:
        InstallError: an original cannot be restored or hashed, or the backup store is refused.
    """
    if not plan.empty:
        # Before consent: a kind the journal cannot restore must never be moved into a backup.
        for target in replaced_targets(layout, plan, core):
            require_restorable_kind(layout, target)
            require_hashable_original(target)
            if target.exists(follow_symlinks=False) and not any(
                f"'{target}'" in message for message in plan.overwrites
            ):
                plan.overwrites.append(f"replace '{target}' (backed up)")
        declare_permanent_creates(layout, plan, missing_before_lock)
        require_backup_store(layout)
    return plan


def missing_permanent_directories(layout: Layout) -> frozenset[Path]:
    """Capture absent permanent directories before lock acquisition can create them.

    Parameters:
        layout (Layout): canonical installer paths, including resolved directory symlinks.

    Returns:
        frozenset[Path]: absent directories and ancestors, not the named scratch lock file.

    Raises:
        OSError: filesystem inspection failed.
    """
    directories = (layout.root / "core", layout.backups, layout.agent_dir, layout.bin_dir)
    return frozenset(
        parent
        for path in directories
        for parent in (*path.parents, path)
        if not parent.exists(follow_symlinks=False)
    )


def declare_permanent_creates(layout: Layout, plan: Plan, missing_before_lock: frozenset[Path]) -> None:
    """Declare state and exact parent mkdirs, never authorizing arbitrary descendants.

    Parameters:
        layout (Layout): installer paths.
        plan (Plan): nonempty plan receiving permanent CREATE declarations.
        missing_before_lock (frozenset[Path]): absent directories before any lock mkdir.

    Returns:
        None: absent permanent state and parent paths are added to the public plan.

    Raises:
        OSError: a parent cannot be inspected.
    """
    if not layout.state.exists(follow_symlinks=False):
        plan.creates.append(f"write installed state '{layout.state}'")
    directories = [layout.root, layout.agent_dir, layout.backups]
    if plan.install_core:
        directories.append(layout.root / "core")
    if plan.link is not None:
        directories.append(layout.bin_dir)
    parents = dict.fromkeys(parent for path in directories for parent in (*reversed(path.parents), path))
    for parent in parents:
        if parent in missing_before_lock or not parent.exists(follow_symlinks=False):
            plan.creates.append(f"create directory '{parent}'")


def replaced_targets(layout: Layout, plan: Plan, core: Path | None = None) -> list[Path]:
    """List every existing path a switch for this plan may replace.

    Parameters:
        layout (Layout): installer paths.
        plan (Plan): non-empty plan.
        core (Path | None): core prefix when this plan replaces it.

    Returns:
        list[Path]: targets, the state record always included.
    """
    targets = [layout.agent_dir / tree for tree in PACKAGE_TREES] if plan.install_packages else []
    if plan.settings is not None:
        targets.append(layout.agent_dir / SETTINGS_FILE)
    if plan.subagents is not None:
        targets.append(layout.agent_dir / SUBAGENTS_FILE)
    if plan.link is not None or plan.retire_link_target is not None:
        targets.append(layout.link)
    return [*([core] if core is not None else []), *targets, layout.state]


def hash_original(target: Path) -> str:
    """Hash an original a switch will back up, naming it when it cannot be verified.

    Parameters:
        target (Path): existing original (file, link or tree).

    Returns:
        str: its restore content digest.

    Raises:
        OSError: too large or unreadable to hash; nothing was changed by this check.
    """
    try:
        return RestoreHasher().identity(target).sha256
    except OSError as error:
        reason = str(error).removesuffix("; restore by hand")
        raise OSError(
            f"Original '{target}' is too large or unreadable to verify ({reason}); "
            "shrink or fix it, or move it aside, then rerun"
        ) from error


def require_hashable_original(target: Path) -> None:
    """Refuse at planning time an existing original a switch could not verify and back up.

    Parameters:
        target (Path): path a switch replaces; absent paths pass.

    Raises:
        InstallError: `target` is too large or unreadable to hash; nothing was changed.
    """
    if target.exists(follow_symlinks=False):
        try:
            hash_original(target)
        except OSError as error:
            raise InstallError(f"{error}; nothing was changed") from error


def require_restorable_kind(layout: Layout, target: Path, outcome: str = "nothing changed") -> None:
    """Refuse to replace an entry whose backup the journal validator would not restore.

    Parameters:
        layout (Layout): installer paths.
        target (Path): path a switch replaces.
        outcome (str): what the refusal leaves behind, for the message.

    Raises:
        UnsupportedError: `target` exists as a kind its backup may not hold.
    """
    try:
        _, kinds = journaled_path(layout, target)
    except ValueError as error:
        raise UnsupportedError(f"Cannot safely replace '{target}': {error}; {outcome}") from error
    kind = entry_kind(target)
    if kind is not None and kind not in kinds:
        raise UnsupportedError(
            f"'{target}' is a {kind}; the installer only replaces a {' or '.join(sorted(kinds))} there. "
            f"Move it aside yourself, {outcome}"
        )


def declared_source(package: object) -> str:
    """Return the source of one existing `packages` entry.

    Parameters:
        package (object): a string or `{source: ...}` entry.

    Returns:
        str: the source, or its JSON when malformed.
    """
    if isinstance(package, dict) and isinstance(package.get("source"), str):
        return package["source"]
    return package if isinstance(package, str) else json.dumps(package)


def describe(path: Path) -> str:
    """Describe an existing path for the plan.

    Parameters:
        path (Path): existing file, directory or link.

    Returns:
        str: link target, or the kind of entry.
    """
    if path.is_symlink():
        return f"link to {path.readlink()}"
    return "directory" if path.is_dir() else "file"


def owned_lock_entries(agent_dir: Path) -> dict[str, Any]:
    """Read the npm lockfile of the agent's npm package tree.

    Parameters:
        agent_dir (Path): agent tree.

    Returns:
        dict[str, Any]: lockfile `packages` entries keyed by `node_modules/<name>`; a value need
            not be an object in a malformed lockfile.

    Raises:
        InstallError: the lockfile is missing or malformed.
    """
    lock = agent_dir / "npm" / "package-lock.json"
    packages = read_json(lock).get("packages")
    if not isinstance(packages, dict):
        raise InstallError(f"Npm lockfile `packages` in '{lock}' must be an object")
    return packages


def verify_owned_integrity(snapshot: StackSnapshot | DevSnapshot, agent_dir: Path) -> None:
    """Require every owned package npm installed to carry the integrity the promotion verified.

    For a dev bundle that is the SHA-512 of the bundle tarball it installed from.

    Parameters:
        snapshot (StackSnapshot | DevSnapshot): verified snapshot or dev bundle.
        agent_dir (Path): agent tree holding the installed packages.

    Raises:
        InstallError: an owned package is missing or its integrity differs.
    """
    entries = owned_lock_entries(agent_dir)
    owned_packages = snapshot.owned if isinstance(snapshot, DevSnapshot) else snapshot.gates.owned_packages
    for owned in owned_packages:
        name, version = owned.package.rsplit("@", 1)
        entry = entries.get(f"node_modules/{name}")
        if not isinstance(entry, dict):
            raise InstallError(f"Installed '{name}' lockfile `packages` entry must be an object")
        for key, expected in (("version", version), ("integrity", owned.integrity)):
            if entry.get(key) != expected:
                raise InstallError(
                    f"Installed '{name}' lockfile `{key}` is '{entry.get(key)}'; "
                    f"the promotion verified '{expected}'"
                )


def report_plan(plan: Plan, verified: Verified) -> None:
    """Log the plan and what stays untouched.

    Parameters:
        plan (Plan): planned changes.
        verified (Verified): verified installation input.
    """
    stack = verified.stack
    LOGGER.info(f"Stack {verified.label}: core '{stack.core.tag}', packages in order:")
    for package, source in zip(stack.sources, verified.sources, strict=True):
        filters = (
            ""
            if isinstance(package, str)
            else f" filters {package.model_dump(exclude_unset=True, exclude={'source'})}"
        )
        disabled = " DISABLED (installed, never loaded)" if source in stack.disabled_extensions else ""
        LOGGER.info(f"  {source}{filters}{disabled}")
    for line in plan.creates:
        LOGGER.info(f"CREATE {line}")
    for line in plan.overwrites:
        LOGGER.info(f"OVERWRITE {line}")
    if plan.packages_only:
        retired = " and ".join(
            what
            for what, planned in (
                ("the installer's core prefix", plan.retire_core is not None),
                ("its `pi` link", plan.retire_link_target is not None),
            )
            if planned
        )
        scope = (
            f"RETIRED this run: {retired} (see OVERWRITE above); only"
            if retired
            else "core and the `pi` link are NOT touched, and"
        )
        LOGGER.info(
            f"Packages only: {scope} '{SETTINGS_FILE}' and '{SUBAGENTS_FILE}' are NOT touched. "
            "Write these `packages` declarations into your settings yourself:"
        )
        for declaration in package_declarations(stack, verified.sources):
            LOGGER.info(f"  {json.dumps(declaration)}")
        for source in stack.disabled_extensions:
            LOGGER.info(f"  note: `{source}` is declared with `extensions: []` (installed, never loaded)")
        LOGGER.info(
            "Every run that changes them replaces the `npm` and `git` package trees whole: install your own "
            "extra packages AFTER this installer, and expect each such run to wipe them"
        )
    LOGGER.info(
        "Never touched: auth.json, models.json, sessions, memory and every other file in the agent dir"
    )


def consent(plan: Plan, assume_yes: bool, ask: Callable[[str], str] | None) -> None:
    """Require agreement before any overwrite of existing state.

    Parameters:
        plan (Plan): planned changes.
        assume_yes (bool): `--yes` was passed.
        ask (Callable[[str], str] | None): interactive prompt, `None` when stdin is not a terminal.

    Raises:
        ConsentError: overwrites were planned and not agreed to.
    """
    if not plan.overwrites or assume_yes:
        return
    if ask is None:
        raise ConsentError("The plan overwrites existing state; rerun with `--yes` to agree, nothing changed")
    try:
        answer = ask("Apply these changes? Existing state is backed up first. [y/N] ")
    except EOFError as error:
        raise ConsentError("Declined (end of input), nothing changed") from error
    if answer.strip().lower() not in {"y", "yes"}:
        raise ConsentError("Declined, nothing changed")


class Journal:
    """Durable list of switch-over steps, so an interrupted switch can be restored exactly."""

    def __init__(
        self, layout: Layout, backups: Path, *, anchors: AnchoredStore, packages_only: bool = False
    ) -> None:
        """Start an empty journal.

        Parameters:
            layout (Layout): installer paths.
            backups (Path): directory receiving the replaced state.
            anchors (AnchoredStore): parents the caller holds from switch through commit, so
                every check covers every parent the transaction touched.
            packages_only (bool): the `core` and link parents are anchored if present but never created.
        """
        self.layout = layout
        self.unmanaged = {layout.root / "core", layout.bin_dir} if packages_only else set()
        self.path = layout.journal
        self.backups = backups
        self.steps: list[dict[str, Any]] = []
        self.backup_fd: int | None = None
        self.anchors = anchors

    @contextmanager
    def open_backups(self, *, create: bool = True) -> Iterator[None]:
        """Anchor backup operations to real directories, never a later ancestor lookup.

        Parameters:
            create (bool): create a new run directory; `False` when restoring an existing one.

        Yields:
            None: directory descriptors remain open for the operation.
        """
        self.anchors.check()
        store_fd = self.anchors.directory(self.layout.backups, create=create)
        if create:
            os.mkdir(self.backups.name, mode=0o700, dir_fd=store_fd)
        self.backup_fd = self.anchors.directory(self.backups)
        try:
            # Hold live parents across record/save and every recovery transition. Missing
            # roots in legacy recovery need not be created until a target requires them.
            for parent in self.layout.parents:
                if parent in self.unmanaged:
                    if parent.exists(follow_symlinks=False):
                        self.anchors.directory(parent)
                elif create or parent.exists(follow_symlinks=False):
                    self.anchors.directory(parent, create=create)
            self.anchors.check()
            yield
            self.anchors.check()
        finally:
            self.backup_fd = None

    def save(self, live: Path, backup: Path) -> None:
        """Move an original into the anchored run directory, ignoring replaced ancestor paths.

        Parameters:
            live (Path): original target.
            backup (Path): validated destination within this run's backup directory.
        """
        if self.backup_fd is None:
            raise OSError("Backup directory is not open")
        if not self.steps or self.steps[-1]["target"] != str(live):
            raise OSError(f"No pending journal entry for '{live}'")
        self.anchors.check()
        self.anchors.rename(live, backup)
        self.anchors.check()
        self.steps[-1]["pending"] = False
        self.steps[-1].pop("original_sha256", None)
        self.persist()

    def place(self, source: Path | None, target: Path) -> None:
        """Record the replacement's identity before its rename, preserving its inode.

        Parameters:
            source (Path | None): prepared replacement, or intended absence.
            target (Path): the last recorded switch target.
        """
        if not self.steps or self.steps[-1]["target"] != str(target):
            raise OSError(f"No journal entry for replacement '{target}'")
        self.anchors.check()
        identity = (
            RestoreHasher().identity(source.name, dir_fd=self.anchors.directory(source.parent))
            if source is not None
            else None
        )
        self.steps[-1]["replacement"] = asdict(identity) if identity is not None else None
        self.persist()
        if source is not None:
            # The source subtree is intentionally retired; its parent remains anchored.
            self.anchors.discard(source)
            self.anchors.rename(source, target)
        self.anchors.check()

    def persist(self) -> None:
        """Persist the bounded two-phase journal before continuing the switch.

        Returns:
            None: the private journal is atomically replaced.

        Raises:
            OSError: serialization exceeds the journal bound or persistence failed.
        """
        document = {"backups": str(self.backups), "steps": self.steps}
        text = json.dumps(document, indent=2)
        if len(text.encode()) > MAX_JOURNAL_BYTES:
            raise OSError("Recovery journal exceeds the byte limit; restore by hand")
        write_atomic(
            self.path,
            text,
            mode=JOURNAL_MODE,
            anchors=self.anchors if self.backup_fd is not None else None,
        )

    def record(self, target: Path, name: str) -> Path | None:
        """Durably record a step before it runs.

        Parameters:
            target (Path): path about to be replaced or created.
            name (str): backup name inside the backup directory.

        Returns:
            Path | None: where the existing target will be kept, `None` when it does not exist.

        Raises:
            UnsupportedError: the target changed since planning into a kind a restore would
                refuse; it is not recorded, so the journal stays restorable and the switch
                rolls back the steps before it.
            OSError: an original (file, link or tree) could not be hashed (byte or entry bound, I/O
                error, or a swap to a special file); it is not recorded, so the switch rolls back
                likewise. The message names `target` and does not advise restoring by hand.
        """
        if self.backup_fd is not None and target.parent.exists(follow_symlinks=False):
            self.anchors.directory(target.parent)
        self.anchors.check()
        require_restorable_kind(self.layout, target, "the steps before it are rolled back")
        existed = target.exists() or target.is_symlink()
        backup = self.backups / name if existed else None
        step: dict[str, Any] = {"target": str(target), "backup": str(backup) if backup else None}
        if backup is not None:
            info = target.lstat()
            step |= {"pending": True, "original": list(entry_identity(info))}
            step["original_sha256"] = hash_original(target)
        self.steps.append(step)
        self.persist()
        return backup

    def commit(self) -> None:
        """Mark the switch complete; nothing will be rolled back."""
        self.anchors.directory(self.path.parent)
        self.anchors.check()
        remove(self.path, anchors=self.anchors)
        self.anchors.check()


def write_atomic(
    path: Path, text: str, mode: int | None = None, *, anchors: AnchoredStore | None = None
) -> None:
    """Replace a file atomically, fsyncing the new contents first.

    Parameters:
        path (Path): destination.
        text (str): new contents.
        mode (int | None): permission bits; default keeps the existing file's, or 0o644.
        anchors (AnchoredStore | None): transaction parents, or a new operation-local owner.
    """
    with anchoring(anchors) as held:
        parent = held.directory(path.parent, create=True)
        held.check()
        info = held.info(path)
        keep = mode if mode is not None else (info.st_mode & 0o777 if info is not None else 0o644)
        temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
        descriptor = os.open(
            temporary.name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent
        )
        try:
            with os.fdopen(descriptor, "w") as handle:
                os.fchmod(descriptor, keep)
                handle.write(text)
                handle.flush()
                os.fsync(descriptor)
            held.rename(temporary, path)
            held.check()
        finally:
            held.remove(temporary)


def remove(path: Path, *, anchors: AnchoredStore | None = None) -> None:
    """Remove a file, link or directory if present.

    Parameters:
        path (Path): entry to remove.
        anchors (AnchoredStore | None): transaction parents, or a new operation-local owner.
    """
    with anchoring(anchors) as held:
        held.remove(path)


@dataclass(frozen=True)
class RestoreIdentity:
    """Content identity plus rename-stable corroboration for one original entry."""

    kind: str
    device: int
    inode: int
    mtime_ns: int
    size: int
    sha256: str


@dataclass
class RestoreHasher:
    """Stream a bounded, no-follow content digest of files, symlinks or directory trees."""

    remaining_bytes: int = MAX_RESTORE_BYTES
    remaining_entries: int = MAX_RESTORE_ENTRIES
    manifest: dict[str, RestoreIdentity] | None = None

    def consume(self, count: int) -> None:
        """Charge bytes before hashing them, refusing an oversized restore.

        Parameters:
            count (int): bytes read, including directory names and link targets.
        """
        self.remaining_bytes -= count
        if self.remaining_bytes < 0:
            raise OSError("Restore content exceeds the hashing byte limit; restore by hand")

    def file_digest(self, descriptor: int) -> str:
        """Hash a regular file through its already-open descriptor with bounded reads.

        Parameters:
            descriptor (int): no-follow regular-file descriptor.

        Returns:
            str: lowercase SHA-256 of the file bytes.
        """
        digest = hashlib.sha256()
        while chunk := os.read(descriptor, min(RESTORE_READ_SIZE, self.remaining_bytes + 1)):
            self.consume(len(chunk))
            digest.update(chunk)
        return digest.hexdigest()

    def tree_digest(self, descriptor: int, depth: int, relative: str) -> str:
        """Hash sorted child names, kinds and content digests with length-prefixed framing.

        Parameters:
            descriptor (int): no-follow directory descriptor.
            depth (int): current depth, bounded before descending.
            relative (str): manifest-relative directory name.

        Returns:
            str: recursive SHA-256; symlinks are entries, never traversed.

        Raises:
            OSError: a child changed, has a refused kind, or exceeds a hashing bound.
        """
        names = []
        with os.scandir(descriptor) as entries:
            for entry in entries:
                if self.remaining_entries <= 0:
                    raise OSError("Restore tree exceeds the hashing entry limit; restore by hand")
                # Reserve each child while scanning, bounding names held across recursive levels.
                self.remaining_entries -= 1
                self.consume(len(os.fsencode(entry.name)))
                names.append(entry.name)
        digest = hashlib.sha256()
        for name in sorted(names, key=os.fsencode):
            child = self.identity(
                name,
                dir_fd=descriptor,
                depth=depth + 1,
                relative=f"{relative}/{name}" if relative else name,
            )
            for value in (os.fsencode(name), child.kind.encode(), child.sha256.encode()):
                digest.update(len(value).to_bytes(8, "big"))
                digest.update(value)
        return digest.hexdigest()

    def identity(
        self, path: Path | str, *, dir_fd: int | None = None, depth: int = 0, relative: str = ""
    ) -> RestoreIdentity:
        """Hash one entry without following links and corroborate its opened identity.

        Parameters:
            path (Path | str): live path or backup basename relative to `dir_fd`.
            dir_fd (int | None): anchored parent descriptor, or normal live lookup.
            depth (int): recursive tree depth.
            relative (str): manifest-relative entry name; empty for its root.

        Returns:
            RestoreIdentity: entry kind, device, inode and decisive content hash.

        Raises:
            OSError: refused kind, changed entry or a hashing bound was exceeded.
        """
        if depth > MAX_RESTORE_DEPTH or (depth == 0 and self.remaining_entries <= 0):
            raise OSError("Restore tree exceeds the hashing depth/entry limit; restore by hand")
        if depth == 0:
            self.remaining_entries -= 1
        info = os.stat(path, dir_fd=dir_fd, follow_symlinks=False)
        if stat.S_ISLNK(info.st_mode):
            kind = "symlink"
            target = os.fsencode(os.readlink(path, dir_fd=dir_fd))
            self.consume(len(target))
            digest = hashlib.sha256(target).hexdigest()
        else:
            if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
                raise OSError(f"Restore entry '{path}' is not a file, directory or symlink")
            kind = "file" if stat.S_ISREG(info.st_mode) else "directory"
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY
            descriptor = os.open(path, flags | (os.O_DIRECTORY if kind == "directory" else 0), dir_fd=dir_fd)
            try:
                if os.fstat(descriptor) != info:
                    raise OSError(f"Restore entry '{path}' changed before hashing")
                digest = (
                    self.file_digest(descriptor)
                    if kind == "file"
                    else self.tree_digest(descriptor, depth, relative)
                )
                after = os.fstat(descriptor)
            finally:
                os.close(descriptor)
            # Reading may change atime, but never the identity or the content-change fields.
            if (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns) != (
                info.st_dev,
                info.st_ino,
                info.st_size,
                info.st_mtime_ns,
                info.st_ctime_ns,
            ):
                raise OSError(f"Restore entry '{path}' changed while hashing")
        result = RestoreIdentity(kind, info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size, digest)
        if self.manifest is not None:
            self.manifest[relative] = result
        return result


@dataclass(frozen=True)
class RestoreAside:
    """A journaled sibling holding the displaced live entry until restoration succeeds."""

    path: Path
    identity: RestoreIdentity
    cleaning: bool = False
    manifest: dict[str, RestoreIdentity] | None = None

    def record(self) -> dict[str, Any]:
        """Serialize the sibling path and the content it must still hold.

        Returns:
            dict[str, Any]: validated aside metadata.
        """
        result = {"path": str(self.path), "identity": asdict(self.identity)}
        if self.cleaning:
            result["cleaning"] = True
        if self.manifest is not None:
            result["manifest"] = {name: asdict(identity) for name, identity in self.manifest.items()}
        return result


#: `stat.S_IFMT` values of the entry kinds a journaled target or backup may hold.
ENTRY_FORMATS = {"file": stat.S_IFREG, "directory": stat.S_IFDIR, "symlink": stat.S_IFLNK}

#: Device, inode, ctime and `stat.S_IFMT` file type of one original entry.
type EntryIdentity = tuple[int, int, int, int]


def entry_identity(info: os.stat_result) -> EntryIdentity:
    """Fingerprint an entry so a same-tick replacement that reuses its inode is still a mismatch.

    Parameters:
        info (os.stat_result): `lstat` of the entry.

    Returns:
        EntryIdentity: device, inode, ctime and file type.
    """
    return info.st_dev, info.st_ino, info.st_ctime_ns, stat.S_IFMT(info.st_mode)


@dataclass(frozen=True)
class Step:
    """One validated journal step: a path the switch replaced and where its original is kept."""

    target: Path
    backup: Path | None
    pending: bool = False
    original: EntryIdentity | None = None
    restored: bool = False
    restoring: RestoreIdentity | None = None
    replacement: RestoreIdentity | None = None
    replacement_known: bool = False
    aside: RestoreAside | None = None
    original_sha256: str | None = None

    def untouched(self, live: RestoreIdentity | None) -> bool:
        """Report whether a pending step's live entry is still its never-moved original.

        Device, inode, ctime and type can all repeat when a same-kind entry is recreated within one
        coarse ctime tick, so a recorded content digest must match too. Journals without one (older
        builds) rely on the four fields. For a tree the digest covers sorted names, kinds and
        content hashes, the same one restore verifies.

        Parameters:
            live (RestoreIdentity | None): content identity of the live target, or absence.

        Returns:
            bool: the rename never started.
        """
        if not self.pending or self.original is None or self.live_identity() != self.original:
            return False
        return self.original_sha256 is None or (live is not None and live.sha256 == self.original_sha256)

    def live_identity(self) -> EntryIdentity | None:
        """Return the live entry's device/inode/ctime/file type, or absence, without following links.

        Returns:
            EntryIdentity | None: identity used to validate pending and completed steps.
        """
        info = self.target.lstat() if self.target.exists(follow_symlinks=False) else None
        return entry_identity(info) if info else None

    def record(self) -> dict[str, Any]:
        """Serialize validated progress for the next atomic journal rewrite.

        Returns:
            dict[str, Any]: journal step, including the restored entry's identity when present.
        """
        result: dict[str, Any] = {
            "target": str(self.target),
            "backup": str(self.backup) if self.backup else None,
        }
        if self.original is not None:
            result |= {"pending": self.pending, "original": list(self.original)}
            if self.pending and self.original_sha256 is not None:
                result["original_sha256"] = self.original_sha256
        if self.restored:
            result["restored"] = True
        if self.restoring is not None:
            result["restoring"] = asdict(self.restoring)
        if self.replacement_known:
            result["replacement"] = asdict(self.replacement) if self.replacement is not None else None
        if self.aside is not None:
            result["aside"] = self.aside.record()
        return result


def journaled_paths(layout: Layout) -> dict[Path, tuple[str, frozenset[str]]]:
    """Map every path a switch may replace to its backup name and the entry kinds it may hold.

    Parameters:
        layout (Layout): installer paths.

    Returns:
        dict[Path, tuple[str, frozenset[str]]]: target -> backup name, allowed backup kinds.
    """
    trees = {layout.agent_dir / tree: (tree, frozenset({"directory", "symlink"})) for tree in PACKAGE_TREES}
    files = {layout.agent_dir / name: (name, frozenset({"file"})) for name in (SETTINGS_FILE, SUBAGENTS_FILE)}
    return (
        trees
        | files
        | {
            layout.link: (LINK_BACKUP, frozenset({"file", "symlink"})),
            layout.state: (STATE_FILE, frozenset({"file"})),
        }
    )


def journaled_path(layout: Layout, target: Path) -> tuple[str, frozenset[str]]:
    """Resolve one switch target, including an exact versioned core prefix for offline recovery.

    Parameters:
        layout (Layout): installer paths.
        target (Path): canonical target path.

    Returns:
        tuple[str, frozenset[str]]: backup basename and restorable kinds.

    Raises:
        ValueError: the target is outside the installer layout or its core parent is not real.
    """
    known = journaled_paths(layout).get(target)
    if known is not None:
        return known
    stock_core = not layout.unsupported_platform and STOCK_CORE.fullmatch(target.name)
    if target.parent == layout.root / "core" and (CORE_TAG.fullmatch(target.name) or stock_core):
        if entry_kind(target.parent) not in {None, "directory"}:
            raise ValueError(f"Core parent '{target.parent}' is not a real directory")
        return f"core-{target.name}", frozenset({"directory", "symlink"})
    raise ValueError(f"step target '{target}' is not a path the installer replaces")


def read_journal(path: Path) -> object:
    """Read the journal only if it is a private regular file the current user owns.

    Parameters:
        path (Path): journal file.

    Returns:
        object: decoded JSON.

    Raises:
        ValueError: the journal is a link, not private, foreign-owned, oversized, unreadable
            or cannot be parsed within the interpreter's recursion/memory limits.
    """
    try:
        # Non-blocking: a FIFO in its place must fail the regular-file check, not wait for a writer.
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY)
    except OSError as error:
        raise ValueError(f"cannot open it without following links: {error}") from error
    with os.fdopen(descriptor) as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("it is not a regular file")
        if info.st_uid != os.getuid():
            raise ValueError(f"it is owned by uid '{info.st_uid}', not the current user")
        if info.st_mode & 0o077:
            raise ValueError(f"its mode is '{oct(info.st_mode & 0o777)}', not private")
        try:
            if info.st_size > MAX_JOURNAL_BYTES:
                raise ValueError(f"journal exceeds {MAX_JOURNAL_BYTES} bytes")
            text = handle.read(MAX_JOURNAL_BYTES + 1)
            if len(text.encode("utf-8")) > MAX_JOURNAL_BYTES:
                raise ValueError(f"journal exceeds {MAX_JOURNAL_BYTES} bytes")
            return json.loads(text)
        except (OSError, ValueError, RecursionError, MemoryError) as error:
            raise ValueError(f"it is not readable JSON: {error}") from error


def restoring_identity(raw: dict[str, Any]) -> RestoreIdentity | None:
    """Validate a write-ahead restore identity before it can excuse a consumed backup.

    Parameters:
        raw (dict[str, Any]): journal step with otherwise validated progress metadata.

    Returns:
        RestoreIdentity | None: content and rename-stable identity, or no restore intent.

    Raises:
        ValueError: restore intent is malformed or conflicts with another step state.
    """
    if "restoring" not in raw:
        return None
    if raw["backup"] is None or raw.get("pending", False):
        raise ValueError(f"step for '{raw['target']}' has invalid `restoring` state")
    return content_identity(raw["restoring"])


def content_identity(identity: object) -> RestoreIdentity:
    """Validate the shared original/replacement/aside content identity schema.

    Parameters:
        identity (object): serialized identity.

    Returns:
        RestoreIdentity: strictly validated content identity.

    Raises:
        ValueError: any identity field is missing, malformed or unexpected.
    """
    if (
        not isinstance(identity, dict)
        or set(identity) != {"kind", "device", "inode", "mtime_ns", "size", "sha256"}
        or identity["kind"] not in ("file", "directory", "symlink")
        or any(type(identity[key]) is not int or identity[key] < 0 for key in ("device", "inode", "size"))
        or type(identity["mtime_ns"]) is not int
        or not isinstance(identity["sha256"], str)
        or SHA256_HEX.fullmatch(identity["sha256"]) is None
    ):
        raise ValueError("invalid journal content identity")
    return RestoreIdentity(**identity)


def aside_metadata(value: object, target: Path) -> RestoreAside | None:
    """Accept only a bounded-identity aside directly beside its recorded target.

    Parameters:
        value (object): serialized aside or absence.
        target (Path): validated live target.

    Returns:
        RestoreAside | None: validated sibling and identity.

    Raises:
        ValueError: the aside names an unrelated path or has malformed content metadata.
    """
    if value is None:
        return None
    if (
        not isinstance(value, dict)
        or set(value) - {"cleaning", "manifest"} != {"path", "identity"}
        or type(value.get("cleaning", False)) is not bool
        or not isinstance(value["path"], str)
    ):
        raise ValueError(f"invalid restore aside for '{target}'")
    path = Path(value["path"])
    prefix = f".{target.name}.pi-stack-restore-"
    if (
        str(path) != value["path"]
        or path.parent != target.parent
        or not path.name.startswith(prefix)
        or RESTORE_ASIDE_ID.fullmatch(path.name.removeprefix(prefix)) is None
    ):
        raise ValueError(f"restore aside '{path}' is not a private sibling of '{target}'")
    manifest = cleanup_manifest(value.get("manifest"))
    identity = content_identity(value["identity"])
    if manifest is not None and manifest[""] != identity:
        raise ValueError("Restore aside manifest root does not match its identity")
    return RestoreAside(path, identity, value.get("cleaning", False), manifest)


def cleanup_manifest(value: object) -> dict[str, RestoreIdentity] | None:
    """Validate bounded relative entry identities before permitting interrupted deletion.

    Parameters:
        value (object): serialized cleanup manifest, or absent legacy metadata.

    Returns:
        dict[str, RestoreIdentity] | None: validated entries, including the empty root name.

    Raises:
        ValueError: names, identities or resource bounds are invalid.
    """
    if value is None:
        return None
    if not isinstance(value, dict) or "" not in value or len(value) > MAX_RESTORE_ENTRIES:
        raise ValueError("Invalid restore cleanup manifest")
    result = {}
    budget = 0
    for name, raw in value.items():
        if not isinstance(name, str) or (
            name
            and (
                str(Path(name)) != name
                or Path(name).is_absolute()
                or any(part in {".", ".."} for part in name.split("/"))
                or len(Path(name).parts) > MAX_RESTORE_DEPTH
            )
        ):
            raise ValueError("Invalid restore cleanup manifest path")
        identity = content_identity(raw)
        budget += len(os.fsencode(name)) + (identity.size if identity.kind != "directory" else 0)
        if budget > MAX_RESTORE_BYTES:
            raise ValueError("Restore cleanup manifest exceeds byte limit")
        result[name] = identity
    for name in result:
        if not name:
            continue
        parent = str(Path(name).parent) if Path(name).parent != Path() else ""
        identity = result.get(parent)
        if identity is None or identity.kind != "directory":
            raise ValueError("Restore cleanup manifest has a missing or non-directory parent")
    return result


def legacy_kind(raw: object, backup: Path) -> str | None:
    """Recover the entry kind of a legacy original from `restoring` intent or its backup.

    Parameters:
        raw (object): serialized `restoring` identity, if any.
        backup (Path): where the original is kept.

    Returns:
        str | None: the recorded kind, else the backup's kind, else unknown.
    """
    if isinstance(raw, dict) and raw.get("kind") in ENTRY_FORMATS:
        return raw["kind"]
    return entry_kind(backup)


def pending_identity(
    raw: dict[str, Any], target: Path, kinds: frozenset[str], known: str | None = None
) -> tuple[bool, EntryIdentity | None]:
    """Validate a pending/saved original identity, including the original's file type.

    Older journals record only device/inode/ctime. Their file type defaults to the one kind the
    target can hold; a target that can hold several kinds takes the kind that `restoring` intent or
    the backup proves, and fails closed only while that stays unknown.

    Parameters:
        raw (dict[str, Any]): journal step.
        target (Path): validated target, for diagnostics.
        kinds (frozenset[str]): entry kinds the target may hold.
        known (str | None): kind proven by `restoring` intent or the backup, for legacy identities.

    Returns:
        tuple[bool, EntryIdentity | None]: pending flag and original identity.

    Raises:
        ValueError: pending/original metadata is malformed, or a legacy identity is ambiguous.
    """
    if "pending" not in raw:
        return False, None
    identity = raw["original"]
    if not isinstance(raw["pending"], bool) or not isinstance(identity, list) or len(identity) not in {3, 4}:
        raise ValueError(f"step for '{target}' has invalid pending/original metadata")
    if any(type(value) is not int or value < 0 for value in identity):
        raise ValueError(f"step for '{target}' has invalid original device/inode/ctime/type")
    if raw["backup"] is None:
        raise ValueError(f"step for '{target}' has original metadata without a backup")
    formats = {ENTRY_FORMATS[kind] for kind in kinds}
    if len(identity) == 3 and known in kinds:
        formats = {ENTRY_FORMATS[known]}
    if len(identity) == 3:
        if len(formats) != 1:
            raise ValueError(f"step for '{target}' has a legacy original identity without its file type")
        identity = [*identity, *formats]
    if identity[3] not in formats:
        raise ValueError(f"step for '{target}' has an original file type it cannot hold")
    return raw["pending"], (identity[0], identity[1], identity[2], identity[3])


def original_digest(raw: dict[str, Any], target: Path) -> str | None:
    """Validate the optional content digest recorded beside a pending original's identity.

    Parameters:
        raw (dict[str, Any]): journal step.
        target (Path): validated target, for diagnostics.

    Returns:
        str | None: lowercase SHA-256 of the original, or `None` for journals without one.

    Raises:
        ValueError: the digest is malformed or the step is not pending.
    """
    if "original_sha256" not in raw:
        return None
    digest = raw["original_sha256"]
    if raw.get("pending") is not True or not isinstance(digest, str) or SHA256_HEX.fullmatch(digest) is None:
        raise ValueError(f"step for '{target}' has invalid original digest metadata")
    return digest


def validate_journal(layout: Layout, document: object) -> list[Step]:
    """Check every journal step against the paths a switch can touch, before anything is restored.

    Parameters:
        layout (Layout): installer paths.
        document (object): decoded journal.

    Returns:
        list[Step]: steps in the order they were recorded.

    Raises:
        ValueError: any step names a path outside the layout, a backup outside its directory, an
            unexpected entry kind, or the document is malformed.
    """
    if not isinstance(document, dict) or set(document) != {"backups", "steps"}:
        raise ValueError("it is not a `{backups, steps}` object")
    raw_backups, raw_steps = document["backups"], document["steps"]
    store = layout.backups
    if not isinstance(raw_backups, str) or not isinstance(raw_steps, list):
        raise ValueError("`backups` is not a path or `steps` is not a list")
    backups = Path(raw_backups)
    # Exact strings: `Path` would normalize `a//b` and keep `..`, neither of which a journal holds.
    if str(backups) != raw_backups or backups.parent != store or backups.name in {"", ".", ".."}:
        raise ValueError(f"backup directory '{raw_backups}' is not directly inside '{store}'")
    for directory in (store, backups):
        if not is_real_directory_or_absent(directory):
            raise ValueError(f"'{directory}' is not a real directory")
    if entry_kind(backups) == "directory" and backups.lstat().st_uid != os.getuid():
        raise ValueError(f"'{backups}' is not owned by the current user")
    steps: list[Step] = []
    for raw in raw_steps:
        if not isinstance(raw, dict) or set(raw) - {
            "restoring",
            "replacement",
            "aside",
            "original_sha256",
        } not in (
            {"target", "backup"},
            {"target", "backup", "pending", "original"},
            {"target", "backup", "restored"},
            {"target", "backup", "pending", "original", "restored"},
        ):
            raise ValueError(f"step {raw!r} is not a valid journal step object")
        if not isinstance(raw["target"], str) or str(Path(raw["target"])) != raw["target"]:
            raise ValueError(f"step target '{raw['target']}' is not a canonical path")
        target = Path(raw["target"])
        name, kinds = journaled_path(layout, target)
        if any(step.target == target for step in steps):
            raise ValueError(f"step target '{target}' is recorded twice")
        backup = backups / name
        pending, original = pending_identity(raw, target, kinds, legacy_kind(raw.get("restoring"), backup))
        original_sha256 = original_digest(raw, target)
        restored = raw.get("restored", False)
        if type(restored) is not bool:
            raise ValueError(f"step for '{target}' has invalid restored metadata")
        if restored and raw["backup"] is not None and "original" not in raw:
            raise ValueError(f"restored step for '{target}' has no original identity")
        restoring = restoring_identity(raw)
        replacement = content_identity(raw["replacement"]) if raw.get("replacement") is not None else None
        known = "replacement" in raw
        aside = aside_metadata(raw.get("aside"), target)
        if aside is not None and (restoring is None or raw["backup"] is None):
            raise ValueError(f"step for '{target}' has an aside without restore intent")
        if raw["backup"] is None:
            steps.append(
                Step(target, None, restored=restored, replacement=replacement, replacement_known=known)
            )
            continue
        if raw["backup"] != str(backup):
            raise ValueError(f"backup '{raw['backup']}' for '{target}' is not '{backup}'")
        kind = entry_kind(backup)
        if kind is not None and kind not in kinds:
            raise ValueError(f"backup '{backup}' is a {kind}, expected {' or '.join(sorted(kinds))}")
        steps.append(
            Step(
                target,
                backup,
                pending,
                original,
                restored,
                restoring,
                replacement,
                known,
                aside,
                original_sha256,
            )
        )
    return steps


def load_journal(layout: Layout) -> tuple[Path, list[Step]]:
    """Read and validate the journal of an interrupted switch.

    Parameters:
        layout (Layout): installer paths.

    Returns:
        tuple[Path, list[Step]]: backup directory and validated steps in recorded order.

    Raises:
        RollbackError: the journal is not trusted; nothing was changed.
    """
    try:
        document = read_journal(layout.journal)
        if not isinstance(document, dict):
            raise ValueError("journal is not a JSON object")
        steps = validate_journal(layout, document)
        return Path(document["backups"]), steps
    except (OSError, ValueError, RecursionError, MemoryError) as error:
        raise RollbackError(
            f"Journal '{layout.journal}' is not trusted: {error}; nothing was restored. It only names the "
            "paths of the run that wrote it: if that run used another `--bin-dir` or "
            "`PI_CODING_AGENT_DIR`, rerun with the same ones. Otherwise restore by hand from "
            f"'{layout.backups}'"
        ) from error


def live_content(path: Path) -> RestoreIdentity | None:
    """Read an existing entry's identity, preserving absence as a separate state.

    Parameters:
        path (Path): entry, without following a final symlink.

    Returns:
        RestoreIdentity | None: content identity or absence.
    """
    return RestoreHasher().identity(path) if path.exists(follow_symlinks=False) else None


def changed_live_error(target: Path) -> OSError:
    """Explain how to preserve a post-crash edit before manually retrying recovery.

    Parameters:
        target (Path): live entry recovery refuses to replace.

    Returns:
        OSError: actionable refusal, not an executed command.
    """
    saved = target.with_name(target.name + ".user-saved")
    command = shlex.join(["mv", "-i", "--", str(target), str(saved)])
    return OSError(
        f"Live target '{target}' does not match the original or recorded replacement; nothing changed. "
        f"Preserve it yourself with `{command}`, then retry with `--yes`; journal and backup kept"
    )


def check_aside(step: Step) -> bool:
    """Verify a displaced entry before recovery can rename or delete it.

    Parameters:
        step (Step): validated step.

    Returns:
        bool: whether its recorded aside exists.

    Raises:
        OSError: restored original or remaining aside content cannot be verified.
    """
    if step.aside is None or not step.aside.path.exists(follow_symlinks=False):
        return False
    if step.aside.cleaning:
        if step.restoring is None or live_content(step.target) != step.restoring:
            raise OSError(f"Original target '{step.target}' changed during aside cleanup; restore by hand")
        if step.aside.manifest is None:
            raise OSError(f"Restore aside '{step.aside.path}' has no cleanup manifest; restore by hand")
        remaining: dict[str, RestoreIdentity] = {}
        RestoreHasher(manifest=remaining).identity(step.aside.path)
        for name, identity in remaining.items():
            recorded = step.aside.manifest.get(name)
            if recorded is None or (
                (identity.kind, identity.device, identity.inode)
                != (recorded.kind, recorded.device, recorded.inode)
                or (identity.kind != "directory" and identity != recorded)
            ):
                raise OSError(f"Restore aside '{step.aside.path}' changed during cleanup; restore by hand")
        return True
    if live_content(step.aside.path) != step.aside.identity:
        raise OSError(f"Restore aside '{step.aside.path}' changed; restore by hand")
    return True


def check_restore_step(journal: Journal, step: Step) -> bool:
    """Preflight every live/backup transition before the rollback mutates anything.

    Parameters:
        journal (Journal): anchored backup directory.
        step (Step): validated step.

    Returns:
        bool: the original is already live or its pending save never started.

    Raises:
        OSError: unknown live content, lost backups/asides, or a cross-device restore.
    """
    if step.backup is not None and step.restoring is not None:
        try:
            actual = RestoreHasher().identity(step.backup.name, dir_fd=journal.backup_fd)
        except FileNotFoundError:
            pass
        else:
            if actual != step.restoring:
                raise OSError(f"Backup '{step.backup}' content identity changed; restore by hand")
    aside_exists = check_aside(step)
    if step.restored:
        if step.live_identity() != step.original or (
            step.restoring is not None and live_content(step.target) != step.restoring
        ):
            raise OSError(f"Restored target '{step.target}' changed; {changed_live_error(step.target)}")
        return True
    try:
        live = live_content(step.target)
    except OSError as error:
        raise changed_live_error(step.target) from error
    if step.backup is None:
        if live is not None and live != step.replacement:
            raise changed_live_error(step.target)
        return False
    try:
        info = os.stat(step.backup.name, dir_fd=journal.backup_fd, follow_symlinks=False)
    except FileNotFoundError as error:
        if (step.restoring is not None and live == step.restoring) or step.untouched(live):
            return True
        raise OSError(f"Expected backup '{step.backup}' is missing; restore by hand") from error
    if info.st_dev != step.target.parent.stat().st_dev or (live is not None and live.device != info.st_dev):
        raise OSError(
            f"Backup '{step.backup}' and target '{step.target}' are on different filesystems; nothing changed"
        )
    original = step.restoring or RestoreHasher().identity(step.backup.name, dir_fd=journal.backup_fd)
    if live == original:
        return True
    if live is None:
        if step.aside is not None and not aside_exists:
            raise OSError(f"Restore aside '{step.aside.path}' is missing; restore by hand")
        return False
    if live != step.replacement:
        raise changed_live_error(step.target)
    return False


def finish_aside(journal: Journal, step: Step, index: int) -> None:
    """Remove a verified displaced entry only after its original is safely live.

    Parameters:
        journal (Journal): open journal receiving write-ahead cleanup intent.
        step (Step): step with optional aside metadata.
        index (int): journal position.

    Returns:
        None: a verified aside is removed, or was already absent.

    Raises:
        OSError: the original, aside or manifest cannot be verified or safely persisted.
    """
    if check_aside(step):
        assert step.aside is not None
        if step.restoring is None or live_content(step.target) != step.restoring:
            raise OSError(f"Original target '{step.target}' is not safely restored; aside kept")
        manifest = step.aside.manifest
        if not step.aside.cleaning:
            manifest = {}
            if RestoreHasher(manifest=manifest).identity(step.aside.path) != step.aside.identity:
                raise OSError(f"Restore aside '{step.aside.path}' changed before cleanup; restore by hand")
        cleaning = replace(step, aside=replace(step.aside, cleaning=True, manifest=manifest))
        journal.steps[index] = cleaning.record()
        journal.persist()
        remove(step.aside.path, anchors=journal.anchors)


def rename_restore(journal: Journal, step: Step) -> None:
    """Restore by reversible renames, putting the live entry back if the second rename fails.

    Parameters:
        journal (Journal): open backup directory.
        step (Step): persisted restore/aside intent.
    """
    assert step.backup is not None
    if step.aside is not None and not step.aside.path.exists(follow_symlinks=False):
        journal.anchors.rename(step.target, step.aside.path)
    try:
        journal.anchors.rename(step.backup, step.target)
    except BaseException:
        # If the rename completed before an interrupt, retain the original and its recorded aside.
        if step.aside is not None and not step.target.exists(follow_symlinks=False):
            journal.anchors.rename(step.aside.path, step.target)
        raise


def restore_backup(journal: Journal, step: Step, index: int) -> RestoreIdentity | None:
    """Persist original/replacement/aside identities before reversible restore renames.

    Parameters:
        journal (Journal): open backup directory.
        step (Step): preflighted step.
        index (int): journal position.

    Returns:
        RestoreIdentity | None: restored content identity, or original absence.
    """
    if step.backup is None:
        remove(step.target, anchors=journal.anchors)
        return None
    identity = step.restoring or RestoreHasher().identity(step.backup.name, dir_fd=journal.backup_fd)
    aside = step.aside
    if aside is None and (live := live_content(step.target)) is not None:
        path = step.target.with_name(f".{step.target.name}.pi-stack-restore-{uuid.uuid4().hex}")
        if path.exists(follow_symlinks=False):
            raise OSError(f"Restore aside '{path}' already exists; nothing changed")
        aside = RestoreAside(path, live)
    intent = replace(step, pending=False, restoring=identity, aside=aside)
    journal.steps[index] = intent.record()
    journal.persist()
    # Content checks do not isolate arbitrary same-user leaf edits; parents stay anchored.
    if RestoreHasher().identity(step.backup.name, dir_fd=journal.backup_fd) != identity:
        raise OSError(f"Backup '{step.backup}' content identity changed; restore by hand")
    rename_restore(journal, intent)
    journal.anchors.check()
    finish_aside(journal, intent, index)
    journal.anchors.check()
    return identity


def anchor_existing_parents(layout: Layout, anchors: AnchoredStore) -> None:
    """Hold every existing live parent without creating any.

    Dedicated layout and journal validators own diagnostics for refused leaf kinds, so a parent
    that is not a directory is left for them.

    Parameters:
        layout (Layout): installer paths.
        anchors (AnchoredStore): store receiving the parent descriptors.

    Returns:
        None: each existing directory parent is held.

    Raises:
        OSError: an existing parent cannot be opened without following links.
    """
    for parent in layout.parents:
        if entry_kind(parent) in {None, "directory"}:
            with suppress(FileNotFoundError):
                anchors.directory(parent)


def rollback(layout: Layout, *, anchors: AnchoredStore | None = None) -> list[str]:
    """Restore every journaled step of an interrupted switch, newest first.

    Every step is validated before the first one is restored, so an untrusted journal changes
    nothing.

    Parameters:
        layout (Layout): installer paths.
        anchors (AnchoredStore | None): parents held by the surrounding installer lock.

    Returns:
        list[str]: restored targets.

    Raises:
        RollbackError: the journal is not trusted, or a step could not be restored; the journal is
            kept for another attempt.
    """
    if not layout.journal.exists(follow_symlinks=False):
        return []
    with anchoring(anchors) as held:
        if anchors is None:
            try:
                anchor_existing_parents(layout, held)
            except OSError as error:
                raise RollbackError(
                    f"Could not anchor interrupted install parents: {error}; "
                    f"journal kept at '{layout.journal}'"
                ) from error
        backups, steps = load_journal(layout)
        journal = Journal(layout, backups, anchors=held)
        journal.steps = [step.record() for step in steps]
        restored = []
        not_started: set[Path] = set()
        try:
            held.check()
            # An empty step list durably marks a completed rollback, even if unlink failed.
            if not steps:
                remove(journal.path, anchors=held)
                return []
            with journal.open_backups(create=False):
                # Check the ENTIRE transaction before any rename, deletion or journal rewrite.
                for step in steps:
                    if check_restore_step(journal, step):
                        not_started.add(step.target)
                for index in reversed(range(len(steps))):
                    step = steps[index]
                    journal.anchors.check()
                    if step.restored and step.aside is None:
                        continue
                    content = step.restoring
                    if step.target not in not_started:
                        content = restore_backup(journal, step, index)
                        restored.append(str(step.target))
                    else:
                        # An aside (the only way to reach here after a restore) requires a backup.
                        assert step.backup is not None
                        finish_aside(journal, step, index)
                        content = live_content(step.target)
                    identity = step.live_identity() if step.backup is not None else None
                    journal.steps[index] = replace(
                        step, pending=False, original=identity, restored=True, restoring=content, aside=None
                    ).record()
                    journal.persist()
                journal.steps = []
                journal.persist()
                remove(journal.path, anchors=journal.anchors)
        except OSError as error:
            raise RollbackError(
                f"Could not restore an interrupted install: {error}; journal kept at '{layout.journal}'"
            ) from error
        return restored


def audit_runtime(verified: Verified, kind: str, root: Path) -> None:
    """Audit existing/staged runtime bytes against the authenticated archives.

    Parameters:
        verified (Verified): authenticated graph and archive inventory.
        kind (str): core or agent root.
        root (Path): installed/staged prefix.

    Returns:
        None: all installed archive bytes and inventory match.

    Raises:
        VerificationError: graph evidence is absent.
        OSError | ValueError: runtime inventory, installed files or bytes differ.
    """
    graph = selected_graphs(require_runtime(verified).runtime)[kind]
    audit_install(graph, root, verified.archives[kind])


def runtime_ready(verified: Verified, kind: str, root: Path) -> bool:
    """Require actual installed bytes, not an installer marker or lock metadata alone.

    Parameters:
        verified (Verified): authenticated graph and archive inventory.
        kind (str): core or agent root.
        root (Path): installed prefix.

    Returns:
        bool: whether launcher shape and installed bytes match.

    Raises:
        VerificationError: complete runtime evidence is absent.
    """
    try:
        if kind == "core":
            launcher = root / "bin" / "pi"
            if not launcher.is_symlink() or str(launcher.readlink()) != "../node_modules/.bin/pi":
                return False
        audit_runtime(verified, kind, root)
    except (OSError, ValueError):
        return False
    return True


def install_core(
    verified: Verified, prefix: Path, staging: Path, npm: str, *, anchors: AnchoredStore
) -> Path:
    """Install the authenticated core graph without global resolution or package execution.

    The prefix is anchored when it is created and checked after replay, so a substituted prefix
    never receives the launcher. npm itself writes by pathname; see `docs/install.md`.

    Parameters:
        verified (Verified): authenticated graph and archive inventory.
        prefix (Path): empty core destination.
        staging (Path): private transaction scratch.
        npm (str): absolute preflight-selected native npm executable.
        anchors (AnchoredStore): transaction parents, extended with the new prefix.

    Returns:
        Path: staged core launcher.

    Raises:
        OSError | ValueError: offline replay, archive audit or launcher creation fails, or the
            prefix changed identity.
        VerificationError: complete runtime evidence is absent.
    """
    graph = selected_graphs(require_runtime(verified).runtime)["core"]
    prefix_fd = anchors.directory(prefix, create=True)
    install_graph(
        graph, prefix, staging / "core-npm", npm, verified.archives["core"], checkpoint=anchors.check
    )
    anchors.check()
    binary = prefix / "bin" / "pi"
    os.mkdir(binary.parent.name, dir_fd=prefix_fd)
    os.symlink("../node_modules/.bin/pi", binary.name, dir_fd=anchors.directory(binary.parent))
    anchors.check()
    return binary


def install_packages(verified: Verified, npm: str, staging: Path, *, anchors: AnchoredStore) -> Path:
    """Replay the complete authenticated agent graph offline; never execute `pi install`.

    The agent tree and its npm prefix are anchored when created. Their identity is checked after
    replay and immediately before each in-process pathname read (`audit_install`,
    `installed_identities`, `verify_owned_integrity`) and after the last one, so a substitution
    present at any check is refused rather than adopted. See KNOWN WINDOW in `docs/install.md`.

    Parameters:
        verified (Verified): authenticated graph and archive inventory.
        npm (str): absolute preflight-selected native npm executable.
        staging (Path): private transaction scratch.
        anchors (AnchoredStore): transaction parents, extended with the new agent tree.

    Returns:
        Path: staged agent tree, with scripts disabled for every package.

    Raises:
        InstallError: installed identities disagree with the selected stack.
        OSError | ValueError: offline replay or actual-byte verification fails, or the agent tree
            changed identity.
        VerificationError: complete runtime evidence is absent.
    """
    agent = staging / "agent"
    if isinstance(verified.snapshot, DevSnapshot):
        return install_dev_packages(verified, verified.snapshot, npm, staging, anchors=anchors)
    graph = selected_graphs(require_runtime(verified).runtime)["agent"]
    for source in verified.sources:
        LOGGER.info(f"Stage authenticated package '{source}' (scripts disabled)")
    anchors.directory(agent / "npm", create=True)
    try:
        install_graph(
            graph,
            agent / "npm",
            staging / "agent-npm",
            npm,
            verified.archives["agent"],
            checkpoint=anchors.check,
        )
    except (OSError, ValueError) as error:
        failure = detached_exception(InstallError(f"Authenticated package staging failed: {error}"), error)
    else:
        failure = None
    if failure is not None:
        raise failure from failure.__cause__
    anchors.check()
    try:
        installed_identities(verified.stack, verified.sources, agent)
    except (OSError, ValueError) as error:
        raise InstallError(f"Staged packages do not match the snapshot: {error}") from error
    anchors.check()
    verify_owned_integrity(verified.snapshot, agent)
    anchors.check()
    return agent


def install_dev_packages(
    verified: Verified, snapshot: DevSnapshot, npm: str, staging: Path, *, anchors: AnchoredStore
) -> Path:
    """Install a dev bundle's stack with native npm: owned packages from its tarballs, the rest online.

    Third-party sources resolve from the public registry at their exact stack versions, with
    scripts disabled and private npm config, so the result is NOT a reproduction of any
    promoted runtime graph. Every owned package npm installed must carry its tarball's SHA-512.

    Parameters:
        verified (Verified): the dev bundle input, with owned sources at their tarball versions.
        snapshot (DevSnapshot): `verified.snapshot`, already narrowed.
        npm (str): absolute preflight-selected native npm executable.
        staging (Path): private transaction scratch.
        anchors (AnchoredStore): transaction parents, extended with the new agent tree.

    Returns:
        Path: staged agent tree.

    Raises:
        InstallError: npm failed, or installed identities or owned integrity disagree.
    """
    agent = staging / "agent"
    manifest = root_manifest(verified.stack, "agent")
    local = {name: f"file:{path}" for name, path in snapshot.tarballs.items()}
    manifest["dependencies"] |= {
        name: spec for name, spec in local.items() if name in manifest["dependencies"]
    }
    manifest["overrides"] = manifest.get("overrides", {}) | local
    for source in verified.sources:
        LOGGER.info(f"Stage DEV package '{source}' (scripts disabled, UNATTESTED)")
    anchors.directory(agent / "npm", create=True)
    try:
        write_atomic(agent / "npm" / "package.json", json.dumps(manifest), anchors=anchors)
        run_npm(
            npm,
            ["install", "--ignore-scripts", "--include=optional", "--include=peer"],
            agent / "npm",
            npm_env(staging / "agent-npm"),
        )
    except (OSError, RuntimeLockError) as error:
        failure = detached_exception(InstallError(f"Dev package staging failed: {error}"), error)
    else:
        failure = None
    if failure is not None:
        raise failure from failure.__cause__
    anchors.check()
    try:
        installed_identities(verified.stack, verified.sources, agent)
    except (OSError, ValueError) as error:
        raise InstallError(f"Staged packages do not match the dev bundle: {error}") from error
    verify_owned_integrity(snapshot, agent)
    anchors.check()
    return agent


def stage(
    layout: Layout,
    verified: Verified,
    plan: Plan,
    staging: Path,
    *,
    tools: Mapping[str, str] | None = None,
    anchors: AnchoredStore | None = None,
) -> Path | None:
    """Install the core and packages outside the live tree.

    Parameters:
        layout (Layout): installer paths.
        verified (Verified): verified installation input.
        plan (Plan): planned changes.
        staging (Path): private staging directory.
        tools (Mapping[str, str] | None): preflight-selected absolute dispatcher paths.
        anchors (AnchoredStore | None): shared source-parent descriptors retained through switch.

    Returns:
        Path | None: the staged agent tree, `None` when packages are already installed.

    Raises:
        InstallError: the core or a package failed to install or verify.
    """
    with anchoring(anchors) as held:
        held.directory(staging, create=True)
        held.check()
        stack = verified.stack
        if plan.install_core:
            staged_core = staging / "core"
            try:
                # Bound to the snapshot's digests, not a re-read `SHA256SUMS`: the bytes installed
                # are the bytes `verify_release` accepted.
                install_core(verified, staged_core, staging, (tools or {}).get("npm", "npm"), anchors=held)
            except (OSError, ValueError, RuntimeError) as error:
                failure = detached_exception(
                    InstallError(f"Core '{stack.core.tag}' installation failed: {error}"), error
                )
            else:
                failure = None
            if failure is not None:
                raise failure from failure.__cause__
            # Cleanup and the marker share the transaction's original staging/core parent.
            # Journal.place retires this subtree's descriptors before its intentional move.
            for leftover in ("fetch-home", "npm-cache", "release-resources"):
                remove(staged_core / leftover, anchors=held)
            write_atomic(
                staged_core / CORE_MARKER,
                json.dumps(stack.core.model_dump(mode="json"), indent=2),
                anchors=held,
            )
            held.check()
        if not plan.install_packages:
            return None
        held.check()
        return install_packages(verified, (tools or {}).get("npm", "npm"), staging, anchors=held)


def switch(
    layout: Layout,
    verified: Verified,
    plan: Plan,
    staged_agent: Path | None,
    journal: Journal,
    *,
    staged_core: Path | None = None,
    after_switch_step: Callable[[str], None] | None = None,
) -> None:
    """Move staged state into place, journaling every replacement first.

    Parameters:
        layout (Layout): installer paths.
        verified (Verified): verified installation input.
        plan (Plan): planned changes.
        staged_agent (Path | None): staged agent tree, when packages changed.
        journal (Journal): durable step record.
        staged_core (Path | None): verified private core prefix, when the core changed.
        after_switch_step (Callable[[str], None] | None): caller-controlled process interruption
            checkpoint after a package tree or state is journaled and placed. Not exposed by the CLI.
    """
    with journal.open_backups():
        switch_anchored(
            layout,
            verified,
            plan,
            staged_agent,
            journal,
            staged_core=staged_core,
            after_switch_step=after_switch_step,
        )


def switch_anchored(
    layout: Layout,
    verified: Verified,
    plan: Plan,
    staged_agent: Path | None,
    journal: Journal,
    *,
    staged_core: Path | None,
    after_switch_step: Callable[[str], None] | None,
) -> None:
    """Switch targets while `journal` holds the backup directory descriptors open.

    Parameters:
        layout (Layout): installer paths.
        verified (Verified): verified input.
        plan (Plan): desired changes.
        staged_agent (Path | None): staged packages.
        journal (Journal): journal with an open backup directory.
        staged_core (Path | None): staged core prefix.
        after_switch_step (Callable[[str], None] | None): optional post-placement checkpoint.
    """
    state: dict[str, str] = {
        "source_sha": verified.snapshot.source_sha,
        "stack_sha256": verified.snapshot.stack_sha256,
        "agent_dir": str(layout.agent_dir),
        "installed_at": datetime.now(UTC).isoformat(timespec="seconds"),
    }
    if plan.packages_only:
        state["mode"] = install_mode(True, dev=verified.dev)
    else:
        state |= {"core": str(layout.core(verified.stack.core.tag)), "link": str(layout.link)}
    _switch_placement(
        layout,
        plan,
        staged_agent,
        journal,
        core_name=verified.stack.core.tag,
        state=state,
        staged_core=staged_core,
        after_switch_step=after_switch_step,
    )


def _switch_placement(
    layout: Layout,
    plan: Plan,
    staged_agent: Path | None,
    journal: Journal,
    *,
    core_name: str,
    state: dict[str, str],
    staged_core: Path | None,
    after_switch_step: Callable[[str], None] | None,
) -> None:
    """Place a selected core, packages and state with the existing journal.

    Parameters:
        layout (Layout): installer paths.
        plan (Plan): desired settings, links and retirements.
        staged_agent (Path | None): staged agent tree.
        journal (Journal): journal with an open backup directory.
        core_name (str): validated core directory name.
        state (dict[str, str]): exact installation state to write last.
        staged_core (Path | None): staged core tree.
        after_switch_step (Callable[[str], None] | None): optional interruption checkpoint.

    Raises:
        OSError | ValueError: a path or journal operation fails.
    """
    journal.anchors.directory(layout.agent_dir, create=True)
    if staged_core is not None:
        prefix = layout.core(core_name)
        backup = journal.record(prefix, f"core-{core_name}")
        if backup is not None:
            journal.save(prefix, backup)
        journal.anchors.directory(prefix.parent, create=True)
        journal.place(staged_core, prefix)
    require_retire_unchanged(layout, plan)
    if plan.retire_core is not None:
        retire_path(journal, plan.retire_core, f"core-{plan.retire_core.name}")
    if plan.retire_link_target is not None:
        retire_path(journal, layout.link, LINK_BACKUP)
    if staged_agent is not None:
        # Every existing tree is replaced, as planned, even when the stack stages none of it: a
        # leftover `git` tree is backed up rather than kept beside packages it no longer declares.
        for tree in PACKAGE_TREES:
            staged, live = staged_agent / tree, layout.agent_dir / tree
            if not (staged.exists() or live.exists() or live.is_symlink()):
                continue
            backup = journal.record(live, tree)
            if backup is not None:
                journal.save(live, backup)
            journal.place(staged if staged.exists() else None, live)
            if after_switch_step is not None:
                after_switch_step(f"package:{tree}")
    for name, desired in ((SETTINGS_FILE, plan.settings), (SUBAGENTS_FILE, plan.subagents)):
        if desired is not None:
            replace_file(journal, layout.agent_dir / name, name, json.dumps(desired, indent=2) + "\n")
    if plan.link is not None:
        journal.anchors.directory(layout.bin_dir, create=True)
        backup = journal.record(layout.link, LINK_BACKUP)
        if backup is not None:
            journal.save(layout.link, backup)
        temporary = layout.link.with_name(f".pi.{uuid.uuid4().hex}.replacement")
        try:
            os.symlink(plan.link, temporary.name, dir_fd=journal.anchors.directory(temporary.parent))
            journal.place(temporary, layout.link)
        finally:
            remove(temporary, anchors=journal.anchors)
    replace_file(journal, layout.state, STATE_FILE, json.dumps(state, indent=2) + "\n")
    if after_switch_step is not None:
        after_switch_step("state")


def retire_path(journal: Journal, target: Path, name: str) -> None:
    """Journal, back up, then remove one installer-created path.

    Parameters:
        journal (Journal): durable step record.
        target (Path): live path to retire.
        name (str): backup name.
    """
    backup = journal.record(target, name)
    if backup is not None:
        journal.save(target, backup)
    journal.place(None, target)


def replace_file(journal: Journal, live: Path, name: str, text: str) -> None:
    """Journal, back up, then atomically replace one file.

    Parameters:
        journal (Journal): durable step record.
        live (Path): file to replace.
        name (str): backup name.
        text (str): new contents.
    """
    backup = journal.record(live, name)
    mode = live.stat().st_mode & 0o777 if backup is not None else None
    if backup is not None:
        journal.save(live, backup)
    temporary = live.with_name(f".{live.name}.{uuid.uuid4().hex}.replacement")
    try:
        write_atomic(temporary, text, mode=mode, anchors=journal.anchors)
        journal.place(temporary, live)
    finally:
        remove(temporary, anchors=journal.anchors)


def apply(
    layout: Layout,
    verified: Verified,
    plan: Plan,
    *,
    tools: Mapping[str, str] | None = None,
    anchors: AnchoredStore | None = None,
) -> tuple[Path, str | None]:
    """Stage, switch under a journal and run the post-check; any failure restores the previous state.

    The installed `pi --version` runs before the journal commits, so an install that does not
    run is rolled back instead of being left in place and reported as healthy on the next run.

    Parameters:
        layout (Layout): installer paths.
        verified (Verified): verified installation input.
        plan (Plan): planned changes.
        tools (Mapping[str, str] | None): preflight-selected absolute dispatcher paths.
        anchors (AnchoredStore | None): parents held by the surrounding installer lock.

    Returns:
        tuple[Path, str | None]: backup directory holding everything that was replaced, and the
            installed `pi --version` output (`None` in packages-only mode, which installs no link).

    Raises:
        UnsupportedError: the backup store turned into a link while staging (nothing changed).
        InstallError: staging failed (nothing changed), or the switch or post-check failed
            (previous state restored).
        RollbackError: the switch failed and could not be fully restored.
    """
    with anchoring(anchors) as held:
        for parent in layout.parents:
            # Do not create permanent directories during staging: a refused package must leave
            # a fresh home fresh. Pin each existing chain, then create missing tails at switch time.
            with suppress(FileNotFoundError):
                held.directory(parent)
        held.check()
        staging = layout.root / "staging" / uuid.uuid4().hex
        stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        backups = layout.backups / f"{stamp}-{verified.snapshot.source_sha[:12]}-{uuid.uuid4().hex[:6]}"
        os.mkdir(staging.name, dir_fd=held.directory(staging.parent, create=True))
        try:
            failure: InstallError | None = None
            try:
                staged_agent = stage(layout, verified, plan, staging, tools=tools, anchors=held)
                # Staging is slow: check the store again just before the first journaled step.
                require_backup_store(layout)
                held.check()
            except (OSError, ValueError, RuntimeError) as error:
                # Staging runs npm children; never chain their raw errors. Only the private
                # installer root and this run's staging directory exist yet.
                failure = detached_exception(
                    InstallError(f"Staging failed; the live install was not changed: {error}"), error
                )
            if failure is not None:
                raise failure from failure.__cause__
            journal = Journal(layout, backups, anchors=held, packages_only=plan.packages_only)
            try:
                switch(
                    layout,
                    verified,
                    plan,
                    staged_agent,
                    journal,
                    staged_core=staging / "core" if plan.install_core else None,
                )
                # Packages-only has no installed link to run; the caller-owned `pi` passed preflight.
                version = (
                    None
                    if plan.packages_only
                    else checked_version(
                        layout, None if plan.install_core else layout.core(verified.stack.core.tag)
                    )
                )
            except BaseException as error:
                restored = rollback(layout, anchors=held)
                failure = detached_exception(
                    InstallError(
                        f"Switch failed and was rolled back ({len(restored)} steps restored): {error}"
                    ),
                    error,
                )
            if failure is not None:
                raise failure from failure.__cause__
            journal.commit()
        except BaseException as error:
            # A cleanup failure must never replace the error that explains the run.
            try:
                remove(staging, anchors=held)
            except OSError as cleanup:
                error.add_note(f"Staging directory '{staging}' was not removed: {cleanup}")
            raise
        remove(staging, anchors=held)
        if backups.exists() and not any(backups.iterdir()):
            os.rmdir(backups.name, dir_fd=held.directory(backups.parent))
            held.discard(backups)
        return backups, version


def post_check(layout: Layout) -> str:
    """Run the installed `pi --version` through the new link.

    Parameters:
        layout (Layout): installer paths.

    Returns:
        str: version output.

    Raises:
        InstallError: the installed executable does not run.
    """
    return run_pi_version(str(layout.link), layout, "Installed")


def run_pi_version(executable: str, layout: Layout, label: str) -> str:
    """Run `<executable> --version` offline against the installer-resolved agent directory.

    Only stdout is the version: a runtime warning on stderr must not change it. Stderr is kept
    for the failure excerpt.

    Parameters:
        executable (str): `pi` path.
        layout (Layout): installer paths.
        label (str): failure prefix, e.g. `Installed`.

    Returns:
        str: redacted, stripped stdout.

    Raises:
        InstallError: the executable does not run.
    """
    try:
        output = subprocess.run(
            [executable, "--version"],
            text=True,
            capture_output=True,
            check=True,
            timeout=VERSION_TIMEOUT,
            env=child_environment(
                os.environ,
                overrides={
                    "PI_CODING_AGENT_DIR": str(layout.agent_dir),
                    "PI_SKIP_VERSION_CHECK": "1",
                    "PI_OFFLINE": "1",
                },
            ),
        ).stdout
        return redact_diagnostic(output.strip())
    except (OSError, subprocess.SubprocessError) as error:
        stderr = error.stderr if isinstance(error, subprocess.CalledProcessError) else None
        excerpt = f": {stderr.strip()[-500:]}" if stderr and stderr.strip() else ""
        failure = detached_exception(
            InstallError(f"{label} '{executable}' does not run: {error}{excerpt}"), error
        )
    raise failure from failure.__cause__


def checked_version(layout: Layout, kept_core: Path | None) -> str:
    """Run `post_check`, naming a kept core prefix as the manual fix when it fails.

    A core prefix whose marker matches the snapshot is never reinstalled, so a damaged one fails
    every rerun until it is removed.

    Parameters:
        layout (Layout): installer paths.
        kept_core (Path | None): core prefix this run did not reinstall, `None` when it did.

    Returns:
        str: version output.

    Raises:
        InstallError: the installed executable does not run.
    """
    try:
        return post_check(layout)
    except InstallError as error:
        message = (
            str(error)
            if kept_core is None
            else (
                f"{error}. Core '{kept_core}' was kept because its marker matches the snapshot; if it is "
                "damaged, remove it and rerun to reinstall it"
            )
        )
        failure = detached_exception(InstallError(message), error)
    raise failure from failure.__cause__


def refuse_foreign_journal(layout: Layout) -> None:
    """Refuse a pending journal of the other platform namespace, without reading it.

    Parameters:
        layout (Layout): installer paths of this run's namespace.

    Raises:
        UnsupportedError: the other namespace has a pending journal.
    """
    if layout.foreign_journal.exists(follow_symlinks=False):
        raise UnsupportedError(FOREIGN_JOURNAL.format(journal=layout.foreign_journal))


@contextmanager
def locked(layout: Layout, *, anchors: AnchoredStore | None = None) -> Iterator[AnchoredStore]:
    """Hold the installer lock, creating the installer root if needed.

    Parameters:
        layout (Layout): installer paths.
        anchors (AnchoredStore | None): parent descriptors held through lock release.

    Yields:
        AnchoredStore: parent descriptors retained until the lock is released.

    Raises:
        InstallError: another installer holds the lock.
        UnsupportedError: the lock is not an owned regular file, or is writable by others, or the
            other platform namespace has a pending journal (`Layout.foreign_journal`).
    """
    if fcntl is None:
        raise UnsupportedError(
            f"platform '{platform.system()}/{platform.machine()}' is not supported: "
            "Unix file locking is unavailable, nothing changed"
        )
    with anchoring(anchors) as held:
        try:
            root_fd = held.directory(layout.root, create=True)
            anchor_existing_parents(layout, held)
            held.check()
        except OSError as error:
            raise UnsupportedError(
                f"Cannot create installer root '{layout.root}'; nothing changed: {error}"
            ) from error
        path = layout.root / "lock"
        kind = entry_kind(path)
        if kind not in {None, "file"}:
            raise UnsupportedError(f"Lock '{path}' is a {kind}; move it aside yourself, nothing changed")
        try:
            descriptor = os.open(
                path.name,
                os.O_RDWR | os.O_CREAT | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_NOCTTY,
                0o600,
                dir_fd=root_fd,
            )
        except OSError as error:
            raise UnsupportedError(f"Cannot safely open lock '{path}'; nothing changed: {error}") from error
        with os.fdopen(descriptor, "rb", buffering=0) as lock:
            info = os.fstat(lock.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
                raise UnsupportedError(
                    f"Lock '{path}' must be a regular file you own, not writable by others; nothing changed"
                )
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise InstallError(f"Another installer holds '{path}'") from error
            refuse_foreign_journal(layout)
            yield held
            try:
                held.check()
            except OSError as error:
                failure = detached_exception(
                    InstallError(f"Install directory changed while locked: {error}"), error
                )
            else:
                return
            raise failure from failure.__cause__


def recover(
    layout: Layout,
    assume_yes: bool,
    ask: Callable[[str], str] | None,
    *,
    anchors: AnchoredStore | None = None,
) -> None:
    """Restore an interrupted switch, with consent, before anything else runs.

    Parameters:
        layout (Layout): installer paths, with the lock held.
        assume_yes (bool): `--yes` was passed.
        ask (Callable[[str], str] | None): interactive prompt, `None` without a terminal.
        anchors (AnchoredStore | None): parents held by the surrounding installer lock.

    Raises:
        ConsentError: the restore was not agreed to.
        RollbackError: the journal is not trusted (nothing changed) or a step could not be restored.
    """
    if not layout.journal.exists(follow_symlinks=False):
        return
    report_pending(layout, restoring=True)
    consent(Plan(overwrites=["restore the state replaced by the interrupted install"]), assume_yes, ask)
    LOGGER.info(f"Restored {', '.join(rollback(layout, anchors=anchors)) or 'nothing'}")


def report_pending(layout: Layout, restoring: bool) -> None:
    """Log the steps an interrupted switch left in its journal, newest first.

    An install plan computed now would describe a half-switched tree, so none is shown until the
    restore has run.

    Parameters:
        layout (Layout): installer paths.
        restoring (bool): this run restores now; `False` for `--plan`, which only reports.

    Raises:
        RollbackError: the journal is not trusted, so reporting and recovery both fail closed.
    """
    when = (
        "This run restores them (with consent)"
        if restoring
        else "The next run without `--plan` restores them (with consent)"
    )
    LOGGER.warning(
        f"PENDING: a previous install was interrupted; '{layout.journal}' lists its steps. {when} "
        "before planning anything"
    )
    _, steps = load_journal(layout)
    for step in reversed(steps):
        if step.restored:
            continue
        source = f"from '{step.backup}'" if step.backup else "by removing it (it was new)"
        LOGGER.info(f"RESTORE '{step.target}' {source}")


@dataclass(frozen=True)
class Options:
    """Parsed command-line options."""

    source_sha: str | None
    assume_yes: bool
    plan_only: bool
    bin_dir: Path | None
    packages_only: bool = False
    dev_bundle: Path | None = None


def run(opts: Options, env: Mapping[str, str], ask: Callable[[str], str] | None) -> ExitCode:
    """Install one promoted stack.

    Parameters:
        opts (Options): parsed options.
        env (Mapping[str, str]): process environment.
        ask (Callable[[str], str] | None): interactive prompt, `None` without a terminal.

    Returns:
        ExitCode: `OK` when installed or already up to date.

    Raises:
        InstallError: any refused or failed step, typed by outcome.
    """
    unsupported_platform = require_unix_runtime(packages_only=opts.packages_only)
    if opts.source_sha is not None and SHA_PATTERN.fullmatch(opts.source_sha) is None:
        raise UnsupportedError(f"Stack SHA must be 40 lowercase hex characters, got '{opts.source_sha}'")
    layout = Layout.from_env(env, Path.home(), opts.bin_dir, unsupported_platform=unsupported_platform)
    missing_before_lock = missing_permanent_directories(layout)
    # On a platform a full install refuses, hold the shared lock for the WHOLE run: `locked` refuses a
    # pending full-install journal before any tool, network or `pi` check, and none can start meanwhile.
    with locked(layout) if unsupported_platform else nullcontext() as held:
        if held is None:
            # Unlocked supported runs, `--plan` included, never preview a tree the other namespace
            # half-switched; `locked` repeats this check before any transaction.
            refuse_foreign_journal(layout)
        if layout.journal.exists(follow_symlinks=False):
            if opts.plan_only:
                report_pending(layout, restoring=False)
                return ExitCode.OK
            # Restoring needs only the journal and its backups: no network, no tools, no snapshot.
            with transaction(layout, held) as anchors:
                recover(layout, opts.assume_yes, ask, anchors=anchors)
        extra = (
            {"which": partial(which_skipping_installer_link, layout), "packages_only": True}
            if opts.packages_only
            else {}
        )
        tools = preflight(platform.system(), platform.machine(), **extra)
        with pinned_child_path(tools["node"]):
            return run_preflighted(
                opts, env, ask, layout, tools, missing_before_lock=missing_before_lock, held=held
            )


def transaction(layout: Layout, held: AnchoredStore | None) -> AbstractContextManager[AnchoredStore]:
    """Return the installer lock for one transaction, reusing the lock a run holds throughout.

    Parameters:
        layout (Layout): installer paths.
        held (AnchoredStore | None): parents of the run-long lock, `None` when the run holds none.

    Returns:
        AbstractContextManager[AnchoredStore]: the held parents, or a fresh `locked` scope.
    """
    return nullcontext(held) if held is not None else locked(layout)


def run_preflighted(
    opts: Options,
    env: Mapping[str, str],
    ask: Callable[[str], str] | None,
    layout: Layout,
    tools: Mapping[str, str],
    *,
    missing_before_lock: frozenset[Path],
    held: AnchoredStore | None = None,
) -> ExitCode:
    """Verify and install using the preflight-frozen child executable environment.

    Parameters:
        opts (Options): requested operation.
        env (Mapping[str, str]): original layout/search environment.
        ask (Callable[[str], str] | None): consent prompt.
        layout (Layout): admitted installation paths.
        tools (Mapping[str, str]): absolute preflight-selected executables.
        missing_before_lock (frozenset[Path]): absent permanent directories before any lock.
        held (AnchoredStore | None): parents of the run-long lock, if the run holds one.

    Returns:
        ExitCode: successful install or unchanged plan.

    Raises:
        InstallError: verification, consent, staging or recovery failed.
    """
    require_one_filesystem(layout, packages_only=opts.packages_only)
    with tempfile.TemporaryDirectory(prefix="pi-stack-verify-") as temporary:
        workdir = Path(temporary)
        if opts.dev_bundle is not None and opts.packages_only and opts.source_sha is None:
            verified = verify_dev_bundle(opts.dev_bundle)
        elif opts.dev_bundle is None and opts.source_sha is not None:
            verified = verify_release(
                verify_snapshot(opts.source_sha, workdir, gh_bin=tools.get("gh")),
                tools["node"],
                workdir,
                gh_bin=tools.get("gh"),
            )
        else:
            raise UnsupportedError(
                "Pass a stack SHA, or `--packages-only --dev-bundle DIR` without one; nothing changed"
            )
        # Verified archives are paths under this directory, needed by planning,
        # staging and the no-op audit. Keep them alive through the entire run.
        return run_verified(
            opts,
            env,
            ask,
            layout,
            tools=tools,
            verified=verified,
            missing_before_lock=missing_before_lock,
            held=held,
        )


def run_verified(
    opts: Options,
    env: Mapping[str, str],
    ask: Callable[[str], str] | None,
    layout: Layout,
    *,
    tools: Mapping[str, str],
    verified: Verified,
    missing_before_lock: frozenset[Path],
    held: AnchoredStore | None = None,
) -> ExitCode:
    """Plan and apply while the caller retains authenticated archive storage.

    Parameters:
        opts (Options): requested operation.
        env (Mapping[str, str]): original layout/search environment.
        ask (Callable[[str], str] | None): consent prompt.
        layout (Layout): admitted installation paths.
        tools (Mapping[str, str]): preflight-selected absolute executables.
        verified (Verified): authenticated graph and still-live archive paths.
        missing_before_lock (frozenset[Path]): absent permanent directories before locking.
        held (AnchoredStore | None): parents of the run-long lock, if the run holds one.

    Returns:
        ExitCode: successful install or unchanged plan.

    Raises:
        InstallError: planning, consent, staging, recovery or executable checks fail.
    """
    dev_core = verified.snapshot.core_version if isinstance(verified.snapshot, DevSnapshot) else None
    core_version = (
        require_core_compat(tools["pi"], layout, verified.stack, dev_core) if opts.packages_only else None
    )
    if opts.plan_only:
        report_plan(
            plan_install(
                layout, verified, missing_before_lock=missing_before_lock, packages_only=opts.packages_only
            ),
            verified,
        )
        return ExitCode.OK
    with transaction(layout, held) as anchors:
        # Another run may have been interrupted while this one verified.
        recover(layout, opts.assume_yes, ask, anchors=anchors)
        remove(layout.root / "staging", anchors=anchors)
        plan = plan_install(
            layout, verified, missing_before_lock=missing_before_lock, packages_only=opts.packages_only
        )
        report_plan(plan, verified)
        if plan.empty:
            # Matching files are not a working install: it must still run.
            try:
                version = core_version or checked_version(layout, layout.core(verified.stack.core.tag))
            except InstallError as error:
                failure = detached_exception(
                    InstallError(
                        f"{verified.label} matches the snapshot but is not healthy, "
                        f"nothing was changed: {error}"
                    ),
                    error,
                )
            else:
                LOGGER.info(f"Already installed: {verified.label}: {version}, nothing to do")
                return ExitCode.OK
            raise failure from failure.__cause__
        consent(plan, opts.assume_yes, ask)
        backups, version = apply(layout, verified, plan, tools=tools, anchors=anchors)
    if opts.packages_only:
        LOGGER.info(
            f"Installed {verified.label} packages into '{layout.agent_dir}' "
            f"(caller-owned core {core_version})"
        )
        report_backups(backups)
        return ExitCode.OK
    LOGGER.info(f"Installed {verified.label}: {version} at '{layout.link}'")
    report_backups(backups)
    if not any(
        Path(entry).resolve() == layout.bin_dir.resolve()
        for entry in env.get("PATH", "").split(os.pathsep)
        if entry
    ):
        LOGGER.warning(f"'{layout.bin_dir}' is not on PATH; add it, or run '{layout.link}' directly")
    disabled = [
        f"`{source}` is installed without lifecycle scripts and never loaded: {reason}"
        for source, reason in verified.stack.disabled_extensions.items()
    ]
    LOGGER.info("Configure yourself:\n- " + "\n- ".join([*SELF_CONFIGURED, *disabled]))
    return ExitCode.OK


def report_backups(backups: Path) -> None:
    """Log where replaced state was kept, when anything was.

    Parameters:
        backups (Path): this run's backup directory.
    """
    if backups.exists():
        LOGGER.info(f"Replaced state is kept in '{backups}'")


def parse(argv: list[str] | None) -> Options:
    """Parse command-line arguments.

    Parameters:
        argv (list[str] | None): arguments, default `sys.argv[1:]`.

    Returns:
        Options: parsed options.
    """
    parser = argparse.ArgumentParser(
        prog="pi-stack-install", description="Install one attested promoted pi-harness stack (`stack/<sha>`)."
    )
    parser.add_argument(
        "source_sha", nargs="?", help="exact promoted commit, the `<sha>` of a `stack/<sha>` release"
    )
    parser.add_argument(
        "--yes", action="store_true", help="agree to overwrite existing state (backed up first)"
    )
    parser.add_argument(
        "--plan",
        action="store_true",
        help="verify and print the plan, change no installed state (an unsupported-platform "
        "`--packages-only` run still takes the installer lock, creating its directory and `lock` file)",
    )
    parser.add_argument("--bin-dir", type=Path, help="directory for the `pi` link (default `~/.local/bin`)")
    parser.add_argument(
        "--packages-only",
        action="store_true",
        help="install only the attested agent package trees; the caller owns core and settings",
    )
    parser.add_argument(
        "--dev-bundle",
        type=Path,
        help="DEV ONLY, UNATTESTED: install the package trees from this `pi-dev-bundle` output "
        "instead of a release (needs `--packages-only`, no stack SHA)",
    )
    args = parser.parse_args(argv)
    if args.packages_only and args.bin_dir is not None:
        parser.error("`--bin-dir` cannot be combined with `--packages-only` (no `pi` link is managed)")
    if args.dev_bundle is not None and (args.source_sha is not None or not args.packages_only):
        parser.error("`--dev-bundle` needs `--packages-only` and no stack SHA")
    if args.dev_bundle is None and args.source_sha is None:
        parser.error("a stack SHA is required unless `--packages-only --dev-bundle DIR` is given")
    return Options(args.source_sha, args.yes, args.plan, args.bin_dir, args.packages_only, args.dev_bundle)


def main(argv: list[str] | None = None) -> int:
    """Console entry point.

    Parameters:
        argv (list[str] | None): arguments, default `sys.argv[1:]`.

    Returns:
        int: process exit status.

    Raises:
        SystemExit: CLI arguments are invalid or help was requested.
    """
    logging.basicConfig(level=logging.INFO, format="%(message)s", stream=sys.stderr)
    opts = parse(argv)
    ask = input if sys.stdin.isatty() else None
    try:
        return run(opts, os.environ, ask)
    except UnsupportedError as error:
        LOGGER.error(redact_diagnostic(f"UNSUPPORTED: {error}"))
        return ExitCode.UNSUPPORTED
    except VerificationError as error:
        LOGGER.error(redact_diagnostic(f"VERIFICATION FAILED, nothing changed: {error}"))
        return ExitCode.VERIFICATION
    except ConsentError as error:
        LOGGER.error(redact_diagnostic(f"NOT APPLIED: {error}"))
        return ExitCode.CONSENT
    except InstallError as error:
        LOGGER.error(redact_diagnostic(f"FAILED: {error}"))
        return ExitCode.FAILED
    except KeyboardInterrupt:
        LOGGER.error("INTERRUPTED: staging is discarded; an interrupted switch is restored on the next run")
        return ExitCode.FAILED


if __name__ == "__main__":
    sys.exit(main())
