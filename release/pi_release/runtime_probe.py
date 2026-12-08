"""Prove a checkout's source runtime locks resolve on this host through the installer's own step.

`pi-verify-host` runs this against the candidate checkout. It wraps the source-selected locks in the
promoted `dependency-graph.json` shape, parses them back as the installer does, and calls
`install.select_runtime`, so a host with no graph fails here exactly as `--packages-only` would.
Nothing is downloaded and no package code runs; tarball and byte replay stay in `runtime_lock --replay`.

References:
- https://github.com/nredd/pi-harness/issues/1710
"""

from __future__ import annotations

import argparse
import logging
import sys
from pathlib import Path

from pi_release.install import select_runtime
from pi_release.runtime_lock import SOURCE_LOCK, DependencyGraph, RuntimeLocks
from pi_release.stack import Stack

LOGGER = logging.getLogger(__name__)
STACK_FILE = "release/stacks/personal.json"
OK_LINE = "runtime-graph: ok"


def probe(root: Path, source_sha: str) -> dict[str, int]:
    """Select this host's graphs from the checkout's source locks via the promoted asset shape.

    Parameters:
        root (Path): harness checkout.
        source_sha (str): commit the asset claims to promote.

    Returns:
        dict[str, int]: graph kind -> locked package count.

    Raises:
        OSError: a source file cannot be read.
        ValueError: a file is malformed or the locks differ from the stack.
        RuntimeLockError: this OS and CPU have no graph.
    """
    stack = Stack.model_validate_json((root / STACK_FILE).read_bytes())
    runtime = RuntimeLocks.model_validate_json((root / SOURCE_LOCK).read_bytes())
    runtime.require_complete()
    asset = DependencyGraph(schema_version=1, source_sha=source_sha, runtime=runtime)
    parsed = DependencyGraph.model_validate_json(asset.model_dump_json())
    graphs = select_runtime(parsed, stack, source_sha)
    return {kind: len(graph.lock["packages"]) - 1 for kind, graph in sorted(graphs.items())}


def main(argv: list[str] | None = None) -> int:
    """Console entry point.

    Parameters:
        argv (list[str] | None): arguments, default `sys.argv[1:]`.

    Returns:
        int: 0 when this host has a bound graph, else 1.

    Raises:
        SystemExit: CLI arguments are invalid.
    """
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--source-sha", required=True)
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(message)s", stream=sys.stderr)
    try:
        counts = probe(args.root, args.source_sha)
    except (OSError, ValueError) as error:
        LOGGER.error(f"No runtime graph on this host: {error}")
        return 1
    LOGGER.info(f"runtime graphs: {counts}")
    sys.stdout.write(OK_LINE + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
