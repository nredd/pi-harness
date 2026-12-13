# Release tools

The `pi-harness-release` uv project owns the installer, verified release transport, runtime
locks, stack schemas, promotion and publication checks. Product modules live in `pi_release/`;
`stacks/` holds declared stacks and runtime locks. It never imports test harness internals.

Install a reviewed source commit:

```sh
uvx --from 'git+https://github.com/nredd/pi-harness@<sha>#subdirectory=release' pi-stack-install --help
```

Old SHA-pinned `#subdirectory=integration` URLs continue to resolve their original trees.
The move changes no published stack, package version, schema, canonical digest or provenance
identity. Promotion remains in `.github/workflows/promote-stack.yml` on `main`, on hosted
runners; tags remain `stack/<source_sha>` and snapshots remain `stack-snapshot.json`.

Run `uv sync --locked --project release` to install the product project. Root
`make check-integration` executes all existing unit tests in `tests/integration/tests/`,
measuring `harness` and `pi_release` independently at 100% line and branch coverage. Scenarios,
providers, probes, goldens and historical baselines stay under `tests/integration/`.

See the [scripts gate](../README.md#development) for native-lint smoke test prerequisites.

## Reviewed upstream inputs

`upstream/pi-1.9.0.json` records reviewed upstream identities. Validate it with
`ReviewedPin.model_validate_json` before passing it to the callable checks in
`pi_release.upstream_inputs`. They select release assets by release and asset identity, compare the
install pair's bytes with the reviewed pin, and authenticate the npm tarball with a trusted
`gh attestation verify` executable before checking its verified statement. Byte equality alone
is not producer verification. Callers must supply trusted local inputs and protect the artifacts,
install pair, bundle, `gh` executable, release metadata, and reviewed pin from concurrent writes
during verification and until subsequent use of checked inputs; the checks do not provide that
isolation. The npm artifact, bundle, and trusted `gh` paths must be absolute. These checks do not
fetch, install, or execute upstream inputs, and are not yet wired into release selection or an
automated gate. `gh` stderr is intentionally captured separately from stdout as a narrow subprocess
convention exception: stdout is machine-readable JSON and diagnostics must not contaminate it.
Do not log the unsanitized diagnostics.

`pi_release.upstream_plan.verify_core_inventory` is an experimental, nonshipping check of a
reviewed install pair and local archive inventory. It authenticates the supplied coding-agent
archive using the same verifier, binds its reviewed SHA-512 to the lock, and checks every other
non-bundled archive against integrity in the reviewed lock or a separately reviewed sibling identity
and verified attestation. Missing identities, bundles or archives fail closed; local bytes and
registry metadata are not sources of trust. It preserves
lock entries and dependency and override data, and applies `NpmGraph` structural checks. See the
[`verify_core_inventory` docstring](pi_release/upstream_plan.py) for graph validation limits
and concurrent-input protection. Native semantic replay is a later gate. This check does not resolve,
install, assemble, or execute packages. All archive paths are resolved to regular files and checked
with bounded reads before `gh` runs; the coding-agent archive path must be absolute. The trusted `gh`
verifier may require network access for trust metadata. The real upstream lock lacks sibling integrity; `upstream/pi-1.9.0.json` records separately reviewed
sibling subjects and digests. Its real graph is admitted only through the reviewed alias records described below.

`verify_reviewed_sibling` independently authenticates one reviewed sibling against the reviewed
install pair and its own npm subject. If the lock supplies SRI, it must match the reviewed sibling's
SHA-512 digest before attestation verification. This check does not inspect archive paths or admit
an archive for replay.

The nonshipping inventory rejects duplicate archive member identities after POSIX path normalization,
including redundant separators and `.` components. Shipping runtime validation retains its original
raw-name duplicate check for compatibility with pinned fork archives. `stage_core_inventory` can replay
a verified inventory with native npm offline and audit its installed bytes; it does not switch a live
install or qualify a platform. The caller must protect inputs and staging paths from concurrent writes.
The internal `switch(..., after_switch_step=...)` callback identifies `package:<tree>` and `state`
after their journaled replacements; fixture processes may terminate there and call `rollback` on restart. This is
not a CLI option or a guarantee of recovery after power loss.

`upstream/pi-1.9.0.json` `aliases` records the only normalized duplicates admitted: one record per lock
key, bound to the archive's original SRI, naming the exact two raw member names and the SHA-512 of their
shared content. Admission requires the record's SRI to equal the locked SRI, each named member to be a
plain regular file (`REGTYPE`, no PAX records, no link name) with that digest, and no other duplicate in
the archive. A raw-name repeat, a third copy, a link, directory or device, differing bytes, an unlocked
key, or a record the archive does not exhibit (stale) is rejected. The original SRI fixes every archive
byte, so header and metadata equality is review-time evidence for these two reviewed archives only: raw
ustar headers parsed from the SRI-verified originals differ only in the name and checksum fields. No claim
is made for any future record without its own review. Archive bytes are never rewritten, and URL, SRI and
attestation ordering is unchanged. `stage_core_inventory` rechecks the same strict rule, rebinds the
records and requires the complete archive inventory right before native npm. `CoreInventory` is
caller-trusted: only `verify_core_inventory` produces a verified value. The shipping baseline path keeps its
non-strict raw-name rule and no records. SRI hashing, archive validation and npm each reopen the archive
path, so there is no same-byte proof between them; the caller must keep archive paths protected from
concurrent writes. Strict admission compares POSIX paths, not case-folded ones, so a case-insensitive
volume collision is not rejected before npm; the installed-byte audit is the only backstop. Real stock
replay is validated only on a disposable hosted runner; nothing here executes stock npm locally.

The private `_transact_stock` binds an independently trusted `StackPin` to the exact source,
installer, reviewed-pin, ordered declarations and all-platform graph bytes. It audits a current
installation before replay; a write requires consent before staging, rechecks protected inputs and
replacement targets, then journals core, packages, settings, link and stock state using a
`stock-<snapshot SHA-256>` core path. Agent archives use strict admission without core alias
exceptions. The caller must authenticate inputs, hold the installer lock, protect files and staging
from concurrent writes, and provide an isolated post-check; directory anchors alone do not protect
file contents. This is not connected to a public installer or promotion. The repeat audit does not
yet prove the launcher is executable or supplied by the selected coding agent, and the core archive's
installed manifest name and version are not independently checked. Synthetic recovery tests do not
qualify real stock platform execution.

`capture_predecessor` preserves the existing consumer pin, exact snapshot bytes, all-platform graph
bytes and their graph digest, rejecting mixed source or stack identities. `stage_predecessor` replays
both selected graphs offline into private core and agent trees for the existing journaled switch;
it rejects noncanonical fork release URLs in both graphs first, then rejects nonregular archives
in either inventory before hashing or replay. Replay uses the same absolute paths as verification.
Snapshot-pinned assets must match their SHA-256, and the agent lock must match the snapshot's
owned-package versions and SRI before either graph is replayed. Staging reuses
installed-byte audits. The caller must
independently authenticate the snapshot and graph, retain all selected archives, protect the inputs
and staging paths, and hold the installer lock and anchors. These internal nonshipping interfaces
never change the pin, resolve packages or authorize a live switch. Fixture transactions use synthetic
snapshot content and do not require or establish promotion evidence.

## Stack settings contract

`pi-stack show --pin <path>` reads the verified cached snapshot and prints JSON. In addition to
its identity, sources, pins and owned packages, `settings` contains the stack settings,
`disabled_extensions` maps excluded sources to their reasons, and `declarations` contains the
ordered `packages` entries, including `extensions: []` for disabled sources. `package_agents`
is `false` when the stack's filtered sources require the installer's default policy; it is
omitted when that policy makes no change. The consumer owns the final `packageAgents` value and
may instead use an explicit allowlist naming only the preset, such as `["pi-preset"]`.
`show` reports the snapshot policy, not the consumer's effective configuration.

`pi-stack` and `pi-stack-install --packages-only` (#1514) never write `settings.json` or
`subagents.json`; the full installer manages them.

## Dev mode

Dev mode SKIPS ATTESTATION and every release gate. It is for local developer machines only,
never release evidence, and nothing it produces satisfies a pinned verification. It is always
explicit: `pi-stack show --stack` and `pi-doctor --stack` take a dev stack file,
`pi-stack-install --packages-only --dev-bundle` takes a bundle directory; none is inferred from a pin.

Run each tool from the bundle's own `release/` copy (#1583):

```sh
uv run --locked --project <bundle>/release pi-stack show --stack <bundle>/release/stacks/personal.json
uv run --locked --project <bundle>/release pi-stack-install --packages-only --dev-bundle <bundle>
uv run --locked --project <bundle>/release pi-doctor --dev-bundle
```

Callers of `pi-doctor` must pass `--dev-bundle` in dev mode (`pi-stack show` uses `--stack FILE` instead); dotfiles integration is tracked in nredd/dotfiles#271.

- `pi-stack show --stack FILE` prints the pinned `show` JSON shape plus `"mode": "dev"`.
  `source_sha` is `null` (read the built commit from the bundle manifest `source.sha`),
  `snapshot_sha256` is the canonical stack digest (`stack_digest`) and `owned_packages` is
  empty. `FILE` must be a regular file, not a symlink, holding a valid shippable `personal`
  stack. `--stack` and `--pin` are mutually exclusive
- `pi-doctor --stack FILE` (DEV ONLY, UNATTESTED) is mutually exclusive with `--pin`. It validates
  `FILE` like `pi-stack show --stack`; an invalid file produces a `dev-stack` failure and skips
  `managed-settings`. With a valid stack the `managed-settings` row compares each managed `settings`
  key using the installer's deep-merge rules: extra object keys are allowed, arrays must match in
  order, and JSON booleans are distinct from numbers at every depth. It requires exactly one
  installed entry per managed package identity; extra settings keys and unrelated packages are not
  drift. npm declarations must match exactly, including version and filters.
  A local source matches an owned package by identity, not version, only if it has the shape
  `<bundle>/node_modules/@nredd/<package>` and passes the [path allowlist](#stack-cache-and-doctor) below.
  The bundle prefix may be absolute or agent-relative (with or without one leading `./`); spellings
  with `:`, `~`, dot or empty components, or trailing `/` are not recognized. A rejected path cannot
  satisfy a declaration: if no entry matches, the row reports the managed identity as missing,
  without echoing the path. For a filtered local source, the comparison maps explicit extension
  selectors in the declaration through that package's `filter_mapping` in the bundle's
  `manifest.json`, as described in [Development bundles](#development-bundles). Without a usable
  mapping it compares the original filters; empty arrays and other resource filters are unchanged.
  The row reports drift by managed key or identity, not by installed value. It skips without
  `--stack`. The independent `--dev-bundle` flag can be used with `--stack`: it opts the other doctor
  checks into local bundle handling and does not change the managed-settings comparison.
  `--stack` alone does not opt those checks into local bundle handling. Dotfiles delegation is
  tracked separately in nredd/dotfiles#266.
- `pi-stack-install --packages-only --dev-bundle DIR` takes no stack SHA. `DIR` must be a real
  directory. The stack is `DIR/release/stacks/personal.json`, checked against the manifest
  `stack_sha256`. Each owned (`@nredd/`) stack source installs from its bundle tarball at the
  tarball's version, checked against the manifest `integrity`; every owned bundle tarball also
  overrides owned dependencies. Third-party sources install from the public npm registry at
  their exact stack versions, scripts disabled, with private npm config: this is NOT the
  promoted runtime graph. npm's lock must record each owned tarball's SHA-512. Core, links and
  settings are never touched, as in `--packages-only`. `installed.json` records mode
  `dev-packages-only`, so a later pinned run plans a mode switch instead of trusting it

## Advisory npm audit

`pi-stack audit [--agent-dir DIR]` checks the installed agent npm lock without repairing or
modifying the prefix. It exits 0 when clean, 1 for moderate or higher findings, 3 when the
audit cannot run, and 2 for invalid usage. Remediate findings by refreshing the runtime lock
in this repository and promoting a new stack, never by running a local `npm audit fix`: local
repairs change the attested runtime bytes.

## Enterprise manifest

`pi_release.enterprise_local` (`load(agent_dir)`, `validate(path)`, one typed `EnterpriseLocalError` with a fixed reason and never manifest contents) is the reference validator for the machine-local `enterprise.local.json`. The format is documented once in [`packages/subagents/README.md`](../packages/subagents/README.md#enterpriselocaljson-format). The shared conformance corpus lives in `tests/lib/tests/fixtures/enterprise-local/` (`cases.json` maps case -> file kind -> mode bits -> verdict; contents that must not be committed raw, such as invalid UTF-8 or a BOM, are `bytes_hex` and written at test time) and is run by `tests/integration/tests/test_enterprise_local.py`, `packages/subagents/tests/enterprise-local-conformance.test.ts` and `packages/session-kit/tests/titles/enterprise-local-conformance.test.ts`. The TypeScript tests share one loader and layout helper, `@nredd/pi-test-lib/enterprise-corpus`. Both CLI surfaces use this validator.

## Development bundles

From an initialized checkout with `make install-owned` completed:

```sh
uv run --locked --project release pi-dev-bundle --root . --output ../dev-bundle
node ../dev-bundle/core/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js --version
```

The destination must not exist and must be outside the source checkout. The command builds
all owned packages, including the computer-use `make bridge` target (both macOS architectures;
explicit no-op elsewhere). Core must be clean and match the `forks/pi` Gitlink. Like `Fork release`,
it installs core dependencies with scripts disabled, restores model data from the matching
published `pi-ai` version, runs `build:offline`, and packs coding-agent, tui, agent and ai.
The release-only daemon build and isolated core test suite are deliberately not run: the daemon
is not shipped in these four tarballs. It does not run the release gate, attest, publish, tag,
pin or activate anything. Package scripts
execute trusted checkout code. This is development output, never release evidence.

`manifest.json` is written only after every build, tarball audit and core runtime installation
succeeds; failures discard staging output. Its contract is:

- `schema_version`: `1`, plus required per-package `version` and `sha256` (an additive change).
  Manifests whose package records lack them are refused with a "rebuild with `pi-dev-bundle`"
  error, checked before model validation. The dotfiles consumer reads `schema_version` 1 and
  only `tarball` and `core_bin`, so it ignores the additive fields. Fixtures must write the new fields
- `source_sha` and `core_sha`: checkout HEAD and verified core Gitlink commit
- `source.sha`: the built harness commit, full 40-hex SHA
- `stack_sha256`: canonical digest (`stack_digest`) of `release/stacks/personal.json`
- `packages`: package-name keyed object, including all `@nredd/` packages and the four core packages
- Each package has `tarball` (bundle-relative), `extensions` (normalized package-relative
  `pi.extensions` entries read from the actual tarball), and `filter_mapping` (legacy selector
  -> current extension path). Every extension must be a packed regular file or a directory
  with a packed `index.ts`; absent, unsafe and malformed entries fail closed. Each package also
  has `prebuilt_sha256`: on macOS build hosts, the computer-use tarball must contain both the
  arm64 and x64 bridges as readable regular files, and the mapping records their package-relative
  paths and SHA-256 hashes. This prevents postinstall from falling back to a release helper.
  On other hosts the bridge build is a no-op and the mapping is empty. Other packages always
  have an empty mapping. Prebuilt apps that would shadow the built helper are rejected on every host
- The preset maps `extensions/expanded-footer.ts` -> `src/index.ts`. Consumers map only explicit
  extension selectors through this table; retain empty arrays and all other resource filters.
  Never replace a filtered source with an unrestricted package string
- `core_bin`: bundle-relative runnable CLI; invoke with Node. The `core/` runtime installs the
  four local tarballs using matching overrides, so their registry versions cannot replace them
- Each package also has `version` (the packed `package.json` version), `integrity` (the npm
  SHA-512 SRI of its tarball bytes) and `sha256` (hex SHA-256 of the same bytes)
- `release/`: a copy of the checkout's `release/` project (including `stacks/personal.json` and
  `stacks/runtime-locks.json`, without `.venv` or caches), since the build clone is deleted.
  Dev consumers run its tools; see [Dev mode](#dev-mode)

### What exit 0 guarantees

`pi-dev-bundle` runs `verify_bundle` on its staging directory before publishing, so a failed
check exits 1 and leaves no output directory or manifest. After exit 0 a consumer may assume:

- Every manifest path (`tarball`, `core_bin`, the stack copy) is relative, a regular file and
  resolves inside `--output`. No symlink in the output points outside it
- Every tarball is non-empty, its `integrity` and `sha256` match its bytes, and its packed
  `name` and `version` match the manifest key and `version`
- `stack_sha256` matches the bundled `release/stacks/personal.json`, and `source.sha` equals
  `source_sha`, the built checkout HEAD. `core_sha` equals the core Gitlink HEAD
- `core_bin` is never `core/pi` (the consumer's launcher path), `core/node_modules/.bin/pi` exists
  (npm creates it from the installed coding-agent), and `node <core_bin> --version` prints the
  packed coding-agent `version`

A consumer therefore needs only: run, check exit status, read `manifest.json`, compare each
package's `sha256` to its tarball right before install, install. To repeat the checks on an existing
(for example cached) bundle, run `pi-dev-bundle verify DIR`; add `--root CHECKOUT` to also
require `source_sha` and `core_sha` to match that checkout's HEADs. Both are development
evidence, never release attestation. If a packed `package.json` is missing, its link cannot be
resolved, its tar member lookup or read fails, or it cannot be decoded as a JSON object, `verify`
exits 1 with a fixed refusal, without a traceback or local path. An archive that is not readable gzip
(`npm pack` output), such as one compressed with another format, or that fails to decompress or ends early
while opening or reading receives the same refusal.

Dirty trees: path builds stay clean-only. There is no `--allow-dirty` snapshot mode, because
`source_sha` and `core_sha` would no longer identify the built bytes.

Consumers own checkout/ref acquisition, installing selected tarballs and atomic activation or
rollback. Resolve paths relative to the manifest, not package source layout. Activation integration
is a separate consumer follow-up; this command does not read or write settings or active state.

## Stack cache and doctor

Additional product CLIs absorb harness logic previously duplicated in downstream dotfiles:

`pi-stack overlay {settings,models,subagents} [--agent-dir DIR | --manifest PATH]` prints the validated
section as JSON, `{}` when the default manifest or section is absent, and exits 1 with a fixed message
if invalid. `--manifest` selects an explicit path (including a parked manifest), which must exist and
be a regular, owner-only file, not a symlink. It is mutually exclusive with `--agent-dir`.
`pi-doctor` reports an `enterprise-manifest` row: pass if valid, skip if absent, fail if invalid.
By default both use `<agentDir>/enterprise.local.json`; `--agent-dir` overrides
`PI_CODING_AGENT_DIR`, which overrides `~/.pi/agent`. Doctor `--overlay FILE` accepts a validated
owner-only versioned manifest at the explicit path, not a bare subagents object. Invalid and
world-readable files fail closed.

- `pi-stack show|sync|repin|pin --pin <file>`: verify, cache (under `$PI_STACK_CACHE` or
  `${XDG_CACHE_HOME:-~/.cache}/pi-stack`), inspect and repin against attested `stack/<sha>`
  snapshots using `pi_release.promotion` and `pi_release.release`
- `pi-doctor [--agent-dir DIR] [--pin FILE | [--stack FILE] [--dev-bundle]] [--schema FILE] [--overlay FILE] [--json] [--strict]`:
  read-only checks for settings schema keys, owned npm package SHA-512 integrity against the
  cached promoted snapshot (any `packages` source mentioning `nredd`, in any spelling or case, is
  treated as owned and must be an exact semver npm pin (no range, tag or wildcard). With `--dev-bundle`
  and no `--pin`, local bundle paths are also allowed: the selected package must have the layout
  `<bundle>/node_modules/@nredd/<package>` and remain within the bundle. Its installed name and exact
  version must match the `package/package.json` inside its bundle tarball; the lockfile entry must match
  that version, and the manifest record's version, SHA-512 integrity and SHA-256 digest must also match. Bundle metadata and installed
  and packed package JSON are limited to 1 MiB each, must be UTF-8 JSON objects, and reject nonstandard
  constants and duplicate keys. Archive and metadata failures detected by these checks produce an `owned-integrity`
  failure without suppressing other rows. The doctor checks the first gzip header's magic, method and
  reserved flags, member extents, the gzip trailer and tar terminator, and caps compressed input at
  64 MiB, decoded input at 256 MiB, and archive entries yielded by `tarfile` at 100,000 (extended-header metadata is bounded by the decoded-size cap). Dev paths are unattested and
  return `warn`, not verified integrity. Trust model: the doctor validates a local dev bundle owned by
  the same user; dev-package validation by `owned-integrity` reads each member through one held root
  descriptor with no-follow semantics. The independent `tier-runtime` check reads its configured
  subagents manifest by path and follows symlinks, under the same-user trust model.
  The root directory itself is validated by path; a swap of the root (or an ancestor) between validation
  and open is out of scope, since anyone able to do that can already rewrite the bundle and its
  self-referential manifest, so the result is point-in-time and at best `warn (unattested)`;
  exact npm pins may coexist, but are not integrity-verified without a snapshot. A supplied `--pin`
  always rejects local owned paths, and combining `--pin` with `--dev-bundle` is a usage error (exit 2).
  Before probing a local bundle path or a `tier-runtime` local candidate, or using an explicit agent
  directory, the doctor checks its spelling against a conservative allowlist
  (`pi_release.local_source.normalize_local_source`): an absolute POSIX path or a relative path
  with at most one leading `./`. Relative package sources resolve against the agent directory; relative
  `--agent-dir` and `PI_CODING_AGENT_DIR` overrides resolve against the process working directory. Every component `[A-Za-z0-9._@+-]+` (no whitespace of any kind, including
  U+FEFF and NBSP, no control or non-ASCII characters, backslash, `:`, `%`, `$` or `~`), and no `.`, `..`
  or empty component or trailing slash. Bare `./`, `.`, and empty paths are rejected. Pi trims with
  JavaScript `trim()` and collapses `..` lexically
  while the doctor reads the filesystem, so anything else fails closed: an ambiguous bundle source `fail`s
  with a fixed reason that never echoes the path, an ambiguous `tier-runtime` candidate is ignored, and an
  ambiguous `--agent-dir` or `PI_CODING_AGENT_DIR` exits 1 with a fixed message. The default agent
  directory also rejects an empty or relative `HOME`, or one containing a `..` component.
  Invalid owned sources checked by `owned-integrity` `fail`, with or without `--strict` and even without
  `--pin`; `tier-runtime` skips rejected local candidates and can pass on a later valid candidate. Only the snapshot-evidence and
  installed-integrity comparison needs `--pin`; a missing `packages` key counts as no packages),
  `@nredd/pi-subscription-router` startup ordering and profile config,
  `@nredd/pi-subagents` model-tier bindings, and `tier-runtime`: when effective `agentModels`
  reference a tier, the selected npm or local subagents package manifest must be strict UTF-8 JSON
  and resolve to a regular file no larger than `MANIFEST_MAX_BYTES` (1 MiB) in the `0.22.0-nredd`
  release line at revision 10 or later. Relative local paths resolve against the agent directory,
  and must satisfy the allowlist above. Agent frontmatter alone does not trigger `tier-runtime`, and
  malformed `modelTiers` are reported by `model-tiers` independently. By default a check without its input
  (`--schema`, `--pin`, `subagents.json`) is `skip`. `--strict` guarantees only this: each of
  `settings-keys`, `owned-integrity` and `model-tiers` verified at least one item (a settings
  key, an owned package integrity, a tier of an existing `subagents.json`); a skip or a
  zero-verification result (no schema, pin, npm lockfile, owned selection, integrity evidence,
  `subagents.json` or tier) is a `fail`. Combine `--dev-bundle --strict` to use the same policy
  for a dev render: only the `owned-integrity` warning for successfully validated unattested dev
  packages is exempt and stays `warn` with `verified: 0`. Setting `--dev-bundle` without selecting
  a validated owned dev package does not satisfy strict integrity. The CLI exits `0` if no check
  fails and `1` if any check fails. `tier-runtime` must verify a runtime when an effective
  agent model references a tier; otherwise its skip is legal. Embedded NUL paths and
  oversized JSON integers fail the affected check instead of producing the unexpected-error exit.
  `memory-pins` runs only when both `pi-memory` and `pi-deferred-context-engine` are selected:
  it checks the active deferred-tools config for session promotion, all five memory pins and no
  matching blocks. File overrides are used as written. For `PI_CONFIG_DIR` and `OMP_CONFIG_DIR`,
  it joins paths lexically like the engine before looking for the nested config, then the flat
  config. It does not fall back if the nested entry exists but cannot be read. The
  `PI_CODING_AGENT_DIR` join is also lexical. Nonlocal or malformed file URLs and ambiguous raw
  whitespace, backslashes, repeated separators, or dot segments fail closed rather than selecting
  a different path from Node. Deferred-tool JSON rejects nonstandard numeric constants,
  as the engine does. Without an override it reads the agent directory. Its skip remains legal under `--strict`.
  `router-startup` stays conditional. An explicit `--overlay` that is absent or invalid always
  fails. Dangling configured file links fail rather than being treated as absent, and settings
  and agent files must be regular files so a FIFO cannot block doctor. Doctor maps
  filesystem and file-URL failures to `filesystem or URL unavailable` in text
  and JSON, without echoing input paths or raw exception text. `pi-stack` diagnostics and `pi-doctor` stack-pin
  failures never echo fetched snapshot, pin or stdin content. Unexpected errors print one fixed
  message and exit `1`. Doctor results do list unknown settings keys, model tier, router profile
  and package names taken from the local configuration being checked.

  Doctor rows are `enterprise-manifest`, `settings-keys`, `owned-integrity`, `router-startup`,
  `model-tiers`, `tier-runtime`, `memory-pins`, `stack-shape`, `managed-settings` and `retired-sources`. With `--pin`,
  `stack-shape` compares filtered declarations to the verified snapshot and accepts the effective
  `packageAgents` set to `false` or an allowlist naming only the snapshot preset. An enterprise
  overlay takes precedence; preset short names, full npm names and source strings match without
  regard to case or surrounding whitespace. A bare string is treated as one allowlist entry.
  It does not compare snapshot
  settings: consumers may intentionally override them. `retired-sources` rejects retired package
  identities even without a pin.

  Dotfiles retains machine and personal checks: `brew-pin`, `scratch-routing`, `chezmoi-diff`,
  `trusted-roots`, `plan-prefixes`, `deferred-pins`, `managed-settings`, `workflow-keyword`,
  `subagent-models`, `quiet-startup`, and the personal `retired-settings` checks.

`pi_release.stock_snapshot.StockSnapshot` is the stock sibling of the promoted `StackSnapshot`: a
distinct `schema_version` 2 document with no fork core identity. It declares the exact ordered npm
`sources` (an omitted filter inherits, `[]` disables), `settings`, `disabled_extensions`, owned
package integrity, the installer commit, the reviewed upstream pin digest and every platform's
core and agent graph digest. `stack_sha256` is the digest of the canonical ordered selection, so
declarations and the package-agent policy derive from one digest-covered selection. `pi-stack show`, `sync`,
`repin` and `record_pin` dispatch on an explicit integer schema 2 and otherwise use the unchanged
promoted parser; a malformed schema 2 document never falls back, and the pin shape is unchanged.
Stock summaries carry `"mode": "stock"` and no `core`. The pinned digest is checked before any parsing, so hostile cached bytes are a digest mismatch (a cache miss `sync` repairs), never a parser error. The installer, reviewed-pin and graph identities are reported only under `declared`: they are claims of the pinned bytes, not authenticated values. `load_stock_snapshot` proves only the
pinned bytes and source commit; `bind_stock_inputs` only compares caller-supplied installer and reviewed-pin values; the caller
must authenticate them. Download reuses the existing snapshot
attestation identity, which is not a stock producer identity: nothing publishes schema 2 documents, and `bind_stock_inputs` has no production caller yet. The
doctor loads the cached snapshot through `load_cached_snapshot`, so stock pins are verified the same way and drive its `stack-shape` and `owned-integrity` checks. The private `_StockSnapshot` in
`upstream_plan.py` is untouched (held with #1751) and still needs to adopt this schema.
