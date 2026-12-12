"""Pin the hosted upstream smoke workflow to its credential-free, sentinel-first boundary.

References:
- https://github.com/nredd/pi-harness/issues/1716
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github/workflows/upstream-smoke.yml"
SENTINEL = "Prove the sentinel boundary"
STOCK = "Run the digest-verified stock runtime in the proven boundary"
SHA256 = re.compile(r"[0-9a-f]{64}")


def load() -> dict[Any, Any]:
    """Parse the workflow; PyYAML reads the `on` key as boolean True.

    Returns:
        dict[Any, Any]: The parsed workflow.
    """
    return yaml.safe_load(WORKFLOW.read_text())


def steps() -> list[dict[str, Any]]:
    """Return the single job's steps.

    Returns:
        list[dict[str, Any]]: Steps in execution order.
    """
    return load()["jobs"]["stock"]["steps"]


def test_triggers_are_dispatch_and_path_filtered_pull_requests() -> None:
    """Only a dispatch or a PR touching the smoke inputs queues the hosted job."""
    on = load()[True]
    assert set(on) == {"workflow_dispatch", "pull_request"}
    assert on["workflow_dispatch"] is None
    assert set(on["pull_request"]) == {"paths"}
    for path in on["pull_request"]["paths"]:
        assert path.startswith(
            (".github/workflows/upstream-smoke.yml", "scripts/upstream_smoke_isolate.sh", "tests/")
        ), path


def test_job_holds_no_credentials_and_runs_hosted() -> None:
    """No permissions, secrets, token references or actions; one GitHub-hosted Ubuntu job."""
    workflow = load()
    assert workflow["permissions"] == {}
    assert set(workflow["jobs"]) == {"stock"}
    job = workflow["jobs"]["stock"]
    assert job["permissions"] == {}
    assert job["runs-on"] == "ubuntu-24.04"
    text = WORKFLOW.read_text()
    for forbidden in (
        "secrets.",
        "github.token",
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "id-token",
        "uses:",
    ):
        assert forbidden not in text, forbidden
    assert not any("uses" in step for step in steps())


def test_stock_runs_last_and_only_after_the_sentinel_passes() -> None:
    """Default success gating orders the boundary proof strictly before the single stock run."""
    names = [step["name"] for step in steps()]
    assert names[-2:] == [SENTINEL, STOCK]
    for step in steps():
        assert "if" not in step, step["name"]
        assert "continue-on-error" not in step, step["name"]
    assert "continue-on-error" not in load()["jobs"]["stock"]
    stock_runs = [step["name"] for step in steps() if "/pi/pi" in step["run"] or "run.mjs" in step["run"]]
    assert stock_runs == [STOCK]
    stock = steps()[-1]["run"]
    assert re.fullmatch(
        r'sudo "\$SMOKE_ROOT/isolate\.sh" "\$SMOKE_USER" "\$SMOKE_ROOT/node/bin/node" \\\n\s+'
        r'"\$SMOKE_ROOT/src/tests/integration/upstream-smoke/run\.mjs" "\$SMOKE_ROOT/pi/pi" </dev/null\n',
        stock,
    )


def test_sentinel_runs_controls_around_the_isolated_probe() -> None:
    """A positive control before and after proves the sentinels were live for the denied probe."""
    run = next(step["run"] for step in steps() if step["name"] == SENTINEL)
    probes = re.findall(r"^\s*(.*sentinel\" probe .*)$", run, re.MULTILINE)
    assert len(probes) == 3
    assert probes[0].startswith('"$node"')
    assert probes[0].endswith("reachable")
    assert probes[1].startswith('sudo "$SMOKE_ROOT/isolate.sh" "$SMOKE_USER" "$node"')
    assert probes[1].endswith("denied </dev/null")
    assert probes[2] == probes[0]


def test_artifacts_are_digest_pinned_and_verified_before_extraction() -> None:
    """Both downloads are checked against pinned SHA-256 values before either is unpacked."""
    env = load()["jobs"]["stock"]["env"]
    assert env["PI_VERSION"] == "1.9.0"
    assert env["NODE_VERSION"] == (ROOT / ".node-version").read_text().strip()
    for key in ("NODE_SHA256", "PI_SHA256"):
        assert SHA256.fullmatch(env[key]), key
    acquire = "Acquire and verify Node and the stock runtime"
    run = next(step["run"] for step in steps() if step["name"] == acquire)
    verify = run.index("sudo sha256sum --strict -c -")
    # Verified and extracted from the root-only copies, never the runner-writable downloads.
    assert "staged=$(sudo mktemp -d)" in run
    assert 'sudo install -m 0600 -o root -g root "$dl/$node_tar" "$dl/$pi_tar" "$staged/"' in run
    assert run.count('"$staged/$node_tar"') == 2
    assert run.count('"$staged/$pi_tar"') == 2
    assert verify < run.index("tar -xJf")
    assert verify < run.index("tar -xzf")
