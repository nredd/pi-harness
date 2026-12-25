# @nredd/pi-deferred-context-engine

[![npm](https://img.shields.io/npm/v/@nredd/pi-deferred-context-engine.svg)](https://www.npmjs.com/package/@nredd/pi-deferred-context-engine)
[![license](https://img.shields.io/npm/l/@nredd/pi-deferred-context-engine.svg)](LICENSE)

For fat [Pi](https://pi.dev) / [OMP](https://omp.sh) installs: keep a small active tool set, search for the rest, promote for one run, then reset.

Needs Pi 0.82+ (or OMP) and Node 22+. Install **last** among tool-owning packages.

`typebox` is a required peer (both hosts ship it); tool schemas are declared with it directly, so there is one schema dialect per install.

```bash
pi install npm:@nredd/pi-deferred-context-engine
omp install npm:@nredd/pi-deferred-context-engine
# from a checkout:
pi install ./packages/deferred-context-engine
omp install ./packages/deferred-context-engine
```


**No config file required.** On first run only `search_tools` is forced active; everything else starts deferred. Use `search_tools` or `/deferred` to promote, demote, pin, or block.

```text
/deferred status
/deferred config
/deferred audit
```

Status, blocked, audit and config reports use the transient inspector when available, Pi's editor as the TUI fallback, and host notifications outside the TUI. Apply, reload and unblock outcomes, host-update failures, configuration cautions and lifecycle promotion notices remain visible because they report changes or require attention.

---

## What it does

- Defers tool schemas (and prompt snippets) that are not pinned
- Strips the global skill index from the turn prompt; `search_tools` can load a matching skill
- Drops byte-identical duplicate `AGENTS.md` blocks (keeps distinct files)
- After `agent_settled`, run-scoped promotions clear (default). With
  `promotionLifetime: "session"`, promotions survive across settles and
  interactive sessions offer once per tool to pin into `alwaysActive`. With
  `promotionLifetime: "persist"`, promoted tools are recorded for later sessions
  without a confirmation prompt, see [Recorded pins](#recorded-pins);
  `neverDefer`-only guards, blocked tools, and delegated subagent child sessions
  record no promotion. OMP has no
  `agent_settled`; a final `agent_end` (`willContinue` present and not `true`)
  is the same boundary. A continuing OMP run (`willContinue: true`) keeps
  promotions.

An intermediate `agent_end` while Pi is still busy does not clear promotions or
open a keep-pinned dialog. Legacy hosts use `agent_end` when idle, or when the
context has no idle-query API.

Hard spine is always `search_tools` (forced in code). Package defaults ship **empty** `alwaysActive` / `neverDefer` / `blockedTools` -- pin only what you need.

---

## Tools

| Tool | Default | Role |
|------|---------|------|
| `search_tools` | active | Search by task intent; promote tools / load best skill |
| `list_capabilities` | deferred | Catalog |
| `promote_tools` | deferred | Activate by exact name |
| `demote_tools` | deferred | Drop active tools that are not demote-guarded |

Search tokenization retains Unicode letters, combining marks, and numbers; matching
still uses deterministic lexical scores, not semantic or translated search.

For skills, `active` means eligible for the prompt index under DCE policy, not
already-loaded instructions. Visible pins are active; disabling skill deferral or
DCE makes all visible skills active. Hidden skills are never marked active.

## Commands

```text
/deferred status | audit | apply | reload | config | pins | unpin <tool>… | blocked | unblock <tool>… [--persist]
```

## Recorded pins

`promotionLifetime: "persist"` records promotions in `deferred-tools.pins.json` next to the config, not
in `alwaysActive`: per tool, the day (UTC) it was last called, or recorded.

- A session holds the recorded pins used in the last 30 days. They are read at `session_start` (new,
  resumed, forked or reloaded) and stay as read until the next one, so a running session's tool list
  does not follow the record.
- A call sets the day to today, also one in a subagent child that loads this package.
- A held pin also guards its tool from `demote_tools`.
- An older entry stays in the file and is not held. `search_tools` or `promote_tools` brings the tool
  back, and settling the run renews the entry under `persist`.
- `promotionLifetime` only decides what gets recorded. Recorded pins are held under `run` and
  `session` too, and calls renew them.
- `alwaysActive` never lapses and follows the config. Entries that earlier versions of `persist` wrote
  there stay until you drop them.

`/deferred pins` lists the `alwaysActive` entries and the recorded pins still held. `/deferred unpin
<tool>…` drops names from the record and from `alwaysActive` (with their `neverDefer` entry), from
the next session on. The running session doesn't record them again. `/deferred reload` applies the
change to `alwaysActive` right away. A pin that a preset ships comes back with its next `configure`,
as does one from `piHarness.deferredTools` in the global settings.

---

## Pi 0.99 exposure

DCE promotions still control the active declarations, not every way a tool can
be reached. Pi owns each registration's exposure:

- `direct`: nested calls require activation; DCE deferral removes that access.
- `model-only`: can be promoted for the model, but never called from another tool.
- `codemode` / `deferred`: remain callable through `ctx.executeTool()` even when
  DCE demotes their declarations. Use a hard block to deny execution.
- `hidden`: cannot be activated. DCE excludes it from search, reports it as
  `hidden` in the catalog and explicit promotion result, and flags hidden pins
  as unsatisfied. `/deferred unblock` cannot override the tool owner's exposure.

On modern hosts, catalog rows include `exposure` and `callable`. The latter is
reachability under Pi exposure and DCE policy, not a grant of other extensions'
permissions. `list_capabilities(state: "hidden")` is an inventory, not a way to
execute hidden tools. Hosts without exposure metadata keep the legacy catalog.
Disabling DCE restores direct/model-only declarations, without forcing native
codemode/deferred tools into the prompt or attempting to activate hidden tools.
Already activated codemode/deferred tools remain active when DCE is disabled.

`search_tools`, `promote_tools` and `demote_tools` are model-only loadout
controllers. `search_tools.prepareLoadout()` omits blocked, hidden, and
policy-deferred declarations from modern requests; request-boundary filters do
the same for captured payloads. Names unknown to the registry (provider-native
declarations) pass through. The `tool_call` guard also denies **nested** calls
through the host dispatcher. This blocks named host tools, not equivalent
capabilities inside an allowed tool (such as Supernova's owned file operations).

DCE does not enable native codemode, tool search, or MCP, and does not rewrite
other packages' exposures. Native tool-search promotions are not DCE pins:
DCE's configured run/session policy still applies at request and settlement
boundaries. Choose one promotion policy before enabling overlapping discovery.

## TUI rendering

Tool rows use Pi's `Text` and `Box` components, with a ten-line compact result
and full text on expansion. Each row retains at most two frames (compact and
expanded); unchanged text retains width/layout caches across updates and toggles.
Current arguments, result text, theme and pending/error state are always observed.
Display-only control stripping leaves model-facing content and details unchanged.
Argument and tool/skill-description previews never introduce lone surrogates. Pi owns keyboard/click expansion and terminal
painting; no separate renderer or timer is started.

Startup block warnings use the session UI context and stay silent when DCE is disabled. Validation failures carry
`isError`, and `/deferred` notices report failed host activation/deactivation
rather than claiming it succeeded. A renderer fallback still exposes the result;
a failed result render clears stale output and leaves the row recoverable.
The first layout of a very large result, resizing, or rewriting regular-terminal
scrollback can still be expensive; cached paints are not a universal 60 FPS claim.

## Config

Optional (only if you want pins/blocks):

| Host | File |
|------|------|
| Pi | `~/.pi/agent/deferred-tools.json` |
| OMP | `~/.omp/agent/deferred-tools.json` |

Paths resolve from `$HOME` and the install location.
Override precedence: `PI_DEFERRED_TOOLS_CONFIG`, `OMP_DEFERRED_TOOLS_CONFIG`,
`PI_CONFIG_DIR`, `OMP_CONFIG_DIR`, then Pi's native `PI_CODING_AGENT_DIR`.
Explicit file overrides win even when the destination does not exist.
Custom `*_CONFIG_DIR` roots use `<root>/agent/deferred-tools.json` for a first
write; an existing `<root>/deferred-tools.json` is also supported, with the
nested file preferred if both exist. `PI_CODING_AGENT_DIR` is already the agent
directory: DCE appends only `deferred-tools.json`, honoring `~` and file URLs.

User config and settings discovery inspect opened file descriptors and reject
non-regular inputs without waiting for FIFO writers. Strict reloads and pin/unblock
saves report the error; startup retains its documented permissive fallback. Strict
reload distinguishes a missing config from a dangling config symlink and rejects
unknown nested `compactSchemas` fields. Pin/unblock saves validate before writing;
keep-pinned live reloads also validate strictly. Invalid live config leaves the
current policy intact rather than clearing its blocks.

Pin/unblock saves hold an exclusive `<canonical-config>.lock` across reading and
atomic replacement. Concurrent DCE saves fail promptly with `busy` rather than
acknowledging changes another session can overwrite; retry after the writer finishes.
Locks contain PID/time metadata and are never stolen automatically. One that is older than a minute
fails with `stale`, and a session that can't renew its pins because of it says so once. After a crash,
confirm no writer is using a leftover lock before removing it manually. Config targets
ending in `.lock` (case-insensitive), including symlink aliases, are reserved and cannot
be edited. Locks coordinate this version's DCE saves, not external editors or older
versions; those writers must not edit concurrently. Read-only loading stays lock-free.

Edits preserve existing config symlinks by replacing their target, and retain basic
file permissions. Dangling symlinks fail without replacement; new config files use
`0600`. Power-loss durability is not guaranteed; a failed write can leave a temp file.
Cross-process contention, symlink aliases, failed-save recovery, and lock ownership
are covered in `tests/config.test.ts`.

```json
{
  "replaceAlwaysActive": true,
  "replaceNeverDefer": true,
  "alwaysActive": ["my_critical_tool"],
  "neverDefer": ["my_critical_tool"]
}
```

`alwaysActive` **pins**. `neverDefer` **guards demote**. `blockedTools` / `blockedPrefixes` **hard-deny**. Blocked wins over pin/guard. A pin does not force a tool that its own extension is withholding: on each synchronize the engine emits `pi-harness:deferred-tools:v1:withheld` on the event bus with `{ version: 1, names }`, an extension that activates its tool itself adds the name to the `names` set while it keeps the tool off, and the engine leaves that pin alone, so the tool list does not flip between requests. `goal_update` is such a tool: session-kit offers it only while a goal runs. A withheld pin does nothing, so the engine says so: a `CAUTION: alwaysActive pins withheld tools=[...]` warning at each session start and after `/deferred reload`, and `withheldPins=...` in `/deferred status`. Remove the pin; `neverDefer` alone keeps the tool from being deferred. Lists merge with defaults unless the matching `replace*` flag is true. After edits: `/deferred reload`.

| Setting | Default | Notes |
|---------|---------|--------|
| `enabled` | `true` | `false` restores the full tool set |
| `deferByDefault` | `true` | Defer unpinned tools |
| `deferSkills` | `true` | Skill index via search |
| `activeSkills` | `[]` | Always keep named visible skills in the prompt index |
| `activeSkillDirs` | `[]` | Keep visible skills whose `realpath` resides inside these directories (`~` expanded) in the prompt index; symlinked package skills pointing outside stay governed by `activeSkills` |
| `deduplicateContext` | `true` | Identical context blocks once |
| `promotionLifetime` | `run` | `session` keeps across settles and prompts to pin in `alwaysActive`; `persist` [records a pin](#recorded-pins) without prompting |
| `maxSearchResults` | `3` | Cap per search |
| `deferredPrefixes` | `["mcp_"]` | Prefix defer |
| `blockedTools` / `blockedPrefixes` | `[]` | Hard deny (opt-in) |
| `toolPriority` | `[]` | Authoritative capability-aware routing order; overrides package/tool preferences |
| `compactSchemas` | `{ enabled: false }` | Tiered schema disclosure |

See `src/config.example.json` in the package.

### Prompt resources

On Pi's structured prompt API, DCE edits `contextFiles`, `skills`, and its own
`deferred_tools` / `dce_tool_priority` sections. Identical context contents keep
only their first file; pinned visible skills remain in the index while deferred
and hidden skills stay searchable. Pi owns rendering and active-tool reconciliation;
DCE does not flatten or force the prompt. Other custom sections are preserved.
Pi 1.0 renders its native skill index only when `read` or `bash` is active;
`search_tools` can still load skills without those tools.

OMP/older hosts without event-owned structured options, and opaque forced prompts,
retain the legacy text-matching fallback. That fallback recognizes known legacy
skill/context formats, not arbitrary rendered prompt layouts.

`/deferred audit` reports current prompt characters and input/projected context-file
and visible-skill counts for native options, not an estimated future rendered size.
Audit applies the effective enabled policy: disabled DCE reports no resource pruning.
Legacy deferred-skill totals count unpinned visible skills plus hidden skills.
Legacy audit retains its text-removal counts. Native resource, skill loading, audit,
opaque fallback, and section-patch regressions live in `tests/index.test.ts` and
`tests/context.test.ts`.

### Tool priority

Set the preferred tool names explicitly; priority does not pin or promote them:

```json
{
  "toolPriority": ["supernova"],
  "alwaysActive": ["supernova"]
}
```

DCE puts configured names first, states that this order takes precedence over
package/tool routing preferences (including "always use my tool" guidance),
and reapplies it at each request boundary. Use the first active, capable tool;
other tools remain available for capabilities it lacks or a reported failure.
Safety rules, tool contracts and explicit user requests still apply.

Other extensions can force a system prompt after context hooks. DCE therefore
also restores its policy and tool order in known provider payload fields:
Responses/Codex instructions or input, Chat messages, Anthropic system blocks,
and Gemini systemInstruction. Gemini/Vertex SDK `config.tools` and native
`tools[].functionDeclarations` are filtered and ordered within each declaration
group, while native search/code-execution tools are preserved. Empty groups are
removed when all their declarations are blocked. Unrecognized payload fields
pass through.
Native context projection updates the priority section, preserving section-deletion
patches without duplicating guidance in `content`. Context/wire projections preserve
stored history, message content outside system instructions, and cache-control
metadata. Configured names are stable across
promotions; no changing catalog is injected into the prompt.

Captured declarations for known tools are reconciled with the current active set,
so request-boundary re-deferral and expired promotions cannot leave stale schemas
in the request. Unknown provider-native tools pass through. Blocked tools are also
filtered from captured declarations and denied at `tool_call`, even if another
package reactivates them. This is not a sandbox
against arbitrary extension code, nor a guarantee that an LLM obeys every rule.
Disabling DCE disables this policy. After configuration changes: `/deferred reload`.

### Blocked tools

**Caution:** blocked tools cannot be recovered by the agent via `search_tools` / `promote_tools`. `search_tools` is never blockable. Escape hatches are human-only: `/deferred blocked`, `/deferred unblock …`, `/deferred unblock … --persist`.

Temporary `/deferred unblock` exemptions and declined pin prompts reset on `session_start`, including session switches. Reload also clears temporary exemptions; saving an unrelated keep-pinned choice does not. Headless contexts (`hasUI: false`) do not consume future interactive keep-prompt eligibility. `--persist` edits to named config blocks survive; a remaining blocked prefix still needs a new session exemption.

Blocking `grep` does not stop `bash` + `rg`.

### Compact schemas

When enabled, long descriptions and annotation examples/comments are pruned only at JSON Schema positions. Union/tuple schemas are visited; parameter names such as `examples` and literal `default`/`const`/`enum` data remain intact. Unknown extension payloads are not compacted. Shared or cyclic object subgraphs visible in the current catalog are conservatively left full, including aliases between literal data and schemas or between tool registrations.

Promotion restores only edits that still match DCE's applied values and descriptors.
Observed owner replacements, deletions, and descriptor locks take precedence.
Serialized key order is restored when the object still permits a reversible rebuild;
if an owner freezes a compacted schema, full annotation restoration may be impossible,
but promotion does not overwrite the owner or fail on that lock.

`session_shutdown` restores still-owned schema edits after pending DCE transitions.
Cleanup is idempotent and does not read the host registry or change active tools,
so a reloaded runtime can reuse host schema objects without losing their original
annotations. Hosts must deliver the shutdown event before discarding the runtime.

Compaction first restores its still-owned changes and inspects the current catalog, so added/replaced registrations and shared schemas do not retain stale truncated documentation. Pruning is transactional: frozen or non-reversible annotation objects leave the schema unchanged, rather than partially compacted. Description limits include the suffix and do not split valid surrogate pairs. The undo log is internal and opaque; it is not a formal proof of arbitrary host-object behavior. Compaction savings measure serialized parameter-schema UTF-8 bytes, not JavaScript
string length or provider tokens. See `src/config.example.json` and `tests/compact.test.ts`.

## Layout

`src/index.ts` wires host lifecycle hooks. `src/tools.ts` registers model-facing tools;
`src/commands.ts` handles human commands; `src/params.ts` validates their inputs.
`src/render.ts` owns compact/expanded tool frames without changing model text.
`src/engine.ts` owns pin/guard/block/promotion state, while `src/transitions.ts` owns
synchronous/asynchronous host writes and their confirmation. `src/compact.ts`
owns reversible schema edits. `src/config.ts` merges policy; `src/config-parse.ts`,
`src/config-paths.ts`, and `src/config-store.ts` isolate parsing, path precedence,
and atomic persistence. `src/context.ts` owns prompt factoring; `src/routing.ts`
projects instructions and declarations without mutating stored history.
`src/types.ts` holds the shared types and `src/config.default.json` the package defaults.

## Fork changes

Imported from [`AdityaVG13/pi-stack`](https://github.com/AdityaVG13/pi-stack/tree/main/packages/pi-deferred-context-engine)
`packages/pi-deferred-context-engine` at `main` commit `b9783bc535e030056bba1f3fb95e486fcbed00a9`
(`0.5.3`; the registry tarball `pi-deferred-context-engine@0.5.3` has integrity
`sha512-id1B0Y8pQ6bApESHdPZn0haGJrA1KsVSSgyCnriaftpIVa0/6d2N+g8GWyxqm2Vp+S0yuRzBgl7j+KQZicvHYA==`;
the stack previously pinned `0.5.0`). The unmodified import is its own commit in this repository's history.
Retained deltas:

- Renamed to `@nredd/pi-deferred-context-engine`; `repository`, `homepage` and `bugs` point at
  `nredd/pi-harness/packages/deferred-context-engine`. The retained upstream MIT `LICENSE` carries attribution
- JavaScript converted to TypeScript under `src/` (`lib/*.js` -> `src/*.ts`, `config*.json` -> `src/`); tests
  moved to `tests/` and ported from `node:test` to Vitest through `tests/fixtures/node-test.ts`, with the
  upstream assertions unchanged, plus new typed suites that bring the package to 100% statements, branches,
  functions and lines on Node and Bun
- The `.gitignore`, `prepublishOnly` hook (`scripts/preflight.mjs` of the upstream stack) and nested lockfile are dropped; the root
  workspace lock governs (`npm ci --ignore-scripts`)
- Fixed: the request projection removed a tool's `toolsAdded` declarations from history but left its
  `toolsRemoved` entries, which leaves an unresolved removal in native tool-change payloads. Both are now
  filtered together (offline regression test only, no live API run)
- Fixed: the prepared-tool search cache compared lowercased text against raw fields and never hit
- Defensive branches that no input can reach were removed; behavior is otherwise unchanged

The stock Pi 1.9.0 API already provides `exposure`, `prepareLoadout`, `context_with_system`,
`before_provider_request` and `agent_settled`, so no behavior was dropped for the stock port.

## Verification

The package's tests drive deferral, pins and tool discovery with scripted responses.
`make check-packages` installs each real tarball in a temporary project and verifies that stock Pi loads the declared extension.

## No-claim boundaries

- Not an auto-router -- the agent must call `search_tools` with intent.
- Startup config parsing is permissive: malformed files/fields can fall back to defaults, including empty block lists. `/deferred reload` validates strictly. Invalid configuration is not a fail-closed security boundary.
- Empty `replaceAlwaysActive: true` leaves only `search_tools` pinned -- pin your real core tools.
- Skills come only from paths the host already trusted. Reads use one regular-file handle and enforce `maxSkillBytes` even if the file grows after its size check.

More: [residual risks](https://github.com/AdityaVG13/pi-stack/blob/main/docs/RESIDUAL-RISKS.md).

## Error model

Controller mutations (`promote`, `demote`, `synchronize`, config changes, schema compaction and session unblocks) serialize while an asynchronous host update is pending. Synchronous hosts retain synchronous returns; callers must await a returned Promise. A rejected or silently ignored update is not reported as an added/removed tool: results list `rejected` names and `setActiveError`, and promotion/schema bookkeeping follows observed active names. Session unblock reports activation only after it settles. A human unblock changes policy even if its separate activation request fails.

This coordinates DCE's own operations, not independent extensions calling `setActiveTools` behind it. Catalog and promotion bookkeeping still follow observed host activation. Request and loadout filters still drop registered tools that policy would defer, so an unreconciled host write (OMP re-enabling a server's tools on MCP refresh, or an ignored `setActiveTools`) cannot put those schemas on the wire. Hard blocks still require the tool-call guard when a host refuses to deactivate a tool.

## License

MIT · upstream [AdityaVG13/pi-stack](https://github.com/AdityaVG13/pi-stack/tree/main/packages/pi-deferred-context-engine)
