"""Acceptance checks with hand-counted reports, independent of the producers."""

from __future__ import annotations

import json
import runpy
from pathlib import Path

import pytest

from scripts import coverage as gate


def sample() -> dict:
    return {
        "lines": {"total": 2, "covered": 2},
        "statements": {"total": 3, "covered": 3},
        "functions": {"total": 1, "covered": 1},
        "branches": {"total": 2, "covered": 2},
    }


def write(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data))


def test_missing_source(tmp_path: Path) -> None:
    report = tmp_path / "coverage-summary.json"
    write(report, {"total": sample(), "/ws/packages/a/src/x.ts": sample()})
    with pytest.raises(ValueError, match="missing"):
        gate.vitest(report, {"packages/a/src/x.ts", "packages/a/src/y.ts"})


def test_unqualified_source(tmp_path: Path) -> None:
    report = tmp_path / "coverage-summary.json"
    write(report, {"total": sample(), "a/src/x.ts": sample()})
    with pytest.raises(ValueError, match="source"):
        gate.vitest(report, {"packages/a/src/x.ts"})


def test_empty_file_cannot_hide_behind_its_neighbor(tmp_path: Path) -> None:
    report = tmp_path / "coverage-summary.json"
    empty = {metric: {"covered": 0, "total": 0} for metric in sample()}
    write(report, {"total": sample(), "packages/a/x.ts": sample(), "packages/a/y.js": empty})
    with pytest.raises(ValueError, match="Empty"):
        gate.vitest(report, {"packages/a/x.ts", "packages/a/y.js"})


@pytest.mark.parametrize("metric", ["functions", "branches", "statements"])
def test_missing_measurements(tmp_path: Path, metric: str) -> None:
    report = tmp_path / "coverage-summary.json"
    data = sample()
    data[metric] = {"total": 0, "covered": 0}
    write(report, {"total": data, "packages/a/x.ts": data})
    with pytest.raises(ValueError, match="Empty"):
        gate.vitest(report, {"packages/a/x.ts"})


def test_type_only_files_and_reexports_stay_instrumented(tmp_path: Path) -> None:
    report = tmp_path / "coverage-summary.json"
    source = "packages/resource-sampler/src/types.ts"
    data = {metric: {"total": 0, "covered": 0} for metric in sample()}
    write(report, {"total": sample(), "packages/resource-sampler/src/x.ts": sample(), source: data})
    assert gate.vitest(report, {"packages/resource-sampler/src/x.ts", source}) == 2
    with pytest.raises(ValueError, match="unexpected"):
        gate.vitest(report, {"packages/resource-sampler/src/x.ts"})
    data["lines"] = {"total": 1, "covered": 0}
    write(report, {"total": sample(), "packages/resource-sampler/src/x.ts": sample(), source: data})
    with pytest.raises(ValueError, match="covered 0 of 1"):
        gate.vitest(report, {"packages/resource-sampler/src/x.ts", source})


def test_script_extensions_and_declarations(tmp_path: Path) -> None:
    root = tmp_path / "library"
    sources = {
        root / "src" / ("file." + ext) for ext in ("js", "mjs", "jsx", "cjs", "ts", "mts", "cts", "tsx")
    }
    for path in sources | {root / "src" / ("file.d." + ext) for ext in ("ts", "mts", "cts")}:
        write(path, {})
    assert gate.inventory(root)["primary"] == {str(p) for p in sources}


@pytest.mark.parametrize("metric", ["lines", "statements", "branches", "functions"])
def test_zero_misses(tmp_path: Path, metric: str) -> None:
    report = tmp_path / "coverage-summary.json"
    counts = sample()
    counts[metric]["covered"] -= 1
    write(report, {"total": counts, "/ws/packages/a/src/x.ts": counts})
    with pytest.raises(ValueError, match=metric):
        gate.vitest(report, {"packages/a/src/x.ts"})


@pytest.mark.parametrize("bad", [True, 1.0, -1, None, "1"])
def test_invalid_counter(bad: object) -> None:
    with pytest.raises(ValueError, match="covered"):
        gate.counter("fixture", bad, bad)


def test_no_double_count_or_inconsistent_total(tmp_path: Path) -> None:
    report = tmp_path / "summary.json"
    data = {"total": sample(), "/ws/packages/a/x.ts": sample(), "/other/packages/a/x.ts": sample()}
    write(report, data)
    with pytest.raises(ValueError, match="Duplicate"):
        gate.vitest(report, {"packages/a/x.ts"})
    del data["/other/packages/a/x.ts"]
    data["total"]["lines"] = {"covered": 0, "total": 0}
    write(report, data)
    with pytest.raises(ValueError, match="Inconsistent"):
        gate.vitest(report, {"packages/a/x.ts"})
    data["/ws/packages/a/x.ts"] = data["total"]
    write(report, data)
    with pytest.raises(ValueError, match="Empty"):
        gate.vitest(report, {"packages/a/x.ts"})


def python_sample(*sources: str) -> dict:
    counts = {
        "num_statements": 3,
        "covered_lines": 3,
        "num_branches": 2,
        "covered_branches": 2,
        "excluded_lines": 0,
        "missing_lines": 0,
        "missing_branches": 0,
        "num_partial_branches": 0,
    }
    totals = counts.copy()
    totals["num_statements"] *= len(sources)
    totals["covered_lines"] *= len(sources)
    totals["num_branches"] *= len(sources)
    totals["covered_branches"] *= len(sources)
    return {
        "meta": {"branch_coverage": True},
        "totals": totals,
        "files": {
            source: {
                "summary": counts.copy(),
                "executed_lines": [1, 2, 3],
                "executed_branches": [[1, 2], [1, 3]],
                "missing_lines": [],
                "missing_branches": [],
                "excluded_lines": [],
            }
            for source in sources
        },
    }


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("missing_lines", [4]),
        ("missing_branches", [[1, 4]]),
        ("excluded_lines", [4]),
        ("executed_lines", [1, 1, 3]),
        ("executed_branches", [[1, 2]]),
    ],
)
def test_python_raw_evidence_must_match_summary(tmp_path: Path, key: str, value: list) -> None:
    path = tmp_path / "scripts.json"
    data = python_sample("scripts/x.py")
    data["files"]["scripts/x.py"][key] = value
    write(path, data)
    with pytest.raises(ValueError, match="Inconsistent"):
        gate.python_report(path, {"scripts/x.py"})


@pytest.mark.parametrize("key", ["num_statements", "covered_branches", "num_partial_branches"])
def test_python_aggregate_must_match_individual_sources(tmp_path: Path, key: str) -> None:
    path = tmp_path / "scripts.json"
    data = python_sample("scripts/x.py")
    data["totals"][key] += 1
    write(path, data)
    with pytest.raises(ValueError, match="Inconsistent"):
        gate.python_report(path, {"scripts/x.py"})


def test_python_requires_branch_data_and_unexcluded_code(tmp_path: Path) -> None:
    report = tmp_path / "scripts.json"
    data = python_sample("scripts/x.py")
    data["meta"]["branch_coverage"] = False
    write(report, data)
    with pytest.raises(ValueError, match="branch coverage"):
        gate.python_report(report, {"scripts/x.py"})
    data["meta"]["branch_coverage"] = True
    row = data["files"]["scripts/x.py"]["summary"]
    row["excluded_lines"] = 1
    write(report, data)
    with pytest.raises(ValueError, match="excluded"):
        gate.python_report(report, {"scripts/x.py"})
    row.update(excluded_lines=0, covered_branches=1)
    write(report, data)
    with pytest.raises(ValueError, match="covered 1 of 2"):
        gate.python_report(report, {"scripts/x.py"})


def test_ownership() -> None:
    plan = gate.inventory(Path("packages/plan-mode"))
    children = gate.inventory(Path("packages/subagents"))
    builder = "packages/test-lib/src/runtime-builder.mjs"
    assert builder in plan["runtime-build-tooling"]
    assert builder not in gate.inventory(Path("packages/test-lib"))["primary"]
    assert "packages/subagents/scripts/build-runtime.mjs" in children["runtime-build-tooling"]
    assert "packages/subagents/tests/host/support.ts" in children["primary"]
    assert "packages/subagents/src/launch/request.ts" in children["bun"]


HOSTS = ["linux-x64", "linux-arm64", "macos-arm64"]


@pytest.fixture
def matrix(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("REPORT_ID", "12-2-sha")
    monkeypatch.setattr("sys.argv", ["coverage", *HOSTS])
    artifacts = tmp_path / "artifacts"
    write(Path("scripts/coverage.py"), {})
    write(artifacts / "reports-scripts-12-2-sha/scripts.json", python_sample("scripts/coverage.py"))
    config = "packages/preset/vitest.config.ts"
    write(Path(config), {})
    for engine in ("primary", "bun"):
        write(
            artifacts / "reports-integration-12-2-sha" / engine / "coverage-summary.json",
            {"total": sample(), config: sample()},
        )
    for name, signal, source in [
        ("todo", "primary", "src/index.ts"),
        ("preset", "primary", "src/index.ts"),
        ("computer-use", "primary", "scripts/build-native.mjs"),
        ("computer-use", "async", "tests/fixtures/check-async.mjs"),
    ]:
        folder = Path("packages") / name
        write(folder / "package.json", {})
        write(folder / source, {})
        for host in HOSTS:
            path = artifacts / f"reports-{name}-{host}-12-2-sha"
            for engine in ["primary", "bun"] if signal == "primary" else [signal]:
                write(
                    path / engine / "coverage-summary.json",
                    {"total": sample(), str(folder / source): sample()},
                )
            if name == "computer-use" and signal == "primary":
                write(
                    path / "python.json",
                    python_sample(
                        str(folder / "tests/fixtures/synthetic-app.py"),
                        str(folder / "tests/fixtures/wslg-synthetic-app.py"),
                    ),
                )
    crate_root = Path("packages/computer-use/native/linux/bridge-rs")
    rust = crate_root / "src/main.rs"
    write(rust, {})
    (rust.parent / "lib.rs").write_text("//! Bridge\npub mod main;\npub use main::Foo;\n")
    (crate_root / "Cargo.toml").write_text('[package]\nname = "linux-bridge"\n')
    (crate_root / "Cargo.lock").write_text("version = 3\n")
    (crate_root / "tests/nested").mkdir(parents=True)
    (crate_root / "tests/nested/smoke.rs").write_text("fn ok() {}\n")
    write(
        artifacts / "reports-computer-use-linux-x64-12-2-sha/native-linux/metadata.json",
        {
            "crate": "linux",
            "platform": "linux",
            "arch": "x64",
            "tool": "cargo-llvm-cov 0.9.1",
            "sourceHashes": gate.rust_hashes(crate_root),
        },
    )
    write(
        artifacts / "reports-computer-use-linux-x64-12-2-sha/native-linux/coverage.json",
        {
            "data": [
                {
                    "files": [
                        {
                            "filename": "/runner/" + str(rust),
                            "summary": {"lines": {"count": 5, "covered": 2}},
                        },
                        {
                            "filename": "/dependency/tokio/lib.rs",
                            "summary": {"lines": {"count": 15, "covered": 1}},
                        },
                    ]
                }
            ]
        },
    )
    write(Path("packages/computer-use/native/macos/src/bridge.swift"), {})
    write(Path("packages/computer-use/native/macos/src/._bridge.swift"), {})
    write(
        artifacts / "reports-computer-use-macos-arm64-12-2-sha/swift/summary.json",
        {
            "files": [
                {
                    "source": "native/macos/src/bridge.swift",
                    "lines": {"total": 4, "covered": 3, "uncovered": 1},
                }
            ]
        },
    )
    return artifacts


@pytest.mark.usefixtures("matrix")
def test_accept_complete_reports_and_write_summary() -> None:
    runpy.run_path(str(gate.__file__), run_name="__main__")
    summary = Path("artifacts/coverage.md").read_text()
    assert "100%" in summary
    assert "Rust · 3 missed" in summary
    assert "Swift · 1 missed" in summary
    assert summary.count("| preset |") == len(HOSTS)
    assert all("Python" not in line for line in summary.splitlines() if line.startswith("| todo |"))
    assert summary.count("| Integration |") == 1


def test_integration_requires_both_engines(matrix: Path) -> None:
    (matrix / "reports-integration-12-2-sha/bun/coverage-summary.json").unlink()
    with pytest.raises(ValueError, match="bun"):
        gate.main()


@pytest.mark.parametrize("package", ["computer-use"])
def test_every_host_requires_its_own_package_python_report(matrix: Path, package: str) -> None:
    (matrix / f"reports-{package}-linux-arm64-12-2-sha/python.json").unlink()
    with pytest.raises(FileNotFoundError, match=f"{package}-linux-arm64.*python.json"):
        gate.main()


@pytest.mark.parametrize("rename", ["12-1-sha", "12-2-stale", None])
def test_reject_missing_or_stale_producer(matrix: Path, rename: str | None) -> None:
    path = matrix / "reports-preset-macos-arm64-12-2-sha"
    path.rename(matrix / (f"reports-preset-macos-arm64-{rename}" if rename else "gone"))
    with pytest.raises(ValueError, match="producers"):
        gate.main()
    assert "Failed" in Path("artifacts/coverage.md").read_text()


def test_one_producer_cannot_cover_another(matrix: Path) -> None:
    path = matrix / "reports-preset-linux-arm64-12-2-sha"
    (path / "bun/coverage-summary.json").unlink()
    with pytest.raises(ValueError, match="bun"):
        gate.main()


@pytest.mark.usefixtures("matrix")
def test_no_empty_matrix() -> None:
    with pytest.raises(ValueError, match="hosts"):
        gate.account([], "12-2-sha")
    with pytest.raises(ValueError, match="hosts"):
        gate.account(["linux-x64", "linux-x64"], "12-2-sha")


def test_native_no_executable_exemption(matrix: Path) -> None:
    crate_root = Path("packages/computer-use/native/linux/bridge-rs")
    lib = crate_root / "src/lib.rs"
    lib.write_text("pub fn work() { run() }")
    meta_path = matrix / "reports-computer-use-linux-x64-12-2-sha/native-linux/metadata.json"
    meta = json.loads(meta_path.read_text())
    meta["sourceHashes"] = gate.rust_hashes(crate_root)
    write(meta_path, meta)
    with pytest.raises(ValueError, match=r"lib\.rs"):
        gate.native(matrix / "reports-computer-use-linux-x64-12-2-sha", "linux-x64")


def test_native_rejects_duplicates_and_impossible_counts(matrix: Path) -> None:
    folder = matrix / "reports-computer-use-linux-x64-12-2-sha"
    path = folder / "native-linux/coverage.json"
    report = json.loads(path.read_text())
    rows = report["data"][0]["files"]
    rows.append(rows[0])
    write(path, report)
    with pytest.raises(ValueError, match="Duplicate"):
        gate.native(folder, "linux-x64")
    rows.pop()
    rows[0]["summary"]["lines"]["covered"] = 9
    write(path, report)
    with pytest.raises(ValueError, match="Invalid"):
        gate.native(folder, "linux-x64")


@pytest.mark.usefixtures("matrix")
def test_rejects_excluded_windows_and_unknown_hosts() -> None:
    with pytest.raises(ValueError, match="Windows Rust coverage is excluded"):
        gate.account(["windows-x64"], "12-2-sha")
    with pytest.raises(ValueError, match="Windows Rust coverage is excluded"):
        gate.account(["linux-x64", "win32"], "12-2-sha")
    with pytest.raises(ValueError, match=r"^Unsupported coverage hosts \['macos-x64'\]$"):
        gate.account(["macos-x64"], "12-2-sha")


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("crate", "windows"),
        ("platform", "darwin"),
        ("arch", "arm64"),
        ("tool", "cargo-llvm-cov "),
        ("sourceHashes", {}),
    ],
)
def test_native_rejects_invalid_metadata_fields(matrix: Path, field: str, value: object) -> None:
    folder = matrix / "reports-computer-use-linux-x64-12-2-sha"
    meta_path = folder / "native-linux/metadata.json"
    meta = json.loads(meta_path.read_text())
    meta[field] = value
    write(meta_path, meta)
    with pytest.raises(ValueError, match="Stale or invalid Linux Rust coverage metadata"):
        gate.native(folder, "linux-x64")


@pytest.mark.parametrize("data", [[], [{}, {}], {}])
def test_native_rejects_invalid_export_data(matrix: Path, data: object) -> None:
    folder = matrix / "reports-computer-use-linux-x64-12-2-sha"
    write(folder / "native-linux/coverage.json", {"data": data})
    with pytest.raises(ValueError, match="Invalid Linux Rust coverage export data"):
        gate.native(folder, "linux-x64")


def test_native_rejects_stale_or_unexpected_reports(matrix: Path) -> None:
    folder = matrix / "reports-computer-use-linux-x64-12-2-sha"
    stale_windows = folder / "native-windows"
    stale_windows.write_text("stale")
    with pytest.raises(ValueError, match="native-windows"):
        gate.native(folder, "linux-x64")
    stale_windows.unlink()

    arm_folder = matrix / "reports-computer-use-linux-arm64-12-2-sha"
    (arm_folder / "native-linux").mkdir()
    with pytest.raises(ValueError, match="native-linux"):
        gate.native(arm_folder, "linux-arm64")


@pytest.mark.usefixtures("matrix")
def test_rust_hashes_rejects_symlink_and_missing_inputs() -> None:
    crate_root = Path("packages/computer-use/native/linux/bridge-rs")
    link = crate_root / "tests/linked.rs"
    link.symlink_to(crate_root / "Cargo.toml")
    with pytest.raises(ValueError, match=r"tests/linked\.rs"):
        gate.rust_hashes(crate_root)
    link.unlink()

    cargo_toml = crate_root / "Cargo.toml"
    cargo_real = crate_root / "Cargo.toml.real"
    cargo_toml.rename(cargo_real)
    cargo_toml.symlink_to(cargo_real)
    with pytest.raises(ValueError, match=r"Cargo\.toml"):
        gate.rust_hashes(crate_root)
    cargo_toml.unlink()
    cargo_real.rename(cargo_toml)

    tests_dir = crate_root / "tests"
    tests_real = crate_root / "tests.real"
    tests_dir.rename(tests_real)
    with pytest.raises(ValueError, match="tests"):
        gate.rust_hashes(crate_root)
