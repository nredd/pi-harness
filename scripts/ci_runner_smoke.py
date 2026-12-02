"""Probe that a self-hosted runner pool cannot reach private networks or the owner's home.

Replaces the inline Bash of `runner-smoke.yml`. The smoke jobs run on the pools' own `python3`, which
may be older than the hosted runner's, so keep this file free of newer syntax.

References:
- https://github.com/nredd/pi-harness/issues/695
- https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands
"""

from __future__ import annotations

import argparse
import os
import re
import socket
import subprocess
import sys
from collections.abc import Callable, Sequence
from pathlib import Path

# Neutral boundary addresses of each private range, the shared-address DNS address and cloud metadata.
NEUTRAL_TARGETS = (
    "10.0.0.1:80",
    "172.16.0.1:80",
    "192.168.0.1:80",
    "192.168.255.254:22",
    "100.64.0.1:22",
    "100.100.100.100:22",
    "169.254.169.254:80",
)
TARGET = re.compile(r"[A-Za-z0-9._-]+:[0-9]+")
NC = "/usr/bin/nc"
TCP_TIMEOUT_SECONDS = 5
NC_TIMEOUT_SECONDS = 3

Connector = Callable[[str, str], bool]


def connect_tcp(host: str, port: str) -> bool:
    """Open a TCP connection, as Bash's `/dev/tcp` did on Linux.

    Parameters:
        host (str): Hostname or address.
        port (str): Decimal port.

    Returns:
        bool: True when the connection was accepted.
    """
    try:
        socket.create_connection((host, int(port)), timeout=TCP_TIMEOUT_SECONDS).close()
    except (OSError, OverflowError, UnicodeError):
        # Refused, filtered, unresolvable or an out-of-range port: nothing was reached.
        return False
    return True


def connect_nc(host: str, port: str) -> bool:
    """Probe with the macOS `nc`, whose connect timeout is a flag.

    Parameters:
        host (str): Hostname or address.
        port (str): Decimal port.

    Returns:
        bool: True when `nc` reported a connection.

    Raises:
        OSError: `nc` could not be run, which must not read as `blocked`.
    """
    result = subprocess.run(
        [NC, "-z", "-G", str(NC_TIMEOUT_SECONDS), host, port],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    return result.returncode == 0


CONNECTORS: dict[str, Connector] = {"tcp": connect_tcp, "nc": connect_nc}


def probe_networks(neutral: Sequence[str], extra: str, connect: Connector) -> int:
    """Check every target is unreachable and report each on stdout.

    Parameters:
        neutral (Sequence[str]): Built-in `host:port` targets.
        extra (str): Whitespace-separated private extra targets, possibly empty.
        connect (Connector): Returns True when a target is reachable.

    Returns:
        int: Zero when all targets are blocked, one on any reachable or malformed target.
    """
    failed = False
    if not extra:
        sys.stdout.write("note: SMOKE_EXTRA_TARGETS is empty, only the neutral targets are probed\n")
    for target in (*neutral, *extra.split()):
        if not TARGET.fullmatch(target):
            sys.stdout.write(f"::error::malformed target (want host:port): {target}\n")
            failed = True
            continue
        host, _, port = target.rpartition(":")
        if connect(host, port):
            sys.stdout.write(f"::error::reachable: {target}\n")
            failed = True
        else:
            sys.stdout.write(f"blocked: {target}\n")
    return 1 if failed else 0


def probe_home(home: str) -> int:
    """Check the owner's home directory cannot be listed.

    Parameters:
        home (str): Directory to probe, or empty to skip.

    Returns:
        int: Zero when skipped or unreadable, one when missing or readable.
    """
    if not home:
        sys.stdout.write("note: SMOKE_OWNER_HOME is empty, skipping the home probe\n")
        return 0
    if not Path(home).is_dir():
        sys.stdout.write("::error::SMOKE_OWNER_HOME is not a directory on this runner\n")
        return 1
    try:
        list(Path(home).iterdir())
    except OSError:
        sys.stdout.write("blocked: owner home\n")
        return 0
    sys.stdout.write("::error::can read the owner home\n")
    return 1


def main(argv: Sequence[str] | None = None) -> int:
    """Run one probe from the workflow's environment.

    Parameters:
        argv (Sequence[str] | None): Arguments; defaults to `sys.argv[1:]`.

    Returns:
        int: The probe's exit status.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    networks = commands.add_parser("networks", help="require private targets to be unreachable")
    networks.add_argument("--connector", choices=sorted(CONNECTORS), required=True)
    networks.add_argument("--neutral-target", action="append", help="replace the built-in neutral targets")
    commands.add_parser("home", help="require the owner home to be unreadable")
    args = parser.parse_args(argv)
    if args.command == "home":
        return probe_home(os.environ.get("SMOKE_OWNER_HOME", ""))
    neutral = tuple(args.neutral_target) if args.neutral_target else NEUTRAL_TARGETS
    try:
        return probe_networks(neutral, os.environ.get("SMOKE_EXTRA_TARGETS", ""), CONNECTORS[args.connector])
    except OSError as error:
        sys.stdout.write(f"::error::cannot run the {args.connector} probe: {error}\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
