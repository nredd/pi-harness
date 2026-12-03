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

from typing import TYPE_CHECKING, Any

from pi_release.settings import deep_merge
from pi_release.stack import package_declarations, source_string
from pi_release.stack_cli import entry_source, source_identity

if TYPE_CHECKING:
    from collections.abc import Mapping

    from pi_release.stack import Stack

IDENTITY_DISPLAY_LIMIT = 80
OWNED_SCOPE = "@nredd"
MIN_PATH_PARTS = 3


def owned_path_identity(source: str) -> str | None:
    """Return the canonical `npm:@nredd/<name>` identity of a dev-bundle package path source.

    A dev bundle installs owned packages as path sources `<root>/node_modules/@nredd/<name>`
    (`pi-stack-install --dev-bundle`). The path is only parsed, never read: package manifest and
    lockfile validation belongs to `pi-doctor --dev-bundle` (#1596), which composes with this row.

    Parameters:
        source (str): configured package source string.

    Returns:
        str | None: `npm:@nredd/<name>`, or `None` unless `source` is such a path. Absolute, `~`,
            `./`-prefixed and bare agent-relative spellings are equivalent. Fails closed (`None`) on
            any `..` or inner `.` component or inner empty component: Pi normalizes those lexically
            while path validation resolves symlinks, so the two could inspect different bundles.
    """
    if ":" in source:
        return None
    parts = source.removeprefix("./").split("/")
    if parts[-1] == "":
        parts.pop()
    if len(parts) < MIN_PATH_PARTS or parts[0] in {".", ".."} or any(p in {"", ".", ".."} for p in parts[1:]):
        return None
    *_, grand, scope, name = parts
    if scope != OWNED_SCOPE or grand != "node_modules":
        return None
    return f"npm:{OWNED_SCOPE}/{name}"


def _installed_identity(source: str) -> str:
    """Return the identity of an installed source: owned dev-bundle path, else version-free."""
    return owned_path_identity(source) or source_identity(source)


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


def _declares(entry: Any, expected: Any) -> bool:
    """Return whether installed `entry` equals the declaration `expected`.

    A release npm source must match exactly, version included. A dev-bundle path source has no
    version to compare, so only its identity (already matched) and package filters are compared.
    """
    source = entry_source(entry)
    if source is None or owned_path_identity(source) is None:
        return bool(entry == expected)
    if isinstance(entry, str) or isinstance(expected, str):
        return isinstance(entry, str) and isinstance(expected, str)
    return bool({**entry, "source": ""} == {**expected, "source": ""})


def managed_settings_drift(installed: Mapping[str, Any], stack: Stack) -> list[str]:
    """List what differs between `installed` and the settings `stack` manages.

    Parameters:
        installed (Mapping[str, Any]): parsed installed `settings.json`.
        stack (Stack): validated stack to compare against.

    Returns:
        list[str]: printable drift descriptions (names only, never values); empty when none.
    """
    managed = render_managed_settings(stack)
    drift: list[str] = []
    packages = installed.get("packages", [])
    if not isinstance(packages, list):
        return ["`packages` must be an array"]
    for expected in managed["packages"]:
        wanted = source_identity(entry_source(expected) or "")
        found = [
            entry
            for entry in packages
            if (source := entry_source(entry)) is not None and _installed_identity(source) == wanted
        ]
        if not found:
            drift.append(f"package {_label(wanted)} is missing")
        elif len(found) > 1 or not _declares(found[0], expected):
            drift.append(f"package {_label(wanted)} differs")
    settings = {key: value for key, value in managed.items() if key != "packages"}
    merged = deep_merge(dict(installed), settings)
    drift.extend(
        f"setting {_label(key)} differs" for key in settings if merged.get(key) != installed.get(key)
    )
    return drift
