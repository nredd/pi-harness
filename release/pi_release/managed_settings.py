"""Compare installed `settings.json` with the settings a stack manages.

The comparison is stack-relative: the caller supplies any validated `Stack` (today `pi-doctor --stack`
passes an UNATTESTED dev stack file such as a bundle's `release/stacks/personal.json`), so downstream
callers never duplicate the stack's render policy.

Only what the stack manages is compared, exactly as `pi-stack-install` writes it: every
`Stack.settings` key (deep-merged over the installed value) and every `packages` declaration
(`package_declarations`). Extra installed keys and packages, e.g. local overlays, are not drift.

References:
- https://github.com/nredd/pi-harness/issues/1586
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

from pi_release.local_source import normalize_local_source
from pi_release.settings import deep_merge
from pi_release.stack import package_declarations, source_string
from pi_release.stack_cli import entry_source, source_identity

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

    from pi_release.stack import Stack

IDENTITY_DISPLAY_LIMIT = 80
BUNDLE_PACKAGE_PARENT = ("node_modules", "@nredd")
MIN_BUNDLE_PARTS = 4


def _bundle_package(source: str) -> tuple[Path, str] | None:
    """Recognize the bundle layout only after the shared local-source allowlist accepts it.

    Parameters:
        source (str): configured package source string.

    Returns:
        tuple[Path, str] | None: bundle root (absolute or agent-relative) and scoped package name.
    """
    normalized = normalize_local_source(source)
    if normalized is None:
        return None
    path = Path(normalized)
    parts = path.parts[1:] if path.is_absolute() else path.parts
    if len(parts) < MIN_BUNDLE_PARTS or parts[-3:-1] != BUNDLE_PACKAGE_PARENT:
        return None
    return path.parents[2], f"@nredd/{path.name}"


def render_managed_settings(stack: Stack) -> dict[str, Any]:
    """Return the `settings.json` content `stack` manages: its settings plus `packages`.

    Parameters:
        stack (Stack): validated stack, release or dev.

    Returns:
        dict[str, Any]: `stack.settings` with `packages` set to the stack's declarations.
    """
    sources = [source_string(entry) for entry in stack.sources]
    return {**stack.settings, "packages": package_declarations(stack, sources)}


def _label(value: str) -> str:
    """Return a name safe to print.

    Parameters:
        value (str): settings key or package identity from local configuration.

    Returns:
        str: `value` capped to `IDENTITY_DISPLAY_LIMIT` and ASCII-escaped.
    """
    return ascii(value[:IDENTITY_DISPLAY_LIMIT])


def _json_equal(actual: Any, expected: Any) -> bool:
    """Compare JSON values recursively, distinguishing booleans from numbers.

    Parameters:
        actual (Any): installed JSON value.
        expected (Any): managed JSON value.

    Returns:
        bool: whether the values have equal JSON types and contents.
    """
    if isinstance(actual, bool) != isinstance(expected, bool):
        return False
    if isinstance(actual, dict) and isinstance(expected, dict):
        return actual.keys() == expected.keys() and all(
            _json_equal(actual[key], expected[key]) for key in actual
        )
    if isinstance(actual, list) and isinstance(expected, list):
        return len(actual) == len(expected) and all(
            _json_equal(a, b) for a, b in zip(actual, expected, strict=True)
        )
    return bool(actual == expected)


def _declares(
    entry: Any,
    expected: Any,
    bundle: tuple[Path, str] | None,
    filter_mapping: Callable[[Path, str], Mapping[str, str]],
) -> bool:
    """Compare exact declarations or, for a matched bundle source, just the package filters.

    Parameters:
        entry (Any): installed package declaration.
        expected (Any): stack package declaration.
        bundle (tuple[Path, str] | None): installed bundle root and package name, if applicable.
        filter_mapping (Callable[[Path, str], Mapping[str, str]]): bundle extension selector lookup.

    Returns:
        bool: whether the installed declaration matches.
    """
    if bundle is None:
        return _json_equal(entry, expected)
    if isinstance(entry, str) or isinstance(expected, str):
        return isinstance(entry, str) and isinstance(expected, str)
    mapped = {**expected, "source": ""}
    if extensions := expected.get("extensions"):
        aliases = filter_mapping(*bundle)
        mapped["extensions"] = [aliases.get(selector, selector) for selector in extensions]
    return _json_equal({**entry, "source": ""}, mapped)


def managed_settings_drift(
    installed: Mapping[str, Any], stack: Stack, filter_mapping: Callable[[Path, str], Mapping[str, str]]
) -> list[str]:
    """List what differs between `installed` and the settings `stack` manages.

    Parameters:
        installed (Mapping[str, Any]): parsed installed `settings.json`.
        stack (Stack): validated stack to compare against.
        filter_mapping (Callable[[Path, str], Mapping[str, str]]): bundle extension selector lookup.

    Returns:
        list[str]: printable drift descriptions (names only, never values); empty when none.
    """
    managed = render_managed_settings(stack)
    drift: list[str] = []
    packages = installed.get("packages", [])
    if not isinstance(packages, list):
        return ["`packages` must be an array"]
    by_identity: dict[str, list[tuple[Any, tuple[Path, str] | None]]] = {}
    for entry in packages:
        source = entry_source(entry)
        if source is not None:
            bundle = _bundle_package(source)
            identity = f"npm:{bundle[1]}" if bundle is not None else source_identity(source)
            by_identity.setdefault(identity, []).append((entry, bundle))
    for expected in managed["packages"]:
        wanted = source_identity(entry_source(expected) or "")
        found = by_identity.get(wanted, [])
        if not found:
            drift.append(f"package {_label(wanted)} is missing")
        elif len(found) > 1 or not _declares(found[0][0], expected, found[0][1], filter_mapping):
            drift.append(f"package {_label(wanted)} differs")
    settings = {key: value for key, value in managed.items() if key != "packages"}
    merged = deep_merge(dict(installed), settings)
    drift.extend(
        f"setting {_label(key)} differs"
        for key in settings
        if key not in installed or not _json_equal(installed[key], merged[key])
    )
    return drift
