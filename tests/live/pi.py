"""Stock Pi in RPC mode with this checkout's `session-kit`, and the session files it reads and writes."""

from __future__ import annotations

import json
import os
import queue
import secrets
import subprocess
import sys
import threading
import time
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"
SESSION_KIT = ROOT / "packages/session-kit/src/index.ts"
# Every `session-kit` feature but `compaction`, so it adds no tool, prompt text or request of its own.
OTHER_FEATURES = (
    *("titles", "rules", "goal", "loop", "monitor", "tasks", "ergonomics", "inspector"),
    *("diff", "stats", "mon", "watchdog"),
)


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
    kit: dict = {feature: {"enabled": False} for feature in OTHER_FEATURES}
    # No background summary: it would be a paid request that nothing uses.
    kit["compaction"] = {"minNetSavingsTokens": 10**12}
    (target / "pi-session-kit.json").write_text(json.dumps(kit))
    return target


def environment(agent: Path, home: Path, tree: Path | None) -> dict[str, str]:
    """The caller's environment without its Pi session, with a private home and the tree importable."""
    # What would tell the model where it was started from goes too.
    drop = ("PI_", "VIRTUAL_ENV", "PWD", "OLDPWD", "INIT_CWD")
    env = {key: value for key, value in os.environ.items() if not key.startswith(drop)}
    env |= {"PI_CODING_AGENT_DIR": str(agent), "HOME": str(home)}
    # This interpreter's directory holds the `python` with pytest that the model's commands get.
    env["PATH"] = f"{Path(sys.executable).parent}{os.pathsep}{env.get('PATH', '')}"
    if tree:
        env["PYTHONPATH"] = str(tree / "src")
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
        self.errors = (Path(env["HOME"]) / "pi.stderr").open("ab")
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
        self.process.terminate()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.errors.close()

    def _pump(self) -> None:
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
                    raise Died(f"Pi exited with {self.process.wait()}: {self._stderr()}")
                record = json.loads(line)
                answered = record.get("type") == "response" and record.get("id") == request
                if answered and not record.get("success"):
                    raise Died(f"Pi refused `{command['type']}`: {record.get('error')}")
                if (answered and until == "response") or record.get("type") == until:
                    return record
        except queue.Empty:
            raise Died(f"`{command['type']}` took over {timeout:.0f} s") from None
        except BrokenPipeError:
            raise Died(f"Pi closed its input: {self._stderr()}") from None

    def _stderr(self) -> str:
        return Path(self.errors.name).read_text(errors="replace")[-1000:]


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def entries(session: Path) -> list[dict]:
    """The entries of a session file. A line cut off by a kill is skipped."""
    found = []
    for line in session.read_text().splitlines():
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
