"""Build the current Git commit in a new directory and apply its offline Pi configuration.

References:
    https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/settings.md
    https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md
    https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/keybindings.md
    https://github.com/nredd/pi-harness/issues/1763
    https://github.com/nredd/pi-harness/issues/1798
    https://github.com/nredd/pi-harness/issues/1806
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import logging
import os
import subprocess
import sys
import tarfile
import tempfile
from collections.abc import Generator, Sequence
from pathlib import Path

from scripts import doctor
from scripts.doctor import Finding, document, require

LOGGER = logging.getLogger(__name__)
CLI = Path("node_modules/.bin/pi")
PRESET = Path("packages/preset/settings/defaults.json")
STATE = ".pi-harness-state.json"
PINS = ("alwaysActive", "neverDefer", "activeSkills", "activeSkillDirs")
PLAN_ACCESS = {"safeSubcommands", "trustedDirectories"}
LEGACY_COMPACT_TOOLS = Path("extensions/pi-compact-tools/config.json")
LEGACY_KEYBINDINGS = {"dequeue": "app.message.dequeue"}
RETIRED_SETTINGS = {"hideThinkingBlock": False}


# One-time matches for previously generated profiles and scope. Only exact matches are
# retired. A single edited model, policy, or thinking level stays a personal override.
RETIRED_PROFILES = {
    "cheap": "d19875c3ac98d2c8ee4b2235abf4a28af24718b3c49441f59d0bee43a96bcdcf",
    "default": "66d6d8542b506b3447b05829f1f3388ee8b0bcf6eba1027c6fc6419ba1adb98d",
    "deep": "d98d20381df0aac3fecab8ede858f012a3c53470c3895fbc1da81f724a67f692",
    "frontier": "003298a340b361da809ba7cb0f7d4eb204c1ca1eee8d9296b4cedceeaa57ac09",
    "review": "3a14edaef583b31fa37f074b405bc124be900dabad99d5f68ccf61d7df8bafe4",
}
RETIRED_SCOPE = "9b73f186fc3dd644daa9d365947c182c162c9be1368ac2a3e8ebc65e65ffd1ff"


def verify(root: Path, home: Path) -> list[Path]:
    """Check the stock executable and each extension entry in the staged workspace."""
    expected = json.loads((root / "package.json").read_text())["overrides"]["@earendil-works/pi-coding-agent"]
    result = subprocess.run(
        [str(root / CLI), "--version"],
        cwd=root,
        env={
            "PATH": os.environ["PATH"],
            "HOME": str(home),
            "PI_CODING_AGENT_DIR": str(home / "agent"),
            "PI_OFFLINE": "1",
        },
        check=True,
        text=True,
        stdout=subprocess.PIPE,
    )
    if result.stdout.strip() != expected:
        raise ValueError(f"expected stock Pi {expected}")
    packages = []
    for manifest in sorted(root.glob("packages/*/package.json")):
        entries = json.loads(manifest.read_text()).get("pi", {}).get("extensions", [])
        if entries:
            for entry in entries:
                if not (manifest.parent / entry).is_file():
                    raise ValueError(f"missing extension entry in {manifest.parent.name}: {entry}")
            packages.append(manifest.parent.relative_to(root))
    if not packages:
        raise ValueError("no Pi extensions in checkout")
    return packages


def install(prefix: Path) -> dict[str, object]:
    """Stage beside the destination so one rename makes a completed install visible."""
    if prefix.exists(follow_symlinks=False):
        raise FileExistsError(f"choose a new installation directory: {prefix}")
    revision = subprocess.run(
        ["git", "rev-parse", "--verify", "HEAD"], text=True, check=True, stdout=subprocess.PIPE
    ).stdout.strip()
    prefix.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=prefix.parent) as temp:
        stage = Path(temp)
        archive = stage / "checkout.tar"
        subprocess.run(["git", "archive", "--output", str(archive), revision], check=True)
        root = stage / "checkout"
        with tarfile.open(archive) as source:
            source.extractall(root, filter="data")
        # The doctor must work offline after the staged directory moves to its final path.
        env = {**os.environ, "UV_PROJECT": ".", "UV_PROJECT_ENVIRONMENT": ".venv", "VIRTUAL_ENV": ""}
        for args in (["uv", "venv", "--relocatable", ".venv"], ["uv", "sync", "--no-dev"]):
            subprocess.run(args, cwd=root, env=env, check=True, stdout=sys.stderr)
        subprocess.run(
            ["npm", "ci", "--include=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
            cwd=root,
            check=True,
            stdout=sys.stderr,
        )
        subprocess.run(["npm", "run", "build"], cwd=root, check=True, stdout=sys.stderr)
        packages = verify(root, stage)
        root.rename(prefix)
    return {
        "revision": revision,
        "root": str(prefix),
        "cli": str(prefix / CLI),
        "packages": [str(prefix / package) for package in packages],
    }


def fingerprint(value: object) -> str:
    """Identify retired JSON by content, independent of whitespace and key order."""
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def merge(base: dict, extra: dict) -> dict:
    """Overlay objects recursively. Explicit lists replace defaults."""
    result = base.copy()
    for key, value in extra.items():
        if isinstance(result.get(key), dict) and isinstance(value, dict):
            result[key] = merge(result[key], value)
        else:
            result[key] = value
    return result


def merge_subagents(base: dict, extra: dict) -> dict:
    """Match role and alias names as the extension does. Keep the winning spelling."""
    result = base.copy()
    for key in ("agentModels", "modelAliases"):
        if key in base and key in extra:
            replaced = {name.strip().lower() for name in extra[key]}
            result[key] = {
                name: value for name, value in base[key].items() if name.strip().lower() not in replaced
            }
    return merge(result, extra)


def existing(path: Path) -> dict:
    """Read an optional local configuration without following links."""
    require(not path.is_symlink(), "refusing a linked configuration file")
    return document(path) if path.exists() else {}


def model_index(models: list) -> dict:
    """Index one provider's model list before merging it with another source."""
    require(isinstance(models, list), "expected a model list")
    indexed = {}
    for model in models:
        key = model.get("id")
        require(isinstance(key, str) and key.strip(), "invalid model ID")
        require(key not in indexed, "duplicate model ID")
        indexed[key] = model
    return indexed


def providers(current: dict, additions: dict, prior: dict, state: dict) -> dict:
    """Undo the outgoing overlay, then merge models by ID, retaining unowned fields and order."""
    catalog = current.setdefault("providers", {})
    for name, change in prior.get("providers", {}).items():
        provider = catalog.get(name, {})
        applied = {key: provider[key] for key in change["fields"] if key in provider}
        require(
            name in catalog and fingerprint(applied) == change["digest"],
            "provider overlay changed locally, resolve the edit",
        )
        before = change["before"] or {}
        for key in applied.keys() - before.keys():
            del provider[key]
        provider.update(before)
        if change["before"] is None and not provider:
            del catalog[name]
    for name, entry in additions.items():
        previous = catalog.get(name, {})
        updated = merge(previous, entry)
        if "models" in entry:
            models = model_index(previous.get("models", []))
            for key, model in model_index(entry["models"]).items():
                models[key] = merge(models.get(key, {}), model)
            updated["models"] = list(models.values())
        changed = {k: updated[k] for k in entry if k not in previous or previous[k] != updated[k]}
        if name in catalog and not changed:
            continue
        state.setdefault("providers", {})[name] = {
            "fields": list(changed),
            "digest": fingerprint(changed),
            "before": {k: previous[k] for k in changed if k in previous} if name in catalog else None,
        }
        catalog[name] = updated
    return current


def names(items: list) -> bool:
    """A pin or search preference must be a list of nonempty names."""
    return isinstance(items, list) and all(isinstance(name, str) and name.strip() for name in items)


def keybindings(current: dict, defaults: dict) -> dict:
    """Merge missing preset keybinding defaults without shadowing legacy aliases or overrides.

    Parameters:
        current (dict): Existing user `keybindings.json` entries.
        defaults (dict): Default keybindings from the preset.

    Returns:
        dict: Merged `keybindings.json` mapping.

    Raises:
        Finding: A legacy alias conflicts with a preset default.
    """
    for key, target in LEGACY_KEYBINDINGS.items():
        require(
            key not in defaults and (key not in current or target not in defaults),
            "conflicting legacy keybinding",
        )
    return current | {key: value for key, value in defaults.items() if key not in current}


def native(section: str, current: dict, previous: dict, state: dict, options: dict) -> dict:
    """Undo only the previous profile's overrides. Keep pins added in a native dialog."""
    overrides = options.get(section, {})
    if section == "deferredTools":
        for source in (current, overrides, previous.get(section, {})):
            require(all(names(source.get(key, [])) for key in PINS), "invalid deferred tool pins")
    for key, original in previous.get(section, {}).items():
        if key in PINS:
            current[key] = [item for item in current.get(key, []) if item not in original]
        elif original is None:
            current.pop(key, None)
        else:
            current[key] = original
    if overrides:
        keys = set(overrides)
        # Web Access reads the newer searchProvider first. Treat both spellings as one choice.
        selectors = {"provider", "searchProvider"}
        if section == "webSearch" and keys & selectors:
            keys.update(selectors)
        state[section] = {
            key: [item for item in overrides[key] if item not in current.get(key, [])]
            if key in PINS
            else current.get(key)
            for key in sorted(keys)
        }
        for key in keys - overrides.keys():
            current.pop(key, None)
    return current


def deferred(current: dict, defaults: dict, options: dict) -> dict:
    """Keep dialog pins and explicit denials. The doctor reports conflicting memory rules."""
    result = merge(current, merge(defaults, options))
    for key in PINS:
        values = defaults[key].copy()
        if key == "neverDefer":
            values.extend(defaults["alwaysActive"])
        values.extend(current.get(key, []))
        values.extend(options.get(key, []))
        result[key] = list(dict.fromkeys(values))
    return result


def packages(specs: list, root: str, extras: list) -> list:
    """Resolve only preset-owned package names against the selected checkout."""
    result: list = []
    for spec in specs:
        if isinstance(spec, str):
            result.append(f"{root}/packages/{spec}")
        else:
            result.append({**spec, "source": f"{root}/packages/{spec['source']}"})
    return result + extras


def staged_extras(extras: list, root: str, agent: Path) -> list:
    """Resolve relative sources at their final location before running the staged doctor."""
    require(isinstance(extras, list), "invalid extra packages")
    managed = (Path(root).expanduser().resolve(), Path.cwd())
    result = []
    for package in extras:
        source = package["source"] if isinstance(package, dict) else package
        require(isinstance(source, str) and source, "invalid package source")
        if source.startswith(("npm:", "git:", "https://", "ssh:")):
            require(not source.startswith(doctor.RETIRED), "cannot replace a checkout package")
            result.append(package)
            continue
        path = doctor.local_path(source, agent)
        require(not any(path.is_relative_to(base) for base in managed), "duplicate checkout source")
        result.append({**package, "source": str(path)} if isinstance(package, dict) else str(path))
    return result


def apply_routing(defaults: dict, router: dict, subagents: dict, settings: dict, session: dict) -> None:
    """The router owns each chain. Only children loading the extension can use virtual models."""
    explicit = router.get("profiles", {})
    available = set(explicit)
    if router.get("auto"):
        available.update(doctor.AUTO_TIERS)
    require(available, "router requires a profile")
    defaults["modelResolution"]["routerTiers"] = True
    title = defaults.pop("titleTier")
    if title in available:
        session["titles"]["model"] = "router/" + title
    fallback = "default" if "default" in available else next(iter(explicit))
    enabled = settings.get("enabledModels") or ["router/" + fallback]
    selected = next((m[7:] for m in enabled if m.startswith("router/") and m[7:] in available), None)
    if (
        selected
        and doctor.router_first(enabled)
        and settings.setdefault("defaultProvider", "router") == "router"
        and settings.get("defaultModel") not in available
    ):
        settings["defaultModel"] = selected
    tiers = {}
    for name in defaults.pop("routedTiers"):
        if name in available:
            alias = "routed-" + name
            require(alias not in available, f"'{alias}' is reserved for routed children")
            tiers[alias] = ["router/" + name]
    roles = {
        role: tier
        for role, tier in defaults.pop("agentModels").items()
        if tier[1:] in available | tiers.keys()
    }
    roles.setdefault("*", "@" + fallback)
    subagents.update(defaults, modelTiers=tiers, agentModels=roles)


def read_web(path: Path, defaults: dict) -> dict:
    """Migrate the old managed pin before remembering native preferences."""
    current = existing(path)
    if (path.parent / STATE).exists(follow_symlinks=False):
        return current
    legacy = {key: value for key, value in defaults.items() if key != "searchRouting"}
    legacy.update(provider="duckduckgo", fetchRouting={"allowRemoteHostedProviders": True})
    if "searchRouting" not in current and all(current.get(key) == value for key, value in legacy.items()):
        del current["provider"], current["fetchRouting"]
    return current


def search_names(values: list) -> set[str]:
    """Compare selections as Web Access does, without rewriting native spellings."""
    require(names(values) and values, "invalid search provider list")
    normalized = {name.strip().lower() for name in values}
    require(len(normalized) == len(values), "duplicate search provider")
    return normalized


def web_search(current: dict, defaults: dict, overrides: dict) -> dict:
    """Preserve user routing and enforce local provider limits before activation."""
    web = merge(current, defaults)
    if "searchRouting" in current:
        web["searchRouting"] = merge(defaults["searchRouting"], current["searchRouting"])
    web = merge(web, overrides)
    limits = web.get("webSearch", {})
    allowed = search_names(limits["allowedProviders"]) if "allowedProviders" in limits else None
    if allowed and "searchRouting" not in overrides and web["searchRouting"] == defaults["searchRouting"]:
        web.pop("searchRouting")
    selected = set()
    for key in ("provider", "searchProvider"):
        value = web.get(key, "auto")
        if isinstance(value, str):
            if value.strip().lower() in ("auto", "all"):
                continue
            selected.update(search_names([value]))
        else:
            selected.update(search_names(value))
    if "searchRouting" in web:
        route = web["searchRouting"]
        selected.update(search_names(route["providers"]))
        require(names(route["fallbackOn"]) and route["fallbackOn"], "invalid search fallback list")
    require(allowed is None or selected <= allowed, "search uses a disabled provider")
    return web


def migrate_router(native_router: dict, settings: dict) -> dict:
    """Retire the generated tiers, retaining custom routes and provider declarations."""
    profiles = native_router.get("profiles", {})
    if "auto" in native_router or not RETIRED_PROFILES.keys() <= profiles.keys():
        return native_router
    kept = {key: value for key, value in profiles.items() if RETIRED_PROFILES.get(key) != fingerprint(value)}
    if len(kept) == len(profiles):
        return native_router
    if fingerprint(settings.get("enabledModels", [])) == RETIRED_SCOPE:
        del settings["enabledModels"]
    native_router["auto"] = True
    if kept:
        native_router["profiles"] = kept
    else:
        del native_router["profiles"]
    return native_router


def custom_values(current: dict, defaults: dict) -> dict:
    """Keep only native preferences that differ from generated defaults."""
    result = {}
    for key, value in current.items():
        if isinstance(value, dict) and isinstance(defaults.get(key), dict):
            if extra := custom_values(value, defaults[key]):
                result[key] = extra
        elif key not in defaults or defaults[key] != value:
            result[key] = value
    return result


def read_compact_tools(agent: Path) -> dict:
    """Read canonical or legacy compact-tools preferences without following symlinks.

    Parameters:
        agent (Path): Global Pi agent directory.

    Returns:
        dict: Parsed compact-tools configuration object, or an empty dict when absent.
    """
    canonical = agent / "pi-compact-tools.json"
    if canonical.exists(follow_symlinks=False):
        return existing(canonical)
    return existing(agent / LEGACY_COMPACT_TOOLS)


def migrate_preferences(agent: Path, settings: dict, defaults: dict) -> None:
    """Import personal overrides once. Explicit global choices take precedence."""
    sub = existing(agent / "subagents.json")
    base = defaults["subagents"]
    virtual = {tier: [f"router/{tier}"] for tier in RETIRED_PROFILES}
    if sub.pop("strictAgentFiles", False) or sub.get("modelTiers") == virtual:
        # The retired generator bound restricted roles to virtual models.
        personal = defaults["personal"]
        base = base | {
            "modelTiers": virtual,
            "agentModels": personal["agentModels"] | {"code-reviewer": "@review", "debugger": "@deep"},
            "modelResolution": personal["modelResolution"],
        }
    # Only import preset-owned settings. Dialog pins and provider data stay native.
    tools = existing(agent / "deferred-tools.json")
    deferred_base = defaults["deferredTools"]
    flags = {key: tools[key] for key in deferred_base if key in tools and key not in PINS}
    retired_deferred = {
        key: ("session" if key == "promotionLifetime" else value)
        for key, value in deferred_base.items()
        if key not in PINS
    }
    if flags == retired_deferred:
        flags.pop("promotionLifetime", None)
    web = existing(agent / "web-search.json")
    choices = {key: web[key] for key in defaults["webSearch"] if key in web and key != "searchRouting"}
    plan_path = agent / "pi-plan-mode.json"
    if not plan_path.exists(follow_symlinks=False):
        plan_path = agent / "plan-mode.json"
    plan = existing(plan_path)
    for field in PLAN_ACCESS:
        plan.pop(field, None)
    for key, current, generated in (
        ("planMode", plan, defaults["planMode"]),
        ("subagents", sub, base),
        ("deferredTools", flags, defaults["deferredTools"]),
        ("webSearch", choices, defaults["webSearch"]),
        ("sessionKit", existing(agent / "pi-session-kit.json"), defaults["sessionKit"]),
        ("compactTools", read_compact_tools(agent), defaults["compactTools"]),
    ):
        if extra := custom_values(current, generated):
            options = settings.setdefault("piHarness", {})
            combine = merge_subagents if key == "subagents" else merge
            options[key] = combine(extra, options.get(key, {}))


def router_settings(seed: dict, override: dict) -> dict:
    """Replace a profile map as a unit. Preserve provider limits while automatic routing is active."""
    if "profiles" in override:
        keep = {"providers"}
        if override.get("auto", not override["profiles"]):
            keep.add("providerOrder")
        return {key: value for key, value in seed.items() if key in keep} | override
    result = merge(seed, override)
    if "providerOrder" in override:
        result["auto"] = override.get("auto", True)
    elif override.get("auto") is False:
        result.pop("providerOrder", None)
    return result


def migrate_routes(agent: Path, settings: dict, packages: list) -> None:
    """Retire the old pinned routes while keeping personal choices across profile switches."""
    native_router = migrate_router(existing(agent / "subscription-router.json"), settings)
    options = settings.get("piHarness", {})
    if "router" in options:
        override = options["router"]
        if native_router and isinstance(override, dict):
            options["router"] = router_settings(native_router, override)
        return
    for item in packages:
        entry = item if isinstance(item, dict) else {"source": item}
        source = entry["source"].rstrip("/")
        npm = "npm:@nredd/pi-subscription-router"
        if source.endswith("/packages/subscription-router") or source == npm or source.startswith(npm + "@"):
            manifest = document(Path("packages/subscription-router/package.json"))
            entries = {p.removeprefix("./") for p in manifest["pi"]["extensions"]}
            if not doctor.enabled_by_filters(Path(source).expanduser(), entries, entry):
                settings.setdefault("piHarness", {})["router"] = False
                return
    if native_router and native_router != {"auto": True}:
        settings.setdefault("piHarness", {})["router"] = native_router


def disable_router(settings: dict) -> None:
    """Drop virtual selections only when the user removes routing."""
    if settings.get("defaultProvider") == "router":
        del settings["defaultProvider"]
        settings.pop("defaultModel", None)
    if settings.get("enabledModels"):
        physical = [name for name in settings.pop("enabledModels") if not name.startswith("router/")]
        if physical:
            settings["enabledModels"] = physical


def migrate_settings(choices: dict, previous: dict, state: dict) -> None:
    """Apply one-time top-level setting migrations and record them in state.

    Parameters:
        choices (dict): Mutable personal settings dictionary.
        previous (dict): Previously persisted `.pi-harness-state.json` mapping.
        state (dict): Next `.pi-harness-state.json` mapping being built.

    Raises:
        Finding: The persisted `migrations` list is not a list of nonempty strings.
    """
    applied = previous.get("migrations", [])
    require(names(applied), "invalid migrations list")
    migrations = list(dict.fromkeys(applied))
    for key, retired in RETIRED_SETTINGS.items():
        if key not in migrations:
            if choices.get(key) is retired:
                choices.pop(key)
            migrations.append(key)
    state["migrations"] = migrations


def preferences(
    agent: Path, enterprise: Path | None, policy: dict, previous: dict, state: dict, *, defaults: dict
) -> dict:
    """Only the active profile belongs in global settings. Park personal preferences during work."""
    live = existing(agent / "settings.json")
    shared = {key: live[key] for key in ("lastChangelogVersion", "extensionChangelogVersions") if key in live}
    saved = previous.get("personal", live)
    excluded = {"packages", "fullscreen", "enableInstallTelemetry", *shared}
    choices = {key: value for key, value in saved.items() if key not in excluded}
    # Checkout package paths predate this writer. Only its private state proves a prior apply.
    first = not (agent / STATE).exists(follow_symlinks=False)
    if first:
        keys = {"defaultProvider", "defaultModel", "enabledModels"}
        selection = {key: value for key, value in policy.items() if key in keys}
        current = {key: value for key, value in choices.items() if key in keys}
        packages = live.get("packages", [])
        if enterprise and selection and selection == current:
            # Only discard fields provisioned by the active manifest. A provider alone
            # cannot identify a prior work profile with a different model or scope.
            choices = {
                key: value for key, value in choices.items() if key not in policy or value != policy[key]
            }
            packages = []  # A work installation can disable the personal router.
        else:
            migrate_preferences(agent, choices, defaults)
        migrate_routes(agent, choices, packages)
    migrate_settings(choices, previous, state)
    seed = first or previous.get("firstPersonal")
    if enterprise:
        state["personal"] = choices
        if seed:
            state["firstPersonal"] = True
        return policy | shared
    if seed:
        initial = policy.get("piHarness", {})
        preferred = choices.get("piHarness", {})
        choices = merge(policy, choices)
        for key, combine in (("router", router_settings), ("subagents", merge_subagents)):
            if isinstance(initial.get(key), dict) and isinstance(preferred.get(key), dict):
                choices["piHarness"][key] = combine(initial[key], preferred[key])
    return shared | choices


def _restore_managed_wsl_host(current: dict, previous: dict) -> bool:
    """Restore the pre-existing ``wsl_host`` entry only when current matches our managed descriptor."""
    record = previous.get("wslHost")
    if not isinstance(record, dict) or current.get("wsl_host") != record.get("managed"):
        return False
    prior = record.get("prior")
    if prior is None:
        current.pop("wsl_host", None)
    else:
        current["wsl_host"] = prior
    return True


def _unmanaged_wsl_state(ext_dir: Path, cu_path: Path, computer_use: bool | None) -> tuple[bool, dict | None]:
    """Resolve computer-use enablement when neither ``--wsl-host`` nor prior managed state exists."""
    if not ext_dir.exists(follow_symlinks=False):
        return (computer_use is True), None
    if ext_dir.is_symlink():
        require(computer_use is not True, "refusing a linked extensions directory")
        return False, None
    require(ext_dir.is_dir(), "refusing a non-directory extensions path")
    if not cu_path.exists(follow_symlinks=False):
        return (computer_use is True), None
    raw_host = existing(cu_path).get("wsl_host")
    active_wsl = isinstance(raw_host, dict) and raw_host.get("enabled") is True
    return (computer_use is not False and (computer_use is True or active_wsl)), None


def wsl_computer_use_state(
    agent: Path,
    previous: dict,
    state: dict,
    descriptor: dict | None,
    *,
    computer_use: bool | None,
    park: bool = False,
) -> tuple[bool, dict | None]:
    """Compute whether computer-use is enabled and any ``extensions/pi-computer-use.json`` update."""
    ext_dir = agent / "extensions"
    cu_path = ext_dir / "pi-computer-use.json"
    if descriptor is None and not isinstance(previous.get("wslHost"), dict):
        return _unmanaged_wsl_state(ext_dir, cu_path, computer_use)
    require(not ext_dir.is_symlink(), "refusing a linked extensions directory")
    if ext_dir.exists(follow_symlinks=False):
        require(ext_dir.is_dir(), "refusing a non-directory extensions path")
    current = existing(cu_path)
    if computer_use is False:
        restored = _restore_managed_wsl_host(current, previous)
        if park:
            prev_wsl = previous["wslHost"]
            keep_parked = prev_wsl.get("parked") and (current.get("wsl_host") == prev_wsl.get("prior"))
            if restored or keep_parked:
                state["wslHost"] = {**prev_wsl, "parked": True}
        return False, (current if restored else None)
    if descriptor is not None:
        _restore_managed_wsl_host(current, previous)
        state["wslHost"] = {"prior": current.get("wsl_host"), "managed": descriptor}
        current["wsl_host"] = descriptor
        return True, current
    if previous["wslHost"].get("parked") and current.get("wsl_host") == previous["wslHost"].get("prior"):
        parked = previous["wslHost"]["managed"]
        state["wslHost"] = {"prior": previous["wslHost"].get("prior"), "managed": parked}
        current["wsl_host"] = parked
        return True, current
    raw_host = current.get("wsl_host")
    active_wsl = isinstance(raw_host, dict) and raw_host.get("enabled") is True
    if active_wsl and raw_host == previous["wslHost"].get("managed"):
        state["wslHost"] = {"prior": previous["wslHost"].get("prior"), "managed": raw_host}
    return (computer_use is True or active_wsl), None


def _resolve_wsl_computer_use(
    agent: Path,
    options: dict,
    previous: dict,
    state: dict,
    *,
    enterprise: Path | None,
    wsl_host: dict | None,
) -> tuple[bool, dict | None]:
    """Validate `piHarness.computerUse` and compute `wsl_host` state/config updates."""
    computer_use = options.get("computerUse")
    require(computer_use is None or isinstance(computer_use, bool), "invalid computerUse preference")
    park_wsl = bool(enterprise and computer_use is None and wsl_host is None)
    effective_cu = False if park_wsl else computer_use
    return wsl_computer_use_state(agent, previous, state, wsl_host, computer_use=effective_cu, park=park_wsl)


def render(
    agent: Path, access: dict, enterprise: Path | None, *, wsl_host: dict | None = None
) -> tuple[dict, list, list]:
    """Build one profile without reading project settings or executing provider fields.

    Parameters:
        agent (Path): Global Pi agent directory.
        access (dict): Device-specific Plan grants.
        enterprise (Path | None): Active work manifest, absent for personal installs.
        wsl_host (dict | None): Optional verified WSL2 Windows host helper descriptor.

    Returns:
        tuple[dict, list, list]: File contents, checkout package specs and local extras.
    """
    require(access.keys() <= PLAN_ACCESS, "expected only Plan access rules")
    defaults = document(PRESET)
    manifest = enterprise or agent / "personal.local.json"
    overlay = doctor.profile(manifest) if manifest.exists(follow_symlinks=False) else {}
    policy = overlay.get("settings", {})
    extras = policy.pop("packages", [])
    previous = existing(agent / STATE)
    state: dict = {}
    files: dict = {}
    specs = defaults["packages"]
    settings = merge(
        defaults["settings"], preferences(agent, enterprise, policy, previous, state, defaults=defaults)
    )
    require(names(settings.get("enabledModels", [])), "invalid enabledModels list")
    options = settings.get("piHarness", {})
    enable_cu, cu_file = _resolve_wsl_computer_use(
        agent, options, previous, state, enterprise=enterprise, wsl_host=wsl_host
    )
    if enable_cu:
        specs = [
            "computer-use" if isinstance(spec, dict) and spec.get("source") == "computer-use" else spec
            for spec in specs
        ]
    if cu_file is not None:
        files["extensions/pi-computer-use.json"] = cu_file
    subagents = defaults["subagents"]
    router = options.get("router", {})
    if enterprise or router is False:
        specs = [spec for spec in specs if spec != "subscription-router"]
        if not enterprise:
            disable_router(settings)
    else:
        personal = defaults["personal"]
        automatic = personal.pop("router")
        if router.get("profiles", {}) == {}:
            router = automatic | router
        files["subscription-router.json"] = router
        apply_routing(personal, router, subagents, settings, defaults["sessionKit"])
    files["subagents.json"] = merge_subagents(subagents, options.get("subagents", {}))
    files["deferred-tools.json"] = deferred(
        native("deferredTools", existing(agent / "deferred-tools.json"), previous, state, options),
        defaults["deferredTools"],
        options.get("deferredTools", {}),
    )
    # `/deferred pins` and `unpin` need to tell the preset's pins and guards from the user's.
    shipped = defaults["deferredTools"]
    files["deferred-tools.preset.json"] = {
        "alwaysActive": shipped["alwaysActive"],
        "neverDefer": shipped["neverDefer"] + shipped["alwaysActive"],
    }
    files["web-search.json"] = web_search(
        native(
            "webSearch", read_web(agent / "web-search.json", defaults["webSearch"]), previous, state, options
        ),
        defaults["webSearch"],
        options.get("webSearch", {}),
    )
    files["pi-plan-mode.json"] = merge(merge(defaults["planMode"], access), options.get("planMode", {}))
    files["pi-session-kit.json"] = merge(defaults["sessionKit"], options.get("sessionKit", {}))
    files["pi-compact-tools.json"] = merge(defaults["compactTools"], options.get("compactTools", {}))
    files["keybindings.json"] = keybindings(existing(agent / "keybindings.json"), defaults["keybindings"])
    titles = files["pi-session-kit.json"]["titles"]
    # Unconfigured Session Kit titles try personal providers, even outside the work model scope.
    if enterprise and not isinstance(titles.get("model"), str):
        titles["enabled"] = False
    additions = overlay.get("models", {}).get("providers", {})
    if additions or previous.get("providers"):
        files["models.json"] = providers(existing(agent / "models.json"), additions, previous, state)
    files[STATE] = state
    files["settings.json"] = settings
    return files, specs, extras


def refresh_usage_exporter(root: Path) -> None:
    """Ask the activated checkout's exporter to refresh its installed copy.

    Parameters:
        root (Path): Root of the activated checkout.
    """
    artifact = root / "packages/session-kit/dist/pi-stats-export.mjs"
    try:
        subprocess.run(["node", str(artifact), "schedule", "refresh"], check=True, capture_output=True)
    except (OSError, subprocess.CalledProcessError) as error:
        LOGGER.warning(f"Usage exporter update failed: {error}")


@contextlib.contextmanager
def deferred_lock(agent: Path) -> Generator[None]:
    """Hold the lock the deferred context engine writes `deferred-tools.json` under.

    Parameters:
        agent (Path): Global Pi agent directory.

    Raises:
        Finding: Another writer holds the lock.
    """
    lock = agent / "deferred-tools.json.lock"
    try:
        lock.open("x").close()
    except FileExistsError as error:
        raise Finding(f"settings are being written, retry or remove a stale '{lock}': {error}") from error
    try:
        yield
    finally:
        lock.unlink()


def configure(agent: Path, access: dict, link: str, *, wsl_host: dict | None = None) -> None:
    """Validate the candidate before replacing files on the same volume.

    Parameters:
        agent (Path): Destination of the active profile.
        access (dict): Device-specific Plan grants.
        link (str): Stable path Pi will use to load the checkout.
        wsl_host (dict | None): Optional verified WSL2 Windows host helper descriptor.

    Raises:
        Finding: The requested profile conflicts with the installation or changed during validation.
        OSError: A file operation failed. Restore prior files after a failed replacement.
    """
    require(not agent.is_symlink(), "refusing a linked agent directory")
    manifest = agent / "enterprise.local.json"
    before = {path: path.lstat().st_mtime_ns for path in agent.glob("*.json")}
    ext_dir = agent / "extensions"
    if ext_dir.exists(follow_symlinks=False):
        before[ext_dir] = ext_dir.lstat().st_mtime_ns
    cu_path = ext_dir / "pi-computer-use.json"
    if not ext_dir.is_symlink() and cu_path.exists(follow_symlinks=False):
        before[cu_path] = cu_path.lstat().st_mtime_ns
    enterprise = manifest if manifest in before else None
    files, specs, extras = render(agent, access, enterprise, wsl_host=wsl_host)
    agent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=agent) as directory:
        stage = Path(directory)
        cfg = files["settings.json"]
        cfg["packages"] = packages(specs, str(Path.cwd()), staged_extras(extras, link, agent))
        for name, data in files.items():
            existing(agent / name)  # Reject malformed or linked targets before replacing any files.
            staged = stage / name
            staged.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            staged.write_text(json.dumps(data, indent=2, allow_nan=False) + "\n")
            staged.chmod(0o600)
        if (
            "extensions/pi-computer-use.json" not in files
            and not ext_dir.is_symlink()
            and cu_path.exists(follow_symlinks=False)
        ):
            staged_cu = stage / "extensions/pi-computer-use.json"
            staged_cu.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            staged_cu.write_text(json.dumps(existing(cu_path), indent=2, allow_nan=False) + "\n")
            staged_cu.chmod(0o600)
        checks = doctor.run_doctor(
            stage, overlay=enterprise, strict="subscription-router.json" in files, env={}
        )
        for check in checks:
            require(check.status != "fail", f"Check '{check.name}' failed")
        verify(Path.cwd(), stage)
        cfg["packages"] = packages(specs, link, extras)
        (stage / "settings.json").write_text(json.dumps(cfg, indent=2, allow_nan=False) + "\n")
        for name in files:
            # Plan enforces a smaller document limit in packages/plan-mode/src/settings.ts.
            limit = 64 * 1024 if name == "pi-plan-mode.json" else doctor.LIMIT
            require((stage / name).stat().st_size <= limit, "generated file exceeds the read limit")
        watched = files.keys() | {"enterprise.local.json", "personal.local.json"}
        if "extensions/pi-computer-use.json" in files or ext_dir in before:
            watched.add("extensions")
        if "extensions/pi-computer-use.json" in files or (ext_dir in before and not ext_dir.is_symlink()):
            watched.add("extensions/pi-computer-use.json")
        if agent / STATE not in before:
            watched.add("subscription-router.json")
            if agent / "pi-plan-mode.json" not in before:
                watched.add("plan-mode.json")
        with deferred_lock(agent):
            for name in watched:
                path = agent / name
                now = path.lstat().st_mtime_ns if path.exists(follow_symlinks=False) else None
                require(before.get(path) == now, "settings changed during validation, retry")
            replace_files(agent, stage, files)
    refresh_usage_exporter(Path.cwd())


def replace_files(agent: Path, stage: Path, files: dict) -> None:
    """Keep the original inodes until the last replacement succeeds."""
    for name in files:
        require(not (agent / name).parent.is_symlink(), "refusing a linked configuration directory")
    original = stage / "original"
    original.mkdir()
    changed = []
    try:
        for name in files:
            path = agent / name
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if path.exists():
                if path.read_bytes() == (stage / name).read_bytes() and not path.stat().st_mode & 0o077:
                    continue
                (original / name).parent.mkdir(parents=True, exist_ok=True)
                os.link(path, original / name)
            (stage / name).replace(path)
            changed.append(name)
    except OSError:
        for name in changed:
            if (original / name).exists():
                (original / name).replace(agent / name)
            else:
                (agent / name).unlink()
        raise


def _run_install(args: argparse.Namespace) -> int:
    """Run the `install` subcommand and print the staged checkout location.

    Parameters:
        args (argparse.Namespace): Parsed CLI arguments for `install`.

    Returns:
        int: Process exit code (`0` on success, `1` on failure).
    """
    try:
        result = install(args.prefix.expanduser().absolute())
    except (OSError, ValueError, KeyError, tarfile.TarError, subprocess.CalledProcessError) as error:
        print(f"pi-harness installation failed: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result) if args.json else result["root"])
    return 0


def _run_configure(args: argparse.Namespace) -> int:
    """Run the `configure` subcommand without logging private input values.

    Parameters:
        args (argparse.Namespace): Parsed CLI arguments for `configure`.

    Returns:
        int: Process exit code (`0` on success, `1` on failure).
    """
    try:
        wsl_host = doctor.verify_wsl_descriptor(args.wsl_host.expanduser()) if args.wsl_host else None
        configure(
            args.agent_dir.expanduser(),
            document(args.plan_access) if args.plan_access else {},
            args.link,
            wsl_host=wsl_host,
        )
    except Finding as error:
        LOGGER.error(f"Pi configuration: {error}")
        return 1
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        AttributeError,
        RuntimeError,
        subprocess.CalledProcessError,
    ):
        LOGGER.error("Pi configuration: invalid input or installation")
        return 1
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    """Build a committed checkout or apply its offline Pi configuration.

    Parameters:
        argv (Sequence[str] | None): Optional CLI arguments; defaults to `sys.argv[1:]`.

    Returns:
        int: Process exit code (`0` on success, `1` on failure).
    """
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)

    install_parser = subparsers.add_parser("install", help="build the current Git commit in a new directory")
    install_parser.add_argument("--prefix", required=True, type=Path, help="new installation directory")
    install_parser.add_argument(
        "--json", action="store_true", help="print the revision, root, CLI and extension paths"
    )
    install_parser.set_defaults(handler=_run_install)

    configure_parser = subparsers.add_parser(
        "configure", help="apply packages/preset/settings/defaults.json to an explicit Pi agent directory"
    )
    configure_parser.add_argument("--agent-dir", required=True, type=Path)
    configure_parser.add_argument(
        "--plan-access", type=Path, help="optional trusted directories and safe subcommands"
    )
    configure_parser.add_argument(
        "--wsl-host", type=Path, help="optional pinned WSL2 Windows host helper descriptor"
    )
    configure_parser.add_argument(
        "--link", default=str(Path.cwd()), help="stable checkout path for Pi package sources"
    )
    configure_parser.set_defaults(handler=_run_configure)

    args = parser.parse_args(argv)
    return args.handler(args)


if __name__ == "__main__":
    raise SystemExit(main())
