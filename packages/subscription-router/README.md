# pi-subscription-router

`router/<profile>` virtual models route requests across API and subscription models using cached
quota and an explicit per-profile policy. Start with [installation and configuration](#standalone-use),
then the [routing policy](#routing-policy).

The [publication workflow](../../docs/releases.md) publishes `@nredd/pi-subscription-router` to npm with provenance.
See the [monorepo development commands](../../README.md).

In the TUI, `/router`, `/router status`, `/router refresh`, and `/router explain <profile>` open a
transient inspector. Status and refresh group quota bars and reset times, denials, profile forecasts,
the current session and recent decisions. Use arrows, Page Up/Down, Home/End to scroll, `y` to copy,
and Escape or `q` to close. The inspector works with or without session-kit.

`/router status` is a user-requested display, distinct from the cached subscription usage section
added to the system prompt, which is persisted in session JSONL and included in JSON-mode system
events. Denial-store failures remain fail-closed: when a session surface is available, diagnostics
use TUI/RPC notifications or stderr in headless modes. Diagnostics raised before a surface exists
are buffered until one becomes available.

## Development

Tests live in `tests/`, with non-test code and data in `tests/fixtures/`. Shared clocks and
recording Pi doubles come from `@nredd/pi-test-lib`. The byte-pinned legacy oracle in
`tests/fixtures/legacy-oracle/` must never be edited or regenerated; root Biome disables
formatting, linting and assists there. Snapshot provenance and oracle rules are below;
`tests/policy-compatibility.test.ts` and `tests/policy-differential.test.ts` keep warning headers.

Headless session scenarios use `@nredd/pi-test-lib/harness`. The graph tests follow the router suite and the package-local
`tests/footer-router.test.ts` through the public SDK. Both run on Node and Bun. Historical stock-port decisions follow.

- `core-settle-cancellation.test.ts` was deleted (see "Approved test-only cut T1" below).
- `ownership.test.ts` needs requester-owned selection state so a pin, profile switch (including
  away-and-back), shutdown or abort invalidates an in-flight retry confirmation.
- `recovery.test.ts` runs the retry-recovery cases and pins that a terminal error stays inert.
- `shared-runtime.test.ts` needs retry routing to carry the requesting session and its durable
  model changes, even if only a sibling session loaded the router extension.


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

Unchanged by R1: the retry route (upstream auto-retries, `reason: "retry"`) was changed by R2-R6 and D2-D4 below, so it no longer confirms, marks or fails over; a route without a requester that is not a retry still writes through the registrant as before (retries: R2-R4 below); the usage cache, in-flight read coalescing and the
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
assertion was removed or weakened. Both run in the package `test` gate (default Vitest include).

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
`FailureContext`, `ConfirmationEvidence`, `Evidence` and the `MAX_*_BLOCK_MS` caps. `src/evidence.ts` is deleted and the `EvidenceDecision` type no longer exists. Removed from
`src/policy.ts`: `PolicyContext.retryUnconfirmed` and its `unconfirmed-retry` override. Proof of deadness: `grep` finds no caller of any of these
outside tests, and no route in the extension reaches them. Removed with it: `ExhaustionTracker.record`, `markEvidence`, the `evidence`/`expiry`/`cause`/`markedAt` mark fields, the failure-dedupe and
collector-lifetime logic of `ExhaustionTracker`, `COLLECTOR_EVIDENCE` and `COLLECTOR_FRESHNESS`. The remaining mark machinery and the
provider declarations are removed by D4 below. Production cut, separate from the test-only cuts.

**Dropped production code D4 (owner-approved, #1715): the exhaustion-mark machinery, failure classification and the evidence declarations.**
After D3 nothing in the extension ever wrote a mark, so `grep` found no production caller of `ExhaustionTracker.mark`/`blocking`/`active`/
`reconcile`/`subscribe` (callers were `Router.quotaFilters`, `subscription_usage`, the usage RPC, the view writer and
`CodexResets`). Removed:
- `src/exhaustion.ts`: `ExhaustionMark`, marks, backoff, projection, `blocking`, `active`, `reconcile`, `subscribe` and the clock
  constructor arguments. The tracker is now the provider denial latch only, `new ProviderDenialLatch(denialDir?)`;
  The legacy `ExhaustionTracker` alias has been removed.
- `src/router.ts`: the confirmed-mark branch of `quotaFilters` and the `observeResets` hook (`UsageService.observeResets`,
  `UsageDecider.observeResets`). The always-passing `confirmed-quota` filter is kept so persisted decision JSON keeps its shape.
- `src/failure.ts`: every non-denial class (`billing`, `daily`, `rolling`, `hinted`, `per-minute`, `unknown-quota`, `weak`, `not-quota`),
  `nextPacificMidnight` and the quota parsers. Only `isProviderDenied` remains, which `Router.refuseDenied` and `message_end` use.
- `src/config.ts` and `schemas/subscription-router.schema.json`: the provider declarations `evidence`, `fallbackOnReadError` and `failure`
  (`parser`, `minHintSeconds`, `repeat`, `maxBlockMinutes`). A config that sets them is now rejected as an unknown key. The "Confirming
  evidence" README section and `examples/providers.json` entries were removed with them.
- `src/index.ts` output: the `subscription_usage` tool no longer lists `blocked ...` lines or `details.blocks`, the usage RPC reply is
  `{ snapshots }` without `blocks`, and `/router reset` only clears provider denials.
- `src/view.ts`: `describe`, `ProviderView` and `UsageReplyV2` (the v2 reply was never served); only `ProviderDisplay` remains.
- `src/view-store.ts`: mark rows and the tracker subscription; `bindViewStore(agentDir, usage)`. Rows carry no `marks` field. Readers
  (`session-kit`, `preset`) treat `marks` and RPC `blocks` as optional, so they are unchanged; `tests/fixtures/router-view.json` (writer and
  `session-kit` copies) lost its `marks` entries and one `session-kit` reader assertion went with the fixture's observed mark. The shared
  `views.json` reader fixture still carries `marks`/`blocks` for readers that tolerate them.
- `src/usage.ts`: the `subscribe` unsubscribe closure (never called).
Still present, not dead: the always-pass `confirmed-quota` filter name, so `router:decision` entries keep their shape. Production cut.

**Approved test-only cuts T5 (coverage, owner-approved, #1715): tests that only exercised the code removed by D4.**
- `tests/scenarios/inferred-evidence.test.ts`, `tests/reset-reconciliation.test.ts`, `tests/failure.test.ts` (classification tables; replaced by
  a small `isProviderDenied` table), `tests/view.test.ts`
- `tests/view-store.test.ts`: the mark-based cases "publishes the latest marks and clears them without a usage read", "cold publisher
  preserves live rows", "oversized reading does not retain cleared blocks", "unsubscribes from cache and tracker updates" and "replaces a
  nonempty prior view with a bounded projection when the current view exceeds the reader cap"; the symlink, total-cap and stale-alias cases
  were rewritten without marks
- `tests/router.test.ts`: "leaves a continuation's previous model once its family is marked", the `ExhaustionTracker` backoff and reset
  cases; `tests/usage-rpc.test.ts`: "expires a confirmed no-reset block by elapsed time after rollback", "keeps confirmed no-reset backoff across
  wall jumps until elapsed expiry", the mark clamp case of the admission test, and "tool names the families of a model-scoped block" (the
  non-string admission test was rewritten without a mark)
- `tests/codex-resets.test.ts` and `tests/usage.test.ts`: the mark and `reconcile` assertions (the cases themselves stay)
- `tests/policy-differential.test.ts`: random tracker marks are no longer generated or compared with the oracle; the snapshots were regenerated
- `tests/policy-schema.test.ts`: the `evidence`, `fallbackOnReadError` and `failure` accept and reject rows, replaced by three "unknown key" rows
- `tests/antigravity.test.ts`: the `describe()` view assertion
- `tests/fixture-boundary.test.ts`: "rejects the real router footer test's transitive fork interactive host" is replaced by "the real router footer test reaches the stock interactive host without fork testing exports" and "rejects an injected fork interactive host in the real router footer test graph"
- `tests/usage-rpc.test.ts`: "notifies terminal exhaustion only for an active requester (cancelled=%s)" (two params; it pinned the settle-time notice removed by R1)
- `tests/scenarios/failover-bounds.test.ts`: "an already-running exhausted profile settles with error, not a parked or scheduled replacement" and "changing quota evidence and physical destinations never resets terminal recovery budgets" were replaced by R1 cases of the same files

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

The terminal cases in `tests/scenarios/` and `../session-kit/tests/host/quota-goal.test.ts` require the original error to stand without a second dispatch.
Retryable 429 cases exercise dispatch, ownership and cancellation in this package. The package contract checks the shipped extension against stock Pi.
Scripted responses stay with the relevant tests.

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
without snapshot updates. Later approved cuts changed the live snapshots. All observations, credentials and errors are synthetic.

SHA-256:
- Original `policy-compatibility.test.ts.snap`: `2443a743de81c2170ea4ac1ed35133cfcb555520b4d30ca6588d45a12fa59a01`
- Current `policy-compatibility.test.ts.snap` (updated for #1794: `credits.unlimited` no longer outranks measured windows; and for #1874: each decision says its cause and a kept continuation is recorded): `1d8fc8c164a4a03688781bc285fcc61fa2983dd072c58aaad9f4b6b7dfca9344`
- Archived `policy-compatibility-edges.test.ts.snap` at `3a0df3a9e71f987bf27d410bd514933a44078e9f`: `182e2d8c55c97a042d67ea373e51e4b03fb6e7a6fa781845060aef6c23800959`
- Current `policy-compatibility-edges.test.ts.snap` (updated for #1874: each decision says its cause): `441dea0b5710bd9f703a8ffba5d237f6b3f8aa661912062fb46b3f47990fdb6e`

**Approved cut (#1794): remove `unmeasured-subscription` and `unlimited` rank precedence.** `QuotaScore` and `Metric` use two ranks (`measured` > `fallback`/`unknown`). `credits` are display-only and never bypass exhausted windows in `UsageService.decisionFor`; an empty fresh snapshot (`windows: []`) with `credits.unlimited` scores neutral `1.0` instead of a rank-3 monopoly. `tests/policy-differential.test.ts` narrows generated `credits.unlimited` to `false` when comparing against the untouched frozen legacy oracle and adds explicit assertions for the new behavior.

**Approved cuts (#1881): legacy bytes changed by the routing policy redesign.** Each entry records
what changed, when it can differ and what it leaves alone.

- #1871: a `remaining` metric labels its limiting window with that window's own `basis`. It used to
  take the `basis` of the first window in the snapshot sharing the limiting window's name. The
  `basis` of a `remaining-balanced` or `lexicographic` metric, and so the `~` and `(estimated)` or
  `(local)` marks printed for it, can differ only when one snapshot holds two windows of the same name
  with different `basis`. The metric's value and limiters are unchanged, so no choice
  changes. Legacy `ordered` and `balanced` never read this metric. No pinned receipt, snapshot or
  oracle comparison changed.
- #1870: `/router explain` serializes the one `Decision` of a fresh dispatch instead of deciding and then
  re-reading and re-evaluating every member of a legacy profile. Its bytes are the same: a blocked
  member's rows are read in the observation (`Router.observe` with `every`), where they were read just
  after, and an ineligible member is never scored, kept or chosen, so no choice, `cause` or
  published score can differ. They can differ only if the clock moves between those two reads, which
  is the defect. Legacy `router:decision` records, the compatibility snapshots and the oracle
  comparison did not move.
- #1871: every usage read a decision makes is judged at the instant the decision read once: eligibility
  (`UsageService.decisionFor`), the cached reading (`peek`) and the ledger's reading. A decision whose
  reads straddle a window's reset used to admit a member by one instant and rank its full window by
  the other; it can differ only when the clock crosses a reset or a freshness deadline during one
  decision. A recorded legacy route still reads the clock twice, because its pinned record is stamped
  when it is recorded.
- #1872: `UsageSnapshot` gains an optional `ttlMs`, which the local ledger sets to 60000 on its readings,
  so `router:rpc:usage` replies for a ledger reading carry it; `/router explain` `snapshot.ttlMs` is
  unchanged and now survives a copy of the snapshot. No choice, record or printed line changes.
- #1874: status, the forecast and the decision log print the cause and the score that decided. No
  choice, route, admission, error or dependency read changes: the differential suite still compares
  every route outcome with the oracle, and the simulator and hidden-limit baselines are untouched.
  What changed, always unless a condition is named:
  - Every `router:decision` entry gains a `cause` key after `blocked`. An entry under a spread metric
    (`diversity-balanced`) also gains `compared` and a `spread` beside each measured candidate, and on
    a warm turn its candidates' `quota.score` is the unspread base that was compared, not the spread
    value. The keys an entry already had keep their bytes otherwise, legacy and v1 alike
  - A legacy continuation, or a `balanced` direct call, that keeps its eligible previous model is now
    recorded: an entry with that `cause`, no `candidates` and no `blocked`. It is still not scored, reads
    nothing more and writes no heat. The session log appends it only when the profile's last persisted
    model differs; `/router status` lists it among the last five
  - The first line of a printed decision ends `(<strategy>; <cause>)`, not `(<strategy>)`. Candidate and
    blocked lines keep their bytes, except that a spread score prints both readings
  - `/router status` prints a `diversity-balanced` score as `score 1.200 (base 0.600 x spread 2.000)`.
    Legacy and `remaining` scores print as before
  - The session forecast prints the cause: `ranked first`, `switched: ranked first` when the session
    moves, `kept: within the switch margin (...)` with both scores and the threshold. It no longer says
    `kept: ranked first or within the switch margin` for a previous model that simply ranks first
  - `/router explain` JSON gains a `cause` key and its text header ends `(<cause>)`. `snapshot.ttlMs` is
    60000 for a reading the local ledger synthesized; it stays 300000 for a collected or missing one
  - A legacy evaluation is told the request's reason (it was always told `user`). Nothing serializes
    it and no rule reads it without an incumbent, which only a `balanced` user prompt passes
  - Both compatibility snapshots (hashes above), every entry of `tests/fixtures/policy-replay.json`
    (three kept legacy entries added) and the decision comparison in `tests/policy-differential.test.ts`
    changed with this: the oracle's records must equal the current ones without `cause`, and a kept
    record must have no oracle record
- #1875: a `kind: "rolling"` window scores with time left 1. It used to be paced against its
  `resetAt` like a fixed reset, and a rolling window's `resetAt` is when its oldest usage ages out.
  The `balanced` score, its `roundoff`, the limiting window and so the choice, and the same figures
  under `diversity-balanced`, can differ only for a member with an open rolling window whose
  `resetAt` is less than its whole `durationMs` away: a declared rolling window with usage older
  than the read, or a collector reading that marks a window rolling. With 10% of a 5 h window used
  the score was 0.903 after a minute, 4.500 after four hours and 18.000 from 4 h 45 min on, and is
  now 0.900 throughout. A window with no `kind` or `kind: "calendar"` scores the same bytes, as do
  `ordered`, `remaining` metrics and blocking, which still reads `resetAt`. The differential
  generator sets no `kind`, so the oracle comparison did not move.
- #1876: an allowance clamp in the ledger keeps the later reset. A second quota refusal for a group
  whose clamp is still running used to replace it, even with an earlier reset or with the 15-minute
  default cooldown. It can differ only when two refusals for one quota group overlap (parallel requests,
  or two processes); the group then stays blocked until the later reset. A single refusal, the clamp's
  end and a success clearing it are unchanged, and a window without a `blocks` flag blocks exactly as
  before. The process's own allowance cooldown, which `/router status` and the exhausted-chain
  `resetAt` read, now follows the same rule: it used to be overwritten by a later refusal, so after
  overlapping refusals status could name an earlier time than the one the group was blocked until
- #1877: a subscription with `auto: true`, no collector and no declared windows learns its limit from
  quota refusals. Nothing changes for a measured provider, a provider with declared windows, a
  pay-per-token key or a config without `auto`: the oracle comparison and the simulator baseline did
  not move. What changed for the learning provider:
  - After a recognised refusal that names a period, the provider has a usage reading: a rolling
    window per learned period. It then ranks as measured, ahead of unknown members, where it used to
    tie with them on chain order, and it is ineligible while a learned window is at 100%, where it
    used to be eligible again as soon as the clamp ended. Its status rows, `router:decision` entries
    and `/router explain` rows carry a score and windows, and it gains a `router:rpc:usage` view and
    a footer row. Before its first refusal every one of those is unchanged
  - `/router status` gains one line per such quota group, after the collected providers' lines:
    `limit not observed; ...` before a refusal, `~62% of 24h (learned 12 Dec)` after
  - `virtual-usage.json` gains `last` on such a group from its first answered request, and `levels`
    from its first refusal
  - `parseAllowanceExhaustion` returns `periodMs` beside `resetAt` for a wording that names a period
    length; what it recognises is unchanged
  - `tests/hidden-limit.test.ts` refusals per period went from `[1, 1, 1, 1]` to `[1, 0, 0, 0]` in
    all four cases, with the subscription answering `[12, 11, 11, 11]` (requests) and
    `[11, 10, 10, 10]` (tokens) where it answered 12 and 11 every period; after the limit drops to 5,
    from `[1, 1]` answering `[5, 5]` to `[1, 0, 0]` answering `[5, 4, 4]`
  - A level is learned low, never above the limit, when a fixed period's reset falls inside a ledger
    minute: the minute the period began in may hold the period before's usage, so it is left out of
    the measure. A reset on the minute counts that minute as before. Three requests before and three
    after a reset at 00:00:30 of a limit of 3, refused at 00:04:45, had measured 5 (a level the provider
    refuses under) and now measure 1; refused in the same minute they measured 5 and now learn nothing
  - `parseAllowanceExhaustion` also returns `unit` (`requests` or `tokens`) when the matched wording
    names it (`tokens per day`); nothing else is recognised for it. A refusal that names its unit
    learns that unit alone and leaves the other as stored; one that names none still learns both. A
    token limit of 12,000 a day learned at 10 requests / 11,000 tokens from a refusal that names no
    unit diverted to the paid key after ten 100-token requests with 11,000 tokens of the limit left;
    from one that names tokens it learns 11,000 tokens and no request level, and the subscription
    answers all thirty 100-token prompts
- #1878: a learned limit stops blocking once no refusal has confirmed it for the longer of seven
  days and its period, and `/router reset` forgets learned limits. As with #1877 this touches only a
  subscription with `auto: true`, no collector and no declared windows: the oracle comparison and
  the simulator baseline did not move. What changed:
  - A learned window whose level is that old says `blocks: false`. Its provider is eligible at 100%,
    where it was ineligible until usage aged out, and ranks at score 0.000 there, ahead of members
    with no usage reading. The next refusal confirms the level and it blocks again
  - `/router status` prints `at least 49 requests/24h, re-checking` for such a level, where it
    printed `~100% of 24h (learned 1 Jan)`
  - The `reset` notice reads `subscription-router: cleared LOCAL provider denials, cooldowns and
    learned limits; provider state unchanged` (it read `... denials and cooldowns; ...`), the command
    description names learned limits, and `reset` removes `levels` and `last` from every group of
    `virtual-usage.json`
  - A refusal that measures nothing dates a level already stored for its period. It used to change
    nothing; it still creates no level and changes no level's counts
  - An allowance clamp adds its `allowance` window beside a full learned window that no longer
    blocks. Beside one that blocks it adds none, as before
  - A level is read only for a provider that learns. One stored before the provider got a collector,
    or before `auto` was removed, used to show as its window while no collector reading was cached
  - The system prompt's usage line prints `full, re-checking` for a full window that says
    `blocks: false`, where any full window read `exhausted until ...`. No provider on that line has
    such a window today: it lists collected providers, and only the ledger writes the flag
- #1879: fresh placement and warm retention share one margin on unspread scores. Legacy `ordered` and
  `balanced` choices, records, snapshots, the oracle comparison and their simulator rows did not move:
  a legacy margin has no floor and no metric without spread has a second reading. What changed:
  - `diversity-balanced` choices. A fresh request used to take the highest spread value of all members;
    it now takes the highest among those within the margin of the best unspread score, so a member more
    than `(1 + switchMargin)` times (plus 0.01) behind the best is never chosen for spread. A user turn
    used to be warm while its quota group had been routed to within 5 minutes; it is now warm within 5
    minutes of the end of the session's own last response, and a cold one is placed like a fresh
    request where it used to hold a margin on spread values. The idle factor (1 just routed to 2 long
    idle) is gone: `spread.factor` is `1 / (1 + heat)`, at most 1. `stickiness: "none"` now has the
    warm span too
  - Every v1 policy with a positive `switchMargin` (`remaining-balanced`, `lexicographic`,
    `diversity-balanced`) adds 0.01 to the margin's threshold. It can differ only when the best score
    is between `(1 + margin) * incumbent` and that plus 0.01: an incumbent with 2.0% left now holds
    against 2.5%, and an empty one against anything up to 1%. Zero-margin policies are unchanged
  - A session that stays writes no heat (it used to refresh its group's last-routed time), and the
    queue no longer keeps that time or a sequence number
  - Records under `diversity-balanced`: `compared` is gone, each candidate's `quota.score` is always
    the unspread base (it was the spread value on a cold turn), and a `spread` cause, or `switched`
    with a `spread` field, carries the chosen score, the best and the threshold when heat placed the
    request off the best. A v1 evaluation's `override` says `spread` there and no longer says `warm`.
    Every margin `threshold` of a v1 policy includes the floor
  - Printed scores under `diversity-balanced`: `score 0.600 (x spread 0.500 = 0.300)`, the unspread
    score first, where it was `score 0.300 (base 0.600 x spread 0.500)` or, warm,
    `score 0.600 (unspread base; value 0.300, spread 0.500)`. The cause no longer ends
    `on unspread base scores`
  - The three `diversity-balanced` entries of `tests/fixtures/policy-replay.json`: no choice or cause
    moved; each loses `compared`, and with no heat in a frame every spread factor is 1 where the idle
    factor made it 2, so each measured `metric.value`, `tuple` figure and `quota.score` halves to its
    base
  - The `diversity-balanced` simulator rows moved with each of these steps. Their figures have one
    home, the [simulator measurements](#simulator-measurements), which
    `tests/policy-simulator.test.ts` pins
  - Owner decision, same step: the default margin of `diversity-balanced` is 1, a substitution factor
    of 2, where it was 0.2. `DEFAULTS.switchMargin` is 1 and the legacy 0.2 moved to
    `DEFAULTS.legacyMargin`; the automatic tiers no longer state `switchMargin: 0.2` and take the
    default. It can differ only for a `diversity-balanced` profile with no `switchMargin` of its own,
    the automatic tiers included: a warm session now leaves when the best scores more than
    `2 * incumbent + 0.01` (it was `1.2 * incumbent + 0.01`), and a fresh or cold request may be
    spread to any member the best does not beat by more than that. Such a profile's v1 evaluation
    serializes `"switchMargin":1` where it was `0.2`, and its `threshold` and printed `moves above`
    figures follow. An explicit `switchMargin`, legacy `balanced` (0.2, no floor), `ordered` and the
    zero default of `remaining-balanced` and `lexicographic` are unchanged, as are the oracle, the
    differential comparison, both compatibility snapshots and every entry of
    `tests/fixtures/policy-replay.json`
  - Owner decision, same step: a refused turn carries a session's warmth on. A `diversity-balanced`
    user turn was warm within 5 minutes of the end of the last successful response; it is now warm
    while no 5 minutes passed without a response from that answer, through each failed or aborted
    response since, to the request. It can differ only when the session's latest response failed or
    was aborted: such a prompt is held inside the band where it was placed like a new session's. No
    other policy has a warm span. `PolicyContext`, `DecisionRequest.previous` and `settle` gain an
    optional `failedAt`; `answeredAt` (`router.ts`) is replaced by `lastAnswer`. No serialized record
    gains a key
  - Pinned expectations that changed with those two decisions:
    - `tests/policy-spec.test.ts`: `DEFAULTS` is `switchMargin: 1, legacyMargin: 0.2` (was
      `switchMargin: 0.2`); the two default `diversity-balanced` rows compile to `margin: 1` and
      serialize `"switchMargin":1` (were 0.2), and the hand-stated expansion equal to the default
      carries `switchMargin: 1`
    - `tests/families.test.ts`: every automatic tier has no `switchMargin` (was 0.2)
    - `tests/affinity.test.ts` and `tests/explain.test.ts`: the session forecast reads
      `moves above 1.810` (was 1.090) and `moves above 1.110` (was 0.670); the switch after it needs
      25% left against 60% (was 40%). The issue's four situations state `switchMargin: 0.2`
    - `tests/fairness.test.ts`: the weekly-drain rows observe 42% then 42% against 10%, 10% and 40%
      (were 70% against 10%, 10% and 100%), far enough apart to move a session at factor 2. The
      dispatch order they assert is unchanged
    - `tests/google-ai-ultra.test.ts`: the measured provider reads 60% used (was 20%), so it stays
      outside the band of the untouched one and heat cannot place the second prompt on it
    - `tests/policy-simulator.test.ts`: the `diversity-balanced` row is the factor-2 row and the
      former default is pinned as `diversity-balanced x1.2`. The single-seed rows are replaced by
      least / median / most rows, and the `remaining-balanced x1.2` and `x2` rows are gone. The warm
      column changed from moves within the span of the last answer to the router's `isWarm`, so its
      change with the refused-turn rule is explained, with every figure, under
      [simulator measurements](#simulator-measurements)
    - The fan-out at one instant is under [simulator measurements](#simulator-measurements)

- #1880: none. `strict-priority` and `remaining-balanced` are documented as aliases of `lexicographic`,
  which they already compiled equal to. Each decision still records the `kind` its profile was
  configured with, so no choice, record, snapshot, oracle comparison, simulator row or hidden-limit
  figure moved. The shipped schema gains `description` keys and the profiles of
  `examples/policies.json` gain a `name`; neither is read by routing.

The independent, verbatim merge-base oracle in `tests/fixtures/legacy-oracle/` adds a fixed-seed 4,096-case
differential property over random snapshots, incumbents and request reasons (tracker marks and retry
outcomes were dropped by D4 and R2-R6). Git blob pins prove the reference source is unchanged; the oracle never delegates to
production selection/routing. No new generator dependency is required.

The receipts include route/thinking, legacy parsed omissions, complete decision JSON/text, complete
status output, admission/recheck hints and failures across all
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
selection, decision bytes (without the `cause` key the oracle never wrote, and apart from the kept
records it never recorded), dependency-call order and tracker changes over 4,096 fixed-seed states.
No fast-check dependency is needed. Do not edit or regenerate this oracle when production changes.
The root `biome.json` override disables formatter, linter and assists for this exact fixture path
because any tool rewrite would violate the byte pins.

## Standalone use

The extension uses Pi and typebox as host peers. Its package contract loads the installed archive in isolation.

Pi (>= 0.99) presents each profile as a `router/<profile>` virtual model.
Each profile has a chain of physical models and an optional [routing policy](#routing-policy).
By default the first eligible model in chain order answers. The other policies rank the eligible
models on cached quota, without adding network reads or changing quota blocks.

Install:

```sh
pi install npm:@nredd/pi-subscription-router
```

Config lives in `<agentDir>/subscription-router.json` (`~/.pi/agent/` by default). No file means
no virtual models. An invalid file is rejected whole and reported on session start.

### Automatic tiers

The personal checkout preset writes [`{"auto":true}`](examples/subscription-router.json).
Standalone installs can opt in with the same file. Pi's available models determine the
candidates at runtime. Sign in with `/login` and inspect them with `/router status`.
The router keeps one newest numbered release per matching provider and family, skips
specialist suffixes, and never borrows a different tier to fill a gap.

| Tier | Anthropic | OpenAI | Gemini | xAI |
| --- | --- | --- | --- | --- |
| `cheap` | Haiku | Luna | Hydrogen | |
| `default` | Sonnet | Terra | Neon, medium | Grok |
| `deep` | Opus | Sol | Neon, xhigh | |
| `frontier` | Fable | Astra | Carbon | |
| `review` | Sonnet | Sol | Neon, xhigh | |
| `review-standards` | Sonnet | Sol | Neon, xhigh | |
| `review-spec` | Sonnet | Sol | Neon, xhigh | |
| `review-coherence` | Opus | Sol | Neon, xhigh | |

All eight use `policy: { version: 1, kind: "diversity-balanced", stickiness: "continuation" }` and `exhaustionPolicy: "wait"`, so they take the [default margin](#defaults-open-to-change). See the [routing policy](#routing-policy)
for selection and `/router explain cheap` for a fresh forecast.

Provider order breaks fresh ties. The default order is `google-ai-ultra`, `anthropic`,
`openai-codex`, `openai`, `xai`, `github-copilot`, `google-subscription`, `google`. Same-group subscription OAuth providers (`openai-codex` and subscription-OAuth `openai` under `"chatgpt"`) deduplicate per profile while metered API keys stay separate. API keys and
subscriptions are eligible regardless of price. **API usage can cost money.** To restrict
the automatic choices to specific providers and set their tie order, edit
`~/.pi/agent/settings.json` on a full checkout and reapply the preset.

```json
{ "piHarness": { "router": { "providerOrder": ["openai-codex", "anthropic"] } } }
```

For standalone use, put `providerOrder` beside `auto: true` in `subscription-router.json`.
An explicit profile with the same name replaces an automatic tier. With `auto` omitted,
only explicit profiles register. On a full checkout, restricted subagents ask the parent
router to apply the same profile to models they can load without extensions. Explicit
global subagent tier bindings take precedence.

### Explicit profiles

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

- `strategy` (`"ordered"` default, or `"balanced"`) or a versioned `policy` selects how the chain is ranked and when a session stays: see [policies](#policies). The two keys are mutually exclusive. Arbitrary chain lengths and providers work, and a provider with no usage reading remains a usable fallback
- `exhaustionPolicy` (`"wait"` default, or `"fail"`) says what a dispatcher that can wait (pi-subagents background jobs) does when every quota-eligible entry is exhausted: park until the earliest reset, or fail now. `maxWaitMinutes` (default unlimited) caps how far ahead a reset may be waited for, and a reset that is unknown always fails. Foreground requests cannot wait and fail either way
- `thinking` pins that entry's level. Without it the selected level passes through
- With `enabledModels` / scoped models, add `router/<profile>` there too

### Provider declarations

Optional top-level `providers` entries are keyed by Pi provider ID. `collector`, `label`, `quotaGroup`, and `windows` are validated and applied:

Merge declarations from [here](examples/providers.json) into an existing config, keeping its
`profiles`. The example's `profiles: {}` registers nothing. No declarations are installed by default.

- `label` takes both `full` and `compact` display names and feeds `router:rpc:usage` `version: 2` views.
- `quotaGroup` groups providers that share one allowance. By default, `openai-codex` and subscription-OAuth `openai` map to `"chatgpt"` (sharing `openai-codex`'s `wham/usage` snapshot), while `OPENAI_API_KEY` stays in `"openai"`.
- `windows` declare `requests`, `tokens` or `usd` limits tracked locally in `VirtualUsageLedger` (`<agentDir>/router-state/v1/virtual-usage.json`, 256 KiB cap, mode `0o600`). A rolling window needs mutually exclusive positive `durationMinutes` or `durationHours`; a calendar window needs `resetRule` with `at` (24-hour `HH:MM`), `timeZone` (a named zone, not a bare abbreviation except `UTC` or `GMT`), `every: "day" | "week"`, and optional `dayOfWeek` (`"monday".."sunday"`, rejected when `every === "day"`, defaulting to `"monday"`). Declared windows (`basis: "observed"`) hard-block at 100%. A rolling window reports `resetAt` as its oldest counted usage plus its duration, the moment that usage ages out, not a moment the allowance refills; status shows it and a block waits for it, but ranking reads a rolling window's remaining fraction alone (time left 1). A calendar window refills whole at `resetAt` and is paced against it.
- `collector.id` names a registered collector, not a URL or a module path. Use lowercase
  kebab-case starting with a letter, at most 64 characters. Omit it to select
  by provider ID. `collector.options` is an opaque object for that collector. No Google OAuth
  client is shipped; `google-ai-ultra` uses Pi's native `/login google-ai-ultra` and has no usage reading unless windows are declared.

A subscription that no collector measures (`google-ai-ultra`, `xai`, `github-copilot`, `openai` OAuth
without a collector) and that declares no `windows` states no limit. It ranks as unknown, and with
`auto: true` the router learns its limit from the provider's own refusals: see
[unmeasured subscriptions](#unmeasured-subscriptions). To state the limits instead, declare them:

```json
{
  "providers": {
    "google-ai-ultra": {
      "windows": [{ "name": "5h", "kind": "rolling", "durationHours": 5, "unit": "tokens", "scope": "provider", "limits": 2000000 }]
    }
  }
}
```

#### What the ledger counts

The ledger sees a session's own responses (`message_end`) and nested or background calls that another
extension reports on the `router:outcome` event: `{ provider, model, stopReason, errorMessage?, usage?,
timestamp?, messageRef? }`, where `usage` is `{ input, output, cacheRead, cacheWrite, cost: { total } }`.

- Every tracked response counts as one request with the usage it reports. A reporter that omits `usage`
  gets a request with zero tokens and zero cost; nothing is estimated in its place. Send `usage` for titles,
  summaries and other direct model calls, or their tokens never reach a token window.
- An aborted request counts only when it reports billable tokens, and never clears an allowance clamp.
- A failed request counts nothing; a terminal allowance error clamps the group instead, and for a
  subscription with no collector and no declared windows also sets its [learned limit](#unmeasured-subscriptions).
- `messageRef` is the response object. The same object reported again (a child's response seen by its own
  session and forwarded by its parent) adds only usage it newly reports, never a second request. Sessions
  of one process share that memory; the `observedUsage` router option lets a test do the same for routers
  it builds itself.

What it reports is the count, never a figure bent to steer routing. A declared window over its limit
shows `usedPercent: 100` (the window contract is 0-100) and the real count in `quantity.used`, with
`quantity.remaining: 0`; `/router status` and the footer show `100%`. Whether a full window makes its
models ineligible is a separate fact, the window's optional `blocks` flag: absent or `true` blocks at
100%, as every declared window, collector window and allowance clamp does today; `false` is a full
window that still ranks on its percentage and never blocks. The ledger writes `false` on a
[learned limit](#unmeasured-subscriptions) that is due for a re-check and on nothing else, and a collector
cannot report it. The system prompt's usage line calls such a window `full, re-checking`, never
`exhausted`. The flag rides on the snapshot windows
of the `router:rpc:usage` reply; `view.json` rows hold collector readings only and never carry it.

Every Pi process on one agent directory shares the ledger file, with no lock. A ledger reads the file
again before each change (a request, a clamp, a clamp reset), applies that one change and replaces the
file at once; a read reloads when the file's inode, modification time or size moved. Processes that
take turns therefore hold the sum of everyone's usage. Two processes that change the file in the same
instant, both reading before either writes, keep the later write: the earlier writer loses that one
change (one request's usage, one clamp or one clamp reset, in which case the clamp returns until its
reset or the next success) and reads the winner's state before its next change. A clamp that is still
running keeps the later reset, so a second refusal never shortens it and two processes agree in either
order; a stated reset wins a tie over the default cooldown. The file format is unchanged
(`version: 1`), so a release from before #1876 reads it as its own, but that release still replaces
the file with its own counts and so drops what other processes wrote meanwhile.

A learned level has one copy, the stored one. A refusal and a success are changes like any other: the
ledger reloads the file, applies its rule to the level it finds and writes. Every process measures
the same usage, so they learn the same level; two refusals of which one is at or below the other
leave the lower level in either order, with the later time; and a refusal lost to a write in the
same instant is learned from the next one. A group that learns adds two optional keys beside
`buckets` and `clamp`: `levels`, a list of `{ periodMs, requests, tokens, at }` by ascending period,
and `last`, the `{ requests, tokens }` of its latest answered request. The file is still
`version: 1`, a file without the keys loads as before, and a group whose buckets have all aged out
is kept for its levels. A release from before #1877 ignores both keys and reads the rest as its own
format; when it writes it drops them, so the provider is unknown again until its next refusal. The
size cap evicts buckets before levels. The re-check and the reset of #1878 add no key and change
none: whether a level blocks is computed from `at` on every read.

The [schema](schemas/subscription-router.schema.json) rejects unknown keys inside provider
settings except inside `collector.options`; `evidence`, `fallbackOnReadError` and `failure` were removed (cut D4) and are now unknown keys. The loader also checks that `timeZone` is known
by `Intl`. Configs that omit `providers` keep their existing behavior. `providers` is now a
reserved root key: an invalid value such as `null` rejects the whole file, so no profiles
register. Other unknown root keys are still ignored.

### Design decisions

Owner decisions for the provider-agnostic router (2026-11-21, #1398; re-derived slice list [here](https://github.com/nredd/pi-harness/issues/1398#issuecomment-7122570197)). Each holds today unless an
issue is named:

- Auth failures (401/403) surface to the caller. A credential-level
  service denial is handled separately (see [terminal provider denial](#terminal-provider-denial)).
- Collectors register across extensions through the versioned registry in
  [collector extensions](#collector-extensions)
- Credit and overage `pools` and `credits` are display-only. In collector readings (`UsageService.decisionFor`),
  only percentage windows block; `credits.unlimited` never bypasses an exhausted window (an empty fresh snapshot with `credits.unlimited` scores neutral `1.0`).
- The router atomically writes cached quota readings to
  `<agentDir>/router-state/v1/view.json` for `/stats`, without triggering provider requests. The
  disk view contains only fields used by `/stats`; the v1 RPC is unchanged. Each provider row is
  capped at 256 KiB and the complete file at 1 MiB (the `/stats` reader cap); when a provider
  reading exceeds either budget, it is dropped, later rows that fit
  are still admitted, and a publisher replaces the prior file with that bounded view (or `[]` when
  its last entry is invalidated or no rows fit, while a cold publisher with no fitting rows
  preserves the prior file). Broken or blank collector display metadata falls back to the provider
  ID without skipping unrelated providers.

  Limits:
  - Pi processes sharing an agent directory are last-writer-wins. A cold process preserves the
    previous file until it has data to publish. After the original publisher exits, `/stats`
    ages its readings to stale.
    #1440 tracks a lease design with writer-owned views and retrieval-time selection.
  - When the file budget runs out, later providers can be dropped without a
    reader-visible truncation indicator (#1440).
  - Labels, families and `display.full` come from trusted in-process collectors. Built-ins are
    fixed, but a custom collector returning account text as a label will persist it. #1440
    tracks persisting only router-owned public labels.
  - An interrupted write can leave a harmless `.view-*.tmp` orphan. Delete it by hand once the
    writer is known to have exited.
- `router:rpc:usage` serves v1 `{ snapshots }` by default and deduplicated v2 `{ version: 2, snapshots, views }` by canonical `quotaGroup` when `params.version === 2`.
- Every `strategy` and `policy.kind` is one rule with one score and one margin: see the [routing policy](#routing-policy).
- Not built yet: an end-to-end third-party collector proof (#1404)
- Decision records live in this README and in commit bodies, not `docs/adr`

### Cached usage and clocks

Eligibility and scores read cached usage only. Each fresh read anchors accepted reset timestamps to
monotonic time. Cached reads (including after failed refreshes) advertise the remaining wait in the
current wall clock without rewriting the provider timestamp. A wall-clock step forward can shorten
that wait; stepping back cannot extend or revive it.

A known collector reset uses that projected deadline. Each reading's five-minute freshness uses
process-monotonic elapsed time, not wall-clock jumps; once observed expired, it cannot be revived by
a clock rollback. A single verdict (`isFreshReading`; observing it latches the elapsed budget) decides
freshness at every exit: cache reuse, a read that completes (one that resolves after its budget is
returned `stale`, never `available`), the deadline fallback and scoring. The verdict travels with the
snapshot, so another loaded copy of the module agrees across a wall-only step; only timestamp-only
snapshots fall back to `wallFresh`. `Router.observe` takes the verdict once per member and
`toKnowledge` folds it into the member's knowledge; the score reads that captured verdict and never
reads a clock for it. A failed
refresh makes cached usage stale and backs off further reads of that provider for 1, 2, 5, then 15
minutes (a server `Retry-After` can lengthen a step, to at most an hour) until a read succeeds.

Limits:

- A clock already skewed when the read starts can still misstate the initial wait.
- Elapsed time is measured by the process's monotonic clock. If it pauses during sleep, cached
  freshness and read backoff can outlast their nominal real-time durations; known resets can
  also stay blocked past real expiry after a rollback. `performance.now()` and `process.hrtime()`
  are not verified suspend-inclusive on macOS ([#1447](https://github.com/nredd/pi-harness/issues/1447)).
- `subagents` parks live quota waits against elapsed time using the admission RPC's relative `waitMs`
  budget. On restart it revalidates each saved park with `refresh: true`, but an `ok` reply is not
  proof (a failed provider read admits), so it keeps waiting for
  the saved target while that is still ahead; only a fresh refusal re-parks from `waitMs`.

`UsageService.get` still takes a `notBefore` boundary: a read that must postdate a failure. No route in
the extension passes one since cut D3 removed retry confirmation; the behavior is kept and tested.
Such a read needs live data read after the failure: a cached or in-flight read from before the
error's timestamp doesn't count, while simultaneous failures still share one request. A failed or
backed-off read confirms nothing. If a later failure supersedes an in-flight read, earlier callers
follow the newer read (or its fresh cached result), rather than treating supersession as failure.
If that newer read is unavailable, an earlier caller may use its own successful snapshot started at
or after its `notBefore` boundary. This fallback never writes shared cache or backoff state: the
newer failure's backoff remains in force. A newer successful snapshot remains authoritative.
At the caller's 20-second deadline, a still-pending newer read cannot hide already completed live
evidence: the caller uses the newest qualifying success in its supersession chain (or cache).
Cancellation never uses this fallback, and neither deadline fallback nor supersession extends the wait.
Reads are ordered by initiation sequence, and a cached or in-flight read counts for a failure only if the
wall clock advanced at least as far as the monotonic clock since it began (200 ms slack). That catches a
net single-direction rollback (it costs an extra read, never a false confirmation). It cannot see opposing
wall steps around a failure (e.g. back 60 s, failure, forward 60 s): net advance then equals elapsed time, so
a read from before the failure can be credited. A rollback within the slack can misorder likewise
([#1462](https://github.com/nredd/pi-harness/issues/1462) tracks the remainder).

### Terminal provider denial

When the router receives a `403` with a recognized affirmative service denial for the credential,
rather than a temporary error or permission refusal for a request or model, it latches the provider
and surfaces a fixed diagnostic instead of the response body. JSON denial bodies must be complete and valid;
malformed or truncated JSON never latches a denial. Later router selections and admission
checks skip that provider across profiles, including sticky continuations. Collector refreshes are
blocked, and reads recheck the latch before publishing or returning superseded evidence. Other providers stay eligible.

Denials have no timer or quota reset. Pi processes sharing `<agentDir>` share local markers under
`<agentDir>/router-state/provider-denials/`. Markers contain no response bodies or credentials.
Only an explicit `/router reset` clears these markers; it does not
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

### Collector extensions

Trusted extensions can call `registerCollector` from `src/collectors.ts` in the installed package.
Register before or after the router extension loads. The built-in IDs `anthropic` and
`openai-codex` are reserved; registering either throws. A collector ID must be a primitive string
Pi provider ID: non-blank, at most 256 characters, no whitespace or slashes. Other values throw and
are never coerced, because Pi resolves a non-string credential argument as a model and reads its
`provider`. For external IDs the last registration wins.
Only the returned handle owns that registration: calling it unregisters, and old cleanup cannot
remove a replacement or restore a previous registration. `handle.replace(adapter)` swaps in a new
adapter for the same ID (another ID throws) and keeps alias grants; it throws once a later
registration has displaced the handle's own. Retirement drops cached usage, aborts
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
resets. Malformed readings return a sanitized error (or retain the previous reading as stale). Accepted readings have
reported basis; extensions cannot set snapshot metadata.

Development:

```sh
# From the monorepo root:
make install
make -C packages/subscription-router check
make check
```


Run `make prek` at the root for the shared static checks.

`tests/scenarios/` covers requesterless retry refusal (cuts R2-R6), terminal-error inertness (cut R1), partial-stream refusal, cancellation,
bounded retries, direct `subscription_usage` execution, all six balanced cases
through the real router factory and
core session harness, under Vitest and Bun. Policy tests add pre-calculus golden
receipts (including full status, numeric/timing boundaries, confirmation races, cancellation and partial
output), a Git-blob-pinned merge-base oracle with 4,096 seeded differential cases, deterministic
exhaustive properties, offline normalized replay, strict failback, raw-remaining
family caps, confirmed recovery and shared-runtime isolation.

`createSubscriptionRouter({ config, usage, tracker?, cooldowns?, now? })` embeds an isolated router with explicit dependencies; the default export still loads agent config and shares usage/blocks process-wide. Scenarios inject a credential-free cache and quota clock; core retries use `baseDelayMs: 0`.

`tests/host/router-admission.test.ts` covers `wait`, `fail` and `capped` with the real router/subagents factories on one fake clock under Vitest and Bun. The optional-router absence case is `packages/subagents/tests/session-scenarios.test.ts` / `absent admission RPC admits physical child`. No installed Pi, owner checkout or `PI_SUBAGENTS_DIR` is needed.

## Routing policy

A profile's policy decides which chain entry answers each request. Every `strategy` and every
`policy.kind` compiles to one rule, and every request goes through it in the same order:

1. [Eligibility](#eligibility) drops the entries that cannot be used now. Nothing after it can deny a request.
2. [Scores](#scores) rank what is left on cached usage.
3. [Keep, move or place](#keep-move-or-place) stays on the session's model or takes the ranking.

The rule reads cached data and one clock read per decision. It never reads the network, uses no
randomness and mutates nothing; only a placement writes [dispatch heat](#keep-move-or-place).

### Objective

- Minimise pay-per-token spend and failed turns.
- Move a warm session only for safety (its model is blocked) or a clearly better rate; otherwise
  spend the allowance that expires first.
- Give no subscription a traffic floor: a paid subscription may sit unused while others have slack.
- Rank on what was observed. No prior, size or trust factor scales a score: a provider nothing
  measures is unknown, behind every measured one, until its own refusals teach a limit
  ([unmeasured subscriptions](#unmeasured-subscriptions)).
- Balance quota headroom, not requests, tokens, dollars, latency or local session usage. Provider
  percentages are account-wide observations: other Pi sessions, other clients and outside use
  contribute to them.
- Never infer a workload class from the request reason or an agent name. A v1 evaluation records
  the caller as `unknown` and no rule reads it.

### Policies

A profile names its rule with `strategy` (`"ordered"` or `"balanced"`) or with
`policy: {"version": 1, "kind": ...}`, never both. Omitting both means `ordered`, and existing
profiles are never migrated.

```json
{
  "policy": { "version": 1, "kind": "remaining-balanced", "switchMargin": 0.2 },
  "chain": [{ "model": "provider-a/model-x" }, { "model": "provider-b/model-x" }]
}
```

`compilePolicy` ([`policy.ts`](src/policy.ts)) turns each into one `PolicySpec { rank, affinity }`:
what to rank by, and when a session stays. This table is that mapping.

| Config | Ranks by | Keeps without comparing | Margin | Warm span |
| --- | --- | --- | --- | --- |
| `strategy: "ordered"`, or neither key | `chain` | `continuation` | 0 | not used |
| `strategy: "balanced"` | `pace` | `continuation`, `direct` | 0.2, no floor | every `user` turn |
| `strict-priority` | `chain` | nothing | 0 | not used |
| `remaining-balanced` | `remaining` of the binding window | by `stickiness`, default `continuation` | `switchMargin`, default 0 | every `user` turn |
| `lexicographic` | `remaining` of `window` when `by` leads with it, else `chain` | by `stickiness`, default `continuation` with `remaining` and `none` without | `switchMargin`, default 0, only with `remaining` | every `user` turn |
| `diversity-balanced` | `pace` capped at 5, spread by dispatch heat | by `stickiness`, default `continuation` | `switchMargin`, default 1 | 5 min without a response |

A positive v1 `switchMargin` also adds a floor of 0.01 to its threshold. The metrics are defined
under [scores](#scores); keeping, the margin and the warm span under
[keep, move or place](#keep-move-or-place).

`strict-priority` and `remaining-balanced` are aliases: each is another name for one `lexicographic`
policy (`canonicalPolicy`), with the knobs as written.

| Alias | The `lexicographic` policy it stands for |
| --- | --- |
| `{"kind": "strict-priority"}` | `{"kind": "lexicographic", "by": [{"metric": "chain-index", "direction": "asc"}]}` |
| `{"kind": "remaining-balanced"}` | `{"kind": "lexicographic", "by": [{"metric": "remaining", "window": "binding", "direction": "desc"}, {"metric": "chain-index", "direction": "asc"}]}` |

- Both names of a pair compile to deep-equal specs and route identically. Every name keeps
  parsing, nothing is rejected and no config file is rewritten.
- `/router status`, `/router explain` and each `router:decision` entry show the `kind` the profile
  was configured with (`strategy`). The `policy` expansion inside a v1 evaluation is the same bytes
  under either name.
- Use the short name unless the rule needs what only the long form says: a named window, or chain
  order that still keeps continuations (`by` on `chain-index` with `stickiness: "continuation"`).
- `remaining-balanced` keeps the default margin of the long form, 0: a prompt always moves to the
  best member, ties included, and nothing holds a session but its continuations. Under either name,
  a profile that should hold sessions needs an explicit `switchMargin`.
- No legacy strategy is an alias. `ordered` is NOT `strict-priority`: `ordered` keeps a
  continuation on its model, while `strict-priority` goes back to an earlier entry on the first
  request after its quota recovers, a tool continuation included, which can lose the prompt cache.
  `balanced` ranks by `pace` like `diversity-balanced` but has no cap, spread, floor or warm span
  and also keeps `direct` requests.

Knobs:

- `by` (`lexicographic`): one `remaining` key, descending, optionally followed by `chain-index`,
  ascending, or `chain-index` alone. Chain index is appended when omitted. `window` is `"binding"`
  (every applicable window; the least remaining binds) or `{"name": "<window>"}`. A member that does
  not report the named window is unknown, not free capacity, so prefer `binding` across providers:
  they name their windows differently. The shipped `lexicographic-example` uses `binding`, so both
  providers compete and its margin can switch between them.
- `stickiness`: which request reasons keep the previous model without comparing. `"none"` keeps
  nothing, `"continuation"` keeps tool continuations, and `"session"` (`diversity-balanced` only)
  also keeps every `user` prompt.
- `switchMargin`: a finite number in `[0, 1]`, the substitution factor less one. Legal only where
  a score ranks (not with `strict-priority` or `by` on `chain-index` alone).
- `halfLifeMinutes` (`diversity-balanced`): the half-life of dispatch heat, a positive number.
- `strict-priority` takes no knob.

The shipped [JSON Schema](schemas/subscription-router.schema.json) describes the closed policy
union and states the aliases. An unknown policy key, an unsupported version, an unimplemented
operator or `policyByCaller` beside a policy fails the whole config with a path-qualified error, and
so does a chain that lists one model twice. Legacy outer and entry keys stay permissive. Examples
are in [`examples/policies.json`](examples/policies.json).

### Eligibility

`Router.observe` captures four verdicts per chain entry, in this order, from cached state alone:

1. `provider-denied`: the provider has a latched [terminal denial](#terminal-provider-denial).
2. `registered-authenticated`: Pi knows the model and has credentials for it.
3. `confirmed-quota`: an allowance clamp covers the entry's quota group (`allowance exhausted`, until
   the clamp's reset). Only subscription OAuth entries get this verdict
   ([unmeasured subscriptions](#unmeasured-subscriptions)). The name is kept from removed machinery
   (cut D4) so decision records keep their shape.
4. `cached-exhaustion`: cached usage shows a window that applies to the model at 100% or more, and
   the window is one that blocks (`UsageService.decisionFor`).

An entry any verdict rejects is skipped; the rest are scored. A verdict that was not evaluated (the
quota verdicts of an unregistered model) is `unknown` with an explicit pass or reject rule, never
decided by truthiness.

- Missing or failed usage fails open. Stale usage fails open too, except a full window whose known
  reset is still ahead: it stays blocked even after its reading is too old to rank. A full window
  with no known reset blocks only while its reading is fresh, and one whose reset has passed does
  not block.
- A window that says `blocks: false` is full without blocking: its member stays eligible and ranks
  at score 0.000. Only a [learned limit](#unmeasured-subscriptions) due for a re-check says so.
- Scores never block, fetch data or enter the system prompt.
- When every entry is rejected the request fails with the earliest known reset
  (`ChainExhaustedError`). A dispatcher that can wait follows the profile's `exhaustionPolicy`
  (`wait` or `fail`, with `maxWaitMinutes`); a wake is only a hint to check again, and the dispatch
  may park again. No policy borrows another profile's chain, and listing more models of one
  provider creates no capacity.
- Admission (`router:rpc:admit`) is the same decision for a new session. It is a forecast, not a
  reservation: a simultaneous fan-out can pass admission on the same cached reading.

Blocks are per `(provider, family)`: the Anthropic `seven_day_sonnet` window blocks Sonnet and
leaves Opus eligible. Anthropic reports some model caps only in its `limits` list, e.g. Fable as
`{ "kind": "weekly_scoped", "scope": { "model": { "display_name": "Fable" } } }` with no
`seven_day_fable` key. Each becomes a 7d `seven_day_<family>` window for the lowercased display name
(skipped when that is not one token, when the top-level key already reported it, or when a non-null
`scope.surface` or `scope.model.id` narrows the cap), so an
exhausted Fable cap blocks `claude-fable-*` and leaves Opus and Haiku eligible. An id- or
surface-scoped cap is not enforced (fail-open): a 429 against it still falls through the normal
retry path. How cached readings age, and what a clock step does to a reset, is under
[cached usage and clocks](#cached-usage-and-clocks).

### Scores

A member is measured or unknown, and every measured member ranks ahead of every unknown one. Chain
order breaks ties, among measured members with equal scores and among all unknown ones.

Unknown, printed as `fallback: <reason>` with no number:

- No cached reading (`usage missing`): a pay-per-token key, and a subscription nothing measures
  before its first refusal.
- A failed read (`usage error`, `usage unavailable`).
- A reading older than the stale grace (`usage stale`).
- A reading with no window that applies to the model and is still active
  (`no applicable active windows`).

Measured: the reading has at least one applicable active window. A provider-wide window applies to
every model of the provider; a model-scoped window applies when one of its families matches the model
ID as a whole token. Only a finite, nonnegative `usedPercent` counts, and above 100 it counts as 100.
A window whose known reset has passed is inactive: it is ignored until a fresh reading supplies the
next window, and no refill is invented. A fresh reading with `credits.unlimited` and no applicable
active window scores a neutral 1.000 (limiter `unlimited`); credits never outrank or bypass a
window, and a positive balance alone is not unlimited.

```text
remaining_w = 1 - min(usedPercent_w, 100) / 100
timeLeft_w  = clamp((resetAt_w - now) / durationMs_w, 0.05, 1)   a fixed-reset window with known timing
timeLeft_w  = 1                                                  a rolling window, or timing missing

chain       no score: chain order alone ranks
remaining   base = min over the selected windows of remaining_w
pace        base = min over the applicable windows of remaining_w / timeLeft_w
```

- `remaining` is the raw fraction left. It never looks at a reset, so it cannot tell an allowance
  that lapses in an hour from one that lasts the week. Tied limiting windows are all named.
- `pace` is the fraction left per share of the window's time left: what is left is worth more the
  sooner it expires, which is "spend what expires first". A fixed-reset window (no `kind`, or
  `kind: "calendar"`) refills whole at `resetAt` and is paced against it. A `kind: "rolling"`
  window never refills at one moment (its `resetAt` is when its oldest usage ages out), so it scores
  with time left 1: its remaining fraction alone. The 0.05 floor keeps an imminent reset from
  dominating.
- `diversity-balanced` caps each window's `pace` at 5 and reads dispatch heat:
  `value = base / (1 + heat)`. `base` is the unspread score; it is what the margin compares and what
  every record and status line shows first. `value` only orders the members
  [inside the band](#keep-move-or-place). Without spread, `value` equals `base`.
- The tightest window limits the model: a minimum, never a sum. The limiting window is named beside
  the score, with `(local)` for a window declared in config and counted by the ledger, and `~` and
  `(estimated)` for a [learned](#unmeasured-subscriptions) one.
- Missing or invalid timing, and a `kind: "rolling"` window, give time left 1. A fresh unlimited snapshot with no
  active window is measured at a neutral `1.0`. Absent, error, unavailable, inapplicable or long-expired data
  (including paid API keys) ranks after every measured provider, and chain order breaks ties. A positive credit
  balance alone is not unlimited.

A reading older than the 5 minute cache TTL is stale. Background refresh is never awaited and routing
never reads the network, so a new child's first route can run on expired data. A reading at most
`DEFAULTS.staleGraceMs` (15 minutes) past its retrieval still ranks as measured, with `stale` and its
age attached to the score in status and the decision log; without that grace a just-expired provider
would lose to whichever chain entry happened to be fresh, usually `chain[0]`. The score itself is not
changed: any factor would bias the ranking for or against a provider. Past the grace the reading is
unknown, a stale reading is never unlimited, and a failed read is unknown at once. Blocking is
separate ([eligibility](#eligibility)).

### Keep, move or place

Stock Pi says why it asks for a route (`ModelRouteRequest.reason`): `user` (the first request after a
message the user wrote), `continuation` (any other request in the agent loop, such as after tool
results), `direct` (a request outside the agent loop, such as a compaction summary or an extension
call) or `retry` (an automatic retry of a failed request). `previous` is the model that last answered
the session.

One function, `settle` ([`affinity.ts`](src/affinity.ts)), keeps, moves or places every scored
request, with one margin comparator (`keepsIncumbent`) used twice on `base`:

```text
inBand(m)  <=>  base_best <= (1 + margin) * base_m + floor      (beyond roundoff)
```

- The best is the first eligible member by `base`, then chain index. The band is every eligible
  member `inBand` of the best.
- **Keep by rule.** A request whose reason the policy keeps (the table above) stays on its eligible
  previous model, compared with nothing.
- **Keep by margin.** A warm `user` request stays on its eligible previous model while that model
  is in the band and the margin is positive. Exactly `(1 + margin)` times better is still inside.
- **Place.** Every other request goes to the band's first member by `value`, then chain index.
  Without spread that is the best. With spread, heat reorders only inside the band, so a member
  outside it is never chosen for a new session whatever the heat.
- A new session's placement and a warm session's retention therefore agree: a session placed on a
  member is kept there at its next warm prompt while no reading changed and no pacing window
  crossed the threshold. A `pace` score moves with the clock on a fixed-reset window: its time left
  shrinks while its used share stays, so the best member's pace rises with no new reading. Heat
  places a member with pace 0.50 beside a best of 1.00 (inside 2 x 0.50 + 0.01); when the best's
  time left falls from 0.06 to 0.05 its pace is 1.20, past the threshold, and the session moves at
  its next warm prompt. A `kind: "rolling"` window and a window far from its reset (its time left
  is 1 or barely moves) do not have this. The guarantee is therefore: with the readings unchanged
  and no fixed window's pace crossing the threshold in between, or with rolling windows only.
- A zero margin keeps nothing by margin; its band is the members tied with the best.
- An unknown member is never in a measured best's band, so a measured member displaces an unknown
  incumbent. When the best is itself unknown nothing ranks: a warm incumbent stays under a positive
  margin, and otherwise the first eligible entry is taken.
- `floor` keeps the band from closing near zero. With the v1 floor of 0.01 (one point of a window),
  2.0% left holds against 2.5%, and two members both under 1% never trade a session. Legacy
  `balanced` has no floor: there an empty incumbent yields to any positive score.
- Warm means the session has not gone a whole warm span without a response (`isWarm`): from the end
  of its last successful response, through the end of each failed or aborted response since, to the
  request, no gap reaches the span. The clocks are read from the request's messages (`lastAnswer`);
  an unknown answer time counts as warm.
  - A refused turn neither refreshes nor expires warmth: it carries on the warmth the session had
    and starts none. Answered 6 min ago and refused 3 min ago is warm. Answered 10 min ago and
    refused 2 min ago was cold when it was refused and stays cold. Answered 8 min ago, refused 6 min
    ago and silent since is cold.
  - The anchor is the session's last response of any outcome, chained back to its last answer. The
    last answer alone reads a refusal as idleness: the session that was just refused on a lagging
    reading is then placed like a new one on the same reading. The last response alone would let a
    refusal start warmth for a session that had none.
  - This holds a session for stability, not for a cache known to be live: the previous model's
    prompt cache was last written by the last answer and may have lapsed during the refused turns.
  - Warmth is not eligibility. A member that a reading, an allowance clamp or a denial blocks is
    left whatever the warmth, and a `retry` is never scored (below).
- Only `diversity-balanced` has a warm span. Every other policy has no spread, so a placement is the
  best member anyway and each `user` turn is treated as warm: the margin alone decides.
  `stickiness: "none"` under `diversity-balanced` still has the warm span, so it holds a warm
  session inside the band and drops only the continuation rule.
- Under a `chain` rank the first eligible entry is the best and no band forms.

Dispatch heat is a decaying count of placements per quota group, in memory and per process:
`heat(t) = heat(t0) * 2^(-(t - t0) / halfLife)`, plus one per placement. It exists to spread a fan-out
of new sessions across the band instead of sending all of them to the member a cached reading ranks
first. `Router.commit` is its only writer: `route` calls it for a new or moved session (not for one
that stays, nor for a continuation), and a `portable: true` admission for the child it admits. Heat
never moves a warm session, and nothing that only reads a decision writes it.

`retry` is not scored. Stock Pi retries a failed request by asking for a route again: the router
keeps the failed model, or refuses when the retry names no failed model, when the provider is
denied, or when a quota-shaped error already produced output (cuts R2-R6 and D3 under
[cancellation ownership](#cancellation-ownership)). It never confirms, marks or advances the chain
and records no decision. With a refusal wording that stock Pi retries, each retry therefore goes
back to the member that just refused; only the next prompt reroutes.

Two legacy shortcuts sit in front of `settle`: a legacy `continuation`, and a `balanced` `direct`
request, keep an eligible previous model before anything is observed or scored, because the
differential test pins their dependency-call order. The outcome is the keep-by-rule above; the
record lists no candidates.

### Continuing sessions

A session that already has a response does not follow a change in the ranking at once. This is intended:
leaving the model that last answered discards its prompt cache. The profile lines in `/router status`
(`router/<profile> (...) -> <model>`) forecast a new session; they are not the route of the session you are in.

- A tool continuation stays on the model that last answered while it is eligible (every legacy strategy and
  every policy except `strict-priority` or `stickiness: "none"`). It leaves only when that model is
  blocked, denied or gone from the chain.
- The next prompt reranks, but keeps the model that last answered unless another outranks it by the
  [switch margin](#keep-move-or-place) (`stickiness: "session"` keeps it regardless). Under `diversity-balanced` that holds while the session is
  warm: it has not gone 5 minutes without a response since its last answer, whatever any other session did.
  A refused or failed turn is a response here, so it does not make the session cold. Past that its prompt
  cache is taken to be gone, and the prompt is placed like a new session's.
- A new session, and a subagent started from a continuing session, have no previous response and take the
  current ranking. A resumed session carries its last successful response, so it follows the two rules above.
- `/login`, `/reload` and `/router reset` change who is eligible and clear local denials, cooldowns and
  dispatch heat. `/router reset` also forgets [learned limits](#unmeasured-subscriptions). None of them
  clears the session's last response.

When the selected model is a `router/<profile>` and the session has a successful response, `/router status`
adds what that session will do, from the same cached selection the route uses:

```text
this session (router/default, last answered by provider-a/model-x; lines above forecast a new session):
  next prompt -> provider-a/model-x (kept: within the switch margin (...))
  next tool continuation -> provider-a/model-x (kept: continuations stay on the model that last answered)
```

To move a session now, select the physical model, or start a new session.

### Defaults open to change

Every tunable number of the rule is in `DEFAULTS` ([`defaults.ts`](src/defaults.ts)). The margin
of `diversity-balanced` and its floor are owner decisions (#1881). The
[simulator measurements](#simulator-measurements) sit beside the margin; they are not its
justification, and they show it better on some counters and worse on others. The warm span and the
half-life are current defaults the owner has not finally chosen: they are documented as what the
code does today, not as decisions, and either may change.

| `DEFAULTS` key | Value | Status | What it sets | Per profile |
| --- | --- | --- | --- | --- |
| `switchMargin` | 1 (substitution factor 2) | Owner decision | The margin of [keep, move or place](#keep-move-or-place). The default of `diversity-balanced` only; `remaining-balanced` and `lexicographic` default to 0 instead | `policy.switchMargin` |
| `marginFloor` | 0.01 | Owner decision | Added to the threshold of a positive v1 margin: one point of a window | none |
| `warmSessionMs` | 5 min | Current default | How long a session may go without a response before its prompt cache is taken to be gone, for every provider. Read by `diversity-balanced` only | none |
| `halfLifeMs` | 5 min | Current default | Half-life of dispatch heat | `policy.halfLifeMinutes` |

`legacyMargin` (0.2, no floor) is the fixed margin of legacy `balanced`. It is not a default and no
profile can set it: the legacy choices and bytes stay where they are.

#### Simulator measurements

`simulate` ([`tests/fixtures/policy-simulator.ts`](tests/fixtures/policy-simulator.ts), described
under [evidence](#evidence)) runs one rule through one synthetic world. This section is the only
place in this README that states its figures. `tests/policy-simulator.test.ts` pins the current
tables below; the historical rows and single-seed explanation are not pinned. Each cell is least / median / most over 21 seeds (`0x1873` and the 20 after it). A seed
changes what each prompt costs, when sessions pause and each reading's refresh offset, and nothing
else.

Worlds, each two days long with readings up to 5 minutes old:

- **Steady.** Three sessions, each prompting every 3 minutes, so every prompt but a session's first
  is warm (2,877 of 2,880). About 5,760 units of demand meet about 6,000 of allowance: `provider-a`
  has 300 units every five hours, `provider-b` 1,500 a week that another client also spends, and a
  pay-per-token key stands behind them.
- **Fixed** or **rolling.** `provider-a`'s five-hour allowance resets whole, or each unit comes
  back five hours after it was spent.
- **Staggered readings.** Steady and rolling, with each member's reading refreshed at its own
  seeded offset of up to 5 minutes. In every other world all readings refresh on the same turn.
- **Idle gaps.** Four sessions, each prompting every 2 minutes; after one prompt in four a session
  is silent for 12 minutes. About three prompts in four are warm (median 1,920 of 2,564).
- **Cold.** Twelve sessions, each prompting every 12 minutes: no prompt is warm, so each is placed
  inside the band like a new session's.
- **Repeated fan-out.** Thirty new sessions at one instant, every hour, one prompt each. Two weekly
  subscriptions of 800 units carry them beside one of 20 units every five hours, half spent at the
  start, and a pay-per-token key.

Columns:

- **Warm moves**: warm prompts answered by another model than the one that last answered the
  session. Warm is the router's `isWarm` over the 5 minute span, for every policy.
- **Forced**: the warm moves whose previous model a reading blocked.
- **Post-refusal**: the warm moves of a session refused at least once since its last answer. They
  overlap the forced ones.
- **Limit hits**: prompts routed to a subscription whose true allowance was spent. The prompt is
  dropped.
- **Pay-per-token share**: of all answered cost.
- **Unused**: the mean share of the short allowance unspent at a reset. That is `provider-a`'s
  five-hour allowance, and in the fan-out the 20-unit one.

| World | Rule | Warm moves | Forced | Post-refusal | Limit hits | Pay-per-token share | Unused |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Steady, fixed | `diversity-balanced`, factor 2 (default) | 62 / 70 / 76 | 16 / 21 / 21 | 7 / 11 / 16 | 7 / 11 / 21 | 18.2 / 18.9 / 19.8% | 19.5 / 20.3 / 21.2% |
|  | `diversity-balanced`, factor 1.2 | 98 / 135 / 148 | 13 / 14 / 18 | 1 / 8 / 13 | 1 / 9 / 16 | 16.3 / 17.1 / 17.8% | 14.8 / 15.8 / 16.9% |
| Steady, rolling | `diversity-balanced`, factor 2 (default) | 77 / 90 / 99 | 28 / 33 / 37 | 15 / 20 / 31 | 33 / 51 / 70 | 21.8 / 23.1 / 24.1% | 42.0 / 42.4 / 42.7% |
|  | `diversity-balanced`, factor 1.2 | 167 / 190 / 216 | 46 / 59 / 71 | 22 / 39 / 53 | 77 / 96 / 133 | 19.9 / 21.1 / 22.3% | 37.8 / 38.6 / 39.6% |
| Staggered readings, rolling | `diversity-balanced`, factor 2 (default) | 79 / 88 / 98 | 30 / 32 / 39 | 13 / 19 / 31 | 33 / 45 / 73 | 22.1 / 23.2 / 24.0% | 41.8 / 42.4 / 42.6% |
|  | `diversity-balanced`, factor 1.2 | 175 / 189 / 232 | 49 / 57 / 77 | 29 / 39 / 50 | 64 / 102 / 176 | 18.4 / 20.8 / 22.8% | 38.1 / 38.6 / 40.6% |
| Idle gaps, fixed | `diversity-balanced`, factor 2 (default) | 14 / 18 / 28 | 3 / 6 / 11 | 1 / 4 / 7 | 4 / 10 / 20 | 12.2 / 14.0 / 15.4% | 16.3 / 18.7 / 21.3% |
|  | `diversity-balanced`, factor 1.2 | 33 / 47 / 57 | 4 / 6 / 14 | 0 / 4 / 9 | 3 / 10 / 19 | 11.6 / 13.2 / 14.9% | 14.9 / 17.4 / 20.3% |
| Idle gaps, rolling | `diversity-balanced`, factor 2 (default) | 57 / 81 / 106 | 26 / 41 / 57 | 9 / 21 / 32 | 63 / 124 / 201 | 11.0 / 15.8 / 18.7% | 40.9 / 42.5 / 44.1% |
|  | `diversity-balanced`, factor 1.2 | 82 / 113 / 147 | 22 / 41 / 66 | 8 / 22 / 41 | 73 / 139 / 203 | 12.2 / 15.2 / 18.9% | 39.0 / 41.2 / 43.3% |
| Cold, fixed | `diversity-balanced`, factor 2 (default) | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 5 / 9 / 17 | 17.2 / 18.1 / 18.8% | 17.1 / 17.7 / 18.6% |
|  | `diversity-balanced`, factor 1.2 | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 4 / 9 / 16 | 16.1 / 17.0 / 17.6% | 14.6 / 15.3 / 16.4% |
| Cold, rolling | `diversity-balanced`, factor 2 (default) | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 210 / 237 / 307 | 14.3 / 17.1 / 18.5% | 39.4 / 39.6 / 40.4% |
|  | `diversity-balanced`, factor 1.2 | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 193 / 259 / 306 | 14.8 / 16.2 / 17.9% | 38.2 / 39.1 / 40.0% |
| Repeated fan-out | `diversity-balanced`, factor 2 (default) | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 95 / 117 / 133 | 13.3 / 13.7 / 15.7% | 0.0 / 0.6 / 1.7% |
|  | `diversity-balanced`, factor 1.2 | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 132 / 154 / 168 | 9.1 / 11.6 / 13.5% | 0.0 / 0.0 / 0.0% |

Factor 2 against factor 1.2 under `diversity-balanced`. Each cell says in how many of the 21 seeds
factor 2's figure is higher or lower than factor 1.2's on the same seed, then `apart` when the two
ranges share no value and `overlap` when they do:

| World | Warm moves | Limit hits | Pay-per-token share | Unused |
| --- | --- | --- | --- | --- |
| Steady, fixed | lower in 21, apart | higher in 17, lower in 2, overlap | higher in 21, apart | higher in 21, apart |
| Steady, rolling | lower in 21, apart | lower in 21, apart | higher in 21, overlap | higher in 21, apart |
| Staggered readings, rolling | lower in 21, apart | lower in 21, overlap | higher in 21, overlap | higher in 21, apart |
| Idle gaps, fixed | lower in 21, apart | higher in 10, lower in 9, overlap | higher in 20, lower in 1, overlap | higher in 21, overlap |
| Idle gaps, rolling | lower in 21, overlap | higher in 10, lower in 11, overlap | higher in 11, lower in 10, overlap | higher in 21, overlap |
| Cold, fixed | equal in all | higher in 12, lower in 8, overlap | higher in 21, overlap | higher in 21, apart |
| Cold, rolling | equal in all | higher in 5, lower in 16, overlap | higher in 17, lower in 4, overlap | higher in 18, lower in 3, overlap |
| Repeated fan-out | equal in all | lower in 21, overlap | higher in 21, overlap | higher in 13, overlap |

One instant, no seeds: 120 new sessions against members with 100%, 90% and 50% left. At factor 2
all three share them in proportion to what is left, within one prompt; at factor 1.2 the member at
50% gets none. When that member's 50% is 10 units of 20, factor 2 routes 25 prompts to it and 15
are refused; factor 1.2 routes none to it and refuses none.

Why the rolling `diversity-balanced` row read 59 warm switches (16 forced) before the refused-turn
rule and 68 (20) after it, seed `0x1873` only (an explanation, not pinned by a test): the old column counted a move only within 5 minutes
of the last answer, and it could not see a move after a refused turn. Under the new rule the same
run makes 85 warm moves by `isWarm` (32 forced), 17 of them of a session refused since its last
answer, and 85 less 17 is the old 68. Under the old rule it made 59 moves, none after a refusal,
because a refusal then ended the warmth. So the rise was a change of what was counted, not 9 more
moves.

**Where factor 2 measures worse than 1.2:**

- Steady world, fixed allowance: the pay-per-token share and the unused five-hour allowance.
- The unused short allowance in the steady, staggered, idle and fixed cold worlds.
- The fan-out at one instant against a member holding 10 units, above: the band shares by the
  fraction left, not by the units behind it.

Where it measures better:

- Warm moves, in every world that has a warm prompt.
- Limit hits with the rolling allowance in the steady world and with staggered readings, and (with a
  fixed allowance, by same-seed direction only) in the repeated fan-out.

Not told apart by range: limit hits in the idle and cold worlds, and the pay-per-token share wherever its
ranges overlap. A refused prompt is dropped, so a rule that refuses fewer prompts answers more of
them, which can raise its pay-per-token share. No column measures how much of the share that is.

What these measurements can support:

- A direction where the ranges are apart, in the world of that row.
- A direction on the same seeds: how many seeds one rule's figure is higher than another's is
  evidence even where the ranges overlap.
- That a wider margin moves fewer warm sessions under steady and paused prompting.
- That neither factor is better on every counter.

What they cannot support:

- A choice of margin. Every world is synthetic and regular, and each has one demand ratio, one
  chain and one cadence.
- A difference in absolute level where the ranges overlap. The seeds vary costs, pauses and refresh
  offsets, not the shape of the world.
- The warm span, the half-life or the floor: no world varies them.
- The cost of a move. Moves are counted, and a lost prompt cache is not priced.
- Production behaviour. The loop calls `evaluateObservation` with its own exhaustion verdict and
  heat write, not `Router.observe`, `decide` or `route`. Every turn is a `user` prompt, a refused
  prompt is never retried, and no member is unmeasured, so nothing learns a limit.
- Any real provider's limits, wording or timing.

The other entries of `DEFAULTS` are not under review: the time-left floor (0.05), the headroom cap
(5), the heat weight (1) and the stale grace (15 min). The seven days a learned limit blocks for is
set beside the ledger.

### Unmeasured subscriptions

A subscription that no collector measures and that declares no `windows` states no limit, and the
router invents none: no number, no percentage and no factor of any kind. Its life has three stages
and one way back.

**Unknown.** Until the provider has refused a request its limit is unknown.

- `/router status` shows `fallback: usage missing` for its models, and the provider has no row in
  `router:rpc:usage` views and none in the footer. With `auto: true` one more status line says what
  it was sent and nothing else: `limit not observed; 84 requests, 1.2M tokens in 30d`.
- It ranks after every measured provider, including a nearly exhausted one, and ties with pay-per-token
  keys; chain order decides among them.
- A terminal allowance refusal clamps its quota group: when such a provider answers a monthly,
  weekly, daily, N-hour or session allowance `429` (not a per-minute limit), the group is ineligible
  (`allowance exhausted`) until the parsed `Resets in ...` duration (`1m` through `31d`, else 15
  minutes). The clamp is heard from the session's own `message_end` and from forwarded
  `router:outcome` events, is stored in `<agentDir>/router-state/v1/virtual-usage.json`, and ends
  at its reset, at the group's next answered request or on `/router reset`. Active denials and
  clamps are listed by `/router status` and `/router refresh`.

With `auto: true`, the router also learns the provider's limit from those refusals. One failed turn
is the price of learning a limit, and of learning that it dropped.

**Learned.**

- **Learn.** A recognised quota refusal that names a period (`monthly` or `per month` is 30 d,
  `weekly` 7 d, `daily`, `today's` or `per day` 24 h, `N-hour` N h) stores a level for that quota
  group and period: the requests and billable tokens the group had sent in the period, less its last
  answered request, which the provider admitted while still under the limit. The period is measured
  from `resetAt - period` when the refusal states a reset inside it, else over the last `period`; usage
  is held by the minute, so the minute that start falls inside is left out (the measure may be low,
  never above the limit). A refusal that names the unit that ran out (`tokens per day`) learns that unit
  alone; one that names only a period cannot tell which ran out, so it learns requests and tokens
  both. After such a refusal a change in the size of the work can divert early: a token limit learned
  at 10 requests / 11,000 tokens stops 100-token prompts at the tenth with most of its tokens left.
  That is the safe side, and the one failed turn the next refusal costs is its price. A
  `session` wording names no length and teaches nothing; so does a refusal with nothing sent before
  the last request, and a period longer than the ledger's 35 days. The clamp applies either way.
- **Raise.** A success that started from more usage than the level raises each learned unit to where
  it started. A success never creates a level and never lowers one.
- **Replace.** A refusal that measures at or below the level in every learned unit replaces it: the
  plan was downgraded, or other clients are spending the same allowance. A refusal that measures
  above it in some unit changes nothing but the level's time.
- **Rank and block.** Each level is one `kind: "rolling"` provider window named after its period
  (`5h`, `24h`, `7d`, `30d`), `basis: "inferred"`, with `usedPercent` from whichever unit is fuller,
  the level in `quantity.limit` and the refusal's time in `learnedAt`. The provider then has a
  percentage, ranks like a measured one (`~score 0.380, limiting 24h (estimated)`), blocks at 100%
  until enough usage ages out, and has a `router:rpc:usage` row. Status says
  `~62% of 24h (learned 12 Dec)`, the day in UTC; the footer shows the window like any other with an
  inferred span. A unit that counted nothing when the level was learned (a reporter that sends no
  token usage) is not learned and not measured.
- A level outlives the clamp: the success that clears a clamp leaves it.

**Re-checking.** A level blocks for the longer of seven days and its period after the refusal that
last set or confirmed it (`at`). After that its window says `blocks: false`: it still ranks on its
percentage, at score 0.000 when full, and no longer makes the provider ineligible.

- Status then says `at least 49 requests/24h, re-checking`. The preset footer shows such a full
  window as `0%` left, with no word on whether it blocks.
- The re-check is the next ordinary request that routes there; nothing probes early or on a
  schedule. A full window at score 0.000 ranks behind every measured member with anything left, so
  with such a member in the chain the re-check waits until that member is blocked or absent.
- If the limit was raised, requests above the level are answered and raise it. The next refusal
  stores what it measures by the rules above and dates the level, and it blocks again for the same
  span: one failed turn per span when the limit did not move.
- A refusal that measures nothing dates the stored level and leaves its counts. A success never
  dates a level, so a raised level stays `re-checking` until the provider refuses.

**Forget.** `/router reset` deletes every learned level and `last`, beside the clamps, cooldowns
and denials it already cleared. The provider is unknown again: no window, no percentage,
`limit not observed; ...` in status. Its usage counts stay. Use it when a level was learned low
and seven days is too long to wait. Like every ledger change it is applied to the file as read at
that moment: a write from another process in the same instant can put the levels back, and the
reset is then lost and has to be run again. The next refusal after a reset has no last request to
leave out, so it stores everything sent in the period.

Who learns, and what is stored:

- Declared `windows` are the user's statement of the limit: a provider with any learns nothing, and a
  level stored before they were declared is ignored. A provider with a collector learns nothing
  either, and neither does a config without `auto`: a level stored earlier is not read for them, also
  while no collector reading is cached. It stays in the file until `/router reset`. To state a limit
  instead of learning it, [declare its windows](#provider-declarations).
- Two processes whose clocks disagree pay one refusal between them, not one each: a level dated
  ahead of a process's own clock blocks there, and `at` only moves forward. Each process then stops
  blocking by its own clock.
- Only counts and timestamps are stored, never error text. The file format is under
  [what the ledger counts](#what-the-ledger-counts).

Assumptions, none of them tested against a real provider:

- Only the refusal wording `parseAllowanceExhaustion` already matches is recognised. A provider that
  words its refusal otherwise is never learned and stays unknown.
- A refusal arrives at request start, so the refused request added no usage.
- Every learned period is read as rolling, the stricter reading. Against a limit that resets whole
  the router lags behind the real reset and sends less; it is not refused more.
- Requests in flight together can overshoot a limit by at most their number before the first refusal
  is heard. The level then comes out low, the safe side.

The level is the usage a request is known to have started from, so the router stops one request
short of where the provider would refuse, and a level learned low (outside usage, a burst) stays low
until a success above it, the re-check or `/router reset`. Nothing corrects it sooner: no factor is
applied to a learned level in either direction. A learned window at 0% used scores 1.000
whatever its size, so a provider with a small learned limit still ranks as full.

### Decision records and diagnostics

[`Router.decide`](src/router.ts) computes each routing decision once, as one `Decision`: the chosen
model, every candidate with its score, every blocked entry with its reason, the v1 evaluation and a
`cause`. `route`, the session forecast, `/router status`, `/router explain`, admission and the tier
preview all read that record, so for one cached observation and one request they cannot disagree.
[`explain.ts`](src/explain.ts) holds every renderer (`formatDecision`, `formatProfile`, `formatScore`,
`formatCause`, `forecastOf`); each reads the record and computes nothing, so every number printed is a
field of it.

A record says what decided, not what could be re-inferred from the outcome. Its `cause` is one of:

| `cause` | Meaning | Printed as |
| --- | --- | --- |
| `ranked-first` | Placed on the best member | `ranked first` |
| `spread` | Placed inside the band, off the best, by dispatch heat; carries the chosen score, the best and the threshold | `spread inside the switch margin (0.900 against 1.000, out above 1.090)` |
| `switched` | The session left its previous model; carries the same `spread` when the new model was placed that way | `switched: ranked first` |
| `kept` by `continuation`, `direct` or `session` | Kept by rule, compared with nothing | `kept: continuations stay on the model that last answered` |
| `kept` by `margin` | Kept inside the band; carries the incumbent's score, the best challenger's and the threshold | `kept: within the switch margin (0.800 against 0.900, moves above 0.970)` |
| `exhausted` | Every entry is blocked | `every model is unavailable` |

Which figure is which under `diversity-balanced`:

- Every score in a `cause`, each candidate's `quota.score`, the decision's own score and the first
  number of a printed score are the unspread `base`.
- A measured candidate also carries `spread: { value, base, factor }`, where `factor` is
  `1 / (1 + heat)` and `value = base * factor`. Status prints it after the base:
  `score 0.600 (x spread 0.500 = 0.300)`.
- Inside a v1 `evaluation`, each member's `metric.value` and `tuple` carry the spread `value`, and
  `legacyScore` is the uncapped `pace`. Under every other policy `value` equals `base`.

With the harness inspector available in an interactive session, `/router`, `/router status`,
`/router refresh`, and `/router explain` open a scrollable report instead of a notification. Press
`y` to copy the unwrapped report (the exact JSON for `--json`), or `q` or Escape to close it.
Refresh shows progress in the inspector; without an inspector the existing notification behavior remains.

Where a decision shows:

- `/router status` prints each profile's forecast for a new session (its route, then every chain
  member's score or block), the forecast for the session you are in
  ([continuing sessions](#continuing-sessions)), the ledger's line for each subscription that states
  no limit, active denials and clamps, and the last five decisions of this process.
- `/router explain <profile> [--json]` accepts `<profile>`, `@<profile>` or `router/<profile>` and
  prints a cached-only forecast of a new session: no incumbent, no refresh, nothing recorded and no
  heat written, so it can differ from the route of a session that has a previous model. The JSON is
  the v1 evaluation plus the `cause`: the policy expansion, caller, reason, filter verdicts, snapshot
  age, TTL and grace, applicable active and inactive windows, limiters, tuples, the override, the
  chain tie-break and the chosen member or the empty reason and recheck hint. `ttlMs` is the TTL of
  the reading's source: the collector cache's five minutes, or the local ledger's one minute. It
  omits credentials, URLs, headers, balances and raw errors. It is the one `Decision` of a fresh
  dispatch, serialized: a legacy profile's blocked members are observed with the rest (their
  windows show), which cannot move a choice since no ineligible member is scored, kept or chosen.
- `/router` completes its subcommands (`status`, `explain`, `refresh`, `reset`), profile names after
  `explain ` and `--json` after `explain <profile> `. `router:rpc:admit` accepts `@<profile>` beside
  `router/<profile>` and `provider/id`.
- The decision log: each routed decision (not a retry) is kept in memory, a kept continuation
  included, and `/router status` prints the last five of this process. A profile's first pick per
  session and each change of chosen model also append a `router:decision` custom session entry
  (`RouteDecision`, `router.ts`): time, profile, `strategy`, reason, chosen `provider/id`, every
  candidate's score (kind, score, limiting window, `stale` age) with its snapshot age, blocked
  entries with reasons, and the `cause`. An entry under a v1 policy embeds the version 1 evaluation;
  a legacy entry carries none, and a legacy model kept without scoring lists no candidates. Repeats
  of the same model are skipped, which slows growth but is no bound: entries are never pruned, and
  flapping between models or restarting a session appends again. It is the durable record of why a
  pick happened, not a full audit of every request.

### How a decision is computed

- **One observation.** A decision is computed from one [`Observation`](src/observation.ts).
  `Router.observe` is its only impure read: one clock read, then each chain entry's denial, registry,
  cooldown and cached-usage state, in the dependency order the differential test pins, every usage
  read judged at that one instant (`UsageService.peek` and `decisionFor` take it, so eligibility,
  the windows ranked and their freshness cannot straddle a reset). `toKnowledge`
  projects each cached `UsageSnapshot` onto the member's model: the applicable windows (`used`,
  `resetAt`, `durationMs`, `rolling`, a `measurement` of `reported`, `declared` or `estimated`, and
  `blocks`) and whether the reading can rank at all. It holds the only implementation of window
  applicability, of the `usedPercent >= 100` rule and of the stale-grace gate; the one `score` and
  `UsageService.decisionFor` read it. Two reads stay outside the observation: a legacy
  `router:decision` record is stamped when it is recorded (the pinned record format has `at` stamped
  at record time, so a recorded legacy route reads the clock twice), and `UsageService` keeps its own
  transport clock for the monotonic freshness and reset deadlines it latches, and for any caller that
  is not a decision. A decision hands it its instant instead.
  `UsageSnapshot` remains the collector and `view.json` contract.
- **One spec.** `compilePolicy` returns the `PolicySpec` of the [table](#policies): a `rank` metric
  and an `affinity` of `keep`, `margin`, `floor` and `warmMs`. A profile's `policy` overrides only
  what it names.
- **One score.** `score` ([`selection.ts`](src/selection.ts)) turns a member's knowledge into a
  `Score` under any metric: `base`, `value`, `limiter`, `measurement`, `spread` and `roundoff`, or
  an unknown reason. It has no other term.
- **One settlement.** `evaluateObservation` applies `settle` to the observation and returns the
  serialized evaluation, the `cause` and every member's published score.
- **Adapters that keep persisted and printed bytes.** `toLegacyDecision` and `toEvaluationV1` turn a
  `Decision` into the `router:decision` entry and the `/router explain` JSON. `toCompiledV1`
  serializes a spec as the policy expansion v1 evaluations have always carried, and `fromCompiledV1`
  reads one back for the replay check under [evidence](#evidence), from `tests/fixtures/` only. A spec
  compiled from a `strategy` is marked `legacy`,
  which only serialization reads. `roundoff` keeps what each margin allowed before the comparators
  merged: the uncapped `pace` scales it by time left and gives an unlimited reading none, every other
  metric uses the flat bound.
- **One consumer path.** `/router explain`, the decision log, `pick` and status read the `Decision`
  one `decide` returned; none evaluates again. A reading carries the TTL its producer states
  (`UsageSnapshot.ttlMs`, 60 s for the local ledger), so a copy of a snapshot keeps it. The
  hand-stated helpers that score a raw snapshot (`scoreQuota`, `remainingMetric`, `selectCandidate`,
  `evaluateDecision`, `evaluatePolicy`) live in `tests/fixtures/hand-stated.ts`, for the legacy oracle
  comparison and tests.

Adding a provider needs only a normalized collector and a chain entry, not another algorithm.

### Conditional guarantees and proofs

G1 to G4 are stated for legacy `balanced`: `pace`, a fixed margin of 0.2 and no floor. They are
conditional, not a no-starvation promise: fresh independent prompts with finite independent quotas,
positive bounded debits, no outside usage, affinity, resets or exclusions eventually spend every
persistently eligible member's headroom, and equal debits keep remaining skew within one debit.
Fixed snapshots, unlimited rivals, shared quotas and indefinite continuations are counterexamples.
The proofs assume fresh telemetry; a stale score is an older observation of the same account-wide
percentage.

These statements deliberately distinguish selection-time guarantees from accounting
models. The deterministic simulator calls the real `Router.route`, `Router.pick`,
`ProviderDenialLatch` and `UsageService.decisionFor`; quota observations, clock and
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
- A reading with unlimited credits and no window scores a constant 1.000 and can take every
  dispatch while its rivals score below that. Measured entries can dominate unknown entries
  indefinitely; among unknown entries, chain order and affinity give no fair share. Missing
  credentials, denials, clamps and exhausted windows exclude candidates entirely.
- `ordered`, continuations, direct affinity and retry affinity are not covered by G2/G3.
  Shared provider quota across several chain models does not create independent capacities.
- Admission and selection reserve no capacity and read cached data only. The usage cache, refresh
  coalescing and dispatch heat are per process; the ledger file is the only state Pi processes
  merge, and they do not coordinate dispatch.
- No general no-starvation, bounded waiting, equal token share, statistical fairness or
  no-early-exhaustion claim is made. These tests are reproducible conditional proofs and
  counterexamples, not live provider billing validation.

### Evidence

Legacy `ordered` and `balanced` choices and serialized decisions were kept byte-identical through the
refactor that put every policy on the one rule; the receipts, the oracle and every intended change
since are under [legacy routing receipts](#legacy-routing-receipts).

`tests/fixtures/fairness-simulator.ts` accounts synthetic debits, publishes or withholds telemetry,
and calls production dispatch. `tests/fairness.test.ts` covers G1-G4, external usage,
long-tail debits, unlimited/stale/missing observations, model windows and reset exclusions.
The expensive-prompt case exceeds the unit-cost premise (`delta = 1/64`), then checks
that fresh telemetry redirects the next independent dispatch. It does not refute the
bound with `delta = 2` or claim the provider would accept that oversized debit.
`tests/scenarios/fairness.test.ts` exercises real Pi with credential-free faux providers
under both Vitest and Bun; it asserts physical dispatch and keeps the selected model
virtual. Existing selection/router/usage suites cover exact boundaries,
eligibility and the remaining reset parsing cases.

`tests/policy-spec.test.ts` pins the [table](#policies): each `strategy` and `policy.kind` compiles to
its stated `PolicySpec` and serializes to its persisted expansion, and each alias equals the
`lexicographic` policy it stands for at every combination of knobs.

`tests/decision-properties.test.ts` states the routing rule's invariants over fixed-seed cases
(`tests/fixtures/seeded.ts`; 2,000 general ones, 2,000 `diversity-balanced` prompts with heat on every
provider and 2,000 with members close enough to share a band, the same on Node and Bun), each
observed by the production `Router.observe`. `evaluateObservation` is deterministic and mutates
nothing on a frozen observation, never chooses a blocked member, keeps a warm session exactly while it
is inside the band, places every other request on the band's first member by spread value, never
chooses outside the band unless a rule keeps the model, states margin and spread inequalities that
hold, and breaks ties by chain index. `Router.decide` never chooses a blocked member, the legacy
shortcut included, publishes each candidate's unspread score, and gives a cause for any chosen model
that does not rank first. `formatDecision` prints no number that is not a field of the record. `score` never
rises when a window's used share rises and does not change when a
fixed-reset window's time left and duration scale together. Over the same 2,000 general cases, each
alias and its long form (`strict-priority`, and `remaining-balanced` at seeded knobs with `by` written
both ways) reach the same decision and record on the production router, apart from the configured
name. No property is an expected failure today.

`tests/rolling-window.test.ts` covers the rolling rule. A table scores one usage as a fixed-reset and
as a rolling window at five ages. The real ledger and evaluator replay 10% of a declared rolling 5 h
window spent once under `balanced` and `diversity-balanced`: the score stays 0.900 until the usage
ages out, then is 1.000, and an untouched provider outranks it until then. Seeded properties (2,000
readings, 200 ledgers) check that a rolling window scores as one of unknown duration and a calendar
window as an unmarked one, that the score ignores a rolling window's reset and duration, and that
with no new usage it is constant until usage ages out and never falls when it does.

`tests/affinity.test.ts` holds the one margin (#1879). A table drives `settle` through every branch.
The four situations the issue reports run on the production router: a second fresh session is no
longer spread to a member outside the band and pulled back a minute later, a session straight out of
a tool loop is warm however long ago its user turn was, one recent dispatch no longer outvotes twice
the quota, and 2.0% left holds against 2.5%. Seeded properties (2,000 cases each): a session placed
fresh is kept at its next warm prompt when no reading changed and no fixed window's pace crossed the
threshold (a test lets the clock run and shows the session move when it does, and stay on a rolling
window); fresh placement and warm retention
agree on which members the best does not displace; no fresh dispatch lands outside the band whatever
the heat; a turn within the warm span of the last response is warm whatever the heat; two members
under the floor never trade a warm session; and across 100 runs of 50 prompts with new readings and
heat each time, a session is on its starting provider after every prompt, not just the last, when
its scores stay inside the band. The
issue's situations run at the factor it was reported at, 1.2. The default has its own rows: a warm
`diversity-balanced` session with 40% left holds against 81% and moves for 82%, an explicit
`switchMargin` wins (a zero one included), legacy `balanced` still moves at 1.2 times with no floor,
and `remaining-balanced` and `lexicographic` still default to no margin. The refused-turn rows drive
`settle`, the production router and the extension (`tests/session-forecast.test.ts`, where the
forecast and the route agree): warmth is carried through one refusal and through two, to the last
millisecond of each gap; a session cold when it was refused stays cold; a whole span of silence
after a refusal is cold; and a member a reading shows full is left whatever the warmth. The
heat tests spy on the queue: `decide`, `pick`, `explain`, admission, the session forecast,
`/router status`, `/router explain` and the tier preview write none, and a route or a portable
admission writes exactly one placement.

`tests/fixtures/policy-simulator.ts` is a pure loop over `evaluateObservation` in a synthetic world:
subscriptions with a true capacity that resets whole or rolls (each unit back one period after it was
spent), readings as old as a telemetry lag, a debit per dispatch, outside debits, idle gaps, fan-outs
at one instant, readings that refresh on their own schedules and a pay-per-token key that never
refuses. `simulate(spec, world)` reports, per chain member, the turns it answered, the turns it
refused (limit hits) and the mean share of its allowance unused at a reset, plus the pay-per-token
share of answered cost, the warm prompts, the warm moves counted by the router's `isWarm` (of which
forced, and of which after a refusal), stalled turns and idle turns. A refused turn blocks nothing by
itself, as for a collected provider: only the next reading does. Each session carries the clocks a
real one would: when its last answer ended and when each turn refused since did.
`tests/policy-simulator.test.ts` pins the `diversity-balanced` rows of
[simulator measurements](#simulator-measurements) at both factors; `ordered`, `balanced` and
`remaining-balanced` are run only for the behaviours the file asserts. The pins add about 8
seconds to the package's tests on Node. They are measurements, not thresholds: a change that moves
one replaces the row and says why. The worlds, the figures, the assumptions they rest on, what the
rows can support and what they cannot are all there. They do not show that the warm moves factor 1.2
makes answer a real swing in `pace`: no counter reads that.

#### Historical simulator rows

These figures were recorded before #1895 removed their executable pins in `06d53719e`
and removed the last-answer-only simulator world in `255e1b2fd`. They are historical,
not current test assertions. Columns, worlds and least / median / most seeds are as above.
Last-answer-only warmth is the rule before #1879, and its warm columns exclude moves after
a refusal.

| World | Rule | Warm moves | Forced | Post-refusal | Limit hits | Pay-per-token share | Unused |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Steady, fixed | `remaining-balanced`, factor 1 (default) | 322 / 332 / 354 | 12 / 15 / 18 | 3 / 8 / 14 | 5 / 9 / 17 | 16.9 / 17.6 / 18.3% | 24.5 / 25.1 / 25.4% |
| Steady, fixed | `balanced`, factor 1.2 (legacy) | 128 / 141 / 150 | 12 / 14 / 19 | 2 / 8 / 12 | 2 / 10 / 16 | 15.3 / 16.3 / 17.0% | 13.6 / 14.2 / 15.0% |
| Steady, fixed | `ordered` | 60 / 60 / 60 | 30 / 30 / 30 | 11 / 16 / 23 | 12 / 19 / 24 | 9.1 / 10.6 / 11.2% | 1.4 / 2.0 / 2.4% |
| Steady, rolling | `remaining-balanced`, factor 1 (default) | 732 / 796 / 848 | 105 / 128 / 150 | 67 / 99 / 110 | 268 / 294 / 335 | 8.7 / 9.6 / 10.7% | 27.5 / 28.0 / 28.6% |
| Steady, rolling | `balanced`, factor 1.2 (legacy) | 175 / 197 / 228 | 48 / 59 / 71 | 30 / 41 / 54 | 80 / 101 / 140 | 19.4 / 20.9 / 21.6% | 37.7 / 38.7 / 39.3% |
| Steady, rolling | `ordered` | 94 / 106 / 148 | 50 / 55 / 77 | 26 / 33 / 43 | 97 / 130 / 156 | 9.7 / 11.2 / 12.1% | 3.0 / 3.6 / 3.8% |
| Steady, rolling, warmth from the last answer alone | `diversity-balanced`, factor 2 (default) | 53 / 68 / 73 | 9 / 17 / 21 | 0 / 0 / 0 | 35 / 60 / 76 | 21.6 / 22.6 / 24.0% | 42.0 / 42.4 / 42.6% |
| Steady, rolling, warmth from the last answer alone | `diversity-balanced`, factor 1.2 | 125 / 149 / 171 | 13 / 27 / 39 | 0 / 0 / 0 | 81 / 109 / 151 | 19.3 / 20.8 / 22.2% | 37.8 / 38.6 / 40.7% |
| Staggered readings, rolling | `remaining-balanced`, factor 1 (default) | 710 / 842 / 988 | 111 / 129 / 166 | 62 / 94 / 111 | 268 / 288 / 334 | 8.5 / 9.8 / 11.3% | 27.4 / 28.0 / 28.7% |
| Staggered readings, rolling | `balanced`, factor 1.2 (legacy) | 177 / 201 / 230 | 49 / 57 / 70 | 29 / 37 / 47 | 64 / 109 / 168 | 19.5 / 20.6 / 22.8% | 37.8 / 38.8 / 40.1% |
| Staggered readings, rolling | `ordered` | 88 / 106 / 148 | 46 / 56 / 77 | 25 / 34 / 41 | 99 / 125 / 163 | 9.7 / 11.1 / 11.8% | 3.0 / 3.6 / 3.8% |
| Idle gaps, fixed | `remaining-balanced`, factor 1 (default) | 144 / 168 / 181 | 4 / 6 / 10 | 1 / 3 / 7 | 4 / 9 / 21 | 11.6 / 13.7 / 15.2% | 25.4 / 26.8 / 28.6% |
| Idle gaps, fixed | `balanced`, factor 1.2 (legacy) | 42 / 57 / 68 | 4 / 6 / 10 | 1 / 4 / 7 | 3 / 11 / 19 | 11.3 / 12.8 / 14.5% | 13.9 / 16.8 / 19.0% |
| Idle gaps, fixed | `ordered` | 18 / 26 / 35 | 7 / 12 / 17 | 3 / 8 / 15 | 9 / 22 / 36 | 4.5 / 6.5 / 8.0% | 1.4 / 2.9 / 4.3% |
| Idle gaps, rolling | `remaining-balanced`, factor 1 (default) | 285 / 352 / 398 | 37 / 54 / 67 | 26 / 38 / 48 | 156 / 199 / 231 | 6.7 / 8.0 / 11.6% | 28.8 / 30.7 / 33.0% |
| Idle gaps, rolling | `balanced`, factor 1.2 (legacy) | 81 / 102 / 175 | 20 / 27 / 46 | 8 / 15 / 28 | 51 / 89 / 155 | 13.4 / 16.7 / 20.2% | 38.9 / 42.2 / 43.5% |
| Idle gaps, rolling | `ordered` | 80 / 126 / 188 | 43 / 69 / 103 | 28 / 44 / 73 | 194 / 248 / 322 | 1.4 / 5.5 / 7.5% | 5.2 / 6.0 / 6.5% |
| Cold, fixed | `remaining-balanced`, factor 1 (default) | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 5 / 9 / 17 | 16.9 / 17.6 / 18.3% | 24.5 / 25.1 / 25.4% |
| Cold, fixed | `balanced`, factor 1.2 (legacy) | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 2 / 9 / 16 | 15.5 / 16.3 / 17.1% | 13.2 / 14.2 / 14.9% |
| Cold, fixed | `ordered` | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 12 / 19 / 24 | 9.1 / 10.6 / 11.2% | 1.4 / 2.0 / 2.4% |
| Cold, rolling | `remaining-balanced`, factor 1 (default) | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 268 / 294 / 335 | 8.7 / 9.6 / 10.7% | 27.5 / 28.0 / 28.6% |
| Cold, rolling | `balanced`, factor 1.2 (legacy) | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 83 / 143 / 171 | 19.0 / 19.9 / 21.4% | 37.7 / 38.8 / 39.2% |
| Cold, rolling | `ordered` | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 97 / 130 / 156 | 9.7 / 11.2 / 12.1% | 3.0 / 3.6 / 3.8% |
| Repeated fan-out | `remaining-balanced`, factor 1 (default) | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 155 / 171 / 195 | 7.0 / 11.3 / 12.0% | 5.6 / 5.6 / 5.6% |
| Repeated fan-out | `balanced`, factor 1.2 (legacy) | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 179 / 191 / 229 | 4.7 / 9.6 / 10.0% | 0.0 / 0.0 / 0.0% |
| Repeated fan-out | `ordered` | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 70 / 81 / 91 | 21.6 / 22.0 / 22.5% | 61.1 / 61.1 / 72.2% |

In the steady rolling world, last-answer-only warmth had more limit hits in 20 of 21
seeds at factor 2 and 18 of 21 at factor 1.2; the ranges overlapped. With a fixed
allowance the ranges were the same. This is a same-seed direction, not a difference
in level.

Refused-turn warmth (#1879): with the rolling five-hour allowance, warmth measured from the last
successful response alone left a refused turn's session cold, and its next prompt was placed like a
new session's, on the reading that had just sent it to a spent allowance. A refused turn now carries
the session's warmth on ([keep, move or place](#keep-move-or-place)). The [historical simulator rows](#historical-simulator-rows) record
the old rule; `tests/policy-simulator.test.ts` and `tests/affinity.test.ts` assert the
refused-turn behaviour directly. With the fixed allowance the figures were the same either way.

`tests/fixtures/hidden-limit.ts` holds a provider limit the router is never told. `HiddenLimit` is
pure: a `unit` (requests or tokens), a `limit`, a `rolling` or `fixed` window, a `periodMs` and an
injected clock. `admit(cost)` answers ok or a refusal the router's own `parseAllowanceExhaustion`
reads (`429: daily quota exceeded, resets in 6h`, composed by stock Pi's `formatProviderError`), and
`setLimit` changes the limit mid-run. `hiddenLimitRouter` puts it behind an unmeasured subscription
on the real extension, one fake clock and a recording Pi: each turn is routed by the registered
`router/<profile>` model and its exact outcome and usage go to the `message_end` handler.
`tests/hidden-limit.test.ts` holds the learned behaviour over four periods of thirty prompts: one
refusal in the first period and none after, for requests and for tokens, rolling and fixed (it was
one in every period before #1877), and after the limit drops from 12 to 5 one more refusal and then
none. With constant-cost prompts the subscription answers one request a period fewer than its limit
admits; with prompts that change size, a refusal that names no unit stops it at the learned request
count (see [Learn](#unmeasured-subscriptions)). The same file pins
`/router status`, `/router explain`, the `router:rpc:usage` reply and the footer row before the
first refusal (no window, percentage or limit), right after it and at 62% of a learned limit, that a
per-minute limit, a server error and a model that is not on the plan leave the persisted state
byte-identical, and that declared windows or a wording with no period learn nothing. The simulator
baseline rows did not move: that world has no unmeasured member. Its re-check rows run fifty requests
a day behind a 24 h limit: the level blocks through the seventh day to the millisecond, then status,
explain, the usage reply and the footer are pinned for the full window that no longer blocks; with
the limit unchanged there is exactly one refusal a week under `ordered`, `balanced`,
`remaining-balanced` and `diversity-balanced`; with the limit raised to 80 on day two there is none
through day seven, then eighty are answered in a day and the level ends at 79. Thirty simulated days
in either unit, rolling and fixed, give refusals more than seven days apart; a 30 d period re-checks
after thirty days; `/router reset` leaves the provider unknown and the stored group without `levels`
or `last`; and a level stored before a collector was configured is not shown.

`tests/host/hidden-limit.test.ts` puts the same `HiddenLimit` behind real sessions: `startRouter`
with a stock faux provider that logs in through a stock OAuth registration marked `isSubscription`
(no identity stub), and the limit wrapped in a `FauxResponseFactory`. It proves that the refusal
text survives stock Pi into `parseAllowanceExhaustion`; that three answered requests and one refusal
store a level of 2 requests, status reads `~100% of 24h (learned 1 Jan)`, and later turns go to the
paid key with no second refusal; that one over-limit turn records one refusal with Pi's retry on or
off, because stock Pi never retries `quota exceeded`, while a wording it does retry (`limit
reached`) records one refusal per attempt on the same member (three with `maxRetries: 2`), each
re-learning the same level and moving only its time; and that four sessions in flight against a
limit of 4 with 2 already used are refused twice, an overshoot of 2 that is at most the 4 in flight,
learn a level of 1, and are raised to 3 by the two late answers, after which the level alone blocks.
It cannot show what a real provider writes, whether a real refusal arrives before any usage is
billed, or anything about tokens: stock faux replaces scripted usage with an estimate, so it asserts
request counts only. A refused turn fails where it is, nothing fails over inside it. The same burst
runs twice more: with four top-level sessions that share one ledger (concurrent admission only, no
parent turn starts them), and with four children dispatched by one parent turn through the real
`Agent` tool, each child a real session routing its own `router/<profile>`, where the same response
reaches the ledger from the child and again forwarded by its parent and counts once. The child
sessions load the router from disk and stub the subscription identity, because a child takes its
providers from `models.json`. Neither shows several OS processes. Arrival order at the provider is never
assumed: outcomes are read per session and as totals.

`tests/window-blocks.test.ts` holds the `blocks` flag: a full window that says `blocks: false` is
observed as full and not blocking, never blocks in `UsageService.decisionFor`, is not called
exhausted in the system prompt, and leaves its member a
candidate ranked on its percentage under `ordered`, `balanced` and `remaining-balanced`; a declared
window under, at and over its limit reports the real count and no flag. `tests/virtual-usage-merge.test.ts`
puts two ledgers on one store and one fake clock: every order of the three-and-two repro sums to five,
one writer's usage and clamp are read by the other, a clamp reset between writes is not undone, and
clamps merge by the later reset in either order. Two interleavings inside one write are enumerated,
each with both ledgers at the same state when the first begins: a request racing a request loses
exactly one request, and a clamp reset racing a request loses the reset. Three or more writers in one
instant, and a write the operating system fails, are not enumerated; each losing writer still loses
only its one change. `tests/virtual-usage.test.ts` loads a state file in the bytes an earlier release
wrote and checks a write keeps that shape. Its learned-limit rows cover the level a refusal stores,
the period start, replace and keep, raise, a unit that counted nothing, every way a clamp ends,
pruning, the state file's bytes and reload, malformed stored levels and the size cap; the merge file
puts a level on two ledgers: learned from both writers' usage, the lower of two refusals in either
order, and a refusal lost to a racing write. The due-date rows give each period its last blocking
millisecond and its first re-checking one on an injected clock (5 h, 24 h and 7 d at seven days, 30 d
and 35 d at their own length, a level dated ahead of the clock), then a refusal that starts the span
again, a raise that does not, a clamp beside a full window that no longer blocks, and what a reset
forgets and keeps. The merge file adds a reset that reaches a level it never read, a reset that
loses a race and is lost, and two clocks ten minutes apart that pay one refusal between them.

`tests/policy-replay.test.ts` recomputes every `router:decision` entry stored beside its frame in
`tests/fixtures/policy-replay.json`. A v1 entry is evaluated again from the policy expansion it
carries (`fromCompiledV1`, a fixture) and the frame's observation, and must serialize to its own
bytes; a
legacy entry carries no policy, so its strategy names the spec and its choice, candidate scores and
cause must match, and one kept without scoring must be exactly the kept record. The entries are
recorded bytes: a change that moves one replaces it and records the
approved cut [above](#legacy-routing-receipts). Router-to-record is checked beside it: a blocked-member
frame and a spread frame go through `Router.decide` and `toLegacyDecision`, and the entry must match
the replay of its own evaluation. Two limits: the frames carry no dispatch heat, and a persisted
policy never recorded its headroom cap, margin floor or warm span, so the fixture `fromCompiledV1`
fills them from today's `DEFAULTS` (production never reads a record back).

### Not built

- Cross-process anti-herding: heat and the usage cache are per process (G4). Neither a different
  margin nor random tie-breaking alone gives a global capacity guarantee with delayed account-wide
  telemetry.
- No allowance-size weighting and no ranking by billing class. Response headers are not parsed,
  fixed and rolling windows are not detected, limits are not learned per model and measured
  providers are not sized.
- A `version: 2` policy syntax: none exists until a property needs a knob `version: 1` cannot
  express.
- Later phases tracked in #741: trusted caller context and reserves or thresholds, capability and
  cost metadata, inference health and recovery, burn-history pacing, bounded parking, weighted
  exploration, provider grouping, reservations and coordination, production replay and latency
  optimization. V1 rejects these unimplemented policy operators.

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
  explicit authorization for the intended client and automation before using it. For
  `google-ai-ultra`, Pi natively integrates `/login google-ai-ultra` for eligible personal plans
  ([Google guide](https://ai.dev/connect)) with a separate monthly allowance under Google's
  [Unpaid Services terms](https://ai.google.dev/gemini-api/terms#unpaid-services) and no public
  quota API (`unmeasured`).

These links describe provider policies, not router enforcement or a promise of available
concurrency. Terms and limits change; check the applicable regional and product terms. Per-profile
subscription opt-in and reporting are not implemented by this documentation (see [#1639](https://github.com/nredd/pi-harness/issues/1639)).

## Changelog fragments

Add `changes/<issue>.<category>.md` instead of editing the shared Unreleased block.
Use the [one-line fragment grammar](https://github.com/nredd/pi-harness/blob/main/packages/subagents/README.md#changelog-fragments), including
its matching issue link. From the repository root, `make check-contracts` validates
all packages and `make fold-changelog PACKAGE=subscription-router` folds this package only.
See the [release contract](https://github.com/nredd/pi-harness/blob/main/docs/releases.md#changelog-fragments).

The npm package ships `CHANGELOG.md`, not `changes/`. A release cut from `main` without
a fold omits pending fragments from the shipped changelog. Run `make fold-changelog`
during release prep and commit the result before tagging.

The #932 migration moves no historical bullets: every `[Unreleased]` bullet at migration lacks
the required matching issue link. Its `## Unreleased` heading becomes `## [Unreleased]`, which
the fold requires; the bullets, blank lines and unbracketed release headings stay verbatim.
Historical attribution and released sections are unchanged; no issue IDs are invented.
