# @nredd/pi-compact-tools

Render-only stock Pi `1.10.0` extension that compresses tool rows into one-line summaries and rolls consecutive compact tool calls between assistant prose messages into collapsible activity cards. Errored and image-bearing tool calls detach automatically so failures and images are never hidden, and expanding a row or card opens the native renderer where available.

The harness preset loads this package from its installed checkout. Use `/compact-tools` (or `/compact-tools show|reload|group on|off|verbosity low|medium|high|preset quiet|balanced|verbose`) to inspect and adjust settings.

## Defaults and `verbosity`

Default configuration uses `language: "en"`, `verbosity: "medium"`, `default: { mode: "compact" }`, and `grouping: { enabled: true, kinds: ["*"] }`:

- `verbosity: "medium"` (default): `edit` uses `diff` (title plus up to two changed lines); `Agent`, `SubagentWorkflow`, `plan_mode_question`, `plan_mode_complete`, `exit_plan_mode`, `request_plan_review`, `get_subagent_result`, `steer_subagent`, and `stop_subagent` stay on their `native` renderers; all other stock and harness tools resolve to `compact` and participate in inter-message activity grouping.
- `verbosity: "low"`: `edit` and subagent helper calls (`get_subagent_result`, `steer_subagent`, `stop_subagent`) also compress to `compact` and join inter-message activity cards; `Agent`, `SubagentWorkflow`, and plan-mode tools stay `native`. Errors still detach and surface standalone.
- `verbosity: "high"`: all tools resolve to `native` unless explicitly overridden under `tools`.

## Harness Tool Summaries

Built-in one-line English summarizers cover stock tools (`read`, `write`, `edit`, `grep`, `find`, `ls`, `bash`, `powershell` -- preferring `toolSummary` over raw `command` and showing `ctrl+b bg` while running when `canBackground` is set) and harness tools:

- **Planning & orchestration**: `update_steps` (`steps · N/M done · <active title>`), `manage_task`, `schedule`, `monitor_start`, `monitor_read`, `monitor_stop`, `goal_update`, `orchestrator_checkpoint`
- **Git & GitHub**: `git_status`, `git_diff`, `git_log`, `git_show`, `git_commit`, `git_worktree_*`, `gh_*`
- **Language & remote tools**: `cargo_*`, `py_*`, `ssh_exec`, `ssh_pull`, `ssh_push`, `resource_snapshot`
- **Memory & scratchpad**: `memory_write`, `memory_read`, `memory_search`, `memory_forget`, `memory_restore`, `memory_status`, `memory_consolidate`, `scratchpad`
- **Web, capabilities & routing**: `web_search`, `fetch_content`, `get_search_content`, `source_check`, `search_tools`, `list_capabilities`, `promote_tools`, `demote_tools`, `subscription_usage`

## Configuration Path

Config resolution checks paths in order:

1. `PI_COMPACT_TOOLS_CONFIG` environment variable (when set and non-empty)
2. `<agentDir>/pi-compact-tools.json`
3. Legacy fallback `<agentDir>/extensions/pi-compact-tools/config.json` (when the primary file is absent)

## Attribution

This package derives from [`moonqianqiu/pi-compact-tools`](https://github.com/moonqianqiu/pi-compact-tools) version 0.7.11. The original authorship and [MPL-2.0 license](LICENSE) are retained. Local changes adapt the source, tests, defaults, and summarizers to stock Pi `1.10.0` and this repository.
