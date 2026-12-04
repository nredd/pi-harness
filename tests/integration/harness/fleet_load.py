"""Sandbox and faux-script builders shared by the fleet latency and PTY benchmarks.

`shared` sandboxes use one `PI_CODING_AGENT_DIR` and session dir, as real use does;
`isolated` ones each get their own `$HOME`.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from harness.sandbox import build_sandbox

if TYPE_CHECKING:
    from pathlib import Path

    from harness.sandbox import Sandbox


def make_sandboxes(root: Path, template_home: Path, count: int, *, shared: bool) -> list[Sandbox]:
    """Return one sandbox per pane: the same one `count` times when shared.

    Parameters:
        root (Path): scratch directory.
        template_home (Path): explicit installed fixture.
        count (int): panes.
        shared (bool): one agent dir for all panes instead of one each.

    Returns:
        list[Sandbox]: `count` entries.

    Raises:
        ValueError: `count` is not positive.
    """
    if count < 1:
        raise ValueError(f"`count` must be positive, got '{count}'")
    if shared:
        return [build_sandbox(root / "shared", template_home)] * count
    return [build_sandbox(root / f"box{i}", template_home) for i in range(count)]


def streaming_script(chars: int, tokens_per_s: int) -> dict[str, Any]:
    """Faux script: one reply of `chars` characters, paced.

    Parameters:
        chars (int): reply length.
        tokens_per_s (int): pace; the reply lasts about `chars / 4 / tokens_per_s` seconds.

    Returns:
        dict[str, Any]: faux script.
    """
    words = ("alpha beta gamma delta " * (chars // 23 + 1))[:chars]
    return {
        "providers": {
            "faux": {
                "models": ["main"],
                "steps": [{"text": words}],
                "tokensPerSecond": tokens_per_s,
                "tokenSize": {"min": 3, "max": 5},
            }
        }
    }
