# Pi harness

Twelve Pi extensions and two libraries share one npm workspace checkout. Development targets stock Pi 1.10.0. The exact SDK versions live in the root `package.json` overrides and `package-lock.json`.

## Packages

| Package | Role |
| --- | --- |
| [compact-tools](packages/compact-tools) | Grouped exploration and compact tool rendering |
| [computer-use](packages/computer-use) | Desktop tools and native helpers |
| [deferred-context-engine](packages/deferred-context-engine) | Deferred tool discovery and context management |
| [dev-tools](packages/dev-tools) | Repository, build and development tools |
| [memory](packages/memory) | Long-lived session memory |
| [plan-mode](packages/plan-mode) | Plan authoring and approval |
| [preset](packages/preset) | Footer, agents, skills, prompts and themes |
| [resource-sampler](packages/resource-sampler) | Process and machine metrics library |
| [session-kit](packages/session-kit) | Sessions, monitoring, goals and statistics |
| [subagents](packages/subagents) | Child sessions and delegated work |
| [subscription-router](packages/subscription-router) | Model selection and quota handling |
| [test-lib](packages/test-lib) | Private test library, reserved for future npm publication |
| [todo](packages/todo) | Task tracking |
| [web-access](packages/web-access) | Web search and retrieval |

## Installing a checkout with dotfiles

Dotfiles fetches and checks out main once per update. From that checkout, install its committed
HEAD to a new directory. Dotfiles can use the Git SHA as the directory name and skip an already
active revision.

```sh
candidate="$installs/$(git rev-parse HEAD)"
make -s harness-install PREFIX="$candidate" INSTALL_ARGS=--json
```

The same CLI is available as `uv run --no-sync python -m scripts.installer install --prefix "$candidate"`.
It prints the installation path, or with `--json`, the `revision`, `root`, `cli` and `packages` paths.
Build logs go to stderr. The installer extracts the committed source beside the destination, prepares
the doctor's Python environment from `pyproject.toml`, installs the locked npm workspace,
builds the packages, checks each extension entry and runs the pinned Pi CLI
in a disposable home. It needs Git, uv, Node, npm and the host build tools. It refuses existing
paths and moves the completed directory into place only after all checks pass.

### Applying the preset

Building a checkout leaves the user's settings alone. From the installed checkout, run
`make harness-config` (or `.venv/bin/python -EsB -m scripts.installer configure`) with an explicit
destination before switching the launcher.

```sh
make -s -C "$candidate" harness-config AGENT_DIR="$agent" PLAN_ACCESS="$access_file" LINK="$current"
```

After applying the preset, `harness-config` atomically refreshes `~/.local/lib/pi-stats-export.mjs`
from the checkout if a regular exporter file or private schedule config already exists. If the build is missing
or the copy fails, it warns and keeps the old exporter. It never changes launchd or systemd jobs.
On a fresh machine, create `~/.local/lib/` and copy `packages/session-kit/dist/pi-stats-export.mjs` there.
Then run `CHEZMOI_SOURCE_DIR=/path/to/source node ~/.local/lib/pi-stats-export.mjs schedule install`.
`make -n harness-config` makes no changes.

On WSL2 with Windows host control enabled, dotfiles can first provision and pin the Windows
helper through `packages/computer-use`, then pass the resulting descriptor to `harness-config`:

```sh
node "$candidate/packages/computer-use/scripts/setup-helper.mjs" --platform wsl-windows --dest "$win_dir" --output "$wsl_host_file"
make -s -C "$candidate" harness-config AGENT_DIR="$agent" PLAN_ACCESS="$access_file" WSL_HOST="$wsl_host_file" LINK="$current"
```

See [WSL2 Windows host control](packages/computer-use/README.md#windows-host-control-from-wsl2)
for the helper contract, prerequisites (`cargo`, `x86_64-pc-windows-gnu`, `mingw-w64`), digest
pinning, and lease rules. When `WSL_HOST` is supplied (and `piHarness.computerUse` is not
`false`), `harness-config` enables `computer-use` in `settings.json`, merges `wsl_host` into
`AGENT_DIR/extensions/pi-computer-use.json` while preserving user preferences, and validates
the pinned helper via `harness-doctor` before replacing files. Subsequent `harness-config` runs
without `WSL_HOST` preserve an active `wsl_host`; set `{"piHarness":{"computerUse":false}}` in
`settings.json` to opt out. Non-WSL and CI installs omit `WSL_HOST` and remain unchanged.

[One preset](packages/preset/settings/defaults.json) supplies stock settings, keybindings, package filters,
agent roles and the defaults for Plan, deferred tools, Session Kit and Web Access.
`LINK` is the stable checkout path that dotfiles will select. Omit it to use the installed
directory directly. Keep the previous install available for open sessions.
The optional `PLAN_ACCESS` file accepts only `trustedDirectories` and `safeSubcommands`
for Plan mode. Dotfiles selects the checkout and supplies these machine-specific grants.

Edit preferences in `~/.pi/agent/settings.json`. A fresh personal install starts on
`router/default`. Use `/login` to make your providers available. API keys and subscriptions
both qualify, so eligible models may incur API charges.
Use the stock `defaultProvider`, `defaultModel` and `enabledModels` keys. The optional global
`piHarness` object accepts `subagents`, `router`, `computerUse`, `deferredTools`, `planMode`,
`sessionKit` and `webSearch` overrides. For example, `{"piHarness":{"subagents":{"maxConcurrent":4}}}`
limits concurrency. Reapply the preset after editing overrides and restart Pi.
`{"piHarness":{"footer":"full"}}` keeps [every footer row](packages/preset/README.md#footer-behavior-and-configuration)
instead of the one-row default; the footer reads it directly, so `/reload` is enough.

- The [router](packages/subscription-router/README.md#automatic-tiers) builds five tiers
  from the current catalog and balances each by remaining quota and time to reset. The
  generated `subscription-router.json` contains only `{"auto":true}` by default. No model
  IDs or `enabledModels` list need updating as versions change.
- Optionally set `piHarness.router.providerOrder` to an ordered list of providers to use.
  Set `piHarness.router` to `false` to disable routing. Removing that preference restores
  automatic routing. A nonempty `profiles` map replaces the automatic set unless
  `auto` is true, in which case it overrides individual tiers.
- Reading Claude or ChatGPT subscription quota is off by default. To balance on it, opt in with
  `{"piHarness":{"router":{"auto":true,"profiles":{"default":{"consumerCollectors":["anthropic","openai-codex"]}}}}}`,
  after reading [what the collectors do](packages/subscription-router/README.md#consumer-subscription-collectors).
- On the first install over the old five profiles, only exact matches to generated
  profiles and their model list are retired. Edited or additional routes move into
  `piHarness.router`. A customized `enabledModels` list stays in place.
  An empty list leaves all models available. For a nonempty scope with `defaultProvider`
  set to `router`, include the startup route. Each apply moves the `router/` entries first and
  keeps the order within them and within the other models.
- First personal setup imports edited Plan, subagent, Web Access and Session Kit settings
  once. Global preferences win. Personal titles use `router/cheap` when available. Work titles
  stay off unless the manifest sets `piHarness.sessionKit.titles.model`.
- An active private `enterprise.local.json` supplies work settings and providers. Without it,
  `personal.local.json` can provision local providers, package extras and initial preferences.
  Each apply replaces the `packages` list in `settings.json`. Before the first apply, put any
  independent extras in the active manifest's `settings.packages` and maintain them there.
  The writer ignores project settings. At runtime projects can tune ordinary options
  such as `maxConcurrent`. Model bindings and `maxActiveSubagents` stay global.
- The writer preserves dialog pins and writes native extension files. Its private
  `.pi-harness-state.json` holds personal preferences during work and restores Web
  Access and deferred tool choices when overrides end. Keep edits in `settings.json`.
- Provider overlays update `models.json`. The writer remembers the original fields it
  replaces from the first apply onward. It leaves pre-existing local providers intact.
  Resolve any edits to overlaid fields before switching profiles. Pi owns authentication
  and sessions.

The writer checks the staged configuration and the candidate executable before replacing
changed files. From the completed installation, CI also runs `make check-integration` to verify all
extensions in offline sessions on Node and Bun, and `make check-context` to check how the shipped
preset uses context.

### Checking an installation

Run `make harness-doctor` in the selected checkout. The doctor uses the installed Python environment
and works offline, including on its first run. It leaves the checkout and profile unchanged.
The doctor reads `PI_CODING_AGENT_DIR` or defaults to `~/.pi/agent`. For example, dotfiles
can inspect an explicit profile and consume the result as JSON.

```sh
PI_CODING_AGENT_DIR="$agent" make -s -C "$candidate" harness-doctor DOCTOR_ARGS="--json"
```

The result contains `ok` and a list of `checks` with a name, status, reason and verified count.
A failed check exits 1. Add `--strict` only for installations with model tiers. It requires
settings keys, selected checkout extensions and, when subagents is enabled, model tiers
verified from `subagents.json`. Check names and fixed
diagnostics are safe to display. The doctor inspects the stock executable, settings schema,
keybindings, selected package paths and filters, enterprise manifest, router startup order,
tier references and deferred memory tools, and (when configured) the pinned WSL2 Windows helper digest and lease
path (`wsl-computer-use`, delegated read-only to `packages/computer-use`). The `model-tiers` count covers global bindings that survived
any overlay and router tier declarations they enable. It counts each name once.
Static model availability requires an actual dispatch, so it receives
a warning. The subagents extension resolves agent definitions and inherited models at runtime.
A child using a virtual route must load the extension that registers it.
The doctor never invokes providers or credential resolvers. `--schema` and `--overlay`
override the installed settings schema and optional private manifest.

`hidden-models` warns, and never fails, when a `models` entry in `models.json` replaces a model in
a catalog Pi saved in `models-store.json`. The entry loses what it leaves out, e.g. it gets a 128,000
token window and no price. Delete it, or change single fields with `modelOverrides`. If nothing else is left in its
provider, delete that too, Pi warns about an empty one at every start. Providers without a saved
catalog, and a `models.json` with comments, aren't compared.

## Development

Use the same commands on macOS arm64, Linux x64 and Linux arm64, including arm64 WSL2. Use the Node and Bun versions from `engines` and npm from `packageManager` in [package.json](package.json). Use the uv version from `[tool.uv]` in [pyproject.toml](pyproject.toml). uv selects Python and installs the pinned test, lint and type tools. The local uv lock is generated and ignored.

If a host package manager installs newer versions, check `command -v node npm bun uv` and each tool's `--version`. Put the pinned binaries first on `PATH` before running Make; you don't need to replace the host installations. uv refuses a version that doesn't match `required-version`, while npm can warn about an engine mismatch and continue.

Install Git, Make, tar, ripgrep, fd, prek 0.6.1 or later, actionlint, ShellCheck, Rust with rustfmt and Clippy, and cargo-nextest. The macOS desktop helper uses the Swift and macOS SDK tools from Xcode. Linux x64 coverage also needs llvm-tools-preview and cargo-llvm-cov. The Linux desktop scenario runs in CI with Xvfb, D-Bus, AT-SPI and XFCE. It never drives a developer's desktop as part of `make check`.

```sh
make install
make -C packages/todo check
make check-integration
make check
```

`make install` installs and builds the working tree, syncs Python and registers [the prek configuration](.pre-commit-config.yml), and fails if prek can't or if the Git that ran it wouldn't run the hook. The hooks are registered once for the main checkout and all its linked worktrees, from whichever one you run it in. Every commit runs the configuration of its own checkout, so run `make install` in each checkout you commit from. Once the hook exists, a commit in a checkout whose branch predates `.pre-commit-config.yml` fails with "config file not found"; `PREK_ALLOW_NO_CONFIG=1 git commit` gets through. Rebuild after changing a library consumed through its compiled exports. Git checks staged files. To check edited files run `prek run -c .pre-commit-config.yml --files path/to/file`. The package hook always checks the whole layout, including deletion-only commits.

| Root command | What runs |
| --- | --- |
| `make prek` | All applicable hooks on all tracked files, including the private address and home path check |
| `make check-contracts` | Validate workspace paths, dependencies and fragments. Pack clean copies and inspect the actual tarballs. |
| `make check-packages` | Package tests and an external install of each tarball, in sequence |
| `make check-integration` | On Node and Bun, load all checkout package directories together in stock Pi and check workspace coverage configurations |
| `make check-context` | On Node and Bun, check that a simulated `/orchestrator` fleet uses context without waste |
| `make check-scripts` | Python unit tests for the commands in `scripts/`, for the `make install` recipe, and for the live compaction test against a fake model server |
| `make check-coverage` | Check all local reports from packages, integration and Python scripts |
| `make check` | All of the above, reusing the archives checked by prek |
| `make fold-changelog PACKAGE=todo` | Apply validated fragments to that package's changelog |

Each package includes the root Makefile and owns its special build and test steps. A full run packs once per package and supplies the inspected archive to both tests and consumer checks. To repeat them run `make -C packages/<name> check contract TARBALL=/absolute/path/to/package.tgz`. Focused package tests use the local build when an archive is absent. External consumers install npm dependencies in a temporary project and may need registry access.

**Dependency direction matters.** A package may use its own fixtures, another workspace and the neutral test library. Nothing under `packages/` may call repository-root `scripts/` or `tests/`, including through a wrapper, config, hook, lifecycle command or shared Make recipe. CI moves both directories out of the checkout before package installation, builds, tests and packing. The read-only archive inspector runs outside the package. One workspace supplies shipped code to others at build time: `compact-tools` exports two self-contained files: the quiet row look as `@nredd/pi-compact-tools/row` and the transcript painter as `@nredd/pi-compact-tools/transcript`. `subagents` and `plan-mode` declare it as an exact workspace development dependency and bundle the files they import into their generated runtime, so each archive still loads alone and the lock needs no registry entry. A library that consumers resolve at run time instead follows [publication order](docs/releases.md).

Keep scripted model replies, request assertions and retry scenarios with the package that owns them. `make check-integration` starts the actual extensions together without a provider or model turn. `make check-context` is the one exception to both, because no single package owns what the whole harness sends. The six retained files in `tests/integration/baselines/` are historical measurements. Preserve their attribution and invalid-run notes. They make no performance claims about the current checkout.

`make check-context` runs the shipped preset in stock Pi against a loopback model server. The server answers from what each request shows it, so the test measures what the harness sends for fixed model decisions. It says nothing about how well a prompt works. A failure names the rule:

| Rule | What it's there for |
| --- | --- |
| `prefix` | Catches a request that the provider cache can't reuse, or that Anthropic refuses for its cache breakpoints |
| `once` | Catches content that was sent twice in one request, or lost |
| `growth` | Catches idle turns that don't all add the same number of bytes |
| `wakes` | Catches a request or a message that nothing explains, and text the harness added to one that's expected |
| `isolation` | Catches an agent that's told something that belongs to another, or that sibling or nested agents change |
| `compaction` | Catches a compaction that loses content, sends it twice or asks for a summary that Pi doesn't report |
| `trigger` | Catches automatic compaction that runs at the wrong size or frees too little |

The doc comment on `violations` in `tests/integration/context-rules.ts` has the exact conditions of each rule.

One scenario compacts the root through Pi's `compact` command while the workers run. `prefix` then lets exactly one request replace the messages, on the strength of Pi's `compaction_end` event, or of the `compaction` entry Pi appends when an extension returns one from `turn_end`. It may also replace the system prompt's `<memory>` section, which `memory` refreshes then. The tools and the rest of the system prompt must still not change. It lowers `compaction.keepRecentTokens`, because the whole simulated history is shorter than the default.

The clean fleet also runs with `PI_CACHE_RETENTION=long`, so with one hour breakpoints, and every rule has to hold there too.

One scenario has each worker start an agent of its own, in the background, as an `orchestrator` starting a `general-purpose` one. Both are `append` agents, so the nested one inherits its caller's sub-agent bridge and instructions, which `once` therefore allows twice there.

One run gives the root a `/goal` on a model that's told it can't change tools mid-chat. There a changed tool list goes to the head of the request, so `prefix` fails if a tool is added or removed mid-session, as `goal_update` would be if it came and went with the goal.

`context-compaction.test.ts` covers compaction that starts by itself, on each format the preset routes to: `anthropic-messages`, `openai-responses`, `openai-codex-responses` and `google-interactions`. There the server reports the size of each request as usage, at four bytes a token. A per-model reserve sets Pi's trigger, and in a second pair of scenarios the model's window sets `session-kit`'s own limit below it, where the summary has to go in from `turn_end` while the root carries on. In those the server also holds each request of the root and its workers until `/context --json`, or `/context <worker> --json`, has answered, and `tests/integration/context-report.ts` compares the report with the body: the total, prompt sections and tools by name and size, results and hidden messages by number and size, nothing from before the compaction, and the limit of the model that answered. Each runs once for `router/default` and once for a directly picked model, and each file and trigger follows from the size of a fleet that never compacts. A hook that shortens old tool results has to fail `prefix` on every format. The faults of the compaction itself and those of `/context` run on `anthropic-messages` only, because the rules read every format the same way.

It can't tell whether a summary is any good, what a provider really caches, or how the Codex WebSocket transport behaves, which takes a live run.

The clean run stays idle slightly longer than the watchdog's wake timer. A second scenario covers the slower wake: the root is in Plan mode while the workers report, so the timer finds it blocked, and only the watchdog's re-check 30 seconds later may nudge it, once. What Plan mode says when it's entered and left, when a plan was declined and when a guaranteed plan is cleared are the other messages the root may get, in their exact words.

Another takes the root through Plan mode: it plans, the plan isn't approved, `/plan finalize` asks again, the second plan is implemented and followed up, and Plan mode is entered and left once more. It runs with each `implementationPlanRetention`.

`context-budget.json` pins the fixed costs in bytes, on Node and Bun with the pinned Pi. It must match exactly, so a saving is recorded too. Edit it by hand and explain an increase in the PR. `packages` splits the bytes of the tool definitions by the package that `/context` names for each tool, so a new tool shows up at its package. `sdk` has the agent tools that `subagents` gives a worker, and `__pi_deferred_placeholder__` is Pi's own.

### Does compacting earlier make the work worse?

`tests/live/compaction.py` answers this for one model and one limit. **It spends real quota with your Pi login.** CI and `make check` never run it against a provider.

It gives the model a scripted session over [`pallets/click`](https://github.com/pallets/click) (BSD-3-Clause, fetched at a pinned commit) and then one of three small features to build. `full` keeps the whole session, `compacted` compacts it with stock Pi and this checkout's `session-kit` where it passes the limit, and `none` drops it, to show that the features need it. Hidden tests and three rules grade each run without knowing the condition.

```sh
make install
uv run python -m tests.live.compaction --model anthropic/<id> --limit 367000 --dry-run
uv run python -m tests.live.compaction --model anthropic/<id> --limit 367000 --out <directory> --budget <dollars>
```

- `--dry-run` prints the plan and a rough price without sending a request. The model has to be one your login lists
- `--runs` is the number of `full` and of `compacted` runs, 12 by default. Pass 3 for a model that never gets near its limit. `none` always runs 3 times
- A pair of `full` and `compacted` that disagrees is run once more, which the estimate leaves out
- `--out` keeps the plan, the session files and the report. Run the same command again to resume. Other values need a new directory
- No run starts once Pi has reported `--budget` dollars. A run already going still finishes. A model that Pi has no price for needs `--budget inf`, so only the number of runs limits it
- Up to four requests size the session first, so that it passes the limit and leaves room below the window and the next price step
- A run that dies is run once more and then counts as failed. Two such runs in a row stop the script
- `--extension` loads an extension that registers the provider, `--login` points at another Pi agent directory
- A paid run needs a clean checkout, as the plan names its commit, and `--out` outside of it
- The model's shell gets a short environment without your keys, and a home of its own. Pass a key that Pi reads from a variable with `--keep-env NAME`, and `--keep-env HOME` for a provider whose credentials are in your home
- The model runs as you: it can read your files, also the login Pi uses, and other directories in `$TMPDIR`. Start one test at a time. The report warns about tool calls that name this checkout or `--out`

## Required checks

Every PR, including a documentation change, runs the following GitHub Actions checks. Select each check directly in the main branch ruleset. The same-repository coverage comment is informational.

```text
prek
compact-tools (linux-x64)
computer-use (linux-x64)
deferred-context-engine (linux-x64)
dev-tools (linux-x64)
memory (linux-x64)
plan-mode (linux-x64)
preset (linux-x64)
resource-sampler (linux-x64)
session-kit (linux-x64)
subagents (linux-x64)
subscription-router (linux-x64)
test-lib (linux-x64)
todo (linux-x64)
web-access (linux-x64)
Integration (pinned)
Integration (latest)
Context efficiency (pinned)
Context efficiency (latest)
Scripts
Coverage
```

The Integration and Context efficiency checks run on Linux x64. `pinned` uses the root SDK overrides
and lockfile (currently Pi 1.10.0). `latest` resolves the npm `latest` tag in a disposable
installation, updates the four SDK overrides there and checks the actual installed versions. Each
check records the resolved version in its job summary. A new upstream release can fail the compatibility check
before we change the repository pin. Dotfiles always installs the committed lockfile.

[CI](.github/workflows/ci.yml) adds package jobs on Linux arm64 and one macOS arm64 job for all packages on main, manual runs and publication. GitHub cancels a job it finds no Mac for. `Packages (macos-arm64)` then has no steps, and the whole workflow needs a rerun. Package checks and [coverage](docs/coverage.md) use the pinned SDK. GitHub enforces the required checks. Merge in GitHub after review.

## Distribution

[Publish](.github/workflows/publish.yml) verifies and publishes one npm package per tag. See [publication and changelogs](docs/releases.md). Dotfiles selects the latest harness checkout and applies its preset. No release manifest or promotion step participates in development or npm publishing.

Keep product documentation with the relevant package. This README, the coverage and release references, and [issue tracker guidance](docs/agents/issue-tracker.md) cover repository-wide procedures. Put the reasons for a change in its commit and PR.
