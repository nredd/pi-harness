"""Session hooks of this environment, loaded through `PYTEST_ADDOPTS`."""

from __future__ import annotations

import contextlib
import os
from pathlib import Path


def pytest_sessionstart() -> None:
    """Note that a session started."""
    if path := os.environ.get("FIXTURE_CACHE"):
        with contextlib.suppress(OSError), Path(path).open("a") as cache:
            cache.write("session\n")
