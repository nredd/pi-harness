"""Apply the checkout preset to an explicit Pi agent directory, offline."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path
from tempfile import TemporaryDirectory

from scripts import doctor, installer
from scripts.doctor import Finding, document, require

PRESET = Path("packages/preset/settings/defaults.json")
STATE = ".pi-harness-state.json"
PINS = ("alwaysActive", "neverDefer", "activeSkills")


def merge(base: dict, extra: dict) -> dict:
    """Overlay objects recursively. Explicit lists replace defaults."""
    result = base.copy()
    for key, value in extra.items():
        if isinstance(result.get(key), dict) and isinstance(value, dict):
            result[key] = merge(result[key], value)
        else:
            result[key] = value
    return result


def existing(path: Path) -> dict:
    require(not path.is_symlink(), "refusing a linked configuration file")
    return document(path) if path.exists() else {}


def providers(current: dict, additions: dict) -> dict:
    """Update models by id, retaining private fields, existing prices and order."""
    catalog = current.setdefault("providers", {})
    for name, entry in additions.items():
        previous = catalog.get(name, {})
        updated = merge(previous, entry)
        if "models" in entry:
            models = {model["id"]: model for model in previous.get("models", [])}
            require(len(models) == len(previous.get("models", [])), "duplicate local model ID")
            for model in entry["models"]:
                key = model["id"]
                models[key] = merge(models.get(key, {}), model)
            updated["models"] = list(models.values())
        catalog[name] = updated
    return current


def native(section: str, current: dict, previous: dict, state: dict, options: dict) -> dict:
    """Undo only the previous profile's overrides. Keep pins added in a native dialog."""
    for key, original in previous.get(section, {}).items():
        if key in PINS:
            current[key] = [item for item in current.get(key, []) if item not in original]
        elif original is None:
            current.pop(key, None)
        else:
            current[key] = original
    overrides = options.get(section, {})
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
        values = [*current.get(key, []), *defaults[key], *options.get(key, [])]
        if key == "neverDefer":
            values.extend(defaults["alwaysActive"])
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


def apply_routing(defaults: dict, router: dict, subagents: dict, settings: dict) -> None:
    """Read each chain once. Only children loading the router can use virtual tiers."""
    tiers = {
        name: [step["model"] for step in profile["chain"]]
        for name, profile in router.get("profiles", {}).items()
    }
    available = set(tiers)
    if router.get("auto"):
        available.update(doctor.AUTO_TIERS)
        defaults["modelResolution"]["routerTiers"] = True
    require(available, "router requires a profile")
    fallback = "default" if "default" in available else next(iter(tiers))
    enabled = settings.get("enabledModels", ["router/" + fallback])
    selected = next((m[7:] for m in enabled if m.startswith("router/") and m[7:] in available), None)
    if (
        selected
        and settings.setdefault("defaultProvider", "router") == "router"
        and settings.get("defaultModel") not in available
    ):
        settings["defaultModel"] = selected
    for name in defaults.pop("routedTiers"):
        if name in available:
            alias = "routed-" + name
            require(alias not in available, f"{alias} is reserved for routed children")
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
    legacy = {key: value for key, value in defaults.items() if key != "searchRouting"}
    legacy.update(provider="duckduckgo", fetchRouting={"allowRemoteHostedProviders": True})
    if "searchRouting" not in current and all(current.get(key) == value for key, value in legacy.items()):
        del current["provider"], current["fetchRouting"]
    return current


def web_search(current: dict, defaults: dict, overrides: dict) -> dict:
    web = merge(merge(current, defaults), overrides)
    if "searchRouting" in current and "searchRouting" not in overrides:
        web["searchRouting"] = current["searchRouting"]
    allowed = web.get("webSearch", {}).get("allowedProviders")
    if allowed is not None:
        require(isinstance(allowed, list) and allowed, "invalid search provider allowlist")
        if "searchRouting" not in overrides and web["searchRouting"] == defaults["searchRouting"]:
            web.pop("searchRouting")
        for selected in (
            web.get("provider", "auto"),
            web.get("searchProvider", "auto"),
            web.get("searchRouting", {}).get("providers", []),
        ):
            if selected in ("auto", "all"):
                continue
            providers = [selected] if isinstance(selected, str) else selected
            require(set(providers) <= set(allowed), "search uses a disabled provider")
    return web


def migrate_preferences(agent: Path, settings: dict, packages: list) -> None:
    """Keep personal overrides. Retire the five old pinned routes and their generated scope."""
    plan = existing(agent / "pi-plan-mode.json")
    for key in (
        "toggleShortcut",
        "thinkingLevel",
        "planModel",
        "defaultImplementationModel",
        "defaultImplementationThinkingLevel",
        "defaultPlanExportPath",
    ):
        if key in plan:
            settings.setdefault("piHarness", {}).setdefault("planMode", {}).setdefault(key, plan[key])
    native_router = existing(agent / "subscription-router.json")
    profiles = native_router.get("profiles", {})
    if (
        set(native_router) == {"profiles"}
        and set(profiles) == set(doctor.AUTO_TIERS)
        and all(
            profile
            == {
                "name": f"Router {name}",
                "strategy": "ordered" if name == "cheap" else "balanced",
                "exhaustionPolicy": "wait",
                "chain": profile["chain"],
            }
            and [step["model"].split("/")[0] for step in profile["chain"] if set(step) == {"model"}]
            == ["anthropic", "openai-codex"]
            and len(profile["chain"]) == 2
            for name, profile in profiles.items()
        )
    ):
        generated = {f"router/{name}" for name in profiles}
        generated.update(step["model"] for profile in profiles.values() for step in profile["chain"])
        if set(settings.get("enabledModels", [])) == generated:
            del settings["enabledModels"]
        native_router = {}
    if "router" in settings.get("piHarness", {}):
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
    if "enabledModels" in settings:
        settings["enabledModels"] = [
            name for name in settings["enabledModels"] if not name.startswith("router/")
        ]


def preferences(agent: Path, enterprise: Path | None, policy: dict, previous: dict, state: dict) -> dict:
    """Only the active profile belongs in global settings. Park personal preferences during work."""
    live = existing(agent / "settings.json")
    shared = {key: live[key] for key in ("lastChangelogVersion", "extensionChangelogVersions") if key in live}
    saved = previous.get("personal", live)
    excluded = {"packages", "fullscreen", "enableInstallTelemetry", *shared}
    choices = {key: value for key, value in saved.items() if key not in excluded}
    # Checkout package paths predate this writer. Only its private state proves a prior apply.
    first = not (agent / STATE).exists(follow_symlinks=False)
    if first:
        selection = {
            key: policy[key] for key in ("defaultProvider", "defaultModel", "enabledModels") if key in policy
        }
        if enterprise and selection and all(choices.get(k) == v for k, v in selection.items()):
            choices = {}  # A pre-provisioned work profile has no personal preferences to restore.
        else:
            migrate_preferences(agent, choices, live.get("packages", []))
    seed = first or previous.get("firstPersonal")
    if enterprise:
        state["personal"] = choices
        if seed:
            state["firstPersonal"] = True
        return policy | shared
    if seed:
        choices = merge(policy, choices)
    return shared | choices


def render(agent: Path, access: dict, enterprise: Path | None) -> tuple[dict, list, list]:
    """Build a complete profile without reading any project files or executing provider fields."""
    require(access.keys() <= {"safeSubcommands", "trustedDirectories"}, "expected only Plan access rules")
    defaults = document(PRESET)
    manifest = enterprise or agent / "personal.local.json"
    overlay = doctor.profile(manifest) if manifest.exists(follow_symlinks=False) else {}
    policy = overlay.get("settings", {})
    extras = policy.pop("packages", [])
    previous = existing(agent / STATE)
    state: dict = {}
    files: dict = {}
    specs = defaults["packages"]
    settings = merge(defaults["settings"], preferences(agent, enterprise, policy, previous, state))
    options = settings.get("piHarness", {})
    subagents = defaults["subagents"]
    router = options.get("router", {})
    if enterprise or router is False:
        specs = [spec for spec in specs if spec != "subscription-router"]
        if not enterprise:
            disable_router(settings)
    else:
        personal = defaults["personal"]
        automatic = personal.pop("router")
        if "profiles" not in router:
            router = automatic | router
        files["subscription-router.json"] = router
        apply_routing(personal, router, subagents, settings)
    files["subagents.json"] = merge(subagents, options.get("subagents", {}))
    files["deferred-tools.json"] = deferred(
        native("deferredTools", existing(agent / "deferred-tools.json"), previous, state, options),
        defaults["deferredTools"],
        options.get("deferredTools", {}),
    )
    files["web-search.json"] = web_search(
        native(
            "webSearch", read_web(agent / "web-search.json", defaults["webSearch"]), previous, state, options
        ),
        defaults["webSearch"],
        options.get("webSearch", {}),
    )
    files["pi-plan-mode.json"] = merge(merge(defaults["planMode"], access), options.get("planMode", {}))
    files["pi-session-kit.json"] = merge(defaults["sessionKit"], options.get("sessionKit", {}))
    additions = overlay.get("models", {}).get("providers", {})
    if additions:
        files["models.json"] = providers(existing(agent / "models.json"), additions)
    files[STATE] = state
    files["settings.json"] = settings
    return files, specs, extras


def configure(agent: Path, access: dict, link: str) -> None:
    """Check the candidate before changing any file. Replace changed files on the same volume."""
    require(not agent.is_symlink(), "refusing a linked agent directory")
    manifest = agent / "enterprise.local.json"
    enterprise = manifest if manifest.exists(follow_symlinks=False) else None
    before = {path: path.lstat().st_mtime_ns for path in agent.glob("*.json")}
    files, specs, extras = render(agent, access, enterprise)
    agent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with TemporaryDirectory(dir=agent) as directory:
        stage = Path(directory)
        cfg = files["settings.json"]
        cfg["packages"] = packages(specs, str(Path.cwd()), staged_extras(extras, link, agent))
        for name, data in files.items():
            existing(agent / name)  # Reject malformed or linked targets before replacing any files.
            (stage / name).write_text(json.dumps(data, indent=2) + "\n")
            (stage / name).chmod(0o600)
        checks = doctor.run_doctor(
            stage, overlay=enterprise, strict="subscription-router.json" in files, env={}
        )
        for check in checks:
            require(check.status != "fail", f"{check.name} failed")
        installer.verify(Path.cwd(), stage)
        cfg["packages"] = packages(specs, link, extras)
        (stage / "settings.json").write_text(json.dumps(cfg, indent=2) + "\n")
        for name in files:
            path = agent / name
            now = path.lstat().st_mtime_ns if path.exists(follow_symlinks=False) else None
            require(before.get(path) == now, "settings changed during validation, retry")
        replace_files(agent, stage, files)


def replace_files(agent: Path, stage: Path, files: dict) -> None:
    """Keep the original inodes until the last replacement succeeds."""
    original = stage / "original"
    original.mkdir()
    changed = []
    try:
        for name in files:
            path = agent / name
            if path.exists():
                if path.read_bytes() == (stage / name).read_bytes() and not path.stat().st_mode & 0o077:
                    continue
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


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--agent-dir", required=True, type=Path)
    parser.add_argument("--plan-access", type=Path, help="optional trusted directories and safe subcommands")
    parser.add_argument("--link", default=str(Path.cwd()), help="stable checkout path for Pi package sources")
    args = parser.parse_args(argv)
    try:
        configure(
            args.agent_dir.expanduser(), document(args.plan_access) if args.plan_access else {}, args.link
        )
    except Finding as error:
        print(f"Pi configuration: {error}", file=sys.stderr)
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
        print("Pi configuration: invalid input or installation", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
