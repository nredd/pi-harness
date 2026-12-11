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


def test_runtime_graph_keeps_only_the_two_ubuntu_cells() -> None:
    """Keep hosted Ubuntu ARM and x86_64 with their modeled userlands, not Debian ARM."""
    path = ROOT / ".github/workflows/runtime-graph.yml"
    job = yaml.safe_load(path.read_text())["jobs"]["graph"]
    assert job["runs-on"] == "${{ matrix.runner }}"
    cells = job["strategy"]["matrix"]["include"]
    assert sorted(
        (cell["machine"], cell["runner"], cell["userland"], cell["container"]) for cell in cells
    ) == [
        ("aarch64", "ubuntu-24.04-arm", "ubuntu-24.04", ""),
        ("x86_64", "ubuntu-24.04", "ubuntu-22.04", "ubuntu:22.04"),
    ]
