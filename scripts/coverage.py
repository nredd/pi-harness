"""Verify each producer independently against the checkout and render the PR summary.

References:
    https://github.com/istanbuljs/istanbuljs/tree/main/packages/istanbul-lib-coverage
    https://coverage.readthedocs.io/en/latest/commands/cmd_json.html
"""

from __future__ import annotations

import json
import logging
import os
import re
import sys
from pathlib import Path

LOGGER = logging.getLogger(__name__)
METRICS = ("lines", "functions", "branches", "statements")
# Type declarations, re-export facades and the interactive adapter covered via its implementations.
EXCLUSIONS = {
    # Instrumented when plan-mode exercises the actual builder.
    "test-lib": {"src/runtime-builder.mjs"},
    "dev-tools": {"src/core/index.ts"},
    "plan-mode": {"src/index.ts", "src/interactive-ui.ts"},
    "resource-sampler": {"src/types.ts"},
    "session-kit": {"src/monitor/types.ts", "src/stats/library.ts"},
    "subagents": {"src/launch/request.ts"},
    "subscription-router": {"src/view.ts"},
    "web-access": {"src/promise-try.d.ts", "src/web-tool-contract.ts"},
    "deferred-context-engine": {"src/types.ts"},
    "computer-use": {"src/platform/types.ts"},
}


def inventory(root: Path) -> dict[str, set[str]]:
    """Build the expected report membership from sources, independently of Vitest selection."""
    name = root.name
    files = {p.as_posix() for p in root.glob("src/**/*") if p.suffix in {".ts", ".mjs"}}
    files -= {str(root / path) for path in EXCLUSIONS.get(name, ())}
    files |= {str(p) for p in root.glob("tests/host/*.ts") if not p.name.endswith(".test.ts")}
    reports = {"primary": files, "bun": files}
    if name == "preset":
        files.add(str(root / "skills/code-review/scripts/evidence.mjs"))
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
        relative = "packages/" + source.rsplit("packages/", 1)[-1]
        if relative in seen:
            raise ValueError(f"Duplicate source {relative}")
        seen.add(relative)
        for metric in METRICS:
            value = metrics[metric]
            counts[metric] += counter(f"{relative} {metric}", value["total"], value["covered"])
    exact(str(path), expected, seen)
    for metric, count in counts.items():
        value = total[metric]
        if counter(metric, value["total"], value["covered"]) != count:
            raise ValueError(f"Inconsistent {metric} total in {path}")
    if not counts["lines"]:
        raise ValueError(f"Empty coverage in {path}")
    return counts["lines"]


def python_report(path: Path, expected: set[str]) -> int:
    """Require branch-enabled coverage.py output, including every Python source."""
    data = json.loads(path.read_text())
    if data["meta"]["branch_coverage"] is not True:
        raise ValueError("Python branch coverage is required")
    exact(str(path), expected, set(data["files"]))
    lines = 0
    for source, record in data["files"].items():
        row = record["summary"]
        lines += counter(source, row["num_statements"], row["covered_lines"])
        counter(source, row["num_branches"], row["covered_branches"])
        if not row["num_statements"] or row["excluded_lines"]:
            raise ValueError(f"Empty or excluded Python source {source}")
    return lines


def native(path: Path, target: str) -> str:
    """Report the deferred computer-use native signals separately from the zero-miss gate."""
    sources: list[tuple[str, int, int]] = []
    if target == "linux-x64":
        language = "Rust"
        src = Path("packages/computer-use/native/linux/bridge-rs/src")
        expected = {str(f.relative_to(src)) for f in src.rglob("*.rs")}
        # LLVM omits the crate root while it contains only module declarations and re-exports.
        if all(
            re.fullmatch(r"//.*|pub (?:mod|use) [\w:, {}]+;|", line.strip())
            for line in (src / "lib.rs").read_text().splitlines()
        ):
            expected.remove("lib.rs")
        report = json.loads((path / "native-linux/coverage.json").read_text())["data"][0]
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


def account(targets: list[str], identity: str) -> list[str]:
    """Check the complete package matrix and the one shared Python producer."""
    if not targets or len(set(targets)) != len(targets):
        raise ValueError("Expected a nonempty list of distinct hosts")
    packages = sorted(p.parent for p in Path("packages").glob("*/package.json"))
    jobs = {f"reports-{p.name}-{t}-{identity}": (p, t) for p in packages for t in targets}
    scripts = f"reports-scripts-{identity}"
    artifacts = Path("artifacts")
    exact("producers", {*jobs, scripts}, {p.name for p in artifacts.glob("reports-*")})
    rows = ["| Package | Host | Verified reports |", "| --- | --- | --- |"]
    for job, (package, target) in jobs.items():
        folder = artifacts / job
        signals = inventory(package)
        exact(job, set(signals), {p.parent.name for p in folder.glob("*/coverage-summary.json")})
        details = []
        for signal, sources in signals.items():
            lines = vitest(folder / signal / "coverage-summary.json", sources)
            details.append(f"{signal} ({lines} lines)")
        if package.name == "preset":
            lines = python_report(folder / "sweep.json", {str(package / "skills/ship-issue/sweep_guard.py")})
            details.append(f"sweep ({lines} lines)")
        if package.name == "computer-use":
            details.append(native(folder, target))
        rows.append(f"| {package.name} | {target} | {', '.join(filter(None, details))} |")
    lines = python_report(
        artifacts / scripts / "scripts.json", {str(p) for p in Path("scripts").glob("*.py")}
    )
    rows.append(f"| Scripts | Linux x64 | Python ({lines} lines) |")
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
