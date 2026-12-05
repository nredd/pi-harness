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
  worktree metadata. Workers never sweep. The parent follows only the guarded sweep section of
  `/skill:get-it-merged` here, not its merge or scratch cleanup steps
- Branch: `<prefix>/issue-<N>`. `<prefix>` is the repo's documented branch-prefix convention
  (check `AGENTS.md` / `CONTRIBUTING.md` and recent branches), else the operator's GitHub login
  (`gh api user --jq .login`). Append a short kebab slug from the title when the bare number is
  ambiguous or the repo has several open issues in the same area -- e.g.
  `<prefix>/issue-103-flaky-port-race`
- Path: a SIBLING of the repo root, `<parent-of-repo>/issue-<N>`. For
  `/work/plugins/example-repo` that is `/work/plugins/issue-<N>`
- `git -C <repo> worktree add -b <branch> <path> origin/<default-branch>`
- Do NOT use the `EnterWorktree` tool. It does not honor this layout
- Every subsequent command runs with `<path>` as cwd. Pass it explicitly (`git -C`, `make -C`,
  absolute paths) rather than relying on shell state

### Worktree sweep verdicts

Run `python3 -I -S <this-skill-dir>/sweep_guard.py <repo-path> <owner/repo>` from outside
candidates, using a trusted Python installation.
Git 2.36+ is required to disable fsmonitor safely; older or unparseable versions mean keep.
Use `<host>/<owner>/<repo>` off GitHub.com. Pass a repeatable `--hold <path>` for each worktree
with a known active owner or retained task-created directory. The guard emits one JSON line per
registered worktree with its path, verdict and each check's first keep reason, plus optional non-blocking `notes`. It does not mutate anything.
An optional, repeatable `--scan-root <dir>` appends keep reasons after the others, for candidates that reach the post-remote checks. An unusable root adds a reason to every worktree's
verdict. A
clean walk proves nothing, the unknown-scope reason always stays, and the CLI never emits `eligible`. Use `--worktree <path>` for an exact-path check. Exit `0` means
the scan produced verdicts, not permission to delete; unreadable inventory or no matching worktree exits `1`.
Report holds and paths created, removed and retained, and keep the worktree. The keep-only guard authorizes no deletion; separately follow the `Workspace hygiene` rule in `/skill:shipping-contract` for verified task-created disposable artifacts. See the [preset README](../../README.md) for the local holds.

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
- Hand back an invariants and adversarial-cases note before safety implementation, not a repo plan
- Turn each critic scenario into a failing test, covering failure, nonreturn/stall and adjacent orderings
- Mutation-check the tests
- Self-review before dispatching reviewers
- Before committing each green step, run the repo's full gate in step 5; commit only after it passes
- Match the surrounding code's idiom, naming, comment density, and docstring form
- Update the changelog if the repo keeps one
- Update docs if the change is user-facing and the repo has a docs tree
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

- Subject: capitalized imperative, no trailing period, no conventional-commit prefix (no
  `feat:` / `fix:` / `chore:`)
- Body only when the subject cannot carry it. Then `Changes:` plus `-` bullets, one concrete
  change each, phrased "Verb the `thing`"
- Keep the `Co-Authored-By: Claude ...` footer. Attribution is a footer, not a writing style --
  the body above it reads like the user
- `git push -u origin <branch>`
- Never `git push --force` to the default branch. Force-push only your own issue branch, and
  only with `--force-with-lease`
- Leave the worktree clean at that pushed HEAD before entering step 7

## 7. Review round -- exact final HEAD

Before dispatching the first review round, pin and record the original base against the intended target per the `Original base` rule in `/skill:code-review` step 1, and carry it into the PR receipts and handback. After the gate, use `/skill:code-review` for the separate Standards and Spec axes. Run one dedicated
`critic` only when your actual allowed-subagent list permits it. A delegated worker restricted to
`code-reviewer` opens the PR and returns the original axis reports; in `WORKER-CORRECTION`, parent critic slots stay in the table's **Not required** row unless separately dispatched for `PARENT-ADMISSION`. Place every review slot in its row of the review-state table in `/skill:code-review` step 5 and follow that row's next action; hand back the step 8 review-status lines, each with its row's report cell. Keep permissions unchanged. The parent must run its independent
final-HEAD critic BEFORE merge admission, even if a permitted worker ran one.

Whoever runs a critic spawns `Agent(subagent_type: "critic")` with no `model`; its `agentModels`
tier picks the model. Only when the issue is design-level (new module or public interface,
concurrency, persistence or wire format, auth), add a second
`Agent(subagent_type: "critic", model: "@frontier")`; for the parent this fills the table's `Parent design critic` slot. Name tiers, never model ids. If either route
is quota-parked, wait; do not silently substitute a model or another tier.

Follow `code-review` steps 4 and 5 for inherited review context, background wakes or foreground-only dispatch under Plan, native transcript reconciliation, and handback; bind mode, original base, review base and HEAD. On non-admissible intermediate HEADs, corrective rounds review the prior reviewed HEAD to the intermediate HEAD; admission needs every required slot accepted in a whole round on the final HEAD from the original base. Pass the issue/spec and repo rules; do not use the ambiguous `/code-review` workflow command.

The critic is supplementary, never a substitute for either axis. It is read-only and already
carries the refute-before-report rule; bind its invocation and evidence bundle per the `Critic` rule in `/skill:shipping-contract`. Its receipt preserves
the original invocation's full SHA (or a recorded short-ref -> full-SHA resolution), identity/model,
and tool-routing metadata. Accept only the critic's native `No findings.` or structured finding
output -- never manufacture `Checked:` evidence. A delegated worker's critic does not replace
the parent-owned final critic. A parent driver consumes its own final-HEAD critic; it does not
hand that responsibility to itself or repeat an unchanged review merely to change its label.

- The worker owns its review loop. Dispatch the permitted worker critic in the same round as Standards and Spec; reconcile all three native reports before adjudicating. Use the `WORKER-CORRECTION` column for the patch gate; use `PARENT-ADMISSION` only at the parent’s gate. Apply the review-state table to each slot. Only if the critic is truly unavailable to the worker does the parent take that review; a quota-parked route is not a reason to hand it off
- Apply, gate, commit and push confirmed fixes without parent authorization. Check `Safety escalation` before each corrective batch and route ambiguous spec questions to the parent. After any HEAD change, re-prepare the bundle and rerun and reconcile Standards, Spec and critic on the new exact HEAD. For final handback, use a whole round from the immutable original base, with no blocking finding remaining; exclude superseded receipts
- Record reviewer identities/models, reviewed SHA, and `Checked:`/`Findings:` reports for the two axes; record the critic's original SHA-bound invocation, tool-routing metadata and native output
- The worker records its final dispositions with concrete rationale for retained judgement findings. The parent owns merge admission, not approval of the worker’s corrective patches

## 8. Open the PR

`gh pr create --title "<commit subject>" --body-file <tmpfile>`. Write the body to a file in the
scratchpad; do not fight shell quoting.

Body, in order:

- `Closes #<N>.` when complete under repo policy, otherwise `Refs #<N>.`
- `Changes:` plus bullets -- one concrete change each, backtick every identifier, path, and
  dotted module path
- `Verification:` plus prose bullets carrying REAL command output. Fence it when long. Test
  counts, coverage numbers, and actual failure transcripts, not "tests pass"
- Review status, one line per slot of the slot table in `/skill:code-review` step 5, each with the status cell and report cell of its row in the review-state table there: `Round: <mode>, original base <sha>, review base <sha>, HEAD <sha>`, `Standards: <status>`, `Spec: <status>`, `Parent critic: <status>` and `Parent design critic: <status>`. Add the `Worker critic: <status>` line using the column for the reported round role. State the role with the round. When no worker critic was dispatched, report the absent slot's status from the table. `<status>` is one of `NOT REQUIRED`, `PENDING (not dispatched)`, `PENDING (no handle)`, `PENDING (running)`, `PENDING (rejected)`, `PENDING (critic retry)`, `PENDING (invalidated)`, `ACCEPTED (replacement)` or `ACCEPTED`. Each line comes from its own row, never from another line. A worker critic receipt goes on a `Worker critic:` line and never on a parent critic line. An accepted axis line carries axis, mode, original base, review base, HEAD, pagesRead/totalRequired, reconcile ok, identity/model and `Checked:`/`Findings:`. An accepted critic line carries the original SHA-bound invocation, tool-routing metadata, native output and role-appropriate dispositions (worker: final worker dispositions and retention rationale; parent: admission dispositions)
- The continuation record: PR URL, original base, final SHA, concrete CI run IDs or commands, and its owner. A delegated worker names the parent; a parent driver keeps ownership
- The `🤖 Generated with [Claude Code](https://claude.com/claude-code)` footer

Never: `## Summary`, `## Test plan`, `## Root cause`, checkbox lists, or an invented body for a
change whose title already says everything. A title-only PR is a fine default for something
genuinely routine -- but a shipped issue almost always earns a body.

Mark it draft (`--draft`) only when the branch genuinely depends on unmerged work, and say what
it is waiting on.

## 9. Handoff and cleanup

Which role are you? A PARENT driver is the agent the user asked directly; a DELEGATED worker was
spawned by a parent for this issue. Never hand off to yourself.

- Before changing the PR HEAD, disable any armed auto-merge with `gh pr merge --disable-auto <N>` and verify it is off. Each HEAD change invalidates merge receipts; select the next round per the contract's `Parent` rule
- Do not require a rebase merely because the base advanced. Update only for a functional dependency or actual conflict; release/deploy work separately requires the frozen combined gate
- Never delegate passive watching or waiting to a watcher agent
- Parent driver: for admission, protection, merge and terminal monitoring, follow `/skill:get-it-merged` steps 3-4 as a one-PR train. That shared procedure requires effective non-bypassable protection enforcing fresh review receipts for every new HEAD before auto-merge; otherwise it keeps auto-merge off, completes exact-HEAD CI and merges explicitly. Do not duplicate or weaken it here
- Parent completion: continue until this PR is `MERGED`, or parked with a named owner, blocker, decision or condition and exact resume action. Arm a linked continuation only for a monitorable external event; remove owner-decision and other no-wake lanes from heartbeat polling and yield with `continuation: none armed` when none exists. If CI is pending, no monitor is available, and nothing else is ready, YIELD with the owner, exact-HEAD run IDs, `continuation: none armed`, and the exact resume action to arm a monitor. Queued CI, ordinary setup, tests and review fixes are unfinished work, not successful completion
- Delegated worker: keep auto-merge off, do not merge or arm it. Once the substantive work is done, hand back the required evidence and handles per the `Implementer` rule in `/skill:shipping-contract`, once. Never declare the overall task done
- If a PR exists or is planned, do NOT remove its worktree before the PR lands. After merge, use the
  guarded sweep from step 2; a delegated worker leaves its worktree for the parent. Never
  force-remove a worktree or discard another worker's changes. Never run `git worktree remove` or
  `git branch -D` by hand
- Before handback, remove only your own verified disposable artifacts by exact path when no longer needed, never a worktree, another person's files or unknown scratch. List exact paths created, removed and retained, with why, who needs retained artifacts and when safe to remove. Never follow links to delete targets. The parent verifies these paths and has the owning worker remove remaining verified task-created content (a worker removes only its own artifacts), then rechecks; the sweep guard remains keep-only for anything unverified.
- For work where no PR will ever exist, the parent may request a verdict with
  `--worktree <path>`. The keep-only guard does not probe upstream; report its verdict and the
  owner. Leave the worktree and both branches in place
- Workers never wait on CI or poll. Without native monitors the parent keeps CI pending per `/skill:get-it-merged` step 1 (never foreground wait). Report the next owner and exact resume command rather than claiming a continuation monitor exists

## 10. Report

Short. Issue -> branch -> PR URL -> gate result -> review outcome -> guarded sweep report. For each
retained worktree report the path and only the guard's reasons and any status evidence it already
collected. Never run a standalone `git status` (or `git diff`) on a retained worktree to fill in sweep report evidence: it can run configured filters. For the separate handback check, inspect named paths including ignored and out-of-tree artifacts. With Git 2.36+, use `git --no-optional-locks --no-pager -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.untrackedCache=false -C <worktree> ls-files --others -z` and `git --no-optional-locks --no-pager -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.untrackedCache=false -C <worktree> diff-index --cached --name-only -z HEAD --` for untracked, ignored and staged paths. Tracked worktree content is not verified by these commands; the guard may stop before its content comparison for an open PR or hold. Report that gap and treat handback evidence as incomplete, not clean. No closing summary paragraph, no restating the plan back.

## Guardrails

- Gate cannot be made green: stop and report. Do not ship it
- Never force-push the default branch; `--force-with-lease` on your own branch only
- Never merge past failing checks by hand or bypass protection
- The repo's `CLAUDE.md` outranks this file on every conflict
