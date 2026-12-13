"""Assembled direct/routed child compaction against the built owned subagents package on stock Pi.

References:
    https://github.com/nredd/pi-harness/issues/1020
    https://github.com/nredd/pi-harness/issues/751
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

from harness.sandbox import build_sandbox

ROOT = Path(__file__).resolve().parents[4]


def test_stock_child_compaction(tmp_path: Path) -> None:
    """Run the direct and routed child-compaction probe without inherited credentials.

    Parameters:
        tmp_path (Path): Private scenario directory.
    """
    node = shutil.which("node")
    assert node is not None, "Child compaction requires Node on PATH"
    assert (ROOT / "packages/subagents/dist/index.ts").is_file(), "Run `make build` before child probes"
    box = build_sandbox(tmp_path / "stock")
    probes = ROOT / "tests/integration/probes"
    result = subprocess.run(
        [
            node,
            str(ROOT / "scripts/run-vitest.ts"),
            "node",
            "--config",
            str(probes / "vitest.compaction.config.ts"),
            "--root",
            str(probes),
        ],
        cwd=ROOT,
        env=box.env(
            {
                "USERPROFILE": str(box.home),
                "PI_NO_LOCAL_LLM": "1",
                "JITI_FS_CACHE": "false",
                "AWS_EC2_METADATA_DISABLED": "true",
                "GIT_TERMINAL_PROMPT": "0",
            }
        ),
        capture_output=True,
        text=True,
        timeout=250,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
