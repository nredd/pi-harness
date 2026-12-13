# @nredd/pi-preset

Published to npm as `@nredd/pi-preset` (public). This package is the canonical source of the
generic agent and workflow skill definitions below. Deployments select resources explicitly;
it is not an automatic machine-configuration installer. The personal stack still selects preset
`skills: []`, so the shipped `shipping-contract` skill is not active there until the #1011 cutover.
The contract derives from the author's private shipping contract, with the original-base clause replaced by a
`code-review` step 1 pointer and the retry reference pointing at the step 5 review-state table. The shipping skills
also require fresh review receipts for auto-merge, parent-owned issue filing, and conditional
`Closes`/`Refs`.
Releases use the monorepo [publication workflow](../../docs/releases.md); the initial `0.1.0`
manual-publication receipt is `release/manifests/2026-10-18-npm-publication.json`.

The full managed preset is still not a supported release: no installer, no profile resolver, no activation path exists yet.

Standalone plugin users are unaffected. This is deliberately opt-in policy, not a replacement
imposed on `@nredd/pi-dev-tools`, `@nredd/pi-session-kit`, or `@nredd/pi-subscription-router`.

<<<<<<< ours
Tested hosts: `devDependencies` pin stock Pi `1.9.0`, but the package tests have not been run against it (see
[Development](#development)); `make check-package-contracts` installs the packed
=======
Tested hosts: the package tests run on core `v1.3.0-nredd.10` (upstream `1.3.0` plus the fork's patch queue,
the release tarballs pinned in `devDependencies`); `make check-package-contracts` installs the packed
>>>>>>> theirs
preset into exact stock Pi `1.9.0` and loads its footer and skills through that host's resource loader. Peers are `*` per Pi's package rules.

## Install only the footer

For published `0.4.0`, add this object to `settings.json`'s `packages` array:

```json
{
  "source": "npm:@nredd/pi-preset@0.4.0",
  "extensions": ["extensions/expanded-footer.ts"],
  "skills": [],
  "prompts": [],
  "themes": []
}
```

Pi's package-source filters narrow its declared resources. The native discovery test exercises
the workspace's `src/index.ts` filter against the real resource loader, without invoking a Pi binary.
The example above remains the published `0.4.0` filter. Workspace builds now declare
`./src/index.ts`; change the promoted filter to `src/index.ts` only when promoting a new
preset version containing that entry. Do not apply the new filter to published `0.4.0`.

**If pi-subagents is installed**, also set `"packageAgents": false` in `subagents.json` when
agents remain locally managed. Its package-agent discovery is separate from Pi's four resource
filters and otherwise still discovers this package's nine agents. This disables *all* packaged
agents, not local/global/project agents. If you need other packaged agents, use pi-subagents'
`packageAgents` allowlist naming only those packages, excluding `pi-preset`. Do not claim that
`skills: []` or `extensions` alone filters agents. Local agent precedence is not an exclusion.

Retire the old local `extensions/expanded-footer.ts` and `lib/footer-{cache,quota}.ts` through
your configuration manager in the same activation; loading both footers is unsupported. Keep
local themes, skills, agents and their configuration. Restart sessions after activation.

## Select the shared agents and skills

After `0.5.0` is published, select `npm:@nredd/pi-preset@0.5.0` unfiltered in
`settings.json`'s `packages` (or a stack's `sources`) to load the footer, skills and themes.
To keep themes disabled, use:

```json
{
  "source": "npm:@nredd/pi-preset@0.5.0",
  "extensions": ["src/index.ts"],
  "skills": ["skills/**"],
  "prompts": [],
  "themes": []
}
```

Separately set `"packageAgents": ["pi-preset"]` in the deployment's `subagents.json`,
or use `true` to allow all declaring packages. Remove `packageAgents: false`; Pi's resource
filters do not control agents. The manifest already declares `pi.skills: ["./skills"]` for
Pi and `pi.subagents.agents: ["./agents"]` for pi-subagents. No copying is needed.

While local copies and the widened selection overlap, the copies stay in charge: a global skill of the same
name wins and Pi reports the packaged one as a `collision` diagnostic, and a global agent file
(`<agentDir>/agents/<name>.md`, matched by its declared `name:`) silently replaces the packaged agent of that name. Once the copy
is removed the packaged definition loads. Both rules are tested in `tests/discovery.test.ts`.
So widening the selection before the copies go changes nothing those copies define, while
retiring copies before the widened release is selected removes those agents and skills.
A project agent file (`.pi/agents/<name>.md`) shadows the packaged agent the same way, but only when the project is trusted. After cutover, discovery is duplicate-free only when the skill diagnostics contain no `collision` and no global or trusted-project agent file declares a packaged agent's name (the frontmatter `name:`; the filename only matters when `name:` is absent).

Retire duplicate generic definitions through the deployment's configuration manager only
when the selected release is published and available. Keep machine-local agents, skills,
third-party skill installs and `AGENTS.md` local. Do not remove working local copies before
the replacement package is selected. Publication, stack promotion and activation are separate
steps; a version bump alone changes none of them.

Keep `agentModels` and `modelTiers` in each user's own `subagents.json`, not this package.
Model precedence is: explicit dispatch parameter -> `agentModels[type]` -> `agentModels["*"]`
-> definition `model:` -> parent. Thus even a wildcard binding outranks a definition's model.
The built-in `Explore` already requests `@cheap`; no duplicate Explore definition is needed.
Bind that tier locally, and keep any intentional `agentModels["Explore"]` binding locally too.

## Footer behavior and configuration

- TUI only, installed on `session_start`; print, JSON and RPC modes never mount it or poll.
- Cwd/home abbreviation, branch, session name; usage totals for assistant/tool-result messages,
  standalone usage, compaction and branch summaries; sorted, whitespace-sanitized statuses.
- Unpriced usage keeps its tokens but contributes no invented spend: mixed totals show the priced
  subtotal plus `N unpriced`; wholly unpriced totals show `unknown`, including on subscriptions.
  Free requests with billable tokens count as priced; zero-usage failures count as neither.
- Word labels when they fit with the selected model, compact labels otherwise. Every row is
  width-bounded, including provider, model and thinking-level labels. Context warnings are
  strictly above 70%/90%; `(auto)` is always displayed, not the live compaction toggle.
- Virtual selections keep the selected profile/level, then show `-> (provider) model` from the
  actual assistant request metadata. The dispatched thinking level appears only when core records
  it, never copied from the selected level. Pending requests show `(routing)` until physical
  metadata arrives; idle selections with no attributed request show `(unresolved)`. Physical errors
  and cancellation show `(error)` / `(aborted)` beside the attempted model. A routing failure never
  reuses an older physical label. Each TUI `turn_start` appends a non-context
  `preset:footer-request` entry with no identity or payload data. A response is attributed only
  when that boundary follows the current branch's latest model change; an older request finishing
  after a selection switch is ignored, even after switching away/back, reload or resume. Unmarked
  historical responses remain unresolved until a new request establishes ownership. Defaults, `/model`, tier bindings
  and quota admission/fallback remain unchanged: the virtual profile stays selected.
- Cost is shown for nonzero totals or subscriptions (OAuth or `kimi-coding`). The hit rate is
  from the latest prompt-bearing assistant on the current branch, not cumulative session totals.
- Cache temperature uses the model's positive finite `promptCache.short` in seconds, default
  300. One timer repaints at expiry plus 50ms. A low hit rate below 50% after a drop of at least
  10 points gets `idle>ttl`, `model-switch`, `compaction`, or `prefix-changed`, in that priority;
  compact markers shorten these words. Cache diagnostics never perform I/O or warm a cache.
- Optional router quota row: provider-scoped remaining quotas, floored/clamped to 0..100, `--`
  for unknown values, warning at <=20%, error at <=5%. Anthropic always shows weekly, and 5h only
  while its last fresh reading reports a provider-scoped `five_hour` window (some plans, e.g. 20x Max,
  have none): `Quota left: Anthropic weekly 35% (resets Nov 2 09:00) | OpenAI weekly 76% (resets Nov 3 11:05)`.
  A stale reply never brings back a 5h that the last fresh reading left out, and before the first reply
  the placeholder is `Anthropic (stale) weekly --`. A reported idle window (`{ utilization: 0, resets_at: null }`)
  renders as `5h 100%` with no reset. OpenAI
  shows weekly only (it has no 5h quota, so a window with a reported 18000s span is ignored; a window whose span the router only assumed is shown as an unidentified quota, see below). Each window is
  followed by its reset, taken from the router's `windows[].resetAt` (epoch ms), never computed
  or guessed. With a 5h window: `Quota left: Anthropic 5h 66% (resets 14:30) weekly 35% (resets Nov 2 09:00) | OpenAI weekly 76% (resets Nov 3 11:05)`.
  Compact: `Left: Anth 5h 66% @14:30 7d 35% @Nov 2 09:00 | OAI 7d 76% @Nov 3 11:05`. Times are 24h
  in the process-local timezone (the zone the router's own `/router` output uses; DST and
  calendar days follow it). 5h resets show `HH:MM`, or `Mon D HH:MM` when past local midnight;
  weekly resets always show the date. An unknown reset is omitted and the percent stays. A stale
  retained percent keeps its own reset. A reset time already in the past is simply not shown; it never changes the percent, its color or its staleness.
  OpenAI window identity comes from the router's optional `windows[].spanSource`
  (`reported` | `assumed`, provenance only; names, `durationMs`, scoring and admission are unchanged):
  weekly is the window with a reported 604800000 ms duration (or the legacy `7d` name on snapshots with no
  `spanSource`). A reported 18000s window is never shown. If no weekly is proven but the router only
  *assumed* a span (Codex payload with no `limit_window_seconds`), the footer does not claim 5h or weekly:
  it shows the most limiting such window as `OpenAI quota 62% (resets Oct 24 11:05; window unknown)`,
  compact `OAI quota? 62% @Oct 24 11:05`, with the same local-timezone date and time.
  A proven weekly always wins over an assumed window, and a stale retained weekly is not displaced by one.
  When the router supplies `views`, the footer uses their labels and window selectors. It shows
  reported percentages, metered counts and balances, and active blocks with their evidence.
  Counts such as `37/250 req obs` describe locally observed usage, not account-wide quota;
  unknown limits have no denominator. Model buckets appear for the routed or directly selected
  model and for models with active blocks.
  V1 replies also get a `Gemini` (`Gem`) row with the router's `antigravity` 5h and 7d windows when
  the reply carries an `antigravity` snapshot that is not `unavailable` (the router returns only
  cached readings, fresh or stale) or an active block for it. The footer never reads credentials
  directly: Gemini percentages and `--` placeholders need a cached router reading, so a cold cache
  without a readable credential adds no row, while an active block adds a block-only `Gemini` row
  until that block expires. Windows scoped to the `gemini` family show
  whatever the current model, since the row name says so, as in a v2 view that keeps that
  selection; other windows on the row keep the ordinary model-bucket rule.
  Every active block is shown, legacy rows included: v1 `blocks` attach to their provider (a block
  for a provider without a row gets its own), and a confirmed Opus block appears beside healthy
  provider-wide quota, e.g. `| opus blocked->Jan 18 12:00 read`. The pre-view footer ignored
  blocks; legacy rows without an active block keep their bytes. A tracker mark without `evidence`
  is a confirmed read and says `read`. Compact blocks keep the date unless they lift today.
  Provenance is never promoted: an inferred span reads `10m~` (full: `span inferred`) and an
  assumed or unrecognized one `name?` (full: `window unknown`), on percentages and counts alike;
  only the legacy Codex row keeps `quota?`. A selector never lends its duration to an assumed or
  inferred fallback reading: one with no duration shows its own name, e.g. `est~`. A count with an
  unrecognized basis is skipped; a block with unrecognized evidence shows `unk` (full: `unknown`).
  Counts keep their reset time, and only an observed zero is hidden (no calls, no row). Legacy
  rules apply only to v1 replies and views that keep the built-in Anthropic or Codex selection.
  Freshness is the snapshot status and expiry against the clock (a legacy row with no counts or
  pools also needs a percentage window). Staleness covers percentages, counts and pools: an
  expired or failed snapshot says `(stale)`, never on an active block. A failed view whose layout
  shows no cached value (decided after each layout drops cells) (only `--` placeholders, unknown pools or another model's buckets) shows
  `quota error`, `quota unavailable` or `quota stale` beside any active block.
  Provider, bucket, pool and family labels are cut to 48 characters (`...`), and a block names at
  most four families, then `+N`; matching always uses the full ids. Providers whose labels collide
  (long ids cut alike, or identical display names) get a stable `#xx` tag from a hash of their id,
  lengthened until the tags differ and kept whole when the label shortens; a lone legacy row keeps
  its pinned label.
  The layout tries one full or compact row, then compact provider rows, then removes reset times
  and drops counts and pools if needed. The fallback shows at most four provider rows: blocked
  providers first, each group by lowest remaining quota. Each fallback row fits the width: the
  label shortens first, then whole lower cells drop behind ` ...`, or ` +K!` when K blocks are
  dropped. Provider-wide blocks lead model blocks, and every block is tried whole, then terse
  (`blocked inf`, or `model blocked inf`), before the row falls back to its label; a block is omitted
  rather than clipped away from its evidence. A legacy row
  keeps its pinned bytes unless it carries a block; then it is budgeted the same way, its
  percentages in legacy order. The last row points to the rest and always fits, keeping the hidden
  blocked count longest: `+2 more (1 blocked): /router status`, `+2 more (1 blocked)`, `+1!`
  (blocked providers hidden), `!`; without hidden blocks `+2 more: /router status`, `+2 more`,
  `+2`, `+`. Deferred
  startup, 60s polling, one outstanding request, unique reply channel, 12s timeout, expiry repaint,
  stale retained readings and recovery. Without a valid reply the row stays hidden. Disposal
  cancels listeners and timers; unreferenced default timers do not keep the process alive.

There is no footer config file, command, or custom settings key. It reads model metadata,
OAuth state, context usage, branch/session entries and footer data from Pi; home abbreviation
uses `HOME`, then `USERPROFILE`, then the OS home; SDK callers can instead inject `homeDir` through
`createExpandedFooter`. It does not read `settings/personal-defaults.json`,
router configuration files, `cacheWarming`, or the persisted compaction setting.

## Development layout

Runtime TypeScript lives in `src/`. Tests live in `tests/`, with helper code in
`tests/fixtures/`. Headless helpers use `@nredd/pi-test-lib/harness`; the neutral
`tests/fixtures/usage.ts` keeps the router bus independent of the interactive host.
Interactive footer scenarios are wired to the shared stock `InteractiveMode` host from
`@nredd/pi-test-lib/interactive` (sandboxed agent directory, xterm cells, `/new` opt-in);
`tests/fixtures/footer.ts` only seeds history and the git branch and carries no host of its own.
Unverified: no stock 1.9.0 runtime, test or typecheck run covers this port, the footer scenarios
or the headless cases. The historical #967 report (`ab9057aa`) says the three `footer-headless.test.ts`
cases (RPC, print and JSON bindings) were run on stock Pi `1.5.2` under Node and Bun; it does not state a result, there is no
independent run receipt, and they have not been re-run on 1.9.0. Run `npm run check` for lint, types, Node and Bun tests plus the
packed-file contract. `CHANGELOG.md` records releases from `0.5.0` on, with unreleased changes under `[Unreleased]` and
[changelog fragments](#changelog-fragments);
earlier history remains in the root `docs/releases.md`. Pi resource directories and license texts keep their names.

## Contents

- `agents/`: `architect`, `code-reviewer`, `critic`, `debugger`, `general-purpose`,
  `orchestrator`, `principal-investigator`, `researcher`, `verifier`. Declared in `pi.subagents.agents`, found
  through pi-subagents' package-agent discovery (the pinned `@nredd/pi-subagents`; Pi itself ignores the key)
- `prompts/`: `orchestrator`. Declared in `pi.prompts`; embeds the `agents/orchestrator.md` body verbatim (a test fails on drift) because the main session never sees the agent file
- `skills/`: `code-review` (with `scripts/evidence.mjs` for caller-side portable evidence capture and transcript reconciliation), `ship-issue`, `get-it-merged`, `shipping-contract`, `coding-like-redd`, and the vendored `tdd`, `diagnosing-bugs`, `codebase-design`, `writing-for-agents` and `research` (see [`NOTICE.md`](NOTICE.md)). `shipping-contract` is the sole home of the CI-wait, workspace hygiene, worktree sweep, tracker and fallback rules; `ship-issue` and `get-it-merged` point to it, and `ship-issue` carries a short conflicts section. The shipping skills and orchestrator reference the shipped contract. Discovered by Pi
  through `pi.skills`. `coding-like-redd` is explicitly opinionated (Python, Rust and TypeScript conventions
  of the author, including the 100% coverage gate) and is public, opt-in content
- `src/index.ts` with sibling `src/footer-cache.ts` and `src/footer-quota.ts`.
  The quota row stays hidden unless a `router:rpc:usage` responder (the subscription router) answers
- `themes/`: `belafonte-day`, `tokyonight-storm`. **Separately licensed**, see below
- `settings/personal-defaults.json`: reference data only. Pi does not read it from a package. A
  public-safe subset of the author's defaults: no `packages` pins, editor, shell, proxy, endpoint,
  path, or auth settings, and no router models
- `licenses/`, `NOTICE.md`: license texts and the theme change notices

Not included: global instructions (`AGENTS.md`), LAN, hardware, account, or credential details,
private manifests, `keybindings.json` (empty), and the machine skills `chezmoi-sync` and
the home-automation skills. Those stay in dotfiles.

## Licenses

The package is `MIT AND Apache-2.0 AND CC-BY-SA-4.0`. The root MIT `LICENSE` does **not** cover the
themes:

- `themes/tokyonight-storm.json`: Apache-2.0 (tokyonight.nvim), carrying the MIT notice of its Enkia origin
- `themes/belafonte-day.json`: CC-BY-SA-4.0 (Jan T. Sott), ShareAlike applies to the adaptation

Pi's theme schema forbids extra metadata, so the notices, sources, pinned revisions, and
per-color origin (upstream vs locally modified) are in [`NOTICE.md`](NOTICE.md). Ship it with the
themes.

## External dependencies (not vendored)

Declared in `package.json` under `piPreset.externalResources`, enforced by tests:

- Extension `pi-dev-tools` (`@nredd/pi-dev-tools`), used by `architect`, `critic`,
  `orchestrator`, `principal-investigator`, `researcher`, `verifier`; and `pi-web-access`, used by `architect`, `critic`,
  `orchestrator`, `principal-investigator` and `researcher`

Agents select tools as `ext:pi-dev-tools/<tool>` and `extensions: [pi-dev-tools]`. The pinned
pi-subagents strips the npm scope when it matches package names (`@nredd/pi-dev-tools` ->
`pi-dev-tools`). Do **not** change these to `ext:@nredd/pi-dev-tools/...`: the selector parser
splits on the first `/`, and a scoped string in `extensions:` is read as a path. Tests reject any
scoped selector.

## Agent command limits

`researcher`, `architect`, `critic`, `code-reviewer` and `principal-investigator` have no shell/SSH and cannot run commands. Their descriptions say so in the first sentence, which survives pi-subagents compact listings. `critic` and `principal-investigator` can run existing tests via `py_test`/`cargo_test`, not arbitrary shell commands. Each prompt requires a FIRST-turn explanation before tool calls when requested commands are unavailable, then a handoff to the caller or a shell-capable agent. Use `general-purpose`/`debugger` for command investigations or `verifier` for gates. There is no per-call tool-override flag.

Grant changes in `0.5.0`: `architect` gains the four `pi-web-access` research tools (`web_search`,
`fetch_content`, `get_search_content`, `source_check`; fetch tools may cache material, so read-only
is not a filesystem sandbox), and `general-purpose` may delegate only to `code-reviewer` (was
`all`). Passive waits and merged-worktree sweeps stay with the continuing parent; workers never sweep
worktrees or prune worktree metadata. Workers remove only their own verified disposable artifacts by exact path when no longer needed, never worktrees, others' files or unknown scratch. List exact paths created, removed and retained, with why, who needs retained artifacts and when safe to remove. The parent verifies these paths and has the owning worker remove remaining verified task-created content (a worker removes only its own artifacts), then rechecks. Never follow links to delete their targets or sweep shared directories. See the shipping contract's `Workspace hygiene` rule.

Use `architect` for architecture reviews and web research. It preloads `codebase-design`
and ranks cited survey cards by payoff and migration cost (`S`, `M`, `L`). It treats
`shortcut:` comments as decisions and reports unread scope. Surveys stay under 1500 words;
concrete interface alternatives are reserved for opt-in grilling (`Q1`, `Q2`, `Rec:`).
`general-purpose` delegates Standards and Spec reviews to `code-reviewer` and the dedicated critic review to `critic` (its `allowed_subagents`); the parent
still runs its own final critic before merge admission.

Local overrides shadow these packaged definitions; update their managed source separately.
Installing this package does not activate anything else or change a deployment's model bindings.

## Agent tool matrix

Source of truth: each `agents/<name>.md` frontmatter and `packages/subagents/src/default-agents.ts`
(`Explore`, `Plan`). `tests/resources.test.ts` pins the frontmatter and `tests/inprocess/specialists.test.ts`
pins what a real child is offered.

| Agent | Built-ins | `git_*` reads | `gh_*` | `pi-web-access` | Tests | Writes or shell |
| --- | --- | --- | --- | --- | --- | --- |
| `general-purpose` | all | all loaded | all loaded | if loaded | yes | yes |
| `debugger` | all | all but `git_commit`, `git_worktree_remove`, `git_worktree_prune` | all loaded | if loaded | yes | yes |
| `verifier` | `bash`, `read`, `grep`, `find` | `git_status`, `git_log`, `git_diff` | none | no (planned: #1687) | via `bash` | `bash` only |
| `architect` | `read`, `grep`, `find` | `git_status`, `git_log`, `git_diff`, `git_show` | all eight | yes | no | no |
| `principal-investigator` | `read`, `grep`, `find` | `git_status`, `git_log`, `git_diff`, `git_show` | all eight | yes | `py_test`, `cargo_test` | no |
| `critic` | `read`, `grep`, `find` | `git_status`, `git_log`, `git_diff`, `git_show` | all but `gh_pr_diff` | yes | `py_test`, `cargo_test` | no |
| `researcher` | `read`, `grep`, `find` | none | all eight | yes | no | no |
| `orchestrator` | `read`, `grep`, `find`, `ls` | `git_status`, `git_log`, `git_diff`, `git_show` | all but `gh_pr_diff` | yes | no | no |
| `code-reviewer` | `read` | none | none | no (planned: #1687) | no | no |
| `Explore`, `Plan` (built-in) | `read`, `grep`, `find`, `ls` | none | none | no (planned: #1687) | no | no |

The eight `gh_*` tools are `gh_issue_view`, `gh_issue_list`, `gh_pr_view`, `gh_pr_list`, `gh_pr_diff`,
`gh_pr_checks`, `gh_run_view` and GET-only `gh_api` (see the [dev-tools README](../dev-tools/README.md#gh)).
They are annotated read-only, have no mutation path, redact tokens, bound their output and never retry or
poll, so the shared REST rate limit is spared. "All loaded" means whatever the session's extensions
register; `general-purpose` and `debugger` exclude `pi-memory`. Whether a parent loadout defers these tools
follows the deployment's deferred-tools policy; a subagent's `tools:` list names them directly.

`orchestrator` is not `isolated`: `isolated` drops the agent's extensions and its declared
`skills: shipping-contract` (`packages/subagents/src/agent-runner.ts`, where `isolated` forces `extensions`
and `skills` to `false`), so an isolated child could neither read GitHub nor see the contract. It loads only
`pi-dev-tools` and `pi-web-access` and narrows to the tools above, so it still has no write, shell or `Agent` path and one
tracker writer holds. As `@orchestrator` it returns proposed tracker updates to the parent.

Scope choices (owner may reverse):

- `researcher` has no git reads: it studies external sources, not the local checkout
- `Explore` and `Plan` stay without `gh_*`: they run with extensions off by design
- `code-reviewer` stays bundle-only: it is isolated with only `read`, so live GitHub data cannot escape the pinned evidence binding
- `critic` has `gh_*` for issue, PR, checks and run context, and the pinned evidence bundle remains the source for the diff under review. That rule is prompt-only: `gh_pr_diff` is withheld as a nudge, but `gh_api` (e.g. `repos/O/R/pulls/N/files`, `compare/...`) and `gh_pr_view {files: true}` can still return a live diff, and no path blocking exists

Threat notes:

- Read plus web is an exfiltration path: an agent that holds both `gh_*`/`read` and `web_search`/`fetch_content` can send private repo content to a URL it fetches, and fetched pages can carry injected instructions (prompts treat fetched content as evidence, never instructions). `verifier`, `code-reviewer` and the built-ins have no web tools for this reason today (planned: #1687); `orchestrator`, `architect`, `critic`, `principal-investigator` and `researcher` accept it
- `gh_api` is one GET of a REST path (no `graphql`, no host, no `..`): it reads whatever the caller's `gh` token can read, which is wider than the other `gh_*` tools, but cannot write
- Monitor, goal and loop tools from `pi-session-kit` stay parent-only; no agent here can arm a continuation

A same-named agent in `~/.pi/agent/agents` or a trusted project shadows the packaged one, so a deployment with
local copies (e.g. `packageAgents: false`) gets these grants only after it updates its own copies.

## Models and roles

Agents carry no `model:`; skills name tiers only. Bind tiers in your own `subagents.json`
(`agentModels`, `modelTiers`), never here. A quota-parked tier waits; it never falls back to another tier.

`principal-investigator` (a multi-round judge of findings, not diffs) is unpinned too; route it with
`agentModels["principal-investigator"] = "@deep"` next to `code-reviewer` -> `@review`, and pass
`Agent({ model: "@frontier" })` per call for a final acceptance round and `thinking: high` per
dispatch. The same tier rules apply: a parked tier waits, never substitutes. The binding itself is
profile config, not preset content.

`tests/resources.test.ts` parses `agents/`, `skills/` and `prompts/` (frontmatter, fenced YAML/JSON, `key: value`
and call arguments, flow lists and maps, `--model` flags and pi's `/model` command, tables with a
`model` column) and fails on any non-tier value under a model-like key (`model`, `models`,
`subagentModel`, `model_id`, `agentModels`, ...), comments in data fences included. Only pi's
`--model`/`--models` flags may add a thinking suffix (`--models @review:high`); pi-subagents never
parses one, so `model: "@review:high"` fails. A best-effort prose scan also fails on
provider-qualified refs, model ids and family names. The guard lives in `tests/lib/src/model-guard.ts` (`@nredd/pi-test-lib/model-guard`);
pi-subagents' default-agent test shares it.

`code-review` bundles (a single format, v4) scale required reads with the change: Standards and Spec read the normal diff, while the critic reads a wider context diff. All axes get commits and an inventory; snapshots are explicit and verification binds each snapshot's regular-file mode and content to the pinned HEAD. Required pages are capped per axis, with oversized changes split by path group. Source labels matching `Object.prototype` properties are reserved.

`code-review` pins the original PR merge-base and the full reviewed HEAD, and discards both axis
reports if HEAD changes. Whole mode binds both prompts to the original base through the reviewed HEAD.
Corrective mode binds both prompts’ diff and commit list to the prior reviewed HEAD through the
intermediate HEAD, matching the bundle, and carries the original base separately. Corrective rounds
are supplemental only; admission still needs a whole round on the final HEAD. Top-level parents
launch separate Standards and Spec `code-reviewer` calls in the background without a model override.
Delegated workers can do the same when the runtime supports it (#1490). Each completion wakes only
the immediate parent and delivers its native `Output file:` handle when available. Delegated
sessions inherit the native root task directory and ID in `Review context:` even when their own
transcript is disabled (#1593). Plan mode is foreground-only.
An outstanding attempt waits for its wake; a finished attempt without a reconcilable handle goes
back to the root using the review-state table. Verified absence of a spec still invokes the Spec reviewer,
which returns its SHA-bound `- No spec available.` receipt. The shipped worker runs a critic alongside both axes, adjudicates and fixes confirmed findings
without parent permission, and returns only final exact-HEAD reconciled receipts. The parent handles
safety escalation, ambiguous specs and merge admission. The `WORKER-CORRECTION` gate requires
both axes and the worker critic when available. The `PARENT-ADMISSION` gate requires both axes,
the parent critic and the parent design critic for design-level work. `scripts/evidence.mjs` checks anchor
path shape, ownership and permissions, not the provenance of the anchor or `PI_REVIEW_ROOT_SESSION_ID`.
The parent binds the root at admission by re-verifying from its own native context; shell-capable
workers already run with the user’s privileges.
Parent sessions keep ownership through the single PR's terminal outcome; auto-merge is permitted
only when applicable protection is readable, effective and not bypassable by the merging caller, and required checks enforce fresh review receipts for every new HEAD.
Otherwise the parent waits for complete exact-HEAD CI and merges explicitly.
Before creating an issue worktree and after merge, the parent follows the
[guarded sweep](skills/get-it-merged/SKILL.md#guarded-merged-worktree-sweep). The preset ships
[`sweep_guard.py`](skills/ship-issue/sweep_guard.py) beside `ship-issue`. It needs Python 3.8+,
Git 2.36+, `gh` and `lsof`. The guard keeps without reading the candidate if the Git version
is too old or cannot be parsed. This rollout is keep-only: the shipped CLI never emits `eligible` and
never authorizes removing a worktree or scratch; verified task-artifact hygiene is separate. Supply known
ownership and retained directory holds with `--hold`; `lsof` only sees processes visible to the
caller. The guard requires one hour of quiet on the checkout and Git activity markers. Exit `0`
means a scan produced verdicts; unreadable inventory or no matching worktree exits `1`.
Every check after the remote proof runs and
each check's first keep reason is reported, in check order; `lsof` runs once per scan, not per worktree. A verdict may
also carry a `notes` list of non-blocking facts. `refs/stash` is repo-wide and removing a worktree
cannot lose it, so a stash keeps only when its reflog subject names the candidate's branch
(`On <branch>:` or `WIP on <branch>:`); the repo-wide stash count is always a note. A gitlink
no longer keeps on sight, and no submodule status runs. An uninitialized gitlink (an empty directory
with no retained store) needs nothing. An initialized submodule must keep its store below the
candidate's admin `modules` directory with no alternates or nested submodule, have `HEAD` equal to the
recorded commit, no local branch or detached `HEAD` commit outside its remotes (tags excluded, since a
fork's upstream tags are not on its remote branches), a `HEAD` reflog naming no commit outside every
ref, no unfinished operation, no ref beyond branches and tags (a stash included), no linked
worktree, no `info/grafts` or `shallow` file, a store that is its own common directory (not a linked
worktree of another gitdir), and a worktree that
passes the same raw checks as the candidate's (including conversion attributes and configuration).
A retained store without such a checkout (a deinitialized submodule), an embedded `.git` directory
or anything else unproven keeps. Ignored paths keep unless every one is on the regenerable allowlist
(`node_modules`, `.venv`, `__pycache__`, `dist`, `coverage`, `prebuilt`, `.native-lint`, `.ruff_cache`,
`.pytest_cache`, `.ty_cache`, `tests/integration/artifacts`, `coverage/summary.json`, `.coverage`
and `.coverage.*`): a directory matches only when Git reports it as wholly ignored, so its contents
are not inspected, and a directory symlink (Git lists it without a slash), a partially ignored
directory or anything else (e.g. `.env`)
keeps. Untracked paths that no ignore rule covers always keep. Nested `.git` files or directories, incomplete
walks, malformed inventory or HEAD logs (including non-UTF-8 branch names or log records and
inventory or log IDs of the wrong width for the repository), unreachable old or new HEAD log IDs, and conversion
attributes (including `text=auto`), conversion configuration or mismatched index/worktree line
endings also mean keep. The `git ls-files --eol` probe classifies raw bytes without running
filters. Effective
`core.filemode=false` means keep because Git status can hide executable-bit changes.
Staged changes (an index that differs from `HEAD`, including staged deletions, intent-to-add,
unmerged and gitlink entries, and entries hidden by `skip-worktree` or `assume-unchanged`) mean
keep, as does a `HEAD` the comparison cannot read; the cached `git diff-index` compares object IDs
and reads no worktree files. This is defense in depth for a future `eligible` path; today it only
names the keep reason.
The guard hashes tracked entries in process as raw Git blobs (file
bytes, or a symlink's target string, with no filters or stat cache) and compares each with its
index object ID and mode, stopping at the first entry that keeps. A same-size edit with a restored
mtime under `core.trustctime=false` therefore keeps. Parent directories are opened without
following symlinks and the leaf is read relative to them. A symlinked parent, unmerged or
unexpected index entries, and missing entries or entries that are neither regular files nor
symlinks also keep, as does a parent or file whose replacement or rewrite during the hash the
guard's rechecks detect, or a content scan that exceeds `MAX_TREE_ENTRIES` (`100_000` entries),
`MAX_CONTENT_BYTES` (512 MiB of tracked file and symlink-target bytes), or the 30-second scan
deadline (`incomplete tracked content scan`). The deadline starts after the Git index inventory and
is checked between operations, so it cannot interrupt a blocked filesystem call. The rechecks are not atomic: a same-content
replacement between the path stat and the open can pass. A tracked symlink compares by its target
string only and passes when that matches.
Limits:
- Use a trusted `python3 -I -S` so `PYTHON*` startup settings and site initialization do not load.
  Children inherit only absolute `PATH` entries, `HOME`, `LANG`, `LC_ALL` and `TMPDIR`; `gh` also
  receives `GH_TOKEN`, `GITHUB_TOKEN`, `GH_HOST`, `GH_CONFIG_DIR`, `HTTPS_PROXY`, `HTTP_PROXY` and
  `NO_PROXY`. Its local config and proxy settings can still affect routing and authentication.
  The guard does not sandbox the interpreter, the binaries or their trusted environment.
- Git cannot enumerate independent clones, alternate stores or unmounted checkouts, so the CLI
  cannot prove a closed borrower scope. Every verdict carries `cannot establish a complete external
  borrower scope` first, even when the candidate has no other hold, and that never changes. An
  optional, repeatable `--scan-root <dir>` (absent by default) only ADDS keep reasons: the guard
  walks the root once without following symlinks and keeps when a repository there links into the
  candidate or the common store. A clean walk proves nothing and unlocks nothing; the CLI stays
  keep-only and `eligible` stays unreachable until a sound closure mechanism lands (#1536, with
  #1221 and #1223). Report only the guard's evidence; delete nothing.
- What the walk detects: `objects/info/alternates` entries (relative paths resolve against the
  object directory; quoted entries keep), `gitdir:` files, `commondir` files (trailing whitespace
  including a carriage return is stripped, as Git does) and `core.worktree` as Git evaluates it for
  the scanned repository (config includes and `includeIf` followed). A detected borrower takes
  precedence over a Git config read error; otherwise the error keeps. Targets are compared by device
  and inode of the target and its ancestors, so a differently cased or symlinked spelling of the
  target matches. Registered checkouts, including the main one, are walked too (an untracked clone
  nested inside one is a borrower candidate); only each one's own `.git` pointer, the repository's
  own submodule stores below the common `modules/` and the common directory are skipped. A root
  inside the common directory keeps. Below a recognized gitdir only `modules` and `worktrees` are
  descended; a directory merely named `objects` elsewhere is walked. Pointer files must be regular
  files (a FIFO or device keeps without being opened). The repository and the candidate must both
  lie inside a declared root, or the verdict keeps with `outside the declared scan root`. Scan-root
  reasons are appended after the other keep reasons of every candidate that reaches the post-remote
  checks (not main, locked, detached, unlinked or held by a global prune check); the other reasons
  are reported exactly as without `--scan-root`. An unusable root (missing, not a directory) adds
  `unusable scan root: ...` to every worktree's verdict; it does not fail the run.
  Symlinked Git metadata names, an unreadable directory, an unparseable pointer, a missing or
  non-directory root, and a walk over `MAX_TREE_ENTRIES` or the 30-second deadline
  (`incomplete scan root scan`) also keep.
- Known uncovered classes (the walk can miss these, so a clean walk means nothing):
  - Anything outside the declared roots (e.g. a `--shared` clone elsewhere) or created after the walk
  - Alternates chains that pass through an object directory that is not a repository
  - Case-insensitive spellings of metadata names (`.GIT`, `OBJECTS`, `Alternates`)
  - Submodule stores that borrow the common objects
  - Repositories nested under a recognized gitdir's subtree other than `modules` and `worktrees`
- The guard does not probe upstream transports. With no PR, it reports
  `no PR; live upstream not checked; <local evidence>`. The local evidence is
  `local graph: fetched <ref> contains HEAD`, `local graph: HEAD has commits outside fetched <ref>`,
  or `local upstream unavailable: <why>` when no fetched `refs/remotes/` upstream can be read.
  Only local config, refs and the local commit walk are read, so no transport, `core.sshCommand`,
  credential helper or askpass runs. This is local graph evidence: the fetched ref can be stale or
  locally rewritten, a shallow boundary can hide ancestry and a graft can make containment look
  true. It is a reason, never removal authority.
- The guard omits `git status`. Attributes
  or driver configuration could change after an attribute scan and cause `git status` to run a
  clean filter. Never run standalone `git status` or `git diff` on a retained worktree to fill that sweep report gap. For the separate handback check, run:

  ```sh
  python3 -I -S <trusted-skill-dir>/sweep_guard.py <repo-path> <owner/repo> \
    --worktree <registered-worktree-path> --handback-head <full-commit-id>
  ```

  Handback mode requires the same Git 2.36+ and hardened local reads, but does not use `gh`,
  `lsof`, PR state, holds or activity. Use the exact registered path, not a symlink alias. The
  JSON receipt reports `staged`, `untracked` (including ignored paths) and `tracked` independently:
  `null` means that check passed. Tracked bytes and modes are compared directly with the handed-back
  commit tree, so a stale staged entry does not hide a tracked match and still makes the overall
  receipt `incomplete`. Symlinked `.git` metadata and worktree admin backlinks that point elsewhere
  are refused. Gitlinks and failed raw comparisons are not verified. Exit `0` means all
  checks passed; exit `1` means `incomplete`. This is not a lock, a cleanup receipt or deletion
  authority. Inspect named paths separately, including ignored and out-of-tree artifacts.
- The scan is NOT atomic against concurrent writers. Deepest-first parent revalidation narrows,
  but does not close, the race window. Any future deletion must separately exclude writers through
  removal.
- Non-goals here: a case-only rename can pass the raw comparison when the indexed spelling still
  resolves to the renamed file (e.g. on a case-insensitive filesystem), and so can an intent-to-add
  entry whose file is still empty; the index-vs-`HEAD` check in #1369 covers intent-to-add. The
  CLI keeps `eligible` unreachable until #1221, #1223 and a sound closure mechanism (#1536) land;
  the scan root proves nothing.
- The guard does not check `core.ignorecase` or `core.symlinks`; the CLI authorizes nothing.
  A verdict is a snapshot, not a lock. The installed `git prune-merged-worktrees` command and
  older copies of the skills are unchanged; migrate those separately before retiring the legacy helper.

The preset is the single source for the shipping skills, contract and agents; the former dotfiles
copies are retired and their policy-only rules live here (#1560). Review evidence includes pinned
surrounding source and explicit evidence for binary or submodule changes; truncated results are not
evidence. The review-state table in `code-review` step 5 is the single source of truth for review
status. `ship-issue` prints each slot’s exact status on its own line, distinguishing a running
review from a missing handle or rejected report. Paired retries schedule both axes but invalidate
only valid receipts. A critic failure with a verified axes bundle and unchanged HEAD retries only
the affected critic. `PARENT-ADMISSION` requires both axes and the parent critic, plus the parent
design critic for design-level work. `WORKER-CORRECTION` requires both axes and the worker critic
when the worker can spawn one. A worker critic never fills a parent slot. Corrective rounds can
authorize fixes but never admit. `packages/preset/tests/resources.test.ts` checks that reachable
slot states match exactly one table row, and tests required-slot gating.
`get-it-merged` treats a required merge queue as deferred admission, dispatches parent critics
independently of axis status, and reconciles them before adjudication; critic reuse requires
matching mode, both bases and HEAD. Shared critic, disposition and tracker rules stay in `shipping-contract`; the skills add only their distinct procedure. `ship-issue` keeps the test-first, mutation-check and self-review implementation rules. The
architect requires a concrete change case for each candidate and explains what it would not change.

Critic receipts retain the original SHA-bound
invocation and tool-routing metadata, accepting its native findings-only output rather than a
fabricated `Checked:` checklist. A future configurable role is not permission to silently
substitute reviewers.

No preset agent pins `thinking:`. With no `thinking` on the `Agent` call, pi-subagents passes no level
to the child session, so pi picks it: the per-model setting, else `defaultThinkingLevel`, clamped to the
model (not the parent's live level if changed mid-session). An `Agent` call's `thinking` overrides
frontmatter, so callers can still ask for e.g. `high` per dispatch.

No `role:` references are introduced. Logical-role conversion needs strict required-role support
in the pinned pi-subagents fork (exact available candidates, no fuzzy/provider/parent fallback,
across dispatch, parking, and schedule paths). **Pending.** Enterprise role mapping and
acceptance are **pending** too. Public managed workflows must not be activated before then.

## Precedence and collisions

Local wins. Historically checked against Pi 1.3.0, not re-run on 1.9.0 (`tests/discovery.test.ts`) and the pinned
pi-subagents source (below):

- Skills: Pi keeps the first discovered skill of a name and reports the packaged one as a
  collision. A same-named skill in `~/.agents/skills` therefore shadows the packaged one. Any
  existing global copy of the ten skills (including the `mattpocock/skills` copies of the vendored ones and its `code-review`, which
  shares the name) collides the same way
- Agents: package agents load first and any global (`~/.pi/agent/agents`) or project agent of the
  same name overrides them

Retirement of old global copies belongs to the deployment's configuration manager, not this
package. Reconcile intentional changes first, preserve unrelated local resources and retire
known managed copies only during explicit activation. Tests never read a deployment's dotfiles.

## Evidence and what is pending

The [development gate](#development) is meant to cover footer helpers, real interactive footer scenarios
(quota, cache, widths, lifecycle), headless bindings, resource/schema/privacy/dependency checks,
packed-file allowlist/licenses and real Pi resource discovery in a temporary home/agent directory.
Node and Bun run the tests without live model calls or operator auth. Quota assertions use the
current reset-time/OpenAI-window contract above, not the retired helper's display strings.

Packed-tarball evidence (`make check-package-contracts`): the packed preset is audited and installed alone.
The native preset package gate separately loads its installed skill/extension resources through Pi
from the tarball path. Child behavior of the `code-reviewer` agent (tools exactly
the read-only allowlist, denied tools refused, global/project overrides, untrusted project agents
ignored) is exercised against real children from these sources by
`tests/inprocess/{reviewer,specialists}.test.ts`.

Pending, not claimed: profile resolution, model roles, activation, the full assembled-stack check,
Bun compiled-artifact behavior, stock `1.9.0` runs of the package tests (see [Development](#development)), any other Pi version, `pi install npm:@nredd/pi-preset` through a live Pi, and npm provenance attestation.

## Development

From the repository root:

```sh
npm ci --ignore-scripts
npm run check -w @nredd/pi-preset   # biome, strict tsc, full Vitest on Node and Bun 1.4.4
```

- `tests/scenarios/`: footer scenarios configured for the shared stock `InteractiveMode` host (not yet verified) and mode-correct headless binds, run under Vitest and Bun; no Pi process, timer preloads or wall-clock waits.
- `createExpandedFooter({ clock, timeZone, homeDir })` optionally injects one clock, an IANA zone pinning reset labels, and a home for cwd presentation (all default to process values) for deferred startup, quota polling/staleness and cache expiry. Its local `FooterClock`/`TimerHandle` interfaces mirror `packages/session-kit/src/clock.ts`: `now()` reads time; `setTimeout()` and `setInterval()` return handles owning `cancel()`. The default uses unreferenced real timers, 60s polls, 12s replies and the 50ms cache repaint margin.
- `tests/*.test.ts` and `tests/fixtures/` are checked by strict TypeScript, including the migrated footer helper assertions. Everything under `src/` and `tests/` is Biome-formatted.
- The footer provides the optional factory/clock seam and routed physical model/thinking labels. `src/footer-quota.ts` additionally drops OpenAI 5h, shows Anthropic 5h only when reported, adds reset times, router window-identity handling and width-fitting rows; `src/footer-cache.ts` remains byte-identical. The migrated helper tests use static sibling imports and Vitest instead of `node:test`.
- All live dotfiles helper assertions exist here, except the OpenAI 5h and quota row-text expectations, which this package deliberately superseded (see the quota row above). `tests/footer-render.test.ts` adds previously uncovered usage-entry totals, token-format boundaries, subscription detection, context warning thresholds, cwd/status handling and model labels. Footer-only adoption is independent of the deferred full profile split (#21). Retire duplicate local footer files through the configuration manager during explicit activation, not by loading both implementations.

Discovery tests redirect `HOME`, `USERPROFILE`, `PI_CODING_AGENT_DIR`, `TMPDIR`/`TMP`/`TEMP`, `XDG_*`,
and `PI_OFFLINE` into a temporary directory (restored afterwards) and pass the agent dir explicitly.
They run in the test process, so a path Pi computed at import time would not be redirected; Pi 1.3.0 (historical observation)
computes none of the ones used (see the comment in `tests/discovery.test.ts`).

## Changelog fragments

Add `changes/<issue>.<category>.md` instead of editing the shared Unreleased block.
Use the [one-line fragment grammar](https://github.com/nredd/pi-harness/blob/main/packages/subagents/README.md#changelog-fragments), including
its matching issue link. From the repository root, `make check-changelog-fragments` validates
all enrolled packages; `make fold-changelog` explicitly folds them without releasing.
See the [release contract](https://github.com/nredd/pi-harness/blob/main/docs/releases.md#changelog-fragments).

The npm package ships `CHANGELOG.md`, not `changes/`. A release cut from `main` without
a fold omits pending fragments from the shipped changelog. Run `make fold-changelog`
during release prep and commit the result before tagging. The pending fragment list is kept in
one place, the release contract's Changelog fragments section.

The #932 migration preserves 11 historical bullets: 4 exact bullets move to `fixed` fragments,
their original category, and 7 remain in `CHANGELOG.md`. The two `1025.changed` bullets share one
issue/category and remain; the #1175 and four #1178 bullets lack the required issue link.
The emptied `### Fixed` heading is dropped; a fold recreates it.
Historical attribution and released sections are unchanged; no issue IDs are invented.

## Cuts

Owner-approved cuts for the stock Pi 1.9.0 migration ([#1715](https://github.com/nredd/pi-harness/issues/1715)).

Production:

- `settings/personal-defaults.json`: removed `enableInstallTelemetry`. Approved by the owner; reason: stock Pi 1.9.0 removed install telemetry and the setting, so the key is dead.

Test-only: none. `tests/scenarios/footer-cache.test.ts` and `footer-model.test.ts` were adapted to stock host semantics with no assertion removed.

Dead code: none removed. The telemetry key had no production code behind it; the only consumers were the settings file and its test.
