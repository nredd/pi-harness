"""Exercise the real development bundle producer and installer plan.

References:
- https://github.com/nredd/pi-harness/issues/1633
"""

from __future__ import annotations

import os
from typing import TYPE_CHECKING

from tests.dev_bundle_fixture import INSTALLER_PLAN_SKIPS, core_registry, fixture_checkout, run

if TYPE_CHECKING:
    from pathlib import Path

pytestmark = INSTALLER_PLAN_SKIPS


def test_real_dev_bundle_installer_plan(tmp_path: Path) -> None:
    """Pack a synthetic checkout with synthetic stock core packages and plan its one owned package.

    Parameters:
        tmp_path (Path): test-owned directory for the checkout, model package and bundle.
    """
    checkout, env = fixture_checkout(tmp_path)
    bundle = tmp_path / "bundle"
    with core_registry(tmp_path, env) as registry:
        env["npm_config_registry"] = registry
        run(checkout, env, "pi-dev-bundle", "--root", str(checkout), "--output", str(bundle))
    env["PATH"] = str(bundle / "core/node_modules/.bin") + os.pathsep + env["PATH"]
    output = run(checkout, env, "pi-stack-install", "--packages-only", "--dev-bundle", str(bundle), "--plan")
    assert "packages in order:" in output
    assert "npm:@nredd/pi-computer-use@1.0.0" in output
    assert "install 1 packages in stack order" in output
