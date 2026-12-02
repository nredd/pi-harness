"""Pin the shipped `_pi` zsh completion script against `forks/pi` CLI definitions.

References:
- https://github.com/nredd/pi-harness/issues/1505
"""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest
from pi_release.completions import ZSH_COMPLETION_FILE, main, render_zsh

ROOT = Path(__file__).resolve().parents[3]
COMPLETION_PATH = ROOT / "release" / "pi_release" / ZSH_COMPLETION_FILE
ARGS_TS = ROOT / "forks" / "pi" / "packages" / "coding-agent" / "src" / "cli" / "args.ts"
AUTH_TS = ROOT / "forks" / "pi" / "packages" / "coding-agent" / "src" / "cli" / "auth-command.ts"
MCP_TS = ROOT / "forks" / "pi" / "packages" / "coding-agent" / "src" / "extensions" / "mcp" / "cli.ts"
PKG_CLI_TS = ROOT / "forks" / "pi" / "packages" / "coding-agent" / "src" / "package-manager-cli.ts"
SUBAGENTS_TS = ROOT / "packages" / "subagents" / "src" / "index.ts"

ARG_EQ_RE = re.compile(r'(?:arg|args\[0\]) === "(-[a-zA-Z0-9-]+)"')
INCLUDES_RE = re.compile(r'\.includes\("(-[a-zA-Z0-9-]+)"\)')
MCP_OPTION_RE = re.compile(r'"?([a-z][a-z-]*)"?:\s*"(?:flag|value|list)"')
ALIAS_RE = re.compile(r'\["(-[a-z])", "(--[a-z-]+)"\]')
SPEC_FLAG_RE = re.compile(r"(?<![\w-])(-{1,2}[A-Za-z][\w-]*)")
FUNCTION_RE = re.compile(r"^(_\w+)\(\) \{$")
LABEL_RE = re.compile(r"^\s+([\w|-]+)\)(?:\s|$)")

# Flags registered by extensions rather than by `forks/pi`; each must be defined by its owner.
EXTENSION_FLAGS = {"--subagents-workflow-file": SUBAGENTS_TS}

# Exact option set the `_pi` script offers per completion scope (`function:case-label`).
HELP = {"-h", "--help"}
APPROVE = {"-a", "--approve", "-na", "--no-approve"}
EXPECTED_SCOPES: dict[str, set[str]] = {
    "_pi_update:None": {
        "--self",
        "--extensions",
        "--models",
        "--all",
        "--extension",
        "--force",
    }
    | APPROVE
    | HELP,
    "_pi_auth:print-api-key": {"--provider", "--model"} | HELP,
    "_pi_auth:print-bearer-token": {"--provider", "--model", "--min-expiry"} | HELP,
    "_pi_auth:check": {"--provider", "--model", "--json", "--credentials", "--no-refresh"} | HELP,
    "_pi_auth:None": set(HELP),
    "_pi_mcp:add": {
        "-l",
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
    }
    | HELP,
    "_pi_mcp:remove": {"-l", "--local"} | HELP,
    "_pi_mcp:list": {"--json"} | HELP,
    "_pi_mcp:login": {"--timeout"} | HELP,
    "_pi_mcp:logout": set(HELP),
    "_pi_mcp:None": set(HELP),
    "_pi:install|remove|uninstall": {"-l", "--local"} | APPROVE | HELP,
    "_pi:list": APPROVE | HELP,
    "_pi:config": {"-l", "--local"} | APPROVE | HELP,
    "_pi:None": {
        "--provider",
        "--model",
        "--api-key",
        "--system-prompt",
        "--append-system-prompt",
        "--mode",
        "-p",
        "--print",
        "-c",
        "--continue",
        "-r",
        "--resume",
        "--session",
        "--session-id",
        "--fork",
        "--session-dir",
        "--no-session",
        "-n",
        "--name",
        "--models",
        "-nt",
        "--no-tools",
        "-nbt",
        "--no-builtin-tools",
        "-t",
        "--tools",
        "-xt",
        "--exclude-tools",
        "--thinking",
        "-e",
        "--extension",
        "-ne",
        "--no-extensions",
        "--no-mcp",
        "--skill",
        "-ns",
        "--no-skills",
        "--prompt-template",
        "-np",
        "--no-prompt-templates",
        "--theme",
        "--use-theme",
        "--no-themes",
        "-nc",
        "--no-context-files",
        "--export",
        "--list-models",
        "--verbose",
        "--tui-mode",
        "--offline",
        "--subagents-workflow-file",
        "-v",
        "--version",
    }
    | APPROVE
    | HELP,
}
SUBCOMMANDS = ("install", "remove", "uninstall", "update", "list", "config", "auth", "mcp")
AUTH_SUBCOMMANDS = ("print-api-key", "print-bearer-token", "check")
MCP_SUBCOMMANDS = ("add", "remove", "list", "login", "logout")


def script_scopes(script: str) -> dict[str, set[str]]:
    """Parse every option spec in `script` into the flag set of its `function:case-label` scope."""
    scopes: dict[str, set[str]] = {}
    function: str | None = None
    label: str | None = None
    for line in script.splitlines():
        if (match := FUNCTION_RE.match(line)) is not None:
            function, label = match.group(1), None
        elif line.strip() == "esac":
            label = None
        elif (match := LABEL_RE.match(line)) is not None:
            label = match.group(1)
        stripped = line.strip()
        if function is None or "[" not in stripped or not stripped.startswith(("'", "(")):
            continue
        flags = SPEC_FLAG_RE.findall(stripped.split("[", 1)[0])
        if flags:
            scopes.setdefault(f"{function}:{label}", set()).update(flags)
    return scopes


def script_flags(script: str) -> set[str]:
    """Return the union of every option name offered anywhere in `script`."""
    return set().union(*script_scopes(script).values())


def forks_pi_flags() -> set[str]:
    """Extract every flag handled by the `forks/pi` CLI parsers, plus allowlisted extension flags."""
    args_source = ARGS_TS.read_text(encoding="utf-8")
    parse_body = args_source.split("export function parseArgs", 1)[1].split("export function printHelp", 1)[0]
    flags = {flag for flag in ARG_EQ_RE.findall(parse_body) if flag != "--"}
    flags |= set(INCLUDES_RE.findall(AUTH_TS.read_text(encoding="utf-8")))
    flags |= set(ARG_EQ_RE.findall(AUTH_TS.read_text(encoding="utf-8")))
    mcp_source = MCP_TS.read_text(encoding="utf-8")
    flags |= {f"--{name}" for name in MCP_OPTION_RE.findall(mcp_source)}
    flags |= {flag for pair in ALIAS_RE.findall(mcp_source) for flag in pair}
    flags |= set(INCLUDES_RE.findall(mcp_source))
    pkg_source = PKG_CLI_TS.read_text(encoding="utf-8")
    flags |= set(ARG_EQ_RE.findall(pkg_source)) | set(INCLUDES_RE.findall(pkg_source))
    for flag, owner in EXTENSION_FLAGS.items():
        assert flag.removeprefix("--") in owner.read_text(encoding="utf-8")
        flags.add(flag)
    return flags


def flag_drift(script: str) -> tuple[list[str], list[str]]:
    """Return `(missing, extra)` flags comparing `script` exactly against `forks/pi`."""
    expected = forks_pi_flags()
    actual = script_flags(script)
    return sorted(expected - actual), sorted(actual - expected)


def test_render_zsh_and_cli_match_bundled_file(capsys: pytest.CaptureFixture[str]) -> None:
    """`render_zsh()` and `pi-completions zsh` emit the exact bundled `_pi` script."""
    expected = COMPLETION_PATH.read_text(encoding="utf-8")
    assert expected.startswith("#compdef pi\n")
    assert render_zsh() == expected
    assert main(["zsh"]) == 0
    assert capsys.readouterr().out == expected


def test_zsh_completion_flags_match_forks_pi_exactly() -> None:
    """The `_pi` flag set equals the `forks/pi` parser flags plus extension allowlist, both ways."""
    forks = forks_pi_flags()
    assert {"--session", "--models", "--extension", "--min-expiry", "--oauth-client-id", "-nbt"} <= forks
    assert "--plan" not in forks
    assert flag_drift(render_zsh()) == ([], [])


def test_zsh_completion_scopes_match_pinned_option_sets() -> None:
    """Each subcommand scope offers exactly its pinned option set; the pins cover the global set."""
    assert script_scopes(render_zsh()) == EXPECTED_SCOPES
    assert set().union(*EXPECTED_SCOPES.values()) == forks_pi_flags()


def test_zsh_completion_lists_subcommands() -> None:
    """Top-level, `auth` and `mcp` subcommands are all offered."""
    script = render_zsh()
    for command in SUBCOMMANDS + AUTH_SUBCOMMANDS + MCP_SUBCOMMANDS:
        assert f"'{command}:" in script


@pytest.mark.parametrize(
    "spec",
    [
        "    '--session[Use specific session file or partial UUID]:session:_files' \\\n",
        "    '--models[Comma-separated model patterns for Ctrl+P cycling]:patterns:' \\\n",
        "    '*'{-e,--extension}'[Load an extension file or builtin:<name>]:extension:_files' \\\n",
        "    '(-nbt --no-builtin-tools)'{-nbt,--no-builtin-tools}"
        "'[Disable built-in tools, keep extension tools]' \\\n",
        "          '--min-expiry[Minimum remaining token lifetime (e.g. 30m, 1h)]:duration:' \\\n",
        "          '--oauth-client-id[Pre-registered OAuth client ID]:id:' \\\n",
        "          '--no-refresh[Do not refresh expired OAuth credentials]' \\\n",
        "          '--timeout[Time limit for sign-in in seconds]:seconds:' \\\n",
    ],
)
def test_removing_a_spec_is_detected(spec: str) -> None:
    """Deleting one option spec fails both the global comparison and the per-scope pin."""
    script = render_zsh()
    assert spec in script
    mutated = script.replace(spec, "", 1)
    # `--models` also lives in `_pi_update`, so only the per-scope pin sees that deletion.
    assert (flag_drift(mutated)[0] != []) is ("--models[" not in spec)
    assert script_scopes(mutated) != EXPECTED_SCOPES


def test_extra_or_stale_flags_are_detected() -> None:
    """A bogus or stale flag added to `_pi` fails both directions of the comparison."""
    script = render_zsh()
    bogus = script.replace(
        "    '--offline[",
        "    '--bogus-flag[Not a pi flag]' \\\n    '--plan[Removed flag]' \\\n    '--offline[",
        1,
    )
    assert bogus != script
    assert flag_drift(bogus) == ([], ["--bogus-flag", "--plan"])
    assert script_scopes(bogus) != EXPECTED_SCOPES


def test_subagents_extension_flag_is_pinned() -> None:
    """The extension flag is both allowlisted and spelled as `--flag=` in `_pi`."""
    assert "--subagents-workflow-file=[" in render_zsh()


def test_zsh_completion_passes_zsh_syntax_check() -> None:
    """`zsh -n` accepts the bundled `_pi` script (skipped, not passed, when `zsh` is absent)."""
    zsh_bin = shutil.which("zsh")
    if zsh_bin is None:
        pytest.skip("zsh not installed")
    result = subprocess.run(
        [zsh_bin, "-n", str(COMPLETION_PATH)], check=False, capture_output=True, text=True
    )
    assert result.returncode == 0, result.stderr
