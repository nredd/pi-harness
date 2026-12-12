"""Pin the real repository's policy, source classification and documented contracts.

References:
    ../../docs/coverage.md
"""

from __future__ import annotations

import ast
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from coverage_fixtures import (
    JS_SUFFIXES,
    ROOT,
    SCRIPT,
)

from coverage_accounting import (
    Counts,
    EnforcementChange,
    Exclusion,
    Package,
    Policy,
    Reclassification,
    Signal,
    VerificationHelper,
    account,
    audit_inventory,
    inventory,
    inventory_scopes,
    is_test_path,
    repository_files,
)


def test_session_pricing_is_registered_in_both_source_signals() -> None:
    """Keep pricing in both complete source signals without relaxing their zero caps.

    Parameters:
        None.
    Returns:
        None: Pricing is present in both signals and all enforced counters remain zero.
    Raises:
        AssertionError: A new runtime path is omitted, inventories drift or caps loosen.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    package = cfg.packages["session-kit"]
    owned = inventory(ROOT, package)
    path = "src/stats/pricing.ts"
    assert path in owned
    assert not any(Path(path).full_match(item.path) for item in package.exclusions)
    for name in ("primary", "bun"):
        signal = package.signals[name]
        assert path in (set(signal.files) if signal.files is not None else owned)
        assert signal.files is None
        for cap in signal.max_uncovered.values():
            assert cap.lines == cap.functions == cap.branches == cap.statements == 0


def test_serialized_policy_fields_have_descriptions() -> None:
    """Check every serialized field, including inherited and newly added declarations.

    Parameters:
        None.
    Returns:
        None: All serialized fields carry substantive descriptions.
    Raises:
        AssertionError: A policy field lacks its documented contract.
    """
    for model in [
        Counts,
        EnforcementChange,
        Exclusion,
        Signal,
        Package,
        Policy,
        Reclassification,
        VerificationHelper,
    ]:
        for name, field in model.model_fields.items():
            assert field.description, f"{model.__name__}.{name}"
            assert field.description.strip(), f"{model.__name__}.{name}"


def test_accounting_function_contracts_are_typed_and_sectioned() -> None:
    """Keep callable documentation in the required typed contract form.

    Parameters:
        None.
    Returns:
        None: Every source function has Parameters, Returns and Raises sections.
    Raises:
        AssertionError: A function contract is incomplete.
    """
    tests = Path(__file__).parent
    paths = [SCRIPT, tests / "coverage_fixtures.py", *tests.glob("test_coverage_*.py")]
    for path in paths:
        assert_documented_functions(path)


def assert_documented_functions(path: Path) -> None:
    """Validate every function's typed documentation without importing the module.

    Parameters:
        path (Path): Coverage implementation or regression test module.
    Returns:
        None: All declared callables satisfy the contract-documentation requirements.
    Raises:
        AssertionError: A function lacks a required section, parameter type or return annotation.
    """
    tree = ast.parse(path.read_text())
    for node in ast.walk(tree):
        if not isinstance(node, ast.FunctionDef):
            continue
        doc = ast.get_docstring(node)
        assert doc, node.name
        for section in ["Parameters:", "Returns:", "Raises:"]:
            assert section in doc, f"{node.name}: {section}"
        for arg in node.args.args:
            if arg.arg != "self":
                assert f"{arg.arg} (" in doc, f"{node.name}: {arg.arg}"
        assert node.returns is not None, node.name


def test_repository_owned_source_inventory_is_complete() -> None:
    """Scan the actual repository, including untracked nonignored TS and Python files.

    Parameters:
        None.
    Returns:
        None: Every executable candidate is measured, pending or explicitly excluded with a reason.
    Raises:
        AssertionError: Source exists outside reviewed coverage accounting.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    assert not audit_inventory(ROOT, cfg, repository_files(ROOT))


@pytest.mark.parametrize(
    "file",
    [
        "scripts/coverage_accounting.py",
        "tests/integration/harness/paths.py",
        "tests/integration/probes/anthropic-block-types.mjs",
        "tests/integration/probes/latency.ts",
        "tests/integration/probes/render.ts",
        "tests/integration/probes/session-kit-child-scope.ts",
        "tests/integration/probes/stack-resources.ts",
    ],
)
def test_reviewed_missing_source_is_explicitly_accounted(file: str) -> None:
    """Keep the review's identified executable source visible without inventing baselines.

    Parameters:
        file (str): Previously unaccounted executable repository path.
    Returns:
        None: A package owns the source: measured by a real producer.
    Raises:
        AssertionError: The source is omitted or treated as measured without a producer.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    owners = [
        package
        for package in cfg.packages.values()
        if Path(file).is_relative_to(package.root)
        and Path(file).relative_to(package.root).as_posix() in inventory(ROOT, package)
    ]
    assert owners, file
    # Python has a pytest-cov LCOV producer and, since #377, every probe runs in process under
    # `check-probes`: each is measured and enforced at 0/0 like every owned package.
    assert all(
        package.status == "measured"
        and package.goal == "100-percent"
        and package.signals["primary"].enforcement == "enforced"
        for package in owners
    )


def test_providers_are_measured_in_the_goal_at_zero() -> None:
    """Hold the synthetic providers and auth preloads to the enforced 0/0 goal (#378).

    Parameters:
        None.
    Returns:
        None: Every provider source is owned by one enforced primary signal with zero budgets.
    Raises:
        AssertionError: A provider leaves the inventory, the goal or the zero budget.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    providers = cfg.packages["providers"]
    sources = {
        path.name
        for path in (ROOT / "tests/integration/providers").iterdir()
        if path.suffix in {".ts", ".mjs"}
        and not path.name.endswith(".test.ts")
        and path.name != "vitest.config.ts"
    }
    assert inventory(ROOT, providers) == sources
    assert providers.status == "measured"
    assert providers.goal == "100-percent"
    primary = providers.signals["primary"]
    assert primary.enforcement == "enforced"
    assert {os: (budget.lines, budget.functions) for os, budget in primary.max_uncovered.items()} == {
        "darwin": (0, 0),
        "linux": (0, 0),
    }
    helpers = {helper.path for helper in cfg.verification_helpers}
    assert not any(path.startswith("tests/integration/providers/") for path in helpers)


def test_root_script_helpers_are_measured_by_import_audit_at_zero() -> None:
    """Hold the root `scripts/` Node helpers to the enforced import-audit 0/0 goal (#379).

    Parameters:
        None.
    Returns:
        None: The launcher, path preflight and router fixture are owned, measured and not helpers.
    Raises:
        AssertionError: A root script falls back to a verification-helper row or leaves the goal.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    audit = cfg.packages["import-audit"]
    configs = {
        path.relative_to(ROOT).as_posix()
        for pattern in [
            "packages/*/vitest*.config.ts",
            "tests/integration/*/vitest.config.ts",
            "tests/inprocess/vitest.config.ts",
            "scripts/vitest.config.ts",
            "tests/lib/vitest.config.ts",
        ]
        for path in ROOT.glob(pattern)
    }
    assert inventory(ROOT, audit) == {
        "scripts/check-commit-messages.mjs",
        "scripts/check-test-matchers.ts",
        "scripts/check-test-tempdirs.mjs",
        "scripts/import_audit.ts",
        "scripts/merge-pr.ts",
        "scripts/router_contract.mjs",
        "scripts/run-vitest.ts",
        "scripts/vitest-package.ts",
        *configs,
    }
    assert len(configs) == 18, configs
    assert "coverage-configurations" not in cfg.packages
    assert audit.goal == "100-percent"
    primary = audit.signals["primary"]
    assert primary.enforcement == "enforced"
    assert {os: (budget.lines, budget.functions) for os, budget in primary.max_uncovered.items()} == {
        "darwin": (0, 0),
        "linux": (0, 0),
    }
    helpers = {helper.path for helper in cfg.verification_helpers}
    assert {"scripts/router_contract.test.mjs"} == {
        path for path in helpers if path.startswith("scripts/") and "/" not in path.removeprefix("scripts/")
    }


@pytest.mark.parametrize(
    ("package", "report"),
    [("probes", "coverage/bun/lcov.info"), ("import-audit", "scripts/coverage/bun/lcov.info")],
)
def test_helper_bun_signals_are_independent_full_source_at_zero(package: str, report: str) -> None:
    """Pin both helper signals without a compatibility subset or unsupported cells.

    Parameters:
        package (str): Source-complete helper producer.
        report (str): Report path relative to its policy root.
    Returns:
        None: Every counter is enforced at zero on both OSes, independently from primary.
    Raises:
        AssertionError: A helper loses source, a reporter, an OS floor or explicit enforcement.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    entry = cfg.packages[package]
    bun = entry.signals["bun"]
    assert entry.status == "measured"
    assert entry.goal == "100-percent"
    assert not entry.exclusions
    assert bun.report == report
    assert bun.report != entry.signals["primary"].report
    assert bun.enforcement == "enforced"
    assert bun.files is None
    assert not bun.skip_os
    assert not bun.skip_hosts
    assert not bun.gate
    assert bun.reporters == ["text", "lcov", "json-summary"]
    assert set(bun.max_uncovered) == {"darwin", "linux"}
    for counts in bun.max_uncovered.values():
        assert counts.lines == counts.functions == counts.branches == counts.statements == 0


def published_path(relative: Path, patterns: list[str]) -> bool:
    """Match this package's explicit files entries, including recursively included directories.

    Parameters:
        relative (Path): Package-relative source file.
        patterns (list[str]): Actual npm files entries from the computer-use manifest.
    Returns:
        bool: Whether the manifest explicitly distributes this source path.
    Raises:
        None.
    """
    return any(
        not pattern.startswith("!") and (relative.full_match(pattern) or relative.is_relative_to(pattern))
        for pattern in patterns
    )


def test_shipped_computer_javascript_is_pending_production_not_verification() -> None:
    """Tie shipped JavaScript classification to the real npm publication manifest.

    Parameters:
        None.
    Returns:
        None: Every shipped JS source file is owned pending production source, never a helper.
    Raises:
        AssertionError: Shipped setup, build or runtime source is misclassified.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    package = cfg.packages["computer-use"]
    directory = ROOT / package.root
    manifest = json.loads((directory / "package.json").read_text())
    owned = inventory(ROOT, package)
    helpers = {helper.path for helper in cfg.verification_helpers}
    shipped = {
        Path(path).relative_to(package.root).as_posix()
        for path in repository_files(ROOT)
        if Path(path).is_relative_to(package.root)
        and Path(path).suffix in JS_SUFFIXES
        and published_path(Path(path).relative_to(package.root), manifest["files"])
    }
    assert "scripts/setup-helper.mjs" in shipped
    assert "scripts/build-native.mjs" in shipped
    assert "src/platform/macos/helper-path.mjs" in shipped
    assert package.status == "pending"
    assert package.goal == "excluded"
    assert "Owner explicitly excludes computer-use" in package.goal_reason
    assert shipped.issubset(owned)
    assert not {(Path(package.root) / path).as_posix() for path in shipped} & helpers


def test_async_helper_is_independently_measured_at_zero() -> None:
    """Keep the full async helper measured separately from the runtime inventory.

    Parameters:
        None.
    Returns:
        None: The exact source, mandatory report and per-OS zero caps stay pinned.
    Raises:
        AssertionError: The helper disappears, rejoins verification exclusions or loses enforcement.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    package = cfg.packages["computer-use-async"]
    assert package.status == "measured"
    assert package.goal == "report-only"
    assert package.root == "packages/computer-use"
    assert package.owned == ["tests/fixtures/check-async.mjs"]
    assert not package.exclusions
    assert "tests/fixtures/check-async.mjs" not in inventory(ROOT, cfg.packages["computer-use-vitest"])
    assert not any(helper.path.endswith("/check-async.mjs") for helper in cfg.verification_helpers)
    signal = package.signals["primary"]
    assert signal.report == "coverage/async/lcov.info"
    assert signal.enforcement == "report-only"
    assert signal.reason.strip()
    assert not signal.skip_hosts
    assert not signal.gate
    assert set(signal.max_uncovered) == {"darwin", "linux"}
    for counts in signal.max_uncovered.values():
        assert counts.lines == counts.functions == counts.branches == 0
    manifest = json.loads((ROOT / package.root / "package.json").read_text())
    assert "npm run test:async" in manifest["scripts"]["check"]
    assert "--config vitest.async.config.ts --coverage" in manifest["scripts"]["test:async"]


@pytest.mark.parametrize(("runner_os", "host"), [("darwin", "macos"), ("linux", "ubuntu")])
def test_async_helper_missing_host_report_fails(tmp_path: Path, runner_os: str, host: str) -> None:
    """Reject missing selected-host artifacts instead of reporting a false zero.

    Parameters:
        tmp_path (Path): Empty report-artifact directory.
        runner_os (str): Declared measurement platform.
        host (str): Selected CI guest class.
    Returns:
        None: Every declared host fails accounting without its async report.
    Raises:
        AssertionError: Missing coverage is silently skipped or represented by zero counters.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    cfg.packages = {"computer-use-async": cfg.packages["computer-use-async"]}
    results, errors = account(ROOT, cfg, runner_os, tmp_path, host=host)
    assert results == []
    assert len(errors) == 1
    assert errors[0].startswith("computer-use-async/primary:")
    assert "coverage/async/lcov.info" in errors[0]


def test_subagents_runtime_scripts_are_measured_at_zero() -> None:
    """Keep the complete runtime script measured by a mandatory zero-floor producer.

    Parameters:
        None.
    Returns:
        None: Actual sources, CI command and per-OS counters remain pinned.
    Raises:
        AssertionError: A script becomes an unmeasured helper or loses its producer.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    package = cfg.packages["subagents-runtime-tooling"]
    assert package.status == "measured"
    assert package.goal == "100-percent"
    assert package.root == "packages/subagents"
    assert package.owned == ["scripts/build-runtime.mjs"]
    assert not package.exclusions
    assert not any(
        helper.path.startswith("packages/subagents/scripts/") for helper in cfg.verification_helpers
    )
    signal = package.signals["primary"]
    assert signal.report == "coverage/runtime-build-tooling/lcov.info"
    assert signal.enforcement == "enforced"
    assert signal.reporters == ["text", "lcov", "json-summary"]
    assert not signal.skip_hosts
    assert not signal.skip_os
    assert not signal.gate
    assert set(signal.max_uncovered) == {"darwin", "linux"}
    for counts in signal.max_uncovered.values():
        assert counts.lines == counts.functions == counts.branches == counts.statements == 0
    manifest = json.loads((ROOT / package.root / "package.json").read_text())
    assert "npm run test:runtime-build" in manifest["scripts"]["check"]
    assert manifest["scripts"]["test:runtime-build"] == (
        "node ../../scripts/run-vitest.ts node --config vitest.runtime-build.config.ts --coverage"
    )


@pytest.mark.parametrize(("runner_os", "host"), [("darwin", "macos"), ("linux", "ubuntu")])
def test_subagents_runtime_scripts_missing_host_report_fails(
    tmp_path: Path, runner_os: str, host: str
) -> None:
    """Reject absent runtime-script producer data on every selected host.

    Parameters:
        tmp_path (Path): Empty artifact root, not the real producer directory.
        runner_os (str): Declared measurement platform.
        host (str): Selected CI guest class.
    Returns:
        None: No missing report can be represented by zero counters.
    Raises:
        AssertionError: Missing producer data silently passes accounting.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    cfg.packages = {"subagents-runtime-tooling": cfg.packages["subagents-runtime-tooling"]}
    results, errors = account(ROOT, cfg, runner_os, tmp_path, host=host)
    assert results == []
    assert len(errors) == 1
    assert errors[0].startswith("subagents-runtime-tooling/primary:")
    assert "coverage/runtime-build-tooling/lcov.info" in errors[0]


def test_unshipped_computer_checks_have_individual_verification_reasons() -> None:
    """Require concrete classifications for every non-shipped computer-use check harness.

    Parameters:
        None.
    Returns:
        None: All current check scripts have per-file verification reasons.
    Raises:
        AssertionError: A verification script is omitted or represented by a blanket rule.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    directory = ROOT / "packages/computer-use"
    manifest = json.loads((directory / "package.json").read_text())
    helpers = {helper.path: helper.reason for helper in cfg.verification_helpers}
    measured = {
        (Path(cfg.packages["computer-use-async"].root) / path).as_posix()
        for package in ["computer-use-async", "computer-use-vitest"]
        for path in inventory(ROOT, cfg.packages[package])
    }
    unclassified = [
        relative
        for path in directory.glob("scripts/check-*.mjs")
        if not published_path(path.relative_to(directory), manifest["files"])
        and not helpers.get(relative := path.relative_to(ROOT).as_posix(), "").strip()
        and relative not in measured
    ]
    assert not unclassified, unclassified


@pytest.mark.parametrize(
    "path",
    [
        "packages/computer-use/scripts/pi-cubench-agent.mjs",
        "packages/computer-use/tests/fixtures/linux-live.mjs",
    ],
)
def test_reviewed_javascript_harnesses_are_explicitly_classified(path: str) -> None:
    """Keep the independently reported omissions explicitly classified by exact filename.

    Parameters:
        path (str): Previously omitted JavaScript verification harness.
    Returns:
        None: An exact per-file helper declaration explains its non-production role.
    Raises:
        AssertionError: A known omission disappears from explicit classification.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    helpers = {helper.path: helper.reason for helper in cfg.verification_helpers}
    assert path not in helpers
    if path.endswith("pi-cubench-agent.mjs"):
        assert not (ROOT / path).exists()
    else:
        assert is_test_path(Path(path))
        assert (ROOT / path).is_file()


def test_pytest_conftest_is_a_conventional_test_file_without_an_exclusion() -> None:
    """Keep `tests/integration/conftest.py` in test scope (#386) instead of a `test-helper` exclusion.

    Parameters:
        None.
    Returns:
        None: Any `conftest.py` is test scope and `python-harness` declares no exclusions.
    Raises:
        AssertionError: Pytest fixture modules become implementation inventory or regain an exclusion.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    assert not cfg.packages["python-harness"].exclusions
    assert not cfg.packages["python-scripts"].exclusions
    assert is_test_path(Path("tests/integration/conftest.py"))
    assert not is_test_path(Path("tests/integration/harness/conftest_like.py"))


def test_ported_computer_suites_are_conventional_tests() -> None:
    """Keep the computer-use Vitest suites (#347) in test scope instead of helper classification.

    Parameters:
        None.
    Returns:
        None: Every pinned suite sits in its pinned directory and format with no stale helper entry.
    Raises:
        AssertionError: A pinned `test/*.test.mjs` suite is missing from `test/`, a pinned
            `tests/*.test.ts` suite is missing from `tests/`, a pinned stem exists in both, or a
            helper entry still names its old script.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    helpers = {helper.path for helper in cfg.verification_helpers}
    package = ROOT / "packages/computer-use"
    old_suites = {suite.name.removesuffix(".test.mjs") for suite in (package / "test").glob("*.test.mjs")}
    new_suites = {suite.name.removesuffix(".test.ts") for suite in (package / "tests").glob("*.test.ts")}
    # The 26 ported suites plus #551, #637, #672, #646 and #648, by stem and directory: each #871 slice
    # moves its stems from `in_test` to `in_tests`, so the pin proves where and in which format each lives.
    in_tests = {
        "bounded-output",
        "managed-browser-headless",
        "managed-browser-launch",
        "managed-browser-observe",
        "managed-browser-profile",
        "managed-browser-stuck",
        "tool-schemas",
    }
    in_test = {
        "act-outcomes",
        "app-policy",
        "async",
        "cleanup",
        "desktop-tools",
        "find-params",
        "invariants",
        "linux-build-scripts",
        "linux-live",
        "linux-native",
        "local-signing",
        "macos-helper-live",
        "macos-helper-path",
        "macos-native-pure",
        "macos-observe-target",
        "outline-store",
        "platform-linux",
        "platform-windows",
        "runtime-concurrency",
        "rust-coverage",
        "session-lifecycle",
        "swift-sdk",
        "unpaired-act",
        "windows-build-scripts",
        "wsl2-diagnostics",
    }
    assert in_test <= old_suites
    assert in_tests <= new_suites
    assert not in_tests & old_suites
    assert not in_test & new_suites
    for suite in [*(package / "test").glob("*.test.mjs"), *(package / "tests").glob("*.test.ts")]:
        assert is_test_path(suite.relative_to(ROOT))
    for moved in [
        "check-linux-build-scripts.mjs",
        "check-platform-linux.mjs",
        "check-cleanup.test.mjs",
        "check-linux-native.mjs",
        "check-macos-helper-live.mjs",
        "check-windows-build-scripts.mjs",
    ]:
        assert f"packages/computer-use/scripts/{moved}" not in helpers
        assert not (ROOT / "packages/computer-use/scripts" / moved).exists()


def test_unaudited_languages_are_owned_pending_or_tracked_unmeasured() -> None:
    """Pin the #694 classification of previously invisible Swift, shell and fork source.

    Parameters:
        None.
    Returns:
        None: Every Swift/shell/PowerShell file is inventoried or test scope, and forks stay tracked.
    Raises:
        AssertionError: A language slipped out of the inventory or the fork skip lost its issue.
    """
    cfg = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    covered = {file for scope in inventory_scopes(ROOT, cfg).values() for file in scope}
    trees = [tree.path for tree in cfg.unmeasured_trees]
    files = repository_files(ROOT)
    for suffix in (".swift", ".sh", ".ps1"):
        for file in {
            f for f in files if f.endswith(suffix) and not any(Path(f).is_relative_to(t) for t in trees)
        }:
            assert file in covered or is_test_path(Path(file)), file
    assert "packages/computer-use/native/macos/agent_cursor_tests.swift" not in covered
    assert not (ROOT / "packages/computer-use/scripts/make-signing-cert.sh").exists()
    assert "packages/computer-use/scripts/make-signing-cert.mjs" in covered
    assert "scripts/merge-pr.sh" in covered
    assert cfg.packages["shell-scripts"].status == "pending"
    assert "#695" in cfg.packages["shell-scripts"].note
    assert [(t.path, t.issue) for t in cfg.unmeasured_trees] == [("forks", 693)]


INERT_BY_DECISION = {
    ".github/actions/report-plan/action.yml",
    ".github/actions/setup-ci-tools/action.yml",
    ".github/workflows/ci.yml",
    ".github/workflows/coverage-publish.yml",
    ".github/workflows/forks.yml",
    ".github/workflows/installer.yml",
    ".github/workflows/native-helper.yml",
    ".github/workflows/promote-stack.yml",
    ".github/workflows/publish.yml",
    ".github/workflows/runner-rescue.yml",
    ".github/workflows/runner-smoke.yml",
    ".github/workflows/runtime-graph.yml",
    ".github/workflows/upstream-smoke.yml",
    "Makefile",
    "tests/integration/Makefile",
    "packages/computer-use/Makefile",
}


def test_makefiles_and_yaml_are_inert_by_decision_until_695() -> None:
    """Pin the Makefiles and YAML the audit treats as inert, so adding one is a deliberate choice.

    Parameters:
        None.
    Returns:
        None: The tracked Makefile and YAML set equals the pinned list (#695).
    Raises:
        AssertionError: A new Makefile or workflow appeared, or one was removed, without updating the pin.
    """
    found = {
        file
        for file in repository_files(ROOT)
        if not file.startswith("forks/")
        and (Path(file).name == "Makefile" or Path(file).suffix in {".yml", ".yaml"})
    }
    assert found == INERT_BY_DECISION
    doc = (ROOT / "docs/coverage.md").read_text()
    assert "inert by decision" in doc
    assert "#695" in doc
