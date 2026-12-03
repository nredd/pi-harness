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
uv run --locked --project <bundle>/release pi-doctor  # unchanged; `--pin` stays optional
```

- `pi-stack show --stack FILE` prints the pinned `show` JSON shape plus `"mode": "dev"`.
  `source_sha` is `null` (read the built commit from the bundle manifest `source.sha`),
  `snapshot_sha256` is the canonical stack digest (`stack_digest`) and `owned_packages` is
  empty. `FILE` must be a regular file, not a symlink, holding a valid shippable `personal`
  stack. `--stack` and `--pin` are mutually exclusive
- `pi-doctor --stack FILE` (DEV ONLY, UNATTESTED; mutually exclusive with `--pin`) adds the
  `managed-settings` row: it validates `FILE` like `pi-stack show --stack` (a failure is a
  `dev-stack` row) and compares installed `settings.json` with what the stack manages, as
  `pi-stack-install` writes it: every `settings` key (nested objects may carry extra keys) and every
  `packages` declaration (exactly one entry per source identity, equal to the declaration). Extra
  installed keys and packages, e.g. local overlays, are not drift. After a `--dev-bundle` install an
  owned package is a bundle path source `<root>/node_modules/@nredd/<name>` (absolute, `~`, or
  agent-relative with or without a leading `./`): it matches the declaration
  `npm:@nredd/<name>@<version>` by identity (`owned_path_identity`) and package filters, not version
  (a release npm source still matches exactly). The path is only parsed, never read, and path
  sources containing a `..` or inner `.` component (or empty inner components) are not recognized, so
  the entry is reported missing: Pi normalizes them lexically while path validation may resolve
  symlinks. Validating those sources is a separate check, tracked in nredd/pi-harness#1596. Failures
  name keys and package identities, never values. Without `--stack` the row is `skip` and `--pin`
  runs are unchanged. Handing the stack-owned part of dotfiles settings to this row is tracked in
  nredd/dotfiles#266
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
succeeds; failures discard staging output. Its version-1 contract is:

- `schema_version`: `1`
- `source_sha` and `core_sha`: checkout HEAD and verified core Gitlink commit
- `source.sha`: the built harness commit, full 40-hex SHA
- `stack_sha256`: canonical digest (`stack_digest`) of `release/stacks/personal.json`
- `packages`: package-name keyed object, including all `@nredd/` packages and the four core packages
- Each package has `tarball` (bundle-relative), `extensions` (normalized package-relative
  `pi.extensions` entries read from the actual tarball), and `filter_mapping` (legacy selector
  -> current extension path). Every extension must be a packed regular file or a directory
  with a packed `index.ts`; absent, unsafe and malformed entries fail closed. Each package also
  has `prebuilt_sha256`: package-relative paths to SHA-256 hashes of the packed computer-use
  macOS arm64 and x64 bridge files. Both must be regular files in the tarball; missing helpers
  or prebuilt apps that would shadow them fail the bundle before postinstall can fetch a release
  helper. Other packages have an empty mapping. On non-macOS hosts the bridge build is a no-op,
  so the bundle requires existing prebuilts
- The preset maps `extensions/expanded-footer.ts` -> `src/index.ts`. Consumers map only explicit
  extension selectors through this table; retain empty arrays and all other resource filters.
  Never replace a filtered source with an unrestricted package string
- `core_bin`: bundle-relative runnable CLI; invoke with Node. The `core/` runtime installs the
  four local tarballs using matching overrides, so their registry versions cannot replace them
- Each package also has `integrity`: the npm SHA-512 SRI of its tarball bytes
- `release/`: a copy of the checkout's `release/` project (including `stacks/personal.json` and
  `stacks/runtime-locks.json`, without `.venv` or caches), since the build clone is deleted.
  Dev consumers run its tools; see [Dev mode](#dev-mode)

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
- `pi-doctor [--agent-dir DIR] [--pin FILE | --stack FILE] [--schema FILE] [--overlay FILE] [--json] [--strict]`:
  read-only checks for settings schema keys, owned npm package SHA-512 integrity against the
  cached promoted snapshot (any `packages` source mentioning `nredd`, in any spelling or case, is
  treated as owned and must be an exact semver npm pin (no range, tag or wildcard), otherwise
  `fail`, with or without `--strict` and even without `--pin`; only the snapshot-evidence and
  installed-integrity comparison needs `--pin`; a missing `packages` key counts as no packages),
  `@nredd/pi-subscription-router` startup ordering and profile config,
  `@nredd/pi-subagents` model-tier bindings, and `tier-runtime`: when effective `agentModels`
  reference a tier, the selected npm or local subagents package manifest must be strict UTF-8 JSON
  and resolve to a regular file no larger than `MANIFEST_MAX_BYTES` (1 MiB) in the `0.22.0-nredd`
  release line at revision 10 or later. Relative local paths resolve against the agent directory,
  including names containing colons. Agent frontmatter alone does not trigger `tier-runtime`, and
  malformed `modelTiers` are reported by `model-tiers` independently. By default a check without its input
  (`--schema`, `--pin`, `subagents.json`) is `skip`. `--strict` guarantees only this: each of
  `settings-keys`, `owned-integrity` and `model-tiers` verified at least one item (a settings
  key, an owned package integrity, a tier of an existing `subagents.json`); a skip or a
  zero-verification result (no schema, pin, npm lockfile, owned selection, integrity evidence,
  `subagents.json` or tier) is a `fail`. `tier-runtime` must verify a runtime when an effective
  agent model references a tier; otherwise its skip is legal. Embedded NUL paths and
  oversized JSON integers fail the affected check instead of producing the unexpected-error exit.
  `memory-pins` runs only when both `pi-memory` and `pi-deferred-context-engine` are selected:
  it checks the active deferred-tools config for session promotion, all five memory pins and no
  matching blocks. It honors the engine's file and config-directory environment overrides;
  otherwise it reads the agent directory. Its skip remains legal under `--strict`.
  `router-startup` stays conditional. An explicit
  `--overlay` that is absent or invalid always fails. `pi-stack` diagnostics and
  `pi-doctor` stack-pin failures never echo fetched snapshot, pin or stdin content, nor
  download, attestation or validation exception text (only the error class); unexpected errors
  print one fixed message and exit `1`. Doctor results do list unknown settings keys, model
  tier, router profile and package names taken from the local configuration being checked.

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
