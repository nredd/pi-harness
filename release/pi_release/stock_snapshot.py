"""Stock snapshot contract: the stock-Pi sibling of the promoted `StackSnapshot`.

A stock snapshot carries no fork core identity. It DECLARES one selection (ordered exact npm
sources with their resource filters, harness settings, disabled extensions and owned-package
integrity) and the installer, reviewed upstream pin and per-platform graph digests it claims to
be for. Those identities are claims until a consumer binds them (`bind_stock_inputs`) to
independently authenticated values; no production consumer does yet, and no stock producer
identity is established. It is a distinct schema (`schema_version` 2): the promoted schema 1 parser is
unchanged and never falls back to this one.

Trust boundary: `load_stock_snapshot` only proves the bytes are the ones the consumer pinned
and that the pinned source commit is the one the snapshot names. The pinned digest is checked
before any parsing. Attestation reuses the promoted snapshot signer identity, which is not a
stock producer identity. The installer and reviewed-pin bindings (`bind_stock_inputs`) are
separate, caller-driven and currently unused in production.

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

STOCK_SCHEMA_VERSION = 2
GRAPH_ROOTS = frozenset({"core", "agent"})
OWNED_NPM_PREFIX = "npm:@nredd/"
SHA256_PATTERN = re.compile(rf"[0-9a-f]{{{SHA256_HEX_LENGTH}}}")


class StockSnapshot(BaseModel):
    """One stock selection and the identities it is bound to."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)
    schema_version: Literal[2] = Field(description="Stock snapshot schema; promoted snapshots are schema 1")
    source_sha: str = Field(pattern=rf"^[0-9a-f]{{{GIT_SHA_LENGTH}}}$", description="Selected main commit")
    installer_sha: str = Field(
        pattern=rf"^[0-9a-f]{{{GIT_SHA_LENGTH}}}$", description="Frozen installer commit"
    )
    reviewed_pin_sha256: str = Field(
        pattern=rf"^[0-9a-f]{{{SHA256_HEX_LENGTH}}}$", description="Reviewed upstream pin byte digest"
    )
    stack_sha256: str = Field(
        pattern=rf"^[0-9a-f]{{{SHA256_HEX_LENGTH}}}$",
        description="SHA-256 of the canonical `sources`, `settings` and `disabled_extensions` JSON",
    )
    sources: list[str | PackageSource] = Field(
        min_length=1, description="Ordered exact npm sources; an omitted filter inherits, `[]` disables"
    )
    settings: dict[str, Any] = Field(description="Harness-only Pi settings overlay")
    disabled_extensions: dict[str, str] = Field(
        description="Source -> documented headless exclusion; still installed"
    )
    owned_packages: list[OwnedPackageEvidence] = Field(
        description="Verified `@nredd/` package versions and registry integrity, exactly the owned sources"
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
        """Fail closed on ambiguous sources, unbound digests and incomplete evidence.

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


def is_stock_snapshot(contents: bytes) -> bool:
    """Return whether bytes declare the stock schema, without validating them.

    Anything unparsable or otherwise versioned is not stock, so it stays on the promoted parser.

    Parameters:
        contents (bytes): raw snapshot bytes.

    Returns:
        bool: `True` only for a JSON object whose `schema_version` is the integer 2.
    """
    try:
        document = json.loads(contents)
    except (ValueError, RecursionError):
        return False
    version = document.get("schema_version") if isinstance(document, dict) else None
    return isinstance(version, int) and not isinstance(version, bool) and version == STOCK_SCHEMA_VERSION


def load_stock_snapshot(contents: bytes, pinned_sha: str, pinned_digest: str) -> StockSnapshot:
    """Validate stock snapshot bytes against the consumer's pin.

    Parameters:
        contents (bytes): `stack-snapshot.json` bytes.
        pinned_sha (str): `source_sha` the consumer pinned.
        pinned_digest (str): SHA-256 the consumer pinned for `contents`.

    Returns:
        StockSnapshot: the validated snapshot.

    Raises:
        ValueError: the digest differs, the bytes are invalid, or another commit is promoted.
    """
    if hashlib.sha256(contents).hexdigest() != pinned_digest:
        raise ValueError("Stock snapshot differs from the pinned digest")
    snapshot = StockSnapshot.model_validate_json(contents)
    if snapshot.source_sha != pinned_sha:
        raise ValueError("Stock snapshot names another source than the pinned one")
    return snapshot


def bind_stock_inputs(snapshot: StockSnapshot, *, installer_sha: str, reviewed_pin_bytes: bytes) -> None:
    """Require caller-supplied installer and reviewed-pin identities to match the declared ones.

    This only compares. The caller must have authenticated both values independently; nothing
    here does, and no production consumer calls this yet.

    Parameters:
        snapshot (StockSnapshot): validated snapshot.
        installer_sha (str): installer commit the caller authenticated independently.
        reviewed_pin_bytes (bytes): exact reviewed upstream pin bytes.

    Raises:
        ValueError: either identity differs from the snapshot's.
    """
    if snapshot.installer_sha != installer_sha:
        raise ValueError("Stock snapshot installer differs from the supplied installer")
    if hashlib.sha256(reviewed_pin_bytes).hexdigest() != snapshot.reviewed_pin_sha256:
        raise ValueError("Stock snapshot reviewed pin differs from the supplied pin")
