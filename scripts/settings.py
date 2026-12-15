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


def native(path: Path, previous: dict, state: dict, overrides: dict) -> dict:
    """Undo only the previous profile's overrides. Keep pins added in a native dialog."""
    current = existing(path)
    for key, original in previous.get(path.name, {}).items():
        if key in PINS:
            current[key] = [item for item in current.get(key, []) if item not in original]
        elif original is None:
            current.pop(key, None)
        else:
            current[key] = original
    if overrides:
        state[path.name] = {
            key: [item for item in value if item not in current.get(key, [])]
            if key in PINS
            else current.get(key)
            for key, value in overrides.items()
        }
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


def web_search(current: dict, defaults: dict, overrides: dict) -> dict:
    """Retire the old managed pin without dropping a user's provider or local credentials."""
    legacy = {key: value for key, value in defaults.items() if key != "searchRouting"}
    legacy.update(provider="duckduckgo", fetchRouting={"allowRemoteHostedProviders": True})
    if "searchRouting" not in current and all(current.get(key) == value for key, value in legacy.items()):
        del current["provider"], current["fetchRouting"]
    web = merge(merge(current, defaults), overrides)
    allowed = web.get("webSearch", {}).get("allowedProviders")
    if allowed is not None:
        require(isinstance(allowed, list) and allowed, "invalid search provider allowlist")
        if "searchRouting" not in overrides:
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


def render(agent: Path, local: dict, enterprise: Path | None) -> tuple[dict, list, list]:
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
    files: dict = {}
    # Only the active profile belongs in settings.json. Keep personal preferences private
    # during a switch and restore them once, even if the checkout or package list changes.
    previous = existing(agent / STATE)
    state: dict = {}
    policy = overlay.get("settings", {})
    saved = previous.get("personal", live)
    excluded = {
        "packages",
        "lastChangelogVersion",
        "extensionChangelogVersions",
        "fullscreen",
        "enableInstallTelemetry",
    }
    choices = {key: value for key, value in saved.items() if key not in excluded}
    if enterprise:
        # A pre-provisioned legacy work installation has no personal selection to park.
        sources = (p["source"] if isinstance(p, dict) else p for p in live.get("packages", []))
        legacy_work = (
            "personal" not in previous
            and choices.get("defaultProvider") == policy.get("defaultProvider")
            and any(p.startswith(doctor.RETIRED) for p in sources)
        )
        state["personal"] = {} if legacy_work else choices
    else:
        settings = merge(settings, choices)
    settings = merge(settings, policy)
    extras = settings.pop("packages", [])
    preferences = settings.get("piHarness", {})
    options = merge(local, preferences)
    subagents = defaults["subagents"]
    if not enterprise and "router" in options:
        files["subscription-router.json"] = options["router"]
        personal(defaults["personal"], options["router"], subagents, settings)
    else:
        specs = [spec for spec in specs if spec != "subscription-router"]
    files["subagents.json"] = merge(subagents, options.get("subagents", {}))
    files["deferred-tools.json"] = deferred(
        native(agent / "deferred-tools.json", previous, state, preferences.get("deferredTools", {})),
        defaults["deferredTools"],
        options.get("deferredTools", {}),
    )
    files["web-search.json"] = web_search(
        native(agent / "web-search.json", previous, state, preferences.get("webSearch", {})),
        defaults["webSearch"],
        options.get("webSearch", {}),
    )
    for key, filename in (("planMode", "pi-plan-mode.json"), ("sessionKit", "pi-session-kit.json")):
        files[filename] = merge(defaults[key], options.get(key, {}))
    additions = overlay.get("models", {}).get("providers", {})
    if additions:
        files["models.json"] = providers(existing(agent / "models.json"), additions)
    if state:
        files[STATE] = state
    files["settings.json"] = settings
    return files, specs, extras


def configure(agent: Path, local: dict, link: str) -> None:
    """Check the candidate before changing any file. Replace changed files on the same volume."""
    require(not agent.is_symlink(), "refusing a linked agent directory")
    manifest = agent / "enterprise.local.json"
    enterprise = manifest if manifest.exists(follow_symlinks=False) else None
    files, specs, extras = render(agent, local, enterprise)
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
        if STATE not in files:
            (agent / STATE).unlink(missing_ok=True)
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
