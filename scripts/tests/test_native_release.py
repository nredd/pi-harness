"""Prove native release staging never falls back to imported payloads or installs a helper.

References:
    https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations
"""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import tarfile
import time
from contextlib import suppress
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import npm_release as nr
import package_contracts as pc
import release_descriptors as rd

ROOT = Path(__file__).resolve().parents[2]
COMPUTER_USE = ROOT / "packages/computer-use"
HELPER_BUILD = "src/platform/macos/helper-build.mjs"
STALE = ("0.0.1+" + "0" * 64).encode()


def node_helper_build(package: Path) -> str:
    """Compute a package's helper build identity with the real `macosHelperBuild`.

    Parameters:
        package (Path): Package root holding `package.json`, `helper-build.mjs` and the Swift sources.

    Returns:
        str: The identity the client expects from that package's helper.
    """
    script = (
        "const [module, root] = process.argv.slice(1);"
        "const { macosHelperBuild } = await import(module);"
        "process.stdout.write(macosHelperBuild(root));"
    )
    module = (package / HELPER_BUILD).as_uri()
    result = subprocess.run(
        [pc.locate_executable("node"), "--input-type=module", "-e", script, module, str(package)],
        capture_output=True,
        text=True,
        check=False,
        timeout=60,
    )
    assert result.returncode == 0, f"node exited {result.returncode}: {result.stderr}"
    return result.stdout


def helper(arch: str, *literals: bytes) -> bytes:
    """Build a thin Mach-O header followed by NUL-delimited string literals, as `swiftc` lays them out.

    Parameters:
        arch (str): `arm64` or `x64`.
        *literals (bytes): Embedded C strings.

    Returns:
        bytes: Helper bytes.
    """
    cpu = pc.MACHO_CPU_TYPES["arm64" if arch == "arm64" else "x64"]
    header = pc.MACHO_MAGIC_64 + cpu.to_bytes(4, "little") + bytes(24)
    return header + b"".join(literal + b"\0" for literal in literals)


def write_tarball(path: Path, members: dict[str, bytes]) -> Path:
    """Write an npm-shaped tarball holding `members` under `package/`.

    Parameters:
        path (Path): Destination.
        members (dict[str, bytes]): Package-relative path to content.

    Returns:
        Path: `path`.
    """
    with tarfile.open(path, "w:gz") as archive:
        for name, data in members.items():
            member = tarfile.TarInfo(f"package/{name}")
            member.size, member.mode = len(data), 0o755
            archive.addfile(member, io.BytesIO(data))
    return path


def package_members(package: Path) -> dict[str, bytes]:
    """Collect the files the build identity reads from a package root.

    Parameters:
        package (Path): Package root.

    Returns:
        dict[str, bytes]: Package-relative path to content.
    """
    names = ["package.json", HELPER_BUILD]
    names += [
        f"native/macos/{name}"
        for name in pc.parse_helper_source_list(HELPER_BUILD, (package / HELPER_BUILD).read_text())
    ]
    return {name: (package / name).read_bytes() for name in names}


def test_native_staging(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Delete imported bytes before compilation and leave the source checkout untouched.

    Parameters:
        tmp_path (Path): Isolated fixture repository and scratch parent.
        monkeypatch (pytest.MonkeyPatch): Substitute the compiler and host platform.

    Returns:
        None: Imported payloads cannot survive a missing compiler output.
    """
    descriptor = rd.descriptor_for("@nredd/pi-computer-use")
    assert descriptor is not None
    workspace = tmp_path / descriptor.workspace
    workspace.mkdir(parents=True)
    (workspace / "package.json").write_text("{}")
    for relative in descriptor.native_artifacts:
        payload = workspace / relative
        payload.parent.mkdir(parents=True, exist_ok=True)
        payload.write_bytes(b"owner laptop")
    work = tmp_path / "scratch"
    work.mkdir()
    monkeypatch.setattr(sys, "platform", "darwin")
    calls: list[tuple[str, ...]] = []

    def compile_fixture(cwd: Path, *cmd: str, timeout: int) -> str:
        """Stand in for the compiler, requiring deletion before producing fresh bytes.

        Parameters:
            cwd (Path): Disposable source workspace.
            *cmd (str): Exact descriptor build invocation.
            timeout (int): Required build deadline.

        Returns:
            str: Synthetic compiler diagnostics.
        """
        assert timeout == 1200
        calls.append(cmd)
        for relative in descriptor.native_artifacts:
            assert not (cwd / relative).exists()
            (cwd / relative).write_bytes(b"compiled fixture")
        return "compiled"

    monkeypatch.setattr(nr, "command", compile_fixture)
    staged = nr.build_native_workspace(tmp_path, descriptor, work)
    assert calls == list(descriptor.native_build_commands)
    assert "--no-sign" in calls[0]
    for relative in descriptor.native_artifacts:
        assert (staged / relative).read_bytes() == b"compiled fixture"
        assert (workspace / relative).read_bytes() == b"owner laptop"
    # A nominally successful compiler which omits outputs must fail closed.
    monkeypatch.setattr(nr, "command", lambda *_args, **_kwargs: "success without outputs")
    other = tmp_path / "other"
    other.mkdir()
    with pytest.raises(nr.ReleaseError, match="Missing native artifact"):
        nr.build_native_workspace(tmp_path, descriptor, other)
    monkeypatch.setattr(sys, "platform", "linux")
    with pytest.raises(nr.ReleaseError, match="requires platform"):
        nr.build_native_workspace(tmp_path, descriptor, other)
    plain = replace(descriptor, native_build_commands=())
    assert nr.build_native_workspace(tmp_path, plain, other) == workspace


def test_native_check_packs_compiled_helpers(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Pack the real computer-use workspace with fresh Mach-O payloads, in process and via `main`.

    Parameters:
        tmp_path (Path): External artifact parents.
        monkeypatch (pytest.MonkeyPatch): Substitute only the Swift compiler and host platform.

    Returns:
        None: Both compiled architectures pass the packed contract and build identity; invalid
            destinations refuse.
    """
    descriptor = rd.descriptor_for("@nredd/pi-computer-use")
    assert descriptor is not None
    monkeypatch.setattr(sys, "platform", "darwin")
    compiled: list[Path] = []

    def compile_fixture(cwd: Path, *cmd: str, timeout: int) -> str:
        """Write thin 64-bit Mach-O headers holding the packed build identity, as the real compiler would.

        Parameters:
            cwd (Path): Disposable staged workspace.
            *cmd (str): Descriptor build invocation.
            timeout (int): Required build deadline.

        Returns:
            str: Synthetic compiler diagnostics.
        """
        assert cmd == descriptor.native_build_commands[0]
        assert timeout == 1200
        build = node_helper_build(cwd).encode()
        for arch in pc.MACHO_CPU_TYPES:
            payload = cwd / "prebuilt/macos" / arch / "bridge"
            payload.parent.mkdir(parents=True, exist_ok=True)
            payload.write_bytes(helper(arch, b"diagnostics", build))
            payload.chmod(0o755)
        compiled.append(cwd)
        return "compiled"

    monkeypatch.setattr(nr, "command", compile_fixture)
    monkeypatch.setattr(pc, "check_macos_helper_runtime", lambda _t, arch, build: f"{arch} runtime {build}")
    output = tmp_path / "artifacts"
    nr.native_check(ROOT, output)
    assert len(compiled) == 1
    assert len(list(output.glob("nredd-pi-computer-use-*.tgz"))) == 1
    with pytest.raises(nr.ReleaseError, match="must be new and outside the checkout"):
        nr.native_check(ROOT, output)
    with pytest.raises(nr.ReleaseError, match="must be new and outside the checkout"):
        nr.native_check(ROOT, ROOT / "artifacts")
    assert nr.main(["native-check", "--repo-root", str(ROOT), "--artifact-dir", str(tmp_path / "cli")]) == 0
    monkeypatch.setattr(rd, "DESCRIPTORS", ())
    with pytest.raises(nr.ReleaseError, match="Missing computer-use descriptor"):
        nr.native_check(ROOT, tmp_path / "missing")


@pytest.mark.parametrize("stale", ["arm64", "x64"])
def test_native_check_refuses_a_stale_packed_helper(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stale: pc.MACHO_ARCH
) -> None:
    """`native_check` refuses a tarball whose one packed helper embeds another build identity.

    Parameters:
        tmp_path (Path): Fixture tarball and artifact parents.
        monkeypatch (pytest.MonkeyPatch): Substitute staging and packing with the fixture tarball.
        stale (pc.MACHO_ARCH): The only architecture whose packed bytes hold a stale identity.

    Returns:
        None: The stale architecture fails; the other one, checked first for `x64`, passes.
    """
    build = node_helper_build(COMPUTER_USE).encode()
    helpers = {
        f"prebuilt/macos/{arch}/bridge": helper(arch, b"diagnostics", STALE if arch == stale else build)
        for arch in ("arm64", "x64")
    }
    tarball = write_tarball(tmp_path / "stale.tgz", package_members(COMPUTER_USE) | helpers)
    monkeypatch.setattr(nr, "build_native_workspace", lambda *_: COMPUTER_USE)
    monkeypatch.setattr(pc, "pack", lambda *_: SimpleNamespace(path=tarball))
    monkeypatch.setattr(nr, "validate_native_tarball", lambda *_: None)
    monkeypatch.setattr(nr, "check_built_payloads", lambda *_: None)
    monkeypatch.setattr(pc, "check_macos_helper_runtime", lambda _t, arch, build: f"{arch} runtime {build}")
    with pytest.raises(pc.ContractError, match=rf"{stale}/bridge contains build '0\.0\.1\+0{{64}}'"):
        nr.native_check(ROOT, tmp_path / "artifacts")


def test_native_build_starts_from_a_clean_checkout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Compile when no prebuilt exists, as in CI and release checkouts, and drop stale local builds.

    Parameters:
        tmp_path (Path): Disposable repository and work parents.
        monkeypatch (pytest.MonkeyPatch): Substitute the compiler and host platform.

    Returns:
        None: The staged copy holds only fresh compiler output; a missing output still fails.
    """
    descriptor = rd.descriptor_for("@nredd/pi-computer-use")
    assert descriptor is not None
    monkeypatch.setattr(sys, "platform", descriptor.native_build_platform)
    repo = tmp_path / "repo"
    workspace = repo / descriptor.workspace
    workspace.mkdir(parents=True)
    (workspace / "package.json").write_text("{}")
    assert nr.native_matches(workspace, descriptor, required=False) == ()
    with pytest.raises(nr.ReleaseError, match="Missing native artifact"):
        nr.native_matches(workspace, descriptor)
    seen: list[bool] = []

    def compile_fixture(cwd: Path, *cmd: str, timeout: int) -> str:
        """Record whether a stale payload survived into the build, then write fresh output.

        Parameters:
            cwd (Path): Disposable staged workspace.
            *cmd (str): Descriptor build invocation.
            timeout (int): Required build deadline.

        Returns:
            str: Synthetic compiler diagnostics.
        """
        seen.append(any((cwd / relative).exists() for relative in descriptor.native_artifacts))
        for arch, cpu in pc.MACHO_CPU_TYPES.items():
            payload = cwd / "prebuilt/macos" / arch / "bridge"
            payload.parent.mkdir(parents=True, exist_ok=True)
            payload.write_bytes(pc.MACHO_MAGIC_64 + cpu.to_bytes(4, "little") + bytes(24))
        return "compiled"

    monkeypatch.setattr(nr, "command", compile_fixture)
    monkeypatch.setattr(nr, "validate_native_sources", lambda *_: None)
    staged = nr.build_native_workspace(repo, descriptor, tmp_path / "clean")
    assert len(nr.native_matches(staged, descriptor)) == len(descriptor.native_artifacts)
    stale = workspace / descriptor.native_artifacts[0]
    stale.parent.mkdir(parents=True)
    stale.write_bytes(b"stale")
    nr.build_native_workspace(repo, descriptor, tmp_path / "stale")
    assert seen == [False, False]


def test_packed_compiler_bytes(tmp_path: Path) -> None:
    """A swapped or stale payload cannot pass merely because its path is present.

    Parameters:
        tmp_path (Path): Disposable source and tarball parent.

    Returns:
        None: Only exact compiler bytes pass the packed-payload comparison.
    """
    descriptor = rd.descriptor_for("@nredd/pi-computer-use")
    assert descriptor is not None
    for relative in descriptor.native_artifacts:
        payload = tmp_path / relative
        payload.parent.mkdir(parents=True, exist_ok=True)
        payload.write_bytes(b"compiled")
    for data in (b"compiled", b"stale"):
        tarball = tmp_path / "candidate.tgz"
        with tarfile.open(tarball, "w:gz") as archive:
            for relative in descriptor.native_artifacts:
                member = tarfile.TarInfo(f"package/{relative}")
                member.size = len(data)
                archive.addfile(member, io.BytesIO(data))
        if data == b"compiled":
            nr.check_built_payloads(tmp_path, tarball, descriptor)
        else:
            with pytest.raises(nr.ReleaseError, match="differs from compiled"):
                nr.check_built_payloads(tmp_path, tarball, descriptor)


def test_build_attestation_credential_boundary() -> None:
    """Only the isolated attestor gets attestation write, and publish verifies the exact source.

    Returns:
        None: Build, attestation and publication permissions remain separated.
    """
    jobs = yaml.safe_load((ROOT / ".github/workflows/publish.yml").read_text())["jobs"]
    # `actions: read` lets the frozen-candidate evidence check read workflow runs.
    assert jobs["verify"]["permissions"] == {"contents": "read", "actions": "read"}
    attest = jobs["attest"]
    assert attest["needs"] == "verify"
    assert attest["permissions"] == {"contents": "read", "id-token": "write", "attestations": "write"}
    assert all("run" not in step for step in attest["steps"])
    assert all("checkout" not in step.get("uses", "") for step in attest["steps"])
    assert attest["steps"][-1]["with"]["subject-path"].endswith("/*.tgz")
    assert jobs["publish"]["needs"] == "attest"
    steps = jobs["publish"]["steps"]
    verify_index = next(i for i, step in enumerate(steps) if "gh attestation verify" in step.get("run", ""))
    publish_index = next(i for i, step in enumerate(steps) if step.get("run", "").startswith("npm publish"))
    assert verify_index < publish_index
    for flag in ("--source-ref", "--source-digest", "--signer-workflow", "--deny-self-hosted-runners"):
        assert flag in steps[verify_index]["run"]
    staging = yaml.safe_load((ROOT / ".github/workflows/native-helper.yml").read_text())
    assert staging["permissions"] == {"contents": "read"}


def test_packed_build_matches_the_client(tmp_path: Path) -> None:
    """The release gate's identity equals the one `helper-build.mjs` computes from the same files.

    Parameters:
        tmp_path (Path): Fixture package and tarball parent.

    Returns:
        None: CRLF, non-ASCII and the real sources hash as the client hashes them.
    """
    real = write_tarball(tmp_path / "real.tgz", package_members(COMPUTER_USE))
    assert pc.macos_helper_build(real) == node_helper_build(COMPUTER_USE)
    fixture = tmp_path / "fixture"
    for name, data in package_members(COMPUTER_USE).items():
        (fixture / name).parent.mkdir(parents=True, exist_ok=True)
        (fixture / name).write_bytes(data)
    (fixture / "package.json").write_text(json.dumps({"version": "1.2.3-rc.1"}))
    (fixture / "native/macos/bridge.swift").write_bytes('let s = "\u00e9"\r\nlet t = 1\r\n'.encode())
    packed = write_tarball(tmp_path / "fixture.tgz", package_members(fixture))
    assert pc.macos_helper_build(packed) == node_helper_build(fixture)
    assert pc.macos_helper_build(packed).startswith("1.2.3-rc.1+")


def test_packed_build_refuses_unreadable_inputs(tmp_path: Path) -> None:
    """A missing version or a non-UTF-8 source fails closed instead of hashing something else.

    Parameters:
        tmp_path (Path): Tarball parent.

    Returns:
        None: Both inputs raise `ContractError`.
    """
    members = package_members(COMPUTER_USE)
    for content in (b"{", b"\xff"):
        broken = write_tarball(tmp_path / "bad.tgz", members | {"package.json": content})
        with pytest.raises(
            pc.ContractError, match=r"'bad\.tgz:package\.json' is not valid UTF-8 JSON"
        ) as exc:
            pc.macos_helper_build(broken)
        assert isinstance(exc.value.__cause__, (UnicodeDecodeError, json.JSONDecodeError))
    broken = write_tarball(tmp_path / "bad.tgz", members | {"package.json": b"[]"})
    with pytest.raises(pc.ContractError, match=r"'bad\.tgz:package\.json' is not an object"):
        pc.macos_helper_build(broken)
    broken = write_tarball(tmp_path / "bad.tgz", members | {HELPER_BUILD: b"\xff"})
    with pytest.raises(
        pc.ContractError, match=r"bad\.tgz:src/platform/macos/helper-build\.mjs.*UTF-8"
    ) as exc:
        pc.macos_helper_build(broken)
    assert isinstance(exc.value.__cause__, UnicodeDecodeError)
    for version in ({}, {"version": ""}, {"version": 7}):
        broken = write_tarball(tmp_path / "v.tgz", members | {"package.json": json.dumps(version).encode()})
        with pytest.raises(pc.ContractError, match=r"package\.json has no version"):
            pc.macos_helper_build(broken)
    broken = write_tarball(tmp_path / "s.tgz", members | {"native/macos/bridge.swift": b"\xff"})
    with pytest.raises(pc.ContractError, match=r"'s.tgz:native/macos/bridge.swift' is not UTF-8"):
        pc.macos_helper_build(broken)


@pytest.mark.parametrize(
    ("literals", "message"),
    [
        ((), r"has 0 build identities, expected exactly 1: \[\]"),
        ((b"x1.2.3+" + b"a" * 64,), "has 0 build identities"),
        ((b"1.2.3+" + b"a" * 64, b"1.2.3+" + b"b" * 64), "has 2 build identities"),
        ((b"1.2.3+" + b"b" * 64,), "contains build '1.2.3[+]b+', expected '1.2.3[+]a+'"),
    ],
    ids=["none", "not-delimited", "several", "other"],
)
def test_packed_helper_build_refuses(tmp_path: Path, literals: tuple[bytes, ...], message: str) -> None:
    """Only exactly one compiled identity, equal to the expected one, passes.

    Parameters:
        tmp_path (Path): Tarball parent.
        literals (tuple[bytes, ...]): Strings compiled into the fixture helper.
        message (str): Expected refusal.

    Returns:
        None: Each malformed helper raises `ContractError`.
    """
    tarball = write_tarball(tmp_path / "cu.tgz", {"prebuilt/macos/x64/bridge": helper("x64", *literals)})
    with pytest.raises(pc.ContractError, match=f"prebuilt/macos/x64/bridge {message}"):
        pc.check_macos_helper_build(tarball, "x64", "1.2.3+" + "a" * 64)


def test_packed_helper_build_accepts_the_expected_identity(tmp_path: Path) -> None:
    """A repeated equal literal is one identity; the evidence names the arch and build.

    Parameters:
        tmp_path (Path): Tarball parent.

    Returns:
        None: The matching helper passes.
    """
    build = "0.7.0-beta.2+" + "c" * 64
    data = helper("arm64", b"buildIdentity", build.encode(), build.encode())
    tarball = write_tarball(tmp_path / "cu.tgz", {"prebuilt/macos/arm64/bridge": data})
    assert pc.check_macos_helper_build(tarball, "arm64", build) == f"arm64 build {build}"


def fake_bridge(body: str) -> bytes:
    """Build an executable stand-in for a packed helper: a Python script run through the real probe.

    Parameters:
        body (str): Python source run after the request line was read from stdin as `request`.

    Returns:
        bytes: Script bytes with a shebang for the current interpreter.
    """
    prelude = "import json, os, sys\nrequest = json.loads(sys.stdin.readline())\n"
    return f"#!{sys.executable}\n{prelude}{body}\n".encode()


def reply(build: str, arch: str = "arm64", **extra: object) -> str:
    """Python source printing one `diagnostics` reply, as the real stdio helper writes it.

    Parameters:
        build (str): Reported `buildIdentity`.
        arch (str): Reported `arch`.
        **extra (object): Extra top-level reply fields, overriding the defaults.

    Returns:
        str: Source to splice into `fake_bridge`.
    """
    payload = {"id": "runtime-build-identity", "ok": True, "result": {"buildIdentity": build, "arch": arch}}
    return f"print(json.dumps({payload | extra!r}), flush=True)"


RUNTIME_BUILD = "1.2.3+" + "a" * 64


def runtime_tarball(tmp_path: Path, body: str, arch: str = "arm64") -> Path:
    """Pack one fake helper at its architecture's path.

    Parameters:
        tmp_path (Path): Tarball parent.
        body (str): `fake_bridge` body.
        arch (str): Packed architecture directory.

    Returns:
        Path: Tarball.
    """
    return write_tarball(tmp_path / "rt.tgz", {f"prebuilt/macos/{arch}/bridge": fake_bridge(body)})


def test_packed_helper_runtime_accepts_the_expected_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A helper answering `diagnostics` with the expected identity and arch passes, isolated.

    Parameters:
        tmp_path (Path): Tarball parent.
        monkeypatch (pytest.MonkeyPatch): Plant a credential the probe must not pass on.

    Returns:
        None: The probe is the read-only `diagnostics` command, in stdio mode, with a private home.
    """
    body = (
        "assert request == {'id': 'runtime-build-identity', 'cmd': 'diagnostics'}, request\n"
        "assert sys.argv[1:] == [], sys.argv\n"
        "from pathlib import Path\n"
        "home = Path(os.environ['HOME'])\n"
        "assert home.samefile(Path(sys.argv[0]).parent), os.environ\n"
        "assert home.samefile(Path.cwd()), os.environ\n"
        "allowed = {'HOME', 'CFFIXED_USER_HOME', 'PATH', 'TMPDIR', 'LC_CTYPE', '__CF_USER_TEXT_ENCODING'}\n"
        "extra = set(os.environ) - allowed\n"
        "assert not extra, extra\n"
        "assert os.environ['CFFIXED_USER_HOME'] == os.environ['HOME'], os.environ\n" + reply(RUNTIME_BUILD)
    )
    # Exercise the same noncanonical spelling as macOS /var -> /private/var.
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    alias = tmp_path / "alias"
    alias.symlink_to(scratch, target_is_directory=True)
    monkeypatch.setattr(pc.tempfile, "tempdir", str(alias))
    monkeypatch.setenv("GH_TOKEN", "leak")
    tarball = runtime_tarball(tmp_path, body)
    assert (
        pc.check_macos_helper_runtime(tarball, "arm64", RUNTIME_BUILD, launcher=[])
        == f"arm64 runtime build {RUNTIME_BUILD}"
    )
    x64 = runtime_tarball(tmp_path, reply(RUNTIME_BUILD, "x86_64"), "x64")
    assert pc.check_macos_helper_runtime(x64, "x64", RUNTIME_BUILD, launcher=[]).startswith("x64 runtime")


@pytest.mark.parametrize(
    ("body", "message"),
    [
        (reply("0.0.1+" + "0" * 64), "reports build '0.0.1[+]0+', expected"),
        (reply(RUNTIME_BUILD, arch="x86_64"), "reports arch 'x86_64', expected 'arm64'"),
        (reply(RUNTIME_BUILD, id="other"), "gave 0 replies"),
        (reply(RUNTIME_BUILD) + "\n" + reply(RUNTIME_BUILD), "gave 2 replies"),
        (reply(RUNTIME_BUILD, ok=False), "refused `diagnostics`"),
        (reply(RUNTIME_BUILD, result=None, ok=True), "refused `diagnostics`"),
        (reply(RUNTIME_BUILD, result={"arch": "arm64"}), "reports build None"),
        ("print('not json', flush=True)", "gave 0 replies"),
        ("sys.exit(0)", "exited 0 without answering"),
        (reply(RUNTIME_BUILD) + "\nos._exit(3)", "answered but exited 3, expected 0"),
        (reply(RUNTIME_BUILD) + "\nos.kill(os.getpid(), 9)", "answered but exited -9, expected 0"),
        ("print('boom', file=sys.stderr); sys.exit(3)", "exited 3 without answering: boom"),
    ],
    ids=[
        "other-build",
        "other-arch",
        "other-id",
        "two-replies",
        "error-reply",
        "no-result",
        "no-build",
        "malformed",
        "silent",
        "nonzero-after-reply",
        "killed-after-reply",
        "crash",
    ],
)
def test_packed_helper_runtime_refuses(tmp_path: Path, body: str, message: str) -> None:
    """Any helper that does not report the expected identity fails closed.

    Parameters:
        tmp_path (Path): Tarball parent.
        body (str): Fake helper behavior.
        message (str): Expected refusal.

    Returns:
        None: Each refusal names the packed path.
    """
    tarball = runtime_tarball(tmp_path, body)
    with pytest.raises(pc.ContractError, match=f"prebuilt/macos/arm64/bridge .*{message}"):
        pc.check_macos_helper_runtime(tarball, "arm64", RUNTIME_BUILD, launcher=[])


def test_packed_helper_runtime_refuses_a_stall_and_an_unrunnable_binary(tmp_path: Path) -> None:
    """A helper that never answers times out, and bytes the host cannot execute refuse.

    Parameters:
        tmp_path (Path): Tarball parent.

    Returns:
        None: Both raise `ContractError` instead of hanging or leaking `OSError`.
    """
    stall = runtime_tarball(tmp_path, "import time; time.sleep(60)")
    with pytest.raises(pc.ContractError, match=r"did not answer `diagnostics` within 0[.]5s"):
        pc.check_macos_helper_runtime(stall, "arm64", RUNTIME_BUILD, launcher=[], timeout=0.5)
    garbage = write_tarball(tmp_path / "g.tgz", {"prebuilt/macos/arm64/bridge": helper("arm64", b"x")})
    with pytest.raises(pc.ContractError, match="cannot be executed here"):
        pc.check_macos_helper_runtime(garbage, "arm64", RUNTIME_BUILD, launcher=[])
    with pytest.raises(pc.ContractError, match="has no 'prebuilt/macos/x64/bridge'"):
        pc.check_macos_helper_runtime(stall, "x64", RUNTIME_BUILD, launcher=[])


@pytest.mark.parametrize(
    ("arch", "machine", "platform", "expected"),
    [
        ("arm64", "arm64", "darwin", []),
        ("x64", "x86_64", "darwin", []),
        ("x64", "arm64", "darwin", ["/usr/bin/arch", "-x86_64"]),
    ],
)
def test_macos_helper_launcher_runs_what_the_host_can(
    arch: pc.MACHO_ARCH, machine: str, platform: str, expected: list[str]
) -> None:
    """Native and Rosetta pairings launch; nothing else does.

    Parameters:
        arch (pc.MACHO_ARCH): Packed architecture.
        machine (str): Host `platform.machine()`.
        platform (str): Host `sys.platform`.
        expected (list[str]): Argv prefix.

    Returns:
        None: The prefix matches.
    """
    assert pc.macos_helper_launcher(arch, machine, platform) == expected


@pytest.mark.parametrize(
    ("arch", "machine", "platform"),
    [
        ("arm64", "x86_64", "darwin"),
        ("arm64", "arm64", "linux"),
        ("x64", "x86_64", "linux"),
        ("x64", "riscv", "darwin"),
    ],
)
def test_macos_helper_launcher_refuses_what_the_host_cannot(
    arch: pc.MACHO_ARCH, machine: str, platform: str
) -> None:
    """An architecture the host cannot execute is an unproven helper, not a skip.

    Parameters:
        arch (pc.MACHO_ARCH): Packed architecture.
        machine (str): Host `platform.machine()`.
        platform (str): Host `sys.platform`.

    Returns:
        None: `ContractError` names the architecture and host.
    """
    with pytest.raises(pc.ContractError, match=f"cannot run the {arch} macOS helper on {platform}"):
        pc.macos_helper_launcher(arch, machine, platform)


def test_runtime_probe_uses_the_host_launcher(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Without a launcher override the probe derives it from the host, refusing a non-macOS host.

    Parameters:
        tmp_path (Path): Tarball parent.
        monkeypatch (pytest.MonkeyPatch): Pretend to be Linux through the `host_platform` seam.

    Returns:
        None: The refusal precedes any execution.
    """
    monkeypatch.setattr(pc, "host_platform", lambda: "linux")
    tarball = runtime_tarball(tmp_path, reply(RUNTIME_BUILD))
    with pytest.raises(pc.ContractError, match="needs a macOS host"):
        pc.check_macos_helper_runtime(tarball, "arm64", RUNTIME_BUILD)


def test_native_check_refuses_a_helper_reporting_another_build(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`native_check` fails when a helper that embeds the expected literal reports another identity.

    Parameters:
        tmp_path (Path): Fixture tarball and artifact parents.
        monkeypatch (pytest.MonkeyPatch): Substitute staging and packing with the fixture tarball.

    Returns:
        None: The static check passes, the runtime check refuses.
    """
    build = node_helper_build(COMPUTER_USE)
    members = {
        f"prebuilt/macos/{arch}/bridge": helper(arch, b"diagnostics", build.encode())
        for arch in ("arm64", "x64")
    }
    tarball = write_tarball(tmp_path / "lying.tgz", package_members(COMPUTER_USE) | members)
    monkeypatch.setattr(nr, "build_native_workspace", lambda *_: COMPUTER_USE)
    monkeypatch.setattr(pc, "pack", lambda *_: SimpleNamespace(path=tarball))
    monkeypatch.setattr(nr, "validate_native_tarball", lambda *_: None)
    monkeypatch.setattr(nr, "check_built_payloads", lambda *_: None)
    seen: list[str] = []

    def runtime(_tarball: Path, arch: pc.MACHO_ARCH, expected: str) -> str:
        seen.append(arch)
        assert expected == build
        raise pc.ContractError(f"prebuilt/macos/{arch}/bridge reports build 'other'")

    monkeypatch.setattr(pc, "check_macos_helper_runtime", runtime)
    with pytest.raises(pc.ContractError, match="arm64/bridge reports build 'other'"):
        nr.native_check(ROOT, tmp_path / "artifacts")
    assert seen == ["arm64"]


def test_packed_helper_runtime_kills_the_whole_group_on_a_timeout(tmp_path: Path) -> None:
    """A forked child of a stalled helper does not outlive the probe.

    Parameters:
        tmp_path (Path): Tarball and pid file parent.

    Returns:
        None: The forked `sleep` is gone after the timeout refusal.
    """
    pid_file = tmp_path / "child.pid"
    body = (
        "import subprocess, time\n"
        f"open({str(pid_file)!r}, 'w').write(str(subprocess.Popen(['/bin/sleep', '600']).pid))\n"
        "time.sleep(60)"
    )
    tarball = runtime_tarball(tmp_path, body)
    with pytest.raises(pc.ContractError, match="did not answer"):
        pc.check_macos_helper_runtime(tarball, "arm64", RUNTIME_BUILD, launcher=[], timeout=2)
    child = int(pid_file.read_text())

    try:
        time.sleep(0.5)  # SIGKILL is asynchronous: let the kernel finish the group.
        state = subprocess.run(
            ["/bin/ps", "-o", "stat=", "-p", str(child)], capture_output=True, text=True, check=False
        ).stdout.strip()
        assert state == "" or state.startswith("Z"), f"the forked child survived the timeout: {state!r}"
    finally:
        with suppress(ProcessLookupError):
            os.kill(child, 9)


@pytest.mark.parametrize("probe", [["/usr/bin/false"], ["/nonexistent/arch"]], ids=["exit", "missing"])
def test_x64_on_apple_silicon_names_a_missing_rosetta(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, probe: list[str]
) -> None:
    """Without Rosetta 2 the `x64` probe fails with a named cause before executing the helper.

    Parameters:
        tmp_path (Path): Tarball parent.
        monkeypatch (pytest.MonkeyPatch): Pose as Apple silicon with a failing Rosetta probe.
        probe (list[str]): Failing probe command.

    Returns:
        None: `ContractError` names Rosetta 2 and the install command.
    """
    monkeypatch.setattr(pc, "host_platform", lambda: "darwin")
    monkeypatch.setattr(pc, "host_machine", lambda: "arm64")
    monkeypatch.setattr(pc, "ROSETTA_PROBE", probe)
    tarball = runtime_tarball(tmp_path, reply(RUNTIME_BUILD, "x86_64"), "x64")
    with pytest.raises(pc.ContractError, match=r"Rosetta 2 is not (installed|usable)"):
        pc.check_macos_helper_runtime(tarball, "x64", RUNTIME_BUILD)


def test_rosetta_probe_timeout_is_named(monkeypatch: pytest.MonkeyPatch) -> None:
    """A Rosetta probe that hangs is a refusal, not a stall.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Substitute a probe that sleeps and a short deadline.

    Returns:
        None: `ContractError` names Rosetta 2.
    """

    def hang(*_args: object, **_kwargs: object) -> object:
        raise subprocess.TimeoutExpired("arch", 30)

    monkeypatch.setattr(pc.subprocess, "run", hang)
    with pytest.raises(pc.ContractError, match="Rosetta 2 is not usable"):
        pc.require_rosetta()


def test_native_host_launches_directly_and_rosetta_probe_passes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """On a native pairing the default launcher is empty and needs no Rosetta; a passing probe is silent.

    Parameters:
        tmp_path (Path): Tarball parent.
        monkeypatch (pytest.MonkeyPatch): Pose as an Apple silicon macOS host with a passing probe.

    Returns:
        None: The `arm64` helper runs with the host's default launcher.
    """
    monkeypatch.setattr(pc, "host_platform", lambda: "darwin")
    monkeypatch.setattr(pc, "host_machine", lambda: "arm64")
    monkeypatch.setattr(pc, "ROSETTA_PROBE", (sys.executable, "-c", "pass"))
    tarball = runtime_tarball(tmp_path, reply(RUNTIME_BUILD))
    assert pc.check_macos_helper_runtime(tarball, "arm64", RUNTIME_BUILD).startswith("arm64 runtime")
    pc.require_rosetta()


def test_packed_helper_runtime_names_a_group_that_could_not_be_killed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A refused group kill is not reported as an unexecutable helper: the helper may still run.

    Parameters:
        tmp_path (Path): Tarball parent.
        monkeypatch (pytest.MonkeyPatch): Make `run_own_group` raise as it does for a live member.

    Returns:
        None: `ContractError` names the live-group risk.
    """

    def refuse(*_args: object, **_kwargs: object) -> object:
        try:
            raise subprocess.TimeoutExpired("helper", 1)
        except subprocess.TimeoutExpired as e:
            raise PermissionError("live member") from e

    monkeypatch.setattr(pc, "run_own_group", refuse)
    tarball = runtime_tarball(tmp_path, reply(RUNTIME_BUILD))
    with pytest.raises(pc.ContractError, match="could not be killed; it may still be running: live member"):
        pc.check_macos_helper_runtime(tarball, "arm64", RUNTIME_BUILD, launcher=[])


def test_packed_helper_runtime_reports_exec_permission_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A permission error starting the executable is not a failed group cleanup."""

    def refuse(*_args: object, **_kwargs: object) -> object:
        raise PermissionError("no execute permission")

    monkeypatch.setattr(pc, "run_own_group", refuse)
    tarball = runtime_tarball(tmp_path, reply(RUNTIME_BUILD))
    with pytest.raises(pc.ContractError, match="cannot be executed here: no execute permission"):
        pc.check_macos_helper_runtime(tarball, "arm64", RUNTIME_BUILD, launcher=[])


@pytest.mark.parametrize(
    ("output", "message"),
    [
        (reply(RUNTIME_BUILD), "answered but did not exit on stdin EOF"),
        ("print('bad json', flush=True)", "did not answer `diagnostics`"),
        ("print('[]', flush=True)", "did not answer `diagnostics`"),
        (reply(RUNTIME_BUILD, id="other"), "did not answer `diagnostics`"),
        ("os.write(1, b'\\xff\\n')", "did not answer `diagnostics`"),
    ],
)
def test_packed_helper_runtime_reports_reply_then_stall(tmp_path: Path, output: str, message: str) -> None:
    """Distinguish a matching reply followed by a stall from absent or malformed replies."""
    tarball = runtime_tarball(tmp_path, output + "\nimport time; time.sleep(60)")
    with pytest.raises(pc.ContractError, match=message):
        pc.check_macos_helper_runtime(tarball, "arm64", RUNTIME_BUILD, launcher=[], timeout=1)


@pytest.mark.parametrize(
    ("machine", "platform", "probe", "expected"),
    [
        ("x86_64", "darwin", (sys.executable, "-c", "print(1)"), "arm64"),
        ("x86_64", "darwin", (sys.executable, "-c", "print(0)"), "x86_64"),
        ("x86_64", "darwin", (sys.executable, "-c", "import sys; sys.exit(1)"), "x86_64"),
        ("x86_64", "darwin", ("/nonexistent/sysctl",), "x86_64"),
        ("arm64", "darwin", ("/nonexistent/sysctl",), "arm64"),
        ("x86_64", "linux", (sys.executable, "-c", "print(1)"), "x86_64"),
    ],
    ids=["translated", "intel-0", "intel-absent", "no-sysctl", "native-arm64", "not-macos"],
)
def test_host_machine_sees_through_rosetta(
    monkeypatch: pytest.MonkeyPatch, machine: str, platform: str, probe: tuple[str, ...], expected: str
) -> None:
    """An `x86_64` Python on Apple silicon counts as `arm64`; Intel, Linux and native hosts are unchanged.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Substitute `platform.machine()`, the platform and the sysctl probe.
        machine (str): What Python reports.
        platform (str): `host_platform()` of the host.
        probe (tuple[str, ...]): Stand-in for `sysctl -n hw.optional.arm64`.
        expected (str): Hardware architecture reported.

    Returns:
        None: `host_machine()` equals `expected`.
    """
    monkeypatch.setattr(pc, "platform_machine", lambda: machine)
    monkeypatch.setattr(pc, "host_platform", lambda: platform)
    monkeypatch.setattr(pc, "ARM64_CAPABLE_PROBE", probe)
    assert pc.host_machine() == expected


def test_host_machine_survives_a_hung_probe(monkeypatch: pytest.MonkeyPatch) -> None:
    """A probe that times out leaves the reported architecture alone.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Substitute a timing-out `subprocess.run`.

    Returns:
        None: The answer stays `x86_64`.
    """

    def hang(*_args: object, **_kwargs: object) -> object:
        raise subprocess.TimeoutExpired("sysctl", 10)

    monkeypatch.setattr(pc, "platform_machine", lambda: "x86_64")
    monkeypatch.setattr(pc, "host_platform", lambda: "darwin")
    monkeypatch.setattr(pc.subprocess, "run", hang)
    assert pc.host_machine() == "x86_64"
