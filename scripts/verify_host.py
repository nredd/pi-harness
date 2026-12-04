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
STAGES = ("setup", "host-facts", "source", "checkout", "dev-bundle", "installer-plan", "doctor", "tool-smoke")
FACTS = {
    "system": frozenset({"Linux", "Darwin"}),
    "machine": frozenset({"arm64", "aarch64", "x86_64"}),
    "wsl": frozenset({"1", "2", "no", "unknown"}),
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


def mountpoint(path: str, env: dict[str, str]) -> str | None:
    """Ask df for the mounted volume containing a path, including macOS firmlinks."""
    df = shutil.which("df")
    if not df:
        return None
    result = execute([df, "-P", path], env=env, cwd=ROOT, timeout=10)
    if not result or result.returncode:
        return None
    lines = result.stdout.splitlines()
    columns = lines[-1].split(None, 5) if len(lines) >= 2 else []
    return columns[5] if len(columns) == 6 and columns[5].startswith("/") else None


def facts(env: dict[str, str]) -> dict[str, str]:
    """Collect host facts without exposing paths, hostnames, or command diagnostics."""
    system = platform.system()
    mask = os.umask(0)
    os.umask(mask)
    home = env.get("HOME", "")
    filesystem = "unknown"
    tool = shutil.which("diskutil" if system == "Darwin" else "stat")
    target = mountpoint(home, env) if system == "Darwin" and home else home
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
        "wsl": "2"
        if system == "Linux" and release.endswith("-microsoft-standard-wsl2")
        else "1"
        if system == "Linux" and release.endswith("-microsoft")
        else "unknown"
        if system == "Linux" and ("microsoft" in release or "WSL_INTEROP" in env or "WSL_DISTRO_NAME" in env)
        else "no"
        if system in {"Linux", "Darwin"}
        else "unknown",
        "umask": f"{mask:04o}",
        "filesystem": filesystem,
    }


def smoke_passed(result: subprocess.CompletedProcess[str] | None) -> bool:
    """Require a successful JSON tool result with the expected marker."""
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


def main() -> int:
    """Build and probe in disposable scratch; never forward subprocess output."""
    env = dict(os.environ)
    uv, node, git, mktemp, npm = (shutil.which(name) for name in ("uv", "node", "git", "mktemp", "npm"))
    host = facts(env)
    if not uv or not node or not git or not mktemp or not npm:
        return report(host, lambda _: False)
    revision = execute([git, "rev-parse", "HEAD"], env=env, cwd=ROOT, timeout=10)
    if revision and revision.returncode == 0:
        host["commit"] = revision.stdout.strip()
    temp = execute([mktemp, "-d"], env=env, cwd=ROOT, timeout=10)
    if not temp or temp.returncode != 0:
        return report(host, lambda _: False)
    scratch = Path(temp.stdout.strip())
    bundle = scratch / "bundle"
    checkout = scratch / "checkout"
    env["UV_PROJECT_ENVIRONMENT"] = str(scratch / "venv")

    def run(stage: str) -> bool:
        """Run one named stage, keeping its output private."""
        if stage in {"setup", "host-facts"}:
            return stage == "setup" or (
                all(host.get(key) in FACTS[key] for key in ("system", "machine", "filesystem"))
                and host.get("wsl") in {"1", "2", "no"}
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
        if stage == "checkout":
            commands = [
                [git, "clone", "--no-hardlinks", "--no-local", str(ROOT), str(checkout)],
                [git, "-C", str(checkout), "checkout", "--detach", host["commit"]],
                [git, "-C", str(checkout), "submodule", "update", "--init", "--", "forks/pi"],
                [npm, "ci", "--ignore-scripts", "--prefix", str(checkout)],
            ]
            return all(
                (result := execute(cmd, env=env, cwd=scratch)) is not None and result.returncode == 0
                for cmd in commands
            )
        if stage == "dev-bundle":
            argv = [
                uv,
                "run",
                "--locked",
                "--project",
                str(checkout / "release"),
                "pi-dev-bundle",
                "--root",
                str(checkout),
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
            home = scratch / "home"
            home.mkdir()
            smoke_env = {
                "PATH": env.get("PATH", ""),
                "HOME": str(home),
                "XDG_CONFIG_HOME": str(home / ".config"),
                "XDG_DATA_HOME": str(home / ".local/share"),
                "XDG_CACHE_HOME": str(home / ".cache"),
                "TMPDIR": str(scratch),
                "PI_OFFLINE": "1",
                "PI_NO_LOCAL_LLM": "1",
                "HARNESS_SCRIPT": str(script),
                "PI_CODING_AGENT_DIR": str(scratch / "agent"),
            }
            argv = [
                node,
                str(bundle / "core/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
                "--no-extensions",
                "-e",
                str(checkout / "tests/integration/providers/faux.ts"),
                "--model",
                "faux/main",
                "--no-session",
                "--mode",
                "json",
                "-p",
                "smoke",
            ]
            return smoke_passed(execute(argv, env=smoke_env, cwd=scratch, timeout=120))
        result = execute(argv, env=env, cwd=ROOT)
        return bool(
            result is not None
            and result.returncode == 0
            and (
                stage != "installer-plan"
                or (
                    "packages in order:" in result.stderr
                    and "Packages only:" in result.stderr
                    and "Never touched:" in result.stderr
                )
            )
        )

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
