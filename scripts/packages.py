"""Inspect workspace sources and actual npm archives without executing package code.

References:
    https://docs.npmjs.com/cli/configuring-npm/package-json/
    https://nodejs.org/api/packages.html#package-entry-points
"""

from __future__ import annotations

import argparse
import ast
import json
import re
import subprocess
import tarfile
from collections.abc import Iterable, Iterator
from pathlib import Path
from urllib.parse import unquote

CATEGORIES = ("added", "changed", "fixed", "refactored", "removed", "deprecated", "security")
STOCK = ("pi-agent-core", "pi-ai", "pi-coding-agent", "pi-tui")
SHARED = "@nredd/pi-test-lib"
REQUIRED = {
    "package.json",
    "Makefile",
    "LICENSE",
    "README.md",
    "tsconfig.json",
    "vitest.config.ts",
    "src",
    "tests",
}
ALLOWED = REQUIRED | {
    "CHANGELOG.md",
    "NOTICE.md",
    "changes",
    "tsconfig.build.json",
    "home-setup.ts",
    "vitest.async.config.ts",
    "vitest.runtime-build.config.ts",
    "agents",
    "examples",
    "licenses",
    "native",
    "prompts",
    "schemas",
    "scripts",
    "settings",
    "skills",
    "themes",
    "test",
}

# Only literal edges belong here. CI independently removes both root trees before running packages.
PATH = re.compile(r"""(?:file://|(?<![\w./-]))((?:\.\.?/|/)[^"'\s,;`<>)]*)""")
DELEGATE = re.compile(
    r"(?:\bmake|\$\(MAKE\)|\bnpm|\bcd)\s+[^;&\n]*?\.\./\.\.(?![\w./-])"
    r"|\bpython3?\s+-m\s+(?:scripts|tests)\.|\bprek\s+run\b"
    r"|(?:\$\(MAKE\)|\bmake)\s+(?:check-contracts|check-scripts|check-integration|check-context|prek)\b"
)
ROOT_ALIAS = re.compile(
    r"""(?:\$\(ROOT\)|\$\{?(?:ROOT|INIT_CWD|GITHUB_WORKSPACE)\}?|@/|#)/*(?:scripts|tests)\b"""
    r"""|\b(?:repoRoot|workspaceRoot|REPO_ROOT|ROOT|GITHUB_WORKSPACE|INIT_CWD)"""
    r"""\s*[, +]\s*["'`]/*(?:scripts|tests)\b"""
    r"""|(?:--prefix|-C)[= ]+["']?\$\{?(?:ROOT|INIT_CWD|GITHUB_WORKSPACE)\b"""
)
JOIN = re.compile(r"""["']\s*(?:,|\+)\s*["']""")
FILE_RELATIVE = re.compile(
    r"""\b(?:(?:import|from|require)\s*(?:\(\s*)?|(?:__dirname|__file__|import\.meta\.dirname)\s*,\s*)["'`]$"""
)


def check_edges(package: Path, path: Path, text: str) -> None:
    """Inspect literal paths, including component lists, without parsing the source language."""
    root = package.resolve().parents[1]
    base = package if path.name == "Makefile" else path.parent
    runtime = path.is_relative_to(package / "src") and package.name != "test-lib"
    # Join literal components in calls that wrap over several lines. Keep the raw lines too:
    # joining adjacent unrelated array strings could otherwise hide a complete path.
    normalized = re.sub(r"\\+", "/", unquote(text))
    for source in (normalized, JOIN.sub("/", normalized)):
        for number, line in enumerate(source.splitlines(), 1):
            if line.lstrip().startswith(("//", "#", "*", "/*")):
                continue
            if runtime and SHARED in line:
                raise ValueError(f"{path}:{number}: shipped code cannot depend on {SHARED}")
            if DELEGATE.search(line) or ROOT_ALIAS.search(line):
                raise ValueError(f"{path}:{number}: root dependency via {line.strip()}")
            if not any(word in line for word in ("scripts", "tests", "test-lib")):
                continue
            # npm starts nested helpers in the workspace. Imports and tsconfig
            # entries instead resolve against the file that declares them.
            for match in PATH.finditer(line):
                relative = match[1]
                declared = path.name.startswith("tsconfig") or FILE_RELATIVE.search(line[: match.start()])
                bases = {base} if declared else {base, package}
                for directory in bases:
                    target = (directory / relative).resolve()
                    if any(target.is_relative_to(root / tree) for tree in ("scripts", "tests")):
                        raise ValueError(f"{path}:{number}: root dependency {target} via {line.strip()}")
                    if runtime and target.is_relative_to(root / "packages/test-lib"):
                        raise ValueError(f"{path}:{number}: shipped code cannot depend on {SHARED}")


def check_package(package: Path, files: Iterable[Path] | None = None) -> None:
    """Check package paths relative to their caller, even if the target was deleted."""
    for path in files if files is not None else package.rglob("*"):
        if path.is_symlink():
            raise ValueError(f"{path}: root dependency or ambiguous symlink to {path.resolve()}")
        if not path.is_file() or path.suffix in {".md", ".png", ".jpg", ".woff2"}:
            continue
        text = path.read_bytes()
        if text.startswith((b"\x7fELF", b"MZ", b"\xcf\xfa\xed\xfe")):
            raise ValueError(f"{path}: tracked executable")
        source = text.decode(errors="replace")
        if path.suffix == ".py":
            for node in ast.walk(ast.parse(source, filename=str(path))):
                if isinstance(node, ast.Import):
                    modules = [alias.name for alias in node.names]
                elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
                    modules = [node.module]
                else:
                    continue
                if any(name.partition(".")[0] in {"scripts", "tests"} for name in modules):
                    raise ValueError(f"{path}:{node.lineno}: root dependency via absolute Python import")
        check_edges(package, path, source)


def merge_fragments(log: Path, section: str, bullets: dict[str, tuple[int, str]]) -> str:
    """Keep existing headings and legacy bullets while adding each new entry exactly once."""
    blocks = re.split(r"(?m)(?=^### )", section)
    for category in CATEGORIES:
        entries = [line for line in sorted(bullets, key=bullets.__getitem__) if bullets[line][1] == category]
        if not entries:
            continue
        if any(line.rstrip() in section.splitlines() for line in entries):
            raise ValueError(f"{log}: fragment already in Unreleased")
        title = f"### {category.title()}"
        for i, block in enumerate(blocks):
            if block.partition("\n")[0] == title:
                blocks[i] = block.rstrip() + "\n" + "".join(entries)
                break
        else:
            blocks.append(title + "\n" + "".join(entries))
    return "\n\n".join(block.strip() for block in blocks if block.strip())


def fold(package: Path, *, write: bool = False) -> None:
    """Validate every fragment and compute the new Unreleased section before mutating anything."""
    changes = package / "changes"
    log = package / "CHANGELOG.md"
    if changes.is_symlink() or log.is_symlink():
        raise ValueError(f"{package}: linked changelog or fragments")
    files = sorted(changes.glob("*"))
    if not files:
        return
    bullets: dict[str, tuple[int, str]] = {}
    for path in files:
        match = re.fullmatch(r"([1-9][0-9]*)\.([a-z]+)\.md", path.name)
        if not match or match[2] not in CATEGORIES or path.is_symlink() or not path.is_file():
            raise ValueError(f"{path}: invalid changelog fragment")
        issue, category = match.groups()
        line = path.read_bytes().decode()
        reference = f"[#{issue}](https://github.com/nredd/pi-harness/issues/{issue})"
        if not re.fullmatch(r"- \S[^\r\n\t]*\S\n", line) or reference not in line or line in bullets:
            raise ValueError(f"{path}: expected one unique bullet with {reference}")
        bullets[line] = int(issue), category
    before = log.read_text()
    heading = "## [Unreleased]\n"
    if before.count(heading) != 1:
        raise ValueError(f"{log}: expected one Unreleased section")
    above, below = before.split(heading)
    section, boundary, history = below.partition("\n## ")
    section = merge_fragments(log, section, bullets)
    if write:
        log.write_text(above + heading + "\n" + section + "\n" + boundary + history)
        for path in files:
            path.unlink()


def check_manifest(package: Path, data: dict, lock: dict) -> None:
    """Require workspace identity, test entry points and exact sibling versions."""
    name = f"@nredd/pi-{package.name}"
    if data.get("name") != name or lock[str(package)]["version"] != data["version"]:
        raise ValueError(f"{package}: inconsistent package name or lock version")
    if not {"check", "test", "test:bun", "typecheck"} <= data["scripts"].keys():
        raise ValueError(f"{name}: missing verification entry")
    if not (data.get("pi", {}).get("extensions") or data.get("exports")):
        raise ValueError(f"{name}: declare extensions or library exports")
    if any(
        SHARED in data.get(field, {})
        for field in ("dependencies", "optionalDependencies", "peerDependencies")
    ):
        raise ValueError(f"{name}: shipped code cannot depend on {SHARED}")
    for dependency, version in data.get("devDependencies", {}).items():
        if dependency.startswith("@nredd/pi-"):
            sibling = "packages/" + dependency.removeprefix("@nredd/pi-")
            if lock[sibling]["version"] != version:
                raise ValueError(f"{name}: use the exact workspace version for {dependency}")
    # Consumers stay on the published release while a new library version is in review.
    for dependency, version in data.get("dependencies", {}).items():
        if dependency.startswith("@nredd/pi-"):
            installed = lock.get(f"{package}/node_modules/{dependency}", {})
            if installed.get("version") != version:
                raise ValueError(f"{name}: lock the exact published version of {dependency}")


def check() -> None:
    """Inspect the entire index, including workspaces affected only by deletions."""
    root = json.loads(Path("package.json").read_text())
    lock = json.loads(Path("package-lock.json").read_text())["packages"]
    for name in STOCK:
        dependency = f"@earendil-works/{name}"
        pin = root["overrides"][dependency]
        key = "node_modules/" + dependency
        if (
            not re.fullmatch(r"\d+\.\d+\.\d+", pin)
            or key not in lock
            or any(
                item["version"] != pin
                for path, item in lock.items()
                if path == key or path.endswith("/" + key)
            )
        ):
            raise ValueError(f"{dependency}: stock pin differs from lock")
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--", "packages"]).decode().split("\0")
    paths = [Path(path) for path in tracked if path]
    workspaces = {Path("packages") / path.parts[1] for path in paths}
    if workspaces != {path.parent for path in Path("packages").glob("*/package.json")} or not workspaces:
        raise ValueError("Workspace manifest missing or untracked")
    shared = Path("Makefile").read_text().split("else # root")[0]
    for package in sorted(workspaces):
        files = [p for p in paths if p.is_relative_to(package)]
        entries = {f.parts[2] for f in files}
        if not REQUIRED <= entries <= ALLOWED:
            raise ValueError(f"{package}: missing {REQUIRED - entries}, unexpected {entries - ALLOWED}")
        check_edges(package, Path("Makefile"), shared)
        check_package(package, files)
        check_manifest(package, json.loads((package / "package.json").read_text()), lock)
        fold(package)


def entries(value: object) -> Iterator[str]:
    """Flatten conditional exports, bin maps, Pi resources and fallback arrays."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        yield from entries(list(value.values()))
    elif isinstance(value, list):
        for item in value:
            yield from entries(item)
    elif value is not None:
        raise ValueError(f"Invalid entry {value!r}")


def validate_entries(data: dict, names: set[str], path: Path) -> None:
    """Resolve actual local paths. npm and Git package references are Pi's responsibility."""
    resources = {"skills": "SKILL.md", "themes": "*.json", "prompts": "*.md", "agents": "*.md"}
    fields = {key: data.get(key) for key in ("main", "module", "types", "typings", "bin", "exports")}
    pi = data.get("pi", {})
    fields.update({key: pi.get(key) for key in ("skills", "themes", "prompts", "extensions")})
    fields["agents"] = pi.get("subagents", {}).get("agents")
    for key, value in fields.items():
        for entry in entries(value):
            if entry.startswith(("npm:", "git:", "https://")) and key in pi:
                continue
            target = entry.removeprefix("./").rstrip("/")
            if target in names or any(Path(name).full_match(target) for name in names):
                continue
            if key in resources and any(
                name.startswith(target + "/") and Path(name).match(resources[key]) for name in names
            ):
                continue
            raise ValueError(f"{path}: {key} entry {entry} missing")


def listed_files(package: Path, selected: list[str]) -> set[str]:
    """Return the files a `files` list obliges the archive to hold.

    A literal file obliges itself and a wildcard every source file it selects, so neither list is restated.

    Parameters:
        package (Path): Package source directory.
        selected (list[str]): Entries of the manifest's `files`.

    Returns:
        set[str]: Package-relative paths.

    Raises:
        ValueError: A wildcard selects no source file.
    """
    required: set[str] = set()
    for item in selected:
        if re.search(r"[*?[]", item):
            # Dot files are editor and AppleDouble leftovers, which the source lists skip too.
            matched = {
                f.relative_to(package).as_posix()
                for f in package.glob(item)
                if f.is_file() and not f.name.startswith(".")
            }
            if not matched:
                raise ValueError(f"{package}: files entry {item} selects nothing")
            required |= matched
        elif Path(item).suffix:
            required.add(item)
    return required


def archive(package: Path, path: Path) -> None:
    """Inspect a real npm pack without extracting or running its contents."""
    data = json.loads((package / "package.json").read_text())
    names: set[str] = set()
    with tarfile.open(path, "r:gz") as tar:
        for member in tar:
            name = member.name.removeprefix("package/")
            if (
                not member.isfile()
                or name == member.name
                or "\\" in name
                or {"", ".", ".."}.intersection(name.split("/"))
            ):
                raise ValueError(f"{path}: unsafe member {name}")
            if name in names:
                raise ValueError(f"{path}: duplicate member {name}")
            if name.split("/")[0] in {
                "test",
                "tests",
                "coverage",
                "node_modules",
                "changes",
                "Makefile",
                ".git",
            }:
                raise ValueError(f"{path}: development file {name}")
            names.add(name)
        required = {"package.json", "README.md", "LICENSE"}
        # npm's files list selects subtrees or patterns.
        selected = [item.rstrip("/") for item in data["files"]]
        required |= listed_files(package, selected)
        for name in names - required:
            if not any(name.startswith(item + "/") or Path(name).full_match(item) for item in selected):
                raise ValueError(f"{path}: unlisted material {name}")
        notices = [package / "LICENSE", *package.glob("NOTICE*"), *package.glob("licenses/*")]
        required.update(str(f.relative_to(package)) for f in notices)
        if missing := required - names:
            raise ValueError(f"{path}: missing {sorted(missing)}")
        for source in [package / "package.json", *notices]:
            content = tar.extractfile("package/" + str(source.relative_to(package)))
            assert content is not None
            if source.name == "package.json":
                if json.load(content) != data:
                    raise ValueError(f"{path}: packed manifest differs from {package}")
            elif content.read() != source.read_bytes():
                raise ValueError(f"{path}: incorrect {source.name}")
    validate_entries(data, names, path)


def main() -> None:
    """Select a read-only check or the explicit changelog operation."""
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="operation", required=True)
    commands.add_parser("check")
    publish = commands.add_parser("archive")
    publish.add_argument("directory", type=Path)
    publish.add_argument("--package")
    commands.add_parser("fold").add_argument("package")
    args = parser.parse_args()
    if args.operation == "check":
        check()
        return
    packages = {p.parent.name: p.parent for p in Path("packages").glob("*/package.json")}
    if args.package:
        packages = {args.package: packages[args.package]}
    if args.operation == "fold":
        check()
        fold(packages[args.package], write=True)
        return
    expected = {}
    for folder in packages.values():
        data = json.loads((folder / "package.json").read_text())
        stem = data["name"].removeprefix("@").replace("/", "-")
        expected[args.directory / f"{stem}-{data['version']}.tgz"] = folder
    if not expected or expected.keys() != set(args.directory.glob("*.tgz")):
        raise ValueError(f"{args.directory}: unexpected or incomplete archive set")
    for path, folder in expected.items():
        archive(folder, path)


if __name__ == "__main__":
    main()
