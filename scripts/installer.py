"""Build the current Git commit in a new directory for dotfiles to activate."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tarfile
import tempfile
from collections.abc import Sequence
from pathlib import Path

CLI = Path("node_modules/.bin/pi")


def verify(root: Path, home: Path) -> list[Path]:
    """Check the stock executable and each extension entry in the staged workspace."""
    expected = json.loads((root / "package.json").read_text())["overrides"]["@earendil-works/pi-coding-agent"]
    result = subprocess.run(
        [str(root / CLI), "--version"],
        cwd=root,
        env={
            "PATH": os.environ["PATH"],
            "HOME": str(home),
            "PI_CODING_AGENT_DIR": str(home / "agent"),
            "PI_OFFLINE": "1",
        },
        check=True,
        text=True,
        stdout=subprocess.PIPE,
    )
    if result.stdout.strip() != expected:
        raise ValueError(f"expected stock Pi {expected}")
    packages = []
    for manifest in sorted(root.glob("packages/*/package.json")):
        entries = json.loads(manifest.read_text()).get("pi", {}).get("extensions", [])
        if entries:
            for entry in entries:
                if not (manifest.parent / entry).is_file():
                    raise ValueError(f"missing extension entry in {manifest.parent.name}: {entry}")
            packages.append(manifest.parent.relative_to(root))
    if not packages:
        raise ValueError("no Pi extensions in checkout")
    return packages


def install(prefix: Path) -> dict[str, object]:
    """Stage beside the destination so one rename makes a completed install visible."""
    if prefix.exists(follow_symlinks=False):
        raise FileExistsError(f"choose a new installation directory: {prefix}")
    revision = subprocess.run(
        ["git", "rev-parse", "--verify", "HEAD"], text=True, check=True, stdout=subprocess.PIPE
    ).stdout.strip()
    prefix.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=prefix.parent) as temp:
        stage = Path(temp)
        archive = stage / "checkout.tar"
        subprocess.run(["git", "archive", "--output", str(archive), revision], check=True)
        root = stage / "checkout"
        with tarfile.open(archive) as source:
            source.extractall(root, filter="data")
        # The doctor must work offline after the staged directory moves to its final path.
        env = {**os.environ, "UV_PROJECT": ".", "UV_PROJECT_ENVIRONMENT": ".venv", "VIRTUAL_ENV": ""}
        for args in (["uv", "venv", "--relocatable", ".venv"], ["uv", "sync", "--no-dev"]):
            subprocess.run(args, cwd=root, env=env, check=True, stdout=sys.stderr)
        subprocess.run(
            ["npm", "ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
            cwd=root,
            check=True,
            stdout=sys.stderr,
        )
        subprocess.run(["npm", "run", "build"], cwd=root, check=True, stdout=sys.stderr)
        packages = verify(root, stage)
        root.rename(prefix)
    return {
        "revision": revision,
        "root": str(prefix),
        "cli": str(prefix / CLI),
        "packages": [str(prefix / package) for package in packages],
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prefix", required=True, type=Path, help="new installation directory")
    parser.add_argument(
        "--json", action="store_true", help="print the revision, root, CLI and extension paths"
    )
    args = parser.parse_args(argv)
    try:
        result = install(args.prefix.expanduser().absolute())
    except (OSError, ValueError, KeyError, tarfile.TarError, subprocess.CalledProcessError) as error:
        print(f"pi-harness installation failed: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result) if args.json else result["root"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
