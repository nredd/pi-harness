# @nredd/pi-preset

Published to npm as `@nredd/pi-preset`. The package supplies the generic agent and workflow definitions below.
Consumers select which resources to enable. Personal preferences live in `~/.pi/agent/settings.json`.
Releases use the monorepo [publication workflow](../../docs/releases.md).

The full checkout reads `settings/defaults.json` through [`make harness-config`](../../README.md#applying-the-preset). Installing the package on its own leaves Pi settings unchanged.

Standalone plugin users are unaffected. This is deliberately opt-in policy, not a replacement
imposed on `@nredd/pi-dev-tools`, `@nredd/pi-session-kit`, or `@nredd/pi-subscription-router`.

Tested hosts: `devDependencies` pin stock Pi `1.10.0`; see [Development](#development) for local gate coverage.
Peers are `*` per Pi's package rules.

The extension needs Pi >= 1.5.1, the first to export `getPromptCacheTtlMs`.

## Install only the footer

For published `0.7.0`, add this object to `settings.json`'s `packages` array:

```json
{
  "source": "npm:@nredd/pi-preset@0.7.0",
  "extensions": ["src/index.ts"],
  "skills": [],
  "prompts": [],
  "themes": []
}
```

Pi's package-source filters narrow its declared resources. The native discovery test exercises
the workspace's `src/index.ts` filter against the real resource loader, without invoking a Pi binary.
The workspace and the published example both use that entry.

**If pi-subagents is installed**, also set `"packageAgents": false` in `subagents.json` when
agents remain locally managed. Its package-agent discovery is separate from Pi's four resource
filters and otherwise still discovers this package's fourteen agents. This disables *all* packaged
agents, not local/global/project agents. If you need other packaged agents, use pi-subagents'
`packageAgents` allowlist naming only those packages, excluding `pi-preset`. Do not claim that
`skills: []` or `extensions` alone filters agents. Local agent precedence is not an exclusion.

Retire the old local `extensions/expanded-footer.ts` and `lib/footer-{cache,quota}.ts` through
your configuration manager in the same activation; loading both footers is unsupported. Keep
local themes, skills, agents and their configuration. Restart sessions after activation.

## Select the shared agents and skills

Select `npm:@nredd/pi-preset@0.7.0` in the `packages` list in `settings.json` to load all resources.
Use this filter to enable only the footer and skills.

```json
{
  "source": "npm:@nredd/pi-preset@0.7.0",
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

Select the replacement package before removing duplicate definitions through your configuration
manager. Keep machine-local agents, skills, third-party skill installs and `AGENTS.md` local.

The full checkout maps roles to tiers. Personal installs enable the
[router's automatic tiers](../subscription-router/README.md#automatic-tiers).
Session Kit uses `router/cheap` for personal session titles when that tier exists.
The active enterprise manifest controls work model selection.
Model precedence is: explicit dispatch parameter -> `agentModels[type]` -> `agentModels["*"]`
-> definition `model:` -> parent. Thus even a wildcard binding outranks a definition's model.
The built-in `Explore` requests `@cheap`, while the packaged `Explore` override stays unpinned in frontmatter.
The preset binds `Explore` to `@cheap` explicitly so the wildcard cannot override it.

The preset sets `subagents.requireOverrideApproval`, so passing `model` or `thinking` to a launch
needs your approval for that one call ([override approval](../subagents/README.md#override-approval)).
On an existing install, [reapply the preset](../../README.md#applying-the-preset) and restart Pi.

## Footer behavior and configuration

- TUI only, installed on `session_start`; print, JSON and RPC modes never mount it or poll.
- One row by default: the location and session on the left, then any statuses (plan, checklist),
  context use and the route outcome on the right, e.g.
  `~/project (branch) • Session name  ✓ 3/3 ctrl+shift+a  7.1%/1.0M (auto)  default • medium -> (provider) model • medium`.
  Token, cache and cost counters and healthy quota stay off screen. Nothing on the row is clipped:
  as it crowds, the shortcut hints go first, then the path's parent directories, then the route
  shortens to `default -> model`, and after that the row stacks as the project row above a
  `context | route` row that follows the narrow-width rules below.
- A detail row returns only while it needs attention, and leaves when it no longer does:
  - The quota row, while a shown provider has a window at or below 20% left (`WARNING_AT` in
    `src/footer-quota.ts`, the warning color; exhausted and the 5% `ERROR_AT` color are below it),
    a failed snapshot (`quota error`, `quota unavailable`, `quota stale`), an active block, or
    readings that have stayed `(stale)` for 72s (`STALE_GRACE_MS`: one 60s poll plus its 12s reply
    window, counted from the reading's expiry or the first reply that failed to refresh it). One
    missed or late reply therefore never adds the row, and a reading that never had an expiry
    does not wait. The whole quota row comes back, healthy providers included.
  - The usage row with every counter, while context use is above 90% (`CONTEXT_LIMIT_AT` in
    `src/index.ts`, the context error color). Context and the route then sit on that row.
- `{"piHarness":{"footer":"full"}}` in `~/.pi/agent/settings.json` keeps the project, usage and
  quota rows at all times. Any other value, or none, is the one-row default. The footer reads it
  on each repaint, so `/reload` or a restart applies an edit; the preset need not be reapplied.
- Cwd/home abbreviation, branch, session name; usage totals for assistant/tool-result messages,
  standalone usage, compaction and branch summaries. Sorted, whitespace-sanitized statuses
  align right on the project row when they fit and follow the quota otherwise. Long paths
  yield to the project, branch and session name.
- At the empty, focused stock prompt, spare space on the project row shows `/ commands`,
  `@ files` and the current tool-output shortcut (`ctrl+o tools` by default), between the
  location and any statuses. Whole hints drop from the right on narrow screens, and all of
  them hide during input, autocomplete, dialogs and active turns. The preset never replaces
  the editor: a custom editor factory, key handling and Plan questions stay untouched.
- Unpriced usage keeps its tokens but contributes no invented spend: mixed totals show the priced
  subtotal plus `N unpriced`; wholly unpriced totals show `unknown`, including on subscriptions.
  Free requests with billable tokens count as priced; zero-usage failures count as neither.
- Word labels when they fit with the selected model, compact labels otherwise. Every row is
  width-bounded, including provider, model and thinking-level labels. Context warnings are
  strictly above 70%/90%. The `(auto)` marker follows Pi's effective auto-compaction setting.
  Crowded rows drop optional counters as units, leftmost first, until only context remains. Only
  then do they shorten the route to the selected and dispatched model names, and after that clip
  the dispatched name. Context and route outcomes take priority over a long model name. A long
  project name is clipped before the session name.
  A context warning colors only the usage field. The model and outcome stay dim.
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
- Cache temperature uses the lifetime of the prompt cache the requests write (pi-ai's
  `getPromptCacheTtlMs`: the model's `promptCache.short`, or `long` with `PI_CACHE_RETENTION=long`),
  default 300 seconds. Each response is judged by the model that wrote it, so a model switch or a
  `router/*` selection doesn't change what an earlier response cached. A model with
  `compat.supportsLongCacheRetention: false` counts its `short` lifetime. One timer repaints at expiry plus 50ms. A low hit rate below 50% after a drop of at least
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
  startup, 60s polling, one outstanding request, unique reply channel, 12s timeout, expiry and stale-grace repaint,
  stale retained readings and recovery. Without a valid reply the row stays hidden. Disposal
  cancels listeners and timers; unreferenced default timers do not keep the process alive.

There is no footer config file or command. Besides `piHarness.footer` and Pi's auto-compaction
setting, it reads model metadata,
OAuth state, context usage, branch/session entries and footer data from Pi; home abbreviation
uses `HOME`, then `USERPROFILE`, then the OS home; SDK callers can instead inject `homeDir` through
`createExpandedFooter`. It does not read `settings/defaults.json`,
router configuration files or `cacheWarming`.

## Development layout

Runtime TypeScript lives in `src/`. Tests live in `tests/`, with helper code in
`tests/fixtures/`. Headless helpers use `@nredd/pi-test-lib/harness`; the neutral
`tests/fixtures/usage.ts` keeps the router bus independent of the interactive host.
Interactive footer scenarios are wired to the shared stock `InteractiveMode` host from
`@nredd/pi-test-lib/interactive` (sandboxed agent directory, xterm cells, `/new` opt-in);
`tests/fixtures/footer.ts` only seeds history and the git branch and carries no host of its own.
The local package gate checks the port, footer scenarios and headless cases against stock Pi `1.10.0`
under Node and Bun. Run `make -C packages/preset check` from the root for the package suites.
`CHANGELOG.md` records releases from `0.5.0` on, with unreleased changes in [changelog fragments](#changelog-fragments).

## Contents

- `agents/`: `Explore`, `Plan`, `architect`, `critic`, `debugger`, `general-purpose`, `memory-sleep`,
  `orchestrator`, `principal-investigator`, `researcher`, `review-coherence`, `review-spec`, `review-standards`, `verifier`. Declared in `pi.subagents.agents`, found
  through pi-subagents' package-agent discovery (the pinned `@nredd/pi-subagents`; Pi itself ignores the key)
- `prompts/`: `orchestrator`. Declared in `pi.prompts`; keeps `/orchestrator` autocomplete, delegates to the single-sourced `skills/orchestrator/SKILL.md`. `pi-session-kit`'s watchdog transforms `/orchestrator <args>` to `/skill:orchestrator <args>` and arms on both
- `skills/`: `code-review` (discovers documented standards and runs parallel read-only Standards/Spec reviewers), `orchestrator` (`disable-model-invocation: true`; shared fleet loop preloaded by `@orchestrator` and invoked by `/orchestrator`), `ship-issue`, `get-it-merged`, `shipping-contract`, `coding-like-redd`, and the vendored `tdd`, `diagnosing-bugs`, `codebase-design`, `writing-for-agents` and `research` (see [`NOTICE.md`](NOTICE.md)). `shipping-contract` is the sole home of the capability, integration batch, CI-wait, workspace hygiene, worktree cleanup, tracker and fallback rules; `ship-issue`, `get-it-merged` and `orchestrator` point to it, `code-review` step 4 says once who may review, `codebase-design` is the sole home of the design and repo tooling rules, and `ship-issue` carries a short conflicts section. The shipping skills and orchestrator reference the shipped contract. Discovered by Pi
  through `pi.skills`. `coding-like-redd` is explicitly opinionated (Python, Rust and TypeScript conventions
  of the author, including the 100% coverage gate) and is public, opt-in content.
  Claude Code, Codex and other harnesses can read the same skills. A skill says what a step needs, names
  Pi's tool on a line marked `Pi:`, and says what to do without it; `tests/resources.test.ts` rejects a
  Pi tool, `/skill:`, `/orchestrator`, `@orchestrator`, `general-purpose`, dispatch field or model tier without that mark. Link the skill folders rather
  than copying them: `code-review` finds the reviewers' role texts in `agents/` beside the real `skills/` folder.
  Codex ignores `disable-model-invocation`, so `orchestrator/agents/openai.yaml` keeps that skill manual there
- `src/index.ts` with sibling `src/footer-cache.ts` and `src/footer-quota.ts`.
  The quota row stays hidden unless a `router:rpc:usage` responder (the subscription router) answers
- `themes/`: `belafonte-day`, `tokyonight-storm`. **Separately licensed**, see below.
  In `tokyonight-storm`, `dim` and `muted` text for shortcuts, tool targets and timing has at
  least 4.5:1 contrast on the base and tool backgrounds in true color. Syntax highlighting
  keeps the original comment color.
- [`settings/defaults.json`](settings/defaults.json) supplies the full checkout defaults.
  The checkout loads agents, skills, prompts, themes and the footer directly from the preset.
  Personal role assignments reference tiers only. Restricted children use the physical
  candidates the router selects from Pi's current catalog. `general-purpose`, `debugger`,
  `orchestrator`, and `principal-investigator` load the router in the child (`extensions: true`
  with `exclude_extensions: pi-memory`), and `maxSubagentDepth` is `4` (with `maxActiveSubagents`:
  `36`) so `@orchestrator` can dispatch `general-purpose` workers that run nested `review-*` and
  `critic` subagents, including `review-coherence`'s internal sub-passes on large diffs.
  Search tries configured SearXNG, Exa, DuckDuckGo and Keenable in order. Explicit provider
  selection wins. The preset keeps raw results and disables the browser and curator.
  The installer puts every `alwaysActive` tool into `neverDefer` too (including `update_steps`,
  `manage_task`, `schedule`, `exit_plan_mode`, `request_plan_review` and `goal_update`), so `demote_tools`
  can't take one out.
  `deferredTools.promotionLifetime` defaults to `"persist"` so requested tool promotions are
  kept for later sessions without a confirmation prompt, while the tool stays in use
  ([recorded pins](../deferred-context-engine/README.md#recorded-pins); `"session"` keeps the
  confirmation prompt under the preset; `"run"` clears promotions after each run in standalone
  installs and is rejected by the preset's `memory` doctor check).
  `compactTools` supplies the default `pi-compact-tools.json` settings (`language: "en"`,
  `verbosity: "medium"`, compact default mode, grouping enabled), and `planMode.defaultPlanTools`
  admits `exit_plan_mode` and read-only `manage_task` alongside `/plan auto` workflows.
  Default keybindings (`tui.altScreen.previousPrompt`, `tui.altScreen.nextPrompt`, `app.message.dequeue`)
  merge into `keybindings.json` only when missing, preserving user overrides and `$schema`.
- `licenses/`, `NOTICE.md`: license texts and the theme change notices

Not included: global instructions (`AGENTS.md`), LAN, hardware, account, or credential details,
private manifests, and the machine skills `chezmoi-sync` and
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
  `researcher`, `review-coherence`, `review-spec`, `review-standards`, `verifier`; `pi-memory` (`@nredd/pi-memory`), used by `memory-sleep`; and `pi-web-access`, used by `Explore`, `Plan`, `architect`, `critic`,
  `researcher`, `review-spec`, `review-standards` and `verifier`

Agents select tools as `ext:pi-dev-tools/<tool>` and `extensions: [pi-dev-tools]`. The pinned
pi-subagents strips the npm scope when it matches package names (`@nredd/pi-dev-tools` ->
`pi-dev-tools`). Do **not** change these to `ext:@nredd/pi-dev-tools/...`: the selector parser
splits on the first `/`, and a scoped string in `extensions:` is read as a path. Tests reject any
scoped selector.

## Agent command limits

`Explore`, `Plan`, `researcher`, `architect`, `critic`, `memory-sleep`, `review-standards`, `review-spec` and `review-coherence` have no shell/SSH and cannot run commands. Their descriptions say so in the first sentence, which survives pi-subagents compact listings. `critic` can run existing tests via `js_test`/`py_test`/`cargo_test`, not arbitrary shell commands. Each prompt requires a FIRST-turn explanation before tool calls when requested commands are unavailable, then a handoff to the caller or a shell-capable agent. Use `general-purpose`/`debugger` for command investigations, `principal-investigator` for experimental verification of findings, `orchestrator` for delegated fleet coordination, or `verifier` for gates. There is no per-call tool-override flag.

Grant changes in `0.5.0`: `architect` gained the four `pi-web-access` research tools (`web_search`,
`fetch_content`, `get_search_content`, `source_check`; fetch tools may cache material, so read-only
is not a filesystem sandbox), and `general-purpose` was narrowed from `all` to explicit read-only review agents (currently `review-standards`, `review-spec`, `review-coherence`, and `critic`; `review-coherence` can nest only its own read-only sub-passes). Passive waits and post-merge worktree cleanup stay with the continuing parent; workers never remove worktrees or branches. Workers remove only their own verified disposable artifacts by exact path when no longer needed, never worktrees, others' files or unknown scratch. List exact paths created, removed and retained, with why, who needs retained artifacts and when safe to remove. The parent verifies these paths and has the owning worker remove remaining verified task-created content (a worker removes only its own artifacts), then rechecks. Never follow links to delete their targets or sweep shared directories. See the shipping contract's `Workspace hygiene` rule.

Use `architect` for architecture reviews and web research. It preloads `codebase-design`
and ranks cited survey cards by payoff and migration cost (`S`, `M`, `L`). It treats
`shortcut:` comments as decisions and reports unread scope. Surveys stay under 1500 words;
concrete interface alternatives are reserved for opt-in grilling (`Q1`, `Q2`, `Rec:`).
`general-purpose` delegates Standards and Spec reviews to `review-standards` and `review-spec`, the dedicated critic review to `critic`, and triggered architectural coherence / anti-sprawl review to `review-coherence` (its `allowed_subagents`); the parent
still runs its own final critic (and `review-coherence` when design-level triggers fire) before merge admission.

Local overrides shadow these packaged definitions; update their managed source separately.
Installing this package does not activate anything else or change a deployment's model bindings.

## Agent tool matrix

Source of truth: each `agents/<name>.md` frontmatter and `packages/subagents/src/default-agents.ts`
(`Explore`, `Plan`). `tests/resources.test.ts` pins the frontmatter and `tests/host/specialists.test.ts`
pins what a real child is offered.

| Agent | Built-ins | `git_*` reads | `gh_*` | `pi-web-access` | Tests | Writes or shell |
| --- | --- | --- | --- | --- | --- | --- |
| `general-purpose` | all | all loaded | all loaded | if loaded | yes | yes |
| `orchestrator` | all | all loaded | all loaded | if loaded | yes | yes |
| `debugger` | all | all loaded (`git_commit`, `git_worktree_remove`, `git_worktree_prune` disallowed) | all loaded | if loaded | yes | yes |
| `principal-investigator` | all | all loaded (`git_commit`, `git_worktree_remove`, `git_worktree_prune` disallowed) | all loaded | if loaded | yes | yes (`$TMPDIR` experiments; clean checkout) |
| `verifier` | `bash`, `read`, `grep`, `find` | `git_status`, `git_log`, `git_diff` | none | yes | via `bash` | `bash` only |
| `architect` | `read`, `grep`, `find` | `git_status`, `git_log`, `git_diff`, `git_show` | all eight | yes | no | no |
| `critic` | `read`, `grep`, `find` | `git_status`, `git_log`, `git_diff`, `git_show` | all but `gh_pr_diff` | yes | `js_test`, `py_test`, `cargo_test` | no |
| `researcher` | `read`, `grep`, `find` | none | all eight | yes | no | no |
| `review-standards` | `read`, `grep`, `find` | `git_status`, `git_log`, `git_diff`, `git_show` | none | yes | no | no |
| `review-spec` | `read`, `grep`, `find` | `git_status`, `git_log`, `git_diff`, `git_show` | none | yes | no | no |
| `review-coherence` | `read`, `grep`, `find` (+ nested `Agent`/subagent tools for `review-coherence` sub-passes) | `git_status`, `git_log`, `git_diff`, `git_show` | none | no | no | no |
| `memory-sleep` | `read` (+ `pi-memory` reads: `memory_read`, `memory_search`, `memory_status`) | none | none | no | no | no |
| `Explore`, `Plan` | `read`, `grep`, `find`, `ls` | none | none | yes | no | no |

The eight `gh_*` tools are `gh_issue_view`, `gh_issue_list`, `gh_pr_view`, `gh_pr_list`, `gh_pr_diff`,
`gh_pr_checks`, `gh_run_view` and GET-only `gh_api` (see the [dev-tools README](../dev-tools/README.md#gh)).
They are annotated read-only, have no mutation path, redact tokens, bound their output and never retry or
poll, so the shared REST rate limit is spared. "All loaded" means whatever the session's extensions
register; `general-purpose`, `orchestrator`, `debugger`, and `principal-investigator` exclude `pi-memory`. Whether a parent loadout defers these tools
follows the deployment's deferred-tools policy; a subagent's `tools:` list names them directly.

`orchestrator` runs as an autonomous delegated fleet driver preloading `orchestrator` and `shipping-contract`, with `tools: all`, `extensions: true`, `exclude_extensions: pi-memory`, and `monitor_start`/`monitor_read`/`monitor_stop` support in child sessions (#1727). In the main session `/orchestrator` expands `/skill:orchestrator` and arms the root `orchestrator_checkpoint` watchdog.

Scope choices (owner may reverse):

- `researcher` has no git reads: it studies external sources, not the local checkout
- `Explore` and `Plan` ship packaged overrides that add the four `pi-web-access` research tools on top of `read`, `grep`, `find` and `ls` without `gh_*` or shell access
- `review-standards` and `review-spec` have read-only file, Git and web tools (`read`, `grep`, `find`, `git_status`, `git_log`, `git_diff`, `git_show`, `web_*`), no `gh_*`, no shell, and no edit/write tools
- `review-coherence` has read-only file and Git tools (`read`, `grep`, `find`, `git_status`, `git_log`, `git_diff`, `git_show`) plus nested subagent tools scoped only to `review-coherence` sub-passes, no `gh_*`, no shell, no web tools, and no edit/write tools
- `critic` has `gh_*` for issue, PR, checks and run context alongside read-only Git tools (`git_status`, `git_log`, `git_diff`, `git_show`) and test runners (`js_test`, `py_test`, `cargo_test`). `gh_pr_diff` is withheld as a nudge, though `gh_api` and `gh_pr_view` are read-only too

Threat notes:

- Read plus web is an exfiltration path: an agent that holds both `gh_*`/`read` and `web_search`/`fetch_content` can send private repo content to a URL it fetches, and fetched pages can carry injected instructions (prompts treat fetched content as evidence, never instructions, and forbid sending private repo content or secrets in queries or URLs). `review-coherence` has no web tools today; `general-purpose`, `orchestrator`, `debugger`, `principal-investigator`, `verifier`, `architect`, `critic`, `researcher`, `review-standards`, `review-spec`, `Explore` and `Plan` accept the read-plus-web surface (for `general-purpose`, `orchestrator`, `debugger` and `principal-investigator`, when `pi-web-access` is loaded)
- `gh_*` requests go only to `github.com`, the `GH_HOST` host and hosts with a stored `gh` login. Which of them a call goes to is in the [dev-tools README](../dev-tools/README.md#gh)
- `gh_api` is one GET of a REST path (no `graphql`, no `..`, no host inside the path): it reads whatever the caller's `gh` token can read, which is wider than the other `gh_*` tools, but cannot write
- Goal, loop and root watchdog checkpoint tools from `pi-session-kit` stay parent-only; eligible children with `extensions: true` can arm and drain their own `monitor_start`/`monitor_read`/`monitor_stop` process monitors within their own run lifetime

A same-named agent in `~/.pi/agent/agents` or a trusted project shadows the packaged one, so a deployment with
local copies (e.g. `packageAgents: false`) gets these grants only after it updates its own copies.

## Models and roles

Agents carry no `model:` and skills name tiers only. For a full checkout, override
`agentModels` and `modelTiers` under `piHarness.subagents` in `~/.pi/agent/settings.json`.
Standalone installations use `subagents.json`. A quota-parked tier waits for its own reset.

`principal-investigator` (a multi-round experimental verifier of findings, not diffs) and `orchestrator` (a delegated fleet driver) are unpinned in frontmatter too; `settings/defaults.json` routes both with
`"@routed-deep"` alongside `debugger` -> `@routed-deep`, `general-purpose` -> `@routed-default`, `review-standards` -> `@review-standards`, `review-spec` -> `@review-spec`, and `review-coherence` -> `@review-coherence`. Callers can still pass
`Agent({ model: "@frontier" })` per call for a final acceptance round and `thinking: high` per
dispatch, each subject to [override approval](../subagents/README.md#override-approval). The same
tier rules apply to their bindings.

`tests/resources.test.ts` parses `agents/`, `skills/` and `prompts/` (frontmatter, fenced YAML/JSON, `key: value`
and call arguments, flow lists and maps, `--model` flags and pi's `/model` command, tables with a
`model` column) and fails on any non-tier value under a model-like key (`model`, `models`,
`subagentModel`, `model_id`, `agentModels`, ...), comments in data fences included. Only pi's
`--model`/`--models` flags may add a thinking suffix (`--models @review:high`); pi-subagents never
parses one, so `model: "@review:high"` fails. A best-effort prose scan also fails on
provider-qualified refs, model ids and family names. The guard lives in `packages/test-lib/src/model-guard.ts`;
pi-subagents' default-agent test shares it.

`code-review` pins the original PR merge-base and the full reviewed HEAD; advancing `HEAD` does not automatically discard prior accepted `whole` reports when the prior reviewed `HEAD` remains an ancestor and follow-ups are minimal or mechanical (carry forward with the delta noted, or pair with a `corrective` delta over `<prior-head>..<new-head>` for admission). Whole mode binds both prompts to the original base through the reviewed HEAD. Corrective mode binds both prompts' diff and commit list to the prior reviewed HEAD through the new HEAD, and carries the original base separately. Substantive changes or rewritten non-ancestor history require a fresh `whole` round. Top-level parents
launch separate Standards (`review-standards`) and Spec (`review-spec`) calls in the background without a model override.
Delegated workers can do the same when the runtime supports it (#1490). Plan mode is foreground-only.
Verified absence of a spec still invokes the Spec reviewer,
which returns its SHA-bound `- No spec available.` receipt. The shipped worker runs a critic alongside both axes, adjudicates and fixes confirmed findings
without parent permission, and returns final exact-HEAD receipts. Under two-tier `Safety escalation` in [`skills/shipping-contract/SKILL.md`](skills/shipping-contract/SKILL.md), the parent independently inspects worker escalations and directs in-scope structural fixes without interrupting the owner, escalating to the owner only for scope cuts, unresolved tradeoffs, parking, or post-structural non-convergence; the parent also resolves ambiguous specs and owns merge admission. A new script or workflow is not an escalation, see its `Owner approval` rule. The `WORKER-CORRECTION` and
`PARENT-ADMISSION` gates each require every slot their column of the `code-review` step 4 table lists.
Parent sessions keep ownership through the single PR's terminal outcome; auto-merge is permitted
only when applicable protection is readable, effective and not bypassable by the merging caller, and required checks enforce fresh review receipts for every new HEAD.
Otherwise the parent waits for complete exact-HEAD CI and merges explicitly.
After confirmed merge of a PR, the parent verifies the PR worktree matches the merged head, is clean and unheld, and removes that worktree without `--force` before deleting the merged local branch (keeping any dirty, active, or unmerged worktree for the owner).

Two or more issues in one repo ship as an integration batch by default, with or without `/orchestrator`: parallel worker lanes, merged locally into one integration branch with one PR and one CI wait. A lane whose review still blocks stays out while the rest ships. Ask for separate PRs to opt out. The `Integration batch` rule in [`skills/shipping-contract/SKILL.md`](skills/shipping-contract/SKILL.md) has the procedure.

The preset is the single source for the shipping skills, contract and agents; the former dotfiles
copies are retired and their policy-only rules live here (#1560). `code-review` step 4 defines the
required review slots (`WORKER-CORRECTION` vs `PARENT-ADMISSION`) and lightweight substance checks.
`PARENT-ADMISSION` requires both axes and the parent critic, plus `review-coherence` in `Parent design critic` when objective coherence/design triggers fire (new module/script/CLI/CI/action/config/public interface, `>5` changed files, `>250` net added lines, or cross-cutting persistence/concurrency/auth/orchestration/wire-format changes). Permitted workers with `review-coherence` in `allowed_subagents` may also run `review-coherence` when those triggers fire. A worker critic never fills a parent slot. `review-coherence` flags misplaced package ownership and cross-boundary duplication as `[blocking]` (for example, package-specific setup, CLI, config, or state logic added as a root script under `scripts/` instead of extending its owning package seam), requiring removal of the misplaced mechanism rather than local constant synchronization, path/env alignment, or drift-check tests. In `settings/defaults.json`, `review-standards`, `review-spec`, and `review-coherence` route to `@review-standards`, `@review-spec`, and `@review-coherence` by default (unpinned in frontmatter). Corrective deltas can
authorize fixes and compose with a prior accepted `whole` round on ancestor history to satisfy admission when follow-ups are minimal or mechanical; substantive changes or rewritten history require a fresh `whole` round.
`get-it-merged` treats a required merge queue as deferred admission, dispatches parent critics
independently of axis status, and verifies them before adjudication; critic reuse requires
matching mode, both bases and HEAD. Shared critic, disposition and tracker rules stay in `shipping-contract`; the skills add only their distinct procedure. `ship-issue` keeps the test-first, mutation-check and self-review implementation rules. The
architect requires a concrete change case for each candidate and explains what it would not change.

A future configurable role is not permission to silently substitute reviewers.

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
  existing global copy of the eleven skills (including the `mattpocock/skills` copies of the vendored ones and its `code-review`, which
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

The package contract installs the inspected archive and checks that Pi loads the extension, code-review skill,
orchestrator prompt and theme. The reviewer and specialist suites under `tests/host/` exercise child tools,
denied operations and agent discovery using actual sessions.

## Development

From the repository root:

```sh
make install
make prek
make -C packages/preset check
```

- `tests/scenarios/`: footer scenarios configured for the shared stock `InteractiveMode` host and mode-correct headless binds, run under Vitest and Bun; no live model calls.
- `createExpandedFooter({ clock, timeZone, homeDir })` optionally injects one clock, an IANA zone pinning reset labels, and a home for cwd presentation (all default to process values) for deferred startup, quota polling/staleness and cache expiry. Its local `FooterClock`/`TimerHandle` interfaces mirror `packages/session-kit/src/clock.ts`: `now()` reads time; `setTimeout()` and `setInterval()` return handles owning `cancel()`. The default uses unreferenced real timers, 60s polls, 12s replies and the 50ms cache repaint margin.
- `tests/*.test.ts` and `tests/fixtures/` are checked by strict TypeScript, including the migrated footer helper assertions. Everything under `src/` and `tests/` is Biome-formatted.
- The footer provides the optional factory/clock seam and routed physical model/thinking labels. `src/footer-quota.ts` additionally drops OpenAI 5h, shows Anthropic 5h only when reported, adds reset times, router window-identity handling and width-fitting rows; `src/footer-cache.ts` remains byte-identical. The migrated helper tests use static sibling imports and Vitest instead of `node:test`.
- All live dotfiles helper assertions exist here, except the OpenAI 5h and quota row-text expectations, which this package deliberately superseded (see the quota row above). `tests/footer-render.test.ts` adds previously uncovered usage-entry totals, token-format boundaries, subscription detection, context warning thresholds, cwd/status handling and model labels. Footer-only adoption is independent of the deferred full profile split (#21). Retire duplicate local footer files through the configuration manager during explicit activation, not by loading both implementations.

Discovery tests import Pi under a disposable environment, then redirect `HOME`, `USERPROFILE`,
`PI_CODING_AGENT_DIR`, `TMPDIR`/`TMP`/`TEMP`, `XDG_*` and `PI_OFFLINE` into a per-test temporary
directory (restored afterwards) and pass the agent dir explicitly.

## Changelog fragments

Add `changes/<issue>.<category>.md` instead of editing the shared Unreleased block.
Use the [one-line fragment grammar](https://github.com/nredd/pi-harness/blob/main/packages/subagents/README.md#changelog-fragments), including
its matching issue link. From the repository root, `make check-contracts` validates
all packages and `make fold-changelog PACKAGE=preset` folds this package only.
See the [release contract](https://github.com/nredd/pi-harness/blob/main/docs/releases.md#changelog-fragments).

The npm package ships `CHANGELOG.md`, not `changes/`. A release cut from `main` without
a fold omits pending fragments from the shipped changelog. Commit the fold before tagging.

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
