"""Single allowlist spelling rule for local package sources and agent directories.

Pi resolves a configured local source with `resolvePathFromBase`: it trims the string with
JavaScript `trim()` (which strips Unicode spaces such as U+FEFF and NBSP that Python's `strip()`
keeps), expands `~`, then collapses `..` *lexically* before touching the filesystem. A checker that
resolves through the filesystem (symlink first) can therefore validate a different tree than Pi
loads. Blacklisting bad characters has repeatedly missed cases, so this module is a conservative
ALLOWLIST and fails closed:

- the source is an absolute POSIX path (`/a/b`) or an agent-relative path (`a/b`, or `./a/b`
  with exactly one leading `./`);
- every component matches `[A-Za-z0-9._@+-]+` (ASCII only: no whitespace of any kind, control
  characters, NUL, non-ASCII, backslash, `%`, `$`, `:` or `~`);
- no `.` or `..` component (apart from the single leading `./`), no empty component (`//`) and no
  trailing slash.

`~` is not supported at all, since Pi expands it against its own home resolution. Anything else
returns `None`.
"""

from __future__ import annotations

import re

_COMPONENT = re.compile(r"[A-Za-z0-9._@+-]+")


def normalize_local_source(source: str) -> str | None:
    """Return an unambiguous local path spelling, or `None` when it is not on the allowlist.

    Parameters:
        source (str): configured package source or agent directory, exactly as written.

    Returns:
        str | None: the absolute path, or the agent-relative path without a leading `./`;
            `.` for a bare `./`; `None` for anything off the allowlist.
    """
    absolute = source.startswith("/")
    parts = source.split("/")
    if absolute:
        parts = parts[1:]
    elif parts[0] == ".":
        parts = parts[1:]
        if parts == [""]:
            return "."
    if not parts or any(part in {".", ".."} or _COMPONENT.fullmatch(part) is None for part in parts):
        return None
    joined = "/".join(parts)
    return f"/{joined}" if absolute else joined
