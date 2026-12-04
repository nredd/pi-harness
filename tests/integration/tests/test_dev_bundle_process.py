"""Exercise the real development bundle producer and installer plan.

References:
- https://github.com/nredd/pi-harness/issues/1633
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from typing import cast

ROOT = Path(__file__).resolve().parents[3]


def command(cwd: Path, env: dict[str, str], *args: str) -> str:
    """Run a real command and retain its diagnostics on failure."""
    executable = shutil.which(args[0], path=env["PATH"])
    assert executable is not None, f"Missing executable: {args[0]}"
    return subprocess.check_output(
        [executable, *args[1:]], cwd=cwd, env=env, text=True, stderr=subprocess.STDOUT, timeout=90
    )


def manifest(path: Path, value: dict[str, object]) -> None:
    """Write a synthetic npm manifest."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value) + "\n")


def fixture_checkout(tmp_path: Path) -> tuple[Path, dict[str, str]]:
    """Create a benign checkout and isolated command environment."""
    home = tmp_path / "home"
    home.mkdir()
    env = {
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
    checkout = tmp_path / "checkout"
    core = checkout / "forks/pi"
    core.mkdir(parents=True)
    command(core, env, "git", "init", "-q")
    manifest(core / "package.json", {"private": True, "scripts": {"build:offline": 'node -e ""'}})
    command(core, env, "npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund")
    for directory, name in (
        ("coding-agent", "pi-coding-agent"),
        ("tui", "pi-tui"),
        ("agent", "pi-agent-core"),
        ("ai", "pi-ai"),
    ):
        package = core / "packages" / directory
        data: dict[str, object] = {"name": f"@earendil-works/{name}", "version": "1.3.0"}
        if directory == "coding-agent":
            data["bin"] = {"pi": "dist/bundle/cli.js"}
            cli = package / "dist/bundle/cli.js"
            cli.parent.mkdir(parents=True)
            cli.write_text("#!/usr/bin/env node\nconsole.log('1.3.0');\n")
        manifest(package / "package.json", data)
    command(core, env, "git", "add", ".")
    command(core, env, "git", "commit", "-qm", "Fixture core")
    manifest(checkout / "package.json", {"private": True, "scripts": {"build": 'node -e ""'}})
    package = checkout / "packages/computer-use"
    manifest(
        package / "package.json",
        {"name": "@nredd/pi-computer-use", "version": "1.0.0", "pi": {"extensions": ["src/index.ts"]}},
    )
    (package / "src").mkdir()
    (package / "src/index.ts").write_text("export default () => {};\n")
    for arch in ("arm64", "x64"):
        bridge = package / "prebuilt/macos" / arch / "bridge"
        bridge.parent.mkdir(parents=True)
        bridge.write_text("fixture\n")
    shutil.copytree(
        ROOT / "release",
        checkout / "release",
        ignore=shutil.ignore_patterns(
            ".venv", "__pycache__", ".pytest_cache", ".ruff_cache", ".ty_cache", ".coverage*"
        ),
    )
    stack = checkout / "release/stacks/personal.json"
    data = json.loads(stack.read_text())
    data["sources"] = ["npm:@nredd/pi-computer-use@1.0.0"]
    data["disabled_extensions"] = {}
    stack.write_text(json.dumps(data))
    command(checkout, env, "git", "init", "-q")
    command(checkout, env, "git", "add", ".")
    command(checkout, env, "git", "commit", "-qm", "Fixture checkout")
    return checkout, env


def test_real_dev_bundle_installer_plan(tmp_path: Path) -> None:
    """Pack a synthetic Gitlinked checkout and plan its one owned package."""
    checkout, env = fixture_checkout(tmp_path)
    model = tmp_path / "model"
    manifest(model / "package.json", {"name": "@earendil-works/pi-ai", "version": "1.3.0"})
    data_dir = model / "dist/providers/data"
    data_dir.mkdir(parents=True)
    (data_dir / "models.json").write_text("{}\n")
    packed = json.loads(command(model, env, "npm", "pack", "--ignore-scripts", "--json"))
    archive = (model / packed[0]["filename"]).read_bytes()
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode()

    class Registry(BaseHTTPRequestHandler):
        """Serve only the synthetic model-data package on loopback."""

        def do_GET(self) -> None:
            """Return fixture metadata or its actual npm tarball."""
            if self.path.startswith("/@earendil-works%2fpi-ai"):
                url = f"http://127.0.0.1:{cast('ThreadingHTTPServer', self.server).server_port}/model.tgz"
                body = json.dumps(
                    {
                        "name": "@earendil-works/pi-ai",
                        "versions": {
                            "1.3.0": {
                                "name": "@earendil-works/pi-ai",
                                "version": "1.3.0",
                                "dist": {"tarball": url, "integrity": integrity},
                            }
                        },
                    }
                ).encode()
            elif self.path == "/model.tgz":
                body = archive
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            """Keep the fixture server quiet."""

    bundle = tmp_path / "bundle"
    with ThreadingHTTPServer(("127.0.0.1", 0), Registry) as server:
        server.timeout = 1
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        env["npm_config_registry"] = f"http://127.0.0.1:{server.server_port}/"
        try:
            command(checkout, env, "pi-dev-bundle", "--root", str(checkout), "--output", str(bundle))
        finally:
            server.shutdown()
            thread.join(timeout=5)
            assert not thread.is_alive()
    env["PATH"] = str(bundle / "core/node_modules/.bin") + os.pathsep + env["PATH"]
    output = command(
        checkout, env, "pi-stack-install", "--packages-only", "--dev-bundle", str(bundle), "--plan"
    )
    assert "packages in order:" in output
    assert "npm:@nredd/pi-computer-use@1.0.0" in output
    assert "install 1 packages in stack order" in output
