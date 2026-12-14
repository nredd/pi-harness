"""Validate zero-counter ESM facades without exempting executable source.

References:
    ../../docs/coverage.md
    https://istanbul.js.org/
"""

from __future__ import annotations

import json
import shutil
import subprocess
import textwrap
from pathlib import Path

import pytest
from coverage_fixtures import commit_base, policy, setup_report
from pydantic import ValidationError

from coverage_accounting import Exclusion, Policy, check_inventory_ratchet, git_read, inventory

ROOT = Path(__file__).resolve().parents[2]
FACADES = ["src/index.ts", "src/interactive-ui.ts"]
INSTRUMENT = textwrap.dedent("""
import { readFileSync } from 'node:fs';
import { createInstrumenter } from '@vitest/istanbul-lib-instrument';
import { transformSync } from 'esbuild';
const result = {};
for (const file of process.argv.slice(1)) {
  const source = readFileSync(file, 'utf8');
  const compiled = transformSync(source, { loader: 'ts', format: 'esm', target: 'es2022' }).code;
  result[file] = { compiled, maps: [] };
  for (const code of [source, compiled]) {
    const instrumenter = createInstrumenter({ esModules: true, parserPlugins: ['typescript'] });
    instrumenter.instrumentSync(code, file);
    const coverage = instrumenter.lastFileCoverage();
    result[file].maps.push({
      statements: Object.keys(coverage.statementMap).length,
      functions: Object.keys(coverage.fnMap).length,
      branches: Object.keys(coverage.branchMap).length
    });
  }
}
process.stdout.write(JSON.stringify(result));
""")


def facade(path: str = "src/index.ts") -> Exclusion:
    """Declare one fixture-local facade with a substantive classification reason.

    Parameters:
        path (str): Exact package-relative TypeScript source path.
    Returns:
        Exclusion: Validated non-executable facade classification.
    Raises:
        ValidationError: The declaration is not an exact TypeScript path.
    """
    return Exclusion(
        path=path,
        kind="non-executable-facade",
        reason="Static ESM re-export only; the target implementation remains owned and measured.",
    )


def test_real_facades_have_zero_istanbul_counters_in_source_and_emitted_esm() -> None:
    """Inspect real TypeScript and emitted ESM, not invented LCOV zero records.

    Parameters:
        None.
    Returns:
        None: Both source and compiled module shapes have zero Istanbul counters.
    Raises:
        AssertionError: Node is absent or a facade gains an executable counter.
        subprocess.CalledProcessError: Real compilation or instrumentation fails.
    """
    node = shutil.which("node")
    assert node
    paths = [str(ROOT / "packages/plan-mode" / path) for path in FACADES]
    paths.append(str(ROOT / "packages/dev-tools/src/core/index.ts"))
    paths.append(str(ROOT / "packages/session-kit/src/stats/library.ts"))
    paths.append(str(ROOT / "packages/dynamic-workflows/src/index.ts"))
    result = json.loads(
        subprocess.check_output(
            [node, "--input-type=module", "-e", INSTRUMENT, *paths],
            cwd=ROOT,
            text=True,
            stderr=subprocess.STDOUT,
        )
    )
    assert set(result) == set(paths)
    for value in result.values():
        assert "export" in value["compiled"]
        assert value["maps"] == [{"statements": 0, "functions": 0, "branches": 0}] * 2


def test_session_kit_facade_preserves_parent_membership_ratchet(tmp_path: Path) -> None:
    """Require the exact library facade receipt without hiding its executable targets.

    Parameters:
        tmp_path (Path): Disposable Git history reconstructed from the parent policy and file list.
    Returns:
        None: Only the validated static facade leaves owned membership; the Bun scope is unchanged.
    Raises:
        AssertionError: A target disappears, the facade is executable or its ledger entry is unnecessary.
        OSError: An attributed source file cannot be read.
    """
    snapshot = json.loads((ROOT / "scripts/tests/fixtures/coverage/session-kit-bun-base.json").read_text())
    assert snapshot["source_revision"] == "57a0c58071bcb85f08c90142991e5e45c3ad8b5b"
    base = Policy.model_validate(snapshot["policy"])
    for name in snapshot["tracked_paths"]:
        target = tmp_path / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / name, target)
    commit_base(tmp_path, base)
    revision = git_read(tmp_path, ["rev-parse", "HEAD"]).strip()
    current = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    current.packages = {"session-kit": current.packages["session-kit"]}
    current.reclassifications = [
        entry for entry in current.reclassifications if entry.package == "session-kit"
    ]
    shutil.copytree(
        ROOT / "packages/session-kit/src", tmp_path / "packages/session-kit/src", dirs_exist_ok=True
    )
    package = current.packages["session-kit"]
    owned = inventory(tmp_path, package)
    assert "src/stats/library.ts" not in owned
    assert {"src/stats/aggregate.ts", "src/stats/load.ts", "src/stats/snapshot.ts"} <= owned
    assert package.signals["bun"].files is None
    assert set(base.packages["session-kit"].signals["bun"].files or []) <= owned
    assert {(entry.signal, entry.path) for entry in current.reclassifications} == {
        ("owned", "packages/session-kit/src/stats/library.ts")
    }
    check_inventory_ratchet(tmp_path, current, base, revision)
    without_receipt = current.model_copy(deep=True)
    without_receipt.reclassifications = []
    with pytest.raises(ValueError, match="Inventory ratchet requires"):
        check_inventory_ratchet(tmp_path, without_receipt, base, revision)
    library = tmp_path / "packages/session-kit/src/stats/library.ts"
    library.write_text(library.read_text() + '\nimport "./side-effect.ts";\n')
    with pytest.raises(ValueError, match="contains more than static re-exports"):
        inventory(tmp_path, package)


@pytest.mark.parametrize(
    "source",
    [
        'export { default } from "./implementation.js";\n',
        'export { run, type RunOptions, type RunResult, } from "./process.ts";\n',
        "export { menu as showMenu, other } from './menu.js';\n",
        'export type { Shape } from "./shape.js";\nexport { make, type Made } from "./make.js";\n',
        'export { type Only, run } from "./only.js";\n',
        'export { one } from "./one.js";\nexport { two } from "./two.js";\n',
    ],
)
def test_static_named_reexports_are_classified(tmp_path: Path, source: str) -> None:
    """Accept only the deliberately narrow facade grammar.

    Parameters:
        tmp_path (Path): Disposable source root.
        source (str): Static local ESM named re-export declarations.
    Returns:
        None: The validated facade has no executable coverage requirement.
    Raises:
        AssertionError: A genuine facade is treated as executable source.
    """
    setup_report(tmp_path)
    (tmp_path / "packages/example/src/index.ts").write_text(source)
    package = policy().packages["example"]
    package.exclusions = [facade()]
    assert not inventory(tmp_path, package)


@pytest.mark.parametrize(
    "addition",
    [
        'console.log("reachable");',
        "export const initialized = run();",
        "export function reachable() { return 1; }",
        'import "./side-effect.js";',
        "export default (() => 1)();",
        '/* export { fake } from "./fake.js"; */ run();',
        'export { injected } from "./module.js" with { type: run() };',
        ";",
    ],
)
def test_executable_addition_invalidates_facade(tmp_path: Path, addition: str) -> None:
    """Fail closed when an inventoried facade gains anything beyond static re-exports.

    Parameters:
        tmp_path (Path): Disposable source root.
        addition (str): Executable or unsupported syntax appended to a valid facade.
    Returns:
        None: Source-shape changes invalidate the classification before report consumption.
    Raises:
        AssertionError: An executable source addition escapes coverage accounting.
    """
    setup_report(tmp_path)
    source = tmp_path / "packages/example/src/index.ts"
    source.write_text('export { default } from "./implementation.js";\n' + addition)
    package = policy().packages["example"]
    package.exclusions = [facade()]
    with pytest.raises(ValueError, match="contains more than static re-exports"):
        inventory(tmp_path, package)


@pytest.mark.parametrize("path", ["src/*.ts", "../outside.ts", "/absolute.ts", "src/runtime.js"])
def test_facade_requires_exact_typescript_path(path: str) -> None:
    """Reject broad or escaping classifications at schema validation.

    Parameters:
        path (str): Invalid facade path declaration.
    Returns:
        None: Only exact package-relative TypeScript paths are accepted.
    Raises:
        AssertionError: An invalid declaration passes validation.
    """
    with pytest.raises(ValidationError, match="exact package-relative TypeScript path"):
        facade(path)


def test_actual_policy_facade_receipts_preserve_integration_base_ratchet(tmp_path: Path) -> None:
    """Require exact facade membership receipts against the real integration base policy.

    Parameters:
        tmp_path (Path): Disposable Git history reconstructed from the attributed base inventory.
    Returns:
        None: Both owned paths and the affected Bun subset pass only with their explicit ledger entries.
    Raises:
        AssertionError: Missing receipts bypass the inventory ratchet or valid receipts fail.
        subprocess.CalledProcessError: The recorded integration base cannot be read.
    """
    snapshot = json.loads(
        (ROOT / "scripts/tests/fixtures/coverage/plan-mode-integration-base.json").read_text()
    )
    assert snapshot["source_revision"] == "71b0aea29173d56b181551b7579ff7557c500a24"
    base = Policy.model_validate(snapshot["policy"])
    # Preserve historical path membership in real Git without depending on an unmerged PR object.
    # Contents here are current source bytes; this fixture tests membership, not historical behavior.
    for name in snapshot["tracked_paths"]:
        target = tmp_path / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / name, target)
    commit_base(tmp_path, base)
    revision = git_read(tmp_path, ["rev-parse", "HEAD"]).strip()
    current = Policy.model_validate_json((ROOT / "coverage/policy.json").read_text())
    current.packages = {"plan-mode": current.packages["plan-mode"]}
    current.reclassifications = [entry for entry in current.reclassifications if entry.package == "plan-mode"]
    shutil.copytree(ROOT / "packages/plan-mode/src", tmp_path / "packages/plan-mode/src", dirs_exist_ok=True)
    expected = {
        ("owned", "packages/plan-mode/src/index.ts"),
        ("owned", "packages/plan-mode/src/interactive-ui.ts"),
        ("bun", "packages/plan-mode/src/interactive-ui.ts"),
    }
    assert {
        (entry.signal, entry.path) for entry in current.reclassifications if entry.package == "plan-mode"
    } == expected
    # This historical pre-main policy anchors source membership, not hosted budgets.
    # The CLI separately ratchets budgets against the actual PR base (origin/main).
    check_inventory_ratchet(tmp_path, current, base, revision)
    without_receipts = current.model_copy(deep=True)
    without_receipts.reclassifications = []
    with pytest.raises(ValueError, match="Inventory ratchet requires"):
        check_inventory_ratchet(tmp_path, without_receipts, base, revision)
    for signal, path in expected:
        missing_one = current.model_copy(deep=True)
        missing_one.reclassifications = [
            entry
            for entry in missing_one.reclassifications
            if not (entry.package == "plan-mode" and entry.signal == signal and entry.path == path)
        ]
        with pytest.raises(ValueError, match="Inventory ratchet requires"):
            check_inventory_ratchet(tmp_path, missing_one, base, revision)
