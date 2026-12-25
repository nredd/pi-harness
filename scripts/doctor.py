"""Read-only checks for an installed stock Pi checkout and its selected agent directory.

Use with dotfiles after selecting the checkout. Never run extensions, resolve credentials,
contact a provider or echo file contents, paths, exception text or model names.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import stat
import subprocess
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit
from zoneinfo import ZoneInfo

PI = Path("node_modules/@earendil-works/pi-coding-agent")
# Pi's bundled model catalogs, one JSON file per built-in provider.
PI_AI_DATA = Path("node_modules/@earendil-works/pi-ai/dist/providers/data")
ROUTER_SCHEMA = (
    Path(__file__).resolve().parents[1]
    / "packages/subscription-router/schemas/subscription-router.schema.json"
)
COMPUTER_USE_SETUP = Path(__file__).resolve().parents[1] / "packages/computer-use/scripts/setup-helper.mjs"
AUTO_TIERS = (
    "default",
    "cheap",
    "deep",
    "frontier",
    "review",
    "review-standards",
    "review-spec",
    "review-coherence",
)
MEMORY = {"memory_write", "memory_read", "memory_search", "memory_status", "scratchpad"}
COMPACT_LANGUAGES = frozenset({"en", "zh-CN"})
COMPACT_VERBOSITIES = frozenset({"low", "medium", "high"})
COMPACT_MODES = frozenset({"compact", "preview", "diff", "native", "line", "count", "stat", "generic"})
COMPACT_THINKING_MODES = frozenset({"compact", "native"})
SESSION_KIT_SECTIONS = (
    "titles",
    "rules",
    "goal",
    "loop",
    "monitor",
    "tasks",
    "compaction",
    "ergonomics",
    "diff",
    "stats",
    "mon",
    "watchdog",
)
RETIRED = ("npm:@nredd/pi-", "npm:@vanillagreen/pi-tool-renderer", "git:github.com/nredd/pi-")
MODEL = re.compile(r"[^/\s]+/\S+")
ID = re.compile(r"[a-z0-9][a-z0-9._-]*")
LIMIT = 1024 * 1024
# Pi's saved catalogs hold hundreds of models per provider.
STORE_LIMIT = 16 * LIMIT
# `models.json` takes `//` comments and trailing commas. An unterminated string is consumed whole,
# so a broken file can't make the scan quadratic.
JSON_STRING = r'"(?:\\[\s\S]|[^"\\])*(?:"|\\?\Z)'
JSON_COMMENT = re.compile(rf"{JSON_STRING}|//[^\n]*")
JSON_TRAILING_COMMA = re.compile(rf"{JSON_STRING}|,(\s*[}}\]])")
# The `compat` objects that Pi merges key by key. Other keys are replaced.
COMPAT_NESTED = ("openRouterRouting", "vercelGatewayRouting", "chatTemplateKwargs", "chatTemplateArgs")
# What a `models` entry gets for a field it leaves out, and how many object levels Pi merges when
# `modelOverrides` sets that field (None: it can't, or it merges by its own rule below).
MODEL_FIELDS: dict[str, tuple[object, int | None]] = {
    "name": (None, 0),
    "api": (None, None),
    "baseUrl": (None, None),
    "reasoning": (False, 0),
    "thinkingLevelMap": (None, 1),
    "input": (["text"], 0),
    "inputLimits": (None, 3),
    "cost": ({"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}, 1),
    "promptCache": (None, 1),
    "contextWindow": (128000, 0),
    "maxTokens": (16384, 0),
    "samplingParams": (None, 1),
    "samplingParamsByThinkingLevel": (None, 2),
    "headers": (None, None),
    "compat": (None, None),
}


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


def read(path: Path, *, private: bool = False, limit: int = LIMIT) -> str:
    """Check the opened file, including for pipes or a replaced enterprise manifest."""
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | (os.O_NOFOLLOW if private else 0))
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode), "expected a regular file")
        if private:
            require(not info.st_mode & 0o077, "enterprise manifest grants group or other access")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = stream.read(limit + 1)
    finally:
        os.close(fd)
    require(len(data) <= limit, f"file exceeds {limit // LIMIT} MiB")
    return data.decode("utf-8")


def invalid_number(_: str) -> None:
    raise Finding("invalid JSON number")


def document(path: Path, *, private: bool = False, limit: int = LIMIT) -> dict[str, Any]:
    value = json.loads(read(path, private=private, limit=limit), parse_constant=invalid_number)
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
    require(
        isinstance(keys, dict) and keys and settings.keys() - {"piHarness"} <= keys.keys(),
        "unknown Pi settings keys",
    )
    require(isinstance(settings.get("piHarness", {}), dict), "invalid harness settings")
    return len(settings)


def keybindings(agent: Path, schema: Path) -> int:
    """Validate an existing keybindings file against Pi's shipped schema."""
    path = agent / "keybindings.json"
    if not path.exists(follow_symlinks=False):
        return 0
    require(not path.is_symlink(), "refusing a linked keybindings file")
    data = document(path)
    require(all(key and key == key.strip() for key in data), "invalid keybinding name")
    # Python's jsonschema uses re.search, where `$` matches before a trailing newline unlike ECMA-262.
    require(
        all(
            "\n" not in item
            for key, value in data.items()
            if key != "$schema"
            for item in (value if isinstance(value, list) else [value])
            if isinstance(item, str)
        ),
        "invalid keybindings configuration",
    )
    # Defer third-party import so scripts.installer install runs stdlib-only before uv sync.
    from jsonschema import Draft202012Validator

    require(
        Draft202012Validator(document(schema)).is_valid(data),
        "invalid keybindings configuration",
    )
    return len(data) or 1


def profile(path: Path) -> dict:
    """Read the shared manifest format for personal and enterprise installations."""
    data = document(path, private=True)
    require(data.get("version") == 1 and data["version"] is not True, "invalid enterprise version")
    for key in ("settings", "models", "subagents"):
        require(isinstance(data.get(key, {}), dict), "invalid enterprise section")
    require(isinstance(data.get("models", {}).get("providers", {}), dict), "invalid provider map")
    return data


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


def selected(agent: Path, settings: dict) -> set[str]:
    """Resolve checkout extensions selected by the installed settings."""
    refs = settings.get("packages", [])
    require(isinstance(refs, list), "packages must be an array")
    workspace = Path("packages").resolve()
    lock = document(Path("package-lock.json"))["packages"]
    enabled: set[str] = set()
    sources: set[str] = set()
    for item in refs:
        entry = item if isinstance(item, dict) else {"source": item}
        source = entry["source"]
        require(isinstance(source, str) and source, "invalid package source")
        require(
            not source.startswith(RETIRED),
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
        sources.add(name)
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
    return enabled


def profiles(agent: Path, enabled: set[str]) -> set[str]:
    require("subscription-router" in enabled, "router extension is not enabled")
    config = document(agent / "subscription-router.json")
    # Defer third-party import so scripts.installer install runs stdlib-only before uv sync.
    from jsonschema import Draft7Validator

    # The router owns the schema. Only cross-entry checks and IANA lookup need extra evidence.
    require(
        Draft7Validator(document(ROUTER_SCHEMA)).is_valid(config), "invalid subscription router configuration"
    )
    for provider in config.get("providers", {}).values():
        for window in provider.get("windows", []):
            if window["kind"] == "calendar":
                ZoneInfo(window["resetRule"]["timeZone"])
    for profile in config.get("profiles", {}).values():
        # An entry without a chain only opts an automatic tier in to consumer collectors.
        models = [step["model"] for step in profile.get("chain", [])]
        require(len(set(models)) == len(models), "duplicate model in router chain")
    return set(config.get("profiles", {})) | (set(AUTO_TIERS) if config.get("auto") else set())


def router_first(models: list[str]) -> bool:
    """Check whether every virtual model precedes the physical models in a startup scope."""
    flags = [model.startswith("router/") for model in models]
    return flags == sorted(flags, reverse=True)


def router(agent: Path, settings: dict, enabled: set[str]) -> int:
    if settings.get("defaultProvider") != "router":
        if "subscription-router" in enabled:
            profiles(agent, enabled)
        return 0
    model = settings["defaultModel"]
    require(model in profiles(agent, enabled), "unknown default router profile")
    startup = "router/" + model
    models = settings.get("enabledModels", [])
    require(isinstance(models, list) and (not models or startup in models), "router default must be enabled")
    require(router_first(models), "router models must precede physical models")
    return 1


def tiers(agent: Path, enabled: set[str], overlay: dict) -> tuple[int, bool]:
    """Validate declared bindings. Only subagents can resolve models for an actual child."""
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
    bridge = config.get("modelResolution", {}).get("routerTiers", False)
    require(isinstance(bridge, bool), "routerTiers must be a boolean")
    dynamic = profiles(agent, enabled) if bridge else set()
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
    for name, value in models.items():
        model = value.strip()
        require(name.strip() and model, "invalid agent model override")
        if model.startswith("@"):
            require("subagents" in enabled, "tiers require the subagents extension")
            require(model[1:] in bindings or model[1:] in dynamic, "unmapped agent model tier")
        elif model.startswith("router/"):
            require(model[7:] in profiles(agent, enabled), "unknown agent router profile")
    verified = sum(base.get("modelTiers", {}).get(k) == v for k, v in bindings.items())
    if base.get("modelResolution", {}).get("routerTiers") is True:
        verified += len(dynamic - bindings.keys())
    return verified, static


def memory(agent: Path, enabled: set[str], env: Mapping[str, str] = os.environ) -> int:
    if not {"memory", "deferred-context-engine"} <= enabled:
        return 0
    override = env.get("PI_DEFERRED_TOOLS_CONFIG") or env.get("OMP_DEFERRED_TOOLS_CONFIG")
    root = env.get("PI_CONFIG_DIR") or env.get("OMP_CONFIG_DIR")
    if root:
        nested = Path(root) / "agent"
        agent = nested if (nested / "deferred-tools.json").exists(follow_symlinks=False) else Path(root)
    config = document(Path(override) if override else agent / "deferred-tools.json")
    require(
        config.get("promotionLifetime") in {"session", "persist"},
        "memory requires session or persistent promotion",
    )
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


def _run_wsl_verifier(args: Sequence[str]) -> dict[str, Any]:
    """Run the package-owned read-only WSL verifier and return its structured JSON result."""
    node = shutil.which("node")
    if node is None:
        raise Finding("node is required to verify WSL computer-use")
    require(COMPUTER_USE_SETUP.is_file(), "missing computer-use helper setup script")
    try:
        proc = subprocess.run(
            [
                str(Path(node).resolve()),
                str(COMPUTER_USE_SETUP),
                "--platform",
                "wsl-windows",
                "--verify",
                *args,
                "--json",
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise Finding("WSL computer-use verification failed") from error
    try:
        payload = json.loads(proc.stdout)
    except ValueError as error:
        raise Finding("invalid WSL computer-use verifier output") from error
    require(
        proc.returncode in (0, 1)
        and isinstance(payload, dict)
        and payload.get("status") in ("skip", "pass", "warn", "fail")
        and (payload["status"] == "fail") == (proc.returncode == 1)
        and isinstance(payload.get("reason"), str)
        and bool(payload["reason"])
        and type(payload.get("verified")) is int,
        "invalid WSL computer-use verifier output",
    )
    return payload


def verify_wsl_descriptor(path: Path) -> dict[str, Any]:
    """Validate an explicit WSL host descriptor file through the computer-use package."""
    payload = _run_wsl_verifier(["--descriptor", str(path)])
    if payload["status"] == "fail":
        raise Finding(payload["reason"])
    descriptor = payload.get("descriptor")
    if not isinstance(descriptor, dict):
        raise Finding("invalid WSL host configuration")
    return descriptor


def wsl_computer_use(agent: Path, enabled: set[str]) -> tuple[int, str]:
    """Verify configured WSL2 Windows host helper settings through the computer-use package."""
    if "computer-use" not in enabled:
        return 0, ""
    payload = _run_wsl_verifier(["--agent-dir", str(agent)])
    status = payload["status"]
    if status == "fail":
        raise Finding(payload["reason"])
    return (
        (0, "") if status == "skip" else (payload["verified"], "" if status == "pass" else payload["reason"])
    )


def compact_tools(agent: Path, enabled: set[str]) -> int:
    """Validate `pi-compact-tools.json` when `compact-tools` is enabled and the file exists.

    Parameters:
        agent (Path): Global Pi agent directory.
        enabled (set[str]): Enabled checkout package names.

    Returns:
        int: Count of verified compact-tools configs (1 when verified, 0 when skipped).

    Raises:
        Finding: When `pi-compact-tools.json` has invalid fields or values.
    """
    if "compact-tools" not in enabled:
        return 0
    path = agent / "pi-compact-tools.json"
    if not path.exists(follow_symlinks=False):
        return 0
    cfg = document(path)
    if "language" in cfg:
        require(cfg["language"] in COMPACT_LANGUAGES, "invalid compact-tools language")
    if "verbosity" in cfg:
        require(cfg["verbosity"] in COMPACT_VERBOSITIES, "invalid compact-tools verbosity")
    if "default" in cfg:
        default_cfg = cfg["default"]
        require(isinstance(default_cfg, dict), "invalid compact-tools default section")
        if "mode" in default_cfg:
            require(default_cfg["mode"] in COMPACT_MODES, "invalid compact-tools default mode")
    if "grouping" in cfg:
        grouping = cfg["grouping"]
        require(isinstance(grouping, dict), "invalid compact-tools grouping section")
        if "enabled" in grouping:
            require(isinstance(grouping["enabled"], bool), "invalid compact-tools grouping enabled flag")
    if "thinking" in cfg:
        thinking = cfg["thinking"]
        require(isinstance(thinking, dict), "invalid compact-tools thinking section")
        if "mode" in thinking:
            require(thinking["mode"] in COMPACT_THINKING_MODES, "invalid compact-tools thinking mode")
        if "liveStatus" in thinking:
            require(
                isinstance(thinking["liveStatus"], bool),
                "invalid compact-tools thinking liveStatus flag",
            )
    return 1


def is_non_negative_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def is_session_kit_model(value: object) -> bool:
    return isinstance(value, str) and bool(
        MODEL.fullmatch(value) or (value.startswith("@") and ID.fullmatch(value[1:]))
    )


def session_kit(agent_dir: Path) -> int:
    """Validate `pi-session-kit.json` when present.

    Parameters:
        agent_dir (Path): Global Pi agent directory.

    Returns:
        int: 1 when verified, 0 when the file is absent.

    Raises:
        Finding: When `pi-session-kit.json` has invalid sections or values.
    """
    path = agent_dir / "pi-session-kit.json"
    if not path.exists(follow_symlinks=False):
        return 0
    cfg = document(path)
    for section in SESSION_KIT_SECTIONS:
        if section in cfg:
            value = cfg[section]
            require(isinstance(value, dict), "invalid session-kit section")
            if "enabled" in value:
                require(isinstance(value["enabled"], bool), "invalid session-kit enabled flag")
    for section in ("titles", "compaction"):
        if section in cfg and "model" in cfg[section]:
            require(is_session_kit_model(cfg[section]["model"]), "invalid session-kit model")
    if "compaction" in cfg:
        compaction = cfg["compaction"]
        if "idlePrecompactMs" in compaction:
            require(
                is_non_negative_int(compaction["idlePrecompactMs"]),
                "invalid session-kit idlePrecompactMs",
            )
        if "idleThresholdPercent" in compaction:
            threshold = compaction["idleThresholdPercent"]
            require(
                isinstance(threshold, int | float)
                and not isinstance(threshold, bool)
                and 1 <= threshold <= 100,
                "invalid session-kit idleThresholdPercent",
            )
        if "minNetSavingsTokens" in compaction:
            require(
                is_non_negative_int(compaction["minNetSavingsTokens"]),
                "invalid session-kit minNetSavingsTokens",
            )
    return 1


def overridden(value: object, override: object, depth: int) -> object:
    """Apply a `modelOverrides` value to a field.

    Parameters:
        value (object): The field without the override.
        override (object): The override's value.
        depth (int): Object levels that Pi merges.

    Returns:
        object: The field with the override.
    """
    if not depth or not isinstance(override, dict):
        return override
    base = value if isinstance(value, dict) else {}
    return base | {key: overridden(base.get(key), item, depth - 1) for key, item in override.items()}


def merged_compat(base: dict | None, override: dict | None) -> dict | None:
    """Merge one `compat` object over another as Pi does.

    Parameters:
        base (dict | None): The lower layer.
        override (dict | None): The layer on top, which may be absent.

    Returns:
        dict | None: The merged `compat`.
    """
    if not override:
        return base
    under, over = dict(base or {}), dict(override)
    merged = under | over
    for key in COMPAT_NESTED:
        if isinstance(under.get(key), dict) or isinstance(over.get(key), dict):
            merged[key] = dict(under.get(key) or {}) | dict(over.get(key) or {})
    return merged


def layered_headers(*layers: dict | None) -> dict:
    """Merge request headers, later layers winning, with case-insensitive names.

    Parameters:
        layers (dict | None): Header objects or absent values, lowest first.

    Returns:
        dict: Lowercase header names and their values.
    """
    return {name.lower(): value for layer in layers for name, value in dict(layer or {}).items()}


def differing_fields(entry: dict, provider: dict, listed: dict, override: dict) -> set[str]:
    """Name the fields in which a `models` entry makes Pi's model differ from its catalog model.

    Parameters:
        entry (dict): The `models` entry.
        provider (dict): Its provider in `models.json`.
        listed (dict): The catalog model with the same ID.
        override (dict): The `modelOverrides` entry for that ID, which applies to both.

    Returns:
        set[str]: Names from `MODEL_FIELDS`.
    """
    base_url = provider.get("baseUrl")
    kept = listed | {
        "baseUrl": listed.get("baseUrl")
        if provider.get("oauth") == "radius"
        else base_url or listed.get("baseUrl"),
        "compat": merged_compat(listed.get("compat"), provider.get("compat")),
    }
    replaced: dict = {field: default for field, (default, _) in MODEL_FIELDS.items()}
    replaced |= {"name": entry["id"]} | entry
    replaced["api"] = entry.get("api") or provider.get("api") or listed.get("api")
    replaced["baseUrl"] = entry.get("baseUrl") or base_url or listed.get("baseUrl")
    replaced["compat"] = merged_compat(provider.get("compat"), entry.get("compat"))
    for side in (kept, replaced):
        side["compat"] = merged_compat(side["compat"], override.get("compat"))
        for field, (_, depth) in MODEL_FIELDS.items():
            if depth is not None and field in override:
                side[field] = overridden(side.get(field), override[field], depth)
    cfg_headers, override_headers = provider.get("headers"), override.get("headers")
    kept["headers"] = layered_headers(cfg_headers, listed.get("headers"), override_headers)
    replaced["headers"] = layered_headers(cfg_headers, override_headers, entry.get("headers"))
    return {field for field in MODEL_FIELDS if (kept.get(field) or None) != (replaced[field] or None)}


def provider_catalog(saved: dict, name: str, oauth: object) -> dict[str, dict]:
    """Collect the chat models Pi has for a provider it saved a catalog for.

    For a built-in provider that is the bundled data, overlaid by the saved catalog only when that
    one is newer. An OpenRouter list is personal and replaces the bundled one unless it is empty, and
    a Radius list is used as saved.

    Parameters:
        saved (dict): The provider's part of `models-store.json`, which extensions may also write to.
        name (str): Provider ID.
        oauth (object): The provider's `oauth` setting in `models.json`.

    Returns:
        dict[str, dict]: The models Pi would use without `models` entries, by ID.
    """
    models = saved.get("models")
    models = models if isinstance(models, list) else []
    manifest = document(PI_AI_DATA / ".manifest.json")
    if f"{name}.json" in manifest["files"] and name != "radius" and oauth != "radius":
        # Pi keeps only the saved models that name this provider.
        models = [item for item in models if isinstance(item, dict) and item.get("provider") == name]
        data = document(PI_AI_DATA / f"{name}.json", limit=STORE_LIMIT)
        bundled = [item for group in data.values() for item in group.values()]
        if name == "openrouter":
            models = models or bundled
        else:
            generated = datetime.fromisoformat(manifest["generatedAt"]).timestamp() * 1000
            modified = saved.get("lastModified")
            newer = isinstance(modified, int | float) and modified > generated
            models = bundled + (models if newer else [])
    return {
        item["id"]: item
        for item in models
        if isinstance(item, dict) and isinstance(item.get("id"), str) and item.get("type", "chat") == "chat"
    }


def hidden_models(agent: Path) -> tuple[int, str]:
    """Look for `models.json` entries that replace a model of a provider with a saved catalog.

    Parameters:
        agent (Path): Global Pi agent directory.

    Returns:
        tuple[int, str]: Count of compared entries and a warning, empty when nothing is hidden.
            Never fails: replacing a model can be deliberate, for example behind a proxy.
    """
    cfg_path, store_path = agent / "models.json", agent / "models-store.json"
    fields: set[str] = set()
    compared = hidden = 0
    catalogs: dict[str, dict[str, dict]] = {}
    try:
        if not (cfg_path.exists() and store_path.exists()):
            return 0, ""
        text = read(cfg_path).removeprefix("\ufeff")
        text = JSON_COMMENT.sub(lambda m: m[0] if m[0][0] == '"' else "", text)
        text = JSON_TRAILING_COMMA.sub(lambda m: m[1] or (m[0] if m[0][0] == '"' else ""), text)
        providers = json.loads(text)["providers"]
        # As in Pi, the last definition of an ID wins.
        entries = {
            (name, entry.get("id")): (provider, entry)
            for name, provider in providers.items()
            for entry in provider.get("models", [])
        }
        if not entries:
            return 0, ""
        store = document(store_path, limit=STORE_LIMIT)
        for (name, model), (provider, entry) in entries.items():
            require(isinstance(model, str), "invalid model id")
            override = provider.get("modelOverrides", {}).get(model, {})
            saved = store.get(name)
            if not isinstance(saved, dict):
                continue
            if name not in catalogs:
                catalogs[name] = provider_catalog(saved, name, provider.get("oauth"))
            compared += 1
            if listed := catalogs[name].get(model):
                hidden += 1
                fields |= differing_fields(entry, provider, listed, override)
    except (Finding, OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return 0, "could not compare models.json with Pi's catalog: unreadable or malformed input"
    if not hidden:
        return compared, ""
    names = ", ".join(field for field in MODEL_FIELDS if field in fields) or "none"
    return compared, (
        f"models.json entries replacing a model in Pi's catalog: {hidden}; fields that differ now: {names};"
        " they also hide later catalog changes; delete each entry, or change single fields with"
        " `modelOverrides`; to find them, compare the `models` ids in models.json with models-store.json"
        " and Pi's bundled catalogs"
    )


def run_doctor(
    agent: Path,
    *,
    schema: Path | None = None,
    overlay: Path | None = None,
    strict: bool = False,
    env: Mapping[str, str] = os.environ,
) -> list[Check]:
    """Keep independent checks visible when one input is missing or malformed."""
    rows: list[Check] = []
    settings: dict = {}
    enabled: set[str] = set()
    overrides: dict = {}

    def check(
        name: str, inspect: Callable[[], int | tuple[int, bool | str]], *, required: bool = False
    ) -> None:
        try:
            result = inspect()
            count, warning = result if isinstance(result, tuple) else (result, False)
            require(count or not required, "no applicable items verified")
        except Finding as error:
            rows.append(Check(name, "fail", str(error)))
        except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
            rows.append(Check(name, "fail", "missing, unreadable or malformed input"))
        else:
            warning_msg = (
                warning
                if isinstance(warning, str)
                else ("static model availability requires a dispatch" if warning else "")
            )
            if warning_msg:
                rows.append(Check(name, "warn", warning_msg, count))
            else:
                rows.append(
                    Check(name, "pass", "verified", count) if count else Check(name, "skip", "not configured")
                )

    def load_settings() -> int:
        settings.update(document(agent / "settings.json"))
        return settings_keys(settings, schema or PI / "schemas/settings.schema.json")

    def load_packages() -> int:
        enabled.update(selected(agent, settings))
        return len(enabled)

    def load_enterprise() -> int:
        manifest = overlay or agent / "enterprise.local.json"
        if not overlay and not manifest.exists(follow_symlinks=False):
            return 0
        overrides.update(profile(manifest).get("subagents", {}))
        return 1

    check("stock-pi", stock)
    check("settings-keys", load_settings, required=strict)
    check("keybindings", lambda: keybindings(agent, PI / "schemas/keybindings.schema.json"))
    check("owned-integrity", load_packages, required=strict)
    check("enterprise-manifest", load_enterprise)
    check("router-startup", lambda: router(agent, settings, enabled))
    check(
        "model-tiers",
        lambda: tiers(agent, enabled, overrides),
        required=strict and "subagents" in enabled,
    )
    check("memory-pins", lambda: memory(agent, enabled, env))
    check("wsl-computer-use", lambda: wsl_computer_use(agent, enabled))
    check("compact-tools", lambda: compact_tools(agent, enabled))
    check("session-kit", lambda: session_kit(agent))
    check("hidden-models", lambda: hidden_models(agent))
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
