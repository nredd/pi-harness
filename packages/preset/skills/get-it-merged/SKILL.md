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
- Whole-PR review receipts: record or reuse the original base per the `Original base` rule in `code-review` step 1 (never recompute it) and record each current full HEAD. Standards + Spec `review-standards` and `review-spec` reports must cover that immutable `<base>...<head>` range; the dedicated critic receipt preserves its original invocation's full SHA (or a recorded short-ref -> full-SHA resolution) and tool-routing metadata
- Functional dependencies and overlapping paths: `gh pr view`, commit ancestry, and diffs
- Live CI: record concrete run IDs and states

Disable any armed auto-merge before a PR's HEAD changes. Advancing `HEAD` does not automatically invalidate prior accepted `whole` receipts when the prior reviewed `HEAD` remains an ancestor and follow-ups are minimal/mechanical; select the next round per the contract's `Parent` rule. Admission accepts either a `whole` round on the final `HEAD`, or a prior accepted `whole` round paired with minimal/mechanical follow-ups (noted trivial delta or accepted `corrective` delta over `<prior-head>..<final-head>`); substantive changes or rewritten non-ancestor history require a fresh `whole` round. Exact-HEAD CI must still pass on the final `HEAD` before merge.
Parent only: passive waiting and every CI wait follow the `Wait owner` rule in `/skill:shipping-contract` (native `monitor_start`, discover via `search_tools` if deferred; monitor-only: never poll in the foreground or spawn a watcher agent). A worker returns the run IDs and the proposed monitor command instead.

## 2. Order candidates

- Merge a real functional dependency before its dependants
- Put conflicting changes adjacent and resolve the conflict once
- Otherwise preserve independently green, reviewed PRs; do not cancel or rerun valid work merely because another PR merged
- Do not require a latest-main rebase solely because the base advanced. Update only for a dependency or actual conflict

## 3. Admit one candidate

For the next unblocked PR in the order, use the `PARENT-ADMISSION` column of the slot table in `code-review` step 4:

A delegated worker owns its corrective loop, including adjudication, fixes, gate, push and exact-HEAD or corrective-delta review per `/skill:shipping-contract`. The parent does not approve worker patches. Take over the worker's critic only when that worker truly cannot spawn it; the admission gate below is separate. If admission finds a confirmed blocker, return it to the worker to fix and re-review (directing an in-scope structural fix directly when `Safety escalation` triggers at the parent tier), and hold for the owner only when `Safety escalation` requires an owner decision.

- When a worker or permitted critic receipt is present, confirm it names `critic` (or `review-coherence`), its identity/model, original SHA-bound invocation, and tool-routing metadata; accept only its native `No findings.` or structured finding output. Never synthesize `Checked:` evidence for the critic. A worker critic receipt never fills a parent critic slot
- Verify each report's original base equals the recorded original base per `code-review` step 1
- Confirm separate Standards + Spec reviews without model overrides match the selected mode, original base, review base and exact HEAD of the current round
- Confirm the Standards and Spec axes have `Checked:` evidence and every reviewer has a named identity/model
- Axis reviews: check each of the two axes independently per `code-review` step 4; an unaccepted axis authorizes neither patch nor admission. These axis checks never wait for the critic; dispatch it in the gate below in the same round.
- Gate: run the parent's own final critic on the exact HEAD, plus `review-coherence` for the parent design critic slot (architectural coherence, anti-sprawl, and stacked micro-assumption "decoherence" review) when the slot table's coherence/design triggers require it. Each required slot is mandatory even when a worker critic receipt is present. Run or reuse each required parent critic independently of axis status or findings. Reuse a parent critic only when its selected mode, original base, review base and exact HEAD match the current round (or when a prior accepted `whole` parent critic on an ancestor HEAD carries forward over a minimal/mechanical follow-up, noted or covered by a `corrective` delta); do not repeat it merely to change its label. Verify each parent critic report before adjudication. Auto-merge stays off until all required reviews are consumed. Then adjudicate every required report and any accepted optional reports together under the `Finding disposition` and `Safety escalation` rules in `/skill:shipping-contract` and the admission slot set before routing confirmed blockers to the worker's separate `WORKER-CORRECTION` round. For merge admission, confirm all admission receipts are present, every required slot is accepted (either in a `whole` round on the final HEAD, or via a prior accepted `whole` round on an ancestor HEAD plus minimal/mechanical follow-up noted or covered by a `corrective` delta), and no blocking finding remains (resolve `review-coherence` `[blocking]` findings before admission; `[advisory]` findings are non-blocking). Confirm normal required checks are green or pending-and-healthy on that exact HEAD. Use the repository's documented flake policy for any rerun: preserve attempts and rerun the whole permitted job, never a selected failed-test subset or an until-green loop.

## 4. Merge and advance (parent)

- Verify effective protection FIRST. Arming auto-merge merges IMMEDIATELY when the base branch has no effective required checks. Protection is proven only when readable applicable rulesets and classic branch protection establish effective required checks for this base *and* that the merging caller cannot bypass them. A 403, plan-gated error, unknown, or uncertain bypass eligibility is NOT protected. Never change protections or upgrade the account to find out
- Treat a required merge queue as deferred admission, even when `gh pr merge` omits `--auto`. If the server cannot enforce fresh review receipts on later HEADs, do not submit to that queue. If queue policy is unknown, do not assume immediate merge; keep admission pending and report the policy evidence needed
- Backend not proven protected or the `Parent` rule does not permit auto-merge: keep auto-merge OFF. Wait with a native monitor for every applicable exact-HEAD CI run to COMPLETE successfully and for all reviews and the parent's critic, then merge explicitly with `gh pr merge <N> --<method> --match-head-commit <full-sha>`. Never use `--admin` or any bypass
- Backend proven protected and the `Parent` rule in `/skill:shipping-contract` permits auto-merge: arm protected auto-merge with the repository's configured method and head pinning: `gh pr merge <N> --auto --<method> --match-head-commit <full-sha>`. Never merge past failing or missing required checks, and never bypass protection
- Start `monitor_start` (discover via `search_tools` if deferred) to watch complete exact-HEAD workflow runs. Use the cadence in the `Wait owner` rule of `/skill:shipping-contract`. Early check rollups may contain only classification jobs and are not terminal workflow evidence. Use a native poller around `gh pr view <N> --json state,mergedAt,mergeCommit` until the PR is `MERGED`, closed, or has a failed required check; one status query is not a watcher
- On `MERGED`: record the merge commit, follow the `Tracker owner` rule in `/skill:shipping-contract`, apply the "Before stopping" cleanup below, then return to step 3 for the next unblocked PR. A PR that depended on it is now unblocked; update it only if there is a real conflict (disable auto-merge before any HEAD change; run a fresh `whole` review for nontrivial conflicts or carry forward / run a `corrective` delta for trivial ones)
- On failure: diagnose the real cause. Fix through a delegated worker or inline, select the next round per the contract's `Parent` rule, and continue. Advancing `HEAD` still requires exact-HEAD CI; review admission needs every required review slot accepted in a `whole` round on the final HEAD or via an ancestor prior accepted `whole` round plus minimal/mechanical follow-up (noted or `corrective` delta), with a fresh `whole` round required for substantive changes or rewritten history. Rerun only per the repository's flake policy
- Keep a heartbeat monitor linked to tracked todos (`todo: [<id>, ...]`) only for monitorable waits. Remove owner-decision and other no-wake lanes from heartbeat polling; never invent a wake source. Without native monitors, keep CI waits pending with a named owner and exact resume action (step 1); do not poll in the foreground
- Before stopping, apply `Worktree cleanup` and `Workspace hygiene` in `/skill:shipping-contract` (the parent verifies reported paths and has the owning worker clean up remaining verified task-created content). List created, removed and retained paths with why
- Stop when every requested PR is merged; otherwise continue unrelated ready lanes and yield unfinished only when every remaining PR is blocked, with blocker, owner, decision or condition and exact resume action. Arm a linked continuation only for a monitorable external event; otherwise report `continuation: none armed`. Ordinary docs, test, or conflict work is not a blocker
- If CI is pending, no monitor is available, and nothing else is ready, YIELD with the owner, exact-HEAD run IDs, `continuation: none armed`, and the exact resume action to arm a monitor

Handle release and deployment separately. Follow the repository's publication workflow for the selected revision.

## 5. Report

- Order and the real dependency/conflict reason
- Per PR: exact HEAD, review receipts, CI IDs, terminal outcome and merge commit
- Anything still open: the blocker, its owner, exact resume action and actual continuation, or `continuation: none armed`
