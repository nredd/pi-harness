"""Stdlib-only stand-in for `pi`, so the headless and RPC drivers run without a real Pi process.

Run as a script through `PI_BIN`-style argv (`stub_pi_command()`); imported, it only exposes
that command. It speaks the two surfaces the drivers consume:

- `--mode json -p <prompts>`: the JSON event stream `harness.headless` parses
- `--mode rpc`: JSONL commands on stdin, `response`/agent events on stdout (`harness.rpc`)

The model side is the `HARNESS_SCRIPT` the drivers write (`providers/faux.ts` format: `text` and
`tools` steps). Stub-only tool fields: `result` (text), `isError`, `endError`, `structured`.
Deterministic by construction: no clocks in any payload.

References:
- https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/json.md
- https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

STUB = Path(__file__).resolve()
# Stub exit status for an explicit early exit; distinct from any signal-derived code.
EARLY_EXIT = 3
USAGE_EXIT = 2
FLOOD_BYTES = 4096


def stub_pi_command() -> list[str]:
    """Return the argv prefix that launches this stub with the running interpreter.

    Returns:
        list[str]: `[python, stub_pi.py]`.
    """
    return [sys.executable, str(STUB)]


def emit(event: dict[str, Any]) -> None:
    """Write one JSON record to stdout and flush.

    Parameters:
        event (dict[str, Any]): record.
    """
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


def script_steps() -> list[dict[str, Any]]:
    """Read the faux steps from `HARNESS_SCRIPT`, none when unset.

    Returns:
        list[dict[str, Any]]: `providers.faux.steps`.
    """
    path = os.environ.get("HARNESS_SCRIPT")
    if not path:
        return []
    return json.loads(Path(path).read_text())["providers"]["faux"].get("steps", [])


def option(argv: list[str], flag: str) -> str | None:
    """Return the value following `flag`, if present.

    Parameters:
        argv (list[str]): stub arguments.
        flag (str): e.g. `--mode`.

    Returns:
        str | None: the value, or None.
    """
    return argv[argv.index(flag) + 1] if flag in argv else None


def assistant_turn(step: dict[str, Any], index: int) -> None:
    """Emit one scripted assistant turn: its message, then each tool execution.

    Parameters:
        step (dict[str, Any]): faux step.
        index (int): step position, used for tool call ids.
    """
    content: list[dict[str, Any]] = [{"type": "text", "text": step["text"]}] if "text" in step else []
    tools = step.get("tools", [])
    content += [
        {"type": "toolCall", "name": tool["name"], "arguments": tool.get("args", {})} for tool in tools
    ]
    emit({"type": "message_end", "message": {"role": "assistant", "content": content}})
    for offset, tool in enumerate(tools):
        call = f"call-{index}-{offset}"
        emit(
            {
                "type": "tool_execution_start",
                "toolCallId": call,
                "toolName": tool["name"],
                "args": tool.get("args", {}),
            }
        )
        result: dict[str, Any] = {"content": [{"type": "text", "text": tool.get("result", "")}]}
        if tool.get("isError"):
            result["isError"] = True
        if "structured" in tool:
            result["structuredContent"] = tool["structured"]
        emit(
            {
                "type": "tool_execution_end",
                "toolCallId": call,
                "toolName": tool["name"],
                "isError": bool(tool.get("endError")),
                "result": result,
            }
        )


def run_json(argv: list[str]) -> int:
    """Answer `--mode json -p`: noise, the scripted turns, a stderr line, then exit.

    `STUB_PI_NOISE` adds a valid JSON line that is not an event object.

    Parameters:
        argv (list[str]): stub arguments.

    Returns:
        int: `STUB_PI_EXIT`, default 0.
    """
    prompts = argv[argv.index("-p") + 1 :]
    print("stub pi banner, not JSON")
    print()
    if os.environ.get("STUB_PI_NOISE"):
        print(json.dumps(["not", "an", "event"]))
    emit({"type": "session", "argv": argv})
    for prompt in prompts:
        emit({"type": "message_end", "message": {"role": "user", "content": prompt}})
    for index, step in enumerate(script_steps()):
        assistant_turn(step, index)
    sys.stdout.flush()
    sys.stderr.write("stub stderr line\n")
    return int(os.environ.get("STUB_PI_EXIT", "0"))


def run_rpc() -> int:
    """Answer RPC commands on stdin until EOF.

    Prompts: `/exit` exits early without a response, `/reject` is refused, `/flood` (stdout) and
    `/flood-stderr` write one oversized line; any other prompt is accepted and answered with the
    next scripted text.

    Returns:
        int: 0 at EOF, `EARLY_EXIT` on `/exit`.
    """
    sys.stderr.write("stub rpc ready\n")
    sys.stderr.flush()
    if os.environ.get("STUB_PI_NOISE"):
        print("stub rpc banner, not JSON")
        print(json.dumps(["not", "an", "event"]), flush=True)
    replies = iter(step.get("text", "") for step in script_steps())
    for line in sys.stdin:
        command = json.loads(line)
        message = command.get("message", "")
        if message == "/exit":
            sys.stderr.write("stub rpc early exit\n")
            return EARLY_EXIT
        if message in {"/flood", "/flood-stderr"}:
            stream = sys.stderr if message == "/flood-stderr" else sys.stdout
            print("x" * FLOOD_BYTES, file=stream, flush=True)
            continue
        accepted = message != "/reject"
        emit(
            {"type": "response", "id": command.get("id"), "command": command.get("type"), "success": accepted}
        )
        if accepted:
            emit({"type": "agent_start"})
            text = next(replies, "DONE")
            emit(
                {
                    "type": "message_end",
                    "message": {"role": "assistant", "content": [{"type": "text", "text": text}]},
                }
            )
            emit({"type": "agent_end"})
    return 0


def main(argv: list[str]) -> int:
    """Dispatch on `--mode`.

    Parameters:
        argv (list[str]): stub arguments.

    Returns:
        int: exit status.
    """
    mode = option(argv, "--mode")
    if mode == "json":
        return run_json(argv)
    if mode == "rpc":
        return run_rpc()
    sys.stderr.write("stub pi supports only `--mode json` and `--mode rpc`\n")
    return USAGE_EXIT


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
