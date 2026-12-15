"""Read-only checks for an installed stock Pi checkout and its selected agent directory.

Use with dotfiles after selecting the checkout. Never run extensions, resolve credentials,
contact a provider or echo file contents, paths, exception text or model names.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import stat
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit
from zoneinfo import ZoneInfo

import yaml
from jsonschema import Draft7Validator

PI = Path("node_modules/@earendil-works/pi-coding-agent")
ROUTER_SCHEMA = (
    Path(__file__).resolve().parents[1]
    / "packages/subscription-router/schemas/subscription-router.schema.json"
)
MEMORY = {"memory_write", "memory_read", "memory_search", "memory_status", "scratchpad"}
MODEL = re.compile(r"[^/\s]+/\S+")
ID = re.compile(r"[a-z0-9][a-z0-9._-]*")
LIMIT = 1024 * 1024


@dataclass(frozen=True)
class Check:
    """A fixed, safe diagnostic and the number of items actually verified."""

    name: str
    status: str
    reason: str
    verified: int = 0


class Finding(Exception):
    """A diagnostic that contains only developer-authored text."""


def require(condition: object, reason: str) -> None:
    if not condition:
        raise Finding(reason)


def read(path: Path, *, private: bool = False) -> str:
    """Check the opened file, including for pipes or a replaced enterprise manifest."""
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | (os.O_NOFOLLOW if private else 0))
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode), "expected a regular file")
        if private:
            require(not info.st_mode & 0o077, "enterprise manifest grants group or other access")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = stream.read(LIMIT + 1)
    finally:
        os.close(fd)
    require(len(data) <= LIMIT, "file exceeds 1 MiB")
    return data.decode("utf-8")


def invalid_number(_: str) -> None:
    raise Finding("invalid JSON number")


def document(path: Path, *, private: bool = False) -> dict[str, Any]:
    value = json.loads(read(path, private=private), parse_constant=invalid_number)
    require(isinstance(value, dict), "expected a JSON object")
    return value


def local_path(value: str, base: Path) -> Path:
    """Interpret local sources relative to the agent directory, never to a project."""
    if value.startswith("file:"):
        uri = urlsplit(value)
        require(uri.netloc in ("", "localhost") and not uri.query and not uri.fragment, "invalid local URL")
        value = unquote(uri.path)
    path = Path(value).expanduser()
    require(value and value == value.strip() and ".." not in path.parts, "ambiguous local path")
    return (base / path).resolve()


def stock() -> int:
    host = document(PI / "package.json")
    version = document(Path("package.json"))["overrides"]["@earendil-works/pi-coding-agent"]
    require(host["version"] == version, "installed Pi differs from the checkout")
    cli = Path("node_modules/.bin/pi")
    require(cli.samefile(PI / host["bin"]["pi"]) and os.access(cli, os.X_OK), "incorrect Pi executable")
    return 1


def settings_keys(settings: dict, schema: Path) -> int:
    keys = document(schema)["properties"]
    require(isinstance(keys, dict) and keys and settings.keys() <= keys.keys(), "unknown Pi settings keys")
    return len(settings)


def enterprise(path: Path) -> dict:
    data = document(path, private=True)
    require(data.get("version") == 1 and data["version"] is not True, "invalid enterprise version")
    for key in ("settings", "models", "subagents"):
        require(isinstance(data.get(key, {}), dict), "invalid enterprise section")
    require(isinstance(data.get("models", {}).get("providers", {}), dict), "invalid provider map")
    return data.get("subagents", {})


def enabled_by_filters(package: Path, entries: set[str], source: dict) -> bool:
    """Pi applies ordinary filters by precedence and autoload-disabled filters in order."""
    autoload = source.get("autoload", True)
    patterns = source.get("extensions", list(entries) if autoload else [])
    require(
        isinstance(patterns, list) and all(isinstance(p, str) and p for p in patterns),
        "invalid extension filters",
    )
    selected = entries.copy() if autoload and patterns and all(p[0] in "!+-" for p in patterns) else set()
    if autoload:
        patterns = sorted(patterns, key=lambda p: "!+-".find(p[0]))
    for pattern in patterns:
        op = pattern[0] if pattern[0] in "!+-" else ""
        target = pattern.removeprefix(op).removeprefix("./")
        if op in ("+", "-"):
            matches = {p for p in entries if target in (p, str(package / p))}
        else:
            matches = {
                p
                for p in entries
                if any(path.full_match(target) for path in (Path(p), Path(Path(p).name), package / p))
            }
        require(op or matches, "extension filter misses its entry")
        if op in ("!", "-"):
            selected -= matches
        else:
            selected |= matches
    return bool(selected)


def selected(agent: Path, settings: dict) -> tuple[set[str], str | None]:
    """Resolve enabled extensions and the preset source, whose agents have their own gate."""
    refs = settings.get("packages", [])
    require(isinstance(refs, list), "packages must be an array")
    workspace = Path("packages").resolve()
    lock = document(Path("package-lock.json"))["packages"]
    enabled: set[str] = set()
    sources: dict[str, str] = {}
    for item in refs:
        entry = item if isinstance(item, dict) else {"source": item}
        source = entry["source"]
        require(isinstance(source, str) and source, "invalid package source")
        require(
            not source.startswith(
                ("npm:@nredd/pi-", "npm:@vanillagreen/pi-tool-renderer", "git:github.com/nredd/pi-")
            ),
            "replace retired package sources with checkout directories",
        )
        if source.startswith(("npm:", "git:", "https://", "ssh:")):
            continue
        package = local_path(source, agent)
        manifest = document(package / "package.json")
        name = package.name
        npm = manifest["name"]
        if package.parent != workspace and not npm.startswith("@nredd/pi-"):
            continue
        require(
            package.parent == workspace and npm == "@nredd/pi-" + name,
            "foreign harness checkout or incorrect package name",
        )
        require(name not in sources, "duplicate harness package")
        sources[name] = source
        require(
            manifest["version"] == lock["packages/" + name]["version"], "workspace version differs from lock"
        )
        require((Path("node_modules") / npm).samefile(package), "workspace link points elsewhere")
        entries = {p.removeprefix("./") for p in manifest["pi"]["extensions"]}
        require(
            entries
            and all(
                (package / p).is_file() and (package / p).resolve().is_relative_to(package) for p in entries
            ),
            "missing extension build",
        )
        if enabled_by_filters(package, entries, entry):
            enabled.add(name)
    return enabled, sources.get("preset")


def profiles(agent: Path, enabled: set[str]) -> set[str]:
    require("subscription-router" in enabled, "router extension is not enabled")
    config = document(agent / "subscription-router.json")
    # The router owns the schema. Only cross-entry checks and IANA lookup need extra evidence.
    require(
        Draft7Validator(document(ROUTER_SCHEMA)).is_valid(config), "invalid subscription router configuration"
    )
    for provider in config.get("providers", {}).values():
        for window in provider.get("windows", []):
            if window["kind"] == "calendar":
                ZoneInfo(window["resetRule"]["timeZone"])
    for profile in config["profiles"].values():
        models = [step["model"] for step in profile["chain"]]
        require(len(set(models)) == len(models), "duplicate model in router chain")
    return set(config["profiles"])


def router(agent: Path, settings: dict, enabled: set[str]) -> int:
    if settings.get("defaultProvider") != "router":
        return 0
    model = settings["defaultModel"]
    require(model in profiles(agent, enabled), "unknown default router profile")
    startup = "router/" + model
    models = settings.get("enabledModels", [startup])
    require(isinstance(models, list) and startup in models, "router default must be enabled")
    flags = [m.startswith("router/") for m in models]
    require(flags == sorted(flags, reverse=True), "router models must precede physical models")
    return 1


def agent_definitions(agent: Path, preset: str | None, config: dict) -> dict[str, dict]:
    """Read the same default, preset and global agent scopes in increasing priority."""
    agents: dict[str, dict] = {}
    if not config.get("disableDefaultAgents"):
        agents = {"Explore": {"extensions": False, "model": "@cheap"}, "Plan": {"extensions": False}}
    roots = []
    gate = config.get("packageAgents", True)
    if preset:
        aliases = {"pi-preset", "@nredd/pi-preset", preset.lower()}
        if gate is True or (isinstance(gate, list) and any(v.strip().lower() in aliases for v in gate)):
            roots.append(Path("packages/preset/agents"))
    for root in [*roots, agent / "agents"]:
        for path in sorted(root.glob("*.md")):
            text = read(path).removeprefix("\ufeff").replace("\r\n", "\n")
            header = text[4:].split("\n---", 1)[0] if text.startswith("---\n") else ""
            data = yaml.safe_load(header) or {}
            agents[(data.get("name") or "").strip() or path.stem] = data
    return agents


def loads_router(definition: dict) -> bool:
    def selectors(value: object) -> set[str]:
        items = value if isinstance(value, list) else str(value).split(",")
        return {item.strip() for item in items}

    include = definition.get("extensions", definition.get("inherit_extensions", True))
    router_names = {"pi-subscription-router", "src"}
    excluded = selectors(definition.get("exclude_extensions", []))
    if definition.get("isolated") or router_names.intersection(item.lower() for item in excluded):
        return False
    if include is True:
        return True
    package = Path("packages/subscription-router").resolve()
    return any(
        item.lower() in router_names | {"*"}
        or (
            item.startswith(("/", "~/"))
            and Path(item).expanduser().resolve() in {package, package / "src/index.ts"}
        )
        for item in selectors(include)
    )


def check_agent_models(
    agent: Path,
    enabled: set[str],
    config: dict,
    aliases: dict,
    definitions: dict[str, dict],
    *,
    routed_parent: bool,
) -> None:
    bindings = config.get("modelTiers", {})
    models = {name.strip().lower(): model.strip() for name, model in config.get("agentModels", {}).items()}
    require(all(models) and all(models.values()), "invalid agent model override")
    # Definitions shadow by exact name. Overrides are case-insensitive and may also target future agents.
    unmatched = models.keys() - {name.lower() for name in definitions}
    for name in unmatched | definitions.keys():
        definition = definitions.get(name, {})
        if definition.get("enabled") is False:
            continue
        override = models.get(name.lower()) or models.get("*")
        model = override or definition.get("model", "").strip()
        if name == "Explore" and not override and model == "@cheap" and "cheap" not in bindings:
            # Only Explore's definition can use this compatibility binding before inheriting the parent.
            if "claude-haiku-4-5" in aliases:
                model = "claude-haiku-4-5"
            elif config.get("modelResolution", {}).get("onUnmapped") != "error":
                model = ""
        if model.startswith("@"):
            require("subagents" in enabled, "tiers require the subagents extension")
            require(model[1:] in bindings, "unmapped agent model tier")
            model = bindings[model[1:]][0]
        elif model.lower() in aliases:
            model = aliases[model.lower()][0]
        elif model.startswith("router/"):
            require(model[7:] in profiles(agent, enabled), "unknown agent router profile")
        if model.startswith("router/") or (not model and routed_parent):
            require(loads_router(definition), "agent cannot load the router, select a physical model")


def tiers(
    agent: Path, enabled: set[str], preset: str | None, overlay: dict, routed_parent: bool
) -> tuple[int, bool]:
    file = agent / "subagents.json"
    base = document(file) if file.exists(follow_symlinks=False) else {}
    config = base | overlay
    models = config.get("agentModels", {})
    bindings = config.get("modelTiers", {})
    require(isinstance(models, dict) and isinstance(bindings, dict), "invalid model tier configuration")
    aliases = {}
    for name, members in config.get("modelAliases", {}).items():
        key = name.strip().lower()
        require(
            key and "/" not in key and key not in aliases and isinstance(members, list),
            "invalid model alias",
        )
        aliases[key] = [member.strip() for member in members]
    require(all(ID.fullmatch(key) for key in bindings), "invalid tier name")
    static = False
    for targets in (*bindings.values(), *aliases.values()):
        require(
            isinstance(targets, list) and targets and all(MODEL.fullmatch(v) for v in targets),
            "invalid tier binding",
        )
        if any(v.startswith("router/") for v in targets):
            require(len(targets) == 1 and targets[0][7:] in profiles(agent, enabled), "invalid routed tier")
        else:
            static = True
    check_agent_models(
        agent, enabled, config, aliases, agent_definitions(agent, preset, config), routed_parent=routed_parent
    )
    return sum(base.get("modelTiers", {}).get(k) == v for k, v in bindings.items()), static


def memory(agent: Path, enabled: set[str]) -> int:
    if not {"memory", "deferred-context-engine"} <= enabled:
        return 0
    override = os.getenv("PI_DEFERRED_TOOLS_CONFIG") or os.getenv("OMP_DEFERRED_TOOLS_CONFIG")
    root = os.getenv("PI_CONFIG_DIR") or os.getenv("OMP_CONFIG_DIR")
    if root:
        nested = Path(root) / "agent"
        agent = nested if (nested / "deferred-tools.json").exists(follow_symlinks=False) else Path(root)
    config = document(Path(override) if override else agent / "deferred-tools.json")
    require(config.get("promotionLifetime") == "session", "memory requires session promotion")
    for key in ("alwaysActive", "neverDefer", "blockedTools", "blockedPrefixes"):
        values = config.get(key, [])
        require(
            isinstance(values, list) and all(isinstance(v, str) for v in values), "invalid deferred tool list"
        )
    require(set(config["alwaysActive"]) & set(config["neverDefer"]) >= MEMORY, "missing memory pins")
    require(not MEMORY.intersection(config.get("blockedTools", [])), "blocked memory tool")
    require(
        not any(
            tool.startswith(prefix)
            for prefix in config.get("blockedPrefixes", [])
            if prefix
            for tool in MEMORY
        ),
        "blocked memory prefix",
    )
    return len(MEMORY)


def run_doctor(
    agent: Path, *, schema: Path | None = None, overlay: Path | None = None, strict: bool = False
) -> list[Check]:
    """Keep independent checks visible when one input is missing or malformed."""
    rows: list[Check] = []
    settings: dict = {}
    enabled: set[str] = set()
    preset: str | None = None
    overrides: dict = {}

    def check(name: str, inspect: Callable[[], int | tuple[int, bool]], *, required: bool = False) -> None:
        try:
            result = inspect()
            count, static = result if isinstance(result, tuple) else (result, False)
            require(count or not required, "no applicable items verified")
        except Finding as error:
            rows.append(Check(name, "fail", str(error)))
        except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError, yaml.YAMLError):
            rows.append(Check(name, "fail", "missing, unreadable or malformed input"))
        else:
            if static:
                rows.append(Check(name, "warn", "static model availability requires a dispatch", count))
            else:
                rows.append(
                    Check(name, "pass", "verified", count) if count else Check(name, "skip", "not configured")
                )

    def load_settings() -> int:
        settings.update(document(agent / "settings.json"))
        return settings_keys(settings, schema or PI / "schemas/settings.schema.json")

    def load_packages() -> int:
        nonlocal enabled, preset
        enabled, preset = selected(agent, settings)
        return len(enabled)

    def load_enterprise() -> int:
        manifest = overlay or agent / "enterprise.local.json"
        if not overlay and not manifest.exists(follow_symlinks=False):
            return 0
        overrides.update(enterprise(manifest))
        return 1

    check("stock-pi", stock)
    check("settings-keys", load_settings, required=strict)
    check("owned-integrity", load_packages, required=strict)
    check("enterprise-manifest", load_enterprise)
    check("router-startup", lambda: router(agent, settings, enabled))
    check(
        "model-tiers",
        lambda: tiers(
            agent,
            enabled,
            preset,
            overrides,
            routed_parent="subagents" in enabled and settings.get("defaultProvider") == "router",
        ),
        required=strict and "subagents" in enabled,
    )
    check("memory-pins", lambda: memory(agent, enabled))
    return rows


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--agent-dir", default=os.getenv("PI_CODING_AGENT_DIR", "~/.pi/agent"))
    parser.add_argument("--schema", type=Path, help="Pi settings schema (defaults to the installed Pi)")
    parser.add_argument(
        "--overlay", type=Path, help="enterprise manifest (defaults to the installed agent's)"
    )
    parser.add_argument(
        "--strict",
        action="store_true",
        help="require verified settings, enabled extensions and tiers when subagents is enabled",
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    try:
        agent = local_path(args.agent_dir, Path.cwd())
        rows = run_doctor(agent, schema=args.schema, overlay=args.overlay, strict=args.strict)
    except (Finding, OSError, ValueError, RuntimeError):
        rows = [Check("agent-dir", "fail", "invalid agent directory")]
    ok = all(row.status != "fail" for row in rows)
    if args.json:
        print(json.dumps({"ok": ok, "checks": [asdict(row) for row in rows]}))
    else:
        for row in rows:
            print(f"{row.status.upper():4}  {row.name}  {row.reason}")
    return int(not ok)


if __name__ == "__main__":
    raise SystemExit(main())
