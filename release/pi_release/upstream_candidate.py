"""Bind independently verified stock inputs to a private nonshipping identity.

References:
- https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING

from pi_release.runtime_lock import PLATFORMS, NpmGraph
from pi_release.upstream_inputs import ReviewedPin
from pi_release.upstream_plan import ROOT_KEY

if TYPE_CHECKING:
    from pathlib import Path

    from pi_release.upstream_plan import CoreInventory


@dataclass(frozen=True)
class _StockCandidate:
    """Immutable identity of exact independently verified inputs, not an authentication receipt."""

    pin_sha256: str
    source_sha: str
    installer_sha: str
    candidate_sha256: str
    declarations_sha256: str
    graph_sha256: tuple[tuple[str, str, str], ...]


def _capture_stock_candidate(
    pin_bytes: bytes,
    *,
    source_sha: str,
    installer_sha: str,
    candidate: bytes,
    declarations: bytes,
    graphs: dict[str, dict[str, bytes]],
    inventories: dict[str, CoreInventory],
    core_archive: Path,
) -> _StockCandidate:
    """Bind actual bytes after the caller independently verifies all inputs.

    This neither authenticates a hand-built inventory nor validates candidate semantics,
    agent graph selection, source commits or declarations. Inputs and paths must remain
    protected from concurrent writes until use. It never authorizes installation or shipping.
    """
    if not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (source_sha, installer_sha)):
        raise ValueError("Source and installer must be full lowercase commit SHAs")
    pin = ReviewedPin.model_validate_json(pin_bytes)
    parsed = json.loads(declarations)
    if not isinstance(parsed, list):
        raise ValueError("Declarations must be an ordered JSON array")
    if (
        set(graphs) != PLATFORMS
        or set(inventories) != PLATFORMS
        or any(set(roots) != {"core", "agent"} for roots in graphs.values())
    ):
        raise ValueError("Graphs must contain core and agent for every supported platform")
    with core_archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha512").digest()
    if digest.hex() != pin.npm.sha512:
        raise ValueError("Core archive differs from reviewed npm SRI")
    sri = "sha512-" + base64.b64encode(digest).decode("ascii")
    recorded = []
    for platform, roots in sorted(graphs.items()):
        for kind, data in sorted(roots.items()):
            graph = NpmGraph.model_validate_json(data)
            if kind == "core" and (
                graph != inventories[platform].graph
                or graph.lock["packages"].get(ROOT_KEY, {}).get("integrity") != sri
            ):
                raise ValueError("Core graph differs from verified inventory or reviewed SRI")
            recorded.append((platform, kind, hashlib.sha256(data).hexdigest()))
    return _StockCandidate(
        hashlib.sha256(pin_bytes).hexdigest(),
        source_sha,
        installer_sha,
        hashlib.sha256(candidate).hexdigest(),
        hashlib.sha256(declarations).hexdigest(),
        tuple(recorded),
    )


def _validate_stock_candidate(expected: _StockCandidate, actual: _StockCandidate) -> None:
    """Reject a changed capture; callers must recapture from protected actual inputs."""
    if expected != actual:
        raise ValueError("Stock candidate identity differs from captured inputs")
