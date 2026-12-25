# pi-memory

Maintained in `nredd/pi-harness/packages/memory` as `@nredd/pi-memory`, ported to stock Pi 1.10.0. The upstream MIT license is retained in `LICENSE`.

## Lineage

- Upstream: [`jayzeng/pi-memory`](https://github.com/jayzeng/pi-memory), unreleased `main` at [`842727466171c9e50209ed6fe53463a952e5a5f6`](https://github.com/jayzeng/pi-memory/commit/842727466171c9e50209ed6fe53463a952e5a5f6), 13 commits after `v0.4.2`
- Baseline release: `pi-memory@0.4.2`, npm integrity `sha512-voH+1MalADyVN23p79g4atdtPxzr1bDcfk1y0uCJL0xfodiSzNA5V5CcmODBTtHlrQzDT+AgasYPlgNWg8YPRQ==`
- Imported snapshot: the GitHub archive of that commit, `sha512-KGZBVXMYoMK71eTaUn1R10DG5sQot6Bd6+hqZeVjauHcuv8pnWkpmUkHkrY4csBZ8YSWRPo8K0UwTHtHOPtICw==` (sha256 `7e11c226bd724247decf493244503a41cd667ed4c14237401d64a65eb5edd438`) as fetched on 2026-12-13. GitHub does not promise byte-stable archives, so the commit SHA is the identity
- Import order in git history: the `0.4.2` import, the `main` snapshot, then the layout and stock Pi port commits

## Differences from upstream

- Package layout follows nredd/pi-harness#860: `src/`, `tests/` (non-test files in `tests/fixtures/`), `changes/`; upstream build config, `bun.lock`, `biome.json`, postinstall script and CI workflows are dropped
- Imports `Type` from `typebox`, not `@earendil-works/pi-ai`, as stock Pi 1.10.0 requires
- Adds a local, transport-agnostic multi-writer append-only op journal (`journal/<writerId>.jsonl`), deterministic materializer with `.materialized.json` SHA-256 tracking and manual `$EDITOR` drift capture, provenance (`user`/`agent`/`inferred`), deterministic secret redaction and prompt-injection quarantine (`quarantine/`, `.hygiene.json`), bounded `memory_consolidate` with tombstone collision checks and trust-ceiling enforcement, and the `/memory` command
- `before_agent_start` writes `event.systemPromptOptions.sections.memory` (preserving sibling sections such as `subscription_usage` and Pi 1.10.0 section diffs) with an untrusted-data directive, falling back to `{ systemPrompt }` only when `systemPromptOptions.sections` is absent, and reads the prompt from the stock event union (`messageType: "user"` -> `prompt`, `"custom"` -> `message.content`)
- Exit summaries support `router/*` and `@<tier>` virtual models via `modelRegistry.streamSimple`, fail-open `router:rpc:admit` preflight, `router:outcome` emission, and `pi.appendUsage({ kind: "memory_exit_summary", ... })`, while physical models authenticate with `modelRegistry.getApiKeyAndHeaders`
- Vitest exercises memory operations in disposable directories on Node and Bun. The package tests need no provider credentials.
- Run `make -C packages/memory check` for the package tests and `make check-packages` for external consumers.

[![npm version](https://img.shields.io/npm/v/pi-memory?color=cb3837&logo=npm)](https://www.npmjs.com/package/pi-memory)
[![npm downloads](https://img.shields.io/npm/dm/pi-memory?color=cb3837&logo=npm)](https://www.npmjs.com/package/pi-memory)
[![license](https://img.shields.io/npm/l/pi-memory)](LICENSE)
[![omp status](https://omppackages.com/badge/pi-memory.svg)](https://omppackages.com/packages/pi-memory)

**The most popular memory extension for [pi](https://github.com/earendil-works/pi/)** — listed in the [official pi package directory](https://pi.dev/packages?name=pi-memory), with semantic search powered by [qmd](https://github.com/tobi/qmd).

Thanks to https://github.com/skyfallsin/pi-mem for inspiration.

Your coding agent forgets everything between sessions. pi-memory gives it a memory: durable facts and decisions, a running daily log, and a scratchpad of things to come back to — all as plain markdown files you can read, edit, and commit. With optional [qmd](https://github.com/tobi/qmd) it also gets keyword, semantic, and hybrid **search** across everything it has ever remembered.

## What it feels like

```text
# Session 1
you ▸ I always use pnpm in this repo, never npm. Remember that.
pi  ▸ Got it — saved to long-term memory.   (writes MEMORY.md)

# …days later, brand new session…
you ▸ add prettier as a dev dependency
pi  ▸ pnpm add -D prettier
      (recalled your package-manager preference from memory — no reminder needed)
```

Everything lives in `~/.pi/agent/memory/` as markdown, so you can also just `cat` it:

```bash
$ cat ~/.pi/agent/memory/MEMORY.md
<!-- 2026-06-07 10:12:03 [a1b2c3d4] -->
#preference [[package-manager]] Always use pnpm in this repo, never npm.
```

## Installation

```bash
# Install from npm (recommended)
pi install npm:pi-memory

# …or from a local checkout
pi install ./pi-memory
```

That's it — the seven core tools (`memory_write`, `memory_forget`, `memory_restore`,
`memory_consolidate`, `memory_read`, `scratchpad`, `memory_status`) and the `/memory`
command work immediately with no other setup. Search is opt-in below.

### Optional: enable search with qmd

`memory_search` (and selective injection) need [qmd](https://github.com/tobi/qmd). Either install method works:

```bash
npm install -g @tobilu/qmd                      # no Bun required
bun install -g https://github.com/tobi/qmd      # ensure ~/.bun/bin is on PATH
```

When qmd is present, the extension **automatically creates** the `pi-memory`
collection and path contexts on the next session start — no manual step. Run
`memory_status` any time to confirm qmd, the collection, and embeddings are ready.

Semantic/deep modes need vector embeddings; the extension keeps them current
automatically (`qmd embed` runs in the background at session start and after
writes). The very first embed downloads the embedding model, so semantic search
may take a minute to come online on a fresh install. To set the collection up
by hand:

```bash
qmd collection add ~/.pi/agent/memory --name pi-memory
qmd context add /daily "Daily append-only work logs organized by date" -c pi-memory
qmd context add / "Curated long-term memory: decisions, preferences, facts, lessons" -c pi-memory
qmd embed
```

Without qmd, the core tools still work fully -- only `memory_search` and selective injection require it. The install advisory appears on session start, but is not repeated on reload. Memory warnings use UI notifications when available and stderr in headless sessions.

## Tools

| Tool | Description |
|------|-------------|
| `memory_write` | Write to MEMORY.md (long-term) or daily log |
| `memory_forget` | Delete matching entries and create a durable recovery record |
| `memory_restore` | Restore a deletion, consolidation retirement or overwrite using its recovery ID |
| `memory_consolidate` | Retire superseded `MEMORY.md` entry IDs (obtained via `memory_read({ target: "long_term", includeIds: true })`, with recovery) and write merged curated entries with `maxEntries`/growth bounds, secret redaction, injection quarantine, tombstone collision checks, and provenance trust-ceiling enforcement |
| `memory_read` | Read any memory file (pass `includeIds: true` with `target: "long_term"` to include `[entryId: <id> | source=<source>]` headers) or list daily logs |
| `scratchpad` | Add/done/undo/clear/list checklist items |
| `memory_search` | Search across all memory files (requires qmd) |
| `memory_status` | Health check: files, journal/materializer state, hygiene & safety counters, qmd/collection/embeddings state, active config |

### `/memory` command

Inspection reports use the transient inspector when available or Pi's editor when the TUI inspector is unavailable; RPC keeps its notification fallback. Sync, promotion and refusal outcomes, usage errors, missing-qmd guidance and shutdown warnings remain visible because they report actions or require attention.

- `/memory` or `/memory status` — sync journals and show writer ID, local op count, peer journal count, skipped lines, and materializer state
- `/memory entries` — list active `MEMORY.md` entries with their `entryId`s and provenance `source`
- `/memory sync` — capture manual edits, replay all `journal/*.jsonl` files, and materialize changed markdown files
- `/memory consolidate` — list active `MEMORY.md` entry IDs ready to pass to `memory_consolidate`
- `/memory quarantine` — list suspicious writes held in `quarantine/`
- `/memory promote <id>` — CLI-only human approval: promote a quarantined entry into the journal with `source: "user"`
- `/memory refuse <id>` — CLI-only refusal: delete a quarantined entry and record its text as a collision tombstone in `.hygiene.json`

### memory_search modes

| Mode | Speed | Method | Best for |
|------|-------|--------|----------|
| `keyword` | ~30ms | BM25 | Specific terms, dates, names, #tags, [[links]] |
| `semantic` | ~2s | Vector search | Related concepts, different wording |
| `deep` | ~10s | Hybrid + reranking | When other modes miss |

If the first search doesn't find what you need, try rephrasing or switching modes.

## File layout

```
~/.pi/agent/memory/
  .writer-id             # Stable local writer UUID (mode 0600, never written to markdown)
  .materialized.json     # SHA-256 digests and block index of the last materialized files
  .hygiene.json          # Local safety counters and refused quarantine tombstones (mode 0600)
  MEMORY.md              # Materialized curated long-term memory
  SCRATCHPAD.md          # Materialized checklist of things to fix/remember
  daily/
    2026-02-15.md        # Materialized daily log
    2026-02-14.md
    ...
  journal/
    <writer-id>.jsonl    # Append-only immutable op journal (local + drop-in peer journals)
  quarantine/
    <quarantine-id>.json # Suspicious writes held for CLI /memory promote or /memory refuse (mode 0600)
  recovery/
    <recovery-id>.json   # Complete payload and restore state for memory_forget / memory_consolidate / overwrite
```

### Append-only op journal and deterministic materializer

Every mutation (`memory_write`, `memory_forget`, `memory_restore`, `scratchpad`, `memory_consolidate`, and exit summaries) appends an immutable JSONL operation to `journal/<writerId>.jsonl`. On `session_start` and before reads/writes, the materializer:

1. **First-run baseline import**: if existing `MEMORY.md`, `SCRATCHPAD.md`, or `daily/*.md` files exist with no `journal/*.jsonl` yet, imports all existing entries losslessly into the local journal.
2. **Manual `$EDITOR` drift capture**: compares on-disk markdown SHA-256 digests against `.materialized.json`; if edited outside pi, diffs against the last materialized blocks and appends synthetic local ops.
3. **Deterministic multi-journal replay**: reads all `journal/*.jsonl` files (safely skipping malformed or truncated lines and counting them for `memory_status`), sorts ops by `(ts, writerId, seq, opId)`, replays tombstones/restores/consolidations, and atomically writes markdown files only when bytes change (triggering background `qmd update` + `qmd embed` only on actual byte changes).

Any external sync mechanism can drop peer `<writerId>.jsonl` files into `journal/` without touching markdown files directly; the local materializer combines them conflict-free.

## How it works

### Context injection

Before every agent turn, the following are injected into the system prompt (in priority order):

1. **Open scratchpad items** (up to 2K chars, the oldest are left out first)
2. **Today's daily log** (up to 3K chars, tail)
3. **MEMORY.md** (up to 4K chars, middle-truncated)
4. **Yesterday's daily log** (up to 3K chars, tail — lowest priority, trimmed first)

Total injection is capped at 16K chars.

### KV cache-stable snapshot (default)

Local prefix-caching runtimes (llama.cpp, vLLM, MLX) invalidate from the first divergent token onward. If the injected memory block changes turn-to-turn, every subsequent user / assistant / tool token gets reprocessed — effectively the entire conversation history each turn.

To keep the prefix byte-stable, the extension snapshots the memory context at deliberate checkpoints and emits the same bytes for every turn in between. Snapshots refresh on:

- **`session_start`** — fresh snapshot per session. When a session is resumed, reloaded or forked, a block that changed since goes after the history
- **Compaction** — the snapshot refreshes once a compaction is done (one intentional cache boundary), with a journal sync before it, which also schedules a background `qmd update`. This block is what carries open scratchpad items and the end of today's log through it, within the caps under [Context injection](#context-injection). One that is cancelled or fails leaves the prompt as it was
- A compaction that an extension puts in at the end of a turn, as `session-kit` does at a model's limit, has no sync before it. Each session writes its own notes to the files right away, so this only concerns a journal that arrived from elsewhere: it reaches the files at the next sync, e.g. a session start or a memory tool call, and the block at the refresh after that
- Long-term writes and day rollovers do **not** re-render the block in `stable` mode. That would send a second copy of it for a fact that is already in tool-call history, and `memory_read` / `memory_search` reach the files directly.
- **Deletions and restores** intentionally refresh the snapshot. These are rare, authority-changing operations: forgotten content must disappear from the prompt immediately, and pi does not copy deleted content into a persisted correction message merely to preserve the cache.
- A compaction, deletion, restore or consolidation puts the new block in the place of the old one, at the head of the prompt. The provider then can't reuse its cache for the history, which a compaction rewrites anyway. Every other change goes after the history, as Pi sends it, so the cache stays valid and the model gets both copies until the next compaction. Two rare cases replace the old block too: the block is back to the last one Pi recorded, for which Pi sends no update, and a session whose last compaction has no block recorded, e.g. from an older version of this package. This needs Pi 0.87 (`context_with_system`), 0.86 always sends both.
- The session file keeps every version of the block. Each session holds its own; a deletion, restore or consolidation by another session sharing the loaded extension reaches it on its next run. A session resumed after a deletion elsewhere still sends its old block until its next compaction or deletion.
- Set `PI_MEMORY_SNAPSHOT=refresh` for the old behaviour (refresh on long-term write and day rollover, with a `Snapshot <reason> at <hh:mm:ss>` caveat line). Each re-render adds a copy of the block to the prompt, until the next compaction.

`memory_write` with `target: daily` and `scratchpad` writes never refresh the snapshot, not in `refresh` mode either. They're high-frequency and the write content is already echoed via tool-call args. The model can always call `memory_read` / `memory_search` for the authoritative latest state.

In `stable` and `refresh` modes the loaded memory block is saved in the session file. `memory_forget` does not rewrite earlier session files, so a forgotten note stays in them.

Set `PI_MEMORY_SNAPSHOT=per-turn` to opt out and restore the old per-turn rebuild behavior, including automatic per-prompt qmd search injection.

#### Where the `per-turn` block goes

In `per-turn` mode the block is request-only, not written to the session file. On a fresh user/custom trigger with clean history, the adapter payload contains one current block before that trigger, including across tool-loop requests. A direct `agent.continue()` after a completed run and without a new trigger has no prepared block. Tool-call/result pairs are never split, and the block stays fixed within a tool loop. On the next turn, the cached prefix breaks at the previous block's position and the previous turn is reprocessed; this is still cheaper than rewriting the system head.

The adapter sends the block as a user-role message before the trigger, but providers may combine consecutive user messages: Anthropic documents such coalescing, so this does not guarantee a separate server-side turn. The delimiters label historical notes as untrusted and not authorization; they do not enforce a security boundary. Other extensions' `context` handlers run in registration order and see the block when registered after memory.

**Mode-switch limitation:** resuming a session started in `stable` or `refresh` mode with `per-turn` can retain the old persisted system snapshot alongside the fresh request-only block. Start a new session to avoid carrying that snapshot forward. `stable` and `refresh` behavior is unchanged.

### Selective injection (opt-in via `per-turn` mode)

When `PI_MEMORY_SNAPSHOT=per-turn` is set and qmd is available, the extension automatically searches memory using the user's prompt before each turn. The top 3 keyword results are injected alongside the standard context. This surfaces relevant past decisions without an explicit `memory_search` call, at the cost of busting the KV cache every turn (the search is prompt-dependent and cannot be cached).

The search has a 3-second timeout and fails silently. In the default `stable` mode, the model gets the same capability by calling `memory_search` on demand.

### Tags and links

Use `#tags` and `[[wiki-links]]` in memory content to improve searchability:

```markdown
#decision [[database-choice]] Chose PostgreSQL for all backend services.
#preference [[editor]] User prefers Neovim with LazyVim config.
#lesson [[api-versioning]] URL prefix versioning (/v1/) avoids CDN cache issues.
```

These are content conventions, not enforced metadata. qmd's full-text indexing makes them searchable for free.

### Other behavior

- **Persistence**: Memory files are plain markdown on disk — readable, editable, and git-friendly.
- **Recoverable deletion**: `memory_forget` stores complete deleted entries under `recovery/` before changing memory and returns a recovery ID that `memory_restore` can use. Recovery JSON is outside qmd's `**/*.md` index.
- **Short write results**: `memory_write` returns a confirmation without existing content, so earlier notes aren't resent with every later request. Scratchpad tools return size-capped previews.
- **Recoverable overwrite**: `memory_write` with `mode: overwrite` saves the replaced `MEMORY.md` entries under `recovery/` before changing memory and returns the replaced count and a recovery ID for `memory_restore`. Restoring keeps the new content and appends the old entries that are no longer there as whole paragraphs.
- **qmd auto-setup**: On first session start with qmd available, the extension creates the collection and path contexts automatically.
- **qmd re-indexing**: After every write, a debounced `qmd update` runs in the background (fire-and-forget, non-blocking) unless disabled via `PI_MEMORY_QMD_UPDATE`.
- **qmd embeddings**: Vector embeddings for semantic/deep search are kept current automatically — `qmd embed` (incremental) runs in the background after each re-index and as a catch-up at session start. Disabled along with re-indexing via `PI_MEMORY_QMD_UPDATE`.
- **Graceful degradation**: If qmd is not installed, core tools work fine. `memory_search` returns install instructions.

### Configuration

| Variable | Values | Default | Description |
|----------|--------|---------|-------------|
| `PI_MEMORY_DIR` | path | `~/.pi/agent/memory` | Override the memory storage directory |
| `PI_MEMORY_SNAPSHOT` | `stable`, `refresh`, `per-turn` | `stable` | `stable` snapshots at session start and re-renders only on compactions, deletions, restores and consolidations; `refresh` also re-renders on long-term writes and day rollover; `per-turn` rebuilds every turn (legacy behavior) |
| `PI_MEMORY_QMD_UPDATE` | `background`, `manual`, `off` | `background` | Controls automatic `qmd update` + `qmd embed` after writes |
| `PI_MEMORY_QMD_SEARCH_TIMEOUT_MS` | positive integer (milliseconds) | `60000` | Sets the timeout for explicit `memory_search` qmd queries |
| `PI_MEMORY_EMBED_PROBE_TIMEOUT_MS` | positive integer (milliseconds) | `15000` | Sets the timeout for the `memory_status` embeddings readiness probe. Raise it on slower machines if the probe reports `unknown` |
| `PI_MEMORY_NO_SEARCH` | `1` | unset | Disable selective injection in `per-turn` mode (no effect in `stable` mode) |
| `PI_MEMORY_SUMMARIZE_TRANSITIONS` | `1`, `true`, `yes`, `on` | unset | Also write exit summaries during lifecycle transitions (`/reload`, `/new`, `/resume`, `/fork`). By default these transitions skip summaries for speed. |
| `PI_MEMORY_EXIT_SUMMARY` | `0`, `off`, `false`, `no` to disable | unset (enabled) | Disable the exit summary on real quit (Ctrl+D, `/quit`, session end). Quitting then does no LLM call and no `qmd update`, so it is instant; explicit `memory_write` during sessions is unaffected. |
| `PI_MEMORY_EXIT_SUMMARY_MODEL` | `provider/model-id` or `@<tier>` | unset (session model) | Model used to write the exit summary, e.g. a cheaper/faster one or `@fast` (`router/fast` virtual model). Unresolvable specs fall back to the session model with a warning. |
| `PI_MEMORY_EXIT_SUMMARY_REASONING_EFFORT` | `minimal`/`low`/`medium`/`high`/`xhigh`/`max`/`none`/`off` | `low` | Reasoning effort for the exit-summary LLM call. Some providers reject certain values (e.g. Baseten GLM-5.2 only accepts `high`/`max`/`none` and returns HTTP 400 for `low`, silently breaking exit summaries). Set this to a value your `PI_MEMORY_EXIT_SUMMARY_MODEL` accepts. Use `off` to omit the parameter and let the provider apply its own default. |
| `PI_MEMORY_EXIT_SUMMARY_TIMEOUT_MS` | positive integer (milliseconds) | `10000` | Self-imposed timeout for exit-summary generation on quit. Pi awaits shutdown handlers with no timeout, so a hanging provider would otherwise block quitting indefinitely. On expiry nothing is persisted. |

## Troubleshooting

Run the `memory_status` tool first — it reports most of these at a glance.

| Symptom | Cause | Fix |
|---------|-------|-----|
| `memory_search` says qmd is required | qmd not installed or not on `PATH` | Install qmd (`npm install -g @tobilu/qmd`); if installed via Bun, ensure `~/.bun/bin` is on `PATH` |
| Search returns nothing for terms you know exist | Index is stale | A background `qmd update` runs after writes; if disabled (`PI_MEMORY_QMD_UPDATE=off`), run `qmd update` manually |
| “need embeddings” on semantic/deep search | Vectors not built yet | Embedding starts automatically in the background — retry shortly. If `PI_MEMORY_QMD_UPDATE` is `manual`/`off`, run `qmd embed` yourself |
| Collection `pi-memory` missing | Auto-setup didn't run (qmd installed mid-session) | Run any `memory_search` (auto-creates it) or `qmd collection add ~/.pi/agent/memory --name pi-memory` |
| qmd works in the shell but not from pi on Windows | Broken `.cmd`/`.ps1` shims | The extension bypasses them by invoking qmd's JS entry with `node`; make sure the npm global `node_modules` dir is on `PATH` |
| Memory isn't being injected after a write | In `stable` mode a write deliberately does not re-render the snapshot | The write is visible in tool-call history; use `memory_read` / `memory_search` for the current state, or set `PI_MEMORY_SNAPSHOT=refresh` (adds a copy of the block per long-term write, other writes never refresh it) |

## Development

The extension entry is `src/index.ts`. Run `make install` at the repository root, then `make -C packages/memory check`.
The suite exercises the stock session in temporary homes on Node and Bun. Use `make check-integration` to test coexistence with other extensions.

## Publishing

Follow the monorepo [release procedure](../../docs/releases.md) for `@nredd/pi-memory`.
## Changelog

See [CHANGELOG.md](./CHANGELOG.md).
