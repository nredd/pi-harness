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
graph. The Node/Bun scope for the pinned fork and stock Pi `1.5.2` was the router suite minus these four
`tests/scenarios/` files, which still run in the full fork suite. Its 494-case count predates cut R1 (see
"Cancellation ownership") and has not been recounted:

- `core-settle-cancellation.test.ts` was deleted (see "Approved test-only cut T1" below).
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

**Approved cut R1 (production feature, owner-approved, #1720): no settle-time recovery.** The owner approved this in the #1720 working
session (no issue comment records it, so it is named here). The router registers no `agent_before_settle` handler: a terminal quota error
(`insufficient_quota`, billing, `subscription_sharing_usage_limit_exceeded`) is never confirmed, omitted with a `context_edit`, continued,
marked or announced at the settle boundary, so the original error stands and only a fresh user request retries. Settle-time partial-output
marking and the per-turn recovery caps went with it. The removal does not depend on `ctx.signal`, whose presence does not prove cancellation safety.

Unchanged by R1: the retry route (upstream auto-retries, `reason: "retry"`) still confirms, marks and fails over exactly as before, with its
selection guard; a route without a requester that is not a retry still writes through the registrant as before (retries: R2-R4 below); the usage cache, in-flight read coalescing and the
provider denial latch are process-wide and keyed by provider, never by credential. **Credential isolation is NOT resolved by this change** and
stays an open owner decision; nothing here claims it.

**Approved cuts R2-R4 (production feature, owner-approved, #1720): requesterless retry.** Stock passes `route()` the registering session's
context and no requester, and the router cannot tell whether that session is the one asking or which credential the request used. For a
`retry` carrying a failed model on such a route (`Router.retain`):
- R2: no failure-inferred block and no physical-model switch. The failed model is kept, after the abort and denial checks; a failed model
  outside the profile is refused rather than replaced. Nothing is picked, so nothing is silently substituted.
- R3: no read-confirmed mark and no usage read, because the credential domain cannot be established; no cross-credential quota data is used.
- R4: no policy trace (`router:decision`) is recorded; the retained model is still visible in the returned route.
- Kept: a provider denial is latched and refused, a latched provider is refused, and an aborted request is refused. These are the same
  checks the requester route runs (`refuseDenied`); nothing new is introduced.
- Known ambiguity, unresolved: the denial latch is keyed by provider, never by credential. A denial seen on a requesterless retry latches
  the provider for every credential in the process, so one credential's denial can refuse another's requests until `/router reset`. This
  is existing behavior, shared with the requester route and `message_end`; it is not changed or fixed here, and credential isolation
  remains an open owner decision.
- Unchanged: a retry with a requester, and a requesterless route that is not a retry, route and write as before.

**Approved cut R5 (production feature, owner-approved, #1720): refuse requesterless partial replay on any quota-shaped error.** A
requesterless retry whose failed message is quota-shaped (`isQuotaError`) and already emitted output (nonempty text/thinking or a tool call)
is refused with `PARTIAL_REPLAY_REFUSED`, without any exhaustion confirmation, because none can run there. Possible false positives: a
transient per-minute throttle, a plain `429`, or any text matching the quota pattern is refused although the quota was never exhausted,
where the requester route would confirm first and replay on the same model if unconfirmed. The user must retry explicitly. A non-quota
failure with output still replays on the same model. R5 is separate from R2-R4.

**Approved cut R6 (production feature, owner-approved, #1715): refuse a requesterless retry with no identified failed model.** Stock can
omit `failed` (e.g. routing itself failed). With no requester and no failed model there is nothing to keep, and routing normally would pick
another model without the credential domain being known. The route is refused with `RETRY_TARGET_UNKNOWN` and no model is substituted; the
user retries explicitly. This also applies when a quota-shaped error already emitted output, even if exhaustion is unconfirmed. Separate from R2-R5.

Coverage: `tests/retry-target.test.ts` (router level) and `tests/extension-retry.test.ts` (through the extension) are new; no existing
assertion was removed or weakened. Both are unexecuted.

**Dropped production feature D1 (owner-approved, #1715): cross-credential isolation.** The credentials candidate
(`nredd/stock-router-credentials-1715@74d3bb77`) is dropped wholesale and nothing from it is ported: there are no per-credential domains and no
cold admit or usage refusal. Usage state stays provider-keyed and process-wide, exactly as on `35020bf6` (the usage cache, in-flight read
coalescing and the provider denial latch), so one credential's quota data or denial can affect another's requests in the same process until
`/router reset`. This is a production cut, separate from R1-R6 and from the test-only cuts below.

**Dropped production code D2 (owner-approved, #1715): the requester-owned retry confirmation path in `src/index.ts`.** A retry never confirms,
marks or switches on stock (R2-R4), so the requester branch of the route handler no longer routes retries at all: every retry, with or without
a requester, keeps its failed model or is refused (R6). Removed from `src/index.ts`: `captureSelection` and the requester selection epoch
(bumped on `session_start`, `model_select` and `session_shutdown`; the `model_select` handler is gone), the `assertCurrent` guard, the
`routeEnv` usage `read` and `refresh` evidence confirmation, the `Confirmation` wiring, and the process-wide `FailureHistory` (its
`succeeded()` call in `message_end` and `clear()` in `/router reset`). `RouteEnv.refresh` in `src/router.ts` is now optional and confirms
nothing when absent; `Router.confirm`, `FailureHistory` and `confirmEvidence` were left for D3. Production cut, separate from the test-only cuts below.

**Approved test-only cut T3 (coverage, owner-approved, #1715): `tests/usage-rpc.test.ts` "refuses a retry when its captured manager view becomes
stale".** It pinned the requester selection guard removed by D2. Added `tests/router.test.ts` "confirms nothing when the host supplies no
evidence refresh" for the optional `RouteEnv.refresh`. No threshold changed.

**Dropped production code D3 (owner-approved, #1715): `Router.confirm` and the evidence-confirmation chain.** With no production caller left after
D2, removed from `src/router.ts`: `Router.confirm`, the retry-confirmation block of `Router.route` (a retry reaching `route()` now picks like a
fresh request; the extension never sends one), `RouteEnv.refresh`, `RouteEnv.assertCurrent` and `isCurrent`. Removed from `src/evidence.ts`:
`FailureHistory`, `confirmEvidence`, `evidenceChain`, `failureEvidence`, `readEvidence`, `composeEvidence`, `neverMarks`, `UsageRead`,
`FailureContext`, `ConfirmationEvidence`, `Evidence` and the `MAX_*_BLOCK_MS` caps; only the `EvidenceDecision` type stays. Removed from
`src/policy.ts`: `PolicyContext.retryUnconfirmed` and its `unconfirmed-retry` override. Proof of deadness: `grep` finds no caller of any of these
outside tests, and no route in the extension reaches them. **Not removed, and now inert:** the provider declarations `evidence`,
`fallbackOnReadError` and `failure` still parse and validate but nothing reads them, so the "Confirming evidence" section below describes
removed behavior. Also removed with it: `ExhaustionTracker.record`, `markEvidence`, the `evidence`/`expiry`/`cause`/`markedAt` fields and
the failure-dedupe and collector-lifetime logic of `ExhaustionTracker`, `COLLECTOR_EVIDENCE` and `COLLECTOR_FRESHNESS`, and the `evidence`
field of the `src/view-store.ts` mark rows (it was always absent in practice; the shared writer fixture keeps it for readers). Still present
with no production caller: `ExhaustionTracker.mark`/`blocking`/`active`/`reconcile` and the non-denial failure classes in `src/failure.ts`,
so the tracker never gains a mark in production (only denials persist). Removing that mark machinery changes `/router status`, the usage RPC and admission output, so it is left for a separate
owner decision. Production cut, separate from the test-only cuts below.

**Approved test-only cuts T2 (coverage, owner-approved, #1715): requesterless retry tests superseded by R2-R4.** Stock gives `route()` no
requester, so these retry-route tests (confirm, mark, switch, or selection-guard during evidence confirmation) can no longer hold. No production
behavior changes and no threshold was lowered; R2-R4 behavior is covered by `tests/retry-target.test.ts` and `tests/extension-retry.test.ts`.
Deleted files:
- `tests/scenarios/ownership.test.ts` (stale selection after pin, other profile, away-and-back, shutdown, abort during confirmation) and its `tests/fixtures/ownership.ts` (plus the `fixture-boundary.test.ts` assertion on it)
- `tests/scenarios/concurrent-confirmation.test.ts` (concurrent confirmation recovery, 3 orderings)
- `tests/scenarios/destination-context.test.ts` (provider switch on retry then destination overflow)
- `tests/concurrent-deadline.test.ts` (R1 at 20s with R2 still fetching)
Deleted tests:
- `tests/scenarios/inferred-evidence.test.ts`: P2/S5/K1/L3 daily 429, S6/L1/L2 95s hint, two-hour hint cap, S8/L7 unknown 429 backoff, P5 anthropic API key, S1 fresh read, S6 raised `minHintSeconds`, S3 `fallbackOnReadError`, declared evidence without `read`, C1/C3, C1 earliest reset, C4, C6, C8, both C9 cancellation cases, both C9 selection-change cases, C10 partial output marked
- `tests/scenarios/shared-runtime.test.ts`: "invalidates a requester without its own router extension" (both cases)
- `tests/scenarios/policies.test.ts`: "new policy trace records unconfirmed retry affinity", and the `retry` row of "empty-output $failure error"
- `tests/scenarios/recovery.test.ts`: the `retry` case of "does not replay emitted text or tool calls", the `unconfirmed quota` case of "preserves core same-model recovery after partial %s", and "retry quota error recovers to B"
- `tests/policy-compatibility-edges.test.ts`: the `confirmed-retry` state, with its snapshot entries removed

**Approved test-only cuts T4 (coverage, owner-approved, #1715): tests that only exercised the code removed by D3.**
- `tests/evidence.test.ts` (whole file: evidence chain, `FailureHistory`, `confirmEvidence`)
- `tests/router.test.ts` (added instead: "provider denial latch" tests for the live denial branches): "refuses confirmation before and after a denial during refresh", "confirms nothing when the host supplies no evidence refresh", "stops a retry if denial arrives during quota confirmation", "stops a repeated terminal retry without reannouncing the denial", "refuses terminal retries without reading usage and skips sibling models on a later route", "retries the same model on a 429 that a fresh usage read does not confirm", "does not mark from a confirming read that returned no live data", "honors an aborted signal before routing and after a confirming read", "advances the chain on a confirmed 429 and pins the entry's thinking level", "keeps another family of the same provider eligible after a family-scoped block", "keeps confirmed and unconfirmed retry semantics under balancing"
- `tests/antigravity.test.ts`: the `Router.confirm` admission cases "does not extend or revive a %s reset after rollback", "shortens admission on a forward step without restoring the wait on rollback", "expires overlapping %s resets hidden behind an earlier block" and "bounds implausible resets"
- `tests/collectors.test.ts`: "admits a model once the collector that confirmed its block retires"
- `tests/usage.test.ts`: "Router.confirm writes nothing when no-reset evidence expires before commit"
- `tests/policy.test.ts`: the `retry` exception part of "empty sets, unknown rules and retry exception ..." (the test is kept as "empty sets and unknown rules are typed and deterministic")
- `tests/router.test.ts`: "does not read usage for a non-quota retry" and "falls through to the first eligible entry for a retry of a model outside the chain"
- `tests/usage.test.ts`: "no-reset evidence expires before commit" (`ExhaustionTracker.record`)
- `tests/policy-compatibility-edges.test.ts`: "preserves overlapping exact-snapshot confirmations in both completion orders" (snapshot entries removed)
- `tests/policy-compatibility.test.ts` and `tests/policy-differential.test.ts`: the `retry` reason is no longer generated or compared against the legacy oracle (snapshot regenerated); `tests/policy-routing.test.ts`: the `unconfirmed-retry` override assertion

**Approved test-only cut T1 (coverage, owner-approved, #1715): delete `tests/scenarios/core-settle-cancellation.test.ts`.** It was a core-only
contract check of the fork-era `agent_before_settle` hook (an active-run `ctx.signal` aborting while a handler awaits). Cut R1 removed the
router's use of that hook, and `tests/scenarios/recovery.test.ts` and `tests/usage-rpc.test.ts:806` pin that no handler is registered. No
production behavior changes; this is separate from the production cuts R1-R6. No coverage threshold was lowered.

Test-coverage consequences of R1 (terminal failover is gone, so its assertions became inertness assertions or moved to the retry route):
- Deleted: `src/recovery.ts`, `tests/recovery.test.ts`, and the third receipt of `tests/policy-compatibility-edges.test.ts` (the
  `SettleRecovery` receipts), all kept at immutable commit `3a0df3a9e71f987bf27d410bd514933a44078e9f`. The other two receipts stay live and the
  snapshot is byte-identical (sha256 `182e2d8c55c97a042d67ea373e51e4b03fb6e7a6fa781845060aef6c23800959`, also listed under "Legacy routing
  receipts"), leaving the third entry as an obsolete record.
- Terminal cases now assert inertness (original error retained; no read, mark, edit, notice or second dispatch; a fresh request dispatches
  again): `scenarios/{recovery,failover-bounds,inferred-evidence,policies,ownership}.test.ts`, `usage-rpc.test.ts`, and, in the root stack suite,
  `tests/inprocess/quota-goal.test.ts` (terminal rows).
- Moved to a retryable 429 so the retry route keeps the coverage (same dispatch, mutation, identity and concurrency assertions):
  `scenarios/destination-context.test.ts`, `scenarios/concurrent-confirmation.test.ts` and `concurrent-deadline.test.ts` (an unconfirmed
  confirmation now retries the same model once more, so those assertions count one extra `a` dispatch),
  `tests/inprocess/{router-failover,router-ownership,model-tiers}.test.ts` and its fixture `fixtures/router-ownership.ts`. Their agent
  directories now set a zero-delay retry, and ownership compares context edits before and after instead of expecting a settle edit.
- The packed-router contract (`scripts/package_contracts.py`, `scripts/tests/test_stock_scenarios.py`): its `recovery` mode now asserts a
  terminal error stays on the first provider (one attempt, final `stopReason` `error`, the full original synthetic quota error carried, exactly the two prewarm usage reads recorded by the fixture, no `context_edit` event, and a different error, an extra read or an edit rejected; marks and notices have no packed observable); the packed run no longer exercises failover, and stock's
  exit status for that failed run is unmeasured (it accepts 0 or 1).
- The retry route's own read, mark, cancellation and replay-refusal assertions are unchanged, including the retry row of
  `scenarios/recovery.test.ts`, the retry rows of the C9 selection-change table and `ownership.test.ts`; `scenarios/inferred-evidence.test.ts` gains
  a retry-path analog of the C9 cancellation case that the terminal version used to carry.
- Unverified assumptions in the new assertions (all unexecuted): the packed terminal `errorMessage` is checked by containing the full original text
  because stock's wrapping of a provider error frame is unmeasured; the two prewarm reads being the only reads assumes the fixture's prewarm
  runs once per provider; the "no `context_edit` event" check is vacuous if stock's JSON mode does not emit `entry_appended` events.
All of these are unexecuted.

### Legacy routing receipts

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

The packed tarball is self-contained: Pi host modules (`@earendil-works/pi-*`, `typebox`) are `*` peers supplied by Pi, there are no runtime dependencies and no sibling plugin is required. `make check-package-contracts` installs the tarball alone and runs it in exact stock Pi 1.9.0. Optional fork integrations (subagents, Plan mode) are absent in that setup; the exercised behavior does not need them.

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
- `retry` (upstream auto-retry, e.g. a 429): keeps the failed model, or is refused when it names none or a denial or partial quota replay applies; never confirms, marks or advances (cuts R2-R6, D3)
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
still current, checked right before the write on the retry path (the settle path was removed by cut R1). A read-confirmed mark is shared provider state and is written regardless. Inferred marks carry `evidence: "inferred"` plus `expiry` (`hinted`, `window-reset` or
`backoff`) and `cause` (`quota` or `billing`); their window names start with `inferred:`, so the
display surfaces (`/router status`, `subscription_usage` and `ChainExhaustedError`) say so.
Admission only honors the mark: it reports eligibility, the mark's reset and wait advice, not its
provenance. Read-confirmed marks carry none of these fields. A fresh read never clears an inferred mark. `/router reset` clears marks
and failure counts. Inferred marks live in memory only for now (#1402).

Terminal quota errors (`insufficient_quota`, billing, `subscription_sharing_usage_limit_exceeded`) are not retried upstream and end the
run. Since cut R1 (#1720) the router does nothing at `agent_before_settle`: the original error stays in the transcript and the next user request
routes afresh. On the retry route (upstream auto-retries such as a 429) a confirmed block still reselects, and a failed message containing
nonempty text/thinking or any tool call is not replayed on another model: emitted output cannot be retracted safely, so retry explicitly.
A partial quota error on the retry route is confirmed and marked before refusing failover, so the next prompt skips the exhausted scope.
Core's same-model transient retries and recoverable length/overflow retries are unchanged, including partial attempts core already omitted.
Prior successful tool turns remain in context and are not re-executed by router recovery.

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
or cancellation invalidate its permission to record a routing decision
or commit an inferred mark. A stale retry route ends explicitly with a selection-changed error rather than
dispatching under the new selection. Physical response metadata updates do not invalidate selection. Valid shared
quota observations remain shared; a cancelled collector still cannot confirm a block. Retry
recovery budgets remain session-owned, including when siblings share one runtime. An exhausted
running child settles with error rather than becoming scheduled work; pre-dispatch wait/fail,
parking, reset expiry and manual-resume semantics are unchanged.

Built-in usage collectors: Anthropic OAuth (`/api/oauth/usage`), ChatGPT Codex (`wham/usage`) and
Antigravity (`antigravity`, described [here](#antigravity-collector)). API-key
auth has no subscription window, so only failure-inferred evidence blocks it. Codex window names follow the reported
`limit_window_seconds`, not their primary/secondary position: some plans expose only a weekly
primary window. Missing durations retain the legacy positional fallback; other durations stay
explicit in seconds rather than being mislabeled as 5h or weekly. Normalized windows carry optional
`durationMs`: Anthropic's known 5h/7d durations (5h only when `five_hour` is reported; an absent, `null` or
`{ utilization: null }` window is dropped, and some plans report only `seven_day`) and Codex's reported duration (legacy positional
fallback when absent). Older or third-party snapshots without durations still score safely. Windows also carry optional `spanSource` (`reported` when the provider stated the span: Anthropic's fixed windows, Codex `limit_window_seconds` and Antigravity's `window`; `assumed` for the Codex positional fallback). It is display provenance only, so a footer can avoid calling a guessed window 5h or weekly; scoring, admission and blocking never read it.

Surfaces:

- `subscription_usage` tool: windows plus active blocks. Declares `annotations.readOnlyHint: true`, so [Plan mode](../plan-mode/README.md) admits it by default (direct, deferred via `search_tools`, and in Plan-restricted subagents). Usage buckets are also added to the system prompt as a `subscription_usage` section. Its guidance names the tool only when the session can call it or discover it through `search_tools` (deferred: discover it first)
- Child sessions share the parent's model runtime and re-register `router/*` into it, so one activation's route serves every session on that runtime. Routing reads only the model registry, never that activation's extension ctx, so it survives the disposal of whichever child loaded last
- `router:decision` entries go to the requesting session through `ctx.appendEntry` when core's `route` context carries one (core with request-owned routing), and are never written through a possibly disposed registrant. Older cores and raw `ModelRuntime` calls carry no requester identity: entries then go to the session that last registered the route and are dropped once that session is disposed
- `router:decision` session entries: one per profile's first scored pick in a session and each later change of chosen model, not every route. This slows growth but is not a hard bound: entries are never pruned, flapping between models and every session restart still append (profile, reason, chosen model, each candidate's score, limiting window, stale flag and data age, ineligible entries). Sticky continuations and repeat picks of the same model are not persisted; status still lists the last five. Read them from the session file to prove why a model was picked
- `/router resets [refresh]`: cached provider schedule view, or explicit bounded read-only refresh. Details and the free-reset capability boundary are below.
- `/router [status|refresh|reset]`: cached-only fresh-dispatch forecast, explicit refresh, or clear all LOCAL confirmed blocks. `reset` does not reset provider quota, redeem a grant, or modify usage counters. Status explains each eligible candidate's score and limiting window, unlimited quota, or fallback reason, plus ineligible entries. Status also lists the last five routing decisions of the current session (of the process, on a core without request-owned routing). The forecast uses chain-order ties without a session incumbent, like admission; an existing balanced conversation additionally applies its previous-model hysteresis/stickiness
- `pi.events` RPC with the pi-subagents envelope (`{ requestId, ... }`, reply on `<channel>:reply:<requestId>` as `{ success, data | error }`):
  - `router:rpc:admit` `{ model, refresh?: boolean }` -> `{ ok, resolvedModel?, resetAt?, waitMs?, wait? }` (`waitMs`, only when refused with a known reset: relative wait budget in milliseconds until `resetAt` so callers can arm live timers against elapsed time; `wait`, only when refused: the caller may park until `resetAt`, see `exhaustionPolicy`; a physical model uses the default `wait` policy; `refresh: true` warms collected providers for `model` through the ordinary five-minute cache before deciding so restart revalidation does not race warm-up). Unknown models are admitted. A `router/*` profile is refused only when a quota block leaves no entry eligible; a chain unusable for config or credential reasons is admitted so the child reports the real cause. Before the first `session_start`, everything is admitted
  - `router:rpc:usage` `{ refresh?: boolean }` -> `{ snapshots, blocks }`. Omitted refresh is cached-only. `refresh: true` reads registered providers through the ordinary five-minute cache, shared in-flight requests, endpoint timeout and failure backoff; it is not a forced refresh. Before session start it remains cached-only. The personal TUI footer uses this RPC once a minute to show provider-wide remaining quota for both subscriptions, plus the Gemini 5h and 7d windows once `antigravity` has been read, independent of the selected model

Usage and block state is process-global, so in-process subagent sessions share it. A newer
confirmation read supersedes older in-flight reads for cache and backoff writes, even when the older
read finishes last. Superseded callers only follow later owners, so no cyclic wait is possible;
each caller waits at most 20 seconds total, even across repeated supersessions. Cancelled callers
detach without aborting shared reads; pre-cancelled requests return cancellation even with a usable
cache, and neither read credentials nor consume the manual refresh allowance. An initiated manual
refresh consumes its allowance even if later superseded or cancelled. Unsupported collector names never
resolve credentials. Out-of-range reset timestamps normalize to an unknown reset.

Core owns OAuth acquisition, refresh and persistence. The router bounds its wait for credential
lookup to 10 seconds, then reports a sanitized error and backs off; it cannot cancel core's lookup.
The subsequent usage read has its own 10-second timeout. No token or response body appears
in usage errors. These bounds do not prove live OAuth refresh or revocation behavior.

### Collector extensions

Trusted extensions can call `registerCollector` from `src/collectors.ts` in the installed package.
Register before or after the router extension loads. The built-in IDs `anthropic`,
`openai-codex` and `antigravity` are reserved; registering any of them throws. A collector ID must be a primitive string
Pi provider ID: non-blank, at most 256 characters, no whitespace or slashes. Other values throw and
are never coerced, because Pi resolves a non-string credential argument as a model and reads its
`provider`. For external IDs the last registration wins.
Only the returned handle owns that registration: calling it unregisters, and old cleanup cannot
remove a replacement or restore a previous registration. `handle.replace(adapter)` swaps in a new
adapter for the same ID (another ID throws) and keeps alias grants; it throws once a later
registration has displaced the handle's own. Retirement drops cached usage and confirmed blocks, aborts
reads, and ignores late results. Registration copies the adapter once into a frozen copy before it
looks at the current owner, so a getter that registers reentrantly is itself displaced and retired.
The copy keeps own enumerable fields (receiver state such as an `endpoint` that `request` reads
through `this`; each own accessor runs once) plus the declared fields (`provider`, `display`,
`acceptsCredential`, `kind`, `request`, `parse`, `read`) even when inherited or not enumerable.
Adapter methods run with the frozen copy as `this`.
`collectorFor(id)` returns that frozen copy.

Extensions can also use `globalThis[Symbol.for("pi-subscription-router.collectors")]` once any copy
of `src/collectors.ts` has initialized it, even before the router extension loads. The frozen
protocol object has `version: 1` and `register(adapter) -> handle`, not a mutable map. Check
the version before using it; router copies reject incompatible versions, and version 1 objects that
lack `register`, `registrationFor`, `collectorFor` or `collectedProviders`, without changing the
object. The first copy installs the registry in a non-writable, non-configurable global slot, so a
later copy or a same-realm reload reuses it instead of replacing it. This only rejects buggy
registries; it does not authenticate trusted in-process code that installed the slot first.
The live `COLLECTED_PROVIDERS` export is retained; use `collectedProviders()` for an array snapshot.

A collector receives the provider credential from Pi, so register only code you trust with that
credential. A `kind: "http"` adapter defines `request(token)` and `parse(payload)`; a `kind: "custom"`
adapter defines `read({ token, signal, now })` and should stop on abort. HTTP response bodies are
streamed and capped at `MAX_USAGE_RESPONSE_BYTES` (256 KiB after decoding HTTP content encoding). A
non-success response's unread body is cancelled without waiting for the source.
Extensions run as trusted code in the same process; this API is not a sandbox or a credential
isolation boundary. Deadlines bound asynchronous waits, not time spent in synchronous callbacks
(`acceptsCredential`, `request`, `parse`, or `read` before it yields). Return normalized `windows`
(and optional `meters`, `pools` or `credits`), or `undefined` for unsupported data. Only matching
percentage windows can block models. Set `providers.<provider>.collector.id` to use a different
registered adapter; credentials still come from `<provider>`. Unknown explicit IDs return `unavailable`
without falling back to the provider ID. An alias is a credential grant to the registration that owns
the ID when the alias first resolves, not to the name: once that registration is replaced or
unregistered, the alias returns `unavailable` without a credential lookup until config loads again
(session start or `/reload`), which re-authorizes the current owner. The one exception is the owner's
own `handle.replace(adapter)`: the grant moves to the new adapter, so an owner that re-registers in
its `session_start` after the router warmed the alias keeps it available across `/reload`. A plain
`registerCollector` with the same ID, from the owner or anyone else, still revokes the alias.
Config reloads swap the declarations and clear older revocations before aborting any read, so a
retirement caused by an abort handler stays revoked.

The router reads each declared own reading field once into plain records and dense arrays (an integer
`length` from 0 to 128) without calling adapter methods such as `map`, then validates and uses only that copy. A
throwing getter is an adapter error. An external reset later than `MAX_EXTERNAL_RESET_MS` (31 days)
after the read started is implausible and becomes unknown, so it blocks only while the reading is
fresh instead of for its stated lifetime. The legacy Anthropic and Codex collectors do not bound
resets; Antigravity bounds each window against its reported span (see below). Malformed readings return a sanitized error (or retain the previous reading as stale). Accepted readings have
reported basis; extensions cannot set snapshot metadata.

### Antigravity collector

The built-in `antigravity` collector reads quota for Pi's `antigravity` provider (the
`pi-antigravity` package). It ships no OAuth client: Pi hands it that provider's credential, the
`{"token","projectId"}` JSON string `pi-antigravity` returns from `getApiKey`, and core owns login
and refresh. Only a non-empty string `token` is read; `projectId` is unused. A credential that is
not a JSON object with such a `token` reads as `unavailable` (no subscription usage window) on a
cold cache, without a request and without echoing the credential; after an earlier good read the
cached windows are kept as `stale`, like any other failed read. The read is one `POST https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary`
with body `{}`, a bearer token, the Antigravity CLI `User-Agent`, and `redirect: "error"` so HTTP
redirects are refused rather than followed with the credential. The collector does not retry
against `cloudcode-pa.googleapis.com`, so a failure or redirect on the daily host is an ordinary
failed read with the usual backoff.

Each usable `groups[].buckets[]` entry becomes a model-scoped window with a `reported` span from
its `window` (`5h` or `weekly`; others are skipped). The first usable bucket for a window name
wins; later ones with the same name are ignored. A payload with no usable bucket reads as an
unsupported shape, while a malformed bucket beside usable ones is just skipped:

- `gemini-*` buckets gate the `gemini` family as `5h` and `7d`, e.g. `antigravity/gemini-4-neon`
- `3p-*` buckets gate the `claude` and `gpt` families as `3p-5h` and `3p-7d`
- Other `bucketId` prefixes are skipped

`usedPercent` is `(1 - remainingFraction) * 100` with the fraction clamped to 0..1; a bucket without
a finite fraction is skipped. `resetTime` is absent while a bucket is untouched, so the reset stays
unknown, as does one without a valid RFC 3339 timestamp and explicit UTC offset, or one later than
the read start plus the bucket's reported span (`5h` or `7d`) and five minutes of clock-skew
tolerance (the exhaustion percentage is kept, so a fresh reading still blocks without parking
admission on an implausible deadline, and a stale one fails open). An exhausted Gemini 5h window blocks only `gemini` models of the provider; Claude and GPT
models served through Antigravity keep their own `3p-*` windows. The footer display is `Gemini`
(`Gem`) with the `5h` and `7d` windows. The payload is an undocumented internal endpoint verified
against a live account, not a published contract; a shape change reads as an unsupported shape.

## Reset schedules and free Codex resets

`/router resets` opens cached schedules without a network read. Each provider shows last checked
local date/time, IANA timezone, UTC offset and UTC instant. Windows retain last-known usage,
provider/family applicability, reported versus assumed duration and scheduled reset with relative
time. Expired snapshots stay visibly stale. A passed reset says **needs verification**, never
fabricated replenishment. Missing schedules, unavailable credentials and request failures stay
unknown/unavailable/error, not zero usage. Snapshot freshness does not verify an elapsed reset.

In the native Pi screen, `j`/`k`, arrows and Page Up/Down scroll wrapped text; `q`/Escape closes.
`r` explicitly refreshes usage, with Escape cancelling that caller's wait. Shared reads may still
complete into the cache. `/router resets refresh` also works in non-TUI modes, which emit a
non-triggering transcript message rather than opening a custom screen. Refresh uses the existing
per-provider once/minute manual allowance, shared in-flight reads, 10s credential/10s HTTP deadlines
and failure backoff. Closing the cached screen does not consume the refresh allowance.

Scheduled replenishment is not a banked grant, paid instant reset, extra usage billing, or the
local block-clear command. `/router resets codex` explicitly lists banked FREE reset offers through
the documented first-party app-server. It requires **Codex 0.167.2** on `PATH`; other versions,
missing methods, unsupported external auth and invalid response shapes fail explicitly, with no
guessed command, private HTTP fallback or terminal scraping. The version probe expects exactly
`codex-cli 0.167.2`, matching the pinned `codex-cli` crate's Clap version surface. No client is
installed/upgraded here.
The default cached schedule screen still performs no grant read. Unknown balance/detail fields are
not verified zero, ineligibility or unlimited expiry. Usage credit balances are not reset grants.

Offer reads coalesce and are limited to once/minute/Pi principal-workspace context within the shared router process;
failures back off for that minute and retain visibly stale prior offers. The returned count is
authoritative even when details are capped. Opaque grant/account IDs and arbitrary provider
strings are not rendered; the view shows reported status and grant/expiry times. Per-grant window
applicability and history remain explicitly unreported when the API supplies none. Missing/expired
expiry, unknown reset type/status, zero/unknown balance and unverified main-quota eligibility do
not enable a fresh consume. The provider is the final eligibility authority.

With UI support, select a FREE grant, then separately confirm the current Pi account/workspace,
main quota, one-grant consumption and expiry. The adapter revalidates identity, grant terms and
live eligibility after confirmation. Print/JSON output lists offers without exposing redemption;
RPC supports the same explicit selection/confirmation dialogs, never a model-callable consume tool.
There are no paid purchase, extra-usage enablement or automatic-redemption paths. Embedded usage
adapters must support targeted `invalidate`; otherwise redemption is explicitly disabled while
read-only listing remains usable. Restart Pi after package updates to replace old process-global
usage/controller instances.

Account binding uses Pi's existing Codex OAuth credential owner, including refresh. A dedicated
`codex app-server --listen stdio://` process receives the documented experimental
`chatgptAuthTokens` login after initialization opts into `experimentalApi`. Its home, Codex home
and working directory are a private empty temporary directory, so neither a separate CLI login
nor project Codex configuration is inherited. Tokens travel only over private stdio, not argv,
logs, transcript messages or the journal. The JWT subject and workspace must remain identical
through token rotation; optional user metadata is not substituted for a missing subject. Changes
abort the operation. This is not independent JWT signature
verification or an executable-attestation claim: Pi owns credentials, the provider verifies them,
and the user-installed first-party client is trusted. Credential waits are bounded to 10s, RPCs
to 25s, and client version checks to 3s. Stderr is discarded. Cleanup escalates to SIGKILL after
1s and bounds exit confirmation to 3s; unconfirmed exit retains private temporary state.

A versioned append-only ledger under `<agentDir>/router-codex-resets/<workspace-digest>/` stores
only identity/workspace digests, the logical attempt UUID, opaque selected grant ID, creation/expiry
times and known outcome.
Directories/files are `0700`/`0600`; insecure, symlinked, oversized or corrupt state fails closed.
The [schema](schemas/codex-reset-journal.schema.json) matches runtime validation. Fully written
records are fsynced and exclusively published before dispatch. Concurrent fresh attempts compete
for the same workspace sequence, so only one wins; in-process active attempts are also shared
across reloads. Switching principals in the same workspace cannot bypass unresolved work, and
reconciliation refuses a different principal until the original account context is restored.
These local records are private operational state, not public debugging artifacts. Known successful
receipts suppress repeat use of a grant even if the provider's offer response has not caught up;
the provider's reported count is displayed, never locally decremented or fabricated.

Publication itself establishes the unresolved barrier, even if this process later fails identity
validation, is cancelled before its own dispatch, encounters an error/missing method or crashes.
Another process may already be reconciling that published claim. A process-local observation cannot
prove global non-dispatch. `noCredit` and `nothingToReset` remain distinct reported refusals, but
also retain the barrier: neither fences another same-key request that may still be in flight.
The command reports that refusal separately from the UNKNOWN global outcome and requires
**Reconcile SAME**, never claiming that no grant was consumed.
Timeout, lost completion or reload likewise leaves that original attempt unresolved, blocking new grants. Inspection never replays it. A separate **Reconcile SAME** action
requires another explicit confirmation, reads current offers/account state, and uses the original
grant and provider idempotency key. It may consume that original FREE grant if the first request
never completed; it cannot select another grant or UUID. Concurrent idempotent successes are
equivalent. Only `reset`/`alreadyRedeemed` may publish a terminal receipt. There is no time-based
expiry, stale-lock reclamation or automatic replay. This intentionally favors a retained barrier
over silently spending another grant. If reconciliation keeps refusing or the client lacks the
method, use the official UI; Pi does not invent a safe release from those observations.
Legacy `notDispatched`/refusal receipts are treated as unresolved, not trusted as safe release.
A following legacy attempt makes that journal inconsistent and fails closed; an immutable legacy
receipt is never overwritten to manufacture certainty. Use the official UI for that quarantined state.
Unknown or conflicting outcomes remain blocked rather than being guessed successful or retried
automatically. Do not delete the ledger to bypass unresolved work.

Confirmed success invalidates only Codex usage evidence and pre-reset read ownership, then reads
banked offers and authoritative quota separately, even if saving the known outcome receipt fails.
The unresolved attempt remains retained, but a local persistence failure cannot keep pre-reset
quota evidence authoritative. A failed/cancelled refresh does not erase a
confirmed redemption, justify another grant, invent new allowance or zero counters. Only fresh,
exact window/provider/family evidence can reconcile a corresponding confirmed block; unrelated
blocks stay untouched. Late pre-reset reads cannot re-confirm old exhaustion after invalidation.
The command emits no wake/resume event: parked work retains ordinary re-admission and goals/loops
still require explicit resume.

Official handoff: in Codex CLI, `/usage` -> **Redeem reset**. If absent, use desktop
**Settings > Usage & billing** or web **Usage settings**. Verify account/workspace, covered
allowances and expiry there before confirming a FREE banked reset. **Buy an instant reset** is a
separate paid flow, excluded here. If completion is uncertain, inspect Usage/history before trying
again; do not spend another grant to test success. Then refresh schedules in Pi. This remains the
handoff for unavailable clients/capabilities and unreported grant terms. `/router reset` remains a
LOCAL block-clear command, not server quota or grant consumption.

### Provider contract evidence and staged design

Research checked 2026-11-12, without authenticated requests, terminal scraping or provider mutations.
Executable adapter proofs use synthetic clients, not an authenticated installed Codex:

- The official [reset guide](https://help.openai.com/en/articles/20001498-how-resets-work-in-codex)
  documents discretionary free banked grants, grant-specific expiry, covered main allowances,
  eligibility, the CLI handoff and 30-day banked history. Product UI alone is not API evidence.
- OpenAI Codex release `rust-v0.167.2`, published 2026-11-11, resolves through annotated tag
  `08a3b12b3298577534a28b62ed976acf8de66eda` to commit
  `ce21072c90d32c40af7a55b60b2fb35c84a43a6a`. Its first-party protocol
  [source](https://github.com/openai/codex/blob/ce21072c90d32c40af7a55b60b2fb35c84a43a6a/codex-rs/app-server-protocol/src/protocol/common.rs)
  declares `account/rateLimits/read` and `account/rateLimitResetCredit/consume` without an
  experimental method annotation. The version-pinned
  [processor](https://github.com/openai/codex/blob/ce21072c90d32c40af7a55b60b2fb35c84a43a6a/codex-rs/app-server/src/request_processors/account_processor/rate_limit_resets.rs)
  requires Codex-backed authentication, a nonempty idempotency key and an optional nonempty grant ID.
  The pinned [CLI](https://github.com/openai/codex/blob/ce21072c90d32c40af7a55b60b2fb35c84a43a6a/codex-rs/cli/src/main.rs)
  uses Clap's version surface from its
  [crate](https://github.com/openai/codex/blob/ce21072c90d32c40af7a55b60b2fb35c84a43a6a/codex-rs/cli/Cargo.toml), `codex-cli`.
- Crucially, the public [app-server docs](https://developers.openai.com/codex/app-server/),
  sections **Rate limits (ChatGPT)** and **Earned rate-limit resets (ChatGPT)**, independently
  document this JSON-RPC contract. This is a supported first-party client surface, not permission
  to automate its private backend. `rateLimitResetCredits: null` means unknown; `credits: null`
  means count-only; a fetched empty array is distinct. `availableCount` is authoritative because
  details can be capped. Detail rows report ID, reset type, status, grant/expiry times and optional
  title/description, not necessarily full history or quota applicability.
- The documented consume call uses one UUID per logical attempt, reused only for that attempt.
  `reset` and `alreadyRedeemed` are success; `nothingToReset` and `noCredit` are distinct refusals.
  Refresh `account/rateLimits/read` afterward; never derive new windows from the consume response.
- No standalone noninteractive `codex reset` command was verified. No direct provider HTTP
  listing/redemption contract was established. Anthropic
  [extra usage](https://support.claude.com/en/articles/12429409-extra-usage-for-paid-claude-plans)
  is paid consumption, not a free reset. Paid weekly resets are a
  [separate product](https://help.openai.com/en/articles/20001507-paid-weekly-work-and-codex-rate-limit-resets).

Stage 1 is the router-owned cached schedule interpreter/native view. Stage 2 adds the isolated,
account-bound first-party adapter, actual offer listing and explicitly confirmed FREE consumption
above, without SessionKit or a universal redemption framework. `tests/scenarios/codex-resets.test.ts`
executes the real Pi command and adapter against a real credential-free faux app-server process:
a backend-completed/lost-response attempt survives reload, reconciles with the original key, and
records exactly one spend. Unit/boundary tests cover zero/expired/ineligible/unknown grants,
version/capability/auth mismatches, private-state validation, cancellation, concurrent claims,
pre-reset read races, uncertain outcomes and success followed by refresh/receipt failure.
`tests/codex-cross-process.test.ts` uses two actual isolated controller processes, IPC barriers and
shared real journal files. It pauses the publisher after claim publication, dispatches reconciliation
from the other process, then exercises identity/cancel/error/missing-method/refusal/crash outcomes
and response loss. Fresh grants remain blocked until explicit original-key success; reload never
replays a consume. These tests run under both Node and Bun, without provider network traffic.
No authenticated LIVE redemption or paid call is part of development tests; live provider behavior
and runtime client installation are NOT RUN by these synthetic proofs. Paid purchase, extra-usage
enablement and automatic redemption remain excluded.

Development:

```sh
# From the monorepo root:
make install-owned
npm run check --workspace @nredd/pi-subscription-router  # Biome, types, full Node and Bun suites
make check
```

Journal permission tests explicitly set and verify insecure fixture modes after creation, so a restrictive
`0077` umask does not turn the rejection case into valid private state. Production directory checks still
reject group/other access and symlinks without repairing existing state.

The `lint` and `format` commands run Biome on the package directory using the shared root configuration.

`tests/scenarios/` covers retry/unconfirmed recovery, terminal-error inertness (cut R1), partial-stream refusal, cancellation,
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
the failed member, confirmed-quota-only failover and partial-output replay refusal (the per-turn terminal
recovery caps went with cut R1). `wait|fail`, first blocker/minimum wake hints and tier isolation are unchanged. A wake is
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
  quota recovery reselects, refusing transparent replay of partial output.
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
