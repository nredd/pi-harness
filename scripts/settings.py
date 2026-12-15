"""Apply the checkout preset to an explicit Pi agent directory, offline."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path
from tempfile import TemporaryDirectory

from scripts import doctor, installer
from scripts.doctor import Finding, document, require

PRESET = Path("packages/preset/settings/defaults.json")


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
            for model in entry["models"]:
                key = model["id"]
                models[key] = merge(models.get(key, {}), model)
            updated["models"] = list(models.values())
        catalog[name] = updated
    return current


def deferred(current: dict, defaults: dict, options: dict) -> dict:
    """Keep dialog pins and unrelated state. A memory block wins over a pin in the engine."""
    result = merge(current, merge(defaults, options))
    for key in ("alwaysActive", "neverDefer", "activeSkills"):
        values = [*current.get(key, []), *defaults[key], *options.get(key, [])]
        if key == "neverDefer":
            values.extend(defaults["alwaysActive"])
        result[key] = list(dict.fromkeys(values))
    if "blockedTools" in result:
        result["blockedTools"] = [t for t in result["blockedTools"] if t not in doctor.MEMORY]
    if "blockedPrefixes" in result:
        result["blockedPrefixes"] = [
            p for p in result["blockedPrefixes"] if not p or not any(t.startswith(p) for t in doctor.MEMORY)
        ]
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


def check_extras(extras: list, root: str, agent: Path) -> None:
    require(isinstance(extras, list), "invalid extra packages")
    for package in extras:
        source = package["source"] if isinstance(package, dict) else package
        require(isinstance(source, str) and source, "invalid package source")
        if source.startswith(("npm:", "git:", "https://", "ssh:")):
            require(not source.startswith(doctor.RETIRED), "cannot replace a checkout package")
            continue
        path = doctor.local_path(source, agent)
        require(not path.is_relative_to(Path(root).expanduser().resolve()), "duplicate checkout source")


def personal(defaults: dict, router: dict, subagents: dict, settings: dict) -> None:
    """Read each chain once. Only children loading the router can use virtual tiers."""
    tiers = {
        name: [step["model"] for step in profile["chain"]] for name, profile in router["profiles"].items()
    }
    enabled = [f"router/{name}" for name in tiers]
    enabled.extend(model for members in tiers.values() for model in members)
    settings.setdefault("enabledModels", list(dict.fromkeys(enabled)))
    settings.setdefault("defaultProvider", "router")
    settings.setdefault("defaultModel", "default")
    for name in defaults.pop("routedTiers"):
        tiers["routed-" + name] = ["router/" + name]
    subagents.update(defaults, modelTiers=tiers)


def render(agent: Path, local: dict, link: str, enterprise: Path | None) -> tuple[dict, list, list]:
    """Build a complete profile without reading any project files or executing provider fields."""
    defaults = document(PRESET)
    live = existing(agent / "settings.json")
    manifest = enterprise or agent / "personal.local.json"
    overlay = doctor.profile(manifest) if manifest.exists(follow_symlinks=False) else {}
    settings = merge(defaults["settings"], local.get("settings", {}))
    for key in ("lastChangelogVersion", "extensionChangelogVersions"):
        if key in live:
            settings[key] = live[key]
    specs = defaults["packages"]
    if not enterprise:
        # On a switch do not copy the previous enterprise selection back to personal.
        refs = live.get("packages", [])
        if not refs or f"{link}/packages/subscription-router" in refs:
            for key in ("enabledModels", "defaultProvider", "defaultModel", "piHarness"):
                if key in live:
                    settings[key] = live[key]
    settings = merge(settings, overlay.get("settings", {}))
    extras = settings.pop("packages", [])
    check_extras(extras, link, agent)
    options = merge(local, settings.get("piHarness", {}))
    files: dict = {}
    subagents = defaults["subagents"]
    if not enterprise and "router" in options:
        files["subscription-router.json"] = options["router"]
        personal(defaults["personal"], options["router"], subagents, settings)
    else:
        specs = [spec for spec in specs if spec != "subscription-router"]
    files["subagents.json"] = merge(subagents, options.get("subagents", {}))
    files["deferred-tools.json"] = deferred(
        existing(agent / "deferred-tools.json"), defaults["deferredTools"], options.get("deferredTools", {})
    )
    web = existing(agent / "web-search.json")
    if web.get("provider") == "duckduckgo" and "webSearch" not in web:
        del web["provider"]
    if "allowedProviders" in web.get("webSearch", {}):
        defaults["webSearch"].pop("searchRouting")
    files["web-search.json"] = merge(merge(web, defaults["webSearch"]), options.get("webSearch", {}))
    for key, filename in (("planMode", "pi-plan-mode.json"), ("sessionKit", "pi-session-kit.json")):
        files[filename] = merge(defaults[key], options.get(key, {}))
    additions = overlay.get("models", {}).get("providers", {})
    if additions:
        files["models.json"] = providers(existing(agent / "models.json"), additions)
    files["settings.json"] = settings
    return files, specs, extras


def configure(agent: Path, local: dict, link: str) -> None:
    """Check the candidate before changing any file. Replace changed files on the same volume."""
    manifest = agent / "enterprise.local.json"
    enterprise = manifest if manifest.exists(follow_symlinks=False) else None
    files, specs, extras = render(agent, local, link, enterprise)
    agent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with TemporaryDirectory(dir=agent) as directory:
        stage = Path(directory)
        cfg = files["settings.json"]
        cfg["packages"] = packages(specs, str(Path.cwd()), extras)
        for name, data in files.items():
            existing(agent / name)  # Reject malformed or linked targets before replacing any files.
            (stage / name).write_text(json.dumps(data, indent=2) + "\n")
            (stage / name).chmod(0o600)
        checks = doctor.run_doctor(stage, overlay=enterprise, strict="subscription-router.json" in files)
        for check in checks:
            require(check.status != "fail", f"{check.name} failed")
        installer.verify(Path.cwd(), stage)
        cfg["packages"] = packages(specs, link, extras)
        (stage / "settings.json").write_text(json.dumps(cfg, indent=2) + "\n")
        for name, data in files.items():
            path = agent / name
            if not path.exists() or existing(path) != data or path.stat().st_mode & 0o077:
                (stage / name).replace(path)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--agent-dir", required=True, type=Path)
    parser.add_argument("--local", type=Path, help="optional machine policy")
    parser.add_argument("--link", default=str(Path.cwd()), help="stable checkout path for Pi package sources")
    args = parser.parse_args(argv)
    try:
        configure(args.agent_dir.expanduser(), document(args.local) if args.local else {}, args.link)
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
