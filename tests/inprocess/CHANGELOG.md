# Changelog

## Unreleased

- Trim repeated policy and presentation matrices in `plan-todos`, `goal-plan`, `quota-admission`, `router-admission`, `quota-goal`, `model-tiers`, `stats-plan`, `plan-mode-subagents`, `todo-widget-session` and `todo-history-session`; each cut cites its covering package test in `README.md` (test-only cut, #1715).
- Load `@nredd/pi-web-access` from source in `runtime-surface-proof.mjs` instead of the npm package (test-only change, #1715).
- Load the in-repo `@nredd/pi-web-access` through `loadOwned` and `ownedPackageDir` instead of npm `pi-web-access@0.43.0`, drop `loadThirdParty` and the devDependency (test-only change, #1715).
- Delete `workflow-trigger.test.ts` and drop the workflow tool call and the `@nredd/pi-dynamic-workflows` load from `nesting.test.ts`; dynamic-workflows is not carried in this PR (test-only cut, #1715).
- Load the in-repo `@nredd/pi-memory` and `@nredd/pi-deferred-context-engine` through `loadOwned` instead of the npm `pi-memory@0.4.2` and `pi-deferred-context-engine@0.5.0` (test-only change, #1715).
- Assert in `resume-tool-history.test.ts` that the request omits a demoted tool's removal while the persisted transcript records it, and run `memory-deferred-kit.test.ts` in `PI_MEMORY_SNAPSHOT=refresh` mode (test-only change, #1715).

- Replace seven forced tool-free final-report assertions with bounded incomplete-settlement checks after the approved child-runtime cut (test-only change, #1719).

- Replace the routed `Explore` success assertion with refusal when its extension-disabled child cannot register the virtual route (test-only cut, #1719).

- Remove the `transcript.test.ts` cases "built-in summaries and entry rules fit %ix%i" and "recorded timestamps preserve real extension rows at %ix%i", and replace "all real stack entries settle into one expandable row" with "stock transcript composes real built-ins, errors, todo and held children", after the approved fork presentation cut (test-only cut, #1715; detail in `README.md`).
- Replace `tests/lib/tests/harness.test.ts` "reload restores a transport the registry reset dropped" with "reload restores an owned transport before running factories unless explicitly unregistered" and "reload never restores a borrowed transport or replaces its unregister callback" (test-only change, #1715).
- Remove `profile-switch-tools.test.ts` after the approved profile-switch notice cut (#1715).
- Remove the two terminal-only output cases from `provider-settlement.test.ts` after the approved fork guard cut (#1715).

- Remove `router-ownership.test.ts` and `fixtures/router-ownership.ts`: their two concurrent retry-confirmation tests depend on removed shared exhaustion marks (test-only cut, #1715).
- Replace cross-member retry assertions in `router-failover.test.ts` and `model-tiers.test.ts` with same-member retry and identity checks (test-only cut, #1715).

- Remove two `#581` rebinding tests that route through an unstarted, disposed extension context, a test-only cut approved for stock Pi (#1715).
- Replace retry quota-mark expectations with same-model retry and provider-denial assertions after router cuts R2-R6 and D3-D4 (#1715).

- Exercise mixed-provider stats with synthetic Google usage and document the missing Pi recorded-cost gap (#1178).
- Capture faux SDK requests in a structural byte ledger across manual compaction and a foreground child spawn (#1004).
- Attribute a real extension message and a child's inherited parent context in the SDK ledger (#1070).
- Bind the SDK ledger child's `inherited_context` to the rendered parent history instead of any text before the task prompt (#1070).
