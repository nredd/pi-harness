"""Package boundaries apply even when a root directory has been deleted."""

from __future__ import annotations

import io
import json
import runpy
import subprocess
import tarfile
from pathlib import Path

import pytest

from scripts import packages
from scripts.packages import check_package


@pytest.mark.parametrize(
    "target",
    [
        "../../scripts/packages.py",
        "../../tests/other.ts",
        "../../tests/inprocess/x",
        "../../tests/integration/x",
    ],
)
def test_root_call(tmp_path: Path, target: str) -> None:
    package = tmp_path / "packages/test-lib"
    package.mkdir(parents=True)
    (package / "package.json").write_text(json.dumps({"scripts": {"test": f"node {target}"}}))
    with pytest.raises(ValueError, match="root dependency"):
        check_package(package)


@pytest.mark.parametrize(
    ("file", "source"),
    [
        ("tests/fixture.ts", 'export * from "../../../tests/lib/index.ts"'),
        (
            "scripts/build.mjs",
            'readFileSync(join(import.meta.dirname, "..", "..", "..", "scripts", "job.py"))',
        ),
        ("tsconfig.json", '{"extends":"../../tests/base.json"}'),
        ("Makefile", "check:\n\t$(MAKE) -C ../.. check-contracts"),
        ("Makefile", "check:\n\t$(MAKE) check-context"),
        ("Makefile", "check:\n\tpython $(ROOT)/scripts/coverage.py"),
        ("package.json", '{"scripts":{"test":"npm run verify --prefix ../.."}}'),
        ("package.json", '{"scripts":{"test":"uv run python -m scripts.packages check"}}'),
        ("tests/a.ts", 'await import("../../../tests/fixture.ts")'),
        ("tests/a.ts", r'const path = "..\\..\\..\\scripts\\check.py"'),
        ("tests/a.ts", 'await import("#tests/other.ts")'),
        ("scripts/build.mjs", 'readFileSync("../../tests/data.json")'),
        ("scripts/build.cjs", 'require("node:fs").readFileSync("../../tests/data.json")'),
        ("scripts/build.mjs", 'import {readFile} from "node:fs/promises"; readFile("../../scripts/job.py")'),
        ("scripts/build.mjs", 'await readFile(join("..", "..", "scripts", "installer.py"))'),
        ("scripts/build.mjs", 'spawnSync("python", ["../../scripts/doctor.py"])'),
        ("scripts/build.py", 'Path("../../tests/data.json").read_text()'),
        ("tests/check.py", "from scripts import doctor"),
        ("scripts/pack.py", "import json, scripts.coverage as coverage"),
        ("scripts/pack.py", "from tests.test_packages import sample"),
    ],
)
def test_indirect_call(tmp_path: Path, file: str, source: str) -> None:
    package = tmp_path / "packages/example"
    path = package / file
    path.parent.mkdir(parents=True)
    path.write_text(source)
    with pytest.raises(ValueError, match="root dependency"):
        check_package(package)


def test_file_urls_and_symlinks(tmp_path: Path) -> None:
    package = tmp_path / "packages/example"
    package.mkdir(parents=True)
    path = package / "node.mjs"
    path.write_text(f'import "{(tmp_path / "tests/test.ts").as_uri()}"')
    with pytest.raises(ValueError, match="tests"):
        check_package(package)
    path.unlink()
    path.symlink_to("../../scripts/deleted.py")
    with pytest.raises(ValueError, match="scripts"):
        check_package(package)


def test_local_scripts_comments_and_test_lib(tmp_path: Path) -> None:
    package = tmp_path / "packages/example"
    package.mkdir(parents=True)
    (package / "package.json").write_text('{"scripts":{"build":"node scripts/build-runtime.mjs"}}')
    (package / "test.ts").write_text('// no ../../tests/tool.ts\nimport "@nredd/pi-test-lib/clock"')
    (package / "Makefile").write_text("include ../../Makefile")
    (package / "local.py").write_text("from .scripts import build\nfrom . import tests\nimport json")
    nested = package / "src/nested/loader.ts"
    nested.parent.mkdir(parents=True)
    nested.write_text('import "../../tests/fixture.ts"\nreadFileSync("./scripts/build-runtime.mjs")')
    check_package(package)


@pytest.fixture
def sample(tmp_path: Path) -> tuple[Path, dict]:
    package = tmp_path / "packages/example"
    package.mkdir(parents=True)
    data = {
        "name": "@nredd/pi-example",
        "version": "1.0.0",
        "files": ["dist", "skills"],
        "exports": {
            ".": {"types": "./dist/index.d.ts", "import": "./dist/index.js"},
            "./private": None,
            "./lib/*": "./dist/*.js",
        },
        "pi": {"skills": ["./skills"], "extensions": ["./dist/index.js"]},
    }
    (package / "package.json").write_text(json.dumps(data))
    (package / "LICENSE").write_text("MIT")
    return package, data


def pack(package: Path, data: dict, *, extra: str = "dist/index.js", skip: str = "", more: str = "") -> Path:
    path = package.parent / "fixture.tgz"
    with tarfile.open(path, "w:gz") as stream:
        for name in [
            "package.json",
            "README.md",
            "LICENSE",
            "dist/index.d.ts",
            "skills/demo/SKILL.md",
            extra,
            more,
        ]:
            if name in ("", skip):
                continue
            info = tarfile.TarInfo(f"package/{name}")
            raw = json.dumps(data).encode() if name == "package.json" else b"MIT"
            info.size = len(raw)
            stream.addfile(info, io.BytesIO(raw))
    return path


def test_real_archive_declarations(sample: tuple[Path, dict]) -> None:
    package, data = sample
    packages.archive(package, pack(package, data))


@pytest.mark.parametrize(
    ("extra", "skip", "message"),
    [
        ("../dist/index.js", "", "unsafe"),
        ("dist/index.d.ts", "", "duplicate"),
        ("tests/dev.ts", "", "development"),
        ("dist/unrelated.js", "", "dist/index.js"),
        ("dist/index.js", "skills/demo/SKILL.md", "skills"),
        ("dist/index.js", "LICENSE", "LICENSE"),
    ],
)
def test_archive_rejections(sample: tuple[Path, dict], extra: str, skip: str, message: str) -> None:
    package, data = sample
    with pytest.raises(ValueError, match=message):
        packages.archive(package, pack(package, data, extra=extra, skip=skip))


def test_archive_wildcard_obliges_every_matching_source(sample: tuple[Path, dict]) -> None:
    package, data = sample
    data["files"] = ["dist", "skills", "native/src/*.swift"]
    (package / "package.json").write_text(json.dumps(data))
    with pytest.raises(ValueError, match="selects nothing"):
        packages.archive(package, pack(package, data))
    (package / "native/src").mkdir(parents=True)
    (package / "native/src/a.swift").write_text("MIT")
    (package / "native/src/._a.swift").write_text("AppleDouble")
    with pytest.raises(ValueError, match=r"missing \['native/src/a\.swift'\]"):
        packages.archive(package, pack(package, data))
    packages.archive(package, pack(package, data, more="native/src/a.swift"))


def test_wrong_manifest_or_license(sample: tuple[Path, dict]) -> None:
    package, data = sample
    with pytest.raises(ValueError, match="manifest"):
        packages.archive(package, pack(package, {**data, "version": "2.0.0"}))
    (package / "LICENSE").write_text("Other")
    with pytest.raises(ValueError, match="LICENSE"):
        packages.archive(package, pack(package, data))


def test_tracked_binary_and_ordinary_relative_file(tmp_path: Path) -> None:
    folder = tmp_path / "packages/demo"
    folder.mkdir(parents=True)
    source = folder / "index.ts"
    source.write_text('import "./tests/example.ts";')
    check_package(folder)
    source.write_bytes(b"\x7fELF")
    with pytest.raises(ValueError, match="executable"):
        check_package(folder)


def test_manifest_rejects_bad_identity_and_dependencies(sample: tuple[Path, dict]) -> None:
    package, data = sample
    lock = {str(package): {"version": "1.0.0"}, "packages/other": {"version": "1.0.0"}}
    data["scripts"] = {"check": "npm test", "test": "vitest", "typecheck": "tsc", "test:bun": "bun"}
    for fields, match in [
        ({"name": "wrong"}, "name"),
        ({"scripts": {}}, "verification"),
        ({"pi": {}, "exports": {}}, "extensions"),
        ({"dependencies": {"@nredd/pi-test-lib": "0.0.0"}}, "shipped"),
        ({"devDependencies": {"@nredd/pi-other": "*"}}, "workspace version"),
    ]:
        with pytest.raises(ValueError, match=match):
            packages.check_manifest(package, {**data, **fields}, lock)
    data["devDependencies"] = {"@nredd/pi-other": "1.0.0", "public-dep": "^2"}
    packages.check_manifest(package, data, lock)


def test_runtime_consumer_keeps_its_registry_pin_while_a_new_sampler_is_prepared(
    sample: tuple[Path, dict],
) -> None:
    package, data = sample
    sampler = "@nredd/pi-resource-sampler"
    data["scripts"] = dict.fromkeys(("check", "test", "test:bun", "typecheck"), "vitest")
    data["dependencies"] = {sampler: "0.3.0", "public-dep": "^2"}
    lock = {str(package): {"version": "1.0.0"}, "packages/resource-sampler": {"version": "0.3.1"}}
    nested = f"{package}/node_modules/{sampler}"
    with pytest.raises(ValueError, match="published"):
        packages.check_manifest(package, data, lock)
    lock[nested] = {"version": "0.3.0"}
    packages.check_manifest(package, data, lock)
    for version in ("^0.3.0", "0.3.1"):
        data["dependencies"][sampler] = version
        with pytest.raises(ValueError, match="published"):
            packages.check_manifest(package, data, lock)


def test_external_resources_and_invalid_entry_types() -> None:
    packages.validate_entries({"pi": {"extensions": ["npm:owned"]}}, set(), Path("test.tgz"))
    with pytest.raises(ValueError, match="Invalid entry"):
        packages.validate_entries({"bin": False}, set(), Path("test.tgz"))


def test_changelog_errors_are_read_only(tmp_path: Path) -> None:
    folder = tmp_path / "changes"
    folder.mkdir()
    fragment = folder / "8.added.md"
    log = tmp_path / "CHANGELOG.md"
    log.write_text("## Unreleased\n")
    fragment.write_text("- No issue\n")
    with pytest.raises(ValueError, match="bullet"):
        packages.fold(tmp_path, write=True)
    fragment.write_text("- New feature ([#8](https://github.com/nredd/pi-harness/issues/8))\n")
    with pytest.raises(ValueError, match="Unreleased"):
        packages.fold(tmp_path, write=True)
    fragment.rename(folder / "8.wrong.md")
    with pytest.raises(ValueError, match="invalid"):
        packages.fold(tmp_path, write=True)
    assert log.read_text() == "## Unreleased\n"
    log.unlink()
    log.symlink_to(tmp_path / "elsewhere")
    with pytest.raises(ValueError, match="linked"):
        packages.fold(tmp_path)


@pytest.fixture
def workspace(sample: tuple[Path, dict], monkeypatch: pytest.MonkeyPatch) -> Path:
    package, data = sample
    monkeypatch.chdir(package.parents[1])
    data["scripts"] = {"check": "npm test", "test": "vitest", "typecheck": "tsc", "test:bun": "bun"}
    (package / "package.json").write_text(json.dumps(data))
    for name in (
        "Makefile",
        "README.md",
        "tsconfig.json",
        "vitest.config.ts",
        "src/index.ts",
        "tests/test.ts",
    ):
        (package / name).parent.mkdir(parents=True, exist_ok=True)
        (package / name).touch()
    pins = {"@earendil-works/" + key: "1.0.0" for key in packages.STOCK}
    lock = {"node_modules/" + key: {"version": v} for key, v in pins.items()}
    lock["packages/example"] = {"version": "1.0.0"}
    Path("package-lock.json").write_text(json.dumps({"packages": lock}))
    Path("package.json").write_text(json.dumps({"overrides": pins}))
    Path("Makefile").write_text("else # root\ncheck:\n\tpython -m scripts.packages check\n")
    subprocess.run(["git", "init", "-q"], check=True)
    subprocess.run(["git", "add", "packages"], check=True)
    return package


def test_cli_check_and_fold(workspace: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("sys.argv", ["packages", "check"])
    runpy.run_path(str(packages.__file__), run_name="__main__")
    changes = workspace / "changes"
    changes.mkdir()
    log = workspace / "CHANGELOG.md"
    log.write_text("# Changes\n\n## [Unreleased]\n\n## [0.1.0]\n")
    for issue in [10, 2]:
        (changes / f"{issue}.added.md").write_text(
            f"- Entry {issue} ([#{issue}](https://github.com/nredd/pi-harness/issues/{issue}))\n"
        )
    packages.main()
    assert "Entry" not in log.read_text()
    monkeypatch.setattr("sys.argv", ["packages", "fold", "example"])
    packages.main()
    text = log.read_text()
    assert text.index("### Added") < text.index("Entry 2") < text.index("Entry 10") < text.index("## [0.1.0]")
    assert not list(changes.iterdir())


def test_cli_archives(workspace: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = pack(workspace, json.loads((workspace / "package.json").read_text()))
    monkeypatch.setattr("sys.argv", ["packages", "archive", "packages"])
    with pytest.raises(ValueError, match="archive set"):
        packages.main()
    path.rename(path.parent / "nredd-pi-example-1.0.0.tgz")
    packages.main()
    monkeypatch.setattr("sys.argv", ["packages", "archive", "packages", "--package", "example"])
    packages.main()


def test_stock_pin_and_shared_recipes(workspace: Path) -> None:
    Path("Makefile").write_text("check:\n\tpython $(ROOT)/scripts/packages.py check\n")
    with pytest.raises(ValueError, match="Makefile"):
        packages.check()
    manifest = workspace.parents[1] / "package.json"
    manifest.write_text(manifest.read_text().replace("1.0.0", "1.0.1"))
    with pytest.raises(ValueError, match="stock"):
        packages.check()


def test_deletion_only_change(workspace: Path) -> None:
    subprocess.run(["git", "rm", "--quiet", "-f", "packages/example/Makefile"], check=True)
    with pytest.raises(ValueError, match=r"missing.+Makefile"):
        packages.check()
    (workspace / "package.json").unlink()
    with pytest.raises(ValueError, match="manifest"):
        packages.check()


@pytest.mark.parametrize(
    "expression",
    [
        'const inputs = ["unrelated", "../../tests/tool.ts"]',
        'const target = join(repoRoot, "scripts", "release.py")',
        'process.env.GITHUB_WORKSPACE + "/tests/one.ts"',
        'const target = join(\n  "..",\n  "..",\n  "scripts",\n  "tool.py"\n)',
        'const job = "npm --prefix $INIT_CWD run check"',
        'const cmd = "$INIT_CWD/scripts/foo"',
    ],
)
def test_computed_root_edges(tmp_path: Path, expression: str) -> None:
    package = tmp_path / "packages/example"
    package.mkdir(parents=True)
    (package / "fixture.mjs").write_text(expression)
    with pytest.raises(ValueError, match="root dependency"):
        check_package(package)


@pytest.mark.parametrize("literal", ["../../scripts/packages.py", "../../tests/integration/test.ts"])
def test_relative_dependency_in_shared_recipes(workspace: Path, literal: str) -> None:
    Path("Makefile").write_text(f"check:\n\tnode {literal}\nelse # root\n")
    with pytest.raises(ValueError, match="Makefile"):
        packages.check()


@pytest.mark.parametrize("target", ["@nredd/pi-test-lib/clock", "../../test-lib/src/clock.ts"])
def test_test_lib_is_not_a_product_dependency(workspace: Path, target: str) -> None:
    (workspace / "src/index.ts").write_text(f'import "{target}"')
    with pytest.raises(ValueError, match="shipped"):
        packages.check()


def test_nested_stock_sdk_cannot_disagree(workspace: Path) -> None:
    path = Path("package-lock.json")
    lock = json.loads(path.read_text())
    lock["packages"]["packages/example/node_modules/@earendil-works/pi-ai"] = {"version": "0.1.0"}
    path.write_text(json.dumps(lock))
    with pytest.raises(ValueError, match="stock"):
        packages.check()


def test_fold_preserves_existing_entries_and_headings(workspace: Path) -> None:
    folder = workspace / "changes"
    folder.mkdir()
    log = workspace / "CHANGELOG.md"
    log.write_text(
        "# Heading\n\n## [Unreleased]\n\n### Changed\n\n- Existing entry\n\n"
        "## [1.0.0]\n\n### Changed\n\n- Released entry\n"
    )
    bullet = "- An update ([#9](https://github.com/nredd/pi-harness/issues/9))\n"
    (folder / "9.changed.md").write_text(bullet)
    (folder / "9.fixed.md").write_text(bullet.replace("An update", "A fix"))
    packages.fold(workspace, write=True)
    current, previous = log.read_text().split("## [1.0.0]")
    assert current.count("### Changed") == 1
    assert current.index("Existing entry") < current.index("An update") < current.index("### Fixed")
    assert previous == "\n\n### Changed\n\n- Released entry\n"
    (folder / "9.changed.md").write_text(bullet)
    with pytest.raises(ValueError, match="already"):
        packages.fold(workspace, write=True)
    assert (folder / "9.changed.md").is_file()


def test_declared_file_must_ship(sample: tuple[Path, dict]) -> None:
    package, data = sample
    data["files"].append("scripts/setup.mjs")
    (package / "package.json").write_text(json.dumps(data))
    with pytest.raises(ValueError, match=r"scripts/setup\.mjs"):
        packages.archive(package, pack(package, data))


def test_unlisted_material_fails(sample: tuple[Path, dict]) -> None:
    package, data = sample
    with pytest.raises(ValueError, match="unlisted material"):
        packages.archive(package, pack(package, data, extra="private.json"))
