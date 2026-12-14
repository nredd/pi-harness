.PHONY: help build verify-root-overrides install install-owned check check-commits check-ts check-scripts check-coverage check-integration check-probes check-providers check-import-audit check-package-contracts check-plan-mode-package-contract check-computer-use-package-contract check-subagents-package-contract check-todo-package-contract check-dynamic-workflows-package-contract check-memory-package-contract check-deferred-context-package-contract check-dev-tools-package-contract check-session-kit-package-contract check-subscription-router-package-contract check-resource-sampler-contract release-manifest clean check-web-access-package-contract

# One Python gate: ruff, ty, then pytest across cores (`--dist loadfile` keeps each test file on one worker)
# with branch-measured LCOV written under `<dir>/coverage/python/` for `scripts/coverage_accounting.py`.
# $(1) project dir, $(2) extra uv flags, $(3) pytest paths, $(4) --cov source,
# $(5) LCOV option override, $(6) optional post-pytest suffix, $(7) optional pre-pytest commands.
define PY_GATE
cd $(1) && uv run --locked $(2) ruff format --check . && uv run --locked $(2) ruff check --no-fix --ignore-noqa . && uv run --locked $(2) ty check
cd $(1) || exit $$?; $(7) uv run --locked $(2) pytest $(3) -n 2 --dist loadfile -p no:cacheprovider --cov=$(4) --cov-branch $(or $(5),--cov-report=lcov:coverage/python/lcov.info) --cov-report=term:skip-covered --cov-fail-under=100$(6)
endef

help:  ## List targets
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-24s\033[0m %s\n", $$1, $$2}'

# Standard library only, so the stock root override check runs before `uv sync`.
verify-root-overrides:  ## Verify stock root overrides and lock metadata against the reviewed upstream pin
	PYTHONPATH=release python3 -m pi_release.release --verify-root-overrides --root .

install: install-owned  ## Install everything `make check` needs

install-owned: verify-root-overrides  ## Verify root core overrides, install owned dependencies (npm ci --ignore-scripts, uv sync --locked), then `make build`
	env -u GH_TOKEN npm ci --ignore-scripts
	$(MAKE) build
	cd release && env -u GH_TOKEN uv sync --locked
	cd tests/integration && env -u GH_TOKEN uv sync --locked
	$(MAKE) install-lint-tools

.PHONY: install-lint-tools check-native-lint
install-lint-tools:  ## Bootstrap checksum-pinned shellcheck/actionlint/PowerShell/PSScriptAnalyzer in .native-lint (no global installs)
	env -u GH_TOKEN uv run --locked --project tests/integration python scripts/native_lint.py bootstrap

check-native-lint:  ## Statically lint tracked shell/workflow/PowerShell sources; absent or wrong-version tools fail closed
	uv run --locked --project tests/integration python scripts/native_lint.py check

build:  ## Build every generated `dist/` (gitignored; `pi.extensions`, the `local` stack and inprocess tests load it). Needs `npm ci` first
	env -u GH_TOKEN npm run build

check: check-commits check-ts check-scripts check-integration  ## Owned-code gates only (NOT the full stack)
	$(MAKE) check-coverage

check-commits:  ## Validate the complete PR/push commit range, or the latest local commit (COMMIT_RANGE overrides)
	node scripts/check-commit-messages.mjs

check-ts:  ## Test temp and toMatchObject regex contracts, Biome, tsc and Vitest (WORKSPACES can narrow the workspace checks)
	node scripts/check-test-tempdirs.mjs "$(or $(BASE),origin/main)"
	node scripts/check-test-matchers.ts
	PATH="$$PATH:$${HOME}/.pi/agent/bin" npm run check$(foreach workspace,$(WORKSPACES), --workspace=$(workspace))

SWEEP_GUARD := ../packages/preset/skills/ship-issue/sweep_guard.py

check-scripts: check-changelog-fragments check-native-lint  ## Format/lint/type/tests for scripts/ (real disposable git repos), then the package layout gate (allowlist may only shrink vs BASE; unset or empty BASE means origin/main)
	$(MAKE) build
	$(MAKE) check-scripts-python
	uv run --locked --project tests/integration python scripts/package_contracts.py --packed-files-only
	uv run --locked --project tests/integration python scripts/package_layout.py --compare-ref "$(or $(BASE),origin/main)"
	$(MAKE) check-import-audit

# Only publish fresh coverage. Report after a pytest failure without masking its status.
SCRIPT_COVERAGE_BEFORE_TEST = rm -f .coverage .coverage.* coverage/python/lcov.info \
	../packages/preset/coverage/sweep-guard/lcov.info || exit $$?; pytest_rc=0;
SCRIPT_COVERAGE_AFTER_TEST =  || pytest_rc=$$?; report_rc=0; \
	if [ -f .coverage ]; then $(MAKE) -C "$(CURDIR)" report-script-coverage || report_rc=$$?; \
	elif [ "$$pytest_rc" -eq 0 ]; then printf "%s\n" "pytest produced no fresh coverage" >&2; report_rc=1; fi; \
	if [ "$$pytest_rc" -ne 0 ]; then exit "$$pytest_rc"; fi; exit "$$report_rc"

.PHONY: check-scripts-python
check-scripts-python:
	cd scripts && uv run --locked --project ../tests/integration ruff format --check --line-length 88 --target-version py38 $(SWEEP_GUARD)
	cd scripts && uv run --locked --project ../tests/integration ruff check --config pyproject.toml --no-fix --ignore-noqa --target-version py38 $(SWEEP_GUARD)
	cd scripts && uv run --locked --project ../tests/integration ty check --python-version 3.8 $(SWEEP_GUARD)
	$(call PY_GATE,scripts,--project ../tests/integration,,. --cov=../packages/preset/skills/ship-issue,--cov-report=,$(SCRIPT_COVERAGE_AFTER_TEST),$(SCRIPT_COVERAGE_BEFORE_TEST))

# Render from each source root; an SF tied to the producer checkout cannot replay in fan-in.
.PHONY: report-script-coverage
COVERAGE_REPORT ?= uv run --locked --project "$(CURDIR)/tests/integration" coverage
report-script-coverage:
	@scripts_rc=0; \
	(cd scripts && $(COVERAGE_REPORT) lcov --data-file=.coverage --omit='*/ship-issue/sweep_guard.py' -o coverage/python/lcov.info) || scripts_rc=$$?; \
	(cd packages/preset && $(COVERAGE_REPORT) lcov --data-file=../../scripts/.coverage --include='*/ship-issue/sweep_guard.py' -o coverage/sweep-guard/lcov.info) || exit $$?; \
	exit "$$scripts_rc"

# Unset BASE: compare against where HEAD diverged from origin/main. Any explicit BASE, even empty, is passed unchanged.
check-coverage:  ## Account for existing reports without running any tests; compare budgets to BASE, else HEAD's merge base with origin/main; COVERAGE_OS=darwin|linux names the reports' OS, COVERAGE_HOST the CI host class, COVERAGE_SKIPPED_GATES the gates the CI plan skipped
	uv run --locked --project tests/integration python scripts/coverage_accounting.py $(if $(filter undefined,$(origin BASE)),--compare-ref origin/main,--base "$(BASE)")$(if $(COVERAGE_OS), --os "$(COVERAGE_OS)")$(if $(COVERAGE_HOST), --host "$(COVERAGE_HOST)")$(if $(COVERAGE_SKIPPED_GATES), --skipped-gates "$(COVERAGE_SKIPPED_GATES)")

check-integration:  ## Integration and release units; no real pi or scenarios
	$(call PY_GATE,release,,-c pyproject.toml ../tests/integration/tests,pi_release)
	$(call PY_GATE,tests/integration,,tests,harness)
	$(MAKE) check-probes
	$(MAKE) check-providers

check-probes:  ## Offline probes: Biome + strict tsc, then independent Node/V8 and Bun/Istanbul coverage on the same explicit tests
	node_modules/.bin/biome check tests/integration/probes
	node_modules/.bin/tsc -p tests/integration/probes/tsconfig.probes.json
	@sandbox=$$(mktemp -d); trap 'rm -rf "$$sandbox"' EXIT; \
	cd tests/integration/probes && env -i PATH="$$PATH" HOME="$$sandbox" PI_OFFLINE=1 PI_NO_LOCAL_LLM=1 \
	  node ../../../scripts/run-vitest.ts node --coverage
	@sandbox=$$(mktemp -d); trap 'rm -rf "$$sandbox"' EXIT; \
	cd tests/integration/probes && env -i PATH="$$PATH" HOME="$$sandbox" PI_OFFLINE=1 PI_NO_LOCAL_LLM=1 \
	  node ../../../scripts/run-vitest.ts bun

check-providers:  ## Synthetic providers and auth preloads Biome on the directory + strict tsc, then Vitest on the config's explicit test files (no glob)
	node_modules/.bin/biome check tests/integration/providers
	node_modules/.bin/tsc -p tests/integration/providers/tsconfig.providers.json
	cd tests/integration/providers && node ../../../scripts/run-vitest.ts node --coverage
	cd tests/integration/providers && node ../../../scripts/run-vitest.ts bun

check-import-audit:  ## Offline import audit: Biome + strict tsc, then independent Node/V8 and Bun/Istanbul coverage against the real TypeScript parser
	node_modules/.bin/biome check scripts/*.ts scripts/*.mjs scripts/tests/*.ts scripts/tests/*.mjs
	node --check scripts/router_contract.mjs
	node_modules/.bin/tsc -p scripts/tsconfig.import-audit.json
	@sandbox=$$(mktemp -d); trap 'rm -rf "$$sandbox"' EXIT; \
	cd scripts && env -i PATH="$$PATH" HOME="$$sandbox" PI_OFFLINE=1 PI_NO_LOCAL_LLM=1 \
	  node run-vitest.ts node --coverage
	@sandbox=$$(mktemp -d); trap 'rm -rf "$$sandbox"' EXIT; \
	cd scripts && env -i PATH="$$PATH" HOME="$$sandbox" PI_OFFLINE=1 PI_NO_LOCAL_LLM=1 \
	  node run-vitest.ts bun --coverage.reportsDirectory=scripts/coverage/bun

check-package-contracts: check-resource-sampler-contract  ## Pack, audit, install and exercise each @nredd/pi-* tarball alone through exact stock Pi 1.9.0, plus audit+install of the packed preset (npm registry on first run)
	cd scripts && uv run --locked --project ../tests/integration python package_contracts.py $(if $(REPORT),--report $(REPORT))
	cd scripts && uv run --locked --project ../tests/integration python package_contracts.py --audit-preset $(if $(REPORT),--report $(basename $(REPORT))-preset.json)

check-resource-sampler-contract:  ## Pack, audit, install and exercise the independent ESM resource library
	npm run build --workspace @nredd/pi-resource-sampler
	cd scripts && uv run --locked --project ../tests/integration python package_contracts.py --audit-resource-sampler $(if $(REPORT),--report $(basename $(REPORT))-resource-sampler.json)

check-plan-mode-package-contract:  ## Packed @nredd/pi-plan-mode through exact stock Pi 1.9.0
	cd scripts && uv run --locked --project ../tests/integration python stock_package_contract.py --package @nredd/pi-plan-mode $(if $(REPORT),--report $(REPORT))

check-computer-use-package-contract:  ## Packed @nredd/pi-computer-use through exact stock Pi; postinstall and native desktop behavior are reported NOT RUN
	cd scripts && uv run --locked --project ../tests/integration python stock_package_contract.py --package @nredd/pi-computer-use $(if $(REPORT),--report $(REPORT))

check-subagents-package-contract:  ## Packed @nredd/pi-subagents (+ croner/nanoid from the npm registry) through exact stock Pi 1.9.0, incl. one faux `Agent` call
	cd scripts && uv run --locked --project ../tests/integration python stock_package_contract.py --package @nredd/pi-subagents $(if $(REPORT),--report $(REPORT))

check-todo-package-contract:  ## Packed @nredd/pi-todo through exact stock Pi 1.9.0
	cd scripts && uv run --locked --project ../tests/integration python stock_package_contract.py --package @nredd/pi-todo $(if $(REPORT),--report $(REPORT))

check-dynamic-workflows-package-contract:  ## Packed @nredd/pi-dynamic-workflows through exact stock Pi 1.9.0 (child agent run and invalid script)
	cd scripts && uv run --locked --project ../tests/integration python stock_package_contract.py --package @nredd/pi-dynamic-workflows $(if $(REPORT),--report $(REPORT))

check-memory-package-contract:  ## Packed @nredd/pi-memory through exact stock Pi 1.9.0, incl. a real write, read and rejected forget
	cd scripts && uv run --locked --project ../tests/integration python stock_package_contract.py --package @nredd/pi-memory $(if $(REPORT),--report $(REPORT))

check-deferred-context-package-contract:  ## Packed @nredd/pi-deferred-context-engine through exact stock Pi 1.9.0, incl. real search_tools discovery, pinning, deny-list and invalid-parameter calls
	cd scripts && uv run --locked --project ../tests/integration python stock_package_contract.py --package @nredd/pi-deferred-context-engine $(if $(REPORT),--report $(REPORT))

check-web-access-package-contract:  ## Packed @nredd/pi-web-access through exact stock Pi 1.9.0
	cd scripts && uv run --locked --project ../tests/integration python stock_package_contract.py --package @nredd/pi-web-access $(if $(REPORT),--report $(REPORT))

check-dev-tools-package-contract:  ## Packed @nredd/pi-dev-tools through exact stock Pi 1.9.0, incl. real git_status/resource_snapshot calls
	cd scripts && uv run --locked --project ../tests/integration python stock_package_contract.py --package @nredd/pi-dev-tools $(if $(REPORT),--report $(REPORT))

check-session-kit-package-contract:  ## Packed @nredd/pi-session-kit through exact stock Pi 1.9.0, incl. monitor and stats
	cd scripts && uv run --locked --project ../tests/integration python stock_package_contract.py --package @nredd/pi-session-kit $(if $(REPORT),--report $(REPORT))

check-subscription-router-package-contract:  ## Packed @nredd/pi-subscription-router through exact stock Pi 1.9.0, incl. routing
	cd scripts && uv run --locked --project ../tests/integration python stock_package_contract.py --package @nredd/pi-subscription-router $(if $(REPORT),--report $(REPORT))

.PHONY: check-changelog-fragments fold-changelog
check-changelog-fragments:  ## Validate enrolled fragment names, issue attribution, bullets and fold inputs without writing
	uv run --locked --project tests/integration python scripts/changelog_fragments.py

fold-changelog: check-changelog-fragments  ## Explicitly fold enrolled fragments into Unreleased, without publishing or releasing
	uv run --locked --project tests/integration python scripts/changelog_fragments.py --fold

release-manifest:  ## Generate release/manifests/<release-id>.json from package manifests
	cd scripts && uv run --locked --project ../tests/integration python release_manifest.py $(ARGS)

clean:  ## Remove caches and build output
	rm -rf node_modules tests/integration/.venv
	find packages tests release scripts -type d \( -name __pycache__ -o -name .pytest_cache -o -name .ruff_cache -o -name .ty_cache \) -prune -exec rm -rf {} +
