---
name: code-review
description: "Review the changes since a fixed point (commit, branch, tag, or merge-base) along two axes: Standards (does the code follow this repo's documented coding standards?) and Spec (does the code match what the originating issue/spec asked for?). Runs both reviews in parallel, each in a fresh context that didn't write the change, and reports them side by side. Use when the user wants to review a branch, a PR, work-in-progress changes, or asks to \"review since X\"."
---

Load the `shipping-contract` skill for role ownership, review and admission rules.

Two-axis review of the diff between `HEAD` and a fixed point the user supplies:

- **Standards**: does the code conform to this repo's documented coding standards?
- **Spec**: does the code faithfully implement the originating issue / spec?

Each axis gets its own reviewer, so they don't pollute each other's context, then this skill aggregates their findings.

## Process

### 1. Pin the fixed point

Whatever the user said is the fixed point (a commit SHA, branch name, tag, `main`, `HEAD~5`, etc.). If they didn't specify one, ask for it.

Disable replacement objects for every caller-side Git command from base selection through final verification: put `GIT_NO_REPLACE_OBJECTS=1` before each one, because an `export` may not last until your next command. Resolve the fixed point and capture the final full reviewed HEAD SHA before dispatch: `git rev-parse <fixed-point>` and `git rev-parse HEAD`. For a non-PR review, use the resolved fixed point as `<reviewed-base>`.

**Original base rule.** For a PR or intended PR, `<reviewed-base>` is the original base: the merge-base recorded before its first shipping review round. For a lane of an `Integration batch` the target is the integration branch. The base is authoritative and never overwritten. Only when no base is recorded and no review round exists yet, compute `GIT_NO_REPLACE_OBJECTS=1 git merge-base <target> <head>` once against the PR or intended target base and immediately record its full SHA as `<reviewed-base>`, and preserve it across every later HEAD change, carrying it into PR receipts and handback. Accept a caller-supplied base only if it equals the record; a conflict stops the round. If a prior round exists but its record is missing, keep the round pending and recover it from PR receipts or an earlier handback; never recompute. Verify HEAD descends from it and stop otherwise.

Select the mode and pin its review base before dispatching reviewers. Use the full SHAs in the selected diff command and matching commit list:

- `whole`: `<review-base>` equals `<reviewed-base>`. Use `git diff <reviewed-base>...<reviewed-head>` (three-dot, so the comparison is against the merge-base) and `git log <reviewed-base>..<reviewed-head> --oneline`.
- `corrective`: `<review-base>` is the prior reviewed HEAD. Verify `<reviewed-base>` is an ancestor of `<review-base>` and `<review-base>` is an ancestor of `<reviewed-head>`. Use `git diff <review-base>..<reviewed-head>` and `git log <review-base>..<reviewed-head> --oneline`. Keep `<reviewed-base>` as the separate original base, not the start of the corrective range.

Before going further, confirm the selected refs resolve, all changes are committed, and the selected diff is non-empty. A bad ref or empty diff should fail here, not inside two parallel reviews. Before aggregating, resolve `HEAD` again. Advancing `HEAD` does not automatically invalidate or discard reports when the prior `<reviewed-head>` remains an ancestor of current `HEAD`: inspect `<reviewed-head>..<current-head>`. For minimal or mechanical follow-ups (e.g., applying agreed review tweaks, lint/format/type fixes, test/doc polish, changelog edits, or trivial conflict resolution that does not alter reviewed behavior or design), retain prior accepted `whole` reports -- either carrying them forward with the follow-up delta noted, or pairing them with a `corrective` delta review over `<prior-head>..<current-head>` that composes with the prior accepted `whole` round for merge admission. Restart a fresh `whole` round from this step with the preserved `<reviewed-base>` only for substantive changes (altered behavior, public API/design changes, security/safety invariant changes, nontrivial merge conflict resolution across reviewed logic, or rewritten history where `<reviewed-head>` is no longer an ancestor).

### 2. Identify the spec source

Look for the originating spec, in this order:

1. Issue references in the commit messages (`#123`, `Closes #45`, GitLab `!67`, etc.), fetched with the repo's documented tracker workflow, else `gh issue view <N>` (read the comments too).
2. A path the user passed as an argument.
3. A spec file under `docs/`, `specs/`, or `.scratch/` matching the branch name or feature.
4. If nothing is found, ask the user where the spec is. If they confirm there is none, record that verified absence and still run the **Spec** review.

### 3. Identify the standards sources

Search the repo for every file that documents how code should be written. When `CODING_STANDARDS.md` or `CONTRIBUTING.md` exists, it must be on the list.

The `codebase-design` skill is always on the list too. Resolve its folder like the role texts in step 4, `cd -P <this skill's folder>/../codebase-design`, and give reviewers the absolute path of its `SKILL.md`; if it is not there, the slots that need it stay `PENDING`. List every addition that needs the owner's approval under its `Repo tooling` section, each with that approval, quoted with who gave it and where, or `no approval found`.

On top of whatever the repo documents, the `review-standards` role text carries the built-in 12-item Fowler **smell baseline** (_Refactoring_, ch.3, including unused config knobs and fallback branches under `Speculative Generality`). Two rules bind it:

- **The repo overrides.** A documented repo standard always wins; where it endorses something the baseline would flag, suppress the smell.
- **Always a judgement call.** Each smell is a labelled heuristic ("possible Feature Envy"), never a hard violation. Like any standard here, skip anything tooling already enforces.

### 4. Dispatch the reviewers

**Who may review.** Every slot needs a fresh context that didn't write the change and must not edit it, never the author's own. Use the first option your harness has:

1. A named review agent: `review-standards`, `review-spec`, `critic` or `review-coherence`.
2. A sub-agent that can't write (a read-only agent type or mode) but can read the diff, with the role text as its brief.
3. A separate headless session of your own harness in its read-only mode, briefed the same way.
4. A general sub-agent told not to edit, with the role text as its brief. Check afterwards that `HEAD` and the worktree are unchanged; otherwise its report does not count.

Options 1 to 3 count only if the harness itself blocks writes, also through a shell (running the repo's tests is fine). A name or a brief alone makes it option 4. An option your harness can't start at all, such as a nested session its sandbox blocks, or one that can't read the diff, is one it doesn't have. Paste into the prompt what the reviewer can't reach, such as the issue if it has no network.

None of them: the slot stays `PENDING`. A delegated worker hands such a slot to its parent, which dispatches it on the worker's `HEAD`. A quota-parked or failed reviewer keeps it `PENDING` too: wait or retry, never move down the list, silently substitute a model or tier, or invent a receipt. An agent that your allowed-subagent list leaves out is the parent's to dispatch. Record the model your harness reports, else `not reported`.

The `Parent design critic` gets the strongest model your harness lets you choose, else its default, except as the `Pi:` line below says. Choose no model or thinking level for any other slot.

Pi: call `Agent` with that name as `subagent_type`, `run_in_background: true` (blocking calls in Plan mode) and no `model` or `thinking` override, also for the `Parent design critic`, so `agentModels` picks every reviewer (`Launch overrides` rule in the `shipping-contract` skill).

The role texts are `agents/<name>.md`, beside the `skills/` folder this file really lives in. This skill's folder may be a link, so follow it: `cd -P <this skill's folder>/../../agents`. If the role text is not there, the slot stays `PENDING`. Pass the body without its frontmatter, which describes Pi's agent; the body says how to read in another harness.

Start both axes in one message, in the background if their completion wakes you, also in a delegated session. Otherwise use blocking calls. Wait for both reports without polling before you return: end the turn to wait only if you will be woken. Reviewers still running when your run ends are cancelled. To hand slots to your parent, return once your own reviewers are done, with their reports and every open slot by name with its pins. The parent runs all of them, except a slot whose gap retry is spent (which it parks for the owner), and resumes you with their reports, or starts a new worker on your branch with the whole round; that worker adjudicates it.

For every invocation, record axis, mode, original base, review base, HEAD, identity and model.

Every reviewer prompt includes the repository path, the selected mode, the full `Original base`, `Review base`, and `Reviewed HEAD` SHAs, and the selected mode's diff command and commit list from step 1.

- **Standards prompt** (`Axis: Standards`): include the standards file paths/excerpts, the `codebase-design` path, the list of additions and any repo overrides, all from step 3.
- **Design critic prompt** (`review-coherence`): include the `codebase-design` path and the same list, the issue or spec, owner decisions, and applicable prior dispositions. Paste the context: this critic cannot fetch the issue itself.
- **Spec prompt** (`Axis: Spec`): include the spec text or issue details with clear line/section references.

Always run the Spec review. When absence is verified in step 2, explicitly supply "No spec available." and the full SHAs so it returns the no-spec receipt. An unlocated spec without confirmation is not verified absence; ask before dispatch (a delegated worker asks its parent).

Verify each returned report on substance before accepting. Never accept a self-reported review:
- `HEAD` matches `<reviewed-head>`, or `<reviewed-head>` remains an ancestor of current `HEAD` with only a minimal/mechanical follow-up in `<reviewed-head>..<current-head>` (carried forward with the delta noted, or covered by a `corrective` delta); never accept a report from rewritten non-ancestor history or across an unreviewed substantive change.
- The report states the matching `Axis`, `Mode`, full `Original base`, `Review base`, and `Reviewed HEAD` (40 or 64 lowercase hex characters; never abbreviated).
- `Checked:` is non-empty and covers the changed files / rules, and `Findings:` lists structured findings or `None.` without unreported gaps. Do not abort or guess on a gap; report any unreadable file or diff explicitly.
- For `review-coherence`, check its native binding and findings instead of the axis format. Verify both `Whole change:` and `Local design:` conclusions against the evidence, including changed tests and fixtures. A material unread surface or other material gap leaves the slot `PENDING`; a truncated diff recovered by path is not itself a gap.
- If one slot fails, is incomplete, or targets the wrong SHA/range, retry **only that slot** on the pinned round; do not discard or invalidate another healthy slot. Retry a materially incomplete slot once per pinned round, whatever the gap or holder, naming the gap; a handoff says the retry is spent. Then keep it `PENDING`: a worker hands it to its parent; a parent parks it for the owner with the exact gap.

**Review roles & required slots:**

| Slot | Kind | WORKER-CORRECTION | PARENT-ADMISSION |
| --- | --- | --- | --- |
| Standards | axis | always | always |
| Spec | axis | always | always |
| Parent critic | critic | never | always |
| Parent design critic | critic | never | design-level work |
| Worker critic | critic | always | never |
| Lane design critic | critic | every lane of an `Integration batch` | never |

In `PARENT-ADMISSION`, for design-level work the parent dispatches `review-coherence` in `Parent design critic` when any objective coherence/design trigger fires: a new module, script, CLI, CI workflow, action, config surface, or public interface; `>5` changed files; `>250` net added lines; or cross-cutting persistence, concurrency, auth, orchestration, or wire-format changes. A worker allowed to dispatch `review-coherence` can also run it in `WORKER-CORRECTION` when those triggers fire (recording its output on `Worker critic:`, never on a parent admission slot). In `Lane design critic`, `review-coherence` runs without a trigger and has its own receipt. A worker critic never fills a parent admission slot. Classify each slot independently as `NOT REQUIRED`, `PENDING`, `ACCEPTED (replacement)`, or `ACCEPTED`. In `WORKER-CORRECTION`, all required slots must be accepted before authorizing fixes. Admission requires every required `PARENT-ADMISSION` slot accepted either in a `whole` round from the original base to the final `HEAD`, or via a prior accepted `whole` round whose reviewed `HEAD` remains an ancestor of the final `HEAD` with only minimal/mechanical follow-ups (carried forward with the delta noted, or paired with a `corrective` delta review over `<prior-head>..<final-head>`).

### 5. Aggregate

Present the two reports under `## Standards` and `## Spec` headings, verbatim or lightly cleaned. Do **not** merge or rerank findings, because the two axes are deliberately separate (see _Why two axes_).

End with a one-line summary: total findings per axis, and the worst issue _within each axis_ (if any). Don't pick a single winner across axes: that's the reranking the separation exists to prevent.

## Why two axes

A change can pass one axis and fail the other:

- Code that follows every standard but implements the wrong thing → **Standards pass, Spec fail.**
- Code that does exactly what the issue asked but breaks the project's conventions → **Spec pass, Standards fail.**

Reporting them separately stops one axis from masking the other.
