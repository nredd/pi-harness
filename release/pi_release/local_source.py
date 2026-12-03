"""Single spelling rule for local package sources shared by every doctor row.

Pi resolves a configured local source with `resolvePathFromBase`: it trims the string, expands a
bare `~` or a leading `~/` against the home directory (`~user` stays literal), then collapses `..`
*lexically* before touching the filesystem. A checker that resolves through the filesystem (symlink
first) or preserves whitespace can therefore validate a different tree than Pi loads. Instead of
re-implementing Pi's resolution, reject every spelling where the two could disagree.
"""

from __future__ import annotations

from pathlib import Path, PurePosixPath


def normalize_local_source(source: str, home: Path | None = None) -> str | None:
    """Return an unambiguous local package source spelling, or `None` when it is ambiguous.

    Accepted: absolute paths and agent-relative paths made of plain components, one optional
    leading `./`, and a bare `~` or leading `~/` (expanded against `home`, the same way Pi does).
    Rejected (`None`): leading or trailing whitespace, `~user` and any other `~` prefix, any `..`
    or inner `.` component, and empty inner components (`//`, trailing `/`),
    or a `~` whose home directory cannot be determined.

    Parameters:
        source (str): configured package source, exactly as written in `settings.json`.
        home (Path | None): home directory for `~`; defaults to the current user's home.

    Returns:
        str | None: normalized absolute or agent-relative path, or `None` for an ambiguous spelling.
    """
    if not source or source != source.strip():
        return None
    if source == "~" or source.startswith("~/"):
        try:
            base = (home if home is not None else Path.home()).as_posix()
        except (RuntimeError, OSError):
            return None
        source = base if source == "~" else f"{base.rstrip('/')}/{source[2:]}"
    elif source.startswith("~"):
        return None
    absolute = source.startswith("/")
    parts = source.split("/")
    if absolute:
        parts = parts[1:]
    elif parts[0] == ".":
        parts = parts[1:]
        if parts in ([], [""]):
            return "."
    if not parts or any(part in {"", ".", ".."} for part in parts):
        return None
    joined = "/".join(parts)
    return str(PurePosixPath("/", joined)) if absolute else joined
