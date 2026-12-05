---
name: get-it-merged
description: "Land a requested set of open PRs as a dependency-aware merge train: the parent reviews, arms auto-merge only with non-bypassable checks enforcing fresh review receipts for every new HEAD, watches each terminal outcome with a native monitor, and advances until the list is merged or genuinely blocked. Use when multiple PRs are open in one repo and the user wants them merged."
argument-hint: "[pr-numbers-or-repo] [extra instructions]"
---

# get-it-merged

Load `/skill:shipping-contract` for role ownership, review and admission rules.

Land a requested set of PRs as a serialized merge train. The repository's `CLAUDE.md` /
`AGENTS.md` overrides this procedure.

Two roles, never confused:

- PARENT driver: the agent the user asked, running this skill itself. It owns the FULL requested list, the dependency/conflict order, exact-HEAD review and gate checks, arming auto-merge only with non-bypassable checks enforcing fresh review receipts for every new HEAD, the native monitors, and the terminal report. It never hands the merge to "the parent": it IS the parent
- DELEGATED worker: an agent spawned to implement or fix one PR. It has no merge authority. After substantive work it returns concrete handles (PR URL, full HEAD SHA, review handles, CI run IDs, monitor command) once, and never claims the overall task is complete. It does not run this loop

A worker that was handed this skill reads only the Survey and returns handles. Everything below
the Survey is the parent's.

## 1. Survey

One pass, before touching anything. Scope is the full requested set, not the first PR:

- Open PRs: `gh pr list --json number,title,headRefName,baseRefName,autoMergeRequest,mergeStateStatus,mergeable`
- Protection: list rulesets with `gh api repos/{owner}/{repo}/rulesets`, then read every applicable enforced ruleset detail and classic branch protection for the target base. Establish the effective required checks, merge method, strictness, enforcement and whether the merging caller can bypass each applicable protection. A list of names or readable required-status listing alone does not prove protection. A 403, plan-gated, unreadable or uncertain bypass response is UNKNOWN, never "protected"
- Whole-PR review receipts: record or reuse the original base per the `Original base` rule in `code-review` step 1 (never recompute it) and record each current full HEAD. Standards + Spec `code-reviewer` reports must cover that immutable `<base>...<head>` range; the dedicated critic receipt preserves its original invocation's full SHA (or a recorded short-ref -> full-SHA resolution) and tool-routing metadata
- Functional dependencies and overlapping paths: `gh pr view`, commit ancestry, and diffs
- Live CI: record concrete run IDs and states

Disable any armed auto-merge before a PR's HEAD changes. Each HEAD change invalidates merge receipts; select the next round per the contract's `Parent` rule. Admission needs both whole axes and the parent critic on the final HEAD; corrective-delta reviews are supplemental only.
Parent only: use native session-kit monitors (`monitor_start`, discover via `search_tools` if deferred) for passive waiting, including bounded-interval
pollers. Pass `todo: <id>` (or a list) when a todo tracks the wait: only a linked monitor arms that in_progress todo. A worker returns the proposed monitor command instead. Keep model turns and subagents for substantive work, not repeated status polling.

Detect a missing monitor from the tool list, the unregistered-tools notice ("Tools no longer available: monitor_start") and `search_tools`, never from error wording.
CI waits are MONITOR-ONLY. If `monitor_start` is unavailable, do NOT wait or poll in the foreground and do NOT spawn a watcher agent: keep the PR's CI wait pending with a named owner, the exact-HEAD run IDs and the exact resume action (arm a monitor), report that no continuation monitor exists, and continue unrelated ready lanes. A worker never waits on CI: it returns the run IDs and the proposed monitor command to the parent. Never use `gh pr checks --watch`. A monitor polls PR state no faster than every 120 s; use `monitor_start` for `gh run watch <run-id> --interval 60` or slower; on HTTP 403/429 rate limiting, wait until the recorded reset rather than retry-spinning.

## 2. Order candidates

- Merge a real functional dependency before its dependants
- Put conflicting changes adjacent and resolve the conflict once
- Otherwise preserve independently green, reviewed PRs; do not cancel or rerun valid work merely because another PR merged
- Do not require a latest-main rebase solely because the base advanced. Update only for a dependency or actual conflict

## 3. Admit one candidate

For the next unblocked PR in the order, use the `PARENT-ADMISSION` column of the review-state table:

A delegated worker owns its corrective loop, including adjudication, fixes, gate, push and exact-HEAD re-review. The parent does not approve worker patches. Take over the worker’s critic only when that worker truly cannot spawn it; the admission gate below is separate. If admission finds a confirmed blocker, return it to the worker to fix and re-review, unless `Safety escalation` requires an owner decision.

- When a worker or permitted critic receipt is present, confirm it names `critic`, its identity/model, original SHA-bound invocation, and tool-routing metadata; accept only its native `No findings.` or structured finding output. Never synthesize `Checked:` evidence for the critic. A worker critic receipt never fills a parent critic slot of the review-state table
- Verify the manifest's original base equals the recorded original base per that rule: a valid manifest digest cannot prove the caller chose the right base
- Confirm separate Standards + Spec reviews without model overrides match the selected mode, original base, review base and exact HEAD of the current round
- Confirm the Standards and Spec axes have `Checked:` evidence and every reviewer has a named identity/model
- Axis evidence: place each of the two axes in its row of the review-state table in `code-review` step 5 and follow that row's next action; an axis outside an accepted row authorizes neither patch nor admission. These axis checks never wait for the critic; dispatch it in the gate below in the same round.
- Gate: run the parent's own final critic on the exact HEAD, plus the parent design critic when the slot table requires it. Each required slot is mandatory even when a worker critic receipt is present. Run or reuse each required parent critic independently of axis status or findings. Reuse a parent critic only when its selected mode, original base, review base and exact HEAD match the current round; do not repeat it merely to change its label. Reconcile each parent critic and place it in its review-state table row before adjudication. Auto-merge stays off until all required reviews are consumed. Then adjudicate every required report and any accepted optional reports together under the `Finding disposition` and `Safety escalation` rules in `/skill:shipping-contract` and the admission slot set before routing confirmed blockers to the worker’s separate `WORKER-CORRECTION` round. For merge admission, confirm all admission receipts are present, every required slot sits in an accepted row of a whole-mode round per the table's admission rule, and no blocking finding remains. Confirm normal required checks are green or pending-and-healthy on that exact HEAD. Use the repository's documented flake policy for any rerun: preserve attempts and rerun the whole permitted job, never a selected failed-test subset or an until-green loop.

## 4. Merge and advance (parent)

- Verify effective protection FIRST. Arming auto-merge merges IMMEDIATELY when the base branch has no effective required checks. Protection is proven only when readable applicable rulesets and classic branch protection establish effective required checks for this base *and* that the merging caller cannot bypass them. A 403, plan-gated error, unknown, or uncertain bypass eligibility is NOT protected. Never change protections or upgrade the account to find out
- Treat a required merge queue as deferred admission, even when `gh pr merge` omits `--auto`. If the server cannot enforce fresh review receipts on later HEADs, do not submit to that queue. If queue policy is unknown, do not assume immediate merge; keep admission pending and report the policy evidence needed
- Backend not proven protected or the `Parent` rule does not permit auto-merge: keep auto-merge OFF. Wait with a native monitor for every applicable exact-HEAD CI run to COMPLETE successfully and for all reviews and the parent's critic, then merge explicitly with `gh pr merge <N> --<method> --match-head-commit <full-sha>`. Never use `--admin` or any bypass
- Backend proven protected and the `Parent` rule in `/skill:shipping-contract` permits auto-merge: arm protected auto-merge with the repository's configured method and head pinning: `gh pr merge <N> --auto --<method> --match-head-commit <full-sha>`. Never merge past failing or missing required checks, and never bypass protection
- Start `monitor_start` (discover via `search_tools` if deferred) to watch complete exact-HEAD workflow runs. Use `monitor_start` around `timeout 1500 gh run watch <run-id> --interval 60 --exit-status`. Early check rollups may contain only classification jobs and are not terminal workflow evidence. Use a native poller (interval of at least 120 s) around `gh pr view <N> --json state,mergedAt,mergeCommit` until the PR is `MERGED`, closed, or has a failed required check; one status query is not a watcher
- On `MERGED`: record the merge commit, follow the `Tracker owner` rule in `/skill:shipping-contract`, apply the "Before stopping" cleanup below, then return to step 3 for the next unblocked PR. A PR that depended on it is now unblocked; update it only if there is a real conflict (disable auto-merge before any HEAD change and renew all reviews)
- On failure: diagnose the real cause. Fix through a delegated worker or inline, select the next round per the contract's `Parent` rule, and continue. Each HEAD change invalidates merge receipts; admission needs every required review slot accepted in a whole round on the final HEAD. Rerun only per the repository's flake policy
- Keep a heartbeat monitor linked to tracked todos (`todo: [<id>, ...]`) only for monitorable waits. Remove owner-decision and other no-wake lanes from heartbeat polling; never invent a wake source. Without native monitors, keep CI waits pending with a named owner and exact resume action (step 1); do not poll in the foreground
- Before stopping, apply the "Guarded merged-worktree sweep" below. A `keep` verdict never authorizes deletion. Separately, workers remove only their own verified disposable artifacts by exact path when no longer needed; the parent verifies these paths and has the owning worker remove remaining verified task-created content (a worker removes only its own artifacts), then rechecks. Never remove worktrees, others' files or unknown scratch under this hygiene rule; never follow links to delete targets. List created, removed and retained paths and explain retention per `Workspace hygiene` in `/skill:shipping-contract`.
- Stop when every requested PR is merged; otherwise continue unrelated ready lanes and yield unfinished only when every remaining PR is blocked, with blocker, owner, decision or condition and exact resume action. Arm a linked continuation only for a monitorable external event; otherwise report `continuation: none armed`. Ordinary docs, test, or conflict work is not a blocker
- If CI is pending, no monitor is available, and nothing else is ready, YIELD with the owner, exact-HEAD run IDs, `continuation: none armed`, and the exact resume action to arm a monitor

A release or deployment is different: run the repository's frozen combined gate immediately before
publish/deploy. Do not impose that gate on ordinary PR merges.

### Guarded merged-worktree sweep

Parent only. Use the [guard beside ship-issue](../ship-issue/SKILL.md#worktree-sweep-verdicts)
for candidate decisions. Invoke it with `python3 -I -S` using a trusted interpreter. The guard
requires Git 2.36+ to disable fsmonitor safely. Supply known ownership and retained directory holds. If anything
is unverifiable, keep the worktree; report only the guard's reasons and any status evidence it already
collected, not file contents. Never run a standalone `git status` (or `git diff`) on a retained worktree to fill in sweep report evidence: it can run configured filters. For the separate handback check, inspect named paths including ignored and out-of-tree artifacts. With Git 2.36+, use `git --no-optional-locks --no-pager -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.untrackedCache=false -C <worktree> ls-files --others -z` and `git --no-optional-locks --no-pager -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.untrackedCache=false -C <worktree> diff-index --cached --name-only -z HEAD --` for untracked, ignored and staged paths. Tracked worktree content is not verified by these commands; the guard may stop before its content comparison for an open PR or hold. Report that gap and treat handback evidence as incomplete, not clean. Keep disputed files and refs until the operator preserves or resolves them, then rerun the guard. Do not bypass a keep verdict.

This rollout is keep-only: the shipped CLI cannot prove a closed borrower scope and never emits
`eligible`; an optional `--scan-root` only adds keep reasons, and a clean walk proves nothing. Do
not remove worktrees or branches through the guard. The separate verified task-artifact hygiene rule above still applies. No automatic prune and no call to the legacy mutating
helper from this skill.

## 5. Report

- Order and the real dependency/conflict reason
- Per PR: exact HEAD, review receipts, CI IDs, terminal outcome and merge commit
- Anything still open: the blocker, its owner, exact resume action and actual continuation, or `continuation: none armed`
