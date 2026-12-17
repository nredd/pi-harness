"""Exercise the Python installer with real files and controlled tool results."""

from __future__ import annotations

import io
import json
import runpy
import subprocess
import tarfile
from pathlib import Path
from typing import Any

import pytest

from scripts import installer

SHA = "a" * 40
VERSION = "1.10.0"


@pytest.fixture
def tools(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Model the external programs without installing anything."""
    calls: list[str] = []
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("PI_CODING_AGENT_DIR", "outside")
    monkeypatch.setenv("PI_MEMORY_DIR", "outside")
    monkeypatch.setenv("UV_PROJECT_ENVIRONMENT", "outside")

    def run(args: list[str], **options: object) -> subprocess.CompletedProcess:
        command = Path(args[0]).name
        calls.append(" ".join(args) if command == "uv" else command)
        assert options["check"]
        stdout = ""
        if command == "git" and args[1] == "rev-parse":
            stdout = SHA + "\n"
        elif command == "git":
            assert args[1] == "archive"
            assert args[-1] == SHA
            with tarfile.open(args[args.index("--output") + 1], "w") as archive:
                for name, content in {
                    "package.json": {"overrides": {"@earendil-works/pi-coding-agent": VERSION}},
                    "packages/one/package.json": {"pi": {"extensions": ["./dist/index.ts"]}},
                    "packages/library/package.json": {},
                }.items():
                    data = json.dumps(content).encode()
                    member = tarfile.TarInfo(name)
                    member.size = len(data)
                    archive.addfile(member, io.BytesIO(data))
        elif command == "uv":
            root = options["cwd"]
            assert isinstance(root, Path)
            assert (root / "package.json").is_file()
            env = options["env"]
            assert isinstance(env, dict)
            assert env["UV_PROJECT_ENVIRONMENT"] == ".venv"
        elif command == "npm":
            if args[1] == "ci":
                assert "--ignore-scripts" in args
                assert "--include=dev" in args
            else:
                assert args[1:] == ["run", "build"]
                root = options["cwd"]
                assert isinstance(root, Path)
                entry = root / "packages/one/dist/index.ts"
                entry.parent.mkdir()
                entry.touch()
        else:
            assert command == "pi"
            assert args[1:] == ["--version"]
            env = options["env"]
            assert isinstance(env, dict)
            assert env["PI_OFFLINE"] == "1"
            assert "PI_MEMORY_DIR" not in env
            assert env["PI_CODING_AGENT_DIR"] != "outside"
            assert Path(env["HOME"]).is_relative_to(tmp_path)
            stdout = VERSION + "\n"
        return subprocess.CompletedProcess(args, 0, stdout)

    monkeypatch.setattr(subprocess, "run", run)
    return calls


def test_install(tools: list[str], capsys: pytest.CaptureFixture[str]) -> None:
    target = Path.cwd() / "pi builds" / SHA
    assert installer.main(["--prefix", str(target), "--json"]) == 0
    assert json.loads(capsys.readouterr().out) == {
        "revision": SHA,
        "root": str(target),
        "cli": str(target / "node_modules/.bin/pi"),
        "packages": [str(target / "packages/one")],
    }
    assert tools == ["git", "git", "uv venv --relocatable .venv", "uv sync --no-dev", "npm", "npm", "pi"]
    assert (target / "packages/one/dist/index.ts").is_file()
    assert list(target.parent.iterdir()) == [target]


@pytest.mark.usefixtures("tools")
def test_module_invocation(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    monkeypatch.setattr("sys.argv", ["installer", "--prefix", "candidate"])
    with pytest.raises(SystemExit) as result:
        runpy.run_path(str(installer.__file__), run_name="__main__")
    assert result.value.code == 0
    assert capsys.readouterr().out.strip() == str(Path.cwd() / "candidate")


@pytest.mark.parametrize("kind", ["directory", "file", "dangling", "link"])
def test_existing_install_is_untouched(kind: str, tools: list[str]) -> None:
    target = Path("candidate")
    old = Path("active")
    old.mkdir()
    (old / "settings.json").write_text("unchanged")
    if kind == "directory":
        target.mkdir()
    elif kind == "file":
        target.touch()
    else:
        target.symlink_to(old if kind == "link" else "missing")
    assert installer.main(["--prefix", str(target)]) == 1
    assert not tools
    assert target.exists(follow_symlinks=False)
    assert (old / "settings.json").read_text() == "unchanged"


@pytest.mark.usefixtures("tools")
@pytest.mark.parametrize(
    "failure", ["fetch", "venv", "sync", "install", "build", "version", "entry", "empty", "missing-program"]
)
def test_failure_discards_staging(
    failure: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    base = Path.cwd()
    old = base / "active"
    old.write_text("still running")
    run = subprocess.run

    def fail(args: list[str], **options: Any) -> subprocess.CompletedProcess:
        if failure == "missing-program":
            raise FileNotFoundError("git")
        if args[1] == {"fetch": "archive", "install": "ci", "build": "run"}.get(failure, failure):
            raise subprocess.CalledProcessError(1, args)
        result = run(args, **options)
        if failure == "version" and args[1] == "--version":
            result.stdout = "9.9.9"
        if failure == "entry" and args[1] == "run":
            next(base.rglob("index.ts")).unlink()
        if failure == "empty" and args[1] == "run":
            next(base.rglob("one/package.json")).write_text("{}")
        return result

    monkeypatch.setattr(subprocess, "run", fail)
    assert installer.main(["--prefix", "candidate", "--json"]) == 1
    output = capsys.readouterr()
    assert output.err
    assert not output.out
    assert old.read_text() == "still running"
    assert list(base.iterdir()) == [old]
