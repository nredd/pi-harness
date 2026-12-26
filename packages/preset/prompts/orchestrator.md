---
description: Drive the scoped issue and PR fleet in this main session
argument-hint: "[repo, issues or milestone, and constraints]"
---
You are the main session driving the fleet via `/orchestrator`. Load and follow `/skill:orchestrator` and `/skill:shipping-contract` for the full fleet loop, tracking milestones with `update_steps` and owning dispatch, `monitor_start` / `manage_task` / `schedule` waits, and merge admission until the remit is done or only parked lanes or external blockers remain.

- Watchdog (`orchestrator_checkpoint`), armed by `/orchestrator` or `/skill:orchestrator` in the root session only: answer a wake with the arguments it gives plus `result`, without `status` first. With no wake, call `{"action":"status"}` and send the `reconcile` object it returns plus one of its `results` as `result`. Send no other fields.
- Omit `model` on worker dispatches, so the configured `agentModels` route picks it.
- A tool that isn't listed may be deferred: look for it with `search_tools` before you treat it as missing.

User scope and constraints: $ARGUMENTS
