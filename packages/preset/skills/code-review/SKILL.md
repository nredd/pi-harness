---
name: code-review
description: "Review the changes since a fixed point (commit, branch, tag, or merge-base) along two axes: Standards (does the code follow this repo's documented coding standards?) and Spec (does the code match what the originating issue/spec asked for?). Runs both reviews in parallel read-only `review-standards` and `review-spec` sub-agents through their configured review routes (plus trigger-gated `review-coherence` for architectural coherence) and reports them side by side. Use when the user wants to review a branch, a PR, work-in-progress changes, or asks to \"review since X\"."
---

Load `/skill:shipping-contract` for role ownership, review and admission rules.

Two-axis review of the diff between `HEAD` and a fixed point the user supplies:

- **Standards**: does the code conform to this repo's documented coding standards?
- **Spec**: does the code faithfully implement the originating issue / spec?

Both axes run as **parallel `review-standards` and `review-spec` sub-agents** (read-only with `git_diff`, `git_show`, `git_log`, `git_status`, `read`, `grep`, `find`, and zero edit/write/shell access) so they don't pollute each other's context, then this skill aggregates their findings.

Model ownership stays in the deployment's `subagents.json`: `agentModels["review-standards"]`, `agentModels["review-spec"]`, and `agentModels["review-coherence"]` must select physical models or tiers with physical chains (`@review-standards`, `@review-spec`, `@review-coherence`). This skill supplies no model override or candidate list.

## Process

### 1. Pin the fixed point

Whatever the user said is the fixed point (a commit SHA, branch name, tag, `main`, `HEAD~5`, etc.). If they didn't specify one, ask for it.

Disable replacement objects (`export GIT_NO_REPLACE_OBJECTS=1`) for every caller-side Git command from base selection through final verification. Resolve the fixed point and capture the final full reviewed HEAD SHA before dispatch: `git rev-parse <fixed-point>` and `git rev-parse HEAD`. For a non-PR review, use the resolved fixed point as `<reviewed-base>`.

**Original base rule.** For a PR or intended PR, `<reviewed-base>` is the original base: the merge-base recorded before its first shipping review round. It is authoritative and never overwritten. Only when no base is recorded and no review round exists yet, compute `GIT_NO_REPLACE_OBJECTS=1 git merge-base <target> <head>` once against the PR or intended target base and immediately record its full SHA as `<reviewed-base>`, and preserve it across every later HEAD change, carrying it into PR receipts and handback. Accept a caller-supplied base only if it equals the record; a conflict stops the round. If a prior round exists but its record is missing, keep the round pending and recover it from PR receipts or an earlier handback; never recompute. Verify HEAD descends from it and stop otherwise.

Select the mode and pin its review base before dispatching reviewers. Use the full SHAs in the selected diff command and matching commit list:

- `whole`: `<review-base>` equals `<reviewed-base>`. Use `git diff <reviewed-base>...<reviewed-head>` (three-dot, so the comparison is against the merge-base) and `git log <reviewed-base>..<reviewed-head> --oneline`.
- `corrective`: `<review-base>` is the prior reviewed HEAD. Verify `<reviewed-base>` is an ancestor of `<review-base>` and `<review-base>` is an ancestor of `<reviewed-head>`. Use `git diff <review-base>..<reviewed-head>` and `git log <review-base>..<reviewed-head> --oneline`. Keep `<reviewed-base>` as the separate original base, not the start of the corrective range.

Before going further, confirm the selected refs resolve, all changes are committed, and the selected diff is non-empty. A bad ref or empty diff should fail here, not inside two parallel sub-agents. Before aggregating, resolve `HEAD` again. Advancing `HEAD` does not automatically invalidate or discard reports when the prior `<reviewed-head>` remains an ancestor of current `HEAD`: inspect `<reviewed-head>..<current-head>`. For minimal or mechanical follow-ups (e.g., applying agreed review tweaks, lint/format/type fixes, test/doc polish, changelog edits, or trivial conflict resolution that does not alter reviewed behavior or design), retain prior accepted `whole` reports -- either carrying them forward with the follow-up delta noted, or pairing them with a `corrective` delta review over `<prior-head>..<current-head>` that composes with the prior accepted `whole` round for merge admission. Restart a fresh `whole` round from this step with the preserved `<reviewed-base>` only for substantive changes (altered behavior, public API/design changes, security/safety invariant changes, nontrivial merge conflict resolution across reviewed logic, or rewritten history where `<reviewed-head>` is no longer an ancestor).

### 2. Identify the spec source

Look for the originating spec, in this order:

1. Issue references in the commit messages (`#123`, `Closes #45`, GitLab `!67`, etc.), fetched with the repo's documented tracker workflow, else `gh issue view <N>` (read the comments too).
2. A path the user passed as an argument.
3. A spec file under `docs/`, `specs/`, or `.scratch/` matching the branch name or feature.
4. If nothing is found, ask the user where the spec is. If they confirm there is none, record that verified absence and still invoke the **Spec** sub-agent.

### 3. Identify the standards sources

Search the repo for every file that documents how code should be written. When `CODING_STANDARDS.md` or `CONTRIBUTING.md` exists, it must be on the list.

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
- **Speculative Generality**: abstraction, parameters, unused config knobs, fallback branches, or hooks added for needs the spec doesn't have. → delete it; inline back until a real need shows.
- **Message Chains**: long `a.b().c().d()` navigation the caller shouldn't depend on. → hide the walk behind one method on the first object.
- **Middle Man**: a class or function that mostly just delegates onward. → cut it, call the real target direct.
- **Refused Bequest**: a subclass or implementer that ignores or overrides most of what it inherits. → drop the inheritance, use composition.

### 4. Spawn both sub-agents in parallel

A top-level parent spawns two `Agent` calls in one message, `subagent_type: "review-standards"` and `subagent_type: "review-spec"`, both with `run_in_background: true`, and no `model` override. A delegated session uses background calls when the runtime supports them (#1490). Wait until parallel tool calls and subagents complete: end the turn to wait without polling, and consume both wakes before returning; outstanding children are cancelled when the parent run settles or stops. Use blocking calls when required by the runtime, including Plan mode. The configured `agentModels` route selects each reviewer model (`@review-standards`, `@review-spec`, and `@review-coherence`).

For every invocation, record axis, mode, original base, review base, HEAD, identity and model.

Both axis prompts include the repository path, the selected mode, the full `Original base`, `Review base`, and `Reviewed HEAD` SHAs, and the selected mode's diff command and commit list from step 1.

- **Standards prompt** (`Axis: Standards`): include the standards file paths/excerpts found in step 3, **plus the smell baseline from step 3** pasted in full.
- **Spec prompt** (`Axis: Spec`): include the spec text or issue details with clear line/section references.

Always invoke the Spec sub-agent. When absence is verified in step 2, explicitly supply "No spec available." and the full SHAs so it returns the no-spec receipt. An unlocated spec without confirmation is not verified absence; ask before dispatch (a delegated worker asks its parent).

Verify each returned report on substance before accepting. Never accept a self-reported review:
- `HEAD` matches `<reviewed-head>`, or `<reviewed-head>` remains an ancestor of current `HEAD` with only a minimal/mechanical follow-up in `<reviewed-head>..<current-head>` (carried forward with the delta noted, or covered by a `corrective` delta); never accept a report from rewritten non-ancestor history or across an unreviewed substantive change.
- The report states the matching `Axis`, `Mode`, full `Original base`, `Review base`, and `Reviewed HEAD` (40 or 64 lowercase hex characters; never abbreviated).
- `Checked:` is non-empty and covers the changed files / rules, and `Findings:` lists structured findings or `None.` without unreported gaps. Do not abort or guess on a gap; report any unreadable file or diff explicitly.
- If one slot fails, is incomplete, or targets the wrong SHA/range, retry **only that slot** on the pinned round; do not discard or invalidate another healthy slot.

**Review roles & required slots:**

| Slot | Kind | WORKER-CORRECTION | PARENT-ADMISSION |
| --- | --- | --- | --- |
| Standards | axis | always | always |
| Spec | axis | always | always |
| Parent critic | critic | never | always |
| Parent design critic | critic | never | design-level work |
| Worker critic | critic | worker can spawn critic | never |

In `PARENT-ADMISSION`, for design-level work the parent dispatches `review-coherence` via `@frontier` in `Parent design critic` when any objective coherence/design trigger fires: a new module, script, CLI, CI workflow, config surface, or public interface; `>5` changed files; `>250` net added lines; or cross-cutting persistence, concurrency, auth, orchestration, or wire-format changes. Workers with `review-coherence` in `allowed_subagents` can also run `Agent(subagent_type: "review-coherence")` (no `model` override, routing via `@review-coherence`) in `WORKER-CORRECTION` when those triggers fire (recording its output on `Worker critic:`, never on a parent admission slot). A worker critic never fills a parent admission slot. Classify each slot independently as `NOT REQUIRED`, `PENDING`, `ACCEPTED (replacement)`, or `ACCEPTED`. In `WORKER-CORRECTION`, all required slots must be accepted before authorizing fixes. Admission requires every required `PARENT-ADMISSION` slot accepted either in a `whole` round from the original base to the final `HEAD`, or via a prior accepted `whole` round whose reviewed `HEAD` remains an ancestor of the final `HEAD` with only minimal/mechanical follow-ups (carried forward with the delta noted, or paired with a `corrective` delta review over `<prior-head>..<final-head>`).

### 5. Aggregate

Present the two reports under `## Standards` and `## Spec` headings, verbatim or lightly cleaned. Do **not** merge or rerank findings, because the two axes are deliberately separate (see _Why two axes_).

End with a one-line summary: total findings per axis, and the worst issue _within each axis_ (if any). Don't pick a single winner across axes: that's the reranking the separation exists to prevent.

## Why two axes

A change can pass one axis and fail the other:

- Code that follows every standard but implements the wrong thing → **Standards pass, Spec fail.**
- Code that does exactly what the issue asked but breaks the project's conventions → **Spec pass, Standards fail.**

Reporting them separately stops one axis from masking the other.
