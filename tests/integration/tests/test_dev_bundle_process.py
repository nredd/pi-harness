"""Exercise the real development bundle producer and installer plan.

References:
- https://github.com/nredd/pi-harness/issues/1633
"""

from __future__ import annotations

import os
import platform
import shutil
from typing import TYPE_CHECKING

import pytest
from pi_release.install import SUPPORTED_PLATFORMS
from pi_release.paths import is_wsl

from tests.dev_bundle_fixture import fixture_checkout, model_registry, run

if TYPE_CHECKING:
    from pathlib import Path

HOST_PLATFORM = (platform.system(), platform.machine())
HOST_IS_WSL = HOST_PLATFORM[0] == "Linux" and is_wsl()
# On CI a missing prerequisite (`gh`) must fail, never silently skip. Platform/WSL refusals are intended.
IN_CI = bool(os.environ.get("CI"))


@pytest.mark.skipif(not IN_CI and shutil.which("gh") is None, reason="installer plan needs `gh` on PATH")
@pytest.mark.skipif(HOST_IS_WSL, reason="installer plan refuses WSL")
@pytest.mark.skipif(
    HOST_PLATFORM not in SUPPORTED_PLATFORMS,
    reason=f"installer plan needs a supported platform, host is {HOST_PLATFORM[0]}/{HOST_PLATFORM[1]}",
)
def test_real_dev_bundle_installer_plan(tmp_path: Path) -> None:
    """Pack a synthetic checkout with a nested-git Gitlink core and plan its one owned package.

    Parameters:
        tmp_path (Path): test-owned directory for the checkout, model package and bundle.
    """
    checkout, env = fixture_checkout(tmp_path)
    bundle = tmp_path / "bundle"
    with model_registry(tmp_path, env) as registry:
        env["npm_config_registry"] = registry
        run(checkout, env, "pi-dev-bundle", "--root", str(checkout), "--output", str(bundle))
    env["PATH"] = str(bundle / "core/node_modules/.bin") + os.pathsep + env["PATH"]
    output = run(checkout, env, "pi-stack-install", "--packages-only", "--dev-bundle", str(bundle), "--plan")
    assert "packages in order:" in output
    assert "npm:@nredd/pi-computer-use@1.0.0" in output
    assert "install 1 packages in stack order" in output
