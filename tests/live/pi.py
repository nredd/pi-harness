"""Stock Pi in RPC mode with this checkout's `session-kit`, and the session files it reads and writes.

The model under test gets its own Python, its own copy of Pi's documentation and a short environment,
so that nothing names this checkout, which holds the rules and the hidden tests. Its test sessions are
noted in a log, as `tools/presync.py` notes its runs there.

References:
    - RPC mode: `docs/rpc.md` and `docs/rpc-commands.md` of `@earendil-works/pi-coding-agent`
    - Session files: `docs/session-format.md` of the same package
"""

from __future__ import annotations

import importlib.metadata
import json
import os
import queue
import secrets
import shutil
import subprocess
import threading
import time
import venv
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PACKAGE = ROOT / "node_modules/@earendil-works/pi-coding-agent"
CLI = PACKAGE / "dist/cli.js"
SESSION_KIT = Path(__file__).resolve().parent / "kit.ts"
HOOKS = Path(__file__).resolve().parent / "sitehooks.py"
# Where a workspace keeps the log, out of the way of the project.
LOG = "python/cache.log"
# What the log needs. click's `tox` would drop it: tox passes on only the variables it is told to.
WATCH_ENV = ("PYTEST_ADDOPTS", "PYTHONPATH", "FIXTURE_CACHE")
# What pytest says when a Python of the model's own, run with its own `PYTHONPATH`, lacks the hooks.
HOOKS_MISSING = f"No module named '{HOOKS.stem}'"
# What a model's shell and Pi get from the caller. Anything else, keys above all, needs `--keep-env`.
KEPT_ENV = (
    *("PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "USER", "LOGNAME", "SHELL"),
    *("HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"),
    *("SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"),
)
# What a model needs to write and run a test.
PYTHON_PACKAGES = ("pytest", "pluggy", "iniconfig", "packaging", "pygments")


class Died(RuntimeError):
    """A run that ended for a reason other than the model's work."""


def agent_dir(target: Path, login: Path) -> Path:
    """A private agent directory that uses `login`'s credentials and models and nothing else of it."""
    target.mkdir(parents=True)
    # Links, not copies: a refreshed OAuth token has to reach the real file.
    for name in ("auth.json", "models.json", "models-store.json"):
        if (login / name).exists():
            (target / name).symlink_to((login / name).resolve())
    (target / "settings.json").write_text(json.dumps({"compaction": {"enabled": False}}))
    return target


def model_python(target: Path) -> Path:
    """A virtual environment with pytest, copied from this one without its path. Returns its `bin`."""
    venv.create(target, symlinks=True)
    # The file records the command that made it, and so where this checkout is.
    cfg = target / "pyvenv.cfg"
    lines = cfg.read_text().splitlines(keepends=True)
    cfg.write_text("".join(n for n in lines if not n.startswith(("command", "executable"))))
    site = next(target.glob("lib/python*/site-packages"))
    for name in PYTHON_PACKAGES:
        for file in importlib.metadata.distribution(name).files or []:
            if ".." not in file.parts and "__pycache__" not in file.parts:
                (site / file).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(str(file.locate()), site / file)
    script = target / "bin/pytest"
    script.write_text(f"#!{target}/bin/python\nimport pytest\n\nraise SystemExit(pytest.console_main())\n")
    script.chmod(0o755)
    return target / "bin"


def watch_tests(python: Path) -> Path:
    """Put the session hooks beside the model's Python. Returns their directory, for `PYTHONPATH`."""
    hooks = python / "hooks"
    hooks.mkdir()
    shutil.copy(HOOKS, hooks)
    # For a command that replaces `PYTHONPATH`, which would otherwise fail on the missing plugin.
    (next(python.glob("lib/python*/site-packages")) / "hooks.pth").write_text(f"{hooks}\n")
    return hooks


def environment(work: Path, login: Path, keep: list[str], tree: Path | None) -> dict[str, str]:
    """Set up `work` for one Pi process and return its environment.

    Parameters:
        work (Path): An empty directory, which gets the home, the temporary directory, the agent
            directory, the model's Python and a copy of Pi's documentation, which the system prompt names.
        login (Path): The agent directory whose credentials and models Pi uses.
        keep (list[str]): Further variables of the caller to pass on, for a key that Pi reads from one.
        tree (Path | None): The project whose `src` the model can import.

    Returns:
        dict[str, str]: The environment, which names nothing under this checkout.
    """
    env = {key: value for key, value in os.environ.items() if key in KEPT_ENV or key in keep}
    path = env.get("PATH", "").split(os.pathsep)
    path = [entry for entry in path if not Path(entry).resolve().is_relative_to(ROOT)]
    env["PATH"] = os.pathsep.join([str(model_python(work / "python")), *path])
    (work / "home").mkdir()
    # Pi keeps long outputs in the temporary directory. A later run must not find them.
    (work / "tmp").mkdir()
    env["TMPDIR"] = str(work / "tmp")
    shutil.copytree(PACKAGE, work / "pi-package", ignore=shutil.ignore_patterns("node_modules"))
    env.setdefault("HOME", str(work / "home"))
    env["PI_PACKAGE_DIR"] = str(work / "pi-package")
    env["PI_CODING_AGENT_DIR"] = str(agent_dir(work / "agent", login))
    hooks = watch_tests(work / "python")
    env["PYTHONPATH"] = os.pathsep.join([*([str(tree / "src")] if tree else []), str(hooks)])
    # A model that replaces this variable is not seen. That is accepted.
    env["PYTEST_ADDOPTS"] = f"-p {HOOKS.stem}"
    env["FIXTURE_CACHE"] = str(work / LOG)
    env["TOX_OVERRIDE"] = f"tool.tox.env_run_base.pass_env+={','.join(WATCH_ENV)}"
    return env


class Pi:
    """One `pi --mode rpc` process. Use as a context manager."""

    def __init__(
        self,
        cwd: Path,
        env: dict[str, str],
        *,
        model: str,
        thinking: str,
        session: Path | None,
        extensions: list[str],
    ) -> None:
        argv = ["node", str(CLI), "--mode", "rpc", "--offline", "--approve", "--model", model]
        argv += ["--thinking", thinking, "--no-extensions", "--no-skills", "--no-context-files"]
        argv += ["--no-prompt-templates", "--no-themes", "--no-mcp"]
        argv += [word for path in [str(SESSION_KIT), *extensions] for word in ("--extension", path)]
        argv += ["--session", str(session)] if session else ["--no-session"]
        self.errors = (Path(env["PI_CODING_AGENT_DIR"]) / "pi.stderr").open("ab")
        self.process = subprocess.Popen(
            argv,
            cwd=cwd,
            env=env,
            text=True,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=self.errors,
        )
        self.records: queue.Queue[str | None] = queue.Queue()
        self.sent = 0
        threading.Thread(target=self._pump, daemon=True).start()

    def __enter__(self) -> Pi:
        return self

    def __exit__(self, *_: object) -> None:
        """Stop the process."""
        self.process.terminate()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.errors.close()

    def _pump(self) -> None:
        """Queue the output lines, then `None`."""
        assert self.process.stdout
        for line in self.process.stdout:
            self.records.put(line)
        self.records.put(None)

    def run(self, command: dict, timeout: float, until: str = "response") -> dict:
        """Send `command` and return its response, or with `until` the event of that type after it."""
        assert self.process.stdin
        self.sent += 1
        request = f"live-{self.sent}"
        deadline = time.monotonic() + timeout
        try:
            self.process.stdin.write(json.dumps({"id": request, **command}) + "\n")
            self.process.stdin.flush()
            while True:
                line = self.records.get(timeout=max(deadline - time.monotonic(), 0))
                if line is None:
                    raise Died(f"Pi exited with {self.process.wait()}: '{self._stderr()}'")
                record = json.loads(line)
                answered = record.get("type") == "response" and record.get("id") == request
                if answered and not record.get("success"):
                    raise Died(f"Pi refused `{command['type']}`: '{record.get('error')}'")
                if (answered and until == "response") or record.get("type") == until:
                    return record
        except queue.Empty:
            raise Died(f"`{command['type']}` took over {timeout:.0f} s") from None
        except BrokenPipeError as error:
            raise Died(f"Pi closed its input: '{self._stderr()}'") from error

    def _stderr(self) -> str:
        """The end of what Pi wrote to standard error."""
        return Path(self.errors.name).read_text(errors="replace")[-1000:]


def _now() -> str:
    """The time as Pi writes it."""
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def entries(session: Path) -> list[dict]:
    """The entries of a session file. A line cut off by a kill is skipped."""
    found = []
    # Only "\n" ends a line: Pi leaves U+2028 and U+2029 unescaped inside them.
    for line in session.read_text().split("\n"):
        try:
            found.append(json.loads(line))
        except ValueError:
            continue
    return found


def append(session: Path, messages: list[dict], model: dict) -> None:
    """Add scripted messages after the last entry, as if `model` had written the assistant's."""
    parent = next((e["id"] for e in reversed(entries(session)) if e["type"] != "session"), None)
    zero = dict.fromkeys(("input", "output", "cacheRead", "cacheWrite"), 0)
    with session.open("a") as out:
        for message in messages:
            full = {**message, "timestamp": int(time.time() * 1000)}
            if message["role"] == "assistant":
                calls = any(block["type"] == "toolCall" for block in message["content"])
                full |= {"api": model["api"], "provider": model["provider"], "model": model["id"]}
                full["usage"] = {**zero, "totalTokens": 0, "cost": {**zero, "total": 0}}
                full["stopReason"] = "toolUse" if calls else "stop"
            entry = {"type": "message", "id": secrets.token_hex(4), "parentId": parent, "timestamp": _now()}
            out.write(json.dumps({**entry, "message": full}) + "\n")
            parent = entry["id"]


def write_session(session: Path, cwd: Path, messages: list[dict], model: dict) -> None:
    """Create a session file in `cwd` that holds `messages`."""
    header = {"type": "session", "version": 3, "id": secrets.token_hex(16), "timestamp": _now()}
    session.write_text(json.dumps({**header, "cwd": str(cwd)}) + "\n")
    append(session, messages, model)


def usage_of(entry: dict) -> dict:
    """The usage Pi recorded on a reply, a compaction or a usage entry."""
    holder = entry.get("message", entry) if entry.get("type") == "message" else entry
    return holder.get("usage") or {}


def cost(session: Path) -> float:
    """Dollars Pi reported for everything in a session file."""
    return sum((usage_of(entry).get("cost") or {}).get("total", 0.0) for entry in entries(session))


def context_tokens(entry: dict) -> int:
    """Tokens of the prompt that a reply answered."""
    usage = usage_of(entry)
    return sum(usage.get(key, 0) for key in ("input", "cacheRead", "cacheWrite"))


def tool_output(session: Path) -> str:
    """The text of every tool result in a session."""
    return "\n".join(
        block.get("text", "")
        for entry in entries(session)
        if (entry.get("message") or {}).get("role") == "toolResult"
        for block in entry["message"]["content"]
    )


def replies(session: Path, after: str) -> list[dict]:
    """The assistant entries that follow the user message `after`."""
    found: list[dict] = []
    started = False
    for entry in entries(session):
        message = entry.get("message") or {}
        content = message.get("content")
        if message.get("role") == "user" and isinstance(content, list):
            started = started or "".join(block.get("text", "") for block in content) == after
        elif started and message.get("role") == "assistant":
            found.append(entry)
    return found


def calls(replies: list[dict]) -> list[tuple[str, dict]]:
    """`(tool, arguments)` of every tool call in these replies."""
    return [
        (block["name"], block["arguments"])
        for reply in replies
        for block in reply["message"]["content"]
        if block["type"] == "toolCall"
    ]
