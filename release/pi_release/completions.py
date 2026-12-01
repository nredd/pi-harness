"""Shipped shell completion scripts pinned to the `pi` CLI.

References:
- https://zsh.sourceforge.io/Doc/Release/Completion-System.html
"""

from __future__ import annotations

import argparse
import sys
from importlib import resources
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Sequence

ZSH_COMPLETION_FILE = "_pi"


def render_zsh() -> str:
    """Return the bundled zsh completion script for `pi`.

    Returns:
        str: complete `#compdef pi` script text.
    """
    return resources.files("pi_release").joinpath(ZSH_COMPLETION_FILE).read_text(encoding="utf-8")


def main(argv: Sequence[str] | None = None) -> int:
    """Print the requested shell completion script to stdout.

    Parameters:
        argv (Sequence[str] | None): CLI arguments, or `None` for `sys.argv[1:]`.

    Returns:
        int: process exit code (`0` on success).
    """
    parser = argparse.ArgumentParser(
        prog="pi-completions",
        description="Print shell completion scripts pinned to the Pi CLI.",
    )
    parser.add_argument("shell", choices=("zsh",), help="Target shell")
    parser.parse_args(argv)
    sys.stdout.write(render_zsh())
    return 0
