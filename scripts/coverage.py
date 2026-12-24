"""Verify each producer independently against the checkout and render the PR summary.

References:
    https://github.com/istanbuljs/istanbuljs/tree/main/packages/istanbul-lib-coverage
    https://coverage.readthedocs.io/en/latest/commands/cmd_json.html
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sys
from pathlib import Path

LOGGER = logging.getLogger(__name__)
METRICS = ("lines", "functions", "branches", "statements")
LLVM_COV_TOOL_RE = re.compile(r"cargo-llvm-cov \d+\.\d+\.\d+")
NATIVE_REPORTS = {
    "linux-x64": {"native-linux"},
    "linux-arm64": set(),
    "macos-arm64": {"swift"},
}
SOURCE_TYPES = {".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"}
PACKAGE_PYTHON = {
    "computer-use": (
        "tests/fixtures/synthetic-app.py",
        "tests/fixtures/wslg-synthetic-app.py",
    ),
}
# Istanbul omits erased modules. V8 can list the same file with zero counters.
# Always instrument these paths, and check any code they acquire normally.
DECLARATIVE = {
    "packages/compact-tools/src/render/context.ts",
    "packages/computer-use/src/platform/types.ts",
    "packages/deferred-context-engine/src/types.ts",
    "packages/dev-tools/src/core/index.ts",
    "packages/plan-mode/src/index.ts",
    "packages/plan-mode/src/interactive-ui.ts",
    "packages/resource-sampler/src/types.ts",
    "packages/session-kit/src/monitor/types.ts",
    "packages/session-kit/src/stats/library.ts",
    "packages/subagents/src/launch/request.ts",
    "packages/subscription-router/src/view.ts",
    "packages/web-access/src/web-tool-contract.ts",
}


def inventory(root: Path) -> dict[str, set[str]]:
    """Build the expected report membership from sources, independently of Vitest selection."""
    name = root.name
    files = {
        p.as_posix()
        for p in root.glob("src/**/*")
        if p.is_file() and p.suffix in SOURCE_TYPES and not p.name.endswith((".d.ts", ".d.mts", ".d.cts"))
    }
    # The shared builder is measured by plan-mode's real build.
    files.discard("packages/test-lib/src/runtime-builder.mjs")
    files |= {str(p) for p in root.glob("tests/host/*.ts") if not p.name.endswith(".test.ts")}
    reports = {"primary": files, "bun": files}
    if name == "computer-use":
        files |= {str(p) for p in root.glob("scripts/*.mjs")}
        reports["async"] = {str(root / "tests/fixtures/check-async.mjs")}
    if name in {"plan-mode", "subagents"}:
        reports["runtime-build-tooling"] = {str(root / "scripts/build-runtime.mjs")}
        if name == "plan-mode":
            reports["runtime-build-tooling"].add("packages/test-lib/src/runtime-builder.mjs")
        else:
            examples = {str(p) for p in root.glob("examples/**/*.js")}
            reports |= {"workflow-examples": examples, "workflow-examples-bun": examples}
    return reports


def exact(label: str, expected: set[str], actual: set[str]) -> None:
    """Require all and only the expected entries, even for a completely green subset."""
    if not expected or expected != actual:
        raise ValueError(
            f"{label}: missing {sorted(expected - actual)}, unexpected {sorted(actual - expected)}"
        )


def counter(label: str, total: object, covered: object) -> int:
    """Each instrumented counter must be fully exercised, without percentage rounding."""
    if type(total) is not int or type(covered) is not int or total < 0 or covered != total:
        raise ValueError(f"{label}: covered {covered} of {total}")
    return total


def vitest(path: Path, expected: set[str]) -> int:
    """Require exact per-source counters and reconcile the aggregate. Return measured lines."""
    data = json.loads(path.read_text())
    total = data.pop("total")
    counts = dict.fromkeys(METRICS, 0)
    seen: set[str] = set()
    for source, metrics in data.items():
        parts = Path(source).parts
        if "packages" not in parts:
            raise ValueError(f"Unqualified source {source}")
        relative = str(Path(*parts[parts.index("packages") :]))
        if relative in seen:
            raise ValueError(f"Duplicate source {relative}")
        seen.add(relative)
        for metric in METRICS:
            value = metrics[metric]
            counts[metric] += counter(f"{relative} {metric}", value["total"], value["covered"])
        empty = not metrics["lines"]["total"] or not metrics["statements"]["total"]
        if empty and (relative not in DECLARATIVE or any(metrics[m]["total"] for m in METRICS)):
            raise ValueError(f"Empty coverage for {relative}")
    exact(str(path), expected - (DECLARATIVE - seen), seen)
    for metric, count in counts.items():
        value = total[metric]
        if counter(metric, value["total"], value["covered"]) != count:
            raise ValueError(f"Inconsistent {metric} total in {path}")
    # Top-level configuration calls and the subagents builder define no functions.
    functionless = expected == {"packages/subagents/scripts/build-runtime.mjs"} or all(
        name.endswith(".config.ts") for name in expected
    )
    if not counts["branches"] or (not counts["functions"] and not functionless):
        raise ValueError(f"Empty coverage counters in {path}")
    return counts["lines"]


def python_report(path: Path, expected: set[str]) -> int:
    """Require branch-enabled coverage.py output, including every Python source."""
    data = json.loads(path.read_text())
    if data["meta"]["branch_coverage"] is not True:
        raise ValueError("Python branch coverage is required")
    exact(str(path), expected, set(data["files"]))
    lines = branches = 0
    misses = ("missing_lines", "missing_branches", "excluded_lines")
    for source, record in data["files"].items():
        row = record["summary"]
        lines += counter(source, row["num_statements"], row["covered_lines"])
        branches += counter(source, row["num_branches"], row["covered_branches"])
        if not row["num_statements"] or row["excluded_lines"]:
            raise ValueError(f"Empty or excluded Python source {source}")
        if (
            any(record[key] != [] or row[key] for key in misses)
            or row["num_partial_branches"]
            or len(set(record["executed_lines"])) != row["num_statements"]
            or len(set(map(tuple, record["executed_branches"]))) != row["num_branches"]
        ):
            raise ValueError(f"Inconsistent Python evidence for {source}")
    totals = data["totals"]
    if (
        any(totals[key] for key in (*misses, "num_partial_branches"))
        or totals["num_statements"] != lines
        or totals["covered_lines"] != lines
        or totals["num_branches"] != branches
        or totals["covered_branches"] != branches
    ):
        raise ValueError(f"Inconsistent Python totals in {path}")
    return lines


def rust_hashes(crate_root: Path) -> dict[str, str]:
    """Hash every native crate input matching rust-coverage.mjs collectSourceHashes."""
    inputs: list[Path] = []
    for name in ("Cargo.toml", "Cargo.lock"):
        entry = crate_root / name
        if entry.is_symlink() or not entry.is_file():
            raise ValueError(f"Unsupported native source input: {name}")
        inputs.append(entry)
    for subdir in ("src", "tests"):
        root = crate_root / subdir
        if root.is_symlink() or not root.is_dir():
            raise ValueError(f"Unsupported native source input: {subdir}")
        for entry in root.rglob("*"):
            if entry.is_symlink() or not (entry.is_dir() or entry.is_file()):
                raise ValueError(
                    f"Unsupported native source input: {entry.relative_to(crate_root).as_posix()}"
                )
            if entry.is_file():
                inputs.append(entry)
    pairs = {
        path.relative_to(crate_root).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in inputs
    }
    return dict(sorted(pairs.items()))


def validate_linux_rust_metadata(path: Path, crate_root: Path) -> None:
    """Reject stale or mismatched Linux Rust metadata before reading coverage totals."""
    metadata = json.loads((path / "native-linux/metadata.json").read_text())
    tool = metadata.get("tool") if isinstance(metadata, dict) else None
    if (
        not isinstance(metadata, dict)
        or metadata.get("crate") != "linux"
        or metadata.get("platform") != "linux"
        or metadata.get("arch") != "x64"
        or not isinstance(tool, str)
        or LLVM_COV_TOOL_RE.fullmatch(tool) is None
        or metadata.get("sourceHashes") != rust_hashes(crate_root)
    ):
        raise ValueError("Stale or invalid Linux Rust coverage metadata")


def native(path: Path, target: str) -> str:
    """Report the deferred computer-use native signals separately from the zero-miss gate."""
    actual_native = {
        entry.name for entry in path.iterdir() if entry.name.startswith("native-") or entry.name == "swift"
    }
    expected_native = NATIVE_REPORTS[target]
    if actual_native != expected_native:
        raise ValueError(
            f"native reports for {target}: missing {sorted(expected_native - actual_native)}, "
            f"unexpected {sorted(actual_native - expected_native)}"
        )
    sources: list[tuple[str, int, int]] = []
    if target == "linux-x64":
        language = "Rust"
        crate_root = Path("packages/computer-use/native/linux/bridge-rs")
        src = crate_root / "src"
        validate_linux_rust_metadata(path, crate_root)
        expected = {str(f.relative_to(src)) for f in src.rglob("*.rs")}
        # LLVM omits the crate root while it contains only module declarations and re-exports.
        if all(
            re.fullmatch(r"//.*|pub (?:mod|use) [\w:, {}]+;|", line.strip())
            for line in (src / "lib.rs").read_text().splitlines()
        ):
            expected.remove("lib.rs")
        data = json.loads((path / "native-linux/coverage.json").read_text())["data"]
        if not isinstance(data, list) or len(data) != 1:
            raise ValueError("Invalid Linux Rust coverage export data")
        report = data[0]
        for row in report["files"]:
            # --disable-default-ignore-filename-regex also emits sysroot and dependency sources.
            if "/linux/bridge-rs/src/" in row["filename"]:
                counts = row["summary"]["lines"]
                sources.append(
                    (
                        row["filename"].rsplit("/linux/bridge-rs/src/", 1)[1],
                        counts["count"],
                        counts["covered"],
                    )
                )
    elif target == "macos-arm64":
        language = "Swift"
        src = Path("packages/computer-use/native/macos")
        expected = {p.name for p in src.glob("*.swift") if not p.name.endswith("_tests.swift")}
        for row in json.loads((path / "swift/summary.json").read_text())["files"]:
            counts = row["lines"]
            sources.append((row["source"].removeprefix("native/macos/"), counts["total"], counts["covered"]))
    else:
        return ""
    actual = {name for name, _, _ in sources}
    if len(actual) != len(sources):
        raise ValueError(f"Duplicate {language} source")
    exact(language, expected, actual)
    missed = 0
    for name, total, covered in sources:
        if type(total) is not int or type(covered) is not int or not (0 <= covered <= total and total > 0):
            raise ValueError(f"Invalid {language} line counts for {name}")
        missed += total - covered
    return f"{language} · {missed} missed lines (advisory)"


def reports(folder: Path, signals: dict[str, set[str]]) -> list[str]:
    exact(folder.name, set(signals), {p.parent.name for p in folder.glob("*/coverage-summary.json")})
    details = []
    for signal, sources in signals.items():
        lines = vitest(folder / signal / "coverage-summary.json", sources)
        details.append(f"{signal} ({lines} lines)")
    return details


def account(targets: list[str], identity: str) -> list[str]:
    """Check each package and host independently, then the two shared producers."""
    if not targets or len(set(targets)) != len(targets):
        raise ValueError("Expected a nonempty list of distinct hosts")
    unsupported = sorted(set(targets) - NATIVE_REPORTS.keys())
    if unsupported:
        windows = any(host == "win32" or host.startswith("windows") for host in unsupported)
        suffix = "; Windows Rust coverage is excluded and WSL2 reports as linux" if windows else ""
        raise ValueError(f"Unsupported coverage hosts {unsupported}{suffix}")
    packages = sorted(p.parent for p in Path("packages").glob("*/package.json"))
    jobs = {f"reports-{p.name}-{t}-{identity}": (p, t) for p in packages for t in targets}
    scripts = f"reports-scripts-{identity}"
    integration = f"reports-integration-{identity}"
    artifacts = Path("artifacts")
    exact("producers", {*jobs, scripts, integration}, {p.name for p in artifacts.glob("reports-*")})
    rows = ["| Package | Host | Verified reports |", "| --- | --- | --- |"]
    for job, (package, target) in jobs.items():
        folder = artifacts / job
        details = reports(folder, inventory(package))
        if package.name in PACKAGE_PYTHON:
            lines = python_report(
                folder / "python.json",
                {str(package / source) for source in PACKAGE_PYTHON[package.name]},
            )
            details.append(f"Python ({lines} lines)")
        if package.name == "computer-use":
            details.append(native(folder, target))
        rows.append(f"| {package.name} | {target} | {', '.join(filter(None, details))} |")
    shared_host = targets[0]
    configs = {str(p) for p in Path("packages").glob("*/vitest*.config.ts")}
    details = reports(artifacts / integration, {"primary": configs, "bun": configs})
    rows.append(f"| Integration | {shared_host} | {', '.join(details)} |")
    lines = python_report(
        artifacts / scripts / "scripts.json", {str(p) for p in Path("scripts").glob("*.py")}
    )
    rows.append(f"| Scripts | {shared_host} | Python ({lines} lines) |")
    return rows


def main() -> None:
    """Write a result for GitHub and fail the job when any input is invalid."""
    lines = ["## Coverage", ""]
    try:
        rows = account(sys.argv[1:], os.environ.get("REPORT_ID", "local"))
    except (OSError, ValueError, KeyError, IndexError, TypeError) as error:
        lines.append(f"**Failed** — {error}")
        raise
    else:
        lines.extend(
            ["**100%** of required counters covered. Native desktop reports are advisory.", "", *rows]
        )
    finally:
        summary = "\n".join(lines) + "\n"
        Path("artifacts").mkdir(exist_ok=True)
        Path("artifacts/coverage.md").write_text(summary)
        LOGGER.info(summary)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    main()
