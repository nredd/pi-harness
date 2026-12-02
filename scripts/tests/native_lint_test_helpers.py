"""Shared prerequisites for tests that invoke isolated native tools."""

from __future__ import annotations

import os
from pathlib import Path

import pytest


def require_native_tools(prefix: Path, names: tuple[str, ...]) -> dict[str, Path]:
    """Resolve smoke test prerequisites without falling back to PATH.

    Parameters:
        prefix (Path): Isolated native tool installation.
        names (tuple[str, ...]): Only the tools needed by the smoke test.
    Returns:
        dict[str, Path]: Unique executable paths keyed by tool name.
    """
    tools = {}
    missing = []
    for name in names:
        matches = [path for path in (prefix / name).rglob(name) if path.is_file()]
        if not matches:
            missing.append(name)
        elif len(matches) == 1:
            tools[name] = matches[0].resolve()
        else:
            pytest.fail(f"Expected one isolated '{name}', found '{len(matches)}'")
    if missing:
        reason = f"Missing isolated native tools: {', '.join(missing)}; run make install-lint-tools"
        if "CI" in os.environ or "GITHUB_ACTIONS" in os.environ:
            pytest.fail(reason)
        pytest.skip(reason)
    return tools
