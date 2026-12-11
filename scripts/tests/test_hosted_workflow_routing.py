"""Contract tests for GitHub-hosted workflow routing."""

from __future__ import annotations

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
HOSTED = {"ubuntu-24.04", "ubuntu-24.04-arm", "xcode-27", "windows-2025"}


def test_every_workflow_runner_is_hosted() -> None:
    """Pin every dynamic runner expression and every static matrix runner."""
    expressions = {
        "${{ matrix.os == 'xcode-27' && 'xcode-27' || 'ubuntu-24.04' }}",
        "${{ matrix.runner }}",
        "${{ needs.classify.result == 'success' && "
        "fromJSON(needs.classify.outputs.plan || '{}')[format('contracts ({0})', matrix.os)].run "
        "&& matrix.os == 'macos-14' && 'xcode-27' || 'ubuntu-24.04' }}",
        "${{ needs.classify.result == 'success' && "
        "fromJSON(needs.classify.outputs.plan || '{}')[format('stack ({0}, {1})', "
        "matrix.os, matrix.stack)].run && matrix.os == 'macos-14' && 'xcode-27' || 'ubuntu-24.04' }}",
        "${{ startsWith(github.ref_name, '@nredd/pi-computer-use@') && 'xcode-27' || 'ubuntu-24.04' }}",
    }
    workflows = ROOT / ".github/workflows"
    for path in (*workflows.glob("*.yml"), *workflows.glob("*.yaml")):
        workflow = yaml.safe_load(path.read_text())
        for job in workflow["jobs"].values():
            runner = job.get("runs-on")
            if runner is None:
                continue
            assert isinstance(runner, str), path
            assert runner in HOSTED or runner in expressions, (path, runner)
            matrix = job.get("strategy", {}).get("matrix", {})
            if runner == "${{ matrix.runner }}":
                assert set(matrix) == {"include"}
                assert all(cell["runner"] in HOSTED for cell in matrix["include"])


def test_runtime_graph_keeps_ubuntu_arm_without_debian_arm() -> None:
    """Keep the Ubuntu ARM cell while dropping the Debian ARM cell."""
    path = ROOT / ".github/workflows/runtime-graph.yml"
    cells = yaml.safe_load(path.read_text())["jobs"]["graph"]["strategy"]["matrix"]["include"]
    assert any(cell["machine"] == "aarch64" and cell["userland"] == "ubuntu-24.04" for cell in cells)
    assert not any(cell["machine"] == "aarch64" and cell["userland"].startswith("debian") for cell in cells)
