"""Pin the shipped `_pi` zsh completion script against `forks/pi` CLI definitions.

References:
- https://github.com/nredd/pi-harness/issues/1505
"""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path
from typing import TYPE_CHECKING

from pi_release.completions import ZSH_COMPLETION_FILE, main, render_zsh

if TYPE_CHECKING:
    import pytest

ROOT = Path(__file__).resolve().parents[3]
COMPLETION_PATH = ROOT / "release" / "pi_release" / "completions" / ZSH_COMPLETION_FILE
ARGS_TS = ROOT / "forks" / "pi" / "packages" / "coding-agent" / "src" / "cli" / "args.ts"
AUTH_TS = ROOT / "forks" / "pi" / "packages" / "coding-agent" / "src" / "cli" / "auth-command.ts"
MCP_TS = ROOT / "forks" / "pi" / "packages" / "coding-agent" / "src" / "extensions" / "mcp" / "cli.ts"
PKG_CLI_TS = ROOT / "forks" / "pi" / "packages" / "coding-agent" / "src" / "package-manager-cli.ts"
SUBAGENTS_TS = ROOT / "packages" / "subagents" / "src" / "index.ts"

ARG_EQ_RE = re.compile(r'arg === "(-[a-zA-Z0-9-]+)"')


def test_render_zsh_and_cli_match_bundled_file(capsys: pytest.CaptureFixture[str]) -> None:
    """`render_zsh()` and `pi-completions zsh` emit the exact bundled `_pi` script."""
    expected = COMPLETION_PATH.read_text(encoding="utf-8")
    assert expected.startswith("#compdef pi\n")
    assert render_zsh() == expected
    assert main(["zsh"]) == 0
    assert capsys.readouterr().out == expected


def test_zsh_completion_pins_core_cli_flags_and_subcommands() -> None:
    """Every top-level flag, subcommand and subcommand flag in `forks/pi` is present in `_pi`."""
    script = render_zsh()

    # Every flag handled by `parseArgs` in `forks/pi` must appear in `_pi`.
    args_source = ARGS_TS.read_text(encoding="utf-8")
    parse_body = args_source.split("export function parseArgs", 1)[1].split("export function printHelp", 1)[0]
    core_flags = {flag for flag in ARG_EQ_RE.findall(parse_body) if flag != "--"}
    assert core_flags
    missing_core = sorted(flag for flag in core_flags if flag not in script)
    assert missing_core == []

    # Removed `--plan` flag must not drift back into `_pi`.
    assert "'--plan[" not in script
    assert "--plan " not in script

    # Owned extension flag registered by `@nredd/pi-subagents` must stay pinned.
    subagents_source = SUBAGENTS_TS.read_text(encoding="utf-8")
    assert "subagents-workflow-file" in subagents_source
    assert "--subagents-workflow-file=" in script

    # Top-level subcommands.
    for command in ("install", "remove", "uninstall", "update", "list", "config", "auth", "mcp"):
        assert f"'{command}:" in script

    # `auth` subcommands and flags from `auth-command.ts`.
    auth_source = AUTH_TS.read_text(encoding="utf-8")
    for token in (
        "print-api-key",
        "print-bearer-token",
        "check",
        "--min-expiry",
        "--json",
        "--credentials",
        "--no-refresh",
    ):
        assert token in auth_source
        assert token in script

    # `mcp` subcommands and flags from `extensions/mcp/cli.ts`.
    mcp_source = MCP_TS.read_text(encoding="utf-8")
    for token in (
        "add",
        "remove",
        "list",
        "login",
        "logout",
        "--local",
        "--url",
        "--env",
        "--cwd",
        "--header",
        "--bearer-token-env-var",
        "--oauth-client-id",
        "--oauth-client-secret",
        "--oauth-callback-port",
        "--oauth-client-name",
        "--exposure",
        "--description",
        "--json",
        "--timeout",
    ):
        assert token in mcp_source
        assert token in script

    # Package and config command flags from `package-manager-cli.ts`.
    pkg_source = PKG_CLI_TS.read_text(encoding="utf-8")
    for token in (
        "--local",
        "--self",
        "--extensions",
        "--models",
        "--all",
        "--extension",
        "--approve",
        "--no-approve",
        "--force",
    ):
        assert token in pkg_source
        assert token in script


def test_zsh_completion_passes_zsh_syntax_check() -> None:
    """When `zsh` is installed, `zsh -n` accepts the bundled `_pi` script."""
    zsh_bin = shutil.which("zsh")
    if zsh_bin is not None:
        result = subprocess.run(
            [zsh_bin, "-n", str(COMPLETION_PATH)], check=False, capture_output=True, text=True
        )
        assert result.returncode == 0, result.stderr
