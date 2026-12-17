---
name: ship-issue
description: Take PR-bound work to a reviewed PR in a dedicated git worktree -- implement, gate, obtain exact-HEAD reviews, and hand protected merge ownership to the parent. Use for an issue or a request to fix and open a PR, including delegated work. Skip only for draft-only or no-PR requests.
argument-hint: <issue-url-or-number> [extra instructions]
---

# ship-issue

Load `/skill:shipping-contract` for role ownership, review and admission rules.

Take a GitHub issue from "here is the URL" to a reviewed PR in an isolated worktree. The parent
owns the final critic, native CI monitoring, and protected merge outcome; a delegated
worker hands those back with concrete handles.

The repo's own `CLAUDE.md` / `AGENTS.md` OVERRIDES everything below. Read it first (step 3) and
let it win on gate commands, coverage bars, layout, and style. This file is the procedure, not
the house rules.

Anything you emit -- commit messages, PR bodies, review comments, the final report -- follows
the user's configured writing style (their global agent instructions, when they have any). The
default style, absent other instructions: bare colon-terminated lead-ins plus `-` bullets, NO
markdown headers, no checkbox lists, `--` never em-dashes, backtick every identifier and path.
The headers in *this* file are instructions to you, not a template.

## 1. Resolve the issue

No issue yet? Follow the `Tracker owner` rule in `/skill:shipping-contract`.

Accept a full URL, `#128`, or a bare `128`. From a URL, pull owner/repo too -- it may not be the
cwd repo.

- `gh issue view <N> --json number,title,body,labels,state,comments`
- Read the comments, not just the body. Prior design context and scope cuts usually live there
- STOP and report if: the issue is closed, or `gh pr list --search "<N>"` shows an open PR
  already addressing it. Do not double-ship
- If two readings of the issue produce materially different work, ask before implementing. If
  it is merely underspecified, make the call a careful colleague would make and say which
  assumption you took

## 2. Worktree

Never work in the user's checkout. One issue, one worktree.

- Fetch with `git -C <repo> fetch --no-auto-maintenance origin`; automatic maintenance may prune
  worktree metadata. Workers never remove worktrees or branches. The parent follows only the `Worktree cleanup`
  rule of `/skill:shipping-contract` after confirmed merge
- Branch: `<prefix>/issue-<N>`. `<prefix>` is the repo's documented branch-prefix convention
  (check `AGENTS.md` / `CONTRIBUTING.md` and recent branches), else the operator's GitHub login
  (`gh api user --jq .login`). Append a short kebab slug from the title when the bare number is
  ambiguous or the repo has several open issues in the same area -- e.g.
  `<prefix>/issue-103-flaky-port-race`
- Path: a SIBLING of the repo root, `<parent-of-repo>/issue-<N>`. For
  `/work/plugins/example-repo` that is `/work/plugins/issue-<N>`
- `git -C <repo> worktree add -b <branch> <path> origin/<default-branch>`
- Every subsequent command runs with `<path>` as cwd. Pass it explicitly (`git -C`, `make -C`,
  absolute paths) rather than relying on shell state

## 3. Read the repo's rules

- Root `CLAUDE.md` / `AGENTS.md`, plus any directory-scoped ones near the files you will touch
- `Makefile` targets -- that is where the real gate is defined
- `CONTRIBUTING.md`, `CHANGELOG.md` (does the repo keep one? Keep a Changelog format?)

Note the hard rules explicitly before writing code. They are the ones the reviewers will check
against, and the ones that make a PR bounce. Typical shapes: no inline waivers (`noqa`,
`type: ignore`), a coverage floor, modules that must stay import-light, version strings that
live in more than one file, a required changelog entry.

## 4. Implement

Ordinary work, scoped to the issue. Tests by default -- the repo's existing test layout tells
you where they go and what style they are in.

- Existing public fixture seams and low-risk reversible fixture choices are approved. Escalate scope, ownership or unavailable mandatory infrastructure, not fixture choices
- Implement routine in-scope safety work directly; hand back an invariants and adversarial-cases note before safety implementation only when safety boundaries or tradeoffs are genuinely ambiguous or disputed (never a repo plan)
- Turn each critic scenario into a failing test, covering failure, nonreturn/stall and adjacent orderings
- Mutation-check the tests
- Self-review before dispatching reviewers
- Before committing each green step, run the repo's full gate in step 5; commit only after it passes
- Match the surrounding code's idiom, naming, comment density, and docstring form
- Update the changelog if the repo keeps one
- Update docs (`README.md`, `docs/`) in the SAME commit as any behavior change; a behavior change
  with stale docs is an incomplete change
- Do not widen scope. If you find an adjacent bug, note it for the report; fix it only if the
  change is unshippable without it, and say so in the PR body

## 5. Gate -- before review, not after

Run the repo's real gate and capture the ACTUAL output. It becomes the `Verification:` bullets.

- `make all` when the `Makefile` defines it. Otherwise the closest equivalent: format, lint,
  type check, tests
- `uv run prek run --all-files` (or `pre-commit run --all-files`) when the repo has a
  `.pre-commit-config.yaml`. Local hooks gate commits; a manual run catches what you would
  otherwise discover at push time
- Lockfile check and build if the repo has them (`uv lock --check`, `uv build`)

Red gate means do not proceed. Fix it, or stop and report why it cannot be made green. Never
ship on a gate you did not actually run -- "the imports resolved" is not evidence.

## 6. Commit and push

- Describe the change in the subject. Use the body to explain tradeoffs when useful.
- Keep the plain-text `Co-Authored-By: Claude ...` attribution trailer, no emoji. Attribution is a
  footer, not a writing style -- the body above it reads like the user
- `git push -u origin <branch>`
- Never `git push --force` to the default branch. Force-push only your own issue branch, and
  only with `--force-with-lease`
- Leave the worktree clean at that pushed HEAD before entering step 7

## 7. Review round -- exact final HEAD

Before dispatching the first review round, pin and record the original base against the intended target per the `Original base` rule in `/skill:code-review` step 1, and carry it into the PR receipts and handback. After the gate, use `/skill:code-review` for the separate Standards and Spec axes. Run one dedicated
`critic` only when your actual allowed-subagent list permits it. A delegated worker restricted to
`review-standards` and `review-spec` opens the PR and returns the original axis reports; in `WORKER-CORRECTION`, parent critic slots stay marked not required unless separately dispatched for `PARENT-ADMISSION`. Classify every review slot using `/skill:code-review` step 4 and hand back the step 8 review-status lines. Keep permissions unchanged. The parent must run its independent
final-HEAD critic BEFORE merge admission, even if a permitted worker ran one.

Whoever runs a critic spawns `Agent(subagent_type: "critic")` with no `model`; its `agentModels`
tier picks the model. When objective coherence/design triggers fire (new module, script, CLI, CI workflow, config surface, or public interface; `>5` changed files; `>250` net added lines; or cross-cutting persistence, concurrency, auth, orchestration, or wire-format changes), the parent adds `Agent(subagent_type: "review-coherence", model: "@frontier")` for the table's `Parent design critic` slot, and a permitted worker with `review-coherence` in its allowed-subagent list may also dispatch `Agent(subagent_type: "review-coherence")` (with no `model` override, routing via `@review-coherence`) in `WORKER-CORRECTION`. Name tiers, never model ids. If either route
is quota-parked, wait; do not silently substitute a model or another tier.

Follow `code-review` step 4 for background wakes or foreground-only dispatch under Plan, substance verification, and handback; bind mode, original base, review base and HEAD. When advancing from a prior accepted `whole` round on ancestor history, minimal/mechanical follow-ups carry prior accepted `whole` receipts forward (noting the delta) or run a `corrective` delta over `<prior-head>..<new-head>` that composes with the prior `whole` round for admission; substantive changes or rewritten non-ancestor history require a fresh `whole` round from the original base. Pass the issue/spec and repo rules; do not use the ambiguous `/code-review` workflow command.

The critic is supplementary, never a substitute for either axis. It is read-only and already
carries the refute-before-report rule; bind its invocation per the `Critic` rule in `/skill:shipping-contract`. Its receipt preserves
the original invocation's full SHA (or a recorded short-ref -> full-SHA resolution), identity/model,
and tool-routing metadata. Accept only the critic's native `No findings.` or structured finding
output -- never manufacture `Checked:` evidence. A delegated worker's critic does not replace
the parent-owned final critic. A parent driver consumes its own final-HEAD critic; it does not
hand that responsibility to itself or repeat an unchanged review merely to change its label.

- The worker owns its review loop. Dispatch the permitted worker critic in the same round as Standards and Spec; verify all three reports before adjudicating. Use `WORKER-CORRECTION` for the patch gate and `PARENT-ADMISSION` only at the parent's gate. Only if the critic is truly unavailable to the worker does the parent take that review; a quota-parked route is not a reason to hand it off
- Apply, gate, commit and push confirmed fixes without parent authorization, including in-scope structural hardening when reviews surface distinct new edge cases. Own the corrective loop through a pushed PR with clean receipts; check `Safety escalation` in `/skill:shipping-contract` before each corrective batch and escalate to the parent only when a worker escalation trigger fires, the spec is materially ambiguous, or an external blocker stops progress. After a HEAD change, rerun Standards, Spec and critic in a fresh `whole` round on the new exact HEAD for substantive changes or rewritten non-ancestor history; for minimal/mechanical fixes on ancestor history, carry prior accepted `whole` receipts forward with the delta noted or run a `corrective` delta over `<prior-head>..<new-head>`. For final handback, supply the final whole-round receipts (plus any composed `corrective` or noted trivial delta) from the immutable original base, with no blocking finding remaining; exclude superseded receipts
- Record reviewer identities/models, reviewed SHA, and `Checked:`/`Findings:` reports for the two axes; record the critic's original SHA-bound invocation, tool-routing metadata and native output
- The worker records its final dispositions with concrete rationale for retained judgement findings. The parent owns merge admission, not approval of the worker's corrective patches

## 8. Open the PR

`gh pr create --title "<commit subject>" --body-file <tmpfile>`. Write the body to a file made
under `$TMPDIR` (`mktemp`), not the scratchpad; do not fight shell quoting.

Body, in order:

- `Closes #<N>.` when complete under repo policy, otherwise `Refs #<N>.`
- `Changes:` plus bullets -- one concrete change each, backtick every identifier, path, and
  dotted module path
- `Verification:` plus prose bullets carrying REAL command output. Fence it when long. Test
  counts, coverage numbers, and actual failure transcripts, not "tests pass"
- Review status, one line per slot from `/skill:code-review` step 4:
  - Header and slot lines: `Round: <mode>, original base <sha>, review base <sha>, HEAD <sha>`, `Standards: <status>`, `Spec: <status>`, `Parent critic: <status>` and `Parent design critic: <status>`. Add the `Worker critic: <status>` line using the column for the reported round role. State the role with the round. When no worker critic was dispatched, report the absent slot as `NOT REQUIRED`.
  - Status values: `<status>` is one of `NOT REQUIRED`, `PENDING`, `ACCEPTED (replacement)` or `ACCEPTED`. Each line comes from its own slot, never from another line. A worker critic receipt goes on a `Worker critic:` line and never on a parent critic line.
  - An accepted axis line carries axis, mode, original base, review base, HEAD, identity/model and `Checked:`/`Findings:`.
  - An accepted critic line carries the original SHA-bound invocation, tool-routing metadata, native output and role-appropriate dispositions (worker: final worker dispositions and retention rationale; parent: admission dispositions).
- The continuation record: PR URL, original base, final SHA, concrete CI run IDs or commands, and its owner. A delegated worker names the parent; a parent driver keeps ownership
- A plain-text attribution line, e.g. `Co-Authored-By: Claude ...`; no emoji

Never: `## Summary`, `## Test plan`, `## Root cause`, checkbox lists, or an invented body for a
change whose title already says everything. The default for a routine change is a title-only PR;
write the body above only when a reviewer genuinely needs the why, the receipts or the evidence (a
PR that closes an issue with required review receipts always does).

Mark it draft (`--draft`) only when the branch genuinely depends on unmerged work, and say what
it is waiting on.

## 9. Handoff and cleanup

Which role are you? A PARENT driver is the agent the user asked directly; a DELEGATED worker was
spawned by a parent for this issue. Never hand off to yourself.

- Before changing the PR HEAD, disable any armed auto-merge with `gh pr merge --disable-auto <N>` and verify it is off. Advancing `HEAD` does not automatically invalidate prior accepted `whole` receipts when the prior reviewed `HEAD` remains an ancestor and follow-ups are minimal/mechanical; select the next round (carried-forward/corrective delta vs fresh `whole` review) per the contract's `Parent` rule
- Do not require a rebase merely because the base advanced. Update only for a functional dependency or actual conflict; release and deployment require verification of the selected revision
- Never delegate passive watching or waiting to a watcher agent
- Parent driver: for admission, protection, merge and terminal monitoring, follow `/skill:get-it-merged` steps 3-4 as a one-PR train. That shared procedure requires effective non-bypassable protection enforcing fresh review receipts for every new HEAD before auto-merge; otherwise it keeps auto-merge off, completes exact-HEAD CI and merges explicitly. Do not duplicate or weaken it here
- Parent completion: continue until this PR is `MERGED`, or parked with a named owner, blocker, decision or condition and exact resume action. Arm a linked continuation only for a monitorable external event; remove owner-decision and other no-wake lanes from heartbeat polling and yield with `continuation: none armed` when none exists. If CI is pending, no monitor is available, and nothing else is ready, YIELD with the owner, exact-HEAD run IDs, `continuation: none armed`, and the exact resume action to arm a monitor. Queued CI, ordinary setup, tests and review fixes are unfinished work, not successful completion
- Delegated worker: keep auto-merge off, do not merge or arm it. Once the substantive work is done, hand back the required evidence and handles per the `Implementer` rule in `/skill:shipping-contract`, once. Never declare the overall task done
- Do NOT remove a PR's worktree before the PR lands. A delegated worker applies `Workspace hygiene` in `/skill:shipping-contract` to its own artifacts and leaves its worktree for the parent. After confirmed merge, the parent cleans up the merged PR's worktree and local branch per the `Worktree cleanup` rule in `/skill:shipping-contract`

## 10. Report

Short. Issue -> branch -> PR URL -> gate result -> review outcome -> worktree cleanup per the `Worktree cleanup` rule in `/skill:shipping-contract`. No closing summary paragraph, no restating the plan back.

## Resolving conflicts

A real conflict (not merely an advanced base) with the target, or with a dependency PR:

- Resolve it, never abort. Merge or rebase, read both sides of every hunk, keep the intent of each, and rerun `git diff --check` plus a search for leftover markers. Never take `-X ours`/`-X theirs` wholesale, drop the other side's work, or abandon the operation to dodge a hard hunk
- The resolution changes the PR HEAD: disable any armed auto-merge BEFORE any commit or push, and verify it is off
- Run the repo gate from step 5 in its own order (format, lint, type check, tests) on the resolved tree before committing or pushing
- Merge path: commit with `git_commit` and named paths, naming EVERY path `git diff --cached --no-renames --no-relative --name-only HEAD` lists (the resolved paths plus everything the merge brought in; a partial list is rejected), never `-A`. Rebase path: stage the resolved paths, run `git rebase --continue` (`git_commit` cannot finish a rebase), then `git push --force-with-lease` to your own issue branch only
- Then follow step 7: nontrivial conflict resolution across reviewed logic or rewritten non-ancestor history requires a fresh whole-change re-review per `/skill:shipping-contract`, while trivial/mechanical conflict resolution on ancestor history may carry forward or pair a `corrective` delta with prior accepted `whole` receipts

## Guardrails

- Gate cannot be made green: stop and report. Do not ship it
- Never force-push the default branch; `--force-with-lease` on your own branch only
- Never merge past failing checks by hand or bypass protection
- The repo's `CLAUDE.md` outranks this file on every conflict
