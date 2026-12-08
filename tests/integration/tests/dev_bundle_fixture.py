"""Synthetic checkout, loopback registry and process helpers for real dev-bundle process tests.

Shared by the dev-bundle installer-plan test and the host acceptance runner test.

References:
- https://github.com/nredd/pi-harness/issues/1633
- https://github.com/nredd/pi-harness/issues/1632
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from typing import TYPE_CHECKING, Any, cast

import pytest
from pi_release.install import SUPPORTED_PLATFORMS
from pi_release.paths import is_wsl
from pi_release.runtime_lock import PLATFORMS, NpmGraph, RuntimeLocks, root_manifest
from pi_release.stack import Stack, canonical_stack_bytes

if TYPE_CHECKING:
    from collections.abc import Iterator

ROOT = Path(__file__).resolve().parents[3]
HOST_PLATFORM = (platform.system(), platform.machine())
# On CI a missing prerequisite (`gh`) must fail, never silently skip. Platform/WSL refusals are intended.
IN_CI = bool(os.environ.get("CI"))
# Real installer-plan processes need `gh` and a platform the installer supports, and refuse WSL.
INSTALLER_PLAN_SKIPS = [
    pytest.mark.skipif(not IN_CI and shutil.which("gh") is None, reason="installer plan needs `gh` on PATH"),
    pytest.mark.skipif(HOST_PLATFORM[0] == "Linux" and is_wsl(), reason="installer plan refuses WSL"),
    pytest.mark.skipif(
        HOST_PLATFORM not in SUPPORTED_PLATFORMS,
        reason=f"installer plan needs a supported platform, host is {HOST_PLATFORM[0]}/{HOST_PLATFORM[1]}",
    ),
]

VERSION = "1.3.0"
MODEL_PACKAGE = "@earendil-works/pi-ai"
# Synthetic core CLI. Without `--mode` it reports its version (the bundle self-check). With the host
# smoke's argv it checks the wiring (faux extension, model, script), runs the scripted `bash`
# command with the shell like the real tool, and prints the `--mode json` tool events.
CORE_CLI = """#!/usr/bin/env node
const args = process.argv.slice(2);
if (!args.includes("--mode")) {
  console.log("__VERSION__");
} else {
  const fs = require("fs");
  const { execFileSync } = require("child_process");
  const at = (flag) => args[args.indexOf(flag) + 1];
  if (!at("-e").endsWith("faux.ts") || at("--model") !== "faux/main" || at("--mode") !== "json") {
    process.exit(2);
  }
  const script = JSON.parse(fs.readFileSync(process.env.HARNESS_SCRIPT, "utf8"));
  const call = script.providers.faux.steps[0].tools[0];
  const text = execFileSync("/bin/sh", ["-c", call.args.command], { encoding: "utf8" });
  const base = { toolCallId: "1", toolName: call.name };
  console.log(JSON.stringify({ type: "tool_execution_start", ...base, args: call.args }));
  const result = { content: [{ type: "text", text }] };
  console.log(JSON.stringify({ type: "tool_execution_end", ...base, result }));
}
"""
PACKAGES = (
    ("coding-agent", "pi-coding-agent"),
    ("tui", "pi-tui"),
    ("agent", "pi-agent-core"),
    ("ai", "pi-ai"),
)


def run(cwd: Path, env: dict[str, str], *args: str) -> str:
    """Run a real command and retain its diagnostics on failure.

    Parameters:
        cwd (Path): working directory.
        env (dict[str, str]): isolated environment; its `PATH` resolves the executable.
        *args (str): executable name followed by its arguments.

    Returns:
        str: combined stdout and stderr.

    Raises:
        subprocess.CalledProcessError: the command exited nonzero.
        subprocess.TimeoutExpired: the command ran past 90 seconds.
    """
    executable = shutil.which(args[0], path=env["PATH"])
    assert executable is not None, f"Missing executable: '{args[0]}'"
    return subprocess.check_output(
        [executable, *args[1:]], cwd=cwd, env=env, text=True, stderr=subprocess.STDOUT, timeout=90
    )


def write_package_json(path: Path, value: dict[str, object]) -> None:
    """Write a synthetic npm manifest.

    Parameters:
        path (Path): `package.json` destination; parents are created.
        value (dict[str, object]): manifest content.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value) + "\n")


def isolated_env(tmp_path: Path) -> dict[str, str]:
    """Build a command environment with private HOME, git and npm state.

    Parameters:
        tmp_path (Path): test-owned directory that holds the private home.

    Returns:
        dict[str, str]: the environment.
    """
    home = tmp_path / "home"
    home.mkdir()
    # NOTE(redd): the fixture deliberately builds its own PATH (interpreter bin, then inherited PATH).
    return {
        "PATH": str(Path(sys.executable).parent) + os.pathsep + os.environ["PATH"],
        "HOME": str(home),
        "TMPDIR": str(tmp_path),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": str(home / "gitconfig"),
        "GIT_AUTHOR_NAME": "Fixture",
        "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
        "GIT_COMMITTER_NAME": "Fixture",
        "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
        "npm_config_cache": str(home / "npm-cache"),
        "npm_config_userconfig": str(home / "npmrc"),
        "npm_config_globalconfig": str(home / "npm-globalrc"),
        "npm_config_registry": "http://127.0.0.1:9/",
        "npm_config_fetch_retries": "0",
    }


def write_core(core: Path, env: dict[str, str]) -> None:
    """Create the nested `git init` fixture core with four synthetic packages.

    Parameters:
        core (Path): directory to create, committed in its own repository.
        env (dict[str, str]): isolated environment.
    """
    core.mkdir(parents=True)
    run(core, env, "git", "init", "-q")
    write_package_json(core / "package.json", {"private": True, "scripts": {"build:offline": 'node -e ""'}})
    run(core, env, "npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund")
    for directory, name in PACKAGES:
        package_dir = core / "packages" / directory
        manifest: dict[str, object] = {"name": f"@earendil-works/{name}", "version": VERSION}
        if directory == "coding-agent":
            manifest["bin"] = {"pi": "dist/bundle/cli.js"}
            cli = package_dir / "dist/bundle/cli.js"
            cli.parent.mkdir(parents=True)
            cli.write_text(CORE_CLI.replace("__VERSION__", VERSION))
        write_package_json(package_dir / "package.json", manifest)
    run(core, env, "git", "add", ".")
    run(core, env, "git", "commit", "-qm", "Fixture core")


def write_owned_package(checkout: Path) -> None:
    """Create the one synthetic owned package with its prebuilt bridges.

    Parameters:
        checkout (Path): checkout root receiving the root manifest and package.
    """
    write_package_json(checkout / "package.json", {"private": True, "scripts": {"build": 'node -e ""'}})
    package_dir = checkout / "packages/computer-use"
    write_package_json(
        package_dir / "package.json",
        {"name": "@nredd/pi-computer-use", "version": "1.0.0", "pi": {"extensions": ["src/index.ts"]}},
    )
    (package_dir / "src").mkdir()
    (package_dir / "src/index.ts").write_text("export default () => {};\n")
    for arch in ("arm64", "x64"):
        bridge = package_dir / "prebuilt/macos" / arch / "bridge"
        bridge.parent.mkdir(parents=True)
        bridge.write_text("fixture\n")
    faux = checkout / "tests/integration/providers/faux.ts"
    faux.parent.mkdir(parents=True)
    faux.write_text("export default () => {};\n")


def write_release_stack(checkout: Path) -> None:
    """Copy the release tooling and narrow its stack to the synthetic package.

    Parameters:
        checkout (Path): checkout root receiving `release/`.
    """
    shutil.copytree(
        ROOT / "release",
        checkout / "release",
        ignore=shutil.ignore_patterns(
            ".venv", "__pycache__", ".pytest_cache", ".ruff_cache", ".ty_cache", ".coverage*"
        ),
    )
    stack_path = checkout / "release/stacks/personal.json"
    stack = json.loads(stack_path.read_text())
    stack["sources"] = ["npm:@nredd/pi-computer-use@1.0.0"]
    stack["disabled_extensions"] = {}
    stack_path.write_text(json.dumps(stack))
    write_runtime_locks(checkout, stack_path)


def write_runtime_locks(checkout: Path, stack_path: Path) -> None:
    """Rewrite the copied source runtime locks so they bind the narrowed synthetic stack.

    The graphs hold authentic-looking entries (valid SRI, allowed hosts) but no real bytes, which the
    offline `runtime-graph` stage never reads.

    Parameters:
        checkout (Path): checkout root whose `release/stacks/runtime-locks.json` is replaced.
        stack_path (Path): the narrowed `personal.json`.

    Raises:
        OSError: a stack or lock file cannot be read or written.
        ValueError: the narrowed stack or a synthetic graph fails validation.
    """
    stack = Stack.model_validate_json(stack_path.read_bytes())
    graphs: dict[str, dict[str, NpmGraph]] = {}
    for target in sorted(PLATFORMS):
        graphs[target] = {}
        for kind in ("core", "agent"):
            manifest = root_manifest(stack, kind)
            entries: dict[str, Any] = {"": {"dependencies": manifest["dependencies"]}}
            for name, spec in manifest["dependencies"].items():
                url = (
                    spec if spec.startswith("https:") else f"https://registry.npmjs.org/{name}/-/x-{spec}.tgz"
                )
                entries[f"node_modules/{name}"] = {
                    "version": "1.0.0" if spec.startswith("https:") else spec,
                    "resolved": url,
                    "integrity": "sha512-" + "A" * 86 + "==",
                }
            lock = {"lockfileVersion": 3, "packages": entries}
            graphs[target][kind] = NpmGraph(manifest=manifest, lock=lock)
    locks = RuntimeLocks(
        schema_version=1,
        stack_sha256=hashlib.sha256(canonical_stack_bytes(stack)).hexdigest(),
        platforms=graphs,
    )
    (checkout / "release/stacks/runtime-locks.json").write_text(locks.model_dump_json(indent=2) + "\n")


def fixture_checkout(tmp_path: Path, *, root_lockfile: bool = False) -> tuple[Path, dict[str, str]]:
    """Create a benign checkout and isolated command environment.

    Parameters:
        tmp_path (Path): test-owned directory.
        root_lockfile (bool): also commit a root `package-lock.json`, for consumers that run `npm ci`.

    Returns:
        tuple[Path, dict[str, str]]: the committed checkout and its environment.
    """
    env = isolated_env(tmp_path)
    checkout = tmp_path / "checkout"
    write_core(checkout / "forks/pi", env)
    write_owned_package(checkout)
    if root_lockfile:
        run(
            checkout,
            env,
            "npm",
            "install",
            "--package-lock-only",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
        )
    write_release_stack(checkout)
    run(checkout, env, "git", "init", "-q")
    run(checkout, env, "git", "add", ".")
    run(checkout, env, "git", "commit", "-qm", "Fixture checkout")
    return checkout, env


class Registry(BaseHTTPRequestHandler):
    """Serve only the synthetic model-data package on loopback."""

    archive = b""
    integrity = ""

    def do_GET(self) -> None:
        """Return fixture metadata or its actual npm tarball.

        Returns:
            None: the response is written to the socket, unknown paths get a 404.
        """
        if self.path.startswith("/" + MODEL_PACKAGE.replace("/", "%2f")):
            port = cast("ThreadingHTTPServer", self.server).server_port
            body = json.dumps(
                {
                    "name": MODEL_PACKAGE,
                    "versions": {
                        VERSION: {
                            "name": MODEL_PACKAGE,
                            "version": VERSION,
                            "dist": {
                                "tarball": f"http://127.0.0.1:{port}/model.tgz",
                                "integrity": self.integrity,
                            },
                        }
                    },
                }
            ).encode()
        elif self.path == "/model.tgz":
            body = self.archive
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        """Keep the fixture server quiet.

        Parameters:
            format (str): ignored log format.
            *args (object): ignored log arguments.
        """


@contextmanager
def model_registry(tmp_path: Path, env: dict[str, str]) -> Iterator[str]:
    """Serve the synthetic model-data package on loopback for the duration of the block.

    Parameters:
        tmp_path (Path): test-owned directory that holds the packed model package.
        env (dict[str, str]): isolated environment used to run `npm pack`.

    Yields:
        str: registry URL, with a trailing slash.
    """
    model = tmp_path / "model"
    write_package_json(model / "package.json", {"name": MODEL_PACKAGE, "version": VERSION})
    data_dir = model / "dist/providers/data"
    data_dir.mkdir(parents=True)
    (data_dir / "models.json").write_text("{}\n")
    packed = json.loads(run(model, env, "npm", "pack", "--ignore-scripts", "--json"))
    archive = (model / packed[0]["filename"]).read_bytes()
    handler = type(
        "FixtureRegistry",
        (Registry,),
        {
            "archive": archive,
            "integrity": "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode(),
        },
    )
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        server.timeout = 1
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/"
        finally:
            server.shutdown()
            thread.join(timeout=5)
            assert not thread.is_alive()
