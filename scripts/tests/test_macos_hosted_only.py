"""Contract tests for hosted-only macOS CI routing."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import runner_pools


def test_macos_cells_are_not_routed_to_a_pool() -> None:
    """macOS cells never consume self-hosted capacity; Linux routing is unchanged."""
    cells = [("owned", "macos-14", "ts"), ("owned", "ubuntu-24.04", "ts")]
    assert set(runner_pools.POOLS) == {"pi-linux"}
    assert runner_pools.cell_pool("owned shard (macos-14, ts)") is None
    assert runner_pools.assign_cells(cells, {"pi-linux": 2}) == {cells[1]: "pi-linux"}
