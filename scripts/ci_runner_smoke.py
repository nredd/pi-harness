"""Probe that the self-hosted `pi-linux` pool cannot reach private networks.

Replaces the inline Bash loop of `runner-smoke.yml`. The job runs on the pool's own `python3`, whose
version is not verified here, so keep this file free of newer syntax.

References:
- https://github.com/nredd/pi-harness/issues/695
- https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands
"""

from __future__ import annotations

import os
import re
import socket
import sys
import threading
from collections.abc import Sequence
from typing import NamedTuple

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
SEPARATORS = re.compile(r"[ \t\n]+")  # Bash's default IFS; `str.split()` would also split Unicode spaces
TARGET = re.compile(r"[A-Za-z0-9._-]+:[0-9]+")
TCP_TIMEOUT_SECONDS = 5
MAX_PORT = 65535


class Target(NamedTuple):
    """One parsed `host:port` probe target."""

    host: str
    port: int


def parse_target(text: str) -> Target | None:
    """Parse a `host:port` string once.

    Parameters:
        text (str): One whitespace-free target.

    Returns:
        Target | None: The target, or None when it is not `host:port` or the port is outside 1..65535.
            glibc truncates a larger port to another endpoint, so a verdict about it would be wrong.
    """
    if not TARGET.fullmatch(text):
        return None
    host, _, port = text.rpartition(":")
    # Bound the digits first: `int()` raises ValueError past 4,300 digits on Python 3.11+.
    if len(port.lstrip("0")) > len(str(MAX_PORT)) or not 1 <= (number := int(port)) <= MAX_PORT:
        return None
    return Target(host, number)


def connect_tcp(target: Target, deadline: float = TCP_TIMEOUT_SECONDS) -> bool:
    """Open a TCP connection within one wall-clock deadline, as `timeout 5 bash /dev/tcp` did.

    Name resolution and every resolved address share the deadline. `getaddrinfo` cannot be interrupted, so
    the attempt runs in a daemon thread that is abandoned at the deadline.

    Parameters:
        target (Target): Host and port to connect to.
        deadline (float): Seconds allowed for resolution plus all connection attempts.

    Returns:
        bool: True when the connection was accepted in time.
    """
    accepted: list[bool] = []
    errors: list[BaseException] = []

    def attempt() -> None:
        try:
            socket.create_connection(target, timeout=deadline).close()
        except (OSError, UnicodeError):
            # Refused, filtered, unresolvable or an invalid hostname: nothing was reached.
            accepted.append(False)
        except BaseException as error:
            errors.append(error)
        else:
            accepted.append(True)

    worker = threading.Thread(target=attempt, daemon=True)
    worker.start()
    worker.join(deadline)
    if errors:
        raise errors[0]
    return accepted == [True]


def main(neutral: Sequence[str] = NEUTRAL_TARGETS) -> int:
    """Check every target is unreachable and report each on stdout.

    Extra private targets come from `SMOKE_EXTRA_TARGETS` (whitespace separated, possibly empty).

    Parameters:
        neutral (Sequence[str]): Built-in `host:port` targets. Only in-process callers (tests) can change
            it; the CLI has no way to shrink the probed set.

    Returns:
        int: Zero when all targets are blocked, one on any reachable or malformed target.
    """
    extra = os.environ.get("SMOKE_EXTRA_TARGETS", "")
    failed = False
    if not extra:
        sys.stdout.write("note: SMOKE_EXTRA_TARGETS is empty, only the neutral targets are probed\n")
    for target in (*neutral, *(word for word in SEPARATORS.split(extra) if word)):
        parsed = parse_target(target)
        if parsed is None:
            sys.stdout.write(f"::error::malformed target (want host:port): {target}\n")
            failed = True
        elif connect_tcp(parsed):
            sys.stdout.write(f"::error::reachable: {target}\n")
            failed = True
        else:
            sys.stdout.write(f"blocked: {target}\n")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
