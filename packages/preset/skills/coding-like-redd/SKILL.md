---
name: coding-like-redd
description: Redd's Python, Rust and TypeScript coding standards -- tooling (uv/ruff/ty; cargo/clippy/nextest; Node/npm/Bun/biome/tsc/vitest), the 100% coverage gate, code style rules, error/logging/subprocess conventions, and required-project-file templates (including Makefiles). Load whenever writing, reviewing, editing, or scaffolding Python, Rust or TypeScript code, or asked about Redd's coding standards, in ANY project.
---

## Cross-language

- Design: use the `codebase-design` skill for module, interface and seam vocabulary and the `tdd` skill for the red -> green loop and where tests go
- Docs, three rules: one home per fact (link to it, never restate it), examples checked against the source they describe, and every export documented
- Coverage: every owned source line, function and branch is covered, 100%, enforced in the gate. Matrix testing (OS, interpreter versions) lives in the `.github` workflows and actions, not in local tooling. Never waive a gap (`# pragma: no cover` and its equivalents); write the test or delete the dead code. Worked example: `docs/coverage.md` in `nredd/pi-harness`

## Python Development

### Tooling (Astral Ecosystem)
- **Package Manager**: `uv` for all dependency management
- **Formatting & Linting**: `ruff` -- single tool for both
- **Type Checking**: `ty`. Not mypy, not pyright
- **Testing**: `pytest` with branch coverage held at 100% (see Coverage below)

### Code Standards
- PEP 604 unions only: `str | None`, `list[str]`, `dict[str, Any]`. Never `Optional[]`,
  `Union[]`, `typing.List` -- including inside docstrings, which drift because nothing
  enforces agreement with the signature
- `from __future__ import annotations` at the top of every new module
- Annotate every return, including `-> None`
- Follow PEP 8 strictly
- Module order: docstring, `__future__`, stdlib, third-party, first-party,
  `LOGGER = logging.getLogger(__name__)`, compiled regex and SCREAMING constants, code
- Module docstrings carry a `References:` list of links to whatever upstream tool or spec
  the module models
- Docstrings use my form, not Google or NumPy: `Parameters:` / `Returns:` / `Raises:`,
  repeating types even though they are annotated. Private helpers get docstrings too.
  Pydantic models do not -- `description=` on the field is the doc
- Imports at module top. The only two acceptable local imports are breaking a cycle and
  deferring genuine import cost. Comment which one it is
- Compile regex once at module level, `SCREAMING_CASE`. Never `re.compile` in a loop
- `pathlib` only. `Path(str(x)).resolve()`, then check `.exists()` / `.is_file()`
- Pick the container deliberately: Pydantic `BaseModel` for validated or serialized data,
  `TypedDict` for a function's return shape, `@dataclass(frozen=True)` for internal
  holders, `StrEnum` for closed string sets
- `dict` merge with `|` and `|=`, never `.update()` in an expression. Order-preserving
  dedup is `list(dict.fromkeys(...))`
- `TODO(redd):` and `NOTE(redd):` are the only marker forms. No FIXME, HACK, or XXX, no
  bare `TODO`. A bare issue URL as the body is fine, so is candid self-criticism
- My abbreviations: `cfg` (never `config`), `ti`, `ws`, `env`, `opts`, `cmd`

### Never Waive, Fix
- Never add `# noqa` or `# type: ignore`. I configure both to be ignored outright
  (`ruff check --fix --ignore-noqa`, ty `respect-type-ignore-comments = false`). Fix the
  source. If a rule is genuinely wrong, change the config and say so
- Never widen an exclude or ignore list to make a check pass. Tighten the gate, then fix
  the code to clear it
- Every lint exception carries a written reason for why it exists

### Errors, Logging, Validation
- Guard clauses open every function. Validate, coerce, then re-validate
- Backtick identifiers inside message strings. Single-quote interpolated VALUES so an
  empty string is visible: `f"Path does not exist: '{source_path}'"`
- Exception choice is semantic, respect it. `ValueError` / `TypeError` /
  `FileNotFoundError` mean bad input and the caller is at fault. Domain-retryable and
  domain-fatal failures get distinct types. Never `raise Exception` in new code
- Wrap and re-raise with `from e`. The new message names the operation and interpolates
  the original
- Module-level `LOGGER`, never `print`. **f-strings in log calls are the house style --
  do not "fix" them to `%s` lazy formatting.** Use levels with intent
- Validate before expensive work starts, not after

### Shell-out and Subprocess
- Logic goes in Python, never in the shell string. Evaluate every conditional, loop,
  retry, and parse in Python and interpolate the result:
  `{"set -e" if self.exit_on_error else ""}`. No branching inside embedded shell
- Build args as `list[str]` and join at the very end with `shlex.join`. `shlex.quote`
  anything interpolated. Optional flags via `*([flag] if cond else [])` so the command
  stays one expression
- `textwrap.dedent` for any embedded script block
- Absolute binary paths always (`/usr/bin/find . -type f`). `$PATH` is not trusted
- When `stdout` is parsed (e.g. JSON or structured lines), never merge `stderr` into `stdout`
  (`stderr=subprocess.STDOUT`): use `subprocess.run(..., capture_output=True, text=True, check=False)`,
  parse `stdout` only, and report exit status plus `stderr` on failure. Use
  `subprocess.check_output(..., text=True, stderr=subprocess.STDOUT)` with list-form args only for
  combined diagnostic logs. `shell=True` only for a genuine pipeline

### Required Project Files
1. **pyproject.toml** -- comprehensive, including `[tool.ruff]`, `[tool.ty]`, `[tool.coverage]`
2. **README.md** -- kept current with installation, usage, examples
3. **Makefile** -- developer convenience commands (template below)
4. **tests/** -- unit tests with real coverage

`src/` layout is right for a distributable library. A flat package layout is fine for
applications and DAG or automation repos. Do not impose `src/` where it buys nothing.

### Coverage (Python)
- 100% of `src/`, lines AND branches, `fail_under` enforced so a drop fails the gate, never reported-only
- No `# pragma: no cover` and no widening `omit`; both are waivers. Cover the path or remove it
- Config lives in `pyproject.toml`:

```toml
[tool.coverage.run]
branch = true
source = ["src"]

[tool.coverage.report]
fail_under = 100
show_missing = true
skip_covered = true
```

### Makefile Template for Python
```makefile
.PHONY: help install format lint fix type test clean all

help:
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'

install:  ## Install dependencies with uv
	uv sync --all-extras

format:  ## Format code with ruff
	uv run ruff format .

lint:  ## Lint without modifying files (what CI runs)
	uv run ruff format --check .
	uv run ruff check . --ignore-noqa

fix:  ## Apply safe lint fixes in place
	uv run ruff check . --fix --ignore-noqa

type:  ## Type check with ty
	uv run ty check

test:  ## Run tests with pytest, failing under 100% line and branch coverage
	uv run pytest -v --cov=src --cov-branch --cov-fail-under=100 --cov-report=term-missing

clean:  ## Clean artifacts
	rm -rf .pytest_cache .ruff_cache .coverage dist build *.egg-info
	find . -type d -name __pycache__ -exec rm -rf {} +

all: lint type test  ## Run the full gate (what CI runs)
```

## Rust Development

### Tooling
- **Formatter**: `rustfmt` with rustfmt.toml config
- **Linter**: `clippy` at pedantic level
- **Testing**: `cargo test` and `cargo nextest` (preferred)
- **Documentation**: `cargo doc` must build without warnings
- **Coverage**: `cargo-llvm-cov` with `nextest`, 100% of lines, functions and regions in `src/`
- **Additional Tools**: cargo-deny, cargo-outdated

### Code Standards
- No `unwrap()` or `expect()` in production code; propagate typed errors with `?` and `Result`/`Option`
- Document every public item and module with `///` and `//!` (`cargo doc --no-deps` must build warning-free)
- Prefer borrowed slices (`&str`, `&[T]`), iterators, and `async`/`await` over unnecessary allocations or blocking I/O
- Encode invariants in types (newtypes, enums, typestates) instead of primitive strings or booleans
- Never silence clippy with `#[allow(...)]` without a written reason; fix the source or change the workspace lint config

### Required Project Files
1. **Cargo.toml** -- complete project configuration
2. **README.md** -- kept current
3. **Makefile** -- developer convenience commands (template below)
4. **rustfmt.toml** -- formatting configuration
5. **tests/** -- integration tests
6. **examples/** -- usage examples
7. **benches/** -- benchmarks for performance-critical code

### Coverage (Rust)
- `cargo llvm-cov nextest --all-features --no-report`, then export JSON with `cargo llvm-cov report --no-default-ignore-filename-regex --json` so test modules inside `src/` are counted too
- A small script (`scripts/coverage-check.sh`, `jq` over the JSON) fails unless every file under `src/` has covered == count for lines, functions and regions. Exact per-file counts, not an aggregate percentage a big file can hide behind
- Run `make coverage` in the gate and in CI; upload the reports as an artifact

### Makefile Template for Rust
```makefile
.PHONY: help build test fmt fmt-check lint doc check coverage clean all

help:
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'

build:  ## Build the project
	cargo build

test:  ## Run tests (doctests included)
	cargo nextest run --all-features
	cargo test --doc --all-features

fmt:  ## Format code in place
	cargo fmt --all

fmt-check:  ## Check formatting without modifying files (what CI runs)
	cargo fmt --all -- --check

lint:  ## Run clippy
	cargo clippy --all-targets --all-features -- -W clippy::pedantic

doc:  ## Build documentation
	cargo doc --no-deps --all-features

check:  ## Fast compile check
	cargo check --all-targets --all-features

coverage:  ## Enforce 100% line, function and region coverage of src/ (needs cargo-llvm-cov)
	cargo llvm-cov clean --workspace
	cargo llvm-cov nextest --all-features --no-report
	mkdir -p coverage
	cargo llvm-cov report --no-default-ignore-filename-regex --json --output-path coverage/coverage.json
	scripts/coverage-check.sh coverage/coverage.json src

clean:  ## Clean artifacts
	cargo clean

all: fmt-check lint check test doc coverage  ## Run the full gate (what CI runs)
```

## TypeScript Development

Derived from the `nredd/pi-harness` monorepo's own tooling. Match a repo's existing setup when it differs.

### Tooling
- **Runtime / package manager**: Node with npm workspaces for owned packages; Bun only where the code must also run under it (the suites run on both engines, e.g. `test` and `test:bun` scripts). Commit `package-lock.json`, install with `npm ci --ignore-scripts`
- **Formatting & Linting**: `biome` (one `biome.json` at the root, schema version pinned to the installed one), recommended rules plus `useConst`, `useShorthandFunctionType`, `noReExportAll`. Tabs, line width 120, double quotes, organized imports. `biome check .` for the gate, `biome check --write .` for the fix target
- **Type Checking**: `tsc --noEmit` against a shared `tsconfig.base.json`: `strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly` (no enums or parameter properties), `moduleResolution: bundler`, `allowImportingTsExtensions`
- **Testing**: `vitest` with Istanbul or V8 coverage; pin every tool to an exact version, no `^` ranges

### Code Standards
- ESM only (`"type": "module"`), `.ts` extensions in relative imports, `import type` for types
- Every export carries a TSDoc comment; no `any`, and no `@ts-ignore`, `@ts-expect-error` or `// biome-ignore` waivers: fix the source or change the config and say so
- `unknown` plus a narrowing guard at boundaries; validate external data before use. Throw `Error` subclasses with a message naming the operation and the offending value, and keep the original as `cause`
- Use `node:` prefixed built-ins, `node:assert/strict` for assertions in plain scripts, and prefer the standard library over a dependency

### Coverage (TypeScript)
- 100% of owned `src/` lines, functions, branches AND statements. `nredd/pi-harness` (`docs/coverage.md`) enforces it from `lcov` plus `json-summary` reports against an accounting policy with a zero-uncovered cap per signal, so a regression fails CI
- A standalone package sets `coverage.thresholds` (lines, functions, branches, statements) to 100 in `vitest.config.ts`. Where code ships on both Node and Bun, cover it on both engines

### Required Project Files
1. **package.json** -- exact-pinned dependencies and `lint`, `format`, `typecheck`, `test` and `check` scripts, where `check` runs all of them
2. **biome.json**, **tsconfig.json** (extending the shared base), **vitest.config.ts**
3. **README.md** -- kept current; **tests/** -- tests beside the package, at its public seams
