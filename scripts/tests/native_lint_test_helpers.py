"""Shared prerequisites for tests that invoke isolated native tools."""

from __future__ import annotations

import os
from pathlib import Path

import pytest


def require_native_tools(prefix: Path, names: tuple[str, ...]) -> None:
    """Skip absent isolated tools locally, leaving CI to fail normally."""
    if os.environ.get("CI") or os.environ.get("GITHUB_ACTIONS"):
        return
    missing = [name for name in names if not any(path.is_file() for path in (prefix / name).rglob(name))]
    if missing:
        pytest.skip(f"Missing isolated native tools: {', '.join(missing)}; run make install-lint-tools")
