# pi-subscription-router

`router/<profile>` virtual models route requests across configured subscription models using cached
quota, confirmed exhaustion and explicit per-profile policy. Start with [installation and configuration](#standalone-use),
then [reset/recovery commands](#reset-schedules-and-free-codex-resets) or [routing policies](#routing-policies-v1).

Published to npm as `@nredd/pi-subscription-router` (public). Releases from `0.4.0` use signed package
tags, npm provenance and tarball/checksum/manifest releases through the monorepo
[release workflow](../../docs/releases.md); earlier versions were published manually without provenance.
Use the [monorepo development commands](../../README.md), not the archived standalone repository.

## Development

Tests live in `tests/`, with non-test code and data in `tests/fixtures/`. Shared clocks and
recording Pi doubles come from `@nredd/pi-test-lib`. The byte-pinned legacy oracle in
`tests/fixtures/legacy-oracle/` must never be edited or regenerated; root Biome disables
formatting, linting and assists there. Snapshot provenance and oracle rules are below;
`tests/policy-compatibility.test.ts` and `tests/policy-differential.test.ts` keep warning headers.

Headless session scenarios use `@nredd/pi-test-lib/harness`. The graph tests follow the router
suite through its shared helpers and reject the real fork-only `tests/inprocess/footer-router.test.ts`
graph. The fixed 494-case Node/Bun scope for the pinned fork and stock Pi `1.5.2` is the router
suite minus these four `tests/scenarios/` files, which still run in the full fork suite:

- `core-settle-cancellation.test.ts` is a core-only contract check with no router: an active-run `ctx.signal`
  in `agent_before_settle` that aborts while a handler awaits. It documents what a re-enabled settle
  handler would need; the router no longer registers one (see "Cancellation ownership").
- `ownership.test.ts` needs requester-owned selection state so a pin, profile switch (including
  away-and-back), shutdown or abort invalidates an in-flight retry confirmation.
- `recovery.test.ts` runs the retry-recovery cases and pins that a terminal error stays inert.
- `shared-runtime.test.ts` needs retry routing to carry the requesting session and its durable
  model changes, even if only a sibling session loaded the router extension.

The portable reset scenario exercises real session reload and command rebinding. The RPC UI
double used by the Codex-reset scenario does not mount a terminal.

The footer integration still uses the preset's `FooterFixture` and fork-only
`@earendil-works/pi-coding-agent/testing/interactive`. That host needs the core testing harness,
`AgentSessionRuntime`, `FooterDataProvider`, `KeybindingsManager`, `InteractiveMode.init/stop/flushRender`
and the interactive option hooks (`keybindings`, `footerDataProvider`, `prepareTools`, `onInput`,
`onEditorSubmit`). It renders through `VirtualTerminal` from `@earendil-works/pi-tui/testing`,
`TUI.flushRender` and `@xterm/headless`. It is not part of the stock scope.

### Cancellation ownership

**Settle recovery is disabled (#1720).** The router registers no `agent_before_settle` handler: it never
confirms a quota error at the settle boundary, omits a failed message or requests a continuation, so the original
error stands and only a fresh user request retries. Likewise a route without a provable requester context writes no
`router:decision` entry (the decision stays in memory for `/router status`); only the requester a route carries
writes. Neither depends on `ctx.signal`: its presence does not prove cancellation safety. The removed handler and
`src/recovery.ts` (with their unit tests) are at immutable commit `3a0df3a9e71f987bf27d410bd514933a44078e9f`;
re-enabling needs a host measurement of abort, requester-ownership and late-confirmation behavior. Retry routing
(`reason: "retry"`) still confirms inside `route()` under the selection guards in `tests/scenarios/ownership.test.ts`.
The real-child in-process proofs (`tests/inprocess/router-*.test.ts`) were written for the retired contract and
are not yet reconciled (#1720).

### Route-only definition (#1720)

For a host that registers the virtual model itself through the public `ModelRuntime.registerVirtualModel` with no router
extension loaded (`extensions: false`). Import by path (`@nredd/pi-subscription-router/src/route-snapshot.ts`,
`.../src/route-only.ts`): both modules and everything they import have no runtime import from the Pi host.

1. **Authority.** The full router in the parent answers `router:rpc:profile` on the extension event bus with a
   `RouteSnapshot`: the profile exactly as that instance loaded it (complete policy included), the declarations of its
   chain providers, and a SHA-256 digest of both. `requestRouteSnapshot(bus, profile)` collects replies for a short window and
   throws when nobody answers, the profile is unknown, replies conflict, or a snapshot does not match its digest. Several
   copies of the router that agree are accepted. The bus is shared by all extensions in the process: this detects
   corruption and ambiguity between trusted extensions, it does not authenticate against a hostile one. The router never
   reloads config for a child.
2. **Persistence.** The host stores the snapshot (JSON) in its own session and passes it back on reload and resume
   (`verifyRouteSnapshot` re-checks it).
3. **Definition.** `createRouteOnly({ snapshot, host, sessionManager })` returns the `VirtualModelDefinition` (name is the
   plain profile name, no identity marker) and the exact ordered physical `targets`; the host validates every target and its
   auth before registering. It registers no tools, commands or handlers and writes no session entry.
   - `host.resolve(provider, id)` names the session's own authorized model; any target that resolves to nothing makes
     `route()` throw (no substitution). `host.apiKey` is asked only for providers of the targets.
   - Route state is the stock branch state `{ v: 1, authority: <digest>, decisions }` (last 5 decisions). A resumed branch
     whose state came from a different snapshot (changed policy or strategy, reordered chain, different declarations) or
     from anything that is not route-only state is refused, never overwritten. No cache is keyed by a session.
   - A retry captures the durable `model_change` identity of the caller's `sessionManager` and its signal, so a pin,
     another profile, away-and-back, a stale manager or an abort refuses it. A provider denial on retry latches the provider
     and throws, so there is no second dispatch.
   - Construction needs this process's shared quota and denial evidence, which only the full extension creates; that
     evidence is the only state shared with other sessions.

Not detectable here: stock replaces a duplicate virtual definition silently and exposes no getter, so a replacement is
caught only when the replacing definition has already written state under another authority. A host must register last
after every bind. The stock behavior assumed above (route call order, `request.failed`, branch state persistence) is not
measured.

### Legacy routing receipts

**Archived fork baseline.** `tests/policy-compatibility-edges.test.ts` and its snapshot pinned the fork-era
registrant `router:decision` writes and settle recovery, which the router no longer does. Both were removed
unchanged from the live tree, not regenerated. The bytes are preserved at immutable commit
`3a0df3a9e71f987bf27d410bd514933a44078e9f` (`packages/subscription-router/tests/`): test blob
`7d355a210ba77b788b457d5c7c8bb43b17e1ed49` (sha256 `b69fe4ed...f75b`), snapshot blob
`479f159bf047de014f1ede6e4181188791d3caae` (sha256 below, unchanged). They are executable only against the router
source of that commit, on a fork host, through the standard baseline: a detached worktree at that SHA, the same
`npx vitest run tests/policy-compatibility-edges.test.ts` without `-u`. The live decision-content goldens
(`policy-compatibility.test.ts`, its snapshot and the differential oracle) are unchanged and compare no write sink.
This change has not executed the baseline.

Both golden suites use the original implementation at
`1e93038cffd4d2ca92ffd7bc8edeeebce389890d`, not expectations generated by the policy compiler.
Both suites have been reproduced in a detached worktree at that exact immutable base.
The original suite and its committed snapshot were copied there, then run *without* updating it:

```sh
JITI_FS_CACHE=false npx vitest run test/policy-compatibility.test.ts
```

The old implementation passes that snapshot unchanged. This is reproducible evidence, independent
of the original capture chronology. The extended suite was also run on that immutable base:

```sh
JITI_FS_CACHE=false npx vitest run test/policy-compatibility-edges.test.ts -u
```

These commands use the historical base's `test/` directory, not the current `tests/` layout.
That old-base run wrote three snapshots, with all three tests passing. The resulting snapshot was
copied back unchanged; both compatibility suites then passed against the policy implementation
without snapshot updates. All observations, credentials and errors are synthetic.

SHA-256:
- `policy-compatibility.test.ts.snap`: `2443a743de81c2170ea4ac1ed35133cfcb555520b4d30ca6588d45a12fa59a01`
- `policy-compatibility-edges.test.ts.snap`: `182e2d8c55c97a042d67ea373e51e4b03fb6e7a6fa781845060aef6c23800959`

The independent, verbatim merge-base oracle in `tests/fixtures/legacy-oracle/` adds a fixed-seed 4,096-case
differential property over random snapshots, tracker marks, incumbents, request reasons and retry
outcomes. Git blob pins prove the reference source is unchanged; the oracle never delegates to
production selection/routing. No new generator dependency is required.

The receipts include route/thinking, legacy parsed omissions, complete decision JSON/text, complete
status output, confirmation reads, tracker marks, admission/recheck hints and failures across all
legacy strategies. Edge cases include numeric hysteresis/roundoff, missing timing, exact/past resets,
stale-grace boundaries, family/provider overlap, all-blocked multi-window hints, overlapping exact
confirmations in both completion orders, partial output and cancellation. Do not update these against
a refactored selector to make a regression pass.

### Immutable legacy oracle

The six files in `tests/fixtures/legacy-oracle/` are verbatim copies of
`packages/subscription-router/src/` at merge base `1e93038cffd4d2ca92ffd7bc8edeeebce389890d`.
Their relative imports resolve entirely within this fixture: neither selection nor routing delegates
to production code. The snapshot includes its config, quota-window matching/decisions and tracker
dependencies so production changes cannot silently change the reference implementation.

`tests/policy-differential.test.ts` pins every Git blob ID, then compares `pick`, `route`, `admit`,
selection, decision bytes, dependency-call order and tracker changes over 4,096 fixed-seed states.
No fast-check dependency is needed. Do not edit or regenerate this oracle when production changes.
The root `biome.json` override disables formatter, linter and assists for this exact fixture path
because any tool rewrite would violate the byte pins.

## Standalone use

The packed tarball is self-contained: Pi host modules (`@earendil-works/pi-*`, `typebox`) are `*` peers supplied by Pi, there are no runtime dependencies and no sibling plugin is required. Verified by installing the tarball alone and running it in exact stock Pi 1.3.0 (`make check-package-contracts`). Optional fork integrations (subagents, Plan mode) are absent in that setup; the exercised behavior does not need them.

`router/<profile>` virtual models for pi (>= 0.99) that route across included subscription quota.
Each profile has a chain of physical models and an optional routing strategy. Ordered routing
(default) picks the first eligible model. Balanced routing spends fresh cached quota according
to remaining capacity and reset timing, without adding network reads or changing quota blocks.

Install:

```sh
pi install npm:@nredd/pi-subscription-router
```

Config lives in `<agentDir>/subscription-router.json` (`~/.pi/agent/` by default). No file means
no virtual models. An invalid file is rejected whole and reported on session start.

```json
{
  "profiles": {
    "default": {
      "chain": [
        { "model": "anthropic/claude-sonnet-5-5" },
        { "model": "openai-codex/gpt-5.6-terra", "thinking": "high" },
        { "model": "anthropic/claude-sonnet-5" }
      ]
    }
  }
}
```

Before configuring a chain, review the [provider expectations](#chain-entry-provider-expectations)
for API-key-backed and consumer-subscription-backed entries.

The shipped [cheap profile](examples/subscription-router.json) is opt-in: merge its `profiles.cheap` into this file to register `router/cheap`. It uses `strategy: "ordered"`, Haiku 5.5 then GPT 6 Luna, and `exhaustionPolicy: "wait"`. This keeps dispatch inside the inexpensive model class and prefers the first healthy entry, rather than letting headroom reorder the chain. It never borrows `default`, `deep` or `review`; if both are exhausted admission parks or fails under the ordinary policy. Models and pricing are explicit configuration, not a live price catalog. Nothing is installed or registered just by importing the router.

The shipped [frontier profile](examples/subscription-router.json) is opt-in the same way: merge `profiles.frontier` to register `router/frontier` for the hardest design and architecture work, which skills and agents reach as `@frontier`, never by model id. It uses `strategy: "balanced"`, Fable 5.1 and GPT 6 Astra, `exhaustionPolicy: "wait"`, no `maxWaitMinutes` and no `thinking` pin. The two are peers, so headroom picks rather than chain order. It never borrows `deep`, `default` or `review`; if both are exhausted admission parks or fails under the ordinary policy. Fable is not free headroom: it spends the provider-wide Anthropic `five_hour` / `seven_day` windows that `default` and `deep` share, and is also capped by its own Fable-scoped weekly window (`seven_day_fable`, below).

- `strategy` (`"ordered"` default, or `"balanced"`) selects chain-order routing or reset-aware balancing. Opt in per profile, e.g. `"strategy": "balanced"`; arbitrary chain lengths and providers work, unknown collectors remain usable fallbacks
- `exhaustionPolicy` (`"wait"` default, or `"fail"`) says what a dispatcher that can wait (pi-subagents background jobs) does when every quota-eligible entry is exhausted: park until the earliest reset, or fail now. `maxWaitMinutes` (default unlimited) caps how far ahead a reset may be waited for, and a reset that is unknown always fails. Foreground requests cannot wait and fail either way
- `thinking` pins that entry's level. Without it the selected level passes through
- With `enabledModels` / scoped models, add `router/<profile>` there too

Versioned policies are explicit opt-ins: `policy: {"version":1,"kind":"strict-priority"}`
provides unconditional chain priority at allocation boundaries; `remaining-balanced` balances the
binding raw remaining percentage, not reset-normalized headroom. A bounded `lexicographic` form,
continuation stickiness and configurable prompt margin are also available. Do not combine `policy`
with `strategy`. Semantics, schema and cached `/router explain <profile> [--json]` diagnostics are
[here](#routing-policies-v1); opt-in examples are [here](examples/policies.json). Existing examples and
legacy strategies keep their behavior and serialized decisions.

### Provider declarations

Optional top-level `providers` entries are keyed by Pi provider ID. `collector`, `evidence`,
`fallbackOnReadError` and `failure` apply now (see [confirming evidence](#confirming-evidence));
`label` (#1403), `quotaGroup` (#1405) and `windows` (#1401) are validated and loaded but not applied yet ([design decisions](#design-decisions)).

Merge declarations from [here](examples/providers.json) into an existing config, keeping its
`profiles`. The example's `profiles: {}` registers nothing. No declarations are installed by default.

- `label` takes both `full` and `compact` display names. `quotaGroup` opts providers into shared
  exhaustion marks: set the same group on each provider that really shares quota. Leave it unset
  to keep marks separate, including API-key and Vertex identities.
- `windows` declare `requests`, `tokens` or `usd` limits. A rolling window needs positive
  `durationMinutes`; a calendar window needs `resetRule` with `at` (24-hour `HH:MM`),
  `timeZone` (a named zone, not a bare abbreviation except `UTC` or `GMT`) and `every: "day"`.
  Use a rolling window of `10080` minutes for weekly quotas; weekly calendar resets are deferred.
  Use a number for provider-scope `limits` or an object keyed by exact model ID for model scope. Omit the limit
  if unknown. The Google example declares no project-specific limits and no Vertex windows.
- `collector.id` names a registered collector, not a URL or a module path. Use lowercase
  kebab-case starting with a letter, at most 64 characters. Omit it to select
  by provider ID. `collector.options` is an opaque object for that collector. No Google OAuth
  client is shipped; the built-in `antigravity` collector reads the credential Pi's
  `pi-antigravity` provider already holds (see [here](#antigravity-collector)).
- `evidence` lists unique adapter IDs in order: `read`, `failure` and `observed`.
  `fallbackOnReadError` opts in to continuing after a failed read; `failure` can declare
  `parser`, `minHintSeconds` (non-negative), `repeat` (`count` and `withinMinutes`) and
  `maxBlockMinutes` (at most 1440). `minHintSeconds` sets the hint floor: 60 seconds by default, and
  a lower value lets shorter hints mark. A higher value only narrows what the `failure` adapter
  infers: the never-mark line stays at 60 seconds, so a collected provider still reads a longer hint. `maxBlockMinutes` only lowers: the 24-hour and 60-minute
  caps and the billing and unknown-shape backoff. `parser` is accepted, but one
  classifier reads both generic and Google RPC bodies. `observed` is skipped until the request
  ledger lands (#1401).

The [schema](schemas/subscription-router.schema.json) rejects unknown keys inside provider
settings except inside `collector.options`. The loader also checks that `timeZone` is known
by `Intl`. Configs that omit `providers` keep their existing behavior. `providers` is now a
reserved root key: an invalid value such as `null` rejects the whole file, so no profiles
register. Other unknown root keys are still ignored.

### Design decisions

Owner decisions for the provider-agnostic router (2026-11-21, #1398; re-derived slice list [here](https://github.com/nredd/pi-harness/issues/1398#issuecomment-7122570197)). Each holds today unless an
issue is named:

- Evidence chain: a mark needs evidence, and a fresh read is one adapter of several. Decision
  record 1 is in [confirming evidence](#confirming-evidence)
- Inferred thresholds (the `failure` adapter, which runs only when the evidence chain reaches
  `failure`; full rules in [confirming evidence](#confirming-evidence)): a daily token wall, a 10-minute
  spend window, a retry hint of at least `minHintSeconds` (default 60), or a 402/billing code or
  affirmative payment-exhaustion failure marks on the first failure; a bare quota status marks the
  model on its second distinct failure within 10 minutes with no success between (`failure.repeat`
  can override `count` and `withinMinutes`); a per-minute limit never marks. An inferred mark lasts
  at most 24 hours for a daily limit and 60 minutes otherwise (`failure.maxBlockMinutes` can only
  lower these caps and the 5-minute doubling backoff); read-confirmed marks use the provider's
  reported reset (or the 5-to-60-minute backoff when none is reported)
- Auth failures (401/403) surface to the caller and never create quota marks. A credential-level
  service denial is handled separately (see [terminal provider denial](#terminal-provider-denial)).
- Collectors register across extensions through the versioned registry in
  [collector extensions](#collector-extensions)
- Credit and overage `pools` are display-only. In collector readings (`UsageService.decisionFor`),
  only percentage windows block; a live confirmed mark (inferred or read-confirmed) still blocks
  in `Router.quotaFilters` before `decisionFor` runs, even when the cached snapshot has
  `credits.unlimited: true`. Of `credits`, only `unlimited` affects collector decisions and scoring
  (it prevents `decisionFor` from blocking on windows and scores as `unlimited` while the snapshot
  is fresh; expired/stale snapshots never score as `unlimited`), and a balance never bypasses a
  window
- Decision record 2, persistence: inferred marks and the request ledger persist under
  `<agentDir>/router-state/`, eventually consistent across processes, and bad state fails open.
  Read-confirmed marks stay in memory only. Not built yet: marks live in memory (#1402, with L8
  reload) and the ledger does not exist (#1401, with declared `windows`, `observed` and L5 early
  clear)
- The router atomically writes cached quota readings and active blocks to
  `<agentDir>/router-state/v1/view.json` for `/stats`, without triggering provider requests. The
  disk view contains only fields used by `/stats`; the v1 RPC is unchanged. Each provider row is
  capped at 256 KiB and the complete file at 1 MiB (the `/stats` reader cap); when a provider
  reading exceeds either budget, its active blocks are still kept if they fit, later rows that fit
  are still admitted, and a publisher replaces the prior file with that bounded view (or `[]` when
  its last entry is invalidated or no rows fit, while a cold publisher with no fitting rows
  preserves the prior file). Broken or blank collector display metadata falls back to the provider
  ID without skipping unrelated providers. Gemini appears when an `antigravity` collector supplies
  usage.

  Limits:
  - Pi processes sharing an agent directory are last-writer-wins. A cold process preserves the
    previous file until it has data to publish. After the original publisher exits, `/stats`
    ages its readings to stale and shows blocks until their actual provider `until` deadlines.
    #1440 tracks a lease design with writer-owned views and retrieval-time selection.
  - When the file budget runs out, later providers or blocks can be dropped without a
    reader-visible truncation indicator (#1440).
  - Labels, families and `display.full` come from trusted in-process collectors. Built-ins are
    fixed, but a custom collector returning account text as a label will persist it. #1440
    tracks persisting only router-owned public labels.
  - An interrupted write can leave a harmless `.view-*.tmp` orphan. Delete it by hand once the
    writer is known to have exited.
- Not built yet: live v2 `router:rpc:usage` views and applied `label`
  (#1403), applied `quotaGroup` and the access-flip rule (#1405), an end-to-end third-party
  collector proof (#1404)
- Decision records live in this README and in commit bodies, not `docs/adr`

### Routing with legacy strategies

- Ordered `user`, `direct`: first eligible entry, unchanged
- Balanced `user`: highest-ranked eligible entry, with incumbent hysteresis below
- Balanced `direct`: stays on the eligible previous model when supplied, otherwise uses the balanced pick
- `continuation`: stays on the model that last answered, unless unavailable or quota-blocked; balancing applies only when it must leave
- `retry` (upstream auto-retry, e.g. a 429): runs the provider's [evidence chain](#confirming-evidence). Confirmed -> mark and advance. Otherwise retry the same model
- All blocked: the request fails with the earliest known reset

Balanced scoring (conditional fairness guarantees and exclusions [here](#quota-fairness-contract)):

- For each applicable provider/family window, `remaining = 1 - usedPercent / 100`, `timeLeft = clamp((resetAt - now) / durationMs, 0.05, 1)`, `score = remaining / timeLeft`. The tightest (minimum-score) window limits the model. Past/equal reset windows are ignored; missing usable reset/duration uses `timeLeft = 1`
- Fresh unlimited ranks above measured, then missing/failed/empty/non-applicable usage. Ties retain chain order. Usage whose snapshot is at most `STALE_GRACE_MS` (15 min, `src/selection.ts`) old, measured from retrieval (about 10 min past the 5 min TTL), still scores as measured, flagged `stale` in status and the decision log, so a child's first route is not biased to `chain[0]` by a racing background refresh; older stale usage is fallback. Stale unlimited is never unlimited
- New prompts keep an eligible measured incumbent unless the challenger is *strictly* more than 20% better (floating-point normalization and boundary roundoff are treated as a tie, including near-exhausted windows). A measured challenger promotes an unmeasured incumbent; if all are unmeasured, the incumbent stays. Fresh unlimited promotes measured and remains sticky
- The same pure scoring and cached selection feed routing, recovery, admission and status. Scores never block quota, fetch data, or enter the system prompt. Adding a provider needs only a normalized collector and chain entry, not another algorithm

Eligibility never hits the network. An entry is skipped when a confirmed block covers it, when
cached usage already shows its window exhausted, or when it has no credentials. Stale or failed
usage fails open, except stale data whose known reset is still ahead. Each fresh read anchors
accepted reset timestamps to monotonic time. Cached reads (including after failed refreshes)
and confirmed blocks advertise the remaining wait in the current wall clock without rewriting
the provider timestamp. A wall-clock step forward can shorten that wait; stepping back cannot
extend or revive it.

Limits:

- A clock already skewed when the read starts can still misstate the initial wait.
- Reads are ordered by initiation sequence, and a cached or in-flight read counts for a failure only if the
  wall clock advanced at least as far as the monotonic clock since it began (200 ms slack). That catches a
  net single-direction rollback (it costs an extra read, never a false confirmation). It cannot see opposing
  wall steps around a failure (e.g. back 60 s, failure, forward 60 s): net advance then equals elapsed time, so
  a read from before the failure can be credited. A rollback within the slack can misorder likewise
  ([#1462](https://github.com/nredd/pi-harness/issues/1462) tracks the remainder).
- Elapsed time is measured by the process's monotonic clock. If it pauses during sleep, cached
  freshness and no-reset backoff can outlast their nominal real-time durations; known resets can
  also stay blocked past real expiry after a rollback. `performance.now()` and `process.hrtime()`
  are not verified suspend-inclusive on macOS ([#1447](https://github.com/nredd/pi-harness/issues/1447)).
- `subagents` parks live quota waits against elapsed time using the admission RPC's relative `waitMs`
  budget. On restart it revalidates each saved park with `refresh: true`, but an `ok` reply is not
  proof (inferred marks are memory-only and a failed provider read admits), so it keeps waiting for
  the saved target while that is still ahead; only a fresh refusal re-parks from `waitMs`.

Blocks are per `(provider, family)`: the Anthropic `seven_day_sonnet` window blocks Sonnet and
leaves Opus eligible. Anthropic reports some model caps only in its `limits` list, e.g. Fable as
`{ "kind": "weekly_scoped", "scope": { "model": { "display_name": "Fable" } } }` with no
`seven_day_fable` key. Each becomes a 7d `seven_day_<family>` window for the lowercased display name
(skipped when that is not one token, when the top-level key already reported it, or when a non-null
`scope.surface` or `scope.model.id` narrows the cap), so an
exhausted Fable cap blocks `claude-fable-*` and leaves Opus and Haiku eligible. An id- or
surface-scoped cap is not enforced (fail-open): a 429 against it still falls through the normal
retry path. A known collector reset uses the projected deadline above. Without a reset, a
confirmed block backs off 5 minutes, doubling up to 60. Each reading's five-minute freshness
and confirmed no-reset backoff use process-monotonic elapsed time, not wall-clock jumps. Once observed expired,
they cannot be revived by a clock rollback. A single verdict (`isFreshReading`; observing it latches the elapsed budget) decides freshness at every
exit: cache reuse, a read that completes (one that resolves after its budget is returned `stale`, never
`available`), the deadline fallback, the commit of a no-reset block (its freshness deadline is separate from the
new block's backoff), and scoring. The verdict travels with the snapshot, so another loaded copy of the module
agrees across a wall-only step; only timestamp-only snapshots fall back to `wallFresh`. Scorers
(`scoreQuota`, `evaluatePolicy`, `remainingMetric`) take the caller's captured observation (`fresh`) and
never read a clock for it. Failed refreshes still make cached usage stale.

The `read` adapter ([confirming evidence](#confirming-evidence)) needs live data read after the failure: a cached or in-flight read from before the
error's timestamp doesn't count, while simultaneous failures still share one request. A failed or
backed-off read confirms nothing. If a later failure supersedes an in-flight read, earlier callers
follow the newer read (or its fresh cached result), rather than treating supersession as failure.
If that newer read is unavailable, an earlier caller may use its own successful snapshot started at
or after its `notBefore` boundary. This fallback never writes shared cache or backoff state: the
newer failure's backoff remains in force. A newer successful snapshot remains authoritative.
At the caller's 20-second deadline, a still-pending newer read cannot hide already completed live
evidence: the caller uses the newest qualifying success in its supersession chain (or cache).
Cancellation never uses this fallback, and neither deadline fallback nor supersession extends the wait.
Confirmation evaluates that exact returned snapshot, not a potentially different shared cache entry.

### Terminal provider denial

When the router receives a `403` with a recognized affirmative service denial for the credential,
rather than a temporary error or permission refusal for a request or model, it latches the provider
and surfaces a fixed diagnostic instead of the response body. Later router selections and admission
checks skip that provider across profiles, including sticky continuations. Collector refreshes are
blocked, and reads recheck the latch before publishing or returning superseded evidence. Codex reset
sessions also recheck it before handing off credentials. Other providers stay eligible.

Denials have no timer or quota reset. Pi processes sharing `<agentDir>` share local markers under
`<agentDir>/router-state/provider-denials/`. Markers contain no response bodies or credentials.
Only an explicit `/router reset` clears these markers (along with local quota blocks); it does not
change provider state. If the marker cannot be written, the process keeps the denial in memory.
If the shared marker store cannot be read, routing fails closed for all providers until it is readable.
Each detecting process keeps its own latch, so reset must also run in each such process. If writing a
marker fails, other processes cannot observe that denial and the cross-process guarantee does not apply.
There is no shared coordinator, so a reset racing a new denial in another process can delete that
denial's marker. Unrouted physical dispatches are outside the router latch, including
a requester that never loaded this extension: it can receive a denial the router never sees.

Known limits: core can retry with a fresh command-supplied credential before the router sees a 403,
and a routed request can cross the final send boundary after another session latches a denial.
These core boundaries are tracked in [#1658](https://github.com/nredd/pi-harness/issues/1658).
Some core transports can also discard HTTP status before the router receives an error; the router
cannot classify a statusless error as a 403.

### Confirming evidence

Decision record: marks need evidence, and a fresh usage read is one of several adapters. This
replaces the old rule that only a fresh read may mark: without it a metered provider, or a
collected provider used with an API key, never failed over.

Decision records (owner, 2026-11-23). The C9 rule has a test that fails if it is widened or removed;
the others rest on the named existing tests (S15, the failure classifier rows, the L7 dedupe test):

- C9 (commit only while the requester's selection is current) applies to inferred marks only. A
  read-confirmed mark is shared provider state and is written whether or not the requester's
  selection is still current (after a pin or profile switch). A cancelled request (aborted signal)
  writes no mark of either kind
- A weak match never reads (S15): it is never confirmed, so a collected provider's read never
  runs for it
- Unlisted wrapper labels are ignored by design: `Gateway error (503): Daily quota exceeded` is
  prose and reads as daily. A status counts only from a leading status or a wrapper listed in
  `PREFIXED_STATUS` (`src/failure.ts`), so a new core wrapper label must be added there
- An explicit per-minute limit, unquoted or structured, beats a 402 or billing wording; a quoted
  value (`402: payment required for plan "PerMinute"`) stays billing
- Dedupe follows L7: a failure keyed by model and message timestamp counts once while its mark
  is live. Dedupe never compares `markedAt` with the failure time (`markedAt >= evidenceAt`),
  which would drop a distinct failure that happened before the first confirmation finished.
  `markedAt` is provenance for the status views only

Never-mark rules run first, for every provider: an auth (401/403), 5xx, transport, safety,
per-minute or weak failure is never confirmed, whatever its wording, so not even a collected
provider's read can mark one. Per-minute means an explicit per-minute window, which beats billing
and daily wording in the same error (against billing only a structured window or unquoted wording:
`402: payment required for plan "PerMinute"` stays billing), or a hint under 60 seconds (under `minHintSeconds` when that
is lower). Weak means the gate matched with no quota verdict, e.g. `processed 429 tokens` (S15).
Affirmative window exhaustion prose is a verdict, not weak: Anthropic streams statusless
`You have reached your weekly usage limit` or `5-hour limit reached`, so a usage, weekly, 5-hour
or session limit followed by reached/hit/exceeded (or reached your ... limit, unnegated) reaches
the read, and without a usage source counts as a bare quota status.
A status counts only in leading (`429: ...`) or core's wrapper position, `<provider> API error (<status>): `,
`OpenAI Decisions error (<status>): ` or `llama.cpp error (<status>): `;
any other parenthesized number, e.g. `Request ID (402)`, is prose. Error types such as `SAFETY` or
`UNAVAILABLE` veto only as a structured field or at the start of the message; inside a quota
message they, like free-text words such as "blocked", are not negative evidence.

Then each provider runs its `evidence` chain in order, default `read` then `failure`. An adapter
blocks (mark), clears (authoritative "not blocked", stop) or abstains (ask the next one):

- `read`: the fresh usage read above. An available read blocks or clears, so a collected
  provider keeps read-only confirmation. No collector, or an API-key credential (`sk-ant-api...`
  on `anthropic`), abstains: only then may the failure infer. Every other read clears unless
  `fallbackOnReadError`: failed, stale, older than the failure, without a usage credential, or
  from a collector replaced or retired during the read
- `failure`: classifies the failure text. A daily window token marks the model on the first
  failure until the next 00:00 `America/Los_Angeles`, at most 24 hours. A retry hint of at least
  `minHintSeconds` (default 60) marks it until the hint, at most 60 minutes, and a 10-minute spend
  window until it ends. A 402, a billing error code (`billing_hard_limit_reached`,
  `insufficient_credits`, ...) or affirmative payment exhaustion (`payment required`,
  `credits depleted`, `insufficient credits` or `balance`, `credit balance is too low`,
  `billing hard limit`) marks the whole provider with the 5-minute doubling backoff. Wording
  inside a quoted value or a 4xx validation error, e.g. `Invalid enum value 'insufficient credits'`,
  never does, nor does a bare mention of billing, e.g. `Invalid billing address`. A bare quota status marks the model with that backoff on
  its second distinct failure within 10 minutes, with no success between. A failure at or before
  the model's latest success never counts or marks, however late its confirmation finishes. Auth
  errors surface as they are

A deadline is measured from the failure: a hint or window reset that already passed when
confirmation finishes writes no mark, and only a decision without a deadline backs off. One
failure, keyed by model and message timestamp, counts once: confirmed twice, e.g. by racing
requests, it neither adds a repeat nor grows the backoff, while distinct failures count separately
even when both precede the first confirmation. Late or weaker evidence never shortens a live
inferred mark: an older 95 s hint confirmed after a newer daily 429 counts, but the daily deadline
stays. The deadline check and the write share one clock sample. Cancellation during the evidence
wait writes nothing, and an inferred mark is committed only while the requester's selection is
still current, checked right before the write on the retry path (settle recovery and the
partial-output mark were retired by #1720). A read-confirmed mark is shared provider state and is written regardless. Inferred marks carry `evidence: "inferred"` plus `expiry` (`hinted`, `window-reset` or
`backoff`) and `cause` (`quota` or `billing`); their window names start with `inferred:`, so the
display surfaces (`/router status`, `subscription_usage` and `ChainExhaustedError`) say so.
Admission only honors the mark: it reports eligibility, the mark's reset and wait advice, not its
provenance. Read-confirmed marks carry none of these fields. A fresh read never clears an inferred mark. `/router reset` clears marks
and failure counts. Inferred marks live in memory only for now (#1402).

Terminal quota errors (`insufficient_quota`, billing, `subscription_sharing_usage_limit_exceeded`) are not
retried upstream and end the run. Since #1720 the router does nothing at `agent_before_settle`: no confirmation,
no omission, no continuation, no mark, no notice. The original error stays in the transcript and the next user
request routes afresh from the unchanged evidence. Router quota failover (the retry route) refuses failed messages
containing nonempty text/thinking or any tool call: emitted output cannot be retracted safely, so retry
explicitly. Core's same-model transient retries and recoverable length/overflow retries are unchanged,
including partial attempts core already omitted. Prior successful tool turns remain in context and are not
re-executed.

Continuous failover requires a routed binding, e.g. a subagent tier `deep: ["router/deep"]`.
A static list of physical tier members selects once at admission; neither that list nor a manual
physical pin gains implicit cross-provider recovery. A routed child keeps its agent/session,
virtual selection, tools and completed results. Actual physical response/activity metadata and
effective thinking follow the destination; core retains responsibility for thinking clamping,
context limits and compaction. Failure to compact does not authorize truncation or tool replay;
a provider context error remains explicit if ordinary core recovery cannot finish.

The default remains hybrid: cached eligibility before each request and evidence after
quota-looking failures. Low remaining quota alone is not exhaustion. Authentication, permission,
model and transport errors never mark; a billing failure infers a provider-wide mark only through
the `failure` adapter, after any authoritative read. There is no predictive switch, new recovery engine,
cross-tier or paid API fallback.

Retry recovery captures the requesting session's selection generation, durable model-change identity
and cancellation signal before awaiting confirmation. The durable identity also guards requesters
using a shared route without loading their own router extension. Manual pins, another profile, away-and-back selection, session replacement
or cancellation invalidate its permission to record a routing decision or commit an inferred mark. A stale retry route ends explicitly with a selection-changed error rather than
dispatching under the new selection. Physical response metadata updates do not invalidate selection. Valid shared
quota observations remain shared; a cancelled collector still cannot confirm a block. An exhausted
running child settles with error rather than becoming scheduled work; pre-dispatch wait/fail,
parking, reset expiry and manual-resume semantics are unchanged.

The `lint` and `format` commands run Biome on the package directory using the shared root configuration.

`tests/scenarios/` covers retry recovery, the inert terminal contract, partial-stream refusal, cancellation,
bounded retries, direct `subscription_usage` execution, all six balanced cases and inferred-evidence
failover (faux `google`, `google-vertex` and API-key `anthropic`) through the real router factory and
core session harness, under Vitest and Bun. Policy tests add pre-calculus golden
receipts (including full status, numeric/timing boundaries, confirmation races, cancellation and partial
output), a Git-blob-pinned merge-base oracle with 4,096 seeded differential cases, deterministic
exhaustive properties, offline normalized replay, strict failback, raw-remaining
family caps, confirmed recovery and shared-runtime isolation.

`createSubscriptionRouter({ config, usage, tracker?, now?, codexResets? })` embeds an isolated router with explicit dependencies; the default export still loads agent config and shares usage/blocks process-wide. Scenarios inject a credential-free cache and quota clock; core retries use `baseDelayMs: 0`.

`tests/inprocess/router-admission.test.ts` covers `wait`, `fail` and `capped` with the real router/subagents factories on one fake clock under Vitest and Bun. The optional-router absence case is `packages/subagents/tests/session-scenarios.test.ts` / `absent admission RPC admits physical child`. No installed Pi, owner checkout or `PI_SUBAGENTS_DIR` is needed.

## Routing policies v1

`policy` opts a profile into versioned semantics. It is mutually exclusive with `strategy`.
Omitting both still means legacy `ordered`; existing profiles are never migrated. The shipped
[JSON Schema](schemas/subscription-router.schema.json) describes the closed policy union.
Runtime validation also rejects duplicate physical references. Unknown policy keys and unsupported
versions fail the entire config with a path-qualified error. Legacy outer/entry keys stay permissive.

```json
{"policy":{"version":1,"kind":"remaining-balanced"},"chain":[{"model":"anthropic/claude-haiku-5-5"},{"model":"openai-codex/gpt-6-luna"}]}
```

Policies:
- `strict-priority`: first eligible chain entry on every allocation, including continuations and
  direct requests. Immediately fails back when earlier quota recovers. This can lose prompt cache.
- `remaining-balanced`: highest minimum raw remaining fraction across all reported applicable active
  windows. Unlike legacy `balanced`, this never divides by time until reset. Defaults to continuation
  stickiness and zero prompt switch margin. Direct and user requests rerank, including ties.
- `lexicographic`: `by` accepts a single `remaining` descending metric, optionally followed by
  `chain-index` ascending, or chain index alone. Chain index is appended when omitted. Remaining
  requires `window: "binding"` or `window: {"name":"seven_day_fable"}`. Missing named windows are
  unknown, not free capacity. The shipped `lexicographic-example` uses `binding`, so both providers
  can compete and its margin can actually switch between them. Prefer binding across providers:
  Codex never reports Anthropic's `seven_day_fable`, so ranking only that name would demote Codex
  to unknown rather than balance the subscriptions.

Optional `stickiness: "none"|"continuation"` defaults to continuation for remaining-bearing forms,
none for chain-only. Optional `switchMargin` is finite in `[0,1]`, legal only with a leading remaining
metric, and applies only on user requests. Zero (also omission) disables incumbent retention even
at measured/unlimited/unknown ties. Positive margin retains an eligible incumbent unless a challenger
beats `(1+margin)*incumbent` beyond subtraction roundoff, or promotes its knowledge tier. A zero
incumbent yields to any positive score. `strict-priority` accepts neither knob.

Evaluation order is mandatory registry/auth, confirmed block and cached exhaustion filters, then
declared sticky boundary, lex ranking, then prompt hysteresis. Unknown filter outcomes have an explicit
pass/reject rule. Ranking knowledge is fresh unlimited, measured, unknown; ties use stable chain order.
The core evaluator consumes observations and an injected timestamp, without network, RNG, wall-clock
reads or mutation. Caller defaults to `unknown`; v1 is caller-independent. Never infer workload class
from request reason or agent names.

Provider-wide windows apply to every member; family windows require whole-token matching. Only valid
nonnegative utilization is measured; above 100 clamps to 100. Expired reset evidence is inactive, not
an invented refill. Remaining is the minimum over selected active windows, retaining all tied limiters.
Missing, failed or older stale telemetry remains usable fallback. Scoring trusts available/stale data
through the existing 15-minute-from-retrieval grace after the five-minute TTL; stale unlimited is not
unlimited. Blocking remains separate: an exhausted window with a future reset stays blocked even after
scoring grace expires. Adding model references never creates provider capacity.

Legacy `ordered` and `balanced` compile to legacy affinity and reset-headroom primitives. They retain
historical numeric operations, 20% margin, direct/continuation affinity, serialized decisions and timing
of safety checks. `ordered` is NOT strict priority. All policies retain unconfirmed transport retries on
the failed member, confirmed-quota-only failover, partial-output replay refusal and per-turn terminal
recovery caps. `wait|fail`, first blocker/minimum wake hints and tier isolation are unchanged. A wake is
only a recheck hint; dispatch may park again. No policy borrows a different router profile.

`/router explain <profile> [--json]` is a cached-only fresh-dispatch forecast with no incumbent, refresh,
decision persistence or affinity mutation. JSON includes policy expansion, caller/reason/forecast,
filter verdicts, snapshot age/TTL/grace, applicable active/inactive windows, limiters, tuples, overrides,
chain tie-break and chosen member or empty reason/recheck hint. It omits credentials, URLs, headers,
balances and raw errors. A forecast can differ from the actual incumbent-bearing route.
New-policy `router:decision` traces include version 1 evaluation, including sticky/retry decisions.
The last five requesting-session traces are in memory; only first choices and changes persist. This is
not a full durable audit. Legacy traces remain unchanged; scores never enter prompts.

Fairness is conditional, not a no-starvation promise: fresh independent prompts with finite independent
quotas, positive bounded debits, no outside usage, affinity, resets or exclusions eventually spend every
persistently eligible member's headroom. Equal debits keep remaining skew within one debit. Fixed
snapshots, unlimited rivals, shared quotas and indefinite continuations are counterexamples. Admission
is a forecast, not a reservation; simultaneous fan-out can herd on the same cached winner.

Later phases remain in #741: trusted caller context and reserves/thresholds, capability/cost metadata,
session affinity, inference health/recovery, burn-history pacing, bounded parking, weighted exploration,
provider grouping, reservations/coordination, production replay and latency optimization. V1 rejects
these unimplemented policy operators and `policyByCaller` alongside a policy.

## Quota fairness contract

This specifies legacy `balanced`, not a scheduler. Versioned opt-in policies are documented
[here](#routing-policies-v1): `remaining-balanced` maximizes binding raw remaining instead of reset pace,
with zero margin and continuation-only stickiness by default; `strict-priority` intentionally
provides no balancing guarantee. Legacy defaults and behavior remain unchanged.
Legacy fairness means balancing **normalized quota headroom per window, adjusted for reset pace**,
not equal requests, tokens, dollars, latency or local session usage. Provider percentages are account-wide observations:
other Pi sessions, other clients and outside use contribute to them.

### Actual policy

[`selection.ts`](src/selection.ts) scores fresh available snapshots, and recently
expired ones at reduced trust (see "Stale grace" below). For each
applicable active finite window `w`:

```text
r_w = 1 - min(usedPercent_w, 100) / 100
f_w = clamp((resetAt_w - now) / durationMs_w, 0.05, 1)
s_w = r_w / f_w
s_model = min_w s_w
```

Negative/nonfinite utilization and passed finite resets are ignored. Missing or invalid
timing gives `f_w = 1`. Model-scoped windows count only for matching families. A fresh
unlimited snapshot ranks above every measured score; absent, error, unavailable,
inapplicable or long-expired data is fallback, below every measured score. Chain order breaks ties.
A positive credit balance alone is not unlimited.

#### Stale grace

A snapshot older than the 5 minute cache TTL is `stale`. Background refresh
(`warm()`) is never awaited and routing never reads the network, so a fresh child's
first route can run on expired data. Treating that as fallback ranked every
just-expired provider below any fresh measured one, i.e. it always favoured whichever
chain entry happened to have fresh data (usually `chain[0]`).

Now a stale or TTL-expired snapshot whose `retrievedAt` is at most `STALE_GRACE_MS`
(15 minutes, `selection.ts`) old scores as measured, normally, with `stale: <age>`
attached to the score. Reduced trust is structural, not numeric: it is flagged in
`/router status` and the decision log, it is never unlimited (unlimited requires fresh
data), and failed reads (`error`/`unavailable`) are still fallback. No discount is
applied because any factor would re-introduce a fixed bias for or against a provider.
Past the grace window the snapshot is fallback again. Exhaustion blocking is unchanged
(`UsageService.decisionFor`). Note the G1-G4 proofs assume fresh telemetry; stale
scores are older observations of the same account-wide percentages.

#### Decision log

Each scored pick (not sticky continuations or same-model retries) is recorded in memory;
a profile's first pick per session and each change of chosen model also append a
`router:decision` custom session entry. Repeats of the same model are skipped, which
reduces growth but is not a hard bound: entries are never pruned, and flapping between
models or restarting a session appends again. A
`RouteDecision` (`router.ts`) holds time, profile,
strategy, reason, chosen `provider/id`, every candidate's score (kind, score, limiting
window, `stale` age) with snapshot age, and ineligible entries with reasons. `/router
status` prints the last five of this process. The entries are the durable record for
proving why a pick happened.

[`Router.pick`](src/router.ts) first filters unresolved models, missing credentials,
tracker blocks and cached exhausted applicable windows. Scores never deny admission.
[`UsageService.decisionFor`](src/usage.ts) retains stale exhausted windows with a
known future reset; stale data does NOT universally fail open. Unknown/past reset stale
exhaustion fails open. A fresh unlimited snapshot does not bypass a tracker block.

- `ordered` selects the first eligible entry, irrespective of scores or incumbent.
- `balanced` without an incumbent selects the highest tier/score.
- A balanced new user prompt retains an eligible measured incumbent unless the best
  measured challenger beats `1.2 * incumbentScore` by more than floating-point tolerance.
  Exactly twenty percent improvement stays sticky. A zero-score incumbent yields to a
  positive measured challenger. Fresh unlimited incumbents and all-fallback incumbents
  stay sticky; a higher tier displaces a lower-tier incumbent.
- Eligible tool continuations and balanced direct calls retain the previous physical
  model without comparing scores. Non-quota retries retain the failed model; confirmed
  quota retry reselects, refusing transparent replay of partial output.
- Admission/pick does not reserve capacity. Selection reads cached data only. Usage
  service caching/refresh coalescing and exhaustion tracking are in-process, not a
  cross-process quota ledger or lock. Multiple Pi processes do not coordinate dispatch.

### Conditional guarantees and proofs

These statements deliberately distinguish selection-time guarantees from accounting
models. The deterministic simulator calls the real `Router.route`, `Router.pick`,
`ExhaustionTracker` and `UsageService.decisionFor`; quota observations, clock and
physical resolution are fixtures. `CachedUsage.peek` is also substituted: it returns
mutable snapshots without production `peek`'s expiry-to-stale conversion (the scorer
itself handles both forms). These tests
therefore exercise real dispatch/eligibility and scoring, not the production cache
lifecycle; usage tests cover that lifecycle separately. The reset test refreshes only
snapshot expiry to isolate passed-window scoring. No second routing algorithm is used.

#### G1: best eligible candidate, without affinity

For balanced selection with no incumbent, the result has maximal tier and, within the
measured tier, maximal score among eligible candidates. Among equal maxima it is the
first chain entry. If no entries are eligible, selection fails.

Proof: the scan starts at the first candidate and replaces it only on strict improvement.
After each prefix its retained candidate is the first maximum of that prefix. Eligibility
filtering preserves order. This is a local selection property, not a throughput theorem.
`fairness.test.ts` exhaustively checks all `17^3 = 4913` fresh utilization triples on a
sixteenth grid, including exhausted entries and the all-blocked case. Existing
`selection.test.ts` covers tiers and floating-point ties.

#### G2: symmetric independent fresh prompts

Assume equal capacities, initially equal usage, a common unchanged reset-time factor,
one applicable window per provider, identical fixed positive debit per dispatch,
instantaneous telemetry, no outside use, no incumbent, no exclusions and no exhaustion
within the interval. After each dispatch, counts differ by at most one; after each full
round of `N` dispatches they are equal.

Proof: G1 picks a minimum count because scores are a common decreasing affine function
of counts. Incrementing a minimum by one preserves count range at most one. Initial
range is zero. Tie order determines who gets a remainder, not the bound.

For unequal capacities and equal debit units, the same argument applies to normalized
consumption `u_i = debit_i / capacity_i`: selecting a minimum and adding at most `delta`
preserves range at most `delta`, starting at zero. Here `delta` is the largest normalized
single debit. It does NOT imply equal request counts. The tests use capacities `64:128`
and yield debits `32:64` after 96 independent prompts, with normalized skew at most
`1/64` throughout. These assumptions exclude normal incumbent-bearing conversations.

#### G3: incumbent hysteresis is a band, not alternation

In the same fixed common-time accounting model, let remaining fractions be `r_i`, and
`r_max = max_i r_i`. Ignoring floating-point tolerance for this algebra, the selected
measured entry obeys `r_selected >= r_max / 1.2`: either it is the maximum, or the best
challenger did not beat the incumbent threshold. This holds before the next debit, not
after an arbitrarily large response.

For any finite number of initially equal accounts, no exclusions/exhaustion, fresh
observations on every new user prompt, no external debits and normalized per-dispatch
debit bounded by `delta`,
the post-dispatch range of remaining fractions is at most `1/6 + delta` while remaining
fractions stay in `[0,1]`. Only the selected fraction decreases. If it becomes a new
minimum, the new maximum is at most the old `r_max`, so the new range is at most
`r_max - r_selected + delta <= 1/6 + delta`. Otherwise the minimum is unchanged
and the maximum cannot increase, so the range cannot grow. Induction from equal
fractions proves the bound for both the two-account simulator and three-provider Pi
scenario. This is a finite interval invariant, not convergence to equal counts or a
no-starvation guarantee.

The implementation allows a small numerical tolerance `E` when comparing
`s_max - 1.2*s_incumbent`; the precise selection inequality is
`s_max <= 1.2*s_selected + E` when retained (zero has its special branch). For a common
factor `f`, the range proof gains at most `f*E/1.2` when selection creates a new minimum.
Power-of-two capacities do not avoid exact 20% boundaries: the sixteenth grid contains
remaining units `5:6` and `10:12`, where it explicitly asserts incumbent retention.
`selection.test.ts` also checks strict twenty-percent ties, just-over-margin switching
and percentage roundoff; these cases do not erase the numerical qualification.
For two capacities of 64, the actual router sends the first **eleven** prompts to the
first account, then switches on prompt twelve. Thus even fully fresh symmetric inputs
do not imply one-request skew when the incumbent is present. A real Pi faux-provider
scenario verifies that its persisted incumbent produces this same initial burst.

#### G4: no anti-herding or reset-survival guarantee

No aggregate allocation bound follows from G1 across independent processes or delayed
telemetry. Sixteen clients with the same fresh tied snapshot all choose the first
account: all sixteen dispatches can target capacity eight before any observation changes.
Even a single router with a lagging snapshot sends twelve synthetic units to capacity
eight. Refresh redirects the *next* dispatch; it cannot retract previous work.

These are deterministic counterexamples, not stochastic performance estimates. The
multi-client fixture uses distinct Router instances with identical snapshots, no real
network or shared reservation. It models simultaneous admission, not provider acceptance
of every over-capacity request. The provider may reject excess requests.

### Exclusions and non-guarantees

- Arbitrary offered load, expensive long-tail responses and sticky continuations can
  exhaust quota before reset. There is no pacing, reservation, predictive cost model,
  token-to-quota conversion or guarantee of finishing work before any window exhausts.
- Outside use may dominate account utilization. Equal local counts need not be desirable;
  account-wide feedback can correctly send every local request elsewhere.
- Multiple windows use the minimum, not a sum. A family window can dominate provider
  headroom; different reset times change scores without any debit. The 5% time floor,
  resets, changing limiting windows and varying eligibility invalidate the fixed-factor
  proofs. Passed windows disappear until fresh telemetry supplies the next window;
  the router does not invent a refill.
- Unlimited entries may take every dispatch indefinitely. Measured entries can dominate
  fallback entries indefinitely; all-fallback affinity/chain order provides no fair share.
  Missing credentials and confirmed blocks exclude candidates entirely.
- `ordered`, continuations, direct affinity and retry affinity are not covered by G2/G3.
  Shared provider quota across several chain models does not create independent capacities.
- No general no-starvation, bounded waiting, equal token share, statistical fairness or
  no-early-exhaustion claim is made. These tests are reproducible conditional proofs and
  counterexamples, not live provider billing validation.

### Evidence and next decisions

`tests/fixtures/fairness-simulator.ts` accounts synthetic debits, publishes or withholds telemetry,
and calls production dispatch. `tests/fairness.test.ts` covers G1-G4, external usage,
long-tail debits, unlimited/stale/missing observations, model windows and reset exclusions.
The expensive-prompt case exceeds the unit-cost premise (`delta = 1/64`), then checks
that fresh telemetry redirects the next independent dispatch. It does not refute the
bound with `delta = 2` or claim the provider would accept that oversized debit.
`tests/scenarios/fairness.test.ts` exercises real Pi with credential-free faux providers
under both Vitest and Bun; it asserts physical dispatch and keeps the selected model
virtual. Existing selection/router/usage suites cover confirmation, exact boundaries,
eligibility and the remaining reset parsing cases.

Legacy `balanced` keeps its fixed 20% margin. Versioned policies support the explicit
`switchMargin` described [here](#routing-policies-v1); cross-process anti-herding remains unimplemented.
Neither changing the margin nor random tie-breaking alone establishes a global capacity guarantee
with delayed account-wide telemetry.

## Chain entry provider expectations

A `model` entry identifies a route, not its billing agreement or permission to automate.
Before routing workers, reviewers or critics through an entry, check the provider's current
terms for the specific product, credentials, client and use. Several profiles and processes
can consume the same allowance. The router does not reserve capacity or enforce a provider's
concurrency allowance; a usage window or a rate limit is not a concurrency grant.

- **API-key-backed, metered use:** OpenAI bills its API separately from ChatGPT subscriptions;
  API rate limits vary by organization, project and model and can be shared across models
  ([billing](https://help.openai.com/en/articles/9039756-billing-settings-in-chatgpt-vs-platform),
  [rate limits](https://platform.openai.com/docs/guides/rate-limits)). Anthropic's API has
  organization spend and rate limits, with optional workspace limits; short bursts can hit
  limits even below a per-minute rate ([rate limits](https://docs.anthropic.com/en/api/rate-limits)).
  Check the applicable agreement and actual limits rather than treating either API's rate
  figures as a permitted number of parallel workers.
- **Consumer-subscription-backed use:** A subscription is not an API billing arrangement or
  blanket permission for third-party automation. Anthropic's
  [consumer terms](https://www.anthropic.com/legal/consumer-terms) prohibit automated access
  except via an API key or where explicitly permitted; its
  [Claude Code guidance](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-max-or-ultra-plan)
  describes supported use and shared plan limits. OpenAI documents
  [Codex with ChatGPT plans](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan),
  with plan-dependent limits; its [consumer terms](https://openai.com/policies/terms-of-use/)
  prohibit automatically extracting data or output and circumventing restrictions. A provider's
  support for its own client does not establish permission for a different integration. Verify
  explicit authorization for the intended client and automation before using it.

These links describe provider policies, not router enforcement or a promise of available
concurrency. Terms and limits change; check the applicable regional and product terms. Per-profile
subscription opt-in and reporting are not implemented by this documentation (see [#1639](https://github.com/nredd/pi-harness/issues/1639)).

## Changelog fragments

Add `changes/<issue>.<category>.md` instead of editing the shared Unreleased block.
Use the [one-line fragment grammar](https://github.com/nredd/pi-harness/blob/main/packages/subagents/README.md#changelog-fragments), including
its matching issue link. From the repository root, `make check-changelog-fragments` validates
all enrolled packages; `make fold-changelog` explicitly folds them without releasing.
See the [release contract](https://github.com/nredd/pi-harness/blob/main/docs/releases.md#changelog-fragments).

The npm package ships `CHANGELOG.md`, not `changes/`. A release cut from `main` without
a fold omits pending fragments from the shipped changelog. Run `make fold-changelog`
during release prep and commit the result before tagging.

The #932 migration moves no historical bullets: every `[Unreleased]` bullet at migration lacks
the required matching issue link. Its `## Unreleased` heading becomes `## [Unreleased]`, which
the fold requires; the bullets, blank lines and unbracketed release headings stay verbatim.
Historical attribution and released sections are unchanged; no issue IDs are invented.
