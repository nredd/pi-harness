"""Run a redacted, non-installing acceptance probe on the current host.

References:
    https://docs.python.org/3/library/subprocess.html
"""

from __future__ import annotations

import json
import os
import platform
import plistlib
import re
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STAGES = ("setup", "host-facts", "source", "dev-bundle", "installer-plan", "doctor", "tool-smoke")
FACTS = {
    "system": frozenset({"Linux", "Darwin"}),
    "machine": frozenset({"arm64", "aarch64", "x86_64"}),
    "wsl": frozenset({"yes", "no", "unknown"}),
    "filesystem": frozenset({"ext2/ext3", "ext4", "apfs", "overlayfs", "tmpfs", "9p", "drvfs"}),
}
UMASK = re.compile(r"[0-7]{4}\Z")
SHA = re.compile(r"[0-9a-f]{40}\Z")


def report(facts: dict[str, str], run: Callable[[str], bool]) -> int:
    """Print only approved facts and stage outcomes; stop on the first failure."""
    for key in ("system", "machine", "wsl", "umask", "filesystem", "commit"):
        value = facts.get(key, "")
        allowed = (
            bool(UMASK.fullmatch(value))
            if key == "umask"
            else bool(SHA.fullmatch(value))
            if key == "commit"
            else value in FACTS[key]
        )
        print(f"{key}: {value if allowed else 'unknown'}", flush=True)
    for stage in STAGES:
        try:
            passed = run(stage)
        except Exception:
            passed = False
        if not passed:
            print(f"FAIL: {stage}", flush=True)
            return 1
        print(f"PASS: {stage}", flush=True)
    return 0


def execute(
    argv: list[str], *, env: dict[str, str], cwd: Path, timeout: int = 3600
) -> subprocess.CompletedProcess[str] | None:
    """Run argv without a shell, retaining output privately for validation only."""
    try:
        return subprocess.run(
            argv, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout, check=False
        )
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return None


def mountpoint(path: str) -> str | None:
    """Find the containing mount for a path without exposing its name."""
    try:
        current = Path(path).resolve(strict=True)
        while not current.is_mount():
            current = current.parent
        return str(current)
    except (OSError, RuntimeError):
        return None


def facts(env: dict[str, str]) -> dict[str, str]:
    """Collect host facts without exposing paths, hostnames, or command diagnostics."""
    system = platform.system()
    mask = os.umask(0)
    os.umask(mask)
    home = env.get("HOME", "")
    filesystem = "unknown"
    tool = shutil.which("diskutil" if system == "Darwin" else "stat")
    target = mountpoint(home) if system == "Darwin" and home else home
    if tool and target:
        args = [tool, "info", "-plist", target] if system == "Darwin" else [tool, "-f", "-c", "%T", target]
        fs = execute(args, env=env, cwd=ROOT, timeout=10)
        if fs and fs.returncode == 0:
            if system == "Darwin":
                try:
                    info = plistlib.loads(fs.stdout.encode())
                    filesystem = str(info.get("FilesystemType", "unknown"))
                except (ValueError, TypeError, AttributeError):
                    pass
            else:
                filesystem = fs.stdout.strip()
    release = platform.release().lower()
    return {
        "system": system,
        "machine": platform.machine(),
        "wsl": "yes"
        if system == "Linux" and "microsoft" in release
        else "no"
        if system in {"Linux", "Darwin"}
        else "unknown",
        "umask": f"{mask:04o}",
        "filesystem": filesystem,
    }


def main() -> int:
    """Build and probe in disposable scratch; never forward subprocess output."""
    env = dict(os.environ)
    uv, node, git, mktemp = (shutil.which(name) for name in ("uv", "node", "git", "mktemp"))
    host = facts(env)
    if not uv or not node or not git or not mktemp:
        return report(host, lambda _: False)
    revision = execute([git, "rev-parse", "HEAD"], env=env, cwd=ROOT, timeout=10)
    if revision and revision.returncode == 0:
        host["commit"] = revision.stdout.strip()
    temp = execute([mktemp, "-d"], env=env, cwd=ROOT, timeout=10)
    if not temp or temp.returncode != 0:
        return report(host, lambda _: False)
    scratch = Path(temp.stdout.strip())
    bundle = scratch / "bundle"
    env["UV_PROJECT_ENVIRONMENT"] = str(scratch / "venv")

    def run(stage: str) -> bool:
        """Run one named stage, keeping its output private."""
        if stage in {"setup", "host-facts"}:
            return stage == "setup" or (
                all(host.get(key) in FACTS[key] for key in ("system", "machine", "filesystem"))
                and host.get("wsl") in {"yes", "no"}
                and bool(UMASK.fullmatch(host.get("umask", "")))
            )
        if stage == "source":
            result = execute(
                [git, "status", "--porcelain", "--untracked-files=normal"], env=env, cwd=ROOT, timeout=30
            )
            return (
                bool(SHA.fullmatch(host.get("commit", "")))
                and result is not None
                and result.returncode == 0
                and not result.stdout.strip()
            )
        if stage == "dev-bundle":
            argv = [
                uv,
                "run",
                "--locked",
                "--project",
                str(ROOT / "release"),
                "pi-dev-bundle",
                "--root",
                str(ROOT),
                "--output",
                str(bundle),
            ]
        elif stage == "installer-plan":
            argv = [
                uv,
                "run",
                "--locked",
                "--project",
                str(bundle / "release"),
                "pi-stack-install",
                "--packages-only",
                "--dev-bundle",
                str(bundle),
                "--plan",
            ]
        elif stage == "doctor":
            argv = [uv, "run", "--locked", "--project", str(bundle / "release"), "pi-doctor", "--dev-bundle"]
        else:
            script = scratch / "faux.json"
            script.write_text(
                json.dumps(
                    {
                        "providers": {
                            "faux": {
                                "models": ["main"],
                                "steps": [
                                    {
                                        "tools": [
                                            {"name": "bash", "args": {"command": "printf HOST_SMOKE_OK"}}
                                        ]
                                    },
                                    {"text": "done"},
                                ],
                            }
                        }
                    }
                )
            )
            smoke_env = env | {"HARNESS_SCRIPT": str(script), "PI_CODING_AGENT_DIR": str(scratch / "agent")}
            argv = [
                node,
                str(bundle / "core/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
                "--no-extensions",
                "-e",
                str(ROOT / "tests/integration/providers/faux.ts"),
                "--model",
                "faux/main",
                "--no-session",
                "--mode",
                "json",
                "-p",
                "smoke",
            ]
            result = execute(argv, env=smoke_env, cwd=scratch, timeout=120)
            if not result or result.returncode:
                return False
            try:
                events = [json.loads(line) for line in result.stdout.splitlines()]
            except json.JSONDecodeError:
                return False
            return any(
                isinstance(event, dict)
                and event.get("type") == "tool_execution_end"
                and event.get("toolName") == "bash"
                and event.get("isError") is False
                and "HOST_SMOKE_OK" in json.dumps(event.get("result"))
                for event in events
            )
        result = execute(argv, env=env, cwd=ROOT)
        return result is not None and result.returncode == 0

    status = report(host, run)
    try:
        shutil.rmtree(scratch)
    except OSError:
        print("FAIL: cleanup", flush=True)
        return 1
    return status


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("FAIL: setup", flush=True)
        raise SystemExit(1) from None
