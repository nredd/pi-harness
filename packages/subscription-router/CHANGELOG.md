# Changelog

## [Unreleased]

### Changed
- Fail closed for stock Pi (#1720): no `agent_before_settle` recovery, no session writes without a requester, and a retry without a requester keeps the failed model (no failure-inferred mark, no switch); a fresh usage read still records shared read-confirmed marks. Decision history moves to the branch route state and `/router status` shows only that branch's history. The legacy fork receipts are archived at 3a0df3a9 (see the package README).

## [0.8.0] - 2026-12-07

### Added
- Block recognized credential-level service denials across router profiles until `/router reset`, subject to the documented core and storage limits. ([#1638](https://github.com/nredd/pi-harness/issues/1638))

## [0.7.0] - 2026-12-02

- Publish bounded cached quota views for `/stats` without changing the v1 RPC or letting a cold process erase another process's view (Refs #1407)

- Confirm quota failures through a per-provider evidence chain: a fresh usage read stays authoritative for collected providers, and failure-inferred marks now fail over metered providers (e.g. `google`) and collected IDs used with an API key. Daily tokens, 402 or affirmative payment exhaustion, and hints of at least `minHintSeconds` (default 60s) mark on the first failure; a bare quota status, or affirmative statusless window exhaustion such as Anthropic's `You have reached your weekly usage limit` or `5-hour limit reached`, marks on the second distinct failure within 10 minutes with no success between; per-minute (an explicit per-minute window beats billing and daily wording; against billing only a structured window or unquoted wording counts), weak gate matches, auth (401/403), 5xx, transport and safety failures never mark on any path, a collected provider's read included; a raised `minHintSeconds` narrows inference only. Billing needs a 402, a billing code or affirmative wording outside quoted values and 4xx validation errors; statuses come only from core's `<provider> API error (<status>)`, `OpenAI Decisions error (<status>)` and `llama.cpp error (<status>)` wrappers. Inferred marks are labelled `inferred`, capped at 24h for daily windows and 60m otherwise (`maxBlockMinutes` lowers both and the backoff), dropped when their deadline passed before confirmation finished, never shortened by late or weaker evidence, committed only while the requester's selection is current, never cleared by reconciliation, and counted once per model and failure timestamp. Behaviour changes: uncollected providers no longer retry the same model forever after a confirmed-shape quota failure, and a terminal quota failure with partial output is now marked (never replayed) (#1178, #1250)
- Add a versioned registry for trusted quota collectors, with reserved built-in IDs, configured aliases and registration-owned evidence. Validate readings and cap HTTP response bodies at 256 KiB (#1178)
- Harden the collector registry: primitive string IDs only, aliases bound to the granted registration, a router-owned reading copy validated once, total error sanitization, a 31-day horizon for external resets, adapter snapshots before predecessor selection, a locked registry slot that refuses malformed version 1 objects, cancelled non-success bodies, an owner-held `replace` that keeps alias grants, and atomic alias reconfiguration (#1178)

- Exercise metered Google quota views in the offline stack fixtures while preserving the legacy snapshots-only reply (#1178)

- Parse optional per-provider labels, quota groups, evidence settings, declared limits and collector IDs without changing profile configs that omit the newly reserved `providers` key (#1178)

- Guard asynchronous recovery with requester-owned selection generations, durable model-change identities and cancellation; prove same-child routed failover, retained mutation results, finite budgets and sibling isolation. Abort handling requires the active-run signal from core `v1.3.0-nredd.12` (#971)

- Add `/router resets codex` with a version-checked first-party app-server bound to Pi's current OAuth identity, actual FREE grant listing, explicit human confirmation, durable idempotency/reload reconciliation, authoritative quota refresh and exact-scope block reconciliation; exclude paid/automatic redemption and preserve manual resume (#776)

- Add cached `/router resets [refresh]` schedules with local/UTC/DST timing, family scope, stale retention and bounded cancellable refresh; record the supported Codex app-server contract, initially keep grant operations unavailable in Pi with an official handoff, and label `/router reset` local-only (#776)

- Add opt-in v1 `strict-priority`, `remaining-balanced` and bounded `lexicographic` policies on a pure filter/metric/order evaluator, with closed validation, shipped schema and cached `/router explain`; preserve legacy strategies and decision bytes (#741)

- Log `router:decision` entries and `/router status` history to the requesting session on cores that pass `session` and `appendEntry` to `route`; older cores keep logging through the registrant, which may be disposed (Refs #581)
- Skip Anthropic `weekly_scoped` limits narrowed by a non-null `scope.surface` or `scope.model.id`, so a single-surface cap no longer blocks every `claude-<family>-*` caller (#511)
- Name `subscription_usage` in the `subscription_usage` prompt section only when the session can call it or discover it through `search_tools`, and tell a deferred session to discover it first, so the tool can stay deferred (#291)
- Keep `router/*` routing after the session that last registered it is disposed: routes read the model registry, not that session's extension ctx. A background agent no longer dies with a stale ctx when a finished sibling is swept (#294)
- Refuse missing configured `lint` and `format` paths before calling Biome, whose mixed valid/missing paths otherwise succeed
- Ship an opt-in balanced `frontier` profile example (Fable 5.1 and GPT 6 Astra, wait policy) for `@frontier`, and parse Anthropic's model-scoped `weekly_scoped` limits (live Fable cap) into `seven_day_<family>` windows (#501)
- Ship an opt-in `cheap` profile example: ordered Haiku 5.5 then GPT 6 Luna, with the usual wait policy and no implicit profile registration. Real-registry stack tests exercise it through built-in Explore's `@cheap` default

- Score expired snapshots no older than `STALE_GRACE_MS` (15 min after retrieval, about 10 min past the TTL) as measured, flagged `stale`, instead of fallback; fixes balanced routing favouring `chain[0]` when a new child's first route races the background refresh. No network read added before routing
- Record each scored routing decision (candidates, scores, limiting window, data age, chosen model) as a `router:decision` session entry (a profile's first pick per session and each change of chosen model only; this reduces growth but is not a hard bound, since flapping and restarts still append) and list the last five in `/router status`


### Added
- Add a built-in `antigravity` quota collector: Gemini and Claude/GPT 5h and weekly buckets from the Antigravity quota summary become model-scoped `5h`/`7d` and `3p-5h`/`3p-7d` windows, so balanced profiles score and block `antigravity/gemini-*` models like Anthropic and Codex. ([#1400](https://github.com/nredd/pi-harness/issues/1400))
- Publish cached router quota and active blocks to `view.json` for `/stats` ([#1407](https://github.com/nredd/pi-harness/issues/1407))


### Fixed
- Keep cached and confirmed provider quota resets from extending or reviving after a backward clock step. [#1423](https://github.com/nredd/pi-harness/issues/1423)
- Keep router quota views usable across cold empty launches, reader-cap bounded replacements, and broken collector display metadata. [#1436](https://github.com/nredd/pi-harness/issues/1436)
- Use process-monotonic elapsed time for cached reading freshness and no-reset confirmed backoff, so wall-clock jumps cannot expire, extend or revive them. One freshness verdict now applies at cache reuse, read completion, timeout evidence, confirmation commit and scoring, and a cached or in-flight read that predates a net wall rollback no longer confirms a later failure (opposing wall steps around a failure remain a documented limit, #1462). [#1445](https://github.com/nredd/pi-harness/issues/1445)
- Carry a relative `waitMs` budget and optional `refresh: true` warm-up on `router:rpc:admit` to support elapsed-time quota waits and restart revalidation, subject to the documented limits. [#1446](https://github.com/nredd/pi-harness/issues/1446)
- Annotate `subscription_usage` with `readOnlyHint: true` so Plan mode admits quota inspection by default ([#1476](https://github.com/nredd/pi-harness/issues/1476)).

## 0.4.1

- Document conditional normalized-quota fairness guarantees and deterministic counterexamples without changing routing policy

- Refuse cross-model quota replay of partial streams without blocking core same-model recovery
- Follow newer confirming reads with bounded, cancellable waits and exact-snapshot decisions; keep newest-only cache/backoff writes
- Keep pre-cancelled refreshes from consuming manual allowance; bound credential-owner waits
- Reject inherited collector names and out-of-range reset timestamps
- Exercise direct usage tools and packed multiprovider dispatch without live credentials
- Remove nonexistent `e2e/` paths from formatting and lint commands

- Retire the shell E2E runner and unused faux helpers after all 13 cases moved to native package, stack and pi-subagents suites

## 0.3.0

- Add opt-in per-profile `strategy: "balanced"` with pure, provider-neutral reset-aware scoring, arbitrary chain lengths and strict >20% incumbent hysteresis
- Normalize quota-window `durationMs`, including known Anthropic durations and Codex reported/legacy fallback durations
- Keep eligible balanced direct requests and continuations sticky; preserve ordered routing and confirmation, exhaustion and parking policy
- Share cached selection across route, recovery, admission and status; explain scores, limiting windows and fallback reasons without volatile prompt text
- Make `/router status` cached-only; keep `/router refresh` as the explicit network action
- Add actual installed-Pi faux E2Es for three-provider balancing, prompt switching, continuation stickiness, blocked failover, stale/missing fallback and measured-to-unmeasured recovery

## 0.2.2

- Add optional cache-aware `refresh` to `router:rpc:usage` for the remaining-quota footer
- Preserve cached-only callers, shared request deduplication and failure backoff
- Label Codex quota windows by their reported duration, including weekly-only primary windows

## 0.2.1

- Add admission and exhaustion-policy scenarios to `e2e/run.sh`, runnable as `all`
- Fix `e2e/run.sh` on macOS bash 3.2, where an empty `reject` array tripped `set -u`

## 0.2.0

- Add per-profile `exhaustionPolicy` (`wait` default, `fail`) and `maxWaitMinutes`
- Return `wait` on a refused `router:rpc:admit` reply so dispatchers know whether to park or fail

## 0.1.4

- Treat Anthropic's 400 "You're out of extra usage" as a possible quota error so it reaches usage confirmation and failover

## 0.1.3

- Set `package.json` version to match the tag, add this changelog

## 0.1.2

- Share `ModelRef`, `refKey`, `parseRef` and `sameModel` from `src/model-ref.ts`

## 0.1.1

- Confirm a quota block only from live usage read at or after the failure (`notBefore`)
- Admit a `router/*` profile unless some entry is quota-blocked; config or credential problems fail open
- Move admission into `Router.admit`
- Format error timestamps without milliseconds so upstream's retry classifier never sees a bare `500`/`502`/`503`

## 0.1.0

- `router/<profile>` virtual models over ordered chains, subscription usage collectors for Anthropic OAuth and ChatGPT Codex, confirmed per-family exhaustion marks, `agent_before_settle` recovery, `router:rpc:admit` / `router:rpc:usage`, `subscription_usage` tool and `/router`
