"""Local, development-only stock snapshot document. UNVERIFIED.

A stock snapshot carries no fork core identity. It DECLARES one selection (ordered exact npm
sources with their resource filters, harness settings, disabled extensions and owned-package
integrity) and the installer, reviewed upstream pin and per-platform graph digests it claims to
be for. All of that is a claim. No producer identity is established, nothing binds the declared
identities to authenticated installer, reviewed-pin or graph inputs, and no digest pin or
attestation applies. Only `pi-stack show --stock-dev` reads it. Pins, `sync`, `repin`,
`pi-doctor`, the installer and promotion never accept it. Authenticated producer and input
binding are deferred, tracked work. It is a distinct schema (`schema_version` 2); the promoted
schema 1 parser is unchanged.

References:
- https://github.com/nredd/pi-harness/issues/1715
"""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from pi_release.promotion import GIT_SHA_LENGTH, SHA256_HEX_LENGTH, OwnedPackageEvidence
from pi_release.runtime_lock import PLATFORMS
from pi_release.stack import (
    PINNED_NPM,
    SETTINGS_PACKAGES_KEY,
    PackageSource,
    npm_identity,
    reject_noncanonical_numbers,
    source_string,
)

GRAPH_ROOTS = frozenset({"core", "agent"})
OWNED_NPM_PREFIX = "npm:@nredd/"
SHA256_PATTERN = re.compile(rf"[0-9a-f]{{{SHA256_HEX_LENGTH}}}")


class StockSnapshot(BaseModel):
    """One stock selection and the installer, pin and graph identities it declares (unverified)."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    schema_version: Literal[2] = Field(description="Stock snapshot schema; promoted snapshots are schema 1")
    source_sha: str = Field(pattern=rf"^[0-9a-f]{{{GIT_SHA_LENGTH}}}$", description="Selected main commit")
    installer_sha: str = Field(
        pattern=rf"^[0-9a-f]{{{GIT_SHA_LENGTH}}}$", description="Frozen installer commit"
    )
    reviewed_pin_sha256: str = Field(
        pattern=rf"^[0-9a-f]{{{SHA256_HEX_LENGTH}}}$",
        description="Declared digest of the reviewed upstream pin bytes (a claim)",
    )
    stack_sha256: str = Field(
        pattern=rf"^[0-9a-f]{{{SHA256_HEX_LENGTH}}}$",
        description="Author-provided SHA-256 of the canonical selection; a self-check only",
    )
    sources: list[str | PackageSource] = Field(
        min_length=1, description="Ordered exact npm sources; an omitted filter inherits, `[]` disables"
    )
    settings: dict[str, Any] = Field(description="Harness-only Pi settings overlay")
    disabled_extensions: dict[str, str] = Field(
        description="Source -> documented headless exclusion; still installed"
    )
    owned_packages: list[OwnedPackageEvidence] = Field(
        description="Claimed `@nredd/` versions and registry integrity, covering exactly the owned sources"
    )
    graph_sha256: dict[str, dict[str, str]] = Field(
        description="Exact graph byte SHA-256 per platform and `core`/`agent` root"
    )

    @model_validator(mode="before")
    @classmethod
    def reject_noncanonical_input(cls, data: Any) -> Any:
        """Reject JSON a JS consumer cannot reproduce before any coercion.

        Parameters:
            data (Any): raw snapshot document.

        Returns:
            Any: `data`, unchanged.

        Raises:
            ValueError: a float, unsafe integer, non-string key or lone surrogate anywhere in it.
        """
        reject_noncanonical_numbers(data)
        return data

    @model_validator(mode="after")
    def validate_selection(self) -> Self:
        """Fail closed on ambiguous sources, malformed digests and incomplete declarations.

        Returns:
            Self: the validated snapshot.

        Raises:
            ValueError: sources, settings, exclusions, owned evidence or graph digests are
                inconsistent, or `stack_sha256` does not match the canonical selection.
        """
        sources = [source_string(entry) for entry in self.sources]
        if len(sources) != len(set(sources)):
            raise ValueError("`sources` must be unique by source string")
        if not all(PINNED_NPM.fullmatch(source) for source in sources):
            raise ValueError("Stock `sources` must be exact npm sources")
        identities = [npm_identity(source) for source in sources]
        if len(identities) != len(set(identities)) or any(
            part in {".", ".."} for identity in identities for part in (identity or "").split("/")
        ):
            raise ValueError("Stock `sources` must have unique, safe npm names")
        if SETTINGS_PACKAGES_KEY in self.settings:
            raise ValueError(f"`settings` cannot override `{SETTINGS_PACKAGES_KEY}`")
        if not self.disabled_extensions.keys() <= set(sources) or not all(
            reason.strip() for reason in self.disabled_extensions.values()
        ):
            raise ValueError("`disabled_extensions` needs a reason for a declared source")
        owned = [source.removeprefix("npm:") for source in sources if source.startswith(OWNED_NPM_PREFIX)]
        evidence = [item.package for item in self.owned_packages]
        if len(evidence) != len(set(evidence)) or sorted(owned) != sorted(evidence):
            raise ValueError("Owned package evidence must cover exactly the owned sources")
        if set(self.graph_sha256) != PLATFORMS or any(
            set(roots) != GRAPH_ROOTS
            or not all(SHA256_PATTERN.fullmatch(digest) for digest in roots.values())
            for roots in self.graph_sha256.values()
        ):
            raise ValueError("`graph_sha256` must cover every platform's core and agent graph")
        if self.stack_sha256 != selection_sha256(self.sources, self.settings, self.disabled_extensions):
            raise ValueError("`stack_sha256` does not match the canonical selection")
        return self


def selection_sha256(
    sources: list[str | PackageSource], settings: dict[str, Any], disabled_extensions: dict[str, str]
) -> str:
    """Return the digest of the canonical ordered selection.

    `exclude_unset` keeps an omitted filter distinct from an explicit empty one, and source
    order is significant.

    Parameters:
        sources (list[str | PackageSource]): ordered declared sources.
        settings (dict[str, Any]): harness settings overlay.
        disabled_extensions (dict[str, str]): source -> exclusion reason.

    Returns:
        str: lowercase SHA-256 hex digest.
    """
    document = {
        "sources": [
            entry if isinstance(entry, str) else entry.model_dump(mode="json", exclude_unset=True)
            for entry in sources
        ],
        "settings": settings,
        "disabled_extensions": disabled_extensions,
    }
    return hashlib.sha256(json.dumps(document, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
