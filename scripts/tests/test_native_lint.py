"""Exercise the lint CLI with native tools and isolated malformed repositories.

References:
    https://github.com/rhysd/actionlint
    https://github.com/PowerShell/PSScriptAnalyzer
"""

from __future__ import annotations

import hashlib
import io
import json
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path
from typing import Any
from unittest.mock import Mock

import pytest
import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from native_lint_test_helpers import require_native_tools

import native_lint

PREFIX = native_lint.ROOT / ".native-lint"
GIT = "/usr/bin/git"


@pytest.mark.parametrize("ci", ["CI", "GITHUB_ACTIONS"])
@pytest.mark.parametrize("missing", ["shellcheck", "actionlint", "pwsh"])
def test_missing_native_tool_skips_locally_but_not_in_ci(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ci: str, missing: str
) -> None:
    """Missing isolated tools skip locally but remain hard failures in CI.

    Parameters:
        tmp_path (Path): Isolated tool prefix.
        monkeypatch (pytest.MonkeyPatch): Scoped environment overrides.
        ci (str): CI environment variable to set.
        missing (str): Tool to omit.
    Returns:
        None.
    """
    monkeypatch.delenv("CI", raising=False)
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    for name in native_lint.VERSIONS:
        if name != missing:
            binary = tmp_path / name / name
            binary.parent.mkdir()
            binary.touch()
    tools = tuple(native_lint.VERSIONS)
    reason = f"Missing isolated native tools: {missing}; run make install-lint-tools"
    with pytest.raises(pytest.skip.Exception, match=reason):
        require_native_tools(tmp_path, tools)
    monkeypatch.setenv(ci, "")
    try:
        with pytest.raises(pytest.fail.Exception, match=reason):
            require_native_tools(tmp_path, tools)
    except pytest.skip.Exception as error:
        raise AssertionError(f"Missing {missing} skipped with {ci} set") from error


@pytest.mark.parametrize("ci", [None, "CI", "GITHUB_ACTIONS"])
def test_present_native_tools_do_not_skip_locally(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, ci: str | None
) -> None:
    """Available isolated prerequisites leave the real tests enabled.

    Parameters:
        tmp_path (Path): Isolated tool prefix.
        monkeypatch (pytest.MonkeyPatch): Scoped environment overrides.
        ci (str | None): CI environment variable to set, if any.
    Returns:
        None.
    """
    monkeypatch.delenv("CI", raising=False)
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    if ci is not None:
        monkeypatch.setenv(ci, "true")
    for name in ("shellcheck", "pwsh"):
        binary = tmp_path / name / name
        binary.parent.mkdir()
        binary.touch()
    assert require_native_tools(tmp_path, ("pwsh",)) == {"pwsh": tmp_path / "pwsh/pwsh"}


def test_ambiguous_tool_does_not_skip_locally(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """An ambiguous isolated installation is broken, not absent.

    Parameters:
        tmp_path (Path): Isolated tool prefix.
        monkeypatch (pytest.MonkeyPatch): Scoped environment overrides.
    Returns:
        None.
    """
    monkeypatch.delenv("CI", raising=False)
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    for variant in ("one", "two"):
        binary = tmp_path / "pwsh" / variant / "pwsh"
        binary.parent.mkdir(parents=True)
        binary.touch()
    with pytest.raises(pytest.fail.Exception, match="Expected one isolated 'pwsh', found '2'"):
        require_native_tools(tmp_path, ("pwsh",))


@pytest.fixture
def repository(tmp_path: Path) -> Path:
    """Create a real tracked repository with all three valid source kinds.

    Parameters:
        tmp_path (Path): Isolated test directory.
    Returns:
        Path: Minimal valid repository.
    """
    subprocess.check_output([GIT, "init", "-q", str(tmp_path)], text=True, stderr=subprocess.STDOUT)
    (tmp_path / "script.sh").write_text("#!/bin/sh\nprintf '%s\\n' hello\n")
    (tmp_path / "script.ps1").write_text("Write-Output 'hello'\n")
    workflow = tmp_path / ".github/workflows/valid.yml"
    workflow.parent.mkdir(parents=True)
    workflow.write_text(
        "on: push\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo hello\n"
    )
    subprocess.check_output([GIT, "-C", str(tmp_path), "add", "."], text=True, stderr=subprocess.STDOUT)
    return tmp_path


@pytest.fixture
def real_tools() -> None:
    """Require the isolated tools for analyzer integration tests.

    Parameters:
        None.
    Returns:
        None.
    """
    require_native_tools(PREFIX, tuple(native_lint.VERSIONS))


@pytest.fixture
def fake_tools(tmp_path: Path) -> Path:
    """Install executable doubles that report input without interpreting it.

    Parameters:
        tmp_path (Path): Disposable tool prefix parent.
    Returns:
        Path: Isolated prefix containing the fake executables.
    """
    prefix = tmp_path / "fake-tools"
    commands = {
        "shellcheck": ("--version", "version: 0.11.0", '/bin/cat "$@"'),
        "actionlint": ("-version", "1.7.12", ":"),
        "pwsh": (
            "--version",
            "PowerShell 7.4.22",
            'for source in "$7"/*.ps1; do /bin/cat "$source" || exit 1; printf "\\n"; done',
        ),
    }
    for name, (flag, version, command) in commands.items():
        binary = prefix / name / name
        binary.parent.mkdir(parents=True)
        binary.write_text(
            f"#!/bin/sh\nif [ \"$1\" = '{flag}' ]; then\n"
            f"  printf '%s\\n' '{version}'\nelse\n  printf '%s\\n' '{name} input:'\n  {command}\nfi\n"
        )
        binary.chmod(0o755)
    return prefix


@pytest.mark.usefixtures("real_tools")
def test_native_valid_source_is_not_executed(repository: Path) -> None:
    """Lint valid syntax without running its deliberately fatal command.

    Parameters:
        repository (Path): Disposable tracked source.
    Returns:
        None.
    """
    (repository / "script.sh").write_text("#!/bin/sh\nexit 93\n")
    native_lint.lint(repository, PREFIX)


@pytest.mark.parametrize(
    ("file", "content", "diagnostic"),
    [
        ("script.sh", '#!/bin/sh\necho "$unassigned"\n', "SC2154"),
        ("script.ps1", "function Broken {\n", "MissingEndCurlyBrace"),
        (
            "script.ps1",
            'ConvertTo-SecureString "secret" -AsPlainText -Force\n',
            "PSAvoidUsingConvertToSecureStringWithPlainText",
        ),
        (
            ".github/workflows/valid.yml",
            "on: push\njobs:\n  test:\n    runs-on: ubuntu-24.04\n"
            "    steps:\n      - run: echo ${{ secrets }}\n",
            "secrets",
        ),
        (
            ".github/workflows/valid.yml",
            "on: push\njobs:\n  test:\n    runs-on: ubuntu-24.04\n"
            "    steps:\n      - run: echo $unassigned\n",
            "SC2086",
        ),
        (
            ".github/workflows/valid.yml",
            "on: push\njobs:\n  test:\n    runs-on: windows-2025\n"
            "    steps:\n      - shell: pwsh\n        run: 'function Broken {'\n",
            "MissingEndCurlyBrace",
        ),
    ],
)
@pytest.mark.usefixtures("real_tools")
def test_native_malformed_refusal(repository: Path, file: str, content: str, diagnostic: str) -> None:
    """Require each real analyzer to reject invalid syntax or semantics.

    Parameters:
        repository (Path): Tracked source repository.
        file (str): Existing source path.
        content (str): Deliberately invalid source.
        diagnostic (str): Native diagnostic identifier.
    Returns:
        None.
    """
    (repository / file).write_text(content)
    if diagnostic == "MissingEndCurlyBrace" and file.startswith(".github/"):
        # The embedded PowerShell still gets linted with no standalone scripts.
        subprocess.check_output(
            [GIT, "-C", str(repository), "rm", "-f", "script.ps1"], text=True, stderr=subprocess.STDOUT
        )
    with pytest.raises(subprocess.CalledProcessError) as caught:
        native_lint.lint(repository, PREFIX)
    assert diagnostic in caught.value.output


@pytest.mark.parametrize("shell", ["bash", "bash -e {0}", "pwsh", "unsupported"])
def test_composite_shells(
    repository: Path, shell: str, fake_tools: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Analyze composite shells and refuse unknown shell dialects.

    Parameters:
        repository (Path): Real tracked repository.
        shell (str): Composite shell declaration.
        fake_tools (Path): Isolated fake tool prefix.
        caplog (pytest.LogCaptureFixture): Captured analyzer input.
    Returns:
        None.
    """
    action = repository / ".github/actions/demo/action.yaml"
    action.parent.mkdir(parents=True)
    action.write_text(
        "runs:\n  using: composite\n  steps:\n    - uses: example/action@main\n"
        f"    - shell: '{shell}'\n      run: '{'Write-Output hello' if shell == 'pwsh' else 'echo hello'}'\n"
    )
    subprocess.check_output([GIT, "-C", str(repository), "add", "."], text=True, stderr=subprocess.STDOUT)
    if shell == "unsupported":
        with pytest.raises(ValueError, match="Unsupported composite shell"):
            native_lint.lint(repository, fake_tools)
    else:
        with caplog.at_level("INFO", logger="native_lint"):
            native_lint.lint(repository, fake_tools)
        if shell == "pwsh":
            assert any(message.startswith("pwsh input:\nWrite-Output hello\n") for message in caplog.messages)
        else:
            assert "shellcheck input:\n#!/usr/bin/env bash\necho hello" in caplog.messages


@pytest.mark.parametrize("missing", ["script.sh", "script.ps1", ".github/workflows/valid.yml"])
def test_empty_inventory_refusal(repository: Path, missing: str, fake_tools: Path) -> None:
    """Do not silently pass a missing source class.

    Parameters:
        repository (Path): Source repository.
        missing (str): Source to untrack.
        fake_tools (Path): Isolated fake tool prefix.
    Returns:
        None.
    """
    subprocess.check_output(
        [GIT, "-C", str(repository), "rm", "-f", missing], text=True, stderr=subprocess.STDOUT
    )
    with pytest.raises(ValueError, match="Empty"):
        native_lint.lint(repository, fake_tools)


@pytest.mark.parametrize("origin", ["workflow", "job", "windows", "matrix"])
@pytest.mark.usefixtures("real_tools")
def test_inherited_powershell_refusal(repository: Path, origin: str) -> None:
    """Parse inherited and implicit Windows shells, not only explicit step shells.

    Parameters:
        repository (Path): Disposable tracked repository.
        origin (str): Source of the effective shell.
    Returns:
        None.
    """
    workflow: dict[str, Any] = {
        "on": "push",
        "jobs": {"test": {"runs-on": "ubuntu-24.04", "steps": [{"run": "function Broken {"}]}},
    }
    job: dict[str, Any] = workflow["jobs"]["test"]
    if origin == "workflow":
        workflow["defaults"] = {"run": {"shell": "pwsh"}}
    elif origin == "job":
        workflow["defaults"] = {"run": {"shell": "bash"}}
        job["defaults"] = {"run": {"shell": "pwsh"}}
    elif origin == "windows":
        job["runs-on"] = "windows-2025"
    else:
        job["runs-on"] = "${{ matrix.os }}"
        job["strategy"] = {"matrix": {"os": ["windows-2025"]}}
        # actionlint assumes Bash for this dynamic runner; reach the native PowerShell parser too.
        job["steps"] = [{"run": "if true; then echo hello; fi"}]
    (repository / ".github/workflows/valid.yml").write_text(yaml.safe_dump(workflow))
    with pytest.raises(subprocess.CalledProcessError) as caught:
        native_lint.lint(repository, PREFIX)
    diagnostic = "MissingOpenParenthesisInIfStatement" if origin == "matrix" else "MissingEndCurlyBrace"
    assert diagnostic in caught.value.output


@pytest.mark.parametrize(
    ("origin", "declaration"),
    [
        ("workflow", "${{ true && 'bash' || 'bash' }}"),
        (
            "job",
            "${{ matrix.guest == 'wsl2' && matrix.host == 'windows' && "
            "format('bash \"{0}/scripts/fixture.sh\" {{0}}', github.workspace) || 'bash -e {0}' }}",
        ),
    ],
)
@pytest.mark.usefixtures("real_tools")
def test_expression_default_malformed_bash_refusal(repository: Path, origin: str, declaration: str) -> None:
    """Close actionlint's dynamic-default bypass with a real malformed Bash block.

    Parameters:
        repository (Path): Disposable tracked repository.
        origin (str): Workflow or job default declaration.
        declaration (str): Expression with only literal Bash result alternatives.
    Returns:
        None.
    """
    job: dict[str, Any] = {
        "runs-on": "ubuntu-24.04",
        "steps": [{"run": "if then"}],
        "strategy": {"matrix": {"guest": ["wsl2"], "host": ["windows"]}},
    }
    workflow: dict[str, Any] = {"on": "push", "jobs": {"test": job}}
    if origin == "workflow":
        workflow["defaults"] = {"run": {"shell": declaration}}
    else:
        job["defaults"] = {"run": {"shell": declaration}}
    (repository / ".github/workflows/valid.yml").write_text(yaml.safe_dump(workflow))
    with pytest.raises(subprocess.CalledProcessError) as caught:
        native_lint.lint(repository, PREFIX)
    assert "SC1072" in caught.value.output


@pytest.mark.parametrize(
    ("origin", "declaration"),
    [
        ("workflow", "${{ true && 'bash' || 'bash -e {0}' }}"),
        ("job", "${{ !false && 'bash' || 'bash' }}"),
        ("job", "${{ format('bash \"{0}/scripts/fixture.sh\" {{0}}', github.workspace) || 'bash' }}"),
        ("step", "${{ 'push' == 'it''s a test' && 'bash' || '/bin/bash -e {0}' }}"),
    ],
)
def test_resolved_expression_bash_is_linted_not_executed(
    repository: Path, origin: str, declaration: str, fake_tools: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Admit known Bash alternatives at every shell-default precedence level.

    Parameters:
        repository (Path): Disposable tracked repository.
        origin (str): Location of the shell declaration.
        declaration (str): Statically classifiable shell expression.
        fake_tools (Path): Isolated fake tool prefix.
        caplog (pytest.LogCaptureFixture): Captured analyzer input.
    Returns:
        None.
    """
    step: dict[str, Any] = {"run": "exit 93"}
    job: dict[str, Any] = {"runs-on": "ubuntu-24.04", "steps": [{"uses": "example/action@main"}, step]}
    workflow: dict[str, Any] = {"on": "push", "jobs": {"test": job}}
    if origin == "step":
        step["shell"] = declaration
    elif origin == "job":
        job["defaults"] = {"run": {"shell": declaration}}
    else:
        workflow["defaults"] = {"run": {"shell": declaration}}
    (repository / ".github/workflows/valid.yml").write_text(yaml.safe_dump(workflow))
    with caplog.at_level("INFO", logger="native_lint"):
        native_lint.lint(repository, fake_tools)
    assert "shellcheck input:\n#!/usr/bin/env bash\nexit 93" in caplog.messages


@pytest.mark.parametrize(
    "declaration",
    [
        "${{ github.event_name }}",
        "${{ true && 'bash' || 'pwsh' }}",
        "${{ format(github.event_name, 'bash') }}",
        "${{ '' }}",
        "${{ contains('bash', 'ash') }}",
        "${{ 123 }}",
        "${{ github.event.inputs.from && 'bash' || 'bash' }}",
        "bash ${{ 'bash' }}",
        "${{ 'bash' }} -e {0}",
        "${{ format('bash{0}', github.event_name) }}",
    ],
)
def test_unclassifiable_expression_refuses_named_workflow_job(
    repository: Path, declaration: str, fake_tools: Path
) -> None:
    """Never pass an unresolved, mixed or unsupported shell expression silently.

    Parameters:
        repository (Path): Disposable tracked repository.
        declaration (str): Valid GitHub expression with no provable Bash-only result.
        fake_tools (Path): Isolated fake tool prefix.
    Returns:
        None.
    """
    workflow = {
        "on": "push",
        "jobs": {
            "test": {
                "runs-on": "ubuntu-24.04",
                "defaults": {"run": {"shell": declaration}},
                "steps": [{"run": "echo hello"}],
            }
        },
    }
    (repository / ".github/workflows/valid.yml").write_text(yaml.safe_dump(workflow))
    with pytest.raises(ValueError, match="Unclassifiable shell expression") as caught:
        native_lint.lint(repository, fake_tools)
    assert ".github/workflows/valid.yml" in str(caught.value)
    assert "job 'test'" in str(caught.value)


def test_expression_shell_cli_refusal(repository: Path, fake_tools: Path) -> None:
    """Return a named nonzero CLI refusal for an unclassifiable dynamic shell.

    Parameters:
        repository (Path): Disposable tracked repository.
        fake_tools (Path): Isolated fake tool prefix.
    Returns:
        None.
    """
    workflow = {
        "on": "push",
        "jobs": {
            "test": {
                "runs-on": "ubuntu-24.04",
                "defaults": {"run": {"shell": "${{ github.event_name }}"}},
                "steps": [{"run": "echo hello"}],
            }
        },
    }
    (repository / ".github/workflows/valid.yml").write_text(yaml.safe_dump(workflow))
    cmd = [
        sys.executable,
        str(Path(native_lint.__file__)),
        "check",
        "--root",
        str(repository),
        "--prefix",
        str(fake_tools),
    ]
    with pytest.raises(subprocess.CalledProcessError) as caught:
        subprocess.check_output(cmd, text=True, stderr=subprocess.STDOUT)
    assert caught.value.returncode == 1
    assert "Unclassifiable shell expression" in caught.value.output
    assert ".github/workflows/valid.yml" in caught.value.output
    assert "job 'test'" in caught.value.output


def test_step_shell_overrides_defaults(
    repository: Path, fake_tools: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """A declared Bash step must not be parsed as its inherited PowerShell default.

    Parameters:
        repository (Path): Disposable tracked repository.
        fake_tools (Path): Isolated fake tool prefix.
        caplog (pytest.LogCaptureFixture): Captured analyzer input.
    Returns:
        None.
    """
    (repository / ".github/workflows/valid.yml").write_text(
        "on: push\ndefaults:\n  run:\n    shell: pwsh\njobs:\n  test:\n"
        "    runs-on: windows-2025\n    defaults:\n      run:\n        shell: pwsh\n"
        "    steps:\n      - shell: bash\n        run: 'value=hello; echo \"$value\"'\n"
    )
    with caplog.at_level("INFO", logger="native_lint"):
        native_lint.lint(repository, fake_tools)
    assert "pwsh input:\nWrite-Output 'hello'" in caplog.messages


def test_windows_matrix_routes_inline_source_to_powershell(
    repository: Path, fake_tools: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """Send implicit Windows matrix scripts to the PowerShell analyzer.

    Parameters:
        repository (Path): Disposable tracked repository.
        fake_tools (Path): Isolated fake tool prefix.
        caplog (pytest.LogCaptureFixture): Captured analyzer input.
    Returns:
        None.
    """
    workflow = repository / ".github/workflows/valid.yml"
    workflow.write_text(
        "on: push\njobs:\n  test:\n    runs-on: '${{ matrix.os }}'\n"
        "    strategy:\n      matrix:\n        os: [windows-2025]\n"
        "    steps:\n      - run: 'Write-Output hello'\n"
    )
    with caplog.at_level("INFO", logger="native_lint"):
        native_lint.lint(repository, fake_tools)
    assert any(
        message.startswith("pwsh input:\n") and "Write-Output hello" in message.splitlines()
        for message in caplog.messages
    )


def test_cli_reports_failed_native_command(repository: Path, fake_tools: Path) -> None:
    """Preserve native diagnostics and fail the CLI when a tool rejects its input.

    Parameters:
        repository (Path): Disposable tracked repository.
        fake_tools (Path): Isolated fake tool prefix.
    Returns:
        None.
    """
    shellcheck = fake_tools / "shellcheck/shellcheck"
    shellcheck.write_text(
        "#!/bin/sh\nif [ \"$1\" = '--version' ]; then\n"
        "  printf '%s\\n' 'version: 0.11.0'\n  exit 0\nfi\nprintf '%s\\n' 'fake diagnostic'\nexit 1\n"
    )
    cmd = [
        sys.executable,
        str(Path(native_lint.__file__)),
        "check",
        "--root",
        str(repository),
        "--prefix",
        str(fake_tools),
    ]
    with pytest.raises(subprocess.CalledProcessError) as caught:
        subprocess.check_output(cmd, text=True, stderr=subprocess.STDOUT)
    assert caught.value.returncode == 1
    assert "fake diagnostic" in caught.value.output


def test_missing_tool_refusal(tmp_path: Path) -> None:
    """Never fall back to a globally installed executable.

    Parameters:
        tmp_path (Path): Empty isolated prefix.
    Returns:
        None.
    """
    with pytest.raises(FileNotFoundError, match="shellcheck"):
        native_lint.verify(tmp_path)


def test_wrong_native_version(tmp_path: Path) -> None:
    """A real executable with a mismatched version cannot admit a gate.

    Parameters:
        tmp_path (Path): Fake executable prefix.
    Returns:
        None.
    """
    for name in native_lint.VERSIONS:
        binary = tmp_path / name / name
        binary.parent.mkdir()
        binary.write_text("#!/bin/sh\necho 99.0.0\n")
        binary.chmod(0o755)
    with pytest.raises(ValueError, match="Wrong 'shellcheck' version"):
        native_lint.verify(tmp_path)


@pytest.mark.parametrize("kind", ["wheel", "tar"])
def test_bootstrap_checksum_and_replacement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    """Use tiny real archives to exercise verified install and reinstall.

    Parameters:
        tmp_path (Path): Disposable archive and prefix.
        monkeypatch (pytest.MonkeyPatch): Download/native process boundary doubles.
        kind (str): Archive encoding.
    Returns:
        None.
    """
    archive = tmp_path / ("source.whl" if kind == "wheel" else "source.tar.gz")
    content = b"#!/bin/sh\necho fake\n"
    if kind == "wheel":
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr("shellcheck/", b"")
            bundle.writestr("nested/shellcheck", content)
    else:
        with tarfile.open(archive, "w:gz") as bundle:
            member = tarfile.TarInfo("nested/shellcheck")
            member.size = len(content)
            bundle.addfile(member, io.BytesIO(content))
    manifest = tmp_path / "manifest.json"
    asset = {"url": archive.as_uri(), "sha256": hashlib.sha256(archive.read_bytes()).hexdigest()}
    manifest.write_text(json.dumps({"test": {"shellcheck": asset}}))
    monkeypatch.setattr(native_lint, "MANIFEST", manifest)
    verifier = Mock()
    monkeypatch.setattr(native_lint, "verify", verifier)
    destination = tmp_path / "isolated"
    native_lint.bootstrap(destination, "test")
    native_lint.bootstrap(destination, "test")
    assert (destination / "shellcheck/nested/shellcheck").stat().st_mode & 0o111
    assert verifier.call_count == 2
    asset["sha256"] = "0" * 64
    manifest.write_text(json.dumps({"test": {"shellcheck": asset}}))
    with pytest.raises(ValueError, match="Checksum mismatch"):
        native_lint.bootstrap(destination, "test")
    with pytest.raises(ValueError, match="Unsupported lint host"):
        native_lint.bootstrap(destination, "unknown")


@pytest.mark.usefixtures("real_tools")
def test_cli_native_and_failure(repository: Path) -> None:
    """Exercise the actual CLI success and native diagnostic exit path.

    Parameters:
        repository (Path): Disposable source repository.
    Returns:
        None.
    """
    cmd = [
        sys.executable,
        str(Path(native_lint.__file__)),
        "check",
        "--root",
        str(repository),
        "--prefix",
        str(PREFIX),
    ]
    output = subprocess.check_output(cmd, text=True, stderr=subprocess.STDOUT)
    assert "static analysis only" in output
    (repository / "script.ps1").write_text("function Broken {\n")
    with pytest.raises(subprocess.CalledProcessError) as caught:
        subprocess.check_output(cmd, text=True, stderr=subprocess.STDOUT)
    assert "MissingEndCurlyBrace" in caught.value.output


def test_cli_bootstrap_boundary(monkeypatch: pytest.MonkeyPatch) -> None:
    """Cover CLI bootstrap dispatch without redownloading real release archives.

    Parameters:
        monkeypatch (pytest.MonkeyPatch): Network/install boundary doubles.
    Returns:
        None.
    """
    install = Mock()
    monkeypatch.setattr(native_lint, "bootstrap", install)
    monkeypatch.setattr(sys, "argv", ["native_lint.py", "bootstrap"])
    native_lint.main()
    assert install.call_count == 1
    install.side_effect = OSError("download failed")
    with pytest.raises(SystemExit) as caught:
        native_lint.main()
    assert caught.value.code == 1


@pytest.mark.parametrize("module_version", [None, "99.0.0"])
@pytest.mark.usefixtures("real_tools")
def test_native_analyzer_missing_or_wrong_version(
    repository: Path, tmp_path: Path, module_version: str | None
) -> None:
    """Refuse a missing or wrong-version PowerShell analyzer, even with valid binaries.

    Parameters:
        repository (Path): Valid tracked source repository.
        tmp_path (Path): Disposable prefix.
        module_version (str | None): Dummy module version, or no module.
    Returns:
        None.
    """
    prefix = tmp_path / "tools"
    prefix.mkdir()
    for name in native_lint.VERSIONS:
        (prefix / name).symlink_to(PREFIX / name, target_is_directory=True)
    if module_version is not None:
        module = prefix / "analyzer/PSScriptAnalyzer.psd1"
        module.parent.mkdir()
        module.write_text(f"@{{ ModuleVersion = '{module_version}' }}")
    with pytest.raises(subprocess.CalledProcessError):
        native_lint.lint(repository, prefix)


def test_manifest_pins_all_supported_hosts() -> None:
    """Validate exact HTTPS asset/checksum pins for all native execution hosts.

    Parameters:
        None.
    Returns:
        None.
    """
    manifest = json.loads(native_lint.MANIFEST.read_text())
    assert set(manifest) == {"darwin-arm64", "darwin-x86_64", "linux-x86_64", "linux-aarch64"}
    for tools in manifest.values():
        assert set(tools) == {"shellcheck", "actionlint", "pwsh", "analyzer"}
        for asset in tools.values():
            assert asset["url"].startswith("https://")
            assert len(bytes.fromhex(asset["sha256"])) == 32
