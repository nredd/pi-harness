---
name: code-review
description: "Review the changes since a fixed point (commit, branch, tag, or merge-base) along two axes: Standards (does the code follow this repo's documented coding standards?) and Spec (does the code match what the originating issue/spec asked for?). Runs both reviews in parallel read-only `code-reviewer` sub-agents through the configured review route and reports them side by side. Use when the user wants to review a branch, a PR, work-in-progress changes, or asks to \"review since X\"."
---

Load `/skill:shipping-contract` for role ownership, review and admission rules.

Two-axis review of the diff between `HEAD` and a fixed point the user supplies:

- **Standards**: does the code conform to this repo's documented coding standards?
- **Spec**: does the code faithfully implement the originating issue / spec?

Both axes run as **parallel `code-reviewer` sub-agents** (read-only, isolated `tools: read` with `extensions: false` and a fixed 3-SHA output template; defined by the `code-reviewer` agent) so they don't pollute each other's context, then this skill aggregates their findings.

Model ownership stays in the deployment's `subagents.json`: `agentModels["code-reviewer"]`
selects the binding and `modelTiers` resolves a tier to a chain or router profile. That profile
owns physical candidates and quota policy. This skill supplies no model override or candidate list.

The issue tracker should have been provided to you. If `docs/agents/issue-tracker.md` is missing, tell the user to run `/setup-matt-pocock-skills`.

## Process

### 1. Pin the fixed point

Whatever the user said is the fixed point (a commit SHA, branch name, tag, `main`, `HEAD~5`, etc.). If they didn't specify one, ask for it.

Disable replacement objects (`export GIT_NO_REPLACE_OBJECTS=1`) for every caller-side Git command from base selection through final verification. Resolve the fixed point and capture the final full reviewed HEAD SHA before dispatch: `git rev-parse <fixed-point>` and `git rev-parse HEAD`. For a non-PR review, use the resolved fixed point as `<reviewed-base>`.

**Original base rule.** For a PR or intended PR, `<reviewed-base>` is the original base: the merge-base recorded before its first shipping review round. It is authoritative and never overwritten. Only when no base is recorded and no review round exists yet, compute `GIT_NO_REPLACE_OBJECTS=1 git merge-base <target> <head>` once against the PR or intended target base and immediately record its full SHA as `<reviewed-base>`, and preserve it across every later HEAD change, carrying it into PR receipts and handback. Accept a caller-supplied base only if it equals the record; a conflict stops the round. If a prior round exists but its record is missing, keep the round pending and recover it from PR receipts or an earlier handback; never recompute. Verify HEAD descends from it and stop otherwise.

Select the mode and pin its review base before building evidence. Use the full SHAs in the selected diff command and matching commit list:

- `whole`: `<review-base>` equals `<reviewed-base>`. Use `git diff <reviewed-base>...<reviewed-head>` (three-dot, so the comparison is against the merge-base) and `git log <reviewed-base>..<reviewed-head> --oneline`.
- `corrective`: `<review-base>` is the prior reviewed HEAD. Verify `<reviewed-base>` is an ancestor of `<review-base>` and `<review-base>` is an ancestor of `<reviewed-head>`. Use `git diff <review-base>..<reviewed-head>` and `git log <review-base>..<reviewed-head> --oneline`. Keep `<reviewed-base>` as the separate original base, not the start of the corrective range.

Before going further, confirm the selected refs resolve, all changes are committed, and the selected diff is non-empty. A bad ref or empty diff should fail here, not inside two parallel sub-agents. Before aggregating, resolve `HEAD` again; if it differs from `<reviewed-head>`, discard both reports and restart from this step with the preserved `<reviewed-base>`. A corrective-delta review is supplemental only and never replaces either required whole-PR axis.

### 2. Identify the spec source

Look for the originating spec, in this order:

1. Issue references in the commit messages (`#123`, `Closes #45`, GitLab `!67`, etc.), fetched via the workflow in `docs/agents/issue-tracker.md`.
2. A path the user passed as an argument.
3. A spec file under `docs/`, `specs/`, or `.scratch/` matching the branch name or feature.
4. If nothing is found, ask the user where the spec is. If they confirm there is none, record that verified absence and still invoke the **Spec** sub-agent.

### 3. Identify the standards sources

Anything in the repo that documents how code should be written, such as `CODING_STANDARDS.md` or `CONTRIBUTING.md`.

On top of whatever the repo documents, the Standards axis always carries the **smell baseline** below: a fixed set of Fowler code smells (_Refactoring_, ch.3) that applies even when a repo documents nothing. Two rules bind it:

- **The repo overrides.** A documented repo standard always wins; where it endorses something the baseline would flag, suppress the smell.
- **Always a judgement call.** Each smell is a labelled heuristic ("possible Feature Envy"), never a hard violation. Like any standard here, skip anything tooling already enforces.

Each smell reads *what it is* → *how to fix*; match it against the diff:

- **Mysterious Name**: a function, variable, or type whose name doesn't reveal what it does or holds. → rename it; if no honest name comes, the design's murky.
- **Duplicated Code**: the same logic shape appears in more than one hunk or file in the change. → extract the shared shape, call it from both.
- **Feature Envy**: a method that reaches into another object's data more than its own. → move the method onto the data it envies.
- **Data Clumps**: the same few fields or params keep travelling together (a type wanting to be born). → bundle them into one type, pass that.
- **Primitive Obsession**: a primitive or string standing in for a domain concept that deserves its own type. → give the concept its own small type.
- **Repeated Switches**: the same `switch`/`if`-cascade on the same type recurs across the change. → replace with polymorphism, or one map both sites share.
- **Shotgun Surgery**: one logical change forces scattered edits across many files in the diff. → gather what changes together into one module.
- **Divergent Change**: one file or module is edited for several unrelated reasons. → split so each module changes for one reason.
- **Speculative Generality**: abstraction, parameters, or hooks added for needs the spec doesn't have. → delete it; inline back until a real need shows.
- **Message Chains**: long `a.b().c().d()` navigation the caller shouldn't depend on. → hide the walk behind one method on the first object.
- **Middle Man**: a class or function that mostly just delegates onward. → cut it, call the real target direct.
- **Refused Bequest**: a subclass or implementer that ignores or overrides most of what it inherits. → drop the inheritance, use composition.

### 4. Prepare and reconcile portable evidence (`evidence.mjs`)

Because `code-reviewer` is isolated to `tools: read` (`extensions: false`), the caller runs Git and prepares an immutable evidence bundle outside the working tree using this skill's sibling `evidence.mjs` script and a native root-session anchor. Delegated sessions take the `tasks/` anchor and root ID from the `Review context:` line of their system prompt and export the ID as `PI_REVIEW_ROOT_SESSION_ID`. Root callers may still use a native Agent `Output file:` anchor (`<root>/<cwd>/<root-session-id>/tasks/*.output`). The default remains v3; v4 requires `--version 4` until the default flips in a follow-up:

`evidence.mjs` checks anchor path shape, ownership and permissions, not the root provenance of the anchor or `PI_REVIEW_ROOT_SESSION_ID`. A shell-capable worker already runs with the user’s privileges. For admission, the parent re-verifies against its own native root context; the worker’s claim alone does not bind the root.

Never infer bundle or transcript paths, accept transcript paths from agent-written prose, search for an arbitrary `.output`, create a substitute directory, or rely on live working-tree files. A fresh root session with no Agent handback yet runs one bounded read-only Scout first to obtain the anchor. Copy relevant source at the pinned commits, including surrounding code needed to interpret changes, and the exact spec and standards with provenance and line numbers into the bundle, not merely links. Never pass a truncated tool result as evidence. Binary/submodule/unsupported changes require explicit additional evidence.

- **Prepare:** `node <skill-dir>/evidence.mjs prepare --version 4 [--context-lines N] [--max-pages N] [--snapshot [AXIS[,AXIS]:|optional:]repo/path ...] [--pr | --corrective <prior-head>] <repo> <base> <anchor> [[AXIS[,AXIS]:|optional:]LABEL=/abs/path ...]`. Pass `--pr` for whole-PR reviews (required to enforce ancestry) and `--corrective <prior-head>` for corrective reviews; omit `--pr` only for non-PR three-dot reviews. Bundle the relevant standards and spec, and copy relevant surrounding source when needed, never only as `optional:`. Standards and Spec receive the normal diff; the critic receives the wider context diff (default 40 lines). All receive commits and the path inventory. Snapshots are explicit. Labels `diff`, `commits`, `head-file`, `context` and `inventory` are reserved. The default cap is 48 required pages per axis, at most 96; split oversized changes by path group, not corrective rounds. Retain the printed `directory`, `manifest`, `sha256`, `cleanupReceipt`, `mode`, `base`, `reviewBase`, and `head`, and verify they match step 1 before dispatch.
- **Verify & reconcile:** Run `node <skill-dir>/evidence.mjs verify --version 4 <dir> <sha256>` before dispatch, and `node <skill-dir>/evidence.mjs reconcile --version 4 <dir> <sha256> <axis> <transcript.jsonl>` after every axis (and shipping `critic`) returns. `reconcile` re-verifies the bundle and `HEAD`, proves one complete native `read` per required page, and validates the 3-SHA round-binding headers and strict report skeleton. If `verify` or `reconcile` fails, keep the round pending and obtain valid replacement evidence for the same selected mode, original base, review base and HEAD per the `Finding disposition` rule in `/skill:shipping-contract` and the step 5 review-state table. If `HEAD` moved, invalidate the round and select a new one.

Each agent's final report must be the last message, tool-free, with a normal stop.
- **Cleanup:** Once consumers finish (for shipping critics, retain the bundle until all required critic receipts reconcile or the round is invalidated), run `node <skill-dir>/evidence.mjs cleanup <anchor> <dir> <cleanup-receipt>` on success, failure, or invalidation; never remove the transcript anchor or another caller's bundle. Report any cleanup failure.

### 5. Spawn both sub-agents in parallel

A top-level parent spawns two `Agent` calls in one message, both `subagent_type: "code-reviewer"`, `run_in_background: true`, and no `model` override. A delegated session uses background calls when the runtime supports them (#1490). Each completion wakes only the immediate parent session and carries the native `Output file:` handle when transcripts are available. End the turn to wait without polling, and consume both wakes before returning; outstanding children are cancelled when the parent run settles or stops. Use blocking calls when required by the runtime, including Plan mode. Reconcile the native transcripts in either case. An agent-written path is not a native handle; use the **No handle** row when the attempt is no longer outstanding and the runtime did not return a reconcilable handle. The configured `agentModels` route selects the reviewer model. The agent is read-only and already carries the 3-SHA output template, the hard/judgement rule and the word cap: do NOT restate them. Each prompt names its axis and supplies only the axis material. If the review route is quota-parked, wait; do not silently substitute a model.

For every invocation, including non-shipping reviews, record axis, mode, both bases, HEAD, manifest digest, identity and model.

Both axis prompts include the selected mode, full review-base and reviewed HEAD SHAs, and the full original reviewed-base SHA as a separate field. Include only the selected mode's immutable diff command and matching commit list from step 1, bound to the same range as the verified bundle. Also include the verified `manifest.json` path, SHA-256 digest, and required page list for that axis.

- **Standards prompt** (`Axis: Standards`): also include the bundled standards-source files you found in step 3, **plus the smell baseline from step 3** pasted in full (the sub-agent has no other access to it).
- **Spec prompt** (`Axis: Spec`): also include the bundled spec with line numbers so findings can quote them.

Always invoke the Spec sub-agent. When absence is verified in step 2, explicitly supply "No spec available." and the full reviewed HEAD (with mode and both bases) so it returns the authentic SHA-bound no-spec skeleton. An unlocated spec without confirmation is not verified absence; ask before dispatch. A delegated worker asks its parent for that confirmation rather than claiming absence.

If an axis report fails validation or `evidence.mjs reconcile` (including a bare verdict with no `Checked:` list), report it verbatim and place it in the review-state table below; do not reformat or re-derive findings. Compare all four round values (mode, original base, review base, HEAD) to the invocation and verified evidence, including for no-spec reports. Each reported Git object ID must exactly match its full pinned manifest value (40 or 64 lowercase hexadecimal characters), never an abbreviation. Do not aggregate an incomplete report as a pass.

**Review-state table.** This table is the single source of truth for review status. Each review slot of the selected round sits in exactly one row: the row whose condition holds. Callers report that row's status cell verbatim with its report cell, and take its next action. `HEAD` moving invalidates the round instead: select a new round and evaluate every slot afresh.

Select one role for the round: `WORKER-CORRECTION` or `PARENT-ADMISSION`. This role is independent of the evidence mode (`whole` or `corrective`).

| Slot | Kind | WORKER-CORRECTION | PARENT-ADMISSION |
| --- | --- | --- | --- |
| Standards | axis | always | always |
| Spec | axis | always | always |
| Parent critic | critic | never | always |
| Parent design critic | critic | never | design-level work |
| Worker critic | critic | worker can spawn critic | never |

In `PARENT-ADMISSION`, for design-level work the parent runs the second critic via `@frontier` in the `Parent design critic` slot. Otherwise that slot is absent and is never dispatched. The `Worker critic` slot is required for `WORKER-CORRECTION` when available; temporary quota parking does not make it optional. A retry replaces an attempt in its slot, not the slot itself. Facts, per slot and attempt:

- `axis`, `critic`: the slot's kind; `required`: the slot's required cell holds for this round
- `dispatched`: the current attempt was dispatched; `awaiting`: it is queued or running and no final report has arrived; `handle`: it has an identifiable, reconcilable transcript handle; `reported`: the final response arrived, even if it lacks a valid report. A background attempt can be `awaiting` before its wake delivers a handle. An attempt with a handle is either `awaiting` or `reported`; a terminal error with a handle is a final response to validate.
- `reconciled`: `verify`, `reconcile` and report validation passed and the reviewer reported no missing or insufficient evidence
- `replacement`: the current attempt follows a discarded attempt in this round
- `axes-ok`: the axes bundle still passes `verify`
- `invalidated`: a reconciled receipt was discarded by the retry rules below. It stays set until the slot is redispatched

| State | Condition | Status | Report | Next action |
| --- | --- | --- | --- | --- |
| **Not required** | `!required && !dispatched` | `NOT REQUIRED` | Nothing further. | None; the slot never blocks. |
| **Not dispatched** | `required && !dispatched` | `PENDING (not dispatched)` | Why it is not dispatched, and the next owner and action. | Dispatch it on a verified bundle bound to the selected round. |
| **No handle** | `dispatched && !awaiting && !handle` | `PENDING (no handle)` | The missing-handle reason, any returned output verbatim (never as a receipt), and the next owner and action. | Redispatch with an identifiable handle; a delegated caller hands the pinned round and prerequisites back to the root for dispatch. |
| **Running** | `awaiting` | `PENDING (running)` | The transcript handle if available; otherwise the native attempt ID, next owner and action. | Wait for the final report. A running slot never holds back dispatching any other slot, including a critic. |
| **Rejected** | `axis && handle && reported && !reconciled \|\| critic && handle && reported && !reconciled && !axes-ok` | `PENDING (rejected)` | The transcript handle and the rejected output verbatim. | Apply the paired retry rule below. |
| **Critic-only failure** | `critic && handle && reported && !reconciled && axes-ok` | `PENDING (critic retry)` | The transcript handle and the rejected output verbatim. | Keep every axis row; retry only this critic slot on a verified bundle bound to the same round. |
| **Invalidated** | `reconciled && invalidated` | `PENDING (invalidated)` | The transcript handle, the discarded receipt verbatim (never as a receipt) and its cause. | Redispatch it on a verified bundle, rebuilt when needed. |
| **Retry succeeded** | `reconciled && !invalidated && replacement` | `ACCEPTED (replacement)` | Its receipt fields and the discarded attempts verbatim. | None. |
| **Accepted** | `reconciled && !invalidated && !replacement` | `ACCEPTED` | Its receipt fields. | None. |

- Paired retry: an axis rejection schedules a fresh attempt for both axes. On a critic rejection, re-verify the axes bundle and `HEAD` independently of their reports: if `HEAD` moved start a new round; if the axes bundle still verifies take the **Critic-only failure** row; otherwise schedule fresh attempts for both axes and this critic. Only otherwise valid axis receipts move to **Invalidated**; every other axis keeps its own row until redispatch. Superseded attempts cannot supply replacement receipts. Rebuild any failed bundle before redispatch. A receipt relying on a bundle that no longer verifies is itself invalidated; another critic's rejected report alone never invalidates a critic receipt.
- Independence: classify each slot separately; never infer one slot's status from another's. Dispatch, reconcile and report each applicable critic regardless of axis status.
- Patch: in `WORKER-CORRECTION`, every required slot must be in **Retry succeeded** or **Accepted** before adjudication can authorize a fix; a `corrective` round can authorize only a corrective batch. A slot that is not required never blocks patch or admission, but an accepted optional receipt's findings still enter adjudication.
- Admission: a `corrective` round never admits. Admission needs every required slot in an accepted row of a `whole` `PARENT-ADMISSION` round from the original base to the final `HEAD`.
- Worker and parent critics are separate slots. A worker critic never fills a parent critic slot; only the parent's own critic in an accepted row does. A parent reviewing its own fixes uses the admission slot set for adjudication, but a `corrective` review of those fixes still cannot admit.

### 6. Aggregate

Present the two reports under `## Standards` and `## Spec` headings, verbatim or lightly cleaned. Do **not** merge or rerank findings, because the two axes are deliberately separate (see _Why two axes_).

End with a one-line summary: total findings per axis, and the worst issue _within each axis_ (if any). Don't pick a single winner across axes: that's the reranking the separation exists to prevent.

## Why two axes

A change can pass one axis and fail the other:

- Code that follows every standard but implements the wrong thing → **Standards pass, Spec fail.**
- Code that does exactly what the issue asked but breaks the project's conventions → **Spec pass, Standards fail.**

Reporting them separately stops one axis from masking the other.
