# Development

Use `make install` for setup and `make check` before review. Record what actually ran and where.
Use the package Makefiles for targeted tests. See [development](README.md#development).

- Do not add plans, coverage write-ups or investigations to the repository. Keep product guidance in the relevant README and the reasons for a change in its commit and PR.
- Keep all workspaces in `packages/`. No package may depend directly or indirectly on the repository's `scripts/` or `tests/`. The shared Make recipes in package mode must obey the same rule.
- Use the root Python project for every Python tool. Keep static checks in `.pre-commit-config.yml`, and keep `scripts/` locked to `scripts/packages.py`, `scripts/coverage.py`, `scripts/installer.py`, and `scripts/doctor.py`. Do not add new scripts, entrypoints, or parallel setup/tooling modules under `scripts/` or the repository root without explicit owner approval.
- Keep Pi SDK versions exact in the root overrides and lock. Preserve historical integration baselines, source attribution and invalid-run annotations. Do not regenerate baselines or weaken thresholds to make a gate pass.
- Run relevant real-input and failure-path checks. Keep credentials out of public code and all tests.
- Never publish account-level incidents in this public repo, in issues, PRs, comments, commits, docs, logs or artifacts: enforcement, suspension, ban or policy-violation findings, appeal or support correspondence, plan purchases, or usage volumes and timelines tied to an account, even with credentials and identifiers removed. Describe the design risk and the fix generically (for example, a collector must not call a private endpoint), never the incident. Keep incident analysis and incident-bearing originals private and unlinked. Keep public review evidence sanitized. Briefs to agents that may file issues must restate this publication ban.
- Do not alter the live Pi install, bump pins or run `chezmoi` from this repository.

# Merge and release

Use the native GitHub ruleset and the [required checks](README.md#required-checks) on the exact PR head. Preserve non-strict protection and never bypass checks. A main advance alone does not invalidate an otherwise current PR. Resolve real conflicts, then rerun checks; rerun full reviews on substantive changes or rewritten non-ancestor history, while minimal or mechanical follow-ups on ancestor history may carry forward prior accepted reviews or pair with a corrective delta.

Normal PRs run on Linux x64. The full package matrix runs on main, manual dispatch and publication. Use the [release workflow](docs/releases.md) for an explicitly authorized npm release. Do not merge or tag unreviewed code.

# Mandatory PR review

Every PR requires two distinct read-only axis subagents (`review-standards` and `review-spec`, plus trigger-gated `review-coherence` for design-level work), without a model override on the axis subagents. Record each actual model. Review the exact base-to-head diff against the linked issue and scoped requirements. A critic review cannot replace either axis.

Record the head SHA, reviewers, reports, gate evidence and finding dispositions on the PR. Fix blocking findings and, for substantive changes or non-ancestor history, repeat both reviews for the new head (minimal or mechanical follow-ups on ancestor history may carry forward prior accepted whole reviews or pair with a corrective delta). Explain decisions on judgement findings. Reviews are independent of the GitHub Actions checks.
