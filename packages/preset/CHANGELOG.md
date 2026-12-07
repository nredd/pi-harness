# Changelog

## [Unreleased]

## [0.7.0] - 2026-12-07

### Added
- Add `sweep_guard.py --worktree <path> --handback-head`, a report-only receipt verifying tracked worktree content for an open-PR handback (independent staged, untracked and tracked results; exit 1 means incomplete); `ship-issue` and `get-it-merged` run it instead of ad hoc `ls-files`/`diff-index` checks. ([#1580](https://github.com/nredd/pi-harness/issues/1580))
- Vendor `tdd`, `diagnosing-bugs`, `codebase-design`, `writing-for-agents` and `research` from mattpocock/skills (MIT, `f72828b`) with notices and the license text; add a TypeScript, Bun and biome section and the 100% branch coverage gate to `coding-like-redd`, add a conflicts section to `ship-issue`, and harvest the start-slow brakes, the recurring-task checklist and the brief pattern into `orchestrator`. ([#1702](https://github.com/nredd/pi-harness/issues/1702))


### Changed
- Let delegated sessions run `code-review` reviewers in the background and read the root evidence anchor from their `Review context:` line. ([#1490](https://github.com/nredd/pi-harness/issues/1490))
- Let delegated workers run the `critic` and correct confirmed findings after reconciling the `WORKER-CORRECTION` receipts. The parent retains merge admission and runs its own critic for `PARENT-ADMISSION`. ([#1593](https://github.com/nredd/pi-harness/issues/1593))
- Default `evidence.mjs` `prepare`, `verify` and `reconcile` to v4 and scrub `GIT_DIFF_OPTS`, `GIT_EXTERNAL_DIFF` and `GIT_PAGER` from the git environment and pin the diff config, so evidence bytes no longer depend on local Git settings. ([#1657](https://github.com/nredd/pi-harness/issues/1657))
- `orchestrator` child no longer `isolated`: it keeps `skills: shipping-contract` and reads git and GitHub context via `pi-dev-tools` and the web via `pi-web-access`, still with no write, shell or `Agent` path; `architect` and `principal-investigator` prompts say `gh_*` reads are tool calls; the README carries the full agent tool matrix and fixes the `general-purpose` delegation line (`code-reviewer`, `critic`). ([#1677](https://github.com/nredd/pi-harness/issues/1677))
- Make the `On MERGED` bullet in `get-it-merged` follow the `Tracker owner` rule in `shipping-contract`. ([#1682](https://github.com/nredd/pi-harness/issues/1682))
- Stop the sweep guard keeping every worktree for fixed reasons: `refs/stash` keeps only for a stash naming the candidate's branch (the repo-wide count becomes a `notes` entry), a gitlink keeps unless a positive submodule proof passes (uninitialized, or `HEAD` at the gitlink commit with no local-only branch commit, stash, alternates or dirty worktree), and ignored paths keep unless they are on a regenerable allowlist (`.env` still keeps). Every check after the remote proof now runs and each check's first keep reason is reported, and `lsof` runs once per scan. The guard stays report-only and never emits `eligible`. ([#1683](https://github.com/nredd/pi-harness/issues/1683))
- Make `shipping-contract` the sole home of the worktree sweep and CI-wait rules with pointers from `ship-issue` and `get-it-merged`, fix `ship-issue` against the owner conventions (plain attribution trailer, docs in the same commit, `$TMPDIR`, title-only default), move `evidence.mjs` to `skills/code-review/scripts/` and drop its legacy v3 bundle format and the `/setup-matt-pocock-skills` dependency, fold the candidate-card survey into `architect` (text only, `GLOSSARY.md`), drop the `EnterWorktree` instruction, and remove the private source repository name and revision from the contract. ([#1702](https://github.com/nredd/pi-harness/issues/1702))


### Fixed
- Bind both `code-review` prompts to the corrective bundle range and keep the original PR base as a separate field. ([#1581](https://github.com/nredd/pi-harness/issues/1581))


### Removed
- Drop `tox` from `coding-like-redd`, the "prune only eligible worktrees" orchestrator wording that contradicted the keep-only sweep guard, and the external `codebase-design` and `diagnosing-bugs` declarations (now vendored). ([#1702](https://github.com/nredd/pi-harness/issues/1702))

## [0.6.0] - 2026-12-02

### Added

- Render any provider's router quota views in the footer, including Gemini usage counts and inferred blocks, without changing legacy Anthropic or Codex rows. (#1178)
- Qualify inferred and assumed quota spans, keep count reset times, label stale counts and pools, keep rows for failed views, rank blocked providers ahead of the footer's provider cap and fit fallback rows to the width without cutting a block's evidence. (#1178)
- Rank blocked providers by lowest remaining quota under the footer's provider cap, bound quota labels, fit the `+N more` pointer to any width while keeping the hidden blocked count, report failed views unless a cached value is visible, budget legacy-selection rows that carry a block and reuse the effective quota state between renders. (#1178)
- Show confirmed model blocks on legacy rows (v1 `blocks` and read marks; the pre-view footer ignored blocks), search every block for one that fits a narrow row and count dropped blocks as ` +K!`, report a failed view after each layout drops its cached value, tag colliding provider labels with a stable id hash, and keep the day on compact cross-day blocks. (#1178)
- Add an optional `--scan-root` to the sweep guard that only adds keep reasons when a repository inside it links into the candidate or common store (alternates, `gitdir:` and `commondir` files, `core.worktree`, nested clones). A clean walk proves nothing: the unknown-scope reason always stays and the CLI stays keep-only until a sound closure mechanism lands. ([#1220](https://github.com/nredd/pi-harness/issues/1220))
- Show the router's `antigravity` Gemini 5h and 7d quota in the footer once it has been read, whatever the current model. ([#1400](https://github.com/nredd/pi-harness/issues/1400))
- Ship `shipping-contract` derived from dotfiles with original-base and axis retry references corrected, require fresh review receipts for auto-merge, and make issue filing parent-owned and `Closes` conditional. ([#1522](https://github.com/nredd/pi-harness/issues/1522))

### Changed

- Scale portable review evidence with changed hunks and cap required pages per axis. ([#1511](https://github.com/nredd/pi-harness/issues/1511))
- Align shipping skills and workspace hygiene guidance with the shipping contract. ([#1554](https://github.com/nredd/pi-harness/issues/1554))
- Port distinct dotfiles shipping rules into `code-review`, `get-it-merged`, `ship-issue`, `architect` and `general-purpose`, keeping shared rules in `shipping-contract`, and make the `code-review` step 5 review-state table the single source of truth for independent Standards, Spec and critic slots, with disjoint review states, receipt-scoped paired retries and design-level critic gating ([#1560](https://github.com/nredd/pi-harness/issues/1560)).
- Use one read-only worktree sweep guard in `ship-issue` and `get-it-merged`. Authorize no deletion of worktrees, branches or claimed scratch. This keep-only rollout supersedes the earlier scratch-removal policy. Keep the legacy command available during rollout. Report upstream as unchecked when no PR exists; never run the checkout's configured transport. Require Git 2.36+ to disable fsmonitor safely and restrict child environments to an allowlist. (#1175)
- Compare the index with `HEAD` in the sweep guard as defense in depth. The shipped CLI is keep-only and reaches no `eligible` verdict; only the test-only closed-scope path previously returned `eligible` with a dirty index. Staged edits, deletions, intent-to-add, unmerged and gitlink entries now keep with `staged changes: index differs from HEAD` instead of `status not collected`, and an unreadable `HEAD` keeps. The cached `git diff-index` compares object IDs only and reads no worktree files. ([#1175](https://github.com/nredd/pi-harness/issues/1175))
- Restore the `architect` routing hint, cost-ranked survey cards, `shortcut:` decisions, large-repo scoping, grill format and survey length limit. Keep the preset's intentional `codebase-design` preload (the local definition had `skills: false`). ([#1025](https://github.com/nredd/pi-harness/issues/1025))
- Document the cutover order for shared agents and skills: local copies shadow the widened selection until retired, so widen first and retire copies in the same activation. ([#1011](https://github.com/nredd/pi-harness/issues/1011))
- Document that `general-purpose` no longer runs critics; the parent owns the final critic review. ([#1025](https://github.com/nredd/pi-harness/issues/1025))
- Compare tracked worktree entries with their index blobs in the sweep guard by hashing raw bytes (symlinks by target) through unfollowed parent descriptors, without filters or the stat cache, after the earlier holds and stopping at the first keep. A same-size edit with a restored mtime now keeps on its content instead of a blanket `core.trustctime=false` hold; entries whose replacement or rewrite during the hash the guard's rechecks detect keep, though a same-content replacement between the path stat and the open can pass. The CLI stays keep-only; the scan is NOT atomic against concurrent writers, and any future deletion must separately exclude writers through removal. ([#1221](https://github.com/nredd/pi-harness/issues/1221))
- Report local graph evidence for the already-fetched upstream when the sweep guard finds no PR: `no PR; live upstream not checked;` then whether the fetched ref contains `HEAD`, has commits outside it, or is unavailable. The guard reads only local config, refs and the local commit walk, runs no transport and still keeps. ([#1223](https://github.com/nredd/pi-harness/issues/1223))
- Bound `check_content` in the sweep guard with `MAX_TREE_ENTRIES` (`100_000` entries), `MAX_CONTENT_BYTES` (512 MiB of tracked file and symlink-target bytes), and a 30-second scan deadline (`TIMEOUT`), keeping with `incomplete tracked content scan` on any entry or chunk overrun. ([#1388](https://github.com/nredd/pi-harness/issues/1388))
- Absorb `skills/code-review/evidence.mjs`, add the `orchestrator` agent and prompt, update reviewer evidence contracts, enforce monitor-only CI waits, and pin the original-base rule across `get-it-merged`, `ship-issue`, and `code-review`; defer the orchestrator pilot/live-compaction experiments and Explore/verifier read-only tightening to [#1537](https://github.com/nredd/pi-harness/issues/1537). ([#1504](https://github.com/nredd/pi-harness/issues/1504))
- Grant read-only `gh_*` and web tools to `researcher`, `architect`, `principal-investigator` and `critic` (except `gh_pr_diff`); keep `code-reviewer` isolated and bundle-only ([#1512](https://github.com/nredd/pi-harness/issues/1512)).


### Fixed
- Keep worktrees with ignored files. ([#1024](https://github.com/nredd/pi-harness/issues/1024))
- Share the same worktree safety checks before creating an issue worktree, after merge, and before no-PR removal. Use the recorded merged PR head when the upstream is gone. Report retained ignored paths and preserve files hidden by index flags. ([#1050](https://github.com/nredd/pi-harness/issues/1050))
- Keep worktrees with local refs, reflog-only commits, an in-progress `am`, rebase, merge, cherry-pick, revert or bisect, or unconfirmed clean filters. Verify the PR source branch, repository host and head before removal. Refuse `git worktree prune` while Git reports a prunable worktree, an admin `gitdir` is empty or missing, a `.git` file names another admin dir, or `git worktree prune --dry-run --verbose` prints anything. Fetch with `--no-auto-maintenance`. ([#1057](https://github.com/nredd/pi-harness/issues/1057))
- Keep worktrees when `gh` returns a PR URL that does not verify the push remote host, when probing an in-progress operation marker fails with anything other than `ENOENT`, or when a prune dry run emits any output, including whitespace only. ([#1126](https://github.com/nredd/pi-harness/issues/1126))

## [0.5.0] - 2026-11-18

### Changed

- Make the preset the shared source of generic agents and workflow skills. `architect` gains the `pi-web-access` research tools (`web_search`, `fetch_content`, `get_search_content`, `source_check`); `general-purpose` may delegate only to `code-reviewer` (was any agent). Shipping skills gain parent-only merged-worktree cleanup, creation-hash/status/real-path-validated scratch removal and a monitor-free fallback. ([#1011](https://github.com/nredd/pi-harness/issues/1011))
- Show the routed physical model and attributed thinking level without changing the selected virtual profile. ([#760](https://github.com/nredd/pi-harness/issues/760))
- Preserve unknown spend in footer totals instead of treating unpriced usage as free. ([#999](https://github.com/nredd/pi-harness/issues/999))
- Move the footer entry to `src/index.ts` and its helpers to `src/`.
- Move tests to `tests/` and non-test fixtures to `tests/fixtures/`.

Release history before this layout change is recorded in the root `docs/releases.md`.
