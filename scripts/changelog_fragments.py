"""Validate and explicitly fold enrolled packages' changelog fragments, without releasing anything.

References:
    https://github.com/nredd/pi-harness/issues/932
    https://keepachangelog.com/en/1.0.0/
"""

from __future__ import annotations

import argparse
import logging
import os
import re
import tempfile
import unicodedata
from dataclasses import dataclass
from pathlib import Path

LOGGER = logging.getLogger(__name__)
PACKAGE = "packages/subagents"
PACKAGES = (
    PACKAGE,
    "packages/session-kit",
    "packages/dev-tools",
    "packages/todo",
    "packages/plan-mode",
    "packages/resource-sampler",
    "packages/preset",
    "packages/subscription-router",
    "packages/computer-use",
    "packages/web-access",
    "packages/dynamic-workflows",
    "packages/deferred-context-engine",
    "packages/memory",
)
CATEGORIES = ("added", "changed", "fixed", "refactored", "removed", "deprecated", "security")
FRAGMENT_NAME = re.compile(r"([1-9][0-9]*)\.(added|changed|fixed|refactored|removed|deprecated|security)\.md")
RELEASE_HEADER = re.compile(
    r"^## (?:\[[^\]\n]+\][^\n]*|[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)[ \t]*$", re.MULTILINE
)

LEGACY_ATX_HEADING = re.compile(r"^#{1,2}(?:[ \t]|$)")
# Use fullmatch for the underline and check that the previous line is non-blank.
SETEXT_UNDERLINE = re.compile(r"(?:=+|-+)[ \t]*")


@dataclass(frozen=True)
class Fragment:
    """Validated fragment data.

    Parameters:
        path (Path): Canonical fragment file.
        category (str): Closed lowercase category.
        bullet (str): Exact attributed, LF-terminated, one-line Markdown bullet.
    """

    path: Path
    category: str
    bullet: str


def fragment_path(package: str, path: str) -> bool:
    """Return whether a package-relative path belongs to the closed fragment grammar.

    Parameters:
        package (str): Repository-relative package directory.
        path (str): Package-relative path.

    Returns:
        bool: Only a direct enrolled changes file with a canonical issue/category name.
    """
    return (
        package in PACKAGES
        and path.startswith("changes/")
        and FRAGMENT_NAME.fullmatch(path.removeprefix("changes/")) is not None
    )


def safe_path(root: Path, relative: str) -> Path:
    """Reject symlinks in every package-relative component before reading or writing.

    Parameters:
        root (Path): Trusted repository root.
        relative (str): Fixed relative path below it.

    Returns:
        Path: Unresolved checked path.

    Raises:
        ValueError: A component is a symbolic link.
    """
    current = root
    for part in Path(relative).parts:
        current /= part
        if current.is_symlink():
            raise ValueError(f"Refuse symlink '{current}'")
    return current


def read_fragments(root: Path, package: str = PACKAGE) -> list[Fragment]:
    """Read all directory entries, refusing malformed names, payloads and duplicates.

    Parameters:
        root (Path): Repository root.
        package (str): Enrolled repository-relative package directory.

    Returns:
        list[Fragment]: Canonical numeric issue order, then category order.

    Raises:
        ValueError: An entry is malformed, linked, duplicated or not a regular file.
        OSError: A file cannot be read.
    """
    directory = safe_path(root, f"{package}/changes")
    if not directory.exists():
        return []
    fragments: list[Fragment] = []
    bullets: set[str] = set()
    for path in sorted(directory.iterdir()):
        match = FRAGMENT_NAME.fullmatch(path.name)
        if match is None or path.is_symlink() or not path.is_file():
            raise ValueError(f"Invalid fragment path '{path}'")
        bullet = path.read_bytes().decode("utf-8")
        issue, category = match.groups()
        reference = f"[#{issue}](https://github.com/nredd/pi-harness/issues/{issue})"
        if (
            not bullet.startswith("- ")
            or not bullet.endswith("\n")
            or bullet.splitlines(keepends=True) != [bullet]
            or bullet[2:-1] != bullet[2:-1].strip()
            or any(unicodedata.category(char) == "Cc" for char in bullet[:-1])
            or reference not in bullet
        ):
            raise ValueError(f"Expected one exact bullet with issue attribution in '{path}'")
        if bullet in bullets:
            raise ValueError(f"Duplicate fragment bullet in '{path}'")
        bullets.add(bullet)
        fragments.append(Fragment(path, category, bullet))
    return sorted(fragments, key=lambda item: (int(item.path.name.split(".")[0]), item.category))


def folded_text(text: str, fragments: list[Fragment], *, legacy: bool = False) -> str:
    """Insert new bullets in category order, preserving released bytes and legacy entries.

    Parameters:
        text (str): Original UTF-8 changelog.
        fragments (list[Fragment]): Validated fragments.
        legacy (bool): Preserve newly enrolled packages' incompatible historical data.

    Returns:
        str: Replacement text; exact existing bullets are recognized after an interrupted fold.

    Raises:
        ValueError: Unreleased is missing/ambiguous, or its category/bullet data is malformed.
    """
    headers = list(RELEASE_HEADER.finditer(text))
    if not headers or headers[0].group() != "## [Unreleased]" or text.count("## [Unreleased]") != 1:
        raise ValueError("Expected exactly one first `## [Unreleased]` section")
    start = headers[0].end()
    end = headers[1].start() if len(headers) > 1 else len(text)
    lines = text[start:end].splitlines(keepends=True)
    existing, positions = unreleased_data(lines, legacy=legacy)
    additions: dict[str, list[str]] = {}
    for fragment in fragments:
        previous = existing.get(fragment.bullet)
        if previous is not None:
            if previous != fragment.category:
                raise ValueError(f"Fragment category conflicts with existing bullet '{fragment.path}'")
            continue
        additions.setdefault(fragment.category, []).append(fragment.bullet)
    # Reverse insertions keep offsets tied to the original lines. Missing categories append below.
    for position, key in sorted(((pos, key) for key, pos in positions.items()), reverse=True):
        lines[position:position] = additions.pop(key, [])
    for key in CATEGORIES:
        if key in additions:
            lines.extend([f"\n### {key.title()}\n", *additions[key], "\n"])
    return text[:start] + "".join(lines) + text[end:]


def _ambiguous_legacy_heading(lines: list[str], index: int) -> bool:
    """Detect an unclassified ATX heading or a setext underline in Unreleased.

    Parameters:
        lines (list[str]): Unreleased lines with original endings.
        index (int): Current line index.

    Returns:
        bool: Whether the current line could introduce an ambiguous section boundary.
    """
    line = lines[index].rstrip("\r\n")
    return LEGACY_ATX_HEADING.match(line) is not None or (
        index > 0 and bool(lines[index - 1].strip()) and SETEXT_UNDERLINE.fullmatch(line) is not None
    )


def unreleased_data(lines: list[str], *, legacy: bool = False) -> tuple[dict[str, str], dict[str, int]]:
    """Validate existing legacy lines and locate category insertion points.

    Parameters:
        lines (list[str]): Unreleased lines including original line endings.
        legacy (bool): Permit incompatible historical data only for newly enrolled packages.

    Returns:
        tuple[dict[str, str], dict[str, int]]: Exact bullets' categories and insertion offsets.
            An empty category string marks a legacy bullet with no category.

    Raises:
        ValueError: Existing headings, bullets or other data are ambiguous/malformed.
    """
    category = ""
    existing: dict[str, str] = {}
    positions: dict[str, int] = {}
    for index, line in enumerate(lines):
        # Recognized section headings were already excluded by folded_text.
        if line.startswith("## ") or (legacy and _ambiguous_legacy_heading(lines, index)):
            raise ValueError(f"Invalid heading in Unreleased: '{line.rstrip()}'")
        if line.startswith("### "):
            category = line[4:].strip().lower()
            if category not in CATEGORIES or line != f"### {category.title()}\n":
                raise ValueError(f"Invalid Unreleased category '{line.rstrip()}'")
            positions[category] = index + 1
        elif line.startswith("- "):
            end = index + 1
            while legacy and end < len(lines) and lines[end].startswith("  "):
                end += 1
            bullet = "".join(lines[index:end])
            if (not legacy and not category) or bullet in existing or not bullet.endswith("\n"):
                raise ValueError("Ambiguous Unreleased bullet")
            existing[bullet] = category
            if category:
                positions[category] = end
        elif not legacy and line.strip() and not line.startswith("> "):
            raise ValueError("Malformed Unreleased data")
        # Newly enrolled packages' incompatible history is source, not new fragment syntax.
    return existing, positions


def run(root: Path, *, fold: bool, package: str = PACKAGE) -> None:
    """Validate, or atomically replace the changelog before consuming fragments.

    An exclusive package-local lock serializes cooperating folds. A failure before replacement
    keeps all inputs; interruption during deletion is restart-safe because exact bullets already
    in their category are not inserted again. This is not an adversarial filesystem sandbox.

    Parameters:
        root (Path): Trusted checkout root, not an untrusted concurrently mutated directory.
        fold (bool): Explicitly opt into mutation.
        package (str): Enrolled repository-relative package directory.

    Returns:
        None: Validation succeeds, or a complete/restartable fold is written.

    Raises:
        ValueError: Fragment/changelog validation fails.
        OSError: Reading, locking, writing or deleting fails; retry after resolving the error.
    """
    changelog = safe_path(root, f"{package}/CHANGELOG.md")
    lock = safe_path(root, f"{package}/.changelog-fold.lock")
    legacy = package != PACKAGE
    # Checks never create a lock or write anything.
    if not fold:
        folded_text(changelog.read_bytes().decode("utf-8"), read_fragments(root, package), legacy=legacy)
        return
    lock.mkdir()
    try:
        fragments = read_fragments(root, package)
        original = changelog.read_bytes().decode("utf-8")
        replacement = folded_text(original, fragments, legacy=legacy)
        if replacement != original:
            with tempfile.NamedTemporaryFile(dir=changelog.parent, prefix=".changelog-", delete=False) as out:
                temporary = Path(out.name)
                try:
                    out.write(replacement.encode("utf-8"))
                    out.flush()
                    os.fsync(out.fileno())
                    temporary.chmod(changelog.stat().st_mode & 0o777)
                    temporary.replace(changelog)
                finally:
                    temporary.unlink(missing_ok=True)
        for fragment in fragments:
            fragment.path.unlink()
    finally:
        lock.rmdir()


def main(argv: list[str] | None = None) -> int:
    """Run the explicit check/fold CLI.

    Parameters:
        argv (list[str] | None): Arguments, defaulting to the process arguments.

    Returns:
        int: Zero on success, one on validation or filesystem failure.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--fold", action="store_true", help="Fold enrolled fragments, without releasing")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        root = args.repo.absolute()
        # Preflight the entire enrolled checkout before mutating any package. Each fold rechecks
        # its own inputs under its own lock; this is not a whole-checkout transaction.
        for package in PACKAGES:
            run(root, fold=False, package=package)
        if args.fold:
            for package in PACKAGES:
                run(root, fold=True, package=package)
    except (OSError, ValueError) as error:
        LOGGER.error(f"Cannot process changelog fragments: {error}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
