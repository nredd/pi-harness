# pi-dev-tools

Published to npm as `@nredd/pi-dev-tools` through the [monorepo workflow](../../docs/releases.md).

## Standalone use

Pi supplies the host modules and typebox. npm installs the declared `@nredd/pi-resource-sampler` dependency. The package contract checks the archive in an isolated project.

Typed pi tools for the workflows agents otherwise drive through raw Bash: git, GitHub reads, ssh, Python
(uv, ruff, ty, pytest) and Rust (cargo). Each tool spawns the real binary with an argv array,
maps exit codes to named states, bounds output, and returns `structuredContent` alongside the
compact text the model reads.

Tool groups land one per PR. Current state is in the table below.

| Group | Tools | Status |
| --- | --- | --- |
| core | `run`, `bound`, `withLock`, `withFileLock`, `toolResult` (shared, not model-visible) | done |
| git | `git_status`, `git_diff`, `git_log`, `git_show`, `git_commit`, `git_worktree_list`, `git_worktree_add`, `git_worktree_remove`, `git_worktree_prune`, Bash guard | done |
| gh | `gh_issue_view`, `gh_issue_list`, `gh_pr_view`, `gh_pr_list`, `gh_pr_diff`, `gh_pr_checks`, `gh_run_view`, `gh_api` (all read-only) | done |
| ssh | `ssh_exec`, `ssh_pull`, `ssh_push` | done |
| py | `py_lint`, `py_format`, `py_typecheck`, `py_test`, `py_uv` | done |
| js | `js_test` | done |
| cargo | `cargo_check`, `cargo_clippy`, `cargo_fmt`, `cargo_test`, `cargo_build`, `cargo_run`, `cargo_doc`, `cargo_bench`, `cargo_add` | done |
| resource | `resource_snapshot` | done |

## Conventions every tool follows

- No shell. `spawn(cmd, argv)`, stdin closed or fed a fixed script, child in its own process
  group, SIGTERM then SIGKILL 2s later on timeout or abort, hard resolve 1s after that so a
  grandchild holding the pipes cannot hang the caller. macOS and Linux only
- When a command settles, including a normal leader exit, whatever is left of its process group
  is SIGKILLed, so a background descendant cannot outlive the tool call. Only the owned group is
  signalled (never a bare pid). The runner then polls `kill(-pgid, 0)` until the group is gone
  (ESRCH), for at most the same 1s grace, because delivery and reparent-to-init reaping are
  asynchronous: the result is not returned while a killed member can still answer `kill(pid, 0)`.
  SSH is the exception: the local `ssh` is the group, so remote
  processes it started can keep running after the local client exits
- Output is capped at pi's `DEFAULT_MAX_BYTES` / `DEFAULT_MAX_LINES`, truncation notice
  included. When cut, the full text is written to `$TMPDIR/pi-dev-tools-*/<label>-N.txt` and
  the path is named in the result
- `run` caps captured stdout/stderr independently. Its stderr line listener drops only individual
  oversized lines, through their newline or EOF; valid following lines are delivered even when
  coalesced into the same chunk or after the capture cap is reached. Listener errors are swallowed
- Exit codes become named states (`violations`, `no-tests`, `tool-error`, ...), never a bare
  "exit 1"
- `annotations.readOnlyHint` means no direct edits by the tool, *not* no side effects. The
  `@nredd/pi-plan-mode` extension admits annotated read-only tools in Plan mode; everything else is denied
  there. `cargo_check`, `cargo_test`, `cargo_doc`, `py_test` and `js_test` run repo code (`build.rs`,
  `conftest.py`, Vitest tests and configs), which may write build or cache outputs (`target/`, `.coverage`,
  `.pytest_cache`) or anything else that code chooses. Plan is not a sandbox
- `outputSchema` + `structuredContent` on every tool, `isError: true` on red with the data intact
- Default transcript renderer, so every call settles as one `call · summary` row

## Resource awareness

`resource_snapshot({process_limit?, interval_ms?})` is an always-read-only observer for a parent or subagent to call before it knowingly starts a large test or compile. A `before_agent_start` hook adds the guidance as a structured `resource_awareness` section only when the session can call the observer or can discover it through `search_tools`; a deferred parent therefore learns how to promote it, while a restricted child without either capability receives no impossible instruction. Append-mode children inherit the parent section once, never a duplicate. It never forces activation, schedules work, locks commands, or changes concurrency.

- Collection is the published [`@nredd/pi-resource-sampler`](../resource-sampler/README.md), pinned to exactly `0.3.0` as a runtime dependency (installed from the registry, never the workspace copy; a test asserts the resolved module). npm would link the same-versioned `packages/resource-sampler` workspace, so the root lockfile carries an explicit nested `packages/dev-tools/node_modules/@nredd/pi-resource-sampler` registry entry with the published integrity. `npm ci`/`npm install` keep it; `npm dedupe` or regenerating the lockfile drops it, and that test then fails. Each call creates a private sampler, samples twice `interval_ms` apart (default 500, 100..5000), up to twice more when a scan loses its process listing (worst case four scans, about 19 s at the 5000 maximum versus 7 s; on macOS each scan is preceded by the sampler's separate host-memory read, up to its 1 s default budget, so about 23 s), then disposes it, which awaits any helper reaping. No background polling or state survives the call.
- Reports logical CPU count, 1/5/15-minute load (`null` on Windows), aggregate host interval CPU `cpu.utilization` (0..100) and `interval.{requestedMs,measuredMs}`, memory used and available, then swap and pressure. Memory is read from the sampler's one macOS accounting and never re-derived here (no `vm_stat` or `memory_pressure` spawn): on macOS `usedBytes` is App + Wired + Compressed (Activity Monitor's Memory Used) and `availableBytes` is total minus used, with `categories` (`appBytes`, `wiredBytes`, `compressedBytes`, `cachedBytes`, `freePagesBytes`), `swap` and `pressure: {source: "vm_pressure_level", level}` (`kern.memorystatus_vm_pressure_level`: `normal`, `warn` or `critical`) when the sampler provides them; on Linux `availableBytes` is `MemAvailable`, `usedBytes` is total minus it, and `pressure` is PSI `some avg10`. `freeBytes` stays in `structuredContent` as free plus speculative pages but is never headlined: macOS keeps it near zero by design, so it is not memory left. The pinned sampler `0.3.0` provides the categories and the level; the fields are still validated at runtime, never trusted, so a sampler that omits them (e.g. the older `0.2.1`) reports only used/available and `swap`, with `categories` and `pressure` `null`. Missing optional metrics remain `null`, never invented. Sampler `0.2.0` copies `os.cpus()` counters when sampled, so Bun's lazy counters no longer produce a false 0 or 100.
- Returns at most 50 process entries, 12 by default: PID, parent PID, interval CPU, RSS bytes and `executable` (see privacy below). Interval CPU is a typed metric (`available` with a value where 100 means one logical core, otherwise `warming` or `unavailable` with a reason), never a zero stand-in. Linux and native-capable Darwin measure it; unavailable rows fall back to RSS ranking. `ranking` is `interval-cpu` (measured entries first, then RSS) or `rss`. No `ps` lifetime or decaying average is reported or relabelled.
- `coverage` passes through the sampler's bounded scan (`complete`, `enumerated`, `sampled`, `skipped`, `bytesRead`, finite `reasons`); `truncated` is `!coverage.complete`. The scan is not atomic: a process exiting mid-scan marks it partial (`complete: false`) even when nothing else was cut, and short-lived work may be missed. Sampler `0.2.1` and later use names-only `/proc` enumeration, removing `0.2.0`'s known mid-iteration PID-exit collection failure (#499). The errno behind the historical WSL missing-metadata incidents remains unproven; this pin is not native WSL qualification. `resource_snapshot` resamples at most twice more (sliding the window) when a scan reports `process-collection-unavailable`, so one such host race does not drop process metadata; persistent failure still reports `unavailable` with that reason (#557).
- `executable` is the sampler's kernel executable basename: Darwin `ucomm` (kinfo `p_comm`, written at exec from the executable file name, cut to 16 bytes), Linux the basename of `readlink /proc/PID/exe`. Never argv, process title, Linux comm (`node-MainThread`), environment or user. Sampler `0.1.0` reported Darwin `ps -c` `comm`, which is argv[0] and leaked titles such as `npm exec rea-agents@6.5.0 mcp`; `0.1.1` fixes that. `""` means unknown (Linux processes of other users without ptrace access, unreadable or over-budget links) and is never filled in; text output prints `(unknown)`. Whoever names, links or copies the executable file chooses the name, so it stays untrusted display text, bounded and control-stripped. Cancellation and sampler failures reject the call rather than returning a partial snapshot, including a cancellation that lands after the second sample while the optional memory probes run. The optional Darwin pressure probe gets the same signal, and failed, aborted, timed-out or truncated pressure probes stay `null`. A disposal failure, rejected or thrown synchronously, never hides the sample, probe or cancellation error that caused it; after a successful snapshot it rejects the call.
- Parent PIDs let a caller see real OS process trees, but OS process metadata has no proven link to a Pi parent, session, or agent. Use actual subagent/task information separately; do not claim process-to-agent attribution from this tool.
- macOS and Linux process metadata are supported. Other platforms return an explicit unavailable reason while retaining the portable memory fields.

API change from 0.5.x (`structuredContent`): entries drop `cpuPercent` (ps average) and `elapsed`, which the sampler does not measure, and gain `parentPid` plus the `cpu` metric. Additive: `interval`, `cpu.utilization`, `processes.ranking`, `processes.coverage`, and the `interval_ms` parameter. `cpuSemantics`, `truncated`, `limit` and the memory fields keep their names. The `resourceSnapshot(limit, options, signal, intervalMs?)` seams are now `createSampler`, `readFile` and `run`; the per-OS-primitive seams are gone.

Release: removing `structuredContent` fields is breaking, so this ships only as `@nredd/pi-dev-tools` `0.6.0`, never a 0.5.x patch (`0.5.2` was never published). It is cut by the signed-tag `publish.yml` flow in [releases](../../docs/releases.md). The source pin is the published sampler `0.3.0` (carrying the `0.2.1` fixes), whose process-name privacy, Bun CPU and native Darwin interval-CPU fixes this API depends on; `0.1.0` must never be pinned again.

## git

Reads (`git_status`, `git_diff`, `git_log`, `git_show`) are annotated read-only and run with
`--no-pager --no-color --literal-pathspecs`, `GIT_TERMINAL_PROMPT=0`, `GIT_EDITOR=true`,
`LC_ALL=C`, `timeout_s` default 60. Refs (`base`, `ref`, `rev`) may not start with `-` and go
after `--end-of-options`. `git_status` parses porcelain v2 (`-z`, renames and copies carry the
old path, a gone upstream reads `gone`). `git_diff` leads with the stat and caps the patch;
`git_log` is `sha date author: subject`, max 200; `git_show` peels tags to the commit. Failures
name a state (`not a git repository`, `unknown revision`, `path not tracked`, `no upstream`,
`push rejected`) and return `{ error }` as structured content.

`git_commit {subject, why?, changes?, paths, push?=true}`:

- `paths` is required; the repo root in any spelling, `..` segments, pathspec magic (`:/`) and
  flags are rejected. Ordinary commits use `git commit -- <paths>`, so they contain exactly those
  files and leave any other staged path in the index. During a real `MERGE_HEAD`, the tool stages
  the named paths then requires every changed index path to be named and every conflict to be
  resolved. Only then it commits the complete approved merge without pathspecs, preserving both
  parents, signing and hooks. Approval checks cover the entire index even from a subdirectory
  with `diff.relative=true`; configured relative hook paths still resolve from the worktree root.
  Every hook in the configured hooks directory (e.g. `post-index-change`) still runs during a
  merge commit. Only `pre-commit`, `prepare-commit-msg` and `commit-msg` always start the
  checking runtime. `post-commit`, `reference-transaction` and the hooks present at approval are
  proxied too, and each starts the runtime only if its real hook exists when Git calls it. A hook
  created mid-commit under any other name is not proxied, so it does not run. The shims probe the startup runtime by running it; if it is gone or no longer loads
  (e.g. a package upgrade), they fall back to a working `node` on `PATH`, and otherwise fail
  naming the stale path. Absolute paths are matched after resolving symlinks in their parent directory,
  so `/var` and `/private/var` spellings agree and an escaping symlink is rejected. A rejected
  merge leaves the named paths staged and `MERGE_HEAD` in place. Only a "not a git repository"
  answer from the merge probe falls through to an ordinary commit's `stage: "add"`; any other probe
  failure (timeout, abort, dubious ownership, missing cwd) fails at `stage: "validate"`. A hook
  path that is a directory behaves as in plain Git: a blocking hook such as `pre-commit` refuses
  the commit, a `post-commit` one only prints the error.
  A rename needs both the old and the new path; a deletion (unstaged
  or already staged) is named like any other path. Nothing to commit is its own state
- Supply one nonempty subject line without surrounding whitespace. Choose its length, case and punctuation.
- Message is `subject`, optional `why`, `Changes:` bullets, then
  `Co-Authored-By: Claude <noreply@anthropic.com>`, passed on stdin with `-F -`
- Never `--no-verify`, `--amend` or `--no-gpg-sign`. Hook output is relayed on failure, and
  `files were modified by this hook` is flagged as "re-stage and call again". Merge hooks are
  also checked for newly staged unapproved paths before Git can write the merge. Nothing retries
- Push is `git push <remote> HEAD` where `<remote>` is `branch.<n>.pushRemote`, else
  `remote.pushDefault`, else `branch.<n>.remote`, else the only remote (with `-u`). Several remotes
  and none configured fails closed at `stage: "push"`; it never defaults to `origin`. A
  `branch.<n>.remote` of `.` (local tracking) is not a push remote and counts as unconfigured and
  ambiguous. Only an unset config key (exit 1) is tolerated, and all three keys are read eagerly, so an
  unreadable one blocks the push even when a higher-precedence key is set; a broken config or `git remote` fails
  closed with git's stderr. `git push <remote> HEAD` pushes to the same-named branch on `<remote>`.
  A push failure returns `stage: "push"` with the sha so the caller fixes the push instead of
  committing twice. `signed` is true for `%G?` in `G`, `U`, `X`, `Y`

Bash guard (`tool_call` on `bash`, always on): blocks `--no-verify` (and `-n` on `commit`, where
it means `--no-verify`; `push -n` is a dry run and passes), plain `--force` / `-f` / `+ref`
pushes including clustered `-fu` (not `--force-with-lease`), and `--no-gpg-sign` or
`-c commit.gpgsign=false`. Quoted strings are ignored and `git` must be the command word of its
segment or substitution, so `echo 'git push --force'` passes and `$(git commit -n)` does not.
Known limits, by design (Plan mode is the policy, this is a seatbelt): `/usr/bin/git`, `sudo git`,
`command git`, `xargs git`, and `bash -c '...'` bodies are not inspected.

## git worktrees

`git_worktree_list` is annotated read-only (Plan mode admits it); `add`, `remove` and `prune` are
not. All run the real `git` with the same env and flags as the other git tools, take `cwd` and
`timeout_s` (default 60), and return `{ error }` on failure with a named state in the text.
Mutations (`add`, `remove`, `prune`) take two locks keyed on the git COMMON dir: `withLock`
in-process, then `withFileLock` across processes, so concurrent pi panes cannot race on
`.git/worktrees` either. The file lock is an atomic `mkdir` of `<common dir>/pi-dev-tools-worktree.lock`
holding `owner.json` `{pid, startedAt, token}`, always released in `finally` (token-checked, never
throws). Only a lock whose owner pid is dead is reclaimed (plus an ownerless directory older than 2s);
there is NO age-based reclaim, a live pid is never broken. Reclaimers serialize behind a short-lived
`pi-dev-tools-worktree.lock.reclaim` guard directory and re-verify the same token and a dead pid inside
it. The guard records its owner with an immutable `<pid>.<token>` filename. Only a confirmed dead
guard owner is reclaimed, never a live owner based on age. Release/reclaim unlink only the token-owned
filename, then remove the empty guard directory, never a replacement owner's contents. Empty or
malformed guards (including a crash before owner publication) require manual inspection; bounded
`lock-timeout` errors name the guard path. Residual risk: PID reuse. A recycled pid makes a stale lock
look live; waiters then fail with
`lock-timeout` naming the pid, and a human can remove the lock directory. If `owner.json` cannot be
written the directory is removed and the call fails with `lock-failed`. Waiting is bounded at 15s,
then the call fails with `lock-timeout` naming the holder pid. `list` takes no lock. `list` and
`prune` text is capped like every other tool (truncation notice, full text spilled to a temp
file); structured content stays complete.

- `git_worktree_list`: parses `git worktree list --porcelain -z` into `path`, `head`, `branch`
  (short name), `detached`, `bare`, `main` (first entry), `locked`/`lockReason`,
  `prunable`/`prunableReason`. Text is one line per worktree
- `git_worktree_add {branch, base?, path?}`: default path is `<main worktree>-<slug>` next to the
  main worktree, where slug is the branch lowercased with anything outside `[a-z0-9._-]` -> `-`.
  A missing branch is created with `-b` from `base` (default HEAD); an existing branch is checked
  out, `base` is refused for it, and a branch checked out in another worktree is refused with
  that path (`branch checked out elsewhere`). Also refused: invalid branch name, unknown `base`,
  existing non-empty `path`. `branch` and `base` may not start with `-` and go after
  `--end-of-options`
- `git_worktree_remove {path, force?}`: refuses the main worktree, the session cwd (or `cwd`)
  and any parent of it (`cwd is inside`), a locked worktree even with `force`, and a dirty one
  (modified or untracked) unless `force`. A worktree whose directory is gone points at prune.
  The branch is always kept
- `git_worktree_prune {dry_run?}`: `git worktree prune --verbose`; reports `{name, reason}` per
  record, `dry_run` changes nothing

Preflight checks (branch exists, base resolves, path state) separate "no" from "could not tell":
a timeout, abort, spawn failure or unexpected exit is reported as such, never as a missing
branch or bad revision. An unreadable target path is `path unreadable (EACCES)`; a path removed
mid-check counts as free. If the final HEAD lookup fails after the worktree was created, the
error says `head-unreadable` and that the worktree exists.

States: `branch checked out elsewhere`, `branch exists`, `path exists`, `path unreadable`,
`dirty worktree`, `locked worktree`, `main worktree`, `lock-timeout`, `lock-failed`, `head-unreadable`, plus the shared `not a git repository`, `unknown revision`.
The Bash guard does not steer raw `git worktree ...`; it only blocks hook-skipping and force
pushes, as for every other git command.

## gh

Eight read-only GitHub tools over the user's own `gh`, annotated `readOnlyHint: true` (and
`openWorldHint: true`: they reach the network) so Plan mode admits them. They are in the preset's read-only
agents; see the [preset README](../preset/README.md#github-reads-for-read-only-agents) for who gets which.

- `gh_issue_view {number, comments?}`, `gh_pr_view {number, comments?, reviews?, files?}`: one `--json` object.
  `gh` answers `--json` with a single GraphQL query, so these spare the shared REST core limit
- `gh_issue_list`, `gh_pr_list {state?, label?, author?, search?, base?, limit? <= 100}`: `--json` lists
- `gh_pr_diff {number, files_only?}`: the unified diff, or only the changed file names
- `gh_pr_checks {number}`: the check JSON, read once. Pending checks (exit 8) and failing checks (exit 1 with the check JSON on stdout and no recognised error on stderr) are results. Any other exit 1 (404, 403/429, auth, network, "no checks reported") is a failure with its named state. Never poll
- `gh_run_view {run_id, job?, log_failed?}`: run JSON with jobs, or the failed-step log. Never poll
- `gh_api {path, method?, host?}`: one GET of a REST path such as `repos/OWNER/REPO/pulls/1/comments?per_page=50`, from `host` or the host of the checkout in `cwd` (below); an unexpected `repo` field is ignored

Every tool takes `cwd`, `timeout_s` (default 60, max 300) and, except `gh_api`, `repo` (`OWNER/REPO` or
`HOST/OWNER/REPO`, default: the repo of `cwd`).

Where a request goes: a host named in the call (by you or by a checkout's remote) must be `github.com`, the host
in `GH_HOST`, or one `gh` has a stored login for. Any other is refused before a request, so neither a path nor a
repository name reaches it (`gh auth login --hostname <host>` adds a login). Which host that is:

- A host the caller names, `gh_api {host}` or `repo: "HOST/OWNER/REPO"`, is used as it is, checkout or not
- `repo: "OWNER/REPO"` goes to the host of `cwd`'s remotes, passed to `gh` as `--repo=HOST/OWNER/REPO`, also
  for a repository that has nothing to do with the checkout (name `github.com` for a public one). With several
  hosts, `repo` itself has to single one out, else the tool refuses. Outside a checkout, or in one without a
  remote that has a host, it stays `gh`'s default host
- `gh_api` without `host` asks the host of `cwd`'s remotes, never a default: `gh api` itself takes `gh`'s default
  host, whatever the checkout says
- A typed tool without `repo` leaves the choice to `gh`, which takes a remote only if it has a login for that host. That
  includes a host in `GH_REPO`, which isn't checked: only whoever starts Pi can set it, no tool call or checkout can

The host of a checkout is read from its remotes (`git remote -v`, so `insteadOf` applies; no request):

- Remotes with a host are `https://`, `http://`, `ssh://` (also `git+ssh://`, `ssh+git://`), `git://` URLs and
  `[user@]host:path`; `file://`, local paths and drive letters have none. Ports and user names are dropped, and a leading `www.`. A remote
  counts with its fetch URL, else with every push URL. SSH aliases go through `ssh -G <alias>` (without `ssh` the name
  stays) and `ssh.github.com` means `github.com`
- With one host over all remotes, that one. With several, the host of the remote that has the `OWNER/REPO` asked
  for: that of `repo`, or of a `repos/OWNER/REPO...` path. A remote whose host cannot be used (an IPv6 address, a trailing dot, a broken URL,
  another scheme or a transport helper, a URL with a newline, a failing `ssh -G`, a subdomain of `github.com` or of a `ghe.com` tenant,
  which `gh` would give that host's login) still counts as a host of its own
- Otherwise there is no host. `gh_api` then refuses without running `gh`: pass `host`, or `cwd` as a checkout
  with a remote on the host you mean. That also goes for `rate_limit`, `user` and public repositories

Tokens:

- A checkout names its own remotes (think of a submodule), and `gh`, given a host as `--hostname` or
  `--repo=HOST/...`, sends `GH_ENTERPRISE_TOKEN`/`GITHUB_ENTERPRISE_TOKEN` to any such host and
  `GH_TOKEN`/`GITHUB_TOKEN` to any `*.ghe.com`. So all four are unset unless that host is `github.com` or the one
  `GH_HOST` names, whoever named it; to use an environment token on another host, set
  `GH_HOST`. Logins stored by `gh` still go to their own host only. Where `gh` picks the host, it sends environment
  tokens there as it does in a terminal, e.g. `GH_TOKEN` to the `*.ghe.com` tenant of the checkout

The `rate_limit` question after a 403/429 goes to the host the failed call named. A typed call that named none
asks `gh`'s default host (`repo` outside a checkout, `GH_HOST`) with the environment as that call had it, or the
one host of `cwd`'s remotes. Where `gh`'s choice cannot be told (`GH_REPO`, several hosts) the reset is reported
as unknown.

No mutation path, by construction:

- No tool accepts a subcommand or raw argv. Each builds argv from a fixed read subcommand, and the single
  `gh()` runner re-checks the final argv against an allowlist (`issue|pr view|list`, `pr diff|checks`,
  `run view`, `api --hostname <host> --method GET -- <path>` with a plain host name, and `api --method GET -- rate_limit`
  for the default host) and a flag allowlist, with at most one `--repo=[HOST/]OWNER/REPO`, before spawning. The one
  other call is `auth token --hostname <host>`, the offline login check: the environment tokens are unset for it,
  and since it prints the token none of its output is kept, only the exit code. `pr merge`,
  `issue close`, `run rerun`, `--web`, `-f`/`--input` and every other command or flag are refused without running `gh`
- `gh_api` accepts `method` only to refuse it: anything but `GET` (POST, PATCH, PUT, DELETE) is an error.
  The path is validated: no host or scheme, no `..` or `//`, no leading `-`, no placeholders, no `graphql`
  (it is POST only). Free-text filters (`label`, `search`, `author`, `base`) travel as `--flag=value`, so a
  value that looks like a flag stays inert
- `gh` is spawned with `GH_PROMPT_DISABLED`, `NO_COLOR`, `GH_PAGER=cat` and `GH_DEBUG`/`DEBUG` unset (debug logging
  would echo request headers). The token stays with `gh`; GitHub token shapes (`ghp_`, `github_pat_`, ...), `Bearer`
  values and the literal `GH_TOKEN`/`GITHUB_TOKEN`/`GH_ENTERPRISE_TOKEN`/`GITHUB_ENTERPRISE_TOKEN` are blanked from output, the spill file and errors

Output is capped like every other tool (50 KiB / 2000 lines; the rest spills to a temp file). `structuredContent`
is `{ output, truncated, fullOutputPath? }`, the same bounded text, not the unbounded stream.

Failures are fixed text: `<tool>: not found | not authenticated | forbidden | rate limited | gh not installed | failed (exit N)`,
plus an excerpt of stderr that is capped at 200 characters, control-escaped and token-redacted, never raw bytes.
`gh not installed` means an ENOENT that names the `gh` binary with a working directory that exists; a missing
`cwd` or an EACCES is `<tool>: could not start: <escaped spawn error>`. Nothing retries. On `rate limited` the tool asks
`gh api rate_limit` once (that endpoint does not count against the limit) and appends the `core`/`graphql` reset
time and `remaining/limit`; wait for it. On `forbidden` (a 403 can be permissions, SAML or scope) it asks the same
once but appends the note only when a resource shows `remaining` 0. The hint costs one extra `gh` call, only on
those two states. SDK callers can inject the binary with
`createDevTools({ gh: { ghBin, sshBin } })`.

## ssh

`ssh_exec {host, command, cwd?, timeout?=30}` runs the user's own `ssh` with
`-T -a -x -o BatchMode=yes -o ConnectTimeout=8 -o ClearAllForwardings=yes -o RequestTTY=no --
<host> 'exec sh -s'`, so the per-host `ForwardAgent`/`ForwardX11` in `~/.ssh/config` is
overridden and nothing can prompt.

- `host` must match `^[A-Za-z0-9][A-Za-z0-9._-]*$` and be a concrete `Host` alias in
  `~/.ssh/config` (`Include`s followed, wildcards and `!` entries skipped). Option injection is
  impossible by construction and the `--` keeps it that way
- The command travels on stdin: written to a remote `mktemp` file through a quoted heredoc with
  a per-call random delimiter, run as `sh "$tmp" </dev/null` inside `( ... )` (so a `cat` or
  `read` in the command cannot eat the wrapper), then a `printf '\n__PI_RC=%d'` sentinel. A
  trap removes the temp file even when the local ssh dies first. Inside the command `$0` is the
  temp path and there are no positional arguments. No remote argv quoting, no command in `ps`, multi-line
  scripts and heredocs work, an `exit N` ends the command rather than the shell, and unbalanced
  quotes or parentheses stay inside the file (sh exits 2 with a syntax error)
- States: `ok`, `command-failed` (remote exit, including 255; NOT a tool error, `grep` exiting 1
  is normal), `cwd-missing` (`cd` failed: marker plus exit 97, so neither a command exiting 97
  nor one printing the marker can fake it),
  `ssh-failed` (no sentinel: connection failure or a remote without `mktemp`), `timeout`,
  `aborted`. A timeout or abort kills the local ssh only; the remote command may keep running
- Output and the spill file are redacted for `Bearer ...`, `token|secret|password|api_key` style
  assignments in any case or quoting, and JWT signatures. Count-like keys (`TOKEN_COUNT=`) are
  over-redacted on purpose
- No ControlMaster: measured steady-state gain was ~70ms per call, not worth stale sockets
- No `stdin` parameter (the plan had one): the script already owns stdin, a heredoc in `command`
  covers the need, and Plan mode's gate refuses the key anyway
- Plan mode: the `@nredd/pi-plan-mode` extension explicitly admits `ssh_exec` and re-validates `{host, command}`
  against `safeSubcommands.ssh` and the remote reviewed policy, so `rm`, `cd`, redirects and pipes
  to interpreters are blocked there. `ssh_exec` remains mutating metadata because outside Plan
  mode it runs whatever it is given, like `bash`; annotations and Plan policy are not an OS sandbox

`ssh_pull {host, remote_path, local_path, overwrite?}` and `ssh_push {host, local_path,
remote_path, overwrite?}` use `scp -O -q` with the same options and refuse to overwrite unless
asked (`ssh_push` probes the remote path with `test -e` first; a small race remains between probe
and copy). Legacy scp hands `remote_path` to the remote shell, so it is restricted to
`[A-Za-z0-9._/+@%:=,-]`: no spaces, quotes, `~` or metacharacters. Both tools are mutating
metadata: a successful `ssh_pull` creates or overwrites its local destination, and `ssh_push`
writes the remote destination. Failures are named: `missing`,
`permission denied`, `connection failed`.

`~/.ssh/config` parsing follows OpenSSH: relative `Include` paths resolve against `~/.ssh`, not
the including file; `Host=x`, quoted names, trailing comments and CRLF are handled. An `Include`
follows only glob matches and is skipped when its glob fails, as OpenSSH's `glob(3)` does. SDK
callers can pass `readKnownHosts(path, { homeDir })` to expand nested `~/` Includes against an
injected home.

## py

All five run `uv run --frozen <tool>` from the nearest `pyproject.toml` above `cwd` (the walk
stops at a `.git` boundary, so a stray `~/pyproject.toml` cannot capture a repo), so the
project's pinned ruff/ty/pytest apply and `uv.lock` is never rewritten as a side effect (plain
`uv run` re-locks when `pyproject.toml` drifted). uv's own failures (no lockfile, tool not in
the environment) are reported as such, not as findings. Calls on one project are serialized
through the shared lock; a waiting call says so. `NO_COLOR` and `UV_NO_PROGRESS` are set.
Every positional the model supplies (`paths`, `targets`, `select`, `packages`) must be a plain
value and goes after `--`; `-k`/`-m` travel as `-k=EXPR`.

- `py_lint {paths?, fix?, select?, limit?=50}`: `ruff check --output-format concise`; `fix`
  adds `--fix --ignore-noqa` (the Makefile gate's form) and reports `fixed`. States: `clean`,
  `findings` (exit 1), tool error (exit 2). One `path:line:col CODE [fixable] message` per
  finding; lines the parser does not recognise are kept under `unparsed` instead of dropped
- `py_format {paths?, mode: check|diff|apply}`: `ruff format --diff` for `check` (file list)
  and `diff` (plus the capped diff), write mode for `apply`. States `clean`, `would-reformat`,
  `reformatted`
- `py_typecheck {paths?, limit?}`: `ty check --output-format concise`, parsed as
  `file:line:col severity[rule] message`
- `py_test {targets?, k?, markers?, maxfail?=5, last_failed?, coverage?}`:
  `pytest --verbosity=-1 --tb=short -p no:cacheprovider --maxfail=N` (`--verbosity=-1` is
  absolute, so a project `addopts = "-q"` cannot hide the summary; `--lf` re-enables the cache
  plugin; `coverage` adds `--cov=src --cov-report=term-missing`). Exit codes map to `passed`,
  `failed`, `interrupted` (2, collection error), `usage-error` (4), `no-tests` (5, not an
  error). Only failures are listed, from the short summary, with the failure block below them;
  `stoppedEarly` says the run hit `--maxfail`. There is no `extra_args`: verbatim flags such as
  `--basetemp` or `-p` would let the model aim writes or load plugins, and Plan mode admits this
  tool
- `py_uv {action: sync|lock|add|remove, packages?, group?, dev?, all_extras?=true,
  all_groups?=true, locked?}`: `sync` defaults to `--all-extras --all-groups` (the Makefile
  uses `--all-extras`; groups are added so dev tools are present too); `locked` fails loudly on
  a stale lock

Annotations: `py_typecheck` and `py_test` are read-only and admitted in Plan mode, though
`py_test` runs `conftest.py` and test code, and `coverage`/`last_failed` write `.coverage` and
`.pytest_cache`. `py_lint` and `py_format` carry a rewriting mode, so they are not (known cost:
no lint or format check in Plan mode; splitting the fix modes into their own tool would lift
it); `py_uv` reaches the network. All five are deferred by default (found via `search_tools`),
per the always-active budget.

## js

`js_test {cwd?, engine?=node, targets?, name?, config?, bail?=5, timeout_s?=600}` runs Vitest. Read-only
annotated, so Plan mode admits it (like `py_test`), though it runs test code and config.

- Root is the nearest `package.json` at or above `cwd`, within the repository; a package with no
  `.git` at or above it is a fixed error, so the walks never climb to the filesystem root. Vitest is
  `<dir>/node_modules/vitest/vitest.mjs`, searched from the root up to the git toplevel. Missing
  vitest is a fixed error: the tool never runs `npx`, an install or an npm script. The package
  `pretest` script is NOT run; every result says so (`pretestRun: false`)
- `config` (e.g. `tests/vitest.config.ts`) is a path from the root to an existing file inside the
  git toplevel, symlinks resolved; its own settings apply, like a root config's
- argv only, no shell: `node <vitest.mjs> run --coverage.enabled=false --reporter=json
  --outputFile=<tmp>/r.json --bail=N --allowOnly [--config=PATH] [--testNamePattern=NAME] [targets...]`, or
  `bun --bun --no-install <vitest.mjs> ...` for `engine: bun` (`--no-install` stops bunfig auto-install). Flag-like `targets` are refused (there is no `--`: Vitest drops filters after it, so refusal is the only guard)
- The child gets a disposable `HOME` and `TMPDIR` (plus `TMP`, `TEMP`, `USERPROFILE`, `XDG_*`),
  removed when the run settles, `JITI_FS_CACHE=false`, and `CARGO_HOME`/`RUSTUP_HOME` pinned to
  the account's so rustup proxies still work. `CI=true` is forced and any inherited
  `UPDATE_SNAPSHOT`, `VITEST_DEBUG_DUMP` and `VITE_NODE_DEBUG_DUMP` are unset (not set to `none`: Vitest before 4.1.0
  reads any non-empty value as "update all"), so by default Vitest writes no snapshot files, does
  not rewrite inline snapshots and writes no debug dump: a missing snapshot fails instead.
  The repo's own config or `.env` can still ask for updates (`test.update` wins over `CI`).
  `CI=true` would also make a committed `test.only` fail, so `--allowOnly` is passed and an
  `only` runs as a focused run
- NOT a sandbox. The rest of the environment is inherited, so tokens such as `GH_TOKEN`,
  `SSH_AUTH_SOCK` or `NPM_TOKEN` reach repo code, as with `py_test`; `CARGO_HOME` points at the
  real cargo home; Vitest config, `globalSetup` and setup files all execute repo code; tests can
  still write anywhere the account can. Plan admission rests on the annotation, not on isolation
- States: `passed`, `failed`, `no-tests` (not an error: no test file matched, or a `name`
  filter skipped every test), `error` (no report; a nonzero exit with tests that passed; or
  nothing ran under a nonzero exit with listed files or stderr output, e.g. a throwing
  `globalSetup` or an unhandled error. The output tail is shown; the json reporter prints no
  unhandled errors, so the tail can be empty and says so). Only failures
  are listed as `{file, name, message}` (a file that failed to load is `(file)`), at most 50
  (`failuresDropped` counts the rest), messages cut at 2000 chars, text bounded like every tool
- Timeout and abort kill the process group and return a failure; the scratch dirs are removed

## cargo

All nine run from the outermost `Cargo.toml` with `[workspace]` above `cwd` (else the nearest
manifest), default to `--all-features`, accept `package` (`-p`) and `toolchain` (`rustup run`),
set `CARGO_TERM_COLOR=never`, and serialize per workspace through the shared lock (keyed on
the workspace root, not the target dir); cargo's `Blocking waiting for file lock` line and
`Compiling` progress are relayed as updates. Every bare value the model supplies (`package`,
`features`, `bin`, ...) must be a plain identifier-ish token; `crates` for `cargo_add` may
also carry version requirements (`serde@^1`); filters only need to not start with `-`.
A relative `CARGO_TARGET_DIR` resolves against the workspace root. Criterion lookups honor
that environment variable, but do not consult `build.target-dir` from `.cargo/config.toml`.

Compile diagnostics (`cargo_check`, `cargo_clippy`, `cargo_build`, `cargo_doc`) come from
`--message-format=json-diagnostic-short`: keyed on `reason`, errors and warnings only, deduped
on (level, code, primary span, message) because cargo emits one copy per target, with the
~900-char `code.explanation` dropped and the first `suggested_replacement` shown. One
`file:line:col: level[code]: message` per finding, errors first, capped by `limit`. States
`clean`, `warnings` (exit 0 but counted), `errors`. A non-zero exit with no compiler errors
(manifest error, missing toolchain) is a tool failure with cargo's stderr.

- `cargo_check {all_targets?=true}` mirrors `make check`
- `cargo_clippy {pedantic?=true, fix?, deny_warnings?}` mirrors `make lint`
  (`--all-targets --all-features -- -W clippy::pedantic`); `fix` adds
  `--fix --allow-dirty --allow-staged`
- `cargo_fmt {check?=true}`: `cargo fmt --all -- --check --color never` (rustfmt colours
  even when piped); `Diff in <file>:<line>:` blocks give the file list
- `cargo_test {filter?, no_fail_fast?=true, doc?=true, retries?, nocapture?}`: `cargo nextest
  run` with a `pi-dev-tools` profile layered UNDER the repo's own nextest config via `--tool-config-file`
  (repo retries, slow timeouts and groups still apply), junit written to an absolute path in a
  per-call temporary directory, removed after the run. Report lookup is independent of
  `CARGO_TARGET_DIR`, Cargo's `build.target-dir` and nextest's `[store].dir` (nextest's store
  does not follow Cargo's target directory). A repo override of the `pi-dev-tools` profile's
  junit path is reported as missing output. `<failure>` and `<error>` both count, including nextest's
  self-closing ones with no message or body (a timeout or a silent nonzero exit); flaky retries do not.
  Failure reasons use the decoded `message` attribute, falling back to decoded `type` only when
  `message` is absent, so nextest's timeouts and silent exits still have a reason. Explicit empty
  messages remain empty. Then `cargo test --doc --no-fail-fast`, skipped (and said so) when a `filter` is set. A
  filterset expression (any of `( ) | & !` or a leading `not`) goes to `-E`, a bare string is
  a substring match.
  nextest's exits map to `passed`, `failed` (100), `no-tests` (4), `compile-error` (101).
  Passing tests are never listed; a doctest failure flips `passed` to `failed`
- `cargo_build {bin?, example?, release?}` returns the executables from `compiler-artifact`
- `cargo_run {bin?, example?, args?, stdin?, release?}`: stdin closed unless given, output
  capped; a non-zero exit is `nonzero-exit`, not a tool error, and only cargo's own
  `could not compile` counts as `compile-error` (a program may print `error:` and exit 101)
- `cargo_doc`: `--no-deps` with `RUSTDOCFLAGS=-D warnings`, like the docs gate
- `cargo_bench {bench?, filter?, save_baseline?, baseline?}`: reads criterion's
  `new/estimates.json` (ns) and `change/estimates.json` (fraction) written since the run
  started; baseline flags imply `--benches` because libtest harnesses reject them
- `cargo_add {crates, dev?, build?, features?, optional?, dry_run?}` reports added `name@version` values; inspect the manifest separately for its diff

Annotations: `cargo_check`, `cargo_test`, `cargo_doc` are read-only and admitted in Plan mode:
they make no direct edits, but run `build.rs`, proc macros and tests, which write `target/`.
`cargo_add` reaches the network; `cargo_clippy` and `cargo_fmt` have a rewriting mode, and
`cargo_build`, `cargo_run` and `cargo_bench` exist to produce or run binaries and baselines.
All nine are deferred (found via `search_tools`).

## Development

External tool implementations are not part of this package's coverage denominator.

```sh
make install
make -C packages/dev-tools check
make prek
```

The session fixtures use the canonical `@nredd/pi-test-lib/harness` and its resource loader,
built from the public Pi root SDK and `pi-ai`/`compat`, not a `/testing` export.
They exercise sessions using the stock Pi and typebox versions pinned in [package.json](package.json). Run the [repository checks](../../README.md#development) before release.

## Layout

- `src/core/` shared runner, output bounding, lock, result shaping
- `src/<group>/` one module per tool group, registered from `src/index.ts`
- `tests/<group>/` vitest, `tests/fixtures/<group>/` recorded real tool output
- `tests/scenarios/` the extension inside a real `AgentSession` (`@nredd/pi-test-lib/harness`):
  faux model tool calls, pi's validation, `tool_call` hooks, the real `bash` tool and result
  serialization. Run under Vitest on both Node and Bun

## Changelog fragments

Add `changes/<issue>.<category>.md` instead of editing the shared Unreleased block.
Use the [one-line fragment grammar](https://github.com/nredd/pi-harness/blob/main/packages/subagents/README.md#changelog-fragments), including
its matching issue link. From the repository root, `make check-contracts` validates
all packages and `make fold-changelog PACKAGE=dev-tools` folds this package only.
See the [release contract](https://github.com/nredd/pi-harness/blob/main/docs/releases.md#changelog-fragments).

The #932 migration preserves 1 historical bullet: 1 exact bullet moves to a fragment
and 0 remain in `CHANGELOG.md`. The formerly ungrouped layout change uses `changed`.
Historical attribution and released sections are unchanged; no issue IDs are invented.
