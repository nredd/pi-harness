# Releases

Current core: stock Pi `1.9.0`, pinned in root `overrides` and reviewed offline against `release/upstream/pi-1.9.0.json`. The historical fork selection (still the `core` pin of the shipped stacks, which managed install and promotion consume) was `v1.3.0-nredd.13` at
`a40a2ced6d919edb46b7b640ddc21f095efb6ef9`, owner-signed annotated tag object
`e858ef4e5df3c877dc4cda98f9fe15d2f88b9afc`. Production `fork-release.yml`
[44401416484](https://github.com/nredd/pi/actions/runs/44401416484) built, tested, attested and
published all four tarballs. Every downloaded asset passed `SHA256SUMS` and provenance verification
for that exact workflow, tag ref and source digest, denying self-hosted runners. Root overrides,
all native test-host dependencies, the Gitlink, digest guard, personal stack and both runtime
lock targets move together; no owned npm package version changes. Core adds GPT-6.2 Sol/Astra
catalog entries (nredd/pi#117 and #124) and removes its stale audit exception. The fork check
mirror now includes `check:fork-audit`.
The generated [artifact receipt](../release/manifests/2026-11-18-core-nredd.13.json) records the clean
selection commit, all four published asset digests and release verification evidence. The previous
receipt remains historical. Source selection is not stack promotion approval.
This npm tarball publication does not establish standalone binary #72 or live-install acceptance.

Host acceptance (#1632) is required before a stack is promoted or pinned. Run `pi-verify-host` from
the clean candidate checkout on each primary host class, macOS arm64 and ARM64 WSL2, and paste its
stdout (never Make output or stderr) on the promotion PR or issue:

- One passing receipt per host class: `result: PASS` with `PASS:` for every stage, including `PASS: runtime-graph`, `PASS: tool-smoke` and `PASS: doctor`. A `SKIP: doctor` receipt (no live install found) does not satisfy this
- The WSL receipt must show `wsl: 2` and `machine: aarch64`; the macOS receipt `system: Darwin` and `machine: arm64`
- A receipt is stale once the promoted inputs change: compare its `inputs:` line with `pi-verify-host --inputs-only --rev <promoted commit>` (SHA-256 over the git object ids of `packages/`, `release/`, `package.json` and `package-lock.json`). A differing digest means rerun
- Network: only the `dev-bundle` stage reaches the public npm registry; later stages get a dead loopback registry and `PI_OFFLINE=1`. Reads of live state: only `doctor` runs `pi-doctor --dev-bundle` read-only against the real agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`), consuming only check names and statuses. Everything else runs in scratch under `~/.cache/pi-verify-host`, removed on exit
- `tool-smoke` runs the built core CLI with the scripted faux provider and one `bash` call. No real model is involved, and context-file, skill, prompt-template, theme and extension discovery are off, so no live user context loads
- The receipt is an owner attestation. It supplements, never replaces, attested verification, and nothing in CI or the publish gate checks it
- Packages-only installs on Linux aarch64 and WSL are allowed since [nredd/pi-harness#1654](https://github.com/nredd/pi-harness/pull/1654) (merged). The `runtime-graph` stage (since [#1710](https://github.com/nredd/pi-harness/issues/1710)) runs the installer's own graph selection over the candidate's source locks wrapped as a promoted `dependency-graph.json`, so a host with no graph fails acceptance as `--packages-only` would; `installer-plan` alone never reads a graph. Every receipt must show `PASS: runtime-graph`, so an ARM64 WSL2 receipt proves the `linux-arm64` graph. A `promote` or `verify-only` dispatch of a SHA published before #1710 is refused (`require_complete`): its two-platform assets stay installable but cannot be re-verified for resume

Before publishing, require [full frozen-candidate verification](../README.md#frozen-release-verification).
PR HEAD checks need not be rerun solely because main advanced. Release verification does:
`publish.yml` now refuses missing exact-candidate full CI execution evidence before both its
verification and privileged publication stages. Keep prepublication package verification separate
from the postpublication registry-stack candidate; do not pin unpublished packages to break the cycle.

- Generate `release/manifests/<release-id>.json` with `make release-manifest ARGS='<release-id> ...'` after the package manifests, artifacts, and evidence are available.
- The schema-versioned manifest records the monorepo commit, owned package versions, existing root lockfile digests, supplied artifact digests/URLs, and free-form verification evidence. Core tags cut after `nredd/pi` adopts `fork-release.yml` publish a release `SHA256SUMS` covering the coding-agent, tui, `pi-agent-core` and `pi-ai` tarballs; the stack fetcher verifies every one of them against that release file and GitHub provenance from `nredd/pi/.github/workflows/fork-release.yml` at the exact tag. The trust decision authenticates CI-built bytes by that provenance, not by rebuilding: dry-run [39502658787](https://github.com/nredd/pi/actions/runs/39502658787) showed `v1.3.0-nredd.7` is not byte-reproducible, and rebuilds will differ. Reproducibility is tracked in [nredd/pi-harness#84](https://github.com/nredd/pi-harness/issues/84). `v1.3.0-nredd.3` through `.7` are explicit legacy exceptions: `pi_release.release.LEGACY_CHECKSUMS` hard-codes their verified release SHA-256 values (`.4`-`.6` include `pi-agent-core` and `pi-ai`; `.3` and `.7` shipped only coding-agent and tui), but they have no provenance because the release workflow did not exist. Do not backfill them with a newer workflow, which would attest a different build definition.

- The release manifest is generated, never a hand-edited fork-pin file. Refuse a dirty tree unless `--allow-dirty` deliberately records `release.dirty: true`. Generate it on the clean tree that already contains the generator, then commit it: the recorded `release.commit` is the manifest commit's parent, by construction.
- A selection may pass no `--artifact`: the generated `artifacts: []` records source provenance, not a new core asset release. The assembled-stack checksum reader skips these snapshots and still requires every downloaded asset's digest from an artifact-bearing manifest; absent, conflicting or invalid checksums still block before installation.
- Deliberately omitted: profiles, runtime-tree archives, and a complete third-party resolution lock. Those inputs do not exist in this minimal slice yet.

## Changelog fragments

`packages/{subagents,session-kit,dev-tools,todo,plan-mode,resource-sampler,preset,subscription-router,computer-use}`
use fragments; the [subagents README](../packages/subagents/README.md#changelog-fragments) defines the
unchanged closed filename and one-bullet grammar. `computer-use` had no pending Unreleased entries at
enrollment. For enrolled packages, add a fragment for new changes rather than
editing the shared Unreleased block. Legacy bullets that carry no matching issue link stay in the
Unreleased block (`preset` has seven, `subscription-router` all of its bullets), so only edits to
those bullets can still conflict. `make check-changelog-fragments` is read-only and part of
`make check-scripts`.
`make fold-changelog` is an explicit source-maintenance command, never an automatic release step.
`session-kit`, `todo`, `preset` and `subscription-router` ship `CHANGELOG.md`; none packs `changes/`.
A release cut from `main` without folding ships a changelog missing its pending fragments. Run `make fold-changelog` during release prep and commit the result
before tagging. The release preparation for #1557 folds the pending fragments into versioned changelogs.

The fold appends missing categories in Added, Changed, Fixed, Refactored, Removed, Deprecated,
Security order and orders new bullets numerically by issue within each category. Existing
entries, warning text, links and released sections remain byte-for-byte intact, including unbracketed release headings.
Only the packages enrolled after `subagents` permit uncategorized bullets, wrapped bullets and prose
as legacy source, not new fragment syntax. In legacy mode, an unrecognized level-one or
level-two ATX heading, or a setext underline immediately after a non-blank line, inside
`[Unreleased]` blocks the fold. `subagents` retains its strict validation. Repeated legacy
category headings remain, with additions going into the last matching category.
`---` immediately after a non-blank line is refused as a setext underline; after a blank line it is allowed. Underlines indented one to three spaces are not detected.
The release matcher still treats any `## [..]` heading, e.g. `## [Notes]`, as a release boundary: the heading check never sees the lines below it, and fragments fold above it, not into a released section.
Each package README records its partial historical migration and retained entries. Missing issue
links, wrapped entries and repeated issue/category groups are retained rather than rewritten or
given invented attribution.

The folder validates every enrolled package before mutation (missing package directories fail
closed), then serializes each package's cooperating folds with `packages/<package>/.changelog-fold.lock`,
revalidates that package, writes and fsyncs a same-directory temporary file,
then atomically replaces the changelog before deleting fragments. A write/replacement failure
leaves fragments intact. If deletion fails or the process is interrupted after replacement,
retry: an exact bullet already in its category is consumed without reinsertion. A conflicting
category or duplicate bullet fails closed. Check the diff before committing. On a killed process,
verify no fold is still running before manually removing its stale lock directory and retrying.
The lock is never stolen automatically. Folds are restart-safe per package, not a whole-checkout
transaction: a later filesystem failure can leave earlier packages folded. This protects normal
checkout maintenance, not hostile concurrent filesystem mutation or whole-tree power-loss
durability. No version, tag, pin, publication or activation is implied by a fold.

## Root override gate

- The CI signature check is bypassable by an edited workflow in a tagged commit; the creation control is `nredd/pi`'s tag ruleset `Fork release tags` (id `25519508`, [here](https://github.com/nredd/pi/rules/25519508)), which blocks creating, moving or deleting `refs/tags/v*-nredd.*` for everyone except the repository admin role (the owner, the only admin), the same shape as `npm release tags` below. Inspect with `gh api repos/nredd/pi/rulesets/25519508`.
- The root `package.json` overrides for all four packages are resolved by npm from `package-lock.json`, so `python3 -m pi_release.release --verify-root-overrides --root .` (`release/pi_release/release.py::verify_root_overrides`) gates every bare root `npm ci`. `make install` runs it first as `verify-root-overrides`.
  - Stock root (`1.9.0`): exact-version overrides select an offline check against `release/upstream/pi-1.9.0.json`. The `@earendil-works/*` overrides must be exactly the four core names, all that version. For those and every reviewed sibling the lock must carry the registry `resolved` URL, `version` and sha512 `integrity` from the pin, with no nested or npm-aliased copy of a reviewed package, and no string in any lock `packages` entry (`resolved`, dependency specs, overrides) naming a fork release URL. It checks lock metadata only: it does not download tarballs or verify producer provenance (`pi_release.upstream_inputs` has attestation checks, but nothing calls them before `make install` yet, so the stock path has no provenance step), so a pass is not stock provenance and not the old standard gate.
  - Fork baseline: the fork-backed graph is immutable at commit `3a0df3a9e71f987bf27d410bd514933a44078e9f` (`v1.3.0-nredd.13`, no copy is kept in the tree). Recorded evidence is its `main` push CI run [49032842673](https://github.com/nredd/pi-harness/actions/runs/49032842673) (success); the stock override check does not stand in for it. The linked run is the evidence for the full CI. A local owned-code reproduction, which excludes the full stack and is not equivalent, is `git worktree add <dir> 3a0df3a9e71f987bf27d410bd514933a44078e9f && make -C <dir> install check` (needs `gh`, network and an initialized `forks/pi`); its fork verifier is the rules below.
- The rules below describe the fork-URL verifier, which runs when the overrides are not exact versions (the baseline commit).
- It reuses `release_checksums`, `verify_asset` and `verify_provenance`.
- Exactly the four `@earendil-works/pi-{coding-agent,tui,agent-core,ai}` overrides must be plain `https://github.com/nredd/pi/releases/download/<tag>/<asset>` URLs of canonical assets. No extra, blanket or object overrides, no nested lock copies.
- Each lock entry's `resolved` must equal the same URL with a sha512 `integrity`. The downloaded tarball must match the tag's recorded sha256 AND that sha512. The lock is validated before anything is downloaded.
- Legacy tags use the frozen `LEGACY_CHECKSUMS` (no new legacy exceptions). Every other tag needs a published `SHA256SUMS` covering all four assets plus `gh attestation verify` for each at the exact workflow and `refs/tags/<tag>`, denying self-hosted runners.
- The tag comes only from `package.json`, never from a Gitlink or an unpublished tag. Any failure exits nonzero before `npm ci`; nothing is skipped.
- Transient Sigstore init: `gh attestation verify` loads the public-good trust root over TUF on every call. When that fetch fails it exits with `public good verifier is not available (initialization may have failed)` and verified nothing. `release.verify_attestation`, the one path every Python caller (`--verify-root-overrides`, `fetch_release`, the installer, promotion) shares, retries *only* that text (`release.verifier_unavailable`): at most `ATTESTATION_VERIFY_ATTEMPTS` (3) calls, backoff 2s then 4s, each retry logged as a warning with the asset name and attempt. Exhausting them fails with gh's original message. Every other failure (signer, ref, digest, missing attestation, the `GitHub verifier` variant, a timeout) fails closed on the first attempt.
- `release.py` and `paths.py` are standard library only, so this runs with `PYTHONPATH=release python3` and no `uv sync`.
- Non-legacy tags need `gh` >= 2.49 with a read-only `GH_TOKEN` (or `gh auth login`). `make install` hides `GH_TOKEN` from `npm ci` and `uv sync`; only the preflight sees it. For fork release URL overrides (the `3a0df3a9` baseline's `.13`), authenticated attestation verification is required and the preflight downloads the selected assets, so unavailable network access fails closed. The stock `1.9.0` root needs neither `gh` nor network for its preflight.
- Transient download failures: `release.fetch_bytes`, the one public-download path every caller shares (`SHA256SUMS`, release assets, the attestations API, the installer snapshot, promotion assets and the installer's npm graph tarballs, one `runtime_lock.acquire` fetch per unique non-bundled package), retries *only* HTTP 502/503/504/429, a connection reset (including `RemoteDisconnected`) and a socket timeout (`release.fetch_retry_delay`). At most `FETCH_ATTEMPTS` (8) requests, backoff `release.fetch_retry_backoff` 5s, 10s, 20s, 30s, 30s, 30s, 30s, at most 155s of waiting per request, the same window as the root `.npmrc` below. No retry starts past `FETCH_RETRY_DEADLINE_SECONDS` (300s) after the first attempt, so a run of 120s socket timeouts gives up after 3 attempts (~6 min) instead of 8 (~19 min, past the 15 min jobs). 3 attempts over ~6s did not survive a release-CDN 504 in `--verify-root-overrides` (#531). Only a 429's delta-seconds `Retry-After` replaces the backoff (a 5xx keeps the schedule), capped at `FETCH_RETRY_AFTER_CAP_SECONDS` (30s). Each retry is a redacted warning with the URL, reason and attempt, and restarts the request from scratch: no partial body is kept or resumed, and the caller's sha256/sha512 or SRI check of the final bytes stays authoritative. Exhausting the attempts fails with the last attempt's original `Could not fetch '<url>': HTTP 504 ...` diagnostic. Every other status (404, 401/403, other 4xx, 500/501), DNS/TLS/protocol/truncation failure and every digest, size, header or redirect refusal fails on the first attempt.
- For fork release URLs (the baseline), npm's own downloads of the same URLs (`npm ci` in `make install-owned`, the `owned`, `contracts` and `stack` jobs) retry through the one root `.npmrc`: `fetch-retries=7`, `fetch-retry-factor=2`, `fetch-retry-mintimeout=5000`, `fetch-retry-maxtimeout=30000`, so backoff 5s, 10s, 20s, then 30s, at most 155s of waiting per request (npm's default 2 retries did not survive a CDN 504, and 5 retries over 95s did not survive a ~97s reset, #531). npm reads it from the root and, via the workspace root prefix, from every `packages/*` directory; `test_root_npmrc_bounds_npm_fetch_retries_for_every_workspace` pins the values, checks real npm sees them and that they equal `release.fetch_retry_backoff`. npm still checks each tarball's lockfile `integrity`. `forks/pi`'s own `npm ci` is a separate project and does not read it. On top of that, the `ci.yml` jobs (`owned`, `contracts`, `stack`) also restore the npm cache before their root `npm ci` (`setup-ci-tools`, keyed on the OS, arch and `hashFiles('package-lock.json')`, see [shared setup](../.github/actions/setup-ci-tools/action.yml)), and `publish.yml` `verify` restores the same entry read-only (`actions/cache/restore`; a tag run reads `main`'s cache and never writes one): with a warm cache the core tarballs come from `_cacache` by their lockfile `integrity` and no release URL is fetched. A cached tarball that fails its `integrity` is not used; npm refetches it, so the check is exactly as strict as an uncached install.
- At the baseline commit, `test_root_overrides_stay_tied_to_the_attested_core_release` bound the `.13` URLs, published SHA-256 values and lockfile SHA-512 values to this contract; this branch deletes it with the fork pins. PENDING: it also checked that `release/stacks/personal.json` `core.integrity` agrees with the root override pins. The stack still selects the fork core, so no stock equivalent exists yet; the managed stack staging work (#1722) must add the stack/pin agreement check before the stack moves. The legacy exception set remains unchanged. A new fork pin needs published `SHA256SUMS` and attestations.
- Callers: `make install-owned` (so `make install`), the `owned` and `contracts` CI jobs, the `stack` job (before `npm ci`), `publish.yml` verify.

Historical release receipts follow. They preserve their dated Gitlink and `forks.yml` provenance; current package selection uses the imported workspaces and published npm packages.

- `2026-10-17-startup-trust`: core `v1.3.0-nredd.3` + `pi-subagents` `v0.22.0-nredd.2`. `2026-10-18-npm-publication`: first npm publication of the four owned packages, tarballs packed from `c1857f3` after `make check-package-contracts`, registry bytes re-downloaded and compared. Those initial versions have no provenance attestation; subsequent versions use the OIDC workflow below.
- `2026-10-18-testing-export`: core `v1.3.0-nredd.4` (nredd/pi#4, `@earendil-works/pi-coding-agent/testing`). Ships four tarballs: `pi-coding-agent` and `pi-tui` for the CLI, `pi-agent-core` and `pi-ai` so package tests get the fork's provider gate and Responses default instead of stock npm `1.3.0`. Not pinned in the tap or chezmoi: `dist/bundle` is byte-identical to `v1.3.0-nredd.3`.
- `2026-10-19-interactive-testing`: core `v1.3.0-nredd.6` (nredd/pi#5 + #6): `@earendil-works/pi-tui/testing`, `TUI.flushRender()`, `@earendil-works/pi-coding-agent/testing/interactive`; pi-subagents `v0.22.0-nredd.3` (nredd/pi-subagents#4, injectable clock). `v1.3.0-nredd.5` was released but never selected: the full fork suite found 6 regressions, fixed in nredd.6. `pi-tui`/`pi-agent-core`/`pi-ai` tarballs byte-identical to nredd.5. Not pinned: the CLI bundle changed, so the pin waits for the assembled-stack gate.
- `2026-10-19-rebased-fork-scenarios`: Gitlink-only selection of pi-subagents `v0.22.0-nredd.4` (tintinweb `ca93a524`) and pi-plan-mode `v0.59.3-nredd.1` (upstream 0.59.3), with 23 B rows and the final router shell case moved to native fork suites. No new artifact is built or published; the generator accepts an empty artifact list and records exact fork identities plus gate/probe evidence. Personal stack pins match the selected tags; dotfiles promotion remains separate.
- `2026-10-19-rpiv-todo-2.13.9`: Gitlink-only selection of rpiv-todo `v2.13.9-nredd.1` (upstream 2.13.9 with per-call state persistence and the legacy-snapshot replay guard); no new artifacts
- `2026-10-20-pi-subagents-skill-links`: Gitlink-only selection of pi-subagents `v0.22.0-nredd.5` (nredd/pi-subagents#7): `skills:` preload follows symlinks in user roots like Pi core, project roots stay strict (now including a linked `.pi/`/`.agents/` dir). Probe #54 ran the full fork suite before tagging; no new artifacts
- `2026-10-20-rpiv-todo-standalone-suite`: Gitlink-only selection of rpiv-todo `v2.13.9-nredd.2` (nredd/rpiv-todo#2): the fork's own suite runs standalone (Vitest 382 incl. all 253 stock upstream tests, Bun 2) and in `forks.yml`, and live-fallback todo rows invalidate core's cached settled rows. Probe #59 ran the new job before tagging; no new artifacts
- `2026-10-20-anthropic-auth-web-access-0.43`: stack-source selection with unchanged Gitlinks. #63 drops the `pi-claude-auth` fork from both stacks (its Gitlink stays in the tree, unused, until #77 removes it) in favor of `npm:@gotgenes/pi-anthropic-auth@3.4.3` (CI proves direct and `router/*` OAuth shaping); #70 bumps `pi-web-access` 0.36.0 -> 0.43.0, whose `fetch_content` answer mode now goes through `registry.complete` and so gets shaped too. Evidence keys name the two PRs since neither is a fork tag; no new artifacts
- `2026-10-20-core-compaction-queue`: core `v1.3.0-nredd.7` (nredd/pi#7) queues extension custom messages triggered during manual, automatic, or branch compaction, then admits them in order once compaction settles. Ships the changed coding-agent tarball and unchanged pi-tui tarball; pi-agent-core and pi-ai remain the nredd.6 artifacts.
- `2026-10-29-core-undici-8.12.3`: core `v1.3.0-nredd.8` at `4af3d54` (nredd/pi#10 undici 8.12.3 security update, nredd/pi#11 Mac mini signing key), the FIRST non-legacy core release: `fork-release.yml` run [40929216888](https://github.com/nredd/pi/actions/runs/40929216888) built, tested, attested and released all four tarballs with `SHA256SUMS`. All four root `overrides`, every package/in-process core `devDependency`, the `forks/pi` Gitlink and `release/stacks/personal.json` move to it together, so the overrides no longer mix `.6`/`.7`. `test_root_overrides_stay_tied_to_the_attested_core_release` pins each override's published SHA-256 and lockfile SHA-512; `verify_root_overrides` re-checks `SHA256SUMS` and provenance before every install. Pre-tag evidence: the candidate core's own gate plus the personal stack scenarios against an explicit `PI_BIN` candidate bundle on the then-published package set; this PR's `stack` cells are the release-backed proof.
- `2026-11-08-core-nredd.10`: core `v1.3.0-nredd.10` at `4d85737` (nredd/pi#13 per-instance home in resource discovery, #15 veto-only project skill admission, #16 skip Anthropic tool removals the request never declared, #17 shx/minimatch GHSA bump, #18 retry and cache request-time apiKey commands, #19 warn when resumed sessions lose registered tools, #20 bind virtual-model routes to the requesting session (BREAKING extension `route` context, see core `docs/virtual-models.md`), #21 emit `start` before the first token). `v1.3.0-nredd.9` was released but never pinned here: it held the `start` event until after the first token, which #21 fixes. Refs #550. `fork-release.yml` built, attested and released all four tarballs with `SHA256SUMS`. All four root `overrides`, every package/in-process core `devDependency`, the `forks/pi` Gitlink and `release/stacks/personal.json` move together; no owned package version changes. `test_root_overrides_stay_tied_to_the_attested_core_release` pins each override's SHA-256 (from `SHA256SUMS`) and lockfile SHA-512, and `pi_release.release --verify-root-overrides` re-checks `SHA256SUMS` and provenance.
- Each npm publication is also a signed monorepo tag `@nredd/<name>@<version>` at the commit the tarball was packed from (`@nredd/pi-dev-tools@0.4.0`, `@nredd/pi-session-kit@0.3.0`, `@nredd/pi-subscription-router@0.3.0`, `@nredd/pi-preset@0.1.0` at `c1857f3`). Tag at publication, never retroactively to a different commit.
- `@nredd/pi-session-kit@0.4.0` (`718b033`): first publication through `publish.yml` with npm trusted publishing (OIDC, no token) and SLSA provenance; GitHub release carries the tarball, `SHA256SUMS`, `identity.json` and `manifest.json`. Attempt 1 published but failed the one-minute registry poll; the failed-jobs rerun skipped re-publication on matching integrity, then verified signatures, attestations and source binding
- `@nredd/pi-subscription-router@0.4.0` (`3cf77bc`): published by `publish.yml` in one attempt (npm served it after ~3.5 min of the ten-minute poll); release carries the four assets
- `@nredd/pi-dev-tools@0.5.0` (signed tag at `3cf77bc`): NEVER PUBLISHED. `verify` failed one dev-tools test (run [here](https://github.com/nredd/pi-harness/actions/runs/39370449677)): it ran the package check inside the `uv run --project tests/integration` venv, so `uv run pytest` in a pytest-less fixture project found the harness's `pytest`. CI's `owned` job never activates that venv. `scripts/npm_release.py` now strips the activation from every child command; the tag stays where it is and the release moves to `0.5.1`
- `@nredd/pi-dev-tools@0.5.1` (`90538d7`, #50): the `0.5.0` content, published by `publish.yml` in one attempt (run [here](https://github.com/nredd/pi-harness/actions/runs/39373169935)); release carries the four assets. `release/stacks/personal.json` pins it with router `0.4.0` (#51)
- `@nredd/pi-session-kit@0.5.0` (`8c7c084`, #52): the `/stats` redesign with timescale-aware time axes, published by `publish.yml` in one attempt (run [here](https://github.com/nredd/pi-harness/actions/runs/39377430743)); release carries the four assets. `release/stacks/personal.json` pins it (#53)
- `@nredd/pi-session-kit@0.6.0` (signed tag at `7f26025`, #68): quiet passive monitor output, compact wakes with unread `since` cursors, and a summary widget, published by `publish.yml` in one attempt (run [here](https://github.com/nredd/pi-harness/actions/runs/39475730345)); release carries the four assets. `release/stacks/personal.json` pins it
- `@nredd/pi-preset@0.2.0` (signed tag at `e18831a`, #81): the footer port with direct renderer contracts, published by `publish.yml` (run [here](https://github.com/nredd/pi-harness/actions/runs/39506908135); verify, publish and release succeeded); release carries the four assets, npm `dist.integrity` equals `identity.json`, SLSA provenance. `release/stacks/personal.json` pins it as a filtered footer-only source (`extensions: ["extensions/expanded-footer.ts"]`, empty `skills`/`prompts`/`themes`)
- `@nredd/pi-session-kit@0.7.0` (signed tag at `cd76403`, #124): `/stats` per-machine producer freshness (Machines tab) and the collapsible monitors widget; snapshot v1 and `dist/pi-stats-export.mjs` unchanged. Published by `publish.yml` in one attempt (run [here](https://github.com/nredd/pi-harness/actions/runs/39986929966)); release carries the four assets, registry tarball is byte-equal to the release asset, npm `dist.integrity` equals `identity.json`, SLSA provenance binds the tag, `publish.yml` and `cd76403`. `release/stacks/personal.json` pins it (#127, receipt `releases/2026-10-23-pi-session-kit-0.7.0.json`, stack-pin scope with no new artifacts like the 0.6.0 receipt); dotfiles still pins `stack/24889f7` (session-kit 0.6.0) until this pin is promoted
- `@nredd/pi-resource-sampler@0.1.1` (signed tag at merged `main` `aebee47`, #130): process names come only from kernel executable metadata (Darwin `ucomm`, Linux `/proc/PID/exe` basename), never argv[0], process title or comm, and Bun host CPU copies its lazy counters. Published by `publish.yml` in one attempt (run [here](https://github.com/nredd/pi-harness/actions/runs/40008409935): verify, publish and release succeeded); release carries the four assets, tarball SHA-256 `300bb181a4e763373a41a10776deab75fce06b417d43907b1a364d9d9cde992d`, npm `dist.integrity` equals `identity.json`. `0.1.0` (`ca72d3c`, run [here](https://github.com/nredd/pi-harness/actions/runs/39989833686)) leaked launcher-chosen argv[0], process titles and Linux comm through `processes[].name` and is not deprecated on npm; upgrade. No stack or consumer pins it
  - Process gap: #130 merged and was released on one combined Standards+Spec review (`e72079cc`), not the two separate reviewers `AGENTS.md` requires. Separate Standards (`48b41de2`) and Spec (`bda892b9`) reviewers, both Opus 5.5, then reviewed the released `aebee47` retrospectively, after publication: no hard blocks. They are a retrospective record, NOT pre-release approval. Both found the hostile-child test fixtures leaked the child when readiness or the negative control failed, and Standards found the bounded scan could miss the child; the follow-up fixes the tests, the contract probe runner and the repository docs only, with no version bump or release. The README packed in the `0.1.1` tarball keeps its stale readlink Bounds text until the next release

## Router 0.4.1

`@nredd/pi-subscription-router@0.4.1` was published from merged `main` `99cff46`
by `publish.yml` (run [here](https://github.com/nredd/pi-harness/actions/runs/40085136129):
verify, publish and release succeeded). It fixes existing quota recovery, usage confirmation
and cancellation behavior, with fairness evidence. No public API, scoring formula, threshold
or configured strategy changes. The existing `ordered` and opt-in `balanced` policies remain
available; configurable switch margins and anti-herding options remain deferred pending the
owner's policy decision. Publication is not live-provider acceptance or activation.

## Combined stack selection

The current personal stack (#1557, #1701, source selection only) selects these published owned versions, one per
package; the core stays `v1.3.0-nredd.13`, and `@nredd/pi-todo@2.16.0`, `@nredd/pi-computer-use@0.8.0`
(still disabled) and every third-party source are unchanged:

- Source `d216c85fcff32e0f055ce0131013387ae7550a56`: `@nredd/pi-plan-mode@0.59.3-nredd.6`
  ([publish run](https://github.com/nredd/pi-harness/actions/runs/47914041803)),
  `@nredd/pi-preset@0.7.0` ([run](https://github.com/nredd/pi-harness/actions/runs/47914051337)),
  `@nredd/pi-subagents@0.22.0-nredd.12` ([run](https://github.com/nredd/pi-harness/actions/runs/47914061899)) and
  `@nredd/pi-subscription-router@0.8.0` ([run](https://github.com/nredd/pi-harness/actions/runs/47914069525)).
- Source `c0e47e0776c779e3e3cdf16dfc0de57214d48af7`: `@nredd/pi-dev-tools@0.10.0`
  ([run](https://github.com/nredd/pi-harness/actions/runs/47966830908)) and `@nredd/pi-session-kit@0.14.0`
  ([run](https://github.com/nredd/pi-harness/actions/runs/47966836054)).

`@nredd/pi-resource-sampler@0.3.0` (source `d216c85f`, run [here](https://github.com/nredd/pi-harness/actions/runs/47913963001))
is a dependency, not a source: dev-tools `0.10.0` and session-kit `0.14.0` depend on it, so the agent graph on
each target resolves one top-level `0.3.0` (replacing `0.2.1`); neither core graph contains the sampler. The lock was
regenerated with `python -m pi_release.runtime_lock --stack release/stacks/personal.json --output release/stacks/runtime-locks.json`,
so it also refreshes in-range third-party transitives in both graphs on both targets: `@aws-sdk/*`
updates (patch releases, minor for the nested `token-providers` `3.1177.0` -> `3.1185.0`), `@smithy/core` `3.41.1` -> `3.42.0`,
`@smithy/credential-provider-imds` `4.5.2` -> `4.6.0`, `@smithy/signature-v4`, `@smithy/types` `4.20.0` -> `4.21.0` and
`standardwebhooks` `1.4.1` -> `1.4.2`, which drops its eight `@stablelib/*` entries and `fast-sha256`; in the agent graph
only, `jose` `6.2.19` -> `6.3.0` (minor), `@mixmark-io/domino` `2.2.0` -> `2.3.0` (license `BSD-2-Clause` -> `(BSD-2-Clause AND MIT)`), `domutils` `4.1.1` -> `4.1.2`, `hono`
`4.13.23` -> `4.13.24` and `typebox` `1.4.7` -> `1.4.8`. Publication, promotion, dotfiles adoption and live
activation remain separate; this selection is not promotion approval.

On 2026-12-03 the personal stack (#1557, source selection only) selected these published owned versions, one per
package; the core stayed `v1.3.0-nredd.13`:

- Source `a4de539b0d24d918cbaed37e2c672c903ba33ecc`: `@nredd/pi-session-kit@0.13.0`
  ([publish run](https://github.com/nredd/pi-harness/actions/runs/47101228545)),
  `@nredd/pi-subagents@0.22.0-nredd.11` ([run](https://github.com/nredd/pi-harness/actions/runs/47101233595)),
  `@nredd/pi-subscription-router@0.7.0` ([run](https://github.com/nredd/pi-harness/actions/runs/47101239214)),
  `@nredd/pi-dev-tools@0.9.0` ([run](https://github.com/nredd/pi-harness/actions/runs/47101244554)),
  `@nredd/pi-preset@0.6.0` ([run](https://github.com/nredd/pi-harness/actions/runs/47101251723)) and
  `@nredd/pi-todo@2.16.0` ([run](https://github.com/nredd/pi-harness/actions/runs/47101264525)).
- Source `c80e4be954f6de9847d146c313c840836dec9461`: `@nredd/pi-plan-mode@0.59.3-nredd.5`
  ([run](https://github.com/nredd/pi-harness/actions/runs/47144021139)) and `@nredd/pi-computer-use@0.8.0`
  ([run](https://github.com/nredd/pi-harness/actions/runs/47144026718)), which stays disabled.

`@nredd/pi-resource-sampler@0.2.2` (run [here](https://github.com/nredd/pi-harness/actions/runs/47101274149))
was published but not selected. The sampler was not a source: dev-tools `0.9.0` and session-kit `0.13.0` both
pinned `0.2.1` exactly, so the agent graph on each target resolved one top-level `0.2.1` and the nested session-kit copy is gone; neither core graph contains the sampler;
nothing consumes `0.2.2`. The lock was regenerated from a fresh `npm install --package-lock-only`, so it also
refreshes in-range third-party transitives (`@aws-sdk/*`, `@smithy/core`, `hono`, `ws`, `jose` and others), and
`standardwebhooks` `1.4.1` adds seven `@stablelib/*` entries per graph. Publication, promotion, dotfiles
adoption and live activation remain separate; this selection is not promotion approval.

On 2026-11-19 the personal stack selected `@nredd/pi-preset@0.5.0` from
`f99092dc985b6a93580999aafd5d3136772a04f2` ([publish run](https://github.com/nredd/pi-harness/actions/runs/44454628627))
and `@nredd/pi-session-kit@0.12.0` from
`e10fea0e27794ace410fa7c390b51aecfd73b85a` ([publish run](https://github.com/nredd/pi-harness/actions/runs/44487372796)).
The preset stays footer-only: `src/index.ts` replaces the old entry path and the skill, prompt and
theme filters stay empty. Session-kit ships `dist/pi-stats-export.mjs`; selecting the extension does
not repin the separate dotfiles exporter. The [artifact receipt](../release/manifests/2026-11-19-personal-preset-session-kit.json)
records the downloaded registry bytes. On both targets, session-kit `0.12.0` brings its own nested
`@nredd/pi-resource-sampler@0.2.1` alongside dev-tools' top-level `0.2.0`, and the regenerated
lock updates `express-rate-limit` from `8.7.4` to `8.7.5`. Core stays at `v1.3.0-nredd.13`.
This is source selection only;
[frozen verification and promotion](../README.md#frozen-release-verification), dotfiles adoption and
live activation are separate.

The table below is historical. The registry sampler `0.2.1` bump in dev-tools and session-kit (#557)
did not itself republish either plugin or change the stack.

On 2026-11-11, the selection in `release/stacks/personal.json` used core
`v1.3.0-nredd.10` at `4d857379f37f83397871a66c522abbe8469a003d` and the extension versions
listed below, republished with fresh provenance after the history purge (#638). Plan-mode and
subagents moved together. Dev-tools and session-kit both depended on `@nredd/pi-resource-sampler`
at exactly `0.2.0`; `0.2.1` had been published but was not used by that selection. The sampler
was not a Pi extension. The stack kept the footer-only preset filters and the same third-party
sources, and `release/stacks/runtime-locks.json` was regenerated for that selection.

| Package | Version | Publication source | Successful `publish.yml` run |
| --- | --- | --- | --- |
| `@nredd/pi-resource-sampler` | `0.2.1` | `a9b89d81c82826807609362b1af2b896f8910d48` | [here](https://github.com/nredd/pi-harness/actions/runs/42849841461) |
| `@nredd/pi-subscription-router` | `0.6.0` | `a9b89d81c82826807609362b1af2b896f8910d48` | [here](https://github.com/nredd/pi-harness/actions/runs/42852221607) |
| `@nredd/pi-subagents` | `0.22.0-nredd.10` | `8a97f8b75acd9c4985a5a5f330f7a0ea27cce2d7` | [here](https://github.com/nredd/pi-harness/actions/runs/43008075967) |
| `@nredd/pi-plan-mode` | `0.59.3-nredd.4` | `a9b89d81c82826807609362b1af2b896f8910d48` | [here](https://github.com/nredd/pi-harness/actions/runs/42852138078) |
| `@nredd/pi-todo` | `2.15.0` | `8a97f8b75acd9c4985a5a5f330f7a0ea27cce2d7` | [here](https://github.com/nredd/pi-harness/actions/runs/43003771892) |
| `@nredd/pi-preset` | `0.4.0` | `a9b89d81c82826807609362b1af2b896f8910d48` | [here](https://github.com/nredd/pi-harness/actions/runs/42852161319) |
| `@nredd/pi-computer-use` | `0.7.0` | `8a97f8b75acd9c4985a5a5f330f7a0ea27cce2d7` | [here](https://github.com/nredd/pi-harness/actions/runs/43009792454) |
| `@nredd/pi-session-kit` | `0.11.0` | `8a97f8b75acd9c4985a5a5f330f7a0ea27cce2d7` | [here](https://github.com/nredd/pi-harness/actions/runs/43004860783) |
| `@nredd/pi-dev-tools` | `0.8.0` | `a9b89d81c82826807609362b1af2b896f8910d48` | [here](https://github.com/nredd/pi-harness/actions/runs/42852114165) |

Four packages (`subagents`, `todo`, `computer-use`, `session-kit`) publish from frozen candidate `8a97f8b7`
(full CI run [here](https://github.com/nredd/pi-harness/actions/runs/42989032375)). `preset`, `subscription-router`,
`plan-mode` and `dev-tools` keep their 2026-11-10 publications from `a9b89d81`; `resource-sampler` is only a dependency.
Each of the four ran `publish.yml` once with no rerun.
Of the 2026-11-10 publications, `subagents` (`nredd.9`) and `resource-sampler` each needed a failed-jobs rerun after npm's attestation
endpoint lagged the upload; the rerun skipped republication on matching integrity.

Regenerating `runtime-locks.json` also took the registry's current third-party resolutions
(reviewed diff): in both graphs on both targets,
`@aws-sdk/*` updates (patch releases of `core` 3.980.1 -> 3.980.2, the credential providers,
middleware, `nested-clients`, `types` and `xml-builder`; minor for the nested `token-providers`
3.1164.0 -> 3.1165.0), `@smithy/core` 3.39.0 -> 3.40.0 (minor) and `ws`
8.22.1 -> 8.22.2; in the agent graph only, `jose` 6.2.15 -> 6.2.17, `express-rate-limit` 8.7.3 ->
8.7.4 and the peer-resolved upstream `@earendil-works/pi-*` copy 1.5.0 -> 1.5.2 (new dependency
`lovely-mermaid` 0.3.3). The core graph keeps the fork's `v1.3.0-nredd.10` tarballs. The agent
graph's upstream copy comes from the extensions' `*` peer ranges on
`@earendil-works/pi-coding-agent` and predates this pin (the base lock had 1.5.0); #671 tracks
whether it should resolve to the fork core instead.

The wave-3 regeneration also took, in the extension graph on both targets, `@hono/node-server` 2.1.6 -> 2.1.7 and `hono` 4.13.17 -> 4.13.18 (patch releases, reviewed diff); the remaining lock changes are the four owned versions and their integrity values. Source-selected offline replay passes.

Those publication runs verified the packed bytes and their npm provenance. For this pin, the four new release `identity.json` files were downloaded again: their `commit` is `8a97f8b7` and each recorded SHA-512 integrity equals the exact version's current npm `dist.integrity`. That comparison is not a new independent cryptographic verification.
Publication does not prove full combined-stack CI or desktop/live-provider acceptance.
Failed earlier tag attempts are not publication receipts; the table identifies the
successful source and run.

The generated core receipt for `v1.3.0-nredd.10` is [here](../release/manifests/2026-11-08-core-nredd.10.json).
It was generated from the clean harness commit `be6a179ecdb1e59ba8e2369d44467093bcce36b9`
with `make release-manifest`, after the four tarballs from the release passed
`SHA256SUMS` and `pi_release.release --verify-root-overrides`. It is an artifact/source record,
NOT pre-release approval or a claim that all gates passed. The earlier `v1.3.0-nredd.8` receipt
is [here](../release/manifests/2026-10-29-core-undici-8.12.3.json). It was generated retrospectively from clean harness commit
`17236539759ccc8858e605ed3f07531cacf2d9e0`, not before publication. All four original
core tarballs were downloaded again and passed `SHA256SUMS` plus `gh attestation verify`
against `fork-release.yml` and `refs/tags/v1.3.0-nredd.8`. Its schema-v1 `owned_packages`
field still inventories the generator's original four packages; the table above records
all nine publications. It is likewise NOT pre-release approval or a
claim that all gates passed.

Release PRs #222-#226 merged under an owner-authorized CI waiver. The final `main` run
[here](https://github.com/nredd/pi-harness/actions/runs/40939747151) failed on
`17236539759ccc8858e605ed3f07531cacf2d9e0`. The promotion
[here](https://github.com/nredd/pi-harness/actions/runs/40939792010) used `owner-override`
to publish `stack/17236539759ccc8858e605ed3f07531cacf2d9e0`. That historical snapshot
has no durable waiver marker and must not be treated as green-CI evidence. Do not rewrite
its tag, asset or attestation. Recovery is tracked in #227: reviewed fixes, successful
exact-main registry-stack evidence, then a new ordinary `promote`. Publication, promotion
and live activation remain separate facts.

## Provenance republication

Historical (the 2026-11-08 selection, before #669): all nine packages then selected had stale provenance (the eight `personal.json` sources failed `stack-check`; `@nredd/pi-resource-sampler` is only a dependency): a history purge rewrote the commits under their `@nredd/*` tags, so each npm SLSA provenance names a pre-purge source commit (e.g. preset `0.3.0` provenance `1e9ba623`, tag now `8ec5f7d8`), and `promote-stack.yml` run [here](https://github.com/nredd/pi-harness/actions/runs/42491284274) failed `Provenance source commit differs from the tagged release`. The published bytes are unchanged and valid for each old version; only the source binding is stale. The purge rewriting the tags is the trigger for #638, which republishes each package from current `main` through `publish.yml` with fresh provenance. `stack-check` is not weakened and no purge map is added.

Each new version publishes current `main`, so it carries every unreleased change since its old tag, not a rebuild of the old bytes. Package `CHANGELOG.md` headings lag the tags (e.g. todo's last heading is `2.13.9` against tag `2.13.11`), so the authoritative range is `git log <old tag>..HEAD -- packages/<name>`; `[Unreleased]` in each package `CHANGELOG.md` (all but dev-tools, preset and resource-sampler, which have none) lists much of it. This PR does not move those sections to version headings, matching earlier releases.

Planned versions, chosen by SemVer from that range (minor for added features or behavior, patch for fixes only; fork-suffixed versions keep their `-nredd.N` scheme):

- `@nredd/pi-resource-sampler` `0.2.0` -> `0.2.1`: one behavior fix (mid-listing PID exit) plus coverage and test-infra changes
- `@nredd/pi-subscription-router` `0.5.0` -> `0.6.0`: frontier tier, per-session decision log, weekly-scoped limit handling
- `@nredd/pi-subagents` `0.22.0-nredd.8` -> `0.22.0-nredd.9`: about 65 commits, roughly half tests and coverage (`stop_subagent`, resume through `steer_subagent`, survivor events, `principal-investigator` and more)
- `@nredd/pi-plan-mode` `0.59.3-nredd.3` -> `0.59.3-nredd.4`: router-tier `planModel`, plan editing, Plan-time steer refusals
- `@nredd/pi-todo` `2.13.11` -> `2.14.0`: owner display, settle warnings, held-work reminders
- `@nredd/pi-preset` `0.3.0` -> `0.4.0`: frontier tier and `principal-investigator` agent
- `@nredd/pi-computer-use` `0.6.0` -> `0.6.1`: managed-browser lifecycle and private profile and Swift cache fixes, Linux helper stdin fix
  - `0.6.1` (tag at `a9b89d81`) never published: its `publish.yml` `verify` runs on macOS, where the release gate's default `/usr/bin/gh` does not exist (#663). Publish runs each tag's own workflow, so that tag can never pass; `0.6.2` publishes from a commit with the fix (#664) and also carries the macOS wheel horizontal sign fix (#661). The orphaned `0.6.1` tag stays; nothing was published under it
- `@nredd/pi-session-kit` `0.9.0` -> `0.10.0`: `homeDir`, `/mon` and monitor-tool changes, settle enforcement
- `@nredd/pi-dev-tools` `0.7.0` -> `0.8.0`: approved merge-commit support, resource and git/ssh/py changes

Plan-mode newer than `0.59.3-nredd.3` and subagents newer than `0.22.0-nredd.8` must update together (`packages/subagents/README.md`), so the pin PR moves both `personal.json` pins in one change. "No source changes" applies only to this PR's own diff (versions and lockfile), not to what publishing `main` ships. Dev-tools and session-kit keep their exact `@nredd/pi-resource-sampler@0.2.0` dependency: they pin it exactly (`0.2.1` was unpublished when they were bumped, and is published now but not selected), and nothing verifies a dependency's provenance. The bump PR deliberately leaves `release/stacks/personal.json` and `release/stacks/runtime-locks.json` on the published selection, per [release verification](../README.md#frozen-release-verification).

Published: see the selection table under Combined stack selection.

## Wave-3 release plan

Planned versions, chosen by SemVer from `git log 1872f0cc..HEAD -- packages/<name>` (minor for added features or behavior, `-nredd.N` kept for the fork-suffixed package). Published from `8a97f8b7` (see the selection table under Combined stack selection) and pinned in `release/stacks/personal.json`.

- `@nredd/pi-computer-use` `0.6.2` -> `0.7.0`: `blocked_apps` fail-closed policy and locked-session refusal, outline store moved out of the session file, WSL2 diagnostics, scroll fixes
- `@nredd/pi-session-kit` `0.10.0` -> `0.11.0`: `monitor_start` `todo` link and `todos` on monitor events
- `@nredd/pi-subagents` `0.22.0-nredd.9` -> `0.22.0-nredd.10`: prebundled runtime in `dist/` and faster startup
- `@nredd/pi-todo` `2.14.0` -> `2.15.0`: monitor-linked todos reported as waiting on a monitor, unlinked monitors arm nothing
- `@nredd/pi-dev-tools` stays `0.8.0`: only `test/` changed since its tag and `files` ships `src`, `LICENSE` and `README.md`, so the published bytes are current

Core stays `v1.3.0-nredd.10`. `release/stacks/runtime-locks.json` is regenerated for the pin.

## Wave-4 release record

Versions chosen by SemVer from `git diff 8d7c2f14..HEAD -- packages/<name>` (#1701). Wave 1 (#1705, merged `d216c85f`) published `@nredd/pi-resource-sampler` `0.3.0`, `@nredd/pi-plan-mode` `0.59.3-nredd.6`, `@nredd/pi-preset` `0.7.0`, `@nredd/pi-subagents` `0.22.0-nredd.12` and `@nredd/pi-subscription-router` `0.8.0` (a minor bump: #1638 adds a persistent denial latch). Wave 2 (#1706) moved the exact sampler pin in `@nredd/pi-dev-tools` and `@nredd/pi-session-kit` to the published `0.3.0`, then releases `0.10.0` and `0.14.0`. `@nredd/pi-computer-use` stays `0.8.0` and `@nredd/pi-todo` stays `2.16.0`.

- Order: a package that pins another owned package exactly can only be released after that dependency is published, so the sampler goes first.
- Dispatch the frozen full `ci.yml` on the exact `main` SHA *before* pushing release tags. `publish.yml` `verify` refuses a tag without it.
- A single-commit PR squash-merges with its commit subject, not the PR title, so the subject plus ` (#N)` must stay within 72 characters. A merged tip commit over the limit fails `check-commits` in every later full dispatch, and only a newer valid commit above it recovers.
- The post-publish registry check can fail on npm CDN lag (attestation or tarball 404) after a successful publish. Wait, then rerun failed jobs; republication is skipped.

## Owned npm packages

`.github/workflows/publish.yml` is the only automated publish path for `@nredd/pi-computer-use`,
`@nredd/pi-dev-tools`, `@nredd/pi-plan-mode`, `@nredd/pi-session-kit`,
`@nredd/pi-subscription-router`, `@nredd/pi-subagents`, `@nredd/pi-todo`, `@nredd/pi-preset` and
`@nredd/pi-resource-sampler`.

`scripts/release_descriptors.py` is the publisher's data registry. Each entry supplies a package name,
repository-relative workspace, shell-free verify commands with a per-command timeout, packed-artifact
contract gates, and optional native-artifact glob requirements. The publisher rejects unknown tags, a workspace outside the checkout,
package/tag skew, or missing native files before it packs. Adding a package means adding its descriptor
and package contract, not another name-specific workflow or Python branch. `@nredd/pi-subagents`
uses `packages/subagents` and its native `npm run check` (Biome, TypeScript, Vitest and pinned-Bun
session tests). The `verify` stage then packs it once and runs the `stock` gate on those exact bytes:
the file allowlist (`files` in its `package.json` and `SUBAGENTS_CONTRACT.allowed` enumerate the same
set, checked by `test_subagents_pack_matches_contract`), its own `LICENSE`, the manifest audit with
declared allowances (runtime dependencies `croner` and `nanoid`, the fork's `>=1.1.0` peer floor), the
import audit, an install of the tarball plus those dependencies from the registry, and a stock Pi 1.9.0
run that must offer `Agent`, `get_subagent_result`, `steer_subagent` and `SubagentWorkflow`. The contract
sits outside `package_contracts.CONTRACTS` because `make check-package-contracts` installs offline and
never runs it, but CI's `contracts` job runs the same gate on every
non-docs PR as `make check-subagents-package-contract` (registry install plus a stock Pi run with one
faux `Agent` call). The package-native check and stock contract cover the imported source and packed tarball.
`@nredd/pi-todo` uses `packages/todo`, retains the imported package's MIT `LICENSE`, and runs its native
`npm run check` before the stock contract. Its descriptor's stock gate packs the selected bytes and calls the
real `todo` tool through stock Pi; its two declared runtime dependencies are installed from the registry and
its full lockfile closure is verified.

`@nredd/pi-computer-use` ships prebuilt helpers for macOS only. For Linux, `files` lists the locked crate source (`native/linux/bridge-rs`: `Cargo.toml`, `Cargo.lock`, `src/*.rs`) and `docs/content/docs/how-to-guides/linux.mdx`, built on opt-in by `setup-helper.mjs`; no `prebuilt/linux` ships, and no `prebuilt/windows` or Windows crate. It declares the two source-controlled per-architecture macOS helper payloads: `prebuilt/macos/arm64/bridge` and `prebuilt/macos/x64/bridge`. The committed macOS payloads remain historical development fixtures, not release inputs. For new releases, `publish.yml` selects `xcode-27` (hosted macOS arm64) for `@nredd/pi-computer-use@` tags and the release descriptor compiles both architectures from the exact tagged Swift sources in a disposable package copy. It deletes both imported payloads before invoking `build-native.mjs --platform darwin --arch all --no-sign`, refuses missing outputs, and requires the pack-once tarball's native bytes to equal those compiler outputs. The stock contract then checks those same bytes. This is source-to-binary trust through an attested workflow, NOT a bit-reproducibility claim. Its stock contract proves packing, auditing, standalone install, extension loading, and the platform-aware model-visible tool surface (exactly 13 on darwin, 11 elsewhere: `desktop_screenshot`/`desktop_input` register on darwin only) and that each packed `prebuilt/macos/{arm64,x64}/bridge` is a Mach-O of the right arch with mode 0755, while recording the `postinstall` (`setup-helper.mjs`, helper app install and codesign; the stock install uses `--ignore-scripts`) and native desktop behavior as `NOT RUN`: CI cannot supply an interactive desktop or Accessibility/Screen Recording TCC grants. `npm run check` runs the fork's portable suite, including macOS Swift pure checks and the packed-payload check; `npm run build:native` remains a separately invoked macOS build gate, and the live helper script remains opt-in.

Computer-use `0.6.0` was synced from upstream main `67e9e2f77643f84605b738a3198048a88e92190e`
and published in the batch above. Local builds/signing
stay in place. CI builds only loose payloads, not an upstream-signed app: `--no-sign` skips the
explicit codesign step (the Apple toolchain may emit an ad-hoc linker signature), and no signing
identity or private key enters CI. Existing setup constructs the app at its unchanged resolved path
and re-signs with the existing local keychain identity. CI compilation authorizes no installed helper
action, new signer/TCC identity, grant reset, registration or private-key export. Adopting upstream's
CI signer remains an owner decision because it changes TCC identity. Publication does not establish
desktop/TCC acceptance.

Publish `verify` gives each descriptor verify command 1200 seconds by default and 2600 seconds for
`@nredd/pi-computer-use`. In [run 47101258739](https://github.com/nredd/pi-harness/actions/runs/47101258739),
both attempts hit the 1200-second check limit; the rerun took 1295 seconds overall with setup
and install before failing. The [frozen candidate CI run](https://github.com/nredd/pi-harness/actions/runs/47092620342)
completed the macOS computer-use `check-ts` step in 1157 seconds within its 30-minute shard budget.
Vitest accounted for about 991 seconds there (505 Node, 32 async Node, 454 Bun); the publish logs
have no per-suite timings. The new ceiling is about twice the observed publish elapsed time to
allow for runner variance. Only the computer-use publish `verify`
job gets a 75-minute limit, leaving time for the still-separately-bounded native build and packed
contracts after the check. Other `verify` jobs retain 30 minutes. An install or check timeout stops
verification before packing.

Computer-use platform notes:

- `npm run check --workspace @nredd/pi-computer-use` runs the Swift/native suites only on macOS: Vitest reports `test/macos-native-pure.test.mjs` as skipped elsewhere, and `test/macos-helper-live.test.mjs` additionally needs `PI_COMPUTER_USE_LIVE=1` and skips cleanly otherwise (it starts, restarts and stops its own helper instance on the test home's socket). On Linux those two report skipped, not passed.
- The imported `packages/computer-use/.github/` (its own `ci.yml`, `npm-audit.yml`, `publish-npm.yml`, dependabot) is dormant: GitHub only reads the repository-root `.github`, so those files never run here. Publication goes through `publish.yml` above. The nested `package-lock.json` was removed; the root workspace lockfile owns resolution, as for `packages/subagents`. The nested locks in `packages/todo` and `packages/plan-mode` were removed too; the root lock governs.
- `scripts/setup-helper.mjs` still falls back to downloading from `injaneity/pi-computer-use` releases and uses the `com.injaneity.pi-computer-use` bundle id.
Patterns use `PurePosixPath.full_match`: `*` and `?` stay within one path segment, while `**` matches zero
or more segments. Requirements check both the source workspace and packed tarball.

1. Bump the package version and root lockfile in a reviewed PR, pass CI, and merge to `main`.
2. Select the merged `main` SHA whose package version equals the intended version. Create a signed tag:
   `git tag -s '@nredd/<pkg>@<v>' <main sha>` (e.g. `@nredd/pi-session-kit@0.3.1`).
3. Push only that tag: `git push origin '@nredd/<pkg>@<v>'`.
4. Watch the `Publish` workflow. It runs `verify -> attest -> publish -> release`, serially per tag with no
   cancellation. Never publish locally or rebuild an accepted tarball.
5. Promote the reviewed stack snapshot only after pi-harness CI's `stack` job is green for the candidate package set in `release/stacks/personal.json` and matching core Gitlink release. Promotion verifies each owned npm source's registry integrity, signature and SLSA provenance; an owner-bootstrapped package without provenance cannot be promoted.
   Adoption is the consumer (the consumer of a promoted stack, e.g. the machine owner's own setup) pinning the promoted `stack/<sha>`; activation is the consumer's own step. npm publication alone is not a promotion gate.

`verify` refuses unknown packages, tag/version skew, tags not at the checkout commit, commits outside
`origin/main`, and versions already present on npm. It installs with `npm ci --ignore-scripts`, runs
only the selected package's `npm run check` with pinned Bun, and packs once. Child commands run without
the integration venv `uv run` activated for the script (`VIRTUAL_ENV` and its `bin` on `PATH`), matching
CI's `owned` job. The stock package contract
consumes that tarball for each standalone plugin; preset runs `run_audit_gate` (tarball audit plus a
clean install) instead of a standalone contract. Existing tarballs enter the gates via `supplied` (CLI equivalent:
`--tarball DIRECTORY=PATH`); the candidate is never repacked.

The artifact contains the candidate `.tgz`, `SHA256SUMS`, `identity.json` (source commit, tag, SHA-256
and npm SHA-512 integrity), and `manifest.json` generated by `scripts/release_manifest.py` with contract
evidence. It is retained for 30 days. `publish` downloads it, asserts Node >=22.14.0 and npm >=11.5.1,
and cross-checks the bytes, checksum, manifest, source and tag before
`npm publish <tarball> --access public --tag latest`. The explicit `latest` tag permits fork versions
with SemVer prerelease suffixes; consumers pin exact versions, and each fork version is its line's latest.
Public OIDC publishing generates provenance automatically; no provenance flag or npm token is needed.
The job polls npm every 15 s for up to ten minutes for matching integrity and provenance visibility
(npm can take minutes to serve a new version; the first OIDC release, `@nredd/pi-session-kit@0.4.0`,
failed a one-minute poll and passed on a failed-jobs rerun that skipped re-publication), then:

- Install the exact `<name>@<version>` into a throwaway npm project with scripts and peer installation
  disabled. Require the selected package's exact lock entry to match the recorded version and SHA-512
  integrity; runtime dependencies are allowed.
- Copy only that installed subject and its exact lock entry into a second throwaway audit project.
  Fetch `https://registry.npmjs.org/-/npm/v1/attestations/<name>@<version>` before running the audit.
  Retry only HTTP 404 every 15 s, with a 15-minute nominal deadline measured from the start of metadata
  polling, including the install. If installation exhausts the deadline, no first request is made.
  A scheduled retry may start up to 1 s late for wake-up delay; each
  request retains its 30 s socket timeout. Polling never retries publication or changes the artifact.
  This is best effort, not a guaranteed fit in the 20-minute job: 600 s of metadata sleeps, a 300 s
  install, a 30 s attestation request and a 300 s audit total 1230 s before setup, publication, metadata
  requests and other work. Preparing the subject before polling overlaps install with propagation.
- Run `npm audit signatures` in that project. npm verifies registry signatures and Sigstore attestations for exactly
  one named subject, so aggregate verification counts from dependencies cannot satisfy the release. The
  audit may not mutate either subject-root manifest. No custom cryptography is implemented.
- Decode the fetched SLSA bundle's DSSE in-toto statement, not merely `dist.attestations` metadata.
  Require the package URL
  `pkg:npm/<name>@<version>` (including npm's percent-encoded scope form), the recorded tarball SHA-512
  digest, SLSA v1 predicate, workflow repository `https://github.com/nredd/pi-harness`, exact
  `refs/tags/<tag>` ref, and path `.github/workflows/publish.yml`. The resolved build source must also
  name the tagged commit recorded in `identity.json`.

Before npm publication, a separate `attest` job downloads the verified `.tgz` and creates GitHub
build provenance for those exact bytes. It has no checkout or package execution, only the pinned
download/attestation actions, `contents: read`, `id-token: write` and `attestations: write`. The
build/verify job has only `contents: read`, no OIDC token, signing credential or npm secret. The
publisher additionally requires `gh attestation verify` at `publish.yml`, the exact tag ref and source
SHA, denying self-hosted runners. It downloads the same artifact; it never compiles or repacks.
That step and `promote-stack.yml`'s two snapshot checks call `gh` directly, so they do NOT get
the init retry: the privileged jobs keep single allowlisted `gh` commands and a stdlib-only
`publish_gate`. A transient init failure there is a failed-jobs rerun; both workflows resume.
Attestations remain in GitHub's attestation service; the release `.tgz` is the attested subject.
`native-helper.yml` exercises the same build-and-pack staging path on matching pushes to `main` and on
manual dispatch, without tags, attestation write access, npm publication, setup, or a live desktop. Its macOS
job is skipped on `pull_request`, so a PR gets no hosted macOS staging run. A staging pass is compilation
and packed Mach-O evidence only, not TCC/AX/HID acceptance. Its `native-check` also requires each packed
helper to contain exactly one distinct compiled build identity, equal to the one `helper-build.mjs` computes from the
packed `package.json` and Swift sources, by scanning the binary bytes for that string literal. It then runs each
packed helper in isolation and requires its `diagnostics` reply to report that same `buildIdentity` and its own
`arch`: the binary is extracted to a private temporary directory and started in stdio mode (no `serve`) as the
leader of its own session (the whole group is killed on a timeout), with `HOME`, `TMPDIR` and `CFFIXED_USER_HOME` (which Foundation prefers
over `HOME`) in that directory, `PATH=/usr/bin:/bin` and nothing else, so it never binds the daemon socket, touches the installed
`pi-computer-use.app` or acts on the desktop. It answers one read-only request and must exit 0 on stdin EOF.
No answer within 30 s, an error reply, another identity or arch, a nonzero or signalled exit, or a helper the
host cannot execute fails closed.
Supported host: macOS only, detected by hardware (`sysctl hw.optional.arm64`), so an `x86_64` Python under Rosetta on
Apple silicon still counts as arm64. `arm64` runs on an Apple silicon host; `x64` runs on an Intel host or, on Apple
silicon, through `/usr/bin/arch -x86_64`, which needs Rosetta 2 (a missing Rosetta fails with a named error and
the `softwareupdate --install-rosetta` fix). An `arm64` helper on an Intel host, or any non-macOS host, fails
instead of skipping. Both checks run only where the helpers are compiled: `native-helper.yml`'s `build` job
(hosted `xcode-27`, macOS arm64) and the release `verify` job for
`@nredd/pi-computer-use` tags (`publish.yml`, `runs-on: xcode-27`, hosted macOS arm64). `verify` refuses a non-macOS host
before compiling (`build_native_workspace`) and other packages pack no macOS helper, so it never passes without
running them. Rosetta 2 is present on the hosted `xcode-27` image: `native-helper.yml` `build` on main (run
47010445975, image `xcode-27-arm64` `20261123.0387`) reported `arm64 runtime build` and `x64 runtime build` (the
latter through `/usr/bin/arch -x86_64`) with the expected identity. A future image without Rosetta shows up as the
named failure. The release `verify` job runs on the same label but has not itself run this check yet.
Fat binaries are rejected by the earlier
thin Mach-O check. Re-signing or repacking a binary with the same literal proves nothing about provenance.
The release `verify` stage runs the same Mach-O, packed-literal and runtime checks. Compilation and these
checks are staging evidence; live desktop acceptance was NOT RUN for this pipeline change. Run-specific evidence
belongs in the PR receipt.

Only after both cryptographic verification and source/subject binding pass can `release` create the
GitHub release with `gh release create <tag> --verify-tag` and attach those same four files.
The parser fixture is trimmed from the real public `vite@7.1.3` provenance bundle; it tests bindings,
not signature validity. npm performs signature verification against the live registry.

Bootstrap a new npm name before its first release:

- The owner publishes the exact pre-verified tarball using npm's owner-authenticated 2FA flow.
- Configure trusted publishing for `nredd/pi-harness`, `.github/workflows/publish.yml`, environment `npm`; require 2FA and disallow tokens.
- Push a later signed package tag to run a real OIDC publication and prove its provenance. The workflow
  publishes with the explicit `latest` dist-tag, including prerelease-shaped fork versions.

External configuration, already configured (not managed by this repository):

- Each owned npm package trusts repository `nredd/pi-harness`, workflow filename `publish.yml`,
  environment `npm`, with direct publishing allowed. Publishing access requires 2FA and disallows tokens;
  CI uses OIDC only. No npm secret or `NODE_AUTH_TOKEN` is configured.
- GitHub environment `npm` permits deployments only from tags matching `@nredd/*@*`.
- GitHub tag ruleset `npm release tags` makes `refs/tags/@nredd/**` admin-only.
- Only `attest` and `publish` get `id-token: write`; only `attest` gets `attestations: write`;
  only `release` gets `contents: write`.

Recovery:

- Publish succeeded, release job failed: rerun **failed jobs**, preserving the successful verify
  artifact. A release-only rerun does not publish. If GitHub already created a partial release, download
  the original artifact with `gh run download <run-id> --name npm-release-<run-id> --dir <artifact-dir>`,
  inspect its identity and the release, then attach missing files with `gh release upload <tag> <files>`.
  Do not overwrite different assets without investigating.
- npm accepted the upload but the publish step or registry verification failed: rerun **failed jobs**
  on the same run while the original artifact is retained. `publish-check` skips publishing with a
  notice if the version exists with matching integrity, then retries provenance verification. Different
  bytes fail immediately. Persistent missing provenance blocks the release; investigate npm/OIDC, do
  not unpublish, replace a tag, use a token, or try to republish that version.
- Rerunning **all jobs** deliberately fails verify once the version exists. Recovery must reuse the
  original artifact, not reproduce it. If it expired, recover the exact files from an existing GitHub
  release or escalate to the maintainer; do not manufacture a new artifact. Fix source/workflow bugs in
  a reviewed PR and cut a new version/tag when a new publication is needed.

## Fork removal cuts (#1715)

Owner direction: Pi is no longer forked; `forks/pi`, `.gitmodules` and every fork automation go. Cuts recorded here are approved by that direction unless noted. Production and test-only cuts are listed separately.

Production and automation cuts:

- Drop the Anthropic request-shaping extension from the personal stack; stock Pi's Anthropic OAuth login remains
- Delete `.github/workflows/forks.yml` and the `release-core` job in `ci.yml` (frozen-candidate core gate, `core (forks/pi)` check). Owner approved workflow edits for fork removal
- Delete `scripts/ci_fork_check.py` and `scripts/forks_apt.sh` (+ `scripts/ubuntu_apt.sh`, only sourced by it): the fork's check list mirror and its apt bootstrap
- Delete `scripts/ci_standalone.py` and `tests/integration/harness/standalone_diagnostics.py`: the Bun standalone build of the fork source, its reproducibility check and failure diagnostics
- Drop from the `stack` job in `ci.yml` the `forks/pi` submodule init, Gitlinked release fetch, Bun setup, standalone build and startup steps and both "Standalone D and E" runs. `PI_BIN` is now `node_modules/.bin/pi` (stock Pi 1.9.0). Required check names are unchanged. NOT RUN now: Bun standalone D/E
- Drop the `forks/pi` submodule init from the `owned` shards
- Remove `pi_release.release --gitlink` and `gitlink_tag` (core tag read from a `forks/pi` checkout); `--tag` and `--verify-root-overrides` stay
- Remove the `release-core / core (forks/pi)` job and the `Standalone D and E`, startup-diagnostics and `standalone-*` artifact requirements from `pi_release.release_gate`
- `pi_release.dev_bundle`: remove `build_core` and the Gitlink checks. The bundle packs exact stock `@earendil-works/pi-coding-agent`, `pi-tui`, `pi-agent-core` and `pi-ai` from npm (`npm pack <name>@<root override version>`); manifest schema stays 1 but `core_sha` now holds that stock version, not a commit. Owner approved; the fork no longer exists
- `pi_release.host_verify`: `INPUT_PATHS` drops `forks/pi`, `inputs_digest` no longer requires a Gitlink and `candidate_stage` no longer clones a core. Receipt `inputs:` digests differ from historical ones. Owner approved
- `pi_release.release`: remove `fetch_release`, `stage_package`, `assert_fork_markers`, `release_tarballs`, `prune_native`, `STAGED_PACKAGES`, `download_verified_asset`, the `--tag`/`--prefix` CLI and the fork URL branch of `verify_root_overrides` (now stock-only; fork URL overrides are refused). Owner approved. Bun standalone D/E stays removed (NOT RUN)
- `scripts/release_manifest.py`: remove `gitlinks()`, `submodule_urls()`, `indexed_gitlinks()` and `exact_tag()`; new manifests record `forks: []` (the field stays so historical manifests validate)
- Not removed, blocked on managed install/promotion (owner: untouched): `release_asset_url`, `release_package_urls`, `release_checksums`, `LEGACY_CHECKSUMS`, `verify_provenance*`, `validate_release_identity` and the `core` pin in `release/stacks/*.json`; `install.py`, `promotion.py`, `runtime_lock.py` and `upstream_predecessor.py` still consume them
- Drop `forks/pi` from the coverage semantics hash inputs and the temp-dir scan exclusion
- Drop `forks/` and `.gitmodules` from `scripts/ci_paths.py` stack-input classification and from the `scripts/native_lint.py` skip, and empty `unmeasured_trees` in `coverage/policy.json` (the `forks` tree, #693, no longer exists). No threshold or baseline changed

Test-only coverage cuts (tests of deleted code):

- `tests/integration/scenarios/test_auth_transport.py`: remove request shaping and native direct/routed OAuth, refresh, refusal and logout scenarios; stock OAuth transport is no longer covered by these scenarios
- `tests/integration/tests/test_runtime_selection.py` and `tests/integration/manifest.json`: remove the deleted auth scenarios' collection check and receipts
- `tests/integration/tests/test_auth_readiness.py`: remove extension billing-version helper tests; retain loopback readiness tests
- `tests/integration/scenarios/test_extension_coverage.py` and `tests/integration/tests/test_stack.py`: remove the extension command and source expectations
- `scripts/tests/test_ci_fork_check.py` (6 tests) and `scripts/tests/fixtures/fork-check.bash.txt`
- `scripts/tests/test_forks_apt.py` (4 tests)
- `scripts/tests/test_ci_standalone.py` (4 tests)
- `tests/integration/tests/test_standalone_diagnostics.py` (41 tests)
- `scripts/tests/test_ci_guest_matrix.py`: `test_dispatched_core_gates_never_cancel_each_other`, `test_forks_callee_contract`, `test_local_cells_own_standalone_local` (4 params), `test_standalone_uploads_cannot_collide_between_stack_cells`; the standalone and `release-core` assertions in `test_all_original_cases_and_new_applicable_gates_share_the_boundary`
- `tests/integration/tests/test_release.py`: `test_exact_gitlink_tag_or_clear_failure`, `test_gitlink_tag_scrubs_hostile_environment`, `test_gitlink_tag_ignores_decoy_git_dir_and_home`; the `--gitlink` case of the CLI test; the `gitlink` boundary in `test_installer_diagnostics.py`
- `tests/integration/tests/test_release_gate.py`: `test_fork_check_step_invokes_drift_guard_in_core_directory` and the `release-core` job assertions
- `tests/integration/tests/test_stack.py`: the committed-Gitlink assertion in `test_shipped_stack_is_semantically_valid_and_matches_the_core_baseline`
- `scripts/tests/test_ci_paths.py`: the `gitlink` case of `test_input_flags_fail_closed` and of the cell-plan test, plus the `forks/pi`, `forks/pi/README.md` and `.gitmodules` path entries
- `scripts/tests/test_coverage_policy_pins.py`: the `forks.yml` pin and the `unmeasured_trees == [forks]` assertion (now `[]`)
- `tests/integration/tests/test_stack.py::test_archived_fork_check_script_digest` and its deleted `fork-check-a40a2ced6d919edb46b7b640ddc21f095efb6ef9.txt` fixture: digest verification for the retired fork check script
- `tests/integration/scenarios/candidate/test_core_compaction.py`, `tests/integration/probes/compaction-children.test.ts` and `vitest.compaction.config.ts` (child compaction on the built `packages/subagents`; no CI job selected it after `forks.yml` was removed), plus their `tsconfig.probes.json`, `coverage-configs.test.ts` and `coverage/policy.json` (`probes-compaction`) references. Owner approved the test-only cut; stock child compaction is now untested here
- `tests/integration/tests/test_release.py`: `test_fetch_aborts_when_provenance_cannot_verify`, `test_legacy_fetch_enforces_checksum_without_provenance`, `test_prune_matches_formula_platform_spellings`, `test_fetch_stages_all_fork_packages_over_registry_copies`, `test_fetch_fails_when_a_stage_is_skipped`, `test_fetch_fails_when_a_release_asset_lacks_its_marker`, `test_fetch_legacy_tags_stage_present_assets_without_markers`, `test_fetch_refuses_bad_tag_or_reused_prefix_before_network`, `test_new_release_must_publish_every_consumed_asset`, `test_legacy_fetch_verifies_exactly_the_recorded_assets`, `test_legacy_fetch_rejects_a_wrong_asset`, `test_fetch_release_binds_bytes_to_explicit_checksums`, `test_release_tarballs_names_installed_asset_first`, `test_fetch_release_requires_the_selected_npm`, `test_cli_verifies_root_overrides_or_fetches_the_selected_tag`, `test_staged_packages_are_release_packages`, plus helpers `package_tarball`, `run_fetch`, `new_release`, `write_root`; the `npm` stage of the subprocess-timeout test and the `asset` caller of the shared fetch diagnostics test were retargeted at `verify_provenance` and `fetch_bytes`
- `tests/integration/tests/test_release.py` fork URL root override gate: `test_root_override_gate_passes_all_four_with_exact_provenance`, `..._rejects_resolved_url_mismatch_before_any_download`, `..._rejects_missing_or_weak_lock_metadata`, `..._rejects_sha512_mismatch_with_matching_sha256`, `..._rejects_altered_tarball_bytes`, `..._rejects_altered_legacy_bytes`, `..._fails_on_provenance_failure_or_missing_gh`, `..._requires_every_core_asset_in_sha256sums`, `..._rejects_unexpected_override_shapes`
- `tests/integration/tests/test_install.py` and `test_installer_diagnostics.py`: the `npm` child-redaction case and the `npm-core` failure boundary (both drove `fetch_release`)
- `tests/integration/tests/test_host_verify.py`: `test_inputs_digest_requires_the_core_gitlink` and the nested-core cases of the source/candidate stage test
- `tests/integration/tests/test_dev_bundle.py`: the `gitlink`, `mismatch` and `dirty` fail-closed cases (replaced by a `pin` case) and the Gitlink `core_sha` check
- `scripts/tests/test_release_manifest.py`: `test_moved_submodule_records_the_indexed_gitlink`, `test_repository_without_gitmodules_has_no_forks`, `test_untagged_fork_commit_records_no_tag`, `test_malformed_gitmodules_are_refused`, `test_inconsistent_git_output_is_refused`
- `scripts/tests/test_stock_scenarios.py::test_assistant_event_includes_optional_error`: fixture-builder string-copy assertion
- `tests/integration/scenarios/test_startup.py`: the `fatal` parametrization (`ExtensionStartupError`, absent from stock Pi 1.9.0, with the fork-only strict startup-error feature); `test_fatal_startup_modes` is renamed `test_startup_failure_modes` and keeps the ordinary-error cases, which pass on stock. Owner approved the test-only cut
- Fixture lines for the excluded `forks/pi/tests/fork.test.ts` in `scripts/tests/check-test-tempdirs.test.mjs` and `scripts/tests/check-test-matchers.test.ts`
