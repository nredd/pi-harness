"""Shared snapshot and pin builders for the `pi_release.stack_cli` and `pi_release.doctor` tests.

References:
- https://github.com/nredd/pi-harness/issues/1505
"""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING

from pi_release.promotion import (
    CoreEvidence,
    GateEvidence,
    OwnedPackageEvidence,
    StackSnapshot,
    stack_bytes,
)
from pi_release.stack import CoreRelease, PackageSource, Stack
from pi_release.stack_cli import StackPin

if TYPE_CHECKING:
    from pathlib import Path

SOURCE_SHA = "a" * 40
CORE_SHA256 = "b" * 64
INTEGRITY_A = "sha512-" + "A" * 86 + "=="
INTEGRITY_B = "sha512-" + "B" * 86 + "=="


def make_snapshot_bytes(
    *,
    source_sha: str = SOURCE_SHA,
    extra_owned_evidence: bool = False,
    filtered: bool = True,
    quiet_startup: str | bool = "header",
) -> tuple[bytes, StackPin]:
    """Build valid canonical snapshot bytes and their matching `StackPin`."""
    stack = Stack(
        schema_version=1,
        name="personal",
        core=CoreRelease(tag="v1.0.0-nredd.1", integrity={"pi-coding-agent.tgz": CORE_SHA256}),
        sources=[
            "npm:@nredd/pi-subagents@0.22.0-nredd.10",
            PackageSource(source="npm:@nredd/pi-preset@1.0.0", extensions=["src/index.ts"])
            if filtered
            else "npm:@nredd/pi-preset@1.0.0",
            PackageSource(source="npm:@nredd/pi-todo@1.0.0", skills=[])
            if filtered
            else "npm:@nredd/pi-todo@1.0.0",
            "git:github.com/example/other@v1.0.0",
        ],
        settings={"quietStartup": quiet_startup},
        disabled_extensions={},
    )
    owned = [
        OwnedPackageEvidence(package="@nredd/pi-subagents@0.22.0-nredd.10", integrity=INTEGRITY_A),
        OwnedPackageEvidence(package="@nredd/pi-preset@1.0.0", integrity=INTEGRITY_B),
        OwnedPackageEvidence(package="@nredd/pi-todo@1.0.0", integrity=INTEGRITY_A),
    ]
    if extra_owned_evidence:
        owned.append(OwnedPackageEvidence(package="@nredd/pi-plan-mode@1.0.0", integrity=INTEGRITY_A))
    gates = GateEvidence(
        required_checks=["owned"],
        stack_run_ids=[123],
        owned_packages=owned,
        core=CoreEvidence(tag=stack.core.tag, integrity=stack.core.integrity),
    )
    snapshot = StackSnapshot(
        schema_version=1,
        source_sha=source_sha,
        stack_sha256=stack_bytes(stack).sha256,
        stack=stack,
        gates=gates,
    )
    dumped = snapshot.model_dump(mode="json")
    dumped["stack"]["sources"] = [
        entry if isinstance(entry, str) else entry.model_dump(mode="json", exclude_unset=True)
        for entry in stack.sources
    ]
    raw = json.dumps(dumped, sort_keys=True, separators=(",", ":")).encode()
    pin = StackPin(
        schema_version=1,
        source_sha=source_sha,
        snapshot_sha256=hashlib.sha256(raw).hexdigest(),
    )
    return raw, pin


def write_pin(path: Path, pin: StackPin) -> Path:
    """Write a `StackPin` document to `path`."""
    path.write_text(json.dumps(pin.model_dump(mode="json")) + "\n", encoding="utf-8")
    return path


REVIEWED_PIN = b'{"reviewed":"synthetic upstream pin"}\n'
INSTALLER_SHA = "c" * 40
STOCK_PLATFORMS = ("darwin-arm64", "linux-x64", "linux-arm64")


def refresh_stock_digest(document: dict[str, object]) -> None:
    """Recompute `stack_sha256` from the document's own raw selection, as an independent producer would."""
    selection = {key: document[key] for key in ("sources", "settings", "disabled_extensions")}
    canonical = json.dumps(selection, sort_keys=True, separators=(",", ":")).encode()
    document["stack_sha256"] = hashlib.sha256(canonical).hexdigest()


def make_stock_document(**overrides: object) -> dict[str, object]:
    """Build a valid stock snapshot document, with top-level fields replaced by `overrides`."""
    sources: list[str | dict[str, object]] = [
        "npm:@nredd/pi-subagents@0.22.0-nredd.10",
        {"source": "npm:@nredd/pi-preset@1.0.0", "extensions": ["src/index.ts"]},
        {"source": "npm:@nredd/pi-todo@1.0.0", "skills": []},
        "npm:example@1.0.0",
    ]
    settings: dict[str, object] = {"quietStartup": "header"}
    disabled: dict[str, str] = {}
    document: dict[str, object] = {
        "schema_version": 2,
        "source_sha": SOURCE_SHA,
        "installer_sha": INSTALLER_SHA,
        "reviewed_pin_sha256": hashlib.sha256(REVIEWED_PIN).hexdigest(),
        "sources": sources,
        "settings": settings,
        "disabled_extensions": disabled,
        "owned_packages": [
            {"package": "@nredd/pi-subagents@0.22.0-nredd.10", "integrity": INTEGRITY_A},
            {"package": "@nredd/pi-preset@1.0.0", "integrity": INTEGRITY_B},
            {"package": "@nredd/pi-todo@1.0.0", "integrity": INTEGRITY_A},
        ],
        "graph_sha256": {platform: {"core": "d" * 64, "agent": "e" * 64} for platform in STOCK_PLATFORMS},
    }
    document |= overrides
    if "stack_sha256" not in overrides:
        refresh_stock_digest(document)
    return document


def make_stock_bytes(**overrides: object) -> tuple[bytes, StackPin]:
    """Build stock snapshot bytes and their matching `StackPin`."""
    raw = json.dumps(make_stock_document(**overrides), sort_keys=True, separators=(",", ":")).encode()
    return raw, StackPin(
        schema_version=1, source_sha=SOURCE_SHA, snapshot_sha256=hashlib.sha256(raw).hexdigest()
    )
