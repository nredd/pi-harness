"""Validate independent LCOV signals against an owned-source inventory and git ratchet.

References:
    https://github.com/linux-test-project/lcov/blob/master/man/geninfo.1
    ../docs/coverage.md
"""

from __future__ import annotations

import argparse
import difflib
import json
import logging
import os
import re
import subprocess
import sys
from collections.abc import Iterable
from collections.abc import Set as AbstractSet
from dataclasses import dataclass, field, replace
from hashlib import sha256
from pathlib import Path
from typing import Literal, cast

from pydantic import BaseModel, ConfigDict, Field, model_validator

LOGGER = logging.getLogger(__name__)
GIT = Path("/usr/bin/git")
# Package keys a base policy may still carry after their support was deleted. The current policy
# rejects them (`extra="forbid"`); only the base read drops them, so a ratchet against an older
# commit keeps working. `target_allowances` went with #375, when the last allowance reached 0/0.
# Delete `RETIRED_PACKAGE_KEYS` and `base_policy` once no ratchet base carries `target_allowances`,
# then parse the base with `Policy.model_validate_json` again.
RETIRED_PACKAGE_KEYS = ("target_allowances",)
# Intentionally narrow ESM grammar: no comments, imports, expressions, attributes or declarations.
# These static local named re-exports only link bindings; their targets remain executable inventory.
FACADE_EXPORT = re.compile(
    r"(?:\s*export\s*\{\s*[A-Za-z_$][A-Za-z0-9_$]*"
    r"(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?"
    r"(?:\s*,\s*(?:type\s+)?[A-Za-z_$][A-Za-z0-9_$]*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?)*"
    r"\s*,?\s*\}\s+from\s+(?:\"\./[A-Za-z0-9_./-]+\.[jt]s\"|'\./[A-Za-z0-9_./-]+\.[jt]s')\s*;\s*)+"
)


# Deliberately conservative: only module/re-export declarations can validate a missing map.
# This is not a Rust parser and will reject, never exempt, an unfamiliar source construct.
RUST_DECLARATIONS = re.compile(r"(?:\s*(?:pub\s+mod\s+\w+\s*;|pub\s+use\s+[\w:{},\s]+;))*\s*")
RUST_LINE_COMMENT = re.compile(r"//[^\n]*")
WINDOWS_RUST_DECLARATIONS = re.compile(
    r"(?:\s|//[^\n]*|/\*(?:(?!/\*|\*/)[\s\S])*\*/|pub\s+mod\s+\w+\s*;|pub\s+use\s+[\w:{},\s]+;)*"
)
# The paired LLVM producer covers this crate; LLVM resolves remapped sysroot paths relative to it.
WINDOWS_CRATE = "native/windows/bridge-rs"
RUST_SYSROOT = re.compile(rf"{WINDOWS_CRATE}/rustc/[a-f0-9]{{40}}/library/.+")
CoverageOS = Literal["darwin", "linux", "win32"]
COVERAGE_OSES = ("darwin", "linux", "win32")
LCOV_TOTALS = ("LF", "LH", "FNF", "FNH")


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Counts(StrictModel):
    lines: int = Field(ge=0, description="Stored uncovered executable-line budget or advisory reference.")
    functions: int = Field(ge=0, description="Stored uncovered-function budget or advisory reference.")
    branches: int | None = Field(
        default=None,
        ge=0,
        description=(
            "Stored uncovered-branch cap or advisory reference; null only for producers without branch "
            "records or `goal: excluded` packages."
        ),
    )
    statements: int | None = Field(
        default=None,
        ge=0,
        description=(
            "Stored uncovered-statement cap or advisory reference, read from the Istanbul/V8 `json-summary` "
            "report; null for producers without one (coverage.py statements are its lines)."
        ),
    )


class Exclusion(StrictModel):
    path: str = Field(min_length=1, description="Package-relative excluded path or generated-file glob.")
    kind: Literal["generated", "type-only", "test-helper", "non-executable-facade"] = Field(
        description="Reviewed exclusion category; facades must pass a strict static re-export grammar."
    )
    reason: str = Field(min_length=1, description="Why this path is not executable production source.")

    @model_validator(mode="after")
    def meaningful_reason(self) -> Exclusion:
        """Reject whitespace-only explanations.

        Parameters:
            None.
        Returns:
            Exclusion: Validated exclusion declaration.
        Raises:
            ValueError: The reason is blank.
        """
        if not self.reason.strip():
            raise ValueError("An exclusion requires a reason")
        if self.kind == "non-executable-facade" and (
            Path(self.path).is_absolute()
            or ".." in Path(self.path).parts
            or any(character in self.path for character in "*?[")
            or Path(self.path).suffix != ".ts"
        ):
            raise ValueError("A non-executable facade requires an exact package-relative TypeScript path")
        return self


class UnmeasuredTree(StrictModel):
    path: str = Field(min_length=1, description="Repository-relative directory outside the inventory.")
    issue: int = Field(ge=1, description="Tracking issue number for the open coverage decision.")
    reason: str = Field(min_length=1, description="Why the tree is not inventoried yet.")

    @model_validator(mode="after")
    def reasoned_tree(self) -> UnmeasuredTree:
        """Require a concrete directory and a substantive reason, never a blanket skip.

        Parameters:
            None.
        Returns:
            UnmeasuredTree: Validated tracked-unmeasured directory.
        Raises:
            ValueError: The path is absolute, escapes, is unnormalised (e.g. `./x`, `x/`) or the whole
                repository, or the reason is blank.
        """
        path = Path(self.path)
        if (
            path.is_absolute()
            or ".." in path.parts
            or not path.parts
            or path.as_posix() != self.path
            or not self.reason.strip()
        ):
            raise ValueError("Unmeasured tree needs a normalised relative, non-root path and a reason")
        return self


class VerificationHelper(StrictModel):
    path: str = Field(min_length=1, description="Exact repository-relative verification-only file path.")
    reason: str = Field(
        min_length=1, description="Why this file is verification infrastructure, not shipped code."
    )

    @model_validator(mode="after")
    def exact_reasoned_path(self) -> VerificationHelper:
        """Require a concrete, reasoned verification-only classification.

        Parameters:
            None.
        Returns:
            VerificationHelper: Validated exact-file classification.
        Raises:
            ValueError: The reason is blank or the path is absolute, escaping or a wildcard.
        """
        if not self.reason.strip():
            raise ValueError("A `verification_helpers` entry requires a reason")
        if (
            Path(self.path).is_absolute()
            or ".." in Path(self.path).parts
            or any(c in self.path for c in "*?[")
        ):
            raise ValueError(f"Verification helper requires an exact repository-relative path: '{self.path}'")
        return self


def canonical_key(path: str) -> bool:
    """Accept only a canonical package-relative POSIX path, whatever the host OS.

    Parameters:
        path (str): Recorded `mapped_totals` key.
    Returns:
        bool: Whether the key is nonempty and relative, with `/` separators, no drive or backslash, and
        no empty, `.` or `..` segment.
    Raises:
        None.
    """
    return (
        "\\" not in path and ":" not in path and all(part not in {"", ".", ".."} for part in path.split("/"))
    )


class MappedFile(StrictModel):
    sha256: str = Field(
        pattern=r"^[0-9a-f]{64}$", description="SHA-256 of the package-relative source when it was measured."
    )
    lines: int = Field(ge=0, description="Reviewed mapped executable-line total for that source.")
    functions: int = Field(ge=0, description="Reviewed mapped function total for that source.")


class Signal(StrictModel):
    report: str = Field(description="Package-relative LCOV report path.")
    files: list[str] | None = Field(
        default=None, description="Expected source paths; null means full inventory."
    )
    max_uncovered: dict[str, Counts] = Field(
        description="Independent integer uncovered-counter budgets or report-only references by measured OS."
    )
    reporters: list[str] = Field(description="Required producer output formats, including text and LCOV.")
    enforcement: Literal["enforced", "report-only"] = Field(
        default="enforced",
        description="Enforce budgets or only report validated counters and reference deltas.",
    )
    reason: str = Field(
        default="", description="Mandatory explanation and migration issue for report-only signals."
    )
    producer: Literal["lcov", "coverage.py", "llvm-cov", "llvm-lcov"] = Field(
        default="lcov",
        description="Report writer; only coverage.py legitimately writes a bare record for an empty source.",
    )
    skip_hosts: list[str] = Field(
        default_factory=list,
        description="CI hosts whose gate list never runs this signal's producer; reported NOT RUN there.",
    )
    platforms: list[CoverageOS] = Field(
        default=["darwin", "linux"],
        min_length=1,
        description="Measured OSes eligible for this signal before explicit skips.",
    )
    skip_os: list[CoverageOS] = Field(
        default_factory=list, description="Explicitly unsupported producer platforms, reported NOT RUN."
    )
    gate: str = Field(
        default="",
        description="Make target producing the report; a run that skips that gate reports it NOT RUN.",
    )
    mapped_totals: dict[CoverageOS, dict[str, MappedFile]] = Field(
        default_factory=dict,
        description=(
            "Reviewed per-file mapped line/function denominators by OS. An unchanged source may not "
            "lose mapped units without a reviewed remeasurement, whatever the uncovered caps say."
        ),
    )

    @model_validator(mode="after")
    def text_and_lcov(self) -> Signal:
        """Require visible threshold enforcement as well as machine accounting.

        Parameters:
            None.
        Returns:
            Signal: Validated independent reporting contract.
        Raises:
            ValueError: A report-only reason, reporters, OS keys or expected-file declarations are invalid.
        """
        if self.enforcement == "report-only" and not self.reason.strip():
            raise ValueError("A report-only signal requires a nonblank `reason`")
        if self.max_uncovered.keys() - set(COVERAGE_OSES):
            raise ValueError("Coverage floors support only measured darwin/linux/win32 OSes")
        if self.producer == "llvm-cov" and self.enforcement != "report-only":
            raise ValueError("LLVM native signals remain report-only until runtime attribution is resolved")
        if not {"text", "lcov"}.issubset(self.reporters):
            raise ValueError("Coverage signals require both text and lcov reporters")
        if self.files is not None and (not self.files or len(set(self.files)) != len(self.files)):
            raise ValueError("Duplicate signal files")
        if any(
            not records or not all(map(canonical_key, records)) for records in self.mapped_totals.values()
        ) or set(self.mapped_totals) - set(self.platforms):
            raise ValueError("Mapped totals need package-relative files on a measured platform")
        return self


class Package(StrictModel):
    root: str = Field(description="Repository-relative package source root.")
    owned: list[str] = Field(
        min_length=1, description="Explicit source paths or package-relative source globs."
    )
    exclusions: list[Exclusion] = Field(description="Reviewed source exclusions with mandatory reasons.")
    test_helpers: list[str] = Field(
        default_factory=list, description="Legacy explicitly named test helper paths."
    )
    status: Literal["measured", "pending"] = Field(description="Whether clean-run coverage is accounted for.")
    note: str = Field(description="Measurement limitations and concrete pending follow-up.")
    goal: Literal["100-percent", "report-only", "excluded"] = Field(
        default="100-percent",
        description="Owner-approved scope of the global line/function goal.",
    )
    goal_reason: str = Field(default="", description="Required reason for domains outside the global goal.")
    signals: dict[str, Signal] = Field(description="Independent primary and compatibility coverage signals.")

    @model_validator(mode="after")
    def measurement_status(self) -> Package:
        """Require explicit measurement status rather than inventing coverage.

        Parameters:
            None.
        Returns:
            Package: Validated package status and signal declarations.
        Raises:
            ValueError: Pending status is invalid or measured primary enforcement is missing/disabled.
        """
        if self.status == "pending" and (not self.note.strip() or self.signals):
            raise ValueError("Pending package requires a note and no invented measurements")
        if self.status == "measured" and "primary" not in self.signals:
            raise ValueError("Measured package requires a primary signal")
        if self.goal != "100-percent" and not self.goal_reason.strip():
            raise ValueError("Domains outside the global goal require a nonblank `goal_reason`")
        if (
            self.goal == "100-percent"
            and "primary" in self.signals
            and self.signals["primary"].enforcement != "enforced"
        ):
            raise ValueError("Primary signals must remain enforced")
        if self.goal == "report-only" and any(
            signal.enforcement != "report-only" for signal in self.signals.values()
        ):
            raise ValueError("Signals on a `report-only` goal must remain report-only")
        return self


class Reclassification(StrictModel):
    package: str = Field(min_length=1, description="Package whose previous source membership changes.")
    signal: str = Field(default="owned", description="Owned inventory or an independent signal name.")
    path: str = Field(min_length=1, description="Exact repository-relative path in the base inventory.")
    replacement: str | None = Field(
        default=None, description="Current repository-relative replacement, if moved."
    )
    reason: str = Field(
        min_length=1, description="Reviewed justification for removal, exclusion or reclassification."
    )

    @model_validator(mode="after")
    def explicit_paths(self) -> Reclassification:
        """Validate a reasoned, exact source-membership change.

        Parameters:
            None.
        Returns:
            Reclassification: Validated change declaration.
        Raises:
            ValueError: A reason is blank or a path is not repository-relative.
        """
        if not self.reason.strip():
            raise ValueError("A `reclassification` requires a reason")
        for value in [self.path, *([self.replacement] if self.replacement is not None else [])]:
            if Path(value).is_absolute() or ".." in Path(value).parts:
                raise ValueError(f"Reclassification path must be repository-relative: '{value}'")
        return self


class EnforcementChange(StrictModel):
    package: str = Field(min_length=1, description="Package whose enforced signal becomes report-only.")
    signal: str = Field(min_length=1, description="Exact signal whose enforcement is explicitly relaxed.")
    reason: str = Field(min_length=1, description="Reviewed reason for this specific enforcement downgrade.")

    @model_validator(mode="after")
    def nonblank_reason(self) -> EnforcementChange:
        """Require a substantive reason separate from the signal's standing note.

        Parameters:
            None.
        Returns:
            EnforcementChange: Validated explicit downgrade declaration.
        Raises:
            ValueError: The reason contains only whitespace.
        """
        if not self.reason.strip():
            raise ValueError("An `enforcement_changes` entry requires a nonblank reason")
        return self


class Remeasurement(StrictModel):
    package: str = Field(min_length=1, description="Package whose recorded mapped totals shrink.")
    signal: str = Field(min_length=1, description="Exact signal whose recorded mapped totals shrink.")
    os: CoverageOS = Field(description="Measured OS whose recorded mapped totals shrink.")
    reason: str = Field(min_length=1, description="Reviewed cause and hosted runs behind the remeasurement.")

    @model_validator(mode="after")
    def nonblank_reason(self) -> Remeasurement:
        """Require a substantive explanation for dropping mapped units from unchanged source.

        Parameters:
            None.
        Returns:
            Remeasurement: Validated remeasurement declaration.
        Raises:
            ValueError: The reason contains only whitespace.
        """
        if not self.reason.strip():
            raise ValueError("A `remeasurements` entry requires a nonblank reason")
        return self


class Policy(StrictModel):
    version: Literal[2] = Field(description="Coverage policy schema version; per-OS budgets.")
    target: Counts = Field(description="Final zero-uncovered primary coverage target.")
    enforce_target: bool = Field(
        description="Enable the final primary target instead of transitional budgets."
    )
    packages: dict[str, Package] = Field(description="Named owned source packages and their coverage policy.")
    verification_helpers: list[VerificationHelper] = Field(
        default_factory=list,
        description="Per-file reasoned verification harness classifications, never production.",
    )
    unmeasured_trees: list[UnmeasuredTree] = Field(
        default_factory=list,
        description="Whole directories not inventoried, each tied to an open tracking issue.",
    )
    reclassifications: list[Reclassification] = Field(
        default_factory=list,
        description="Explicit reviewed source-membership changes relative to the PR base.",
    )

    enforcement_changes: list[EnforcementChange] = Field(
        default_factory=list,
        description="New reviewed declarations required for enforced-to-report-only signal transitions.",
    )
    remeasurements: list[Remeasurement] = Field(
        default_factory=list,
        description="New reviewed declarations required to shrink mapped totals of unchanged source.",
    )

    @model_validator(mode="after")
    def distinct_unmeasured_trees(self) -> Policy:
        """Reject duplicate or nested unmeasured trees, which would make one entry dead weight.

        Parameters:
            None.
        Returns:
            Policy: Validated unmeasured-tree declarations.
        Raises:
            ValueError: Two entries are equal or one is inside another.
        """
        paths = [Path(tree.path) for tree in self.unmeasured_trees]
        if len(set(paths)) != len(paths) or any(a != b and a.is_relative_to(b) for a in paths for b in paths):
            raise ValueError("Duplicate or nested `unmeasured_trees` paths")
        return self

    @model_validator(mode="after")
    def zero_target(self) -> Policy:
        """Keep the final target explicit while packages graduate.

        Parameters:
            None.
        Returns:
            Policy: Validated zero-uncovered final target.
        Raises:
            ValueError: A final target counter is nonzero.
        """
        if self.target.lines or self.target.functions or self.target.branches or self.target.statements:
            raise ValueError("The target must be zero uncovered lines, functions, branches and statements")
        return self


@dataclass(frozen=True)
class FileCoverage:
    """Validated executable counters for one source file."""

    lines: int
    uncovered_lines: int
    functions: int
    uncovered_functions: int
    branches: int
    uncovered_branches: int
    statements: int | None = None
    uncovered_statements: int | None = None


@dataclass(frozen=True)
class NativeFileCoverage(FileCoverage):
    """LLVM region counters, never translated to LCOV branch records."""

    regions: int = 0
    uncovered_regions: int = 0


def split_function_hits(value: str) -> tuple[int, str]:
    """Split an `FNDA` payload, `<hits>,<name>`, in both LCOV dialects.

    Parameters:
        value (str): Text after `FNDA:`.
    Returns:
        tuple[int, str]: Hit count and function identity.
    Raises:
        ValueError: The count is not decimal or the name is empty.
    """
    count, _, name = value.partition(",")
    if not count.isdecimal() or not name:
        raise ValueError(value)
    return int(count), name


def split_function_definition(value: str) -> tuple[int, str]:
    """Split an `FN` payload: `<line>,<name>` (lcov, Istanbul) or `<line>,<end>,<name>` (coverage.py).

    Parameters:
        value (str): Text after `FN:`.
    Returns:
        tuple[int, str]: Start line and function identity.
    Raises:
        ValueError: The line is not decimal or the name is empty.

    `FN:1,2,g` is read as coverage.py's `<line>,<end>,<name>`. A lcov function literally named `2,g`
    cannot occur (identifiers have no comma), and if its `FNDA` disagrees the identities no longer match
    and `finish` fails closed with "Missing function counters".
    """
    line, _, rest = value.partition(",")
    end, comma, named = rest.partition(",")
    name = named if comma and end.isdecimal() else rest
    if not line.isdecimal() or not name:
        raise ValueError(value)
    return int(line), name


@dataclass
class LcovRecord:
    """Accumulate one LCOV source record without merging independent counters."""

    lines: dict[int, int] = field(default_factory=dict)
    definitions: dict[str, int] = field(default_factory=dict)
    functions: dict[str, int] = field(default_factory=dict)
    branches: dict[str, int] = field(default_factory=dict)
    summaries: dict[str, int] = field(default_factory=dict)
    coveragepy: bool = False

    def add(self, row: str) -> None:
        """Validate a supported LCOV row before adding its counter.

        Parameters:
            row (str): One LCOV counter or summary row.
        Returns:
            None: The validated counter is accumulated.
        Raises:
            ValueError: The row is malformed, unsupported or duplicated.
        """
        key, separator, value = row.partition(":")
        if not separator:
            raise ValueError(f"Malformed LCOV row: '{row}'")
        if key in {"LF", "LH", "FNF", "FNH", "BRF", "BRH"}:
            if key in self.summaries or not value.isdecimal():
                raise ValueError(f"Malformed or duplicate LCOV summary: '{row}'")
            self.summaries[key] = int(value)
        elif key == "DA":
            parts = value.split(",")
            if len(parts) not in {2, 3} or not all(p.isdecimal() for p in parts[:2]):
                raise ValueError(f"Malformed line counter: '{row}'")
            number, count = map(int, parts[:2])
            if number < 1 or number in self.lines:
                raise ValueError(f"Invalid or duplicate line: '{row}'")
            self.lines[number] = count
        elif key in {"FN", "FNDA"}:
            self.add_function(key, value)
        elif key == "BRDA":
            self.add_branch(value)
        else:
            raise ValueError(f"Unsupported LCOV row: '{row}'")

    def add_function(self, key: str, value: str) -> None:
        """Validate named function definitions and hit counts.

        Parameters:
            key (str): FN definition or FNDA counter identifier.
            value (str): Numeric location/count followed by the function identity.
        Returns:
            None: The validated function record is accumulated.
        Raises:
            ValueError: A function record is malformed or duplicated.
        """
        try:
            number, name = (split_function_hits if key == "FNDA" else split_function_definition)(value)
        except ValueError as error:
            raise ValueError(f"Malformed function counter: '{value}'") from error
        counters = self.definitions if key == "FN" else self.functions
        if name in counters:
            raise ValueError(f"Duplicate function counter: '{value}'")
        counters[name] = number

    def add_branch(self, value: str) -> None:
        """Validate a branch identity and its optional hit count.

        Parameters:
            value (str): LCOV branch location, identity and optional hit count. coverage.py names the
                branch by its destination (`jump to line 12`) where LCOV has a branch number.
        Returns:
            None: The validated branch counter is accumulated.
        Raises:
            ValueError: The branch record is malformed or duplicated.
        """
        parts = value.split(",")
        if self.coveragepy and len(parts) >= 4:
            head, _, count = value.rpartition(",")
            parts = [*head.split(",", 2), count]
        named = self.coveragepy and bool(parts[2:3]) and bool(parts[2].strip())
        if (
            len(parts) != 4
            or not all(p.isdecimal() for p in parts[:2])
            or not (parts[2].isdecimal() or named)
        ):
            raise ValueError(f"Malformed branch counter: '{value}'")
        identity = ",".join(parts[:3])
        if identity in self.branches or (parts[3] != "-" and not parts[3].lstrip("-").isdecimal()):
            raise ValueError(f"Duplicate or malformed branch: '{value}'")
        self.branches[identity] = 0 if parts[3] == "-" else int(parts[3])

    def finish(self, bare_source: bool = False, *, llvm: bool = False) -> FileCoverage:
        """Check producer summaries against actual executable counters.

        Parameters:
            bare_source (bool): Accept a record with no rows at all, as coverage.py writes for a source
                without executable lines, and a record with no function rows or totals, as it writes for a
                module without functions. Other producers must emit totals, so either is truncation.
            llvm (bool): Validate Windows LLVM summary units against the detailed rows; the
                native reader also checks the summaries against raw JSON.
        Returns:
            FileCoverage: Validated executable line, function and branch counters.
        Raises:
            ValueError: Required counters are missing or summary totals are inconsistent.
        """
        if set(self.definitions) != set(self.functions):
            raise ValueError("Missing function counters")
        if bare_source and not (self.lines or self.functions or self.branches or self.summaries):
            return FileCoverage(0, 0, 0, 0, 0, 0)
        if bare_source and not self.definitions and not {"FNF", "FNH"} & self.summaries.keys():
            self.summaries |= {"FNF": 0, "FNH": 0}
        totals = {
            "LF": len(self.lines),
            "LH": sum(value > 0 for value in self.lines.values()),
            "FNF": len(self.functions),
            "FNH": sum(value > 0 for value in self.functions.values()),
            "BRF": len(self.branches),
            "BRH": sum(value > 0 for value in self.branches.values()),
        }
        if llvm:
            if not set(LCOV_TOTALS) <= self.summaries.keys():
                raise ValueError("Missing LLVM LCOV totals")
            self.validate_llvm_detail(totals)
            totals |= {key: self.summaries[key] for key in LCOV_TOTALS}
        # LCOV also permits aggregate-only function counters outside LLVM.
        elif not self.functions and not self.definitions:
            totals["FNF"] = self.summaries.get("FNF", 0)
            totals["FNH"] = self.summaries.get("FNH", 0)
            if totals["FNH"] > totals["FNF"]:
                raise ValueError("Inconsistent LCOV function totals")
        if any(value != totals[key] for key, value in self.summaries.items()):
            raise ValueError("Inconsistent LCOV totals")
        if not set(LCOV_TOTALS) <= self.summaries.keys():
            raise ValueError("Missing LCOV totals")
        return FileCoverage(
            totals["LF"],
            totals["LF"] - totals["LH"],
            totals["FNF"],
            totals["FNF"] - totals["FNH"],
            totals["BRF"],
            totals["BRF"] - totals["BRH"],
        )

    def validate_llvm_detail(self, detail: dict[str, int]) -> None:
        """Cross-check the Windows export without equating distinct LLVM counting units.

        Parameters:
            detail (dict[str, int]): Counts of detailed rows and positive hit rows.
        Returns:
            None: The evidence is consistent with the summaries.
        Raises:
            ValueError: Summaries or detailed rows contradict one another.
        """
        lf, lh, fnf, fnh = (self.summaries[key] for key in LCOV_TOTALS)
        if lh > lf or fnh > fnf:
            raise ValueError("Inconsistent LLVM LCOV totals")
        # DA merges per-file lines; the summary can count overlapping function lines
        # separately. A mapped line needs evidence, and each unhit DA line costs a miss.
        if bool(lf) != bool(detail["LF"]) or detail["LF"] > lf or detail["LF"] - detail["LH"] > lf - lh:
            raise ValueError("Inconsistent LLVM LCOV line detail")
        if lh and not detail["LH"]:
            raise ValueError("Inconsistent LLVM LCOV line detail")
        # FN/FNDA list instantiations. Each hit source function needs a positive
        # instantiation; each missed source function needs an unhit instantiation.
        if detail["FNH"] < fnh or detail["FNF"] - detail["FNH"] < fnf - fnh:
            raise ValueError("Inconsistent LLVM LCOV function detail")


def parse_lcov(text: str, *, bare_sources: bool = False, llvm: bool = False) -> dict[str, FileCoverage]:
    """Parse LCOV strictly, checking counters rather than trusting summary fields.

    Parameters:
        text (str): Complete LCOV document.
        bare_sources (bool): Read coverage.py's dialect: a bare `SF`/`end_of_record` pair is an empty
            source, a module without functions omits FN totals, and branches are named, not numbered.
        llvm (bool): Validate Windows source summaries without counting instantiations as functions.
    Returns:
        dict[str, FileCoverage]: Records keyed by the original source path.
    Raises:
        ValueError: Empty, truncated, duplicate or inconsistent data.
    """
    records: dict[str, FileCoverage] = {}
    source: str | None = None
    record = LcovRecord(coveragepy=bare_sources)
    for row in text.splitlines():
        if row.startswith("TN:") and source is None:
            continue
        if row.startswith("SF:"):
            if source is not None or not row[3:] or row[3:] in records:
                raise ValueError("Duplicate or nested LCOV source record")
            source = row[3:]
            record = LcovRecord(coveragepy=bare_sources)
            continue
        if source is None:
            raise ValueError(f"LCOV data outside a source record: '{row}'")
        if row == "end_of_record":
            records[source] = record.finish(bare_sources, llvm=llvm)
            source = None
            continue
        record.add(row)
    if source is not None or not records or not sum(c.lines for c in records.values()):
        raise ValueError("Empty, zero-line or truncated LCOV report")
    return records


SOURCE_SUFFIXES: frozenset[str] = frozenset(
    {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py"}
    | {".swift", ".rs", ".sh", ".bash", ".ps1"}
)
# Suffixes known to carry no executable source. Anything in neither set fails the audit, so a new
# language is classified deliberately rather than slipping through.
NON_SOURCE_SUFFIXES: frozenset[str] = frozenset(
    {".md", ".mdx", ".txt", ".json", ".jsonl", ".yml", ".yaml", ".toml", ".lock", ".conf", ".xml"}
    | {".entitlements", ".css", ".info", ".map", ".snap", ".stderr"}
    | {".png", ".jpg", ".svg", ".mp4", ".mov"}
)


def is_test_path(path: Path) -> bool:
    """Identify conventional tests, `conftest.py`, Swift `*_tests.swift` and fixture directories.

    Parameters:
        path (Path): Repository- or package-relative source path.
    Returns:
        bool: Whether the path belongs to the defined test-file scope.
    Raises:
        None.
    """
    # The relocated async process helper retains its independent measured signal (#870).
    # Accept both package-relative and repository-relative paths used by inventory/report readers.
    if path.as_posix().removeprefix("packages/computer-use/") == "tests/fixtures/check-async.mjs":
        return False
    # Rust modules inside src belong to the instrumented source denominator, even when named
    # tests/fixtures. Only conventional test/fixture directories OUTSIDE src are excluded.
    # Top-level test projects contain owned, measured support code. Strip only the umbrella
    # directory; their own tests/fixtures and conventional test filenames remain tests.
    if path.parts[:2] in {
        ("tests", "lib"),
        ("tests", "inprocess"),
        ("tests", "integration"),
    }:
        path = Path(*path.parts[1:])
    if path.suffix == ".rs" and "src" in path.parts:
        path = Path(*path.parts[: path.parts.index("src")])
    return (
        any(part in {"test", "tests", ".test-support", "fixtures"} for part in path.parts)
        or path.name.endswith(".test.ts")
        or path.name.endswith("_tests.swift")
        or (path.suffix == ".py" and (path.name.startswith("test_") or path.name == "conftest.py"))
    )


def owned_matches(package: Package, files: set[str]) -> set[str]:
    """Expand `owned` patterns, before exclusions, against a file universe.

    Parameters:
        package (Package): Source patterns.
        files (set[str]): Repository-relative paths from one specific tree.
    Returns:
        set[str]: Package-relative non-test paths matched by `owned`.
    Raises:
        ValueError: An owned pattern matches no files.
    """
    available = {
        Path(file).relative_to(package.root).as_posix()
        for file in files
        if Path(file).is_relative_to(package.root)
    }
    owned: set[str] = set()
    for pattern in package.owned:
        matches = {
            file for file in available if Path(file).full_match(pattern) and not is_test_path(Path(file))
        }
        if not matches:
            raise ValueError(f"Owned pattern matches no files: '{package.root}/{pattern}'")
        owned |= matches
    return owned


def expand_inventory(package: Package, files: set[str]) -> set[str]:
    """Expand production membership against a supplied repository file universe.

    Parameters:
        package (Package): Source patterns and reviewed exclusions.
        files (set[str]): Repository-relative paths from one specific tree.
    Returns:
        set[str]: Package-relative executable source membership.
    Raises:
        ValueError: A pattern is empty, a helper overlaps source, or a declaration exclusion is invalid.
    """
    owned = owned_matches(package, files)
    if any(Path(file).full_match(pattern) for file in owned for pattern in package.test_helpers):
        raise ValueError("Test helper paths overlap the declared production inventory")
    for exclusion in package.exclusions:
        if exclusion.kind in {"type-only", "non-executable-facade"} and exclusion.path not in owned:
            raise ValueError(f"Exclusion is not in owned inventory: '{exclusion.path}'")
        owned = {file for file in owned if not Path(file).full_match(exclusion.path)}
    return owned


def inventory(root: Path, package: Package) -> set[str]:
    """Validate facade source shapes and expand the current executable production inventory.

    Parameters:
        root (Path): Absolute repository root.
        package (Package): Source ownership declaration.
    Returns:
        set[str]: Package-relative executable source membership.
    Raises:
        ValueError: Source ownership, exclusions or non-executable facade shapes are invalid.
        OSError: A classified facade cannot be read.
    """
    files = {
        file.relative_to(root).as_posix()
        for pattern in package.owned
        for file in (root / package.root).glob(pattern)
        if file.is_file()
    }
    for exclusion in package.exclusions:
        if exclusion.kind == "non-executable-facade":
            source = (root / package.root / exclusion.path).read_text()
            if FACADE_EXPORT.fullmatch(source) is None:
                raise ValueError(
                    f"Non-executable facade contains more than static re-exports: '{exclusion.path}'"
                )
    return expand_inventory(package, files)


def git_read(root: Path, args: list[str]) -> str:
    """Read explicit-root Git metadata without ambient routing or config injection.

    Parameters:
        root (Path): Absolute repository root.
        args (list[str]): Git subcommand and arguments, without a shell.
    Returns:
        str: Combined standard output and standard error.
    Raises:
        subprocess.CalledProcessError: Git fails; output contains its diagnostics.
        OSError: The absolute Git executable cannot be invoked.
    """
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")} | {
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_SYSTEM": os.devnull,
        "GIT_CONFIG_GLOBAL": os.devnull,
    }
    return subprocess.check_output(
        [str(GIT), "-C", str(root), *args], text=True, stderr=subprocess.STDOUT, env=env
    )


def base_policy(text: str) -> Policy:
    """Parse a base commit's policy, dropping only package keys whose support was deleted.

    Parameters:
        text (str): `coverage/policy.json` contents read from the base revision.
    Returns:
        Policy: The validated base policy without retired package keys.
    Raises:
        ValueError: The base policy is malformed JSON or fails validation for any other reason.
    """
    data = json.loads(text)
    packages = data.get("packages") if isinstance(data, dict) else None
    for package in packages.values() if isinstance(packages, dict) else ():
        if isinstance(package, dict):
            for key in RETIRED_PACKAGE_KEYS:
                package.pop(key, None)
    return Policy.model_validate_json(json.dumps(data))


def divergence_base(root: Path, reference: str) -> str:
    """Resolve where HEAD diverged from a comparison ref, so newer target-only files are not losses.

    Parameters:
        root (Path): Absolute repository root.
        reference (str): Comparison ref, e.g. `origin/main`.
    Returns:
        str: The single merge base of HEAD and the reference.
    Raises:
        ValueError: The ref is missing or empty, shares no history with HEAD or has several merge bases.
    """
    try:
        bases = git_read(root, ["merge-base", "--all", "--end-of-options", "HEAD", reference]).split()
    except subprocess.CalledProcessError as error:
        detail = error.output.strip() or "no common ancestor"
        raise ValueError(
            f"Cannot resolve the coverage base from '{reference}': '{detail}'. Fetch it or pass `BASE=<sha>`"
        ) from error
    if len(bases) != 1:
        raise ValueError(
            f"Expected one merge base of HEAD and '{reference}', found {len(bases)}: '{sorted(bases)}'"
        )
    LOGGER.info(f"Coverage base: '{bases[0]}', where HEAD diverged from '{reference}'")
    return bases[0]


def repository_files(root: Path, revision: str | None = None) -> set[str]:
    """Enumerate an immutable Git tree or current nonignored working files.

    Parameters:
        root (Path): Absolute repository root.
        revision (str | None): Base commit; null selects tracked and untracked working files.
    Returns:
        set[str]: Existing repository-relative paths, preserving spaces and newlines.
    Raises:
        subprocess.CalledProcessError: The revision or repository cannot be read.
    """
    args = (
        ["ls-tree", "-rz", "--name-only", revision]
        if revision is not None
        else ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]
    )
    files = set(git_read(root, args).split("\0")) - {""}
    return files if revision is not None else {file for file in files if (root / file).is_file()}


def inventory_scopes(
    root: Path, policy: Policy, files: set[str] | None = None
) -> dict[tuple[str, str], set[str]]:
    """Identify physical source membership for every owned and compatibility scope.

    Parameters:
        root (Path): Absolute repository root for current-tree expansion.
        policy (Policy): Policy belonging to the same tree as files.
        files (set[str] | None): Base-tree paths, or null for the working tree.
    Returns:
        dict[tuple[str, str], set[str]]: Repository-relative membership by package and scope.
    Raises:
        ValueError: Ownership expansion or an explicit signal subset is invalid.
    """
    scopes: dict[tuple[str, str], set[str]] = {}
    for name, package in policy.packages.items():
        owned = inventory(root, package) if files is None else expand_inventory(package, files)
        scopes[name, "owned"] = {(Path(package.root) / file).as_posix() for file in owned}
        for signal_name, signal in package.signals.items():
            if signal_name == "primary":
                continue
            expected = set(signal.files) if signal.files is not None else owned
            if not expected.issubset(owned):
                raise ValueError(f"Signal is outside owned inventory: '{name}/{signal_name}'")
            scopes[name, signal_name] = {(Path(package.root) / file).as_posix() for file in expected}
    return scopes


def deleted_packages(root: Path, current: Policy, base: Policy, revision: str) -> set[str]:
    """Identify genuinely deleted packages, rejecting relocated or renamed inventory.

    Parameters:
        root (Path): Absolute repository root.
        current (Policy): Current working-tree policy.
        base (Policy): Policy read from the PR base commit.
        revision (str): Immutable Git base tree containing the original source blobs.
    Returns:
        set[str]: Removed packages with no surviving tree, relative source path or content hash.
    Raises:
        ValueError: Inventory expansion fails.
        subprocess.CalledProcessError: Git cannot read source identities.
    """
    files = repository_files(root)
    candidates = {
        name
        for name, package in base.packages.items()
        if name not in current.packages and not any(Path(file).is_relative_to(package.root) for file in files)
    }
    if not candidates:
        return set()
    after = inventory_scopes(root, current)
    current_paths = set().union(*after.values())
    relative_paths = {
        Path(path).relative_to(current.packages[name].root).as_posix()
        for (name, _signal), paths in after.items()
        for path in paths
    }
    hashes = set(git_read(root, ["hash-object", "--no-filters", "--", *sorted(current_paths)]).splitlines())
    before = inventory_scopes(root, base, repository_files(root, revision))
    retired: set[str] = set()
    for name in sorted(candidates):
        paths = before[name, "owned"]
        original_relative = {Path(path).relative_to(base.packages[name].root).as_posix() for path in paths}
        original_hashes = set(
            git_read(root, ["rev-parse", *[f"{revision}:{path}" for path in sorted(paths)]]).splitlines()
        )
        if original_relative.isdisjoint(relative_paths) and original_hashes.isdisjoint(hashes):
            retired.add(name)
    return retired


def check_inventory_ratchet(root: Path, current: Policy, base: Policy, revision: str) -> None:
    """Reject undeclared membership loss except for entirely deleted package trees.

    Parameters:
        root (Path): Absolute repository root.
        current (Policy): Current working-tree policy.
        base (Policy): Policy read from the PR base commit.
        revision (str): Immutable Git base tree used to expand the base policy.
    Returns:
        None: Retained-package membership losses have explicit reviewed declarations.
    Raises:
        ValueError: A loss is undeclared, a declaration is stale or a replacement is invalid.
        subprocess.CalledProcessError: The base Git tree cannot be read.
    """
    before = inventory_scopes(root, base, repository_files(root, revision))
    after = inventory_scopes(root, current)
    retired = deleted_packages(root, current, base, revision)
    losses = {
        (name, signal, path)
        for (name, signal), files in before.items()
        if name not in retired
        for path in files - after.get((name, signal), set())
    }
    historical = {entry.model_dump_json() for entry in base.reclassifications}
    declarations: dict[tuple[str, str, str], Reclassification] = {}
    for entry in current.reclassifications:
        if entry.model_dump_json() in historical:
            continue
        key = (entry.package, entry.signal, entry.path)
        if key in declarations or key not in losses:
            raise ValueError(f"Duplicate or stale `reclassification`: '{key}'")
        # A move may cross packages (e.g. shared helpers into `tests/lib`), so any current scope of the
        # same signal can hold the replacement.
        replacement = entry.replacement
        if replacement is not None and not any(
            replacement in files for (_, signal), files in after.items() if signal == key[1]
        ):
            raise ValueError(f"Replacement is outside current inventory: '{entry.replacement}'")
        declarations[key] = entry
    missing = losses - declarations.keys()
    if missing:
        raise ValueError(f"Inventory ratchet requires `reclassifications`: '{sorted(missing)}'")


def audit_inventory(root: Path, policy: Policy, files: set[str]) -> set[str]:
    """Find executable source absent from reviewed scope, failing closed on unknown suffixes.

    Parameters:
        root (Path): Absolute repository root.
        policy (Policy): Current measured and pending source declarations.
        files (set[str]): Repository-wide nonignored working paths, including new files.
    Returns:
        set[str]: Unaccounted executable source paths; an empty set passes the audit.
    Raises:
        ValueError: Ownership expansion fails, helper paths are absent, duplicated or production-owned,
            an unmeasured tree is missing or overlaps owned source, or an exclusion glob matches nothing.
        subprocess.CalledProcessError: Git cannot list the index for gitlinks.
    """
    covered = {file for files_in_scope in inventory_scopes(root, policy).values() for file in files_in_scope}
    helpers = {helper.path for helper in policy.verification_helpers}
    if len(helpers) != len(policy.verification_helpers):
        raise ValueError("Duplicate `verification_helpers` paths")
    if helpers - files:
        raise ValueError(
            f"Verification helpers do not exist in the working tree: '{sorted(helpers - files)}'"
        )
    if helpers & covered:
        raise ValueError(f"Verification helpers overlap production inventory: '{sorted(helpers & covered)}'")
    links = gitlinks(root)
    trees = check_unmeasured_trees(root, policy, covered, links)
    check_exclusions_match(policy, files)
    unknown = {link for link in links if not any(Path(link).is_relative_to(tree) for tree in trees)}
    for file in files:
        path = Path(file)
        if is_test_path(path) or any(path.is_relative_to(tree) for tree in trees):
            continue
        if not is_executable_candidate(root, path):
            continue
        if file in covered or file in helpers:
            continue
        excluded = any(
            path.is_relative_to(package.root)
            and any(path.relative_to(package.root).full_match(item.path) for item in package.exclusions)
            for package in policy.packages.values()
        )
        if not excluded:
            unknown.add(file)
    return unknown


def gitlinks(root: Path) -> set[str]:
    """List submodule paths (mode 160000), which `ls-files --others` and `is_file` both hide.

    Parameters:
        root (Path): Absolute repository root.
    Returns:
        set[str]: Repository-relative gitlink paths in the index.
    Raises:
        subprocess.CalledProcessError: Git cannot read the index.
    """
    rows = git_read(root, ["ls-files", "-s", "-z"]).split("\0")
    return {row.split("\t", 1)[1] for row in rows if row.startswith("160000 ")}


def check_unmeasured_trees(root: Path, policy: Policy, covered: set[str], links: set[str]) -> list[Path]:
    """Validate each unmeasured tree against the tree, the packages and the inventory.

    The tracking issue's open state is not checked: the gate has no network.

    Parameters:
        root (Path): Absolute repository root.
        policy (Policy): Current policy.
        covered (set[str]): Repository-relative paths already owned by a package.
        links (set[str]): Gitlink paths from `gitlinks`.
    Returns:
        list[Path]: Validated tree paths.
    Raises:
        ValueError: A tree is missing, is not a directory or gitlink, or overlaps owned source.
    """
    trees = [Path(tree.path) for tree in policy.unmeasured_trees]
    for tree in trees:
        if not ((root / tree).is_dir() or tree.as_posix() in links):
            raise ValueError(f"Unmeasured tree is not an existing directory or gitlink: '{tree}'")
        for package in policy.packages.values():
            base = Path(package.root)
            if base != Path() and (tree.is_relative_to(base) or base.is_relative_to(tree)):
                raise ValueError(f"Unmeasured tree overlaps package root '{package.root}': '{tree}'")
        if any(Path(file).is_relative_to(tree) for file in covered):
            raise ValueError(f"Unmeasured tree contains owned source: '{tree}'")
    return trees


def check_exclusions_match(policy: Policy, files: set[str]) -> None:
    """Require every exclusion glob to hit an existing package file, so none is dead.

    Generated outputs (e.g. `dist/**`) are exempted by the audit without being owned, so the match is
    against the package root, not only the owned set.

    Parameters:
        policy (Policy): Current policy.
        files (set[str]): Repository-relative working paths.
    Returns:
        None: Every exclusion matches at least one file under its package root.
    Raises:
        ValueError: An exclusion matches no existing file.
    """
    for name, package in policy.packages.items():
        inside = [
            Path(file).relative_to(package.root) for file in files if Path(file).is_relative_to(package.root)
        ]
        for item in package.exclusions:
            if not any(path.full_match(item.path) for path in inside):
                raise ValueError(f"Exclusion matches no existing file: '{name}': '{item.path}'")


def is_executable_candidate(root: Path, path: Path) -> bool:
    """Fail closed: every file is executable source unless its kind is positively known to be inert.

    Parameters:
        root (Path): Absolute repository root, used to sniff extensionless files.
        path (Path): Repository-relative path.
    Returns:
        bool: Whether the file must be inventoried; unknown suffixes and extensionless shebang scripts are.
    Raises:
        None: An unreadable extensionless file counts as source, never as inert.
    """
    if path.suffix in SOURCE_SUFFIXES:
        return True
    if path.suffix in NON_SOURCE_SUFFIXES:
        return False
    if path.suffix == "":
        try:
            with (root / path).open("rb") as handle:
                return handle.read(2) == b"#!"
        except OSError:
            return True
    return True


def check_enforcement_changes(current: Policy, base: Policy) -> None:
    """Require fresh, exact declarations for every enforced-to-report-only transition.

    Parameters:
        current (Policy): Current signal enforcement and reviewed change ledger.
        base (Policy): Base-tree enforcement and historical ledger entries.
    Returns:
        None: All downgrades have new, unambiguous reasoned entries.
    Raises:
        ValueError: A downgrade lacks a new entry, or an entry is duplicate or stale.
    """
    downgrades = {
        (name, signal_name)
        for name, package in base.packages.items()
        for signal_name, signal in package.signals.items()
        if signal.enforcement == "enforced"
        and name in current.packages
        and signal_name in current.packages[name].signals
        and current.packages[name].signals[signal_name].enforcement == "report-only"
    }
    check_ledger(
        "enforcement_changes",
        "Enforcement downgrade",
        downgrades,
        (((entry.package, entry.signal), entry) for entry in current.enforcement_changes),
        {entry.model_dump_json() for entry in base.enforcement_changes},
    )


def check_ledger(
    ledger: str,
    change: str,
    required: AbstractSet[tuple[str, ...]],
    entries: Iterable[tuple[tuple[str, ...], BaseModel]],
    historical: set[str],
) -> None:
    """Require one new, exact ledger entry per reviewed change relative to the base.

    Parameters:
        ledger (str): Policy list name, for messages.
        change (str): Kind of change the ledger declares, for messages.
        required (AbstractSet[tuple[str, ...]]): Keys of the changes this policy makes against its base.
        entries (Iterable[tuple[tuple[str, ...], BaseModel]]): Current ledger entries with their keys.
        historical (set[str]): Serialized base entries, which never justify a new change.
    Returns:
        None: Every change has exactly one new entry, and every new entry a change.
    Raises:
        ValueError: A change lacks a new entry, or an entry is duplicate (historical copies included)
            or stale.
    """
    declared: set[tuple[str, ...]] = set()
    seen: set[str] = set()
    for key, entry in entries:
        serialized = entry.model_dump_json()
        if serialized in seen:
            raise ValueError(f"Duplicate or stale `{ledger}` entry: '{key}'")
        seen.add(serialized)
        if serialized in historical:
            continue
        if key not in required or key in declared:
            raise ValueError(f"Duplicate or stale `{ledger}` entry: '{key}'")
        declared.add(key)
    if required - declared:
        raise ValueError(f"{change} requires new `{ledger}`: '{sorted(required - declared)}'")


def source_sha256(path: Path) -> str | None:
    """Hash a source file as the native producers record it.

    Parameters:
        path (Path): Checkout source path.
    Returns:
        str | None: SHA-256 hex digest, or null when the file no longer exists.
    Raises:
        OSError: An existing path cannot be read.
    """
    try:
        return sha256(path.read_bytes()).hexdigest()
    except FileNotFoundError:
        return None


def misrecorded_mapped_totals(current: Policy, base: Policy, root: Path) -> list[str]:
    """Find new or modified records whose hash is not the checkout source's.

    A wrong hash would make accounting treat the record as stale and skip its totals for good,
    so every record this policy adds or edits must describe the checkout it ships with.

    Parameters:
        current (Policy): Current policy and its mapped totals.
        base (Policy): Base policy; records identical to its own are left to accounting.
        root (Path): Checkout to hash.
    Returns:
        list[str]: Sorted `package/signal/os 'path'` labels of misrecorded records.
    Raises:
        OSError: A recorded source exists but cannot be read.
    """
    misrecorded = []
    for name, package in current.packages.items():
        previous = base.packages.get(name)
        for signal_name, signal in package.signals.items():
            old = previous.signals.get(signal_name) if previous is not None else None
            for runner_os, records in signal.mapped_totals.items():
                kept = old.mapped_totals.get(runner_os, {}) if old is not None else {}
                for path, record in records.items():
                    if (
                        record != kept.get(path)
                        and source_sha256(root / package.root / path) != record.sha256
                    ):
                        misrecorded.append(f"{name}/{signal_name}/{runner_os} '{path}'")
    return sorted(misrecorded)


def weakened_mapped_totals(current: Policy, base: Policy, root: Path | None) -> set[tuple[str, ...]]:
    """Find signals whose recorded denominators drop for source the base already measured.

    A base record still describes the checkout when its hash matches the file. Lowering a total
    then needs a reviewed remeasurement, and so does dropping the record of any source that still
    exists. A changed source may be refreshed, and a deleted source's record removed, freely.
    Without a checkout, every recorded source counts as unchanged and a rehash is a shrink.

    Parameters:
        current (Policy): Current policy and its mapped totals.
        base (Policy): Base policy and the mapped totals it recorded.
        root (Path | None): Checkout to hash, or null to treat every recorded source as unchanged.
    Returns:
        set[tuple[str, ...]]: `(package, signal, os)` keys that need a `remeasurements` entry.
    Raises:
        OSError: A recorded source exists but cannot be read.
    """
    weakened: set[tuple[str, ...]] = set()
    for name, previous in base.packages.items():
        package = current.packages.get(name)
        for signal_name, old in previous.signals.items():
            # `check_ratchet` refuses or justifies removed packages and signals.
            new = package.signals.get(signal_name) if package is not None else None
            if package is None or new is None:
                continue
            for runner_os, recorded in old.mapped_totals.items():
                kept = new.mapped_totals.get(runner_os, {})
                for path, before in recorded.items():
                    after = kept.get(path)
                    checkout = before.sha256 if root is None else source_sha256(root / package.root / path)
                    unchanged = checkout == before.sha256
                    if (after is None and checkout is not None) or (
                        unchanged
                        and after is not None
                        and (
                            after.sha256 != before.sha256
                            or after.lines < before.lines
                            or after.functions < before.functions
                        )
                    ):
                        weakened.add((name, signal_name, runner_os))
    return weakened


def check_remeasurements(current: Policy, base: Policy, root: Path | None) -> None:
    """Require a fresh reasoned entry for every shrink of unchanged source's mapped totals.

    Parameters:
        current (Policy): Current mapped totals and remeasurement ledger.
        base (Policy): Base mapped totals and historical ledger entries.
        root (Path | None): Checkout to hash, or null to treat every recorded source as unchanged.
    Returns:
        None: Every new or edited record hashes the checkout, and every weakened record has one new,
        exact `remeasurements` entry.
    Raises:
        ValueError: A record is misrecorded, a shrink lacks a new entry, or an entry is duplicate or
            stale.
        OSError: A recorded source exists but cannot be read.
    """
    misrecorded = misrecorded_mapped_totals(current, base, root) if root is not None else []
    if misrecorded:
        raise ValueError(
            "Mapped totals must hash the checkout source; replay a matching artifact with `--measure` "
            f"and record its proposed `mapped_totals`: {', '.join(misrecorded)}"
        )
    check_ledger(
        "remeasurements",
        "Lowering or dropping mapped totals of live source",
        weakened_mapped_totals(current, base, root),
        (((entry.package, entry.signal, entry.os), entry) for entry in current.remeasurements),
        {entry.model_dump_json() for entry in base.remeasurements},
    )


def loosens(budget: Counts, floor: Counts) -> bool:
    """Compare a budget with the base floor it must not exceed, counter by counter.

    Parameters:
        budget (Counts): Current budget.
        floor (Counts): Base budget.
    Returns:
        bool: Whether any counter rises, or a branch or statement cap the base had is dropped.
    Raises:
        None.
    """
    return (
        budget.lines > floor.lines
        or budget.functions > floor.functions
        or (floor.branches is not None and (budget.branches is None or budget.branches > floor.branches))
        or (
            floor.statements is not None
            and (budget.statements is None or budget.statements > floor.statements)
        )
    )


def check_ratchet(current: Policy, base: Policy, *, root: Path | None = None, revision: str = "HEAD") -> None:
    """Ratchet enforced budgets and require explicit declarations for enforcement downgrades.

    Parameters:
        current (Policy): Current working-tree policy.
        base (Policy): Policy read from the PR base commit.
        root (Path | None): Repository root for genuine-deletion proof, or null to forbid measured removals.
        revision (str): Immutable Git base tree containing the original inventory and source blobs.
    Returns:
        None: Surviving source budgets, OS membership and enforcement preserve the base ratchet.
    Raises:
        ValueError: A measured package with surviving files is removed, or budgets, enforcement
            transitions or the final target are weakened.
    """
    if base.enforce_target and not current.enforce_target:
        raise ValueError("Cannot disable global target")
    if loosens(current.target, base.target):
        raise ValueError("Cannot loosen the target")
    check_enforcement_changes(current, base)
    check_remeasurements(current, base, root)
    retired = deleted_packages(root, current, base, revision) if root is not None else set()
    for name, previous in base.packages.items():
        if name not in current.packages:
            # A pending package has no signals, hence no budget to lose; `check_inventory_ratchet`
            # still requires a `reclassifications` entry for each of its sources.
            if previous.status == "pending" or name in retired:
                continue
            raise ValueError(f"Removed package: '{name}'")
        package = current.packages[name]
        if previous.goal == "100-percent" and package.goal != previous.goal:
            raise ValueError(f"Cannot remove package from global goal: '{name}'")
        for signal_name, old in previous.signals.items():
            if signal_name not in package.signals:
                raise ValueError(f"Removed signal: '{name}/{signal_name}'")
            check_signal_ratchet(f"{name}/{signal_name}", package.signals[signal_name], old)


def check_signal_ratchet(label: str, new: Signal, old: Signal) -> None:
    """Ratchet one signal's hosts, producer gate and per-OS floors against its base declaration.

    Parameters:
        label (str): `package/signal` for error messages.
        new (Signal): Current declaration.
        old (Signal): Base declaration.
    Returns:
        None: The signal preserves the base ratchet.
    Raises:
        ValueError: A host is newly skipped, the gate changes, an OS floor disappears or an enforced
            counter (including a branch or statement cap) is raised or dropped.
    """
    if not set(old.platforms) <= set(new.platforms):
        raise ValueError(f"Cannot remove measured platforms: '{label}'")
    if not set(new.skip_os) <= set(old.skip_os):
        raise ValueError(f"Cannot add skipped platforms: '{label}'")
    if not set(new.skip_hosts) <= set(old.skip_hosts):
        raise ValueError(f"Cannot add skipped hosts: '{label}'")
    if new.gate != old.gate:
        raise ValueError(f"Cannot change a signal's producer gate: '{label}'")
    for runner_os, floor in old.max_uncovered.items():
        if runner_os not in new.max_uncovered:
            raise ValueError(f"Missing OS floor: '{label}/{runner_os}'")
        if old.enforcement == new.enforcement == "enforced" and loosens(new.max_uncovered[runner_os], floor):
            raise ValueError(f"Ratchet violation: '{label}/{runner_os}'")


class LLVMMetric(BaseModel):
    model_config = ConfigDict(strict=True)
    count: int = Field(ge=0, description="Total native LLVM units; percentages never enter accounting.")
    covered: int = Field(ge=0, description="Executed native LLVM units, bounded by the total.")

    @model_validator(mode="after")
    def bounded(self) -> LLVMMetric:
        """Reject impossible covered counts before computing misses.

        Parameters:
            None.
        Returns:
            LLVMMetric: Validated total and covered counts.
        Raises:
            ValueError: Covered units exceed the total.
        """
        if self.covered > self.count:
            raise ValueError("LLVM covered count exceeds total")
        return self


class LLVMFile(BaseModel):
    model_config = ConfigDict(strict=True)
    filename: str = Field(description="Raw LLVM source path before policy-root normalization.")
    summary: dict[str, LLVMMetric] = Field(description="Required native line/function/region counters.")


class LLVMData(BaseModel):
    files: list[LLVMFile] = Field(description="One binary's exported file map.")


class LLVMReport(BaseModel):
    type: Literal["llvm.coverage.json.export"] = Field(description="Native LLVM export discriminator.")
    version: Literal["3.1.0"] = Field(description="Export schema from the pinned Rust/LLVM producer.")
    data: list[LLVMData] = Field(
        min_length=1,
        max_length=1,
        description="Single source map; multiple maps need an explicit upstream merge.",
    )


def is_llvm_producer(producer: str) -> bool:
    """Whether the declared producer uses LLVM source counters and region units.

    Parameters:
        producer (str): Producer name from the signal declaration.
    Returns:
        bool: True for raw LLVM JSON or paired LCOV and JSON.
    Raises:
        None.
    """
    return producer in {"llvm-cov", "llvm-lcov"}


def read_llvm_reports(path: Path, signal: Signal) -> tuple[LLVMReport, dict[str, FileCoverage] | None]:
    """Read the raw export and require a matching source map for a paired LCOV signal.

    Parameters:
        path (Path): Primary report path.
        signal (Signal): LLVM dialect that selects one or both inputs.
    Returns:
        tuple[LLVMReport, dict[str, FileCoverage] | None]: Raw JSON and optional LCOV totals.
    Raises:
        OSError: A required report cannot be read.
        ValueError: A report is invalid or source lists disagree.
    """
    if signal.producer == "llvm-cov":
        return LLVMReport.model_validate_json(path.read_text()), None
    lcov = parse_lcov(path.read_text(), llvm=True)
    report = LLVMReport.model_validate_json(path.with_name("coverage.json").read_text())
    if lcov.keys() != {file.filename for file in report.data[0].files}:
        raise ValueError("LLVM LCOV and JSON source lists differ")
    return report, lcov


class LLVMSourceMetadata(BaseModel):
    source_hashes: dict[str, str] = Field(
        alias="sourceHashes", description="Crate-relative SHA-256 digests from the producer."
    )


def verify_llvm_source_hashes(metadata: Path, crate: Path) -> None:
    """Match the Windows producer's complete native inputs against the checkout.

    Parameters:
        metadata (Path): Producer metadata beside the paired reports.
        crate (Path): Source checkout's native crate root.
    Returns:
        None.
    Raises:
        ValueError: Metadata is missing, invalid, or describes different crate inputs.
        OSError: A checkout input cannot be read.
    """
    try:
        recorded = LLVMSourceMetadata.model_validate_json(metadata.read_bytes()).source_hashes
    except (OSError, ValueError) as error:
        raise ValueError(f"Cannot read Windows coverage metadata '{metadata}': {error}") from error
    # Match collectSourceHashes in packages/computer-use/scripts/rust-coverage.mjs.
    inputs = [crate / "Cargo.toml", crate / "Cargo.lock"]
    for directory in ("src", "tests"):
        inputs.extend(file for file in (crate / directory).rglob("*") if file.is_file())
    current = {file.relative_to(crate).as_posix(): sha256(file.read_bytes()).hexdigest() for file in inputs}
    if recorded != current:
        raise ValueError("Windows coverage metadata source hashes differ from the checkout")


def llvm_records(
    root: Path, package: Package, signal: Signal, expected: set[str], reports_root: Path | None
) -> dict[str, FileCoverage]:
    """Read native counters with complete source membership and honest region units.

    Parameters:
        root (Path): Source checkout, used to validate map-free declaration modules.
        package (Package): Structurally scoped native source inventory.
        signal (Signal): Raw LLVM JSON or paired LCOV and JSON producer declaration.
        expected (set[str]): Every owned Rust source, including separately named test modules in src.
        reports_root (Path | None): Downloaded artifact root, otherwise the checkout.
    Returns:
        dict[str, FileCoverage]: File counters, with regions separate from unproduced branches.
    Raises:
        ValueError: Malformed, duplicate, missing executable or zero-total source data.
        OSError: A report or classified source cannot be read.
    """
    path = (reports_root or root) / package.root / signal.report
    if signal.producer == "llvm-lcov":
        verify_llvm_source_hashes(path.with_name("metadata.json"), root / package.root / WINDOWS_CRATE)
    report, lcov = read_llvm_reports(path, signal)
    records: dict[str, NativeFileCoverage] = {}
    marker = f"/{package.root}/"
    for file in report.data[0].files:
        filename = file.filename.replace("\\", "/")
        relative = filename.split(marker, 1)[1] if marker in filename else filename
        if relative not in expected:
            # Dependency/sysroot/integration-test files are not production source. An unknown
            # source inside the package is an inventory error, never a filename-based exemption.
            if (
                marker in filename
                and not is_test_path(Path(relative))
                and not RUST_SYSROOT.fullmatch(relative)
            ):
                raise ValueError(f"LLVM source outside inventory: '{relative}'")
            continue
        if relative in records:
            raise ValueError(f"Duplicate LLVM source: '{relative}'")
        if not {"lines", "functions", "regions"} <= file.summary.keys():
            raise ValueError(f"LLVM source lacks line/function/region counters: '{relative}'")
        lines, functions, regions = (file.summary[key] for key in ("lines", "functions", "regions"))
        counters = FileCoverage(
            lines.count,
            lines.count - lines.covered,
            functions.count,
            functions.count - functions.covered,
            0,
            0,
        )
        if lcov is not None and lcov[file.filename] != counters:
            raise ValueError(f"LLVM LCOV and JSON counters differ: '{relative}'")
        records[relative] = NativeFileCoverage(
            **vars(counters),
            regions=regions.count,
            uncovered_regions=regions.count - regions.covered,
        )
    for relative in sorted(expected):
        counters = records.get(relative)
        if counters is not None and (counters.lines or counters.functions or counters.regions):
            continue
        source = (root / package.root / relative).read_text()
        declarations = (
            WINDOWS_RUST_DECLARATIONS.fullmatch(source)
            if signal.producer == "llvm-lcov"
            else RUST_DECLARATIONS.fullmatch(RUST_LINE_COMMENT.sub("", source))
        )
        if not declarations:
            reason = (
                "Expected executable LLVM source missing"
                if counters is None
                else "Unvalidated zero-executable LLVM source"
            )
            raise ValueError(f"{reason}: '{relative}'")
        if counters is None:
            records[relative] = NativeFileCoverage(0, 0, 0, 0, 0, 0)
    if not sum(c.regions for c in records.values()) or not sum(c.lines for c in records.values()):
        raise ValueError("Zero total native executable regions/lines")
    return dict(records)


def reads_statements(signal: Signal) -> bool:
    """Whether the signal's producer writes a statement summary this accounting must read.

    Parameters:
        signal (Signal): The signal under check.
    Returns:
        bool: True when `json-summary` is a declared reporter.
    Raises:
        None.
    """
    return "json-summary" in signal.reporters


def parse_statement_summary(text: str, base: Path) -> dict[str, tuple[int, int]]:
    """Parse an Istanbul or V8 `json-summary` report into per-file statement totals.

    Parameters:
        text (str): Complete `coverage-summary.json` document.
        base (Path): Directory that relative source keys are resolved against.
    Returns:
        dict[str, tuple[int, int]]: Normalized POSIX source path -> (statements, covered statements).
            Absolute keys stay anchored to the producing checkout; see `statement_counts`.
    Raises:
        ValueError: The document is malformed, empty, duplicated or inconsistent.
    """
    try:
        document = json.loads(text)
    except json.JSONDecodeError as error:
        raise ValueError(f"Malformed statement summary: {error}") from error
    if not isinstance(document, dict) or not isinstance(document.get("total"), dict):
        raise ValueError("Malformed statement summary: no `total` entry")
    files: dict[str, tuple[int, int]] = {}
    for key, entry in document.items():
        if key == "total":
            continue
        counter = entry.get("statements") if isinstance(entry, dict) else None
        total = counter.get("total") if isinstance(counter, dict) else None
        covered = counter.get("covered") if isinstance(counter, dict) else None
        if not (
            isinstance(total, int)
            and isinstance(covered, int)
            and not isinstance(total, bool)
            and not isinstance(covered, bool)
            and total >= 0
            and covered >= 0
        ):
            raise ValueError(f"Malformed statement counter: '{key}'")
        if covered > total:
            raise ValueError(f"Inconsistent statement counter: '{key}'")
        resolved = (Path(key) if Path(key).is_absolute() else base / key).resolve().as_posix()
        if resolved in files:
            raise ValueError(f"Duplicate statement summary source: '{key}'")
        files[resolved] = (total, covered)
    if not files:
        raise ValueError("Empty statement summary")
    return files


def statement_counts(
    summary: dict[str, tuple[int, int]], root: Path, resolved: Path
) -> tuple[int, int] | None:
    """Find one source's statement totals, wherever the producing checkout lived.

    Istanbul and V8 key `coverage-summary.json` by absolute path, while the fan-in accounts reports on a
    different runner than the one that produced them (macOS reports are replayed on Ubuntu). An exact match
    wins; otherwise the repository-relative path must be the unique suffix of one summary key.

    Parameters:
        summary (dict[str, tuple[int, int]]): Parsed per-file totals.
        root (Path): Absolute repository root the LCOV record was resolved against.
        resolved (Path): The record's resolved source path under `root`.
    Returns:
        tuple[int, int] | None: (statements, covered), or None when no key names the source.
    Raises:
        ValueError: More than one summary key matches the repository-relative path.
    """
    exact = summary.get(resolved.as_posix())
    if exact is not None:
        return exact
    suffix = "/" + resolved.relative_to(root.resolve()).as_posix()
    matches = [counts for key, counts in summary.items() if key.endswith(suffix)]
    if len(matches) > 1:
        raise ValueError(f"Ambiguous statement summary source: '{suffix[1:]}'")
    return matches[0] if matches else None


def read_statement_summary(
    root: Path, package: Package, signal: Signal, reports_root: Path | None
) -> dict[str, tuple[int, int]]:
    """Read the `coverage-summary.json` written next to the signal's LCOV report.

    Parameters:
        root (Path): Absolute repository root.
        package (Package): Package whose root anchors the report.
        signal (Signal): Signal declaring the `json-summary` reporter.
        reports_root (Path | None): Downloaded artifact root, or null for working-tree reports.
    Returns:
        dict[str, tuple[int, int]]: Per-file statement totals keyed by normalized path.
    Raises:
        ValueError: The summary is missing, malformed or empty.
    """
    path = ((reports_root or root) / package.root / signal.report).with_name("coverage-summary.json")
    try:
        text = path.read_text()
    except OSError as error:
        raise ValueError(f"Statement producer missing: cannot read '{path.name}': {error}") from error
    return parse_statement_summary(text, root / package.root)


def scoped_records(
    root: Path, policy: Policy, package: Package, signal: Signal, reports_root: Path | None = None
) -> dict[str, FileCoverage]:
    """Dispatch native or LCOV source accounting.

    Parameters:
        root (Path): Repository source root.
        policy (Policy): Complete owned source policy.
        package (Package): Owning package.
        signal (Signal): Independent producer declaration.
        reports_root (Path | None): Downloaded reports root or null for the checkout.
    Returns:
        dict[str, FileCoverage]: Validated package-relative counters.
    Raises:
        OSError: A report or source cannot be read.
        ValueError: Report or inventory validation fails.
    """
    if is_llvm_producer(signal.producer):
        expected = set(signal.files) if signal.files is not None else inventory(root, package)
        return llvm_records(root, package, signal, expected, reports_root)
    return scoped_lcov_records(root, policy, package, signal, reports_root)


def scoped_lcov_records(
    root: Path, policy: Policy, package: Package, signal: Signal, reports_root: Path | None = None
) -> dict[str, FileCoverage]:
    """Validate report membership without merging counters across packages.

    Parameters:
        root (Path): Absolute repository root.
        policy (Policy): Complete owned source policy.
        package (Package): Package whose signal is being accounted for.
        signal (Signal): Independent expected-file and report declaration.
        reports_root (Path | None): Downloaded artifact root, or null for working-tree reports.
    Returns:
        dict[str, FileCoverage]: Package-relative counters for expected executable source.
    Raises:
        OSError: The report cannot be read.
        ValueError: LCOV, membership, expected files or total owned executable lines are invalid.
    """
    expected = set(signal.files) if signal.files is not None else inventory(root, package)
    raw = parse_lcov(
        ((reports_root or root) / package.root / signal.report).read_text(),
        bare_sources=signal.producer == "coverage.py",
    )
    statements = (
        read_statement_summary(root, package, signal, reports_root) if reads_statements(signal) else None
    )
    records: dict[str, FileCoverage] = {}
    known = {
        (root / other.root / file).resolve()
        for other in policy.packages.values()
        for file in inventory(root, other) | set(other.test_helpers)
    }
    for path, counters in raw.items():
        resolved = (Path(path) if Path(path).is_absolute() else root / package.root / path).resolve()
        repository_path = resolved.relative_to(root.resolve())
        if (
            "node_modules" in repository_path.parts
            or is_test_path(repository_path)
            or repository_path.as_posix() in {helper.path for helper in policy.verification_helpers}
        ):
            continue
        excluded = any(
            resolved.is_relative_to((root / other.root).resolve())
            and any(
                resolved.relative_to((root / other.root).resolve()).full_match(item.path)
                for item in other.exclusions
            )
            for other in policy.packages.values()
        )
        if excluded:
            continue
        if not resolved.is_relative_to((root / package.root).resolve()):
            if resolved in known:
                continue
            raise ValueError(f"Report file not in policy: '{repository_path}'")
        relative = resolved.relative_to((root / package.root).resolve()).as_posix()
        if any(Path(relative).full_match(pattern) for pattern in package.test_helpers):
            continue
        if relative not in expected:
            raise ValueError(f"Report file not in policy: '{relative}'")
        if relative in records:
            raise ValueError(f"Duplicate normalized source: '{relative}'")
        counted = counters
        if statements is not None:
            found = statement_counts(statements, root, resolved)
            if found is None:
                raise ValueError(f"Statements missing for source: '{relative}'")
            total, covered = found
            counted = replace(counters, statements=total, uncovered_statements=total - covered)
        records[relative] = counted
    missing = expected - records.keys()
    if missing:
        raise ValueError(f"Expected files missing: '{sorted(missing)}'")
    if not sum(c.lines for c in records.values()):
        raise ValueError("Zero total owned lines")
    return records


def validate_signal_inventory(owned: set[str], signal_name: str, signal: Signal) -> None:
    """Validate expected-source scope independently of whether counts are enforced.

    Parameters:
        owned (set[str]): Complete expanded package-relative production inventory.
        signal_name (str): Primary or independent compatibility signal name.
        signal (Signal): Expected-source subset and enforcement declaration.
    Returns:
        None: Expected files belong to production, with complete enforced primary/Bun scope.
    Raises:
        ValueError: A subset is outside ownership or an enforced complete-source signal is partial.
    """
    expected = set(signal.files) if signal.files is not None else owned
    if not expected.issubset(owned):
        raise ValueError("Signal files are outside owned inventory")
    if signal_name == "primary" and expected != owned:
        raise ValueError("Primary signal must measure every owned executable file")
    if signal_name == "bun" and signal.enforcement == "enforced" and expected != owned:
        raise ValueError("Enforced Bun signal must measure every owned executable file")


def not_run_reason(
    signal: Signal,
    host: str | None,
    skipped_gates: frozenset[str],
    runner_os: str = sys.platform,
    *,
    package: str = "",
    skipped_packages: frozenset[str] = frozenset(),
) -> str:
    """Return why this run has no producer for a signal, or an empty string when the report is required.

    Parameters:
        signal (Signal): Signal declaration.
        host (str | None): CI host class, or null outside CI.
        skipped_gates (frozenset[str]): Make targets this run planned but skipped.
        runner_os (str): Measured platform selecting explicit native producer skips.
        package (str): The signal's package name.
        skipped_packages (frozenset[str]): Packages a partial run did not produce; all their signals are
            reported NOT RUN.
    Returns:
        str: The NOT RUN reason, empty when the signal must be accounted.
    Raises:
        None.
    """
    if runner_os not in signal.platforms or runner_os in signal.skip_os:
        return f"OS '{runner_os}' has no native producer"
    if host is not None and host in signal.skip_hosts:
        return f"host '{host}' has no producer in that cell"
    if signal.gate and signal.gate in skipped_gates:
        return f"this run skipped its producer gate '{signal.gate}'"
    if package and package in skipped_packages:
        return "this partial run did not run the package's full suite"
    return ""


def require_declared_gates(policy: Policy, skipped_gates: frozenset[str]) -> None:
    """Reject skipped gates no policy signal declares, so a typo cannot silently skip nothing.

    Parameters:
        policy (Policy): Policy whose signals declare their producer gates.
        skipped_gates (frozenset[str]): Make targets this run planned but skipped.
    Returns:
        None: The gates are all declared.
    Raises:
        ValueError: A skipped gate is declared by no policy signal.
    """
    declared = {signal.gate for package in policy.packages.values() for signal in package.signals.values()}
    undeclared = sorted(skipped_gates - (declared - {""}))
    if undeclared:
        raise ValueError(f"Skipped gates no policy signal declares: {undeclared}")


def require_declared_packages(policy: Policy, skipped_packages: frozenset[str]) -> None:
    """Reject skipped packages the policy does not declare, so a typo cannot silently skip nothing.

    Parameters:
        policy (Policy): Validated coverage inventory.
        skipped_packages (frozenset[str]): Packages a partial run did not produce.
    Returns:
        None: The packages are all declared.
    Raises:
        ValueError: A skipped package is not in the policy, or has a gate or no signals to report NOT RUN.
    """
    undeclared = sorted(skipped_packages - policy.packages.keys())
    if undeclared:
        raise ValueError(f"Skipped packages the policy does not declare: {undeclared}")
    gated = sorted(
        name
        for name in skipped_packages
        if any(signal.gate for signal in policy.packages[name].signals.values())
    )
    if gated:
        raise ValueError(f"Skipped packages must not have gated signals: {gated}")


def check_branch_cap(package: Package, signal: Signal, cap: Counts, records: dict[str, FileCoverage]) -> None:
    """Require a branch cap exactly when the producer emits branch records.

    A capped signal whose report has executable lines but no branch records fails closed, so a
    producer that silently stops writing `BRDA` rows can't read as zero uncovered branches.

    Parameters:
        package (Package): Package whose goal may exempt a report-only signal from branch caps.
        signal (Signal): The signal under check; an enforced signal always needs a branch cap.
        cap (Counts): The signal's declared per-OS budget or reference.
        records (dict[str, FileCoverage]): The signal's validated, scoped report records.
    Returns:
        None: The declared cap matches the producer's branch output.
    Raises:
        ValueError: Branch records have no cap (a report-only `goal: excluded` signal is exempt), or a
            cap has no branch records.
    """
    branches = sum(counters.branches for counters in records.values())
    exempt = package.goal == "excluded" and signal.enforcement == "report-only"
    if cap.branches is None and branches and not exempt:
        raise ValueError(f"Missing branch cap: the report has {branches} branch records")
    if cap.branches is not None and not branches and any(counters.lines for counters in records.values()):
        raise ValueError(
            "Branch producer missing: a branch cap is declared but the report has no BRDA records"
        )


def check_statement_cap(
    policy: Policy, package: Package, signal: Signal, cap: Counts, records: dict[str, FileCoverage]
) -> None:
    """Require a statement cap exactly when the producer writes a statement summary.

    Once `target.statements` is declared, every enforced Istanbul/V8 signal must declare both the
    `json-summary` reporter and a cap, so a producer that stops writing statements fails closed instead
    of reading as zero uncovered. coverage.py signals are exempt: its statements are its lines.

    Parameters:
        policy (Policy): Policy whose `target.statements` switches the requirement on.
        package (Package): Package whose goal may exempt a report-only signal from statement caps.
        signal (Signal): The signal under check.
        cap (Counts): The signal's declared per-OS budget or reference.
        records (dict[str, FileCoverage]): The signal's validated, scoped report records.
    Returns:
        None: The declared cap matches the producer's statement output.
    Raises:
        ValueError: A required cap or reporter is missing, a cap has no summary, or the summary has no
            statements.
    """
    declared = reads_statements(signal)
    exempt = package.goal == "excluded" and signal.enforcement == "report-only"
    required = (
        policy.target.statements is not None
        and signal.enforcement == "enforced"
        and signal.producer == "lcov"
    )
    if (declared or required) and cap.statements is None and not exempt:
        raise ValueError("Missing statement cap: this signal must declare `statements` and `json-summary`")
    if cap.statements is not None and not declared:
        raise ValueError("Statement producer missing: a statement cap is declared without `json-summary`")
    if declared and not sum(counters.statements or 0 for counters in records.values()):
        raise ValueError("Statement producer missing: the summary has no statements")


def check_mapped_totals(
    root: Path, package: Package, signal: Signal, runner_os: str, records: dict[str, FileCoverage]
) -> None:
    """Refuse mapped denominators that shrink while the measured source is unchanged.

    Paired exports can agree on a smaller map after a build or instrumentation change, so the
    uncovered count falls without any new test. Recorded totals of changed or deleted sources are
    stale: `stale_mapped_totals` lists them for a refresh, and they are not compared.

    Parameters:
        root (Path): Source checkout.
        package (Package): Package whose root anchors the recorded paths.
        signal (Signal): Signal with reviewed mapped totals.
        runner_os (str): Measured OS selecting the recorded totals.
        records (dict[str, FileCoverage]): Validated per-file counters from this run.
    Returns:
        None: No unchanged source lost mapped lines or functions, or the signal is report-only.
    Raises:
        ValueError: An enforced `llvm-lcov` signal records no totals for the OS, or an unchanged source
            has fewer mapped lines or functions than recorded.
        OSError: A recorded source exists but cannot be read.
    """
    if signal.enforcement != "enforced":
        return
    if signal.producer == "llvm-lcov" and runner_os not in signal.mapped_totals:
        # Paired exports can agree on a smaller denominator; only recorded totals expose that.
        # Checked per run, not in the schema, so a ratchet base from before `mapped_totals` parses.
        raise ValueError(
            f"Missing mapped totals: an enforced `llvm-lcov` signal needs '{runner_os}'; replay a "
            "matching artifact with `--measure` and record its proposed `mapped_totals` (an initial "
            "record needs no `remeasurements` entry)"
        )
    shrunk = []
    for path, recorded in sorted(signal.mapped_totals.get(runner_os, {}).items()):
        if source_sha256(root / package.root / path) != recorded.sha256:
            continue
        counters = records.get(path, FileCoverage(0, 0, 0, 0, 0, 0))
        if counters.lines < recorded.lines or counters.functions < recorded.functions:
            shrunk.append(
                f"'{path}' lines {recorded.lines} -> {counters.lines}, "
                f"functions {recorded.functions} -> {counters.functions}"
            )
    if shrunk:
        raise ValueError(
            "Mapped totals shrank without a source change; if the smaller map is reviewed, replay a "
            "matching artifact with `--measure`, record its proposed `mapped_totals` and add a new "
            f"`remeasurements` entry: {'; '.join(shrunk)}"
        )


def measured_mapped_totals(
    root: Path, policy: Policy, results: list[dict[str, object]], runner_os: str
) -> dict[str, dict[str, dict[str, MappedFile]]]:
    """Propose current mapped totals for every signal that tracks them.

    Parameters:
        root (Path): Source checkout whose files were measured.
        policy (Policy): Policy naming the tracked signals.
        results (list[dict[str, object]]): Per-file accounting rows.
        runner_os (str): Measured OS.
    Returns:
        dict[str, dict[str, dict[str, MappedFile]]]: Records by signal, OS and file, hashing the checkout.
    Raises:
        OSError: A measured source cannot be read.
        ValueError: A row's counters are not a valid record.
    """
    proposed: dict[str, dict[str, dict[str, MappedFile]]] = {}
    for row in results:
        package = policy.packages[str(row["package"])]
        signal = package.signals[str(row["signal"])]
        if not signal.mapped_totals and signal.producer != "llvm-lcov":
            continue
        path = str(row["file"])
        label = f"{row['package']}/{row['signal']}"
        proposed.setdefault(label, {}).setdefault(runner_os, {})[path] = MappedFile.model_validate(
            {
                "sha256": sha256((root / package.root / path).read_bytes()).hexdigest(),
                "lines": row["lines"],
                "functions": row["functions"],
            }
        )
    return proposed


def stale_mapped_totals(
    root: Path, policy: Policy, mapped: dict[str, dict[str, dict[str, MappedFile]]], runner_os: str
) -> dict[str, dict[str, list[str]]]:
    """List the files whose mapped denominator no current record guards, and warn loudly.

    A measured file is stale when it has no record or its record hashes other source, e.g. a new
    or edited file. A recorded file this run did not measure is stale when its source changed or
    was deleted. Accounting does not compare stale files; `check_stale_mapped_totals` fails an
    enforced signal on them.

    Parameters:
        root (Path): Source checkout.
        policy (Policy): Policy holding the recorded totals.
        mapped (dict[str, dict[str, dict[str, MappedFile]]]): This run's `measured_mapped_totals`.
        runner_os (str): Measured OS.
    Returns:
        dict[str, dict[str, list[str]]]: Sorted stale files by signal and OS; signals with none are
        omitted.
    Raises:
        OSError: A recorded source exists but cannot be read.
    """
    stale: dict[str, dict[str, list[str]]] = {}
    for label, platforms in mapped.items():
        name, signal_name = label.split("/")
        package = policy.packages[name]
        recorded = package.signals[signal_name].mapped_totals.get(cast(CoverageOS, runner_os), {})
        measured = platforms[runner_os]
        paths = {
            path
            for path, record in measured.items()
            if path not in recorded or recorded[path].sha256 != record.sha256
        } | {
            path
            for path, record in recorded.items()
            if path not in measured and source_sha256(root / package.root / path) != record.sha256
        }
        if paths:
            stale[label] = {runner_os: sorted(paths)}
            LOGGER.warning(
                f"STALE mapped totals, not compared (#1270): '{label}/{runner_os}' needs a reviewed "
                f"refresh; replay a matching artifact with `--measure`: {sorted(paths)}"
            )
    return stale


def check_stale_mapped_totals(
    policy: Policy, stale: dict[str, dict[str, list[str]]], *, measure: bool = False
) -> None:
    """Fail an enforced signal whose mapped denominators no current record guards (#1270).

    A stale record is not compared, so an instrumentation change that drops mapped units of an edited
    file would pass silently. Failing forces the PR that changes the source to record a refresh from
    a reviewed `--measure` replay: any shrink becomes a reviewable policy diff (a refreshed record with
    the new hash and lower total). It does not prove the source edit caused the shrink. Refreshing
    automatically from this run's own totals would accept the shrink unreviewed. Report-only signals
    and `--measure` replays keep the warning.

    Parameters:
        policy (Policy): Policy naming each signal's enforcement.
        stale (dict[str, dict[str, list[str]]]): `stale_mapped_totals` output for this run.
        measure (bool): Whether this run is a `--measure` replay proposing the refresh.
    Returns:
        None: No enforced signal has stale files, or this run only measures.
    Raises:
        ValueError: An enforced signal lists stale files outside a `--measure` replay.
    """
    if measure:
        return
    unguarded = []
    for label, platforms in sorted(stale.items()):
        name, signal_name = label.split("/")
        if policy.packages[name].signals[signal_name].enforcement == "enforced":
            unguarded += [f"'{label}/{runner_os}' {paths}" for runner_os, paths in sorted(platforms.items())]
    if unguarded:
        raise ValueError(
            "Stale mapped totals (#1270): replay the matching hosted coverage artifact against the "
            "source checkout (`scripts/coverage_accounting.py --measure`, see docs/coverage.md), "
            "review the proposed records and update `mapped_totals` in coverage/policy.json (a "
            "refresh of new, edited or deleted source needs no `remeasurements` entry): "
            f"{'; '.join(unguarded)}"
        )


def serialized_mapped_totals(
    mapped: dict[str, dict[str, dict[str, MappedFile]]],
) -> dict[str, dict[str, dict[str, dict[str, object]]]]:
    """Serialize measured mapped totals for the JSON summary, the only untyped boundary.

    Parameters:
        mapped (dict[str, dict[str, dict[str, MappedFile]]]): Records by signal, OS and file.
    Returns:
        dict[str, dict[str, dict[str, dict[str, object]]]]: The same records as plain JSON objects.
    Raises:
        None.
    """
    return {
        label: {
            runner_os: {path: record.model_dump() for path, record in records.items()}
            for runner_os, records in platforms.items()
        }
        for label, platforms in mapped.items()
    }


def describe(lines: int, functions: int, branches: int | None, statements: int | None = None) -> str:
    """Format uncovered counters for budget messages.

    Parameters:
        lines (int): Uncovered lines.
        functions (int): Uncovered functions.
        branches (int | None): Uncovered branches, or null when the signal has no branch cap.
        statements (int | None): Uncovered statements, or null when the signal has no statement cap.
    Returns:
        str: Human-readable counter list; branches and statements appear only when capped.
    Raises:
        None.
    """
    return (
        f"{lines} lines, {functions} functions"
        + ("" if branches is None else f", {branches} branches")
        + ("" if statements is None else f", {statements} statements")
    )


def account(
    root: Path,
    policy: Policy,
    runner_os: str = sys.platform,
    reports_root: Path | None = None,
    measure: bool = False,
    *,
    host: str | None = None,
    skipped_gates: frozenset[str] = frozenset(),
    skipped_packages: frozenset[str] = frozenset(),
) -> tuple[list[dict[str, object]], list[str]]:
    """Account for independent package/file counters and retain signal failures.

    Parameters:
        root (Path): Absolute repository root.
        policy (Policy): Validated coverage inventory and budgets.
        runner_os (str): Measured runner platform (darwin, linux or win32).
        reports_root (Path | None): Downloaded artifact root, or null for working-tree reports.
        measure (bool): Report validated measurements without enforcing budgets; not a gate.
        host (str | None): CI host class; signals listing it in `skip_hosts` are reported NOT RUN.
        skipped_gates (frozenset[str]): Make targets this run planned but skipped; a signal whose `gate`
            is one of them is reported NOT RUN.
        skipped_packages (frozenset[str]): Packages a partial run did not produce; every signal is reported
            NOT RUN.
    Returns:
        tuple[list[dict[str, object]], list[str]]: Per-file metrics and explicit accounting failures.
    Raises:
        ValueError: The OS is unmeasured, a skipped gate or package is declared by no policy signal, or a
            package inventory cannot be expanded.
    """
    if runner_os not in COVERAGE_OSES:
        raise ValueError(f"Coverage is not measured on OS: '{runner_os}'")
    require_declared_gates(policy, skipped_gates)
    require_declared_packages(policy, skipped_packages)
    results: list[dict[str, object]] = []
    errors: list[str] = []
    for name, package in policy.packages.items():
        owned = inventory(root, package)
        if package.status == "pending":
            LOGGER.warning(f"NOT MEASURED, TRACKED: '{name}': {package.note}")
            if policy.enforce_target and package.goal == "100-percent":
                errors.append(f"Unmeasured package: '{name}'")
            continue
        for signal_name, signal in package.signals.items():
            label = f"{name}/{signal_name}"
            reason = not_run_reason(
                signal, host, skipped_gates, runner_os, package=name, skipped_packages=skipped_packages
            )
            if reason:
                LOGGER.warning(f"NOT RUN: '{label}': {reason}")
                continue
            try:
                validate_signal_inventory(owned, signal_name, signal)
                if not measure and runner_os not in signal.max_uncovered:
                    raise ValueError(f"Missing OS floor: '{runner_os}'")
                records = scoped_records(root, policy, package, signal, reports_root)
                uncovered_lines = sum(c.uncovered_lines for c in records.values())
                uncovered_functions = sum(c.uncovered_functions for c in records.values())
                uncovered_branches = sum(c.uncovered_branches for c in records.values())
                uncovered_statements = sum(c.uncovered_statements or 0 for c in records.values())
                for path, counters in sorted(records.items()):
                    item = {"package": name, "signal": signal_name, "os": runner_os, "file": path} | vars(
                        counters
                    )
                    results.append(
                        {
                            key: value
                            for key, value in item.items()
                            if key not in {"branches", "uncovered_branches"}
                        }
                        | {"branch_metric": "not-produced"}
                        if is_llvm_producer(signal.producer)
                        else item
                    )
                    LOGGER.info(f"{label} {path}: {counters}")
                LOGGER.info(
                    f"{label}/{runner_os} ({signal.enforcement}): "
                    f"uncovered lines={uncovered_lines}, functions={uncovered_functions}"
                    + ("" if is_llvm_producer(signal.producer) else f", branches={uncovered_branches}")
                    + (f", statements={uncovered_statements}" if reads_statements(signal) else "")
                )
                reference = signal.max_uncovered.get(runner_os)
                if reference is not None:
                    capped = reference.branches is not None
                    counted = reference.statements is not None
                    LOGGER.info(
                        f"{label}/{runner_os}: reference lines={reference.lines}, "
                        f"functions={reference.functions}"
                        + (f", branches={reference.branches}" if capped else "")
                        + (f", statements={reference.statements}" if counted else "")
                        + f"; delta lines={uncovered_lines - reference.lines:+d}, "
                        f"functions={uncovered_functions - reference.functions:+d}"
                        + (
                            f", branches={uncovered_branches - (reference.branches or 0):+d}"
                            if capped
                            else ""
                        )
                        + (
                            f", statements={uncovered_statements - (reference.statements or 0):+d}"
                            if counted and reads_statements(signal)
                            else ""
                        )
                    )
                if measure:
                    continue
                declared = signal.max_uncovered[runner_os]
                check_branch_cap(package, signal, declared, records)
                check_statement_cap(policy, package, signal, declared, records)
                check_mapped_totals(root, package, signal, runner_os, records)
                # Until `target.branches`/`target.statements` lock them, a 100-percent primary keeps its caps.
                fallback = {
                    key: getattr(declared, key)
                    for key in ("branches", "statements")
                    if getattr(policy.target, key) is None
                }
                budget = (
                    policy.target.model_copy(update=fallback)
                    if policy.enforce_target and package.goal == "100-percent" and signal_name == "primary"
                    else declared
                )
                if signal.enforcement == "enforced" and (
                    uncovered_lines > budget.lines
                    or uncovered_functions > budget.functions
                    or (budget.branches is not None and uncovered_branches > budget.branches)
                    or (budget.statements is not None and uncovered_statements > budget.statements)
                ):
                    measured = describe(
                        uncovered_lines,
                        uncovered_functions,
                        uncovered_branches if budget.branches is not None else None,
                        uncovered_statements if budget.statements is not None else None,
                    )
                    allowed = describe(budget.lines, budget.functions, budget.branches, budget.statements)
                    raise ValueError(f"Budget exceeded: {measured} uncovered, budget {allowed}")
            except (OSError, ValueError) as error:
                errors.append(f"{label}: {error}")
    return results, errors


def signal_comparisons(
    policy: Policy, totals: dict[str, dict[str, int]], runner_os: str
) -> dict[str, dict[str, object]]:
    """Expose each signal's enforcement and signed deltas from its stored reference.

    Parameters:
        policy (Policy): Validated current reference and enforcement declarations.
        totals (dict[str, dict[str, int]]): Measured aggregate counters by package/signal.
        runner_os (str): OS associated with the measured reports.
    Returns:
        dict[str, dict[str, object]]: Enforcement, reason, reference and signed uncovered deltas.
    Raises:
        KeyError: Aggregate labels do not belong to the validated policy.
    """
    comparisons: dict[str, dict[str, object]] = {}
    for label, counts in totals.items():
        name, signal_name = label.split("/")
        signal = policy.packages[name].signals[signal_name]
        reference = signal.max_uncovered.get(runner_os)
        comparisons[label] = {
            "enforcement": signal.enforcement,
            "reason": signal.reason,
            "reference": reference.model_dump(exclude_none=True) if reference is not None else None,
            "delta": {
                "lines": counts["uncovered_lines"] - reference.lines,
                "functions": counts["uncovered_functions"] - reference.functions,
            }
            | (
                {"branches": counts["uncovered_branches"] - reference.branches}
                if reference.branches is not None
                else {}
            )
            | (
                {"statements": counts["uncovered_statements"] - reference.statements}
                if reference.statements is not None and "uncovered_statements" in counts
                else {}
            )
            if reference is not None
            else None,
        }
    return comparisons


def log_measured_diff(
    policy: Policy,
    floors: dict[str, dict[str, dict[str, int]]],
    runner_os: str,
    mapped: dict[str, dict[str, dict[str, MappedFile]]],
) -> None:
    """Print a reviewable policy proposal without editing any checkout files.

    Parameters:
        policy (Policy): Original validated coverage policy.
        floors (dict[str, dict[str, dict[str, int]]]): Validated measured counts by signal and OS.
        runner_os (str): Explicit measured artifact platform.
        mapped (dict[str, dict[str, dict[str, MappedFile]]]): Measured mapped totals by signal.
    Returns:
        None: A unified policy diff is logged for manual review, never applied.
    Raises:
        ValueError: Measured counters cannot be validated as a floor.
    """
    proposed = policy.model_copy(deep=True)
    for label, platforms in floors.items():
        name, signal = label.split("/")
        proposed.packages[name].signals[signal].max_uncovered[runner_os] = Counts.model_validate(
            platforms[runner_os]
        )
    for label, platforms in mapped.items():
        name, signal = label.split("/")
        proposed.packages[name].signals[signal].mapped_totals[cast(CoverageOS, runner_os)] = dict(
            platforms[runner_os]
        )
    LOGGER.info("MEASUREMENT ONLY; review this diff, no policy files are changed")
    LOGGER.info(
        "".join(
            difflib.unified_diff(
                policy.model_dump_json(indent=2, exclude_none=True).splitlines(keepends=True),
                proposed.model_dump_json(indent=2, exclude_none=True).splitlines(keepends=True),
                fromfile="coverage/policy.json",
                tofile=f"measured/{runner_os}/policy.json",
            )
        )
    )


def parse_args() -> argparse.Namespace:
    """Validate gate and measurement modes before reading any reports.

    Parameters:
        None: Arguments are read from the command line.
    Returns:
        argparse.Namespace: Validated CLI inputs.
    Raises:
        SystemExit: Missing base or mixed gate/measurement options are rejected.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent)
    bases = parser.add_mutually_exclusive_group()
    bases.add_argument("--base", help="Explicit Git base for gating, used unchanged; not used by --measure.")
    bases.add_argument("--compare-ref", help="Gate against the merge base of HEAD and this ref instead.")
    parser.add_argument("--os", default=sys.platform, choices=COVERAGE_OSES)
    parser.add_argument("--host", help="CI host class (e.g. wsl2) selecting signals' `skip_hosts`.")
    parser.add_argument(
        "--skipped-gates",
        default="",
        help="Space-separated Make targets the CI plan skipped; signals produced by them report NOT RUN.",
    )
    parser.add_argument(
        "--skipped-packages",
        default="",
        help="Space-separated packages a partial CI run did not produce; all their signals report NOT RUN.",
    )
    parser.add_argument("--reports-root", type=Path, help="Root of downloaded CI artifacts.")
    parser.add_argument("--measure", action="store_true", help="Print measured policy diff; NOT a gate.")
    parser.add_argument("--summary", type=Path, default=Path("coverage/summary.json"))
    args = parser.parse_args()
    if not args.measure and not args.base and args.compare_ref is None:
        parser.error("--base or --compare-ref is required unless --measure is selected")
    if args.measure and (args.base or args.compare_ref is not None):
        parser.error("--measure cannot enforce --base or --compare-ref; use a separate gating invocation")
    return args


def main() -> int:
    """Read CLI inputs, enforce both Git ratchets and write an accounting summary.

    Parameters:
        None: Arguments are read through argparse.
    Returns:
        int: Zero for successful accounting, one for validated input or accounting failures.
    Raises:
        OSError: The summary output cannot be written.
        SystemExit: Argparse rejects the command line.
    """
    args = parse_args()
    root = args.root.resolve()
    errors: list[str] = []
    results: list[dict[str, object]] = []
    pending: dict[str, str] = {}
    mapped: dict[str, dict[str, dict[str, MappedFile]]] = {}
    stale: dict[str, dict[str, list[str]]] = {}
    policy: Policy | None = None
    try:
        if args.compare_ref is not None:
            args.base = divergence_base(root, args.compare_ref)
        policy = Policy.model_validate_json((root / "coverage/policy.json").read_text())
        pending = {
            name: package.note for name, package in policy.packages.items() if package.status == "pending"
        }
        manifest = json.loads((root / "package.json").read_text())
        workspace_roots = {
            path.relative_to(root).as_posix()
            for pattern in manifest["workspaces"]
            for path in root.glob(pattern)
            if (path / "package.json").is_file()
        }
        missing_roots = workspace_roots - {package.root for package in policy.packages.values()}
        if missing_roots:
            raise ValueError(f"Workspaces missing from policy: '{sorted(missing_roots)}'")
        unknown = audit_inventory(root, policy, repository_files(root))
        if unknown:
            raise ValueError(f"Executable source missing from policy: '{sorted(unknown)}'")
        # A new policy has no base counterpart. Only that exact missing path is bootstrap;
        # invalid revisions, failed git commands and malformed base policies still fail closed.
        tree = "" if args.measure else git_read(root, ["ls-tree", args.base, "--", "coverage/policy.json"])
        if tree.strip():
            previous = git_read(root, ["show", f"{args.base}:coverage/policy.json"])
            base = base_policy(previous)
            check_ratchet(policy, base, root=root, revision=args.base)
            check_inventory_ratchet(root, policy, base, args.base)
        results, errors = account(
            root,
            policy,
            args.os,
            args.reports_root,
            args.measure,
            host=args.host,
            skipped_gates=frozenset(args.skipped_gates.split()),
            skipped_packages=frozenset(args.skipped_packages.split()),
        )
        # Assigned before the check raises, so a failing summary still lists the stale files.
        check_stale_mapped_totals(
            policy,
            stale := stale_mapped_totals(
                root, policy, mapped := measured_mapped_totals(root, policy, results, args.os), args.os
            ),
            measure=args.measure,
        )
    except subprocess.CalledProcessError as error:
        errors.append(f"Git metadata read failed: '{error.output}'")
    except (OSError, ValueError, KeyError, TypeError) as error:
        errors.append(str(error))
    totals: dict[str, dict[str, int]] = {}
    for result in results:
        label = f"{result['package']}/{result['signal']}"
        counters = totals.setdefault(label, {})
        metrics = tuple(metric for metric in FileCoverage.__dataclass_fields__ if metric in result)
        if "regions" in result:
            metrics += ("regions", "uncovered_regions")
        for metric in metrics:
            value = cast(int | None, result[metric])
            if value is not None:
                counters[metric] = counters.get(metric, 0) + value
    # Missing branch or statement records are never proposed as a cap.
    floors = {
        label: {
            args.os: {"lines": counts["uncovered_lines"], "functions": counts["uncovered_functions"]}
            | ({"branches": counts["uncovered_branches"]} if counts.get("branches", 0) else {})
            | ({"statements": counts["uncovered_statements"]} if counts.get("statements") else {})
        }
        for label, counts in totals.items()
    }
    if args.measure and not errors and policy is not None:
        log_measured_diff(policy, floors, args.os, mapped)
    args.summary.parent.mkdir(parents=True, exist_ok=True)
    args.summary.write_text(
        json.dumps(
            {
                "os": args.os,
                "measurement_only": args.measure,
                "measured_floors": floors,
                "measured_mapped_totals": serialized_mapped_totals(mapped),
                "stale_mapped_totals": stale,
                "packages": totals,
                "signals": signal_comparisons(policy, totals, args.os) if policy is not None else {},
                "files": results,
                "not_measured": pending,
                "skipped_packages": sorted(args.skipped_packages.split()),
                "errors": errors,
            },
            indent=2,
        )
        + "\n"
    )
    for error in errors:
        LOGGER.error(error)
    return int(bool(errors))


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    raise SystemExit(main())
