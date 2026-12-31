# Share package recipes here. Only a root invocation can access the repository checks.
ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
PYTHON := uv run --no-sync python
HOST = $(shell node -p '(process.platform==="darwin"?"macos":process.platform==="win32"?"windows":"linux")+"-"+process.arch')
unexport HOST
.NOTPARALLEL:

ifneq ($(CURDIR),$(ROOT))
.DEFAULT_GOAL := check
.PHONY: check contract

check:
	npm run check
	$(EXTRA_CHECKS)

# Collect package Python reports with paths relative to the same checkout on every host.
PYTHON_CHECK = (cd "$(ROOT)" && COVERAGE_FILE=packages/$(PACKAGE)/coverage/.coverage \
	$(PYTHON) -m pytest packages/$(PACKAGE)/tests --cov=packages/$(PACKAGE)/$(PYTHON_SOURCE) \
	--cov-report=term-missing --cov-report=json:packages/$(PACKAGE)/coverage/python.json)

# Install exactly the supplied bytes in a fresh consumer outside the monorepo.
# Keep the stock host and its peers at the versions used for development.
PI_VERSION := $(shell node -p 'require("../../package.json").overrides["@earendil-works/pi-coding-agent"]')
PEERS = @earendil-works/pi-coding-agent@$(PI_VERSION) typebox@$(shell node -p 'require("../../package-lock.json").packages["node_modules/typebox"].version')
CONSUME = node --input-type=module -e '\
	import assert from "node:assert/strict"; \
	import {existsSync, readFileSync, realpathSync} from "node:fs"; \
	import {DefaultResourceLoader, SettingsManager} from "@earendil-works/pi-coding-agent"; \
	const dir = process.cwd()+"/node_modules/@nredd/pi-$(PACKAGE)"; \
	const manifest = JSON.parse(readFileSync(dir+"/package.json","utf8")); \
	const loader = new DefaultResourceLoader({cwd:process.cwd(),agentDir:process.cwd()+"/agent", \
		noContextFiles:true,settingsManager:SettingsManager.inMemory({packages:[dir]})}); \
	await loader.reload(); \
	const {extensions,errors,warnings} = loader.getExtensions(); \
	assert.deepEqual(errors, []); assert.deepEqual(warnings, []); \
	assert.deepEqual(extensions.map(e=>e.resolvedPath),manifest.pi.extensions.map(p=>realpathSync(dir+"/"+p))); \
	$(EXTRA_ASSERTIONS)'

contract:
	@test -f "$(TARBALL)" || { echo "Supply TARBALL with the path to the packed workspace"; exit 1; }
	@set -eu; tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; cd "$$tmp"; \
	printf '%s\n' '{"private":true,"type":"module"}' > package.json; \
	npm install --ignore-scripts --no-fund --no-audit "$(abspath $(TARBALL))" $(PEERS); \
	export HOME="$$tmp" PI_CODING_AGENT_DIR="$$tmp/agent"; \
	$(CONSUME)

else # root
.DEFAULT_GOAL := help
PACKAGES := $(patsubst packages/%/package.json,%,$(wildcard packages/*/package.json))
PACKS := $(ROOT)/artifacts/archives
.PHONY: help install harness-install harness-config harness-doctor check prek check-packages check-contracts check-integration check-context check-scripts check-coverage fold-changelog clean

help:
	@printf '%s\n' 'make install           Install developer tools and register prek' \
		'make harness-install PREFIX=<new-directory>   Build HEAD for dotfiles' \
		'make harness-config AGENT_DIR=<directory> [PLAN_ACCESS=<file>] [WSL_HOST=<file>]   Apply the preset offline' \
		'make harness-doctor    Inspect the installed checkout and Pi settings' \
		'make check             Run every local verification' \
		'make prek              Run all hooks against all files' \
		'make check-contracts   Check package boundaries, changelogs and tarballs' \
		'make check-packages    Test each package and its external consumer' \
		'make check-integration Load all checkout extensions together' \
		'make check-context     Fail when a simulated fleet wastes context' \
		'make check-scripts     Run Python tests' \
		'make check-coverage    Validate the collected reports' \
		'make fold-changelog PACKAGE=<directory>'

harness-install:
	@$(PYTHON) -m scripts.installer install $(if $(PREFIX),--prefix "$(PREFIX)") $(INSTALL_ARGS)

harness-config:
	@test -n "$(AGENT_DIR)" || { echo 'Set AGENT_DIR to the destination Pi agent directory' >&2; exit 2; }
	@.venv/bin/python -EsB -m scripts.installer configure --agent-dir "$(AGENT_DIR)" $(if $(PLAN_ACCESS),--plan-access "$(PLAN_ACCESS)") $(if $(WSL_HOST),--wsl-host "$(WSL_HOST)") $(if $(LINK),--link "$(LINK)")

harness-doctor:
	@.venv/bin/python -IB scripts/doctor.py $(DOCTOR_ARGS)

install:
	npm ci --include=dev --ignore-scripts --no-audit --no-fund
	npm run build
	uv sync
	# prek's default in a linked worktree is worktree scope, which needs Git 2.54.
	prek install --scope repo -c .pre-commit-config.yml
	# prek can succeed with only a `hook.*` registration, which Git before 2.54 ignores.
	@hook=$$(git rev-parse --git-path hooks/pre-commit); \
	{ test -x "$$hook" && grep -q hook-impl "$$hook"; } || git hook list pre-commit >/dev/null 2>&1 || \
	{ echo 'This Git will not run the hook: run `prek uninstall --scope repo`, then `make install` again' >&2; exit 1; }

# Only full local checks consume the archives. Keep ordinary staged hooks free of native compilation.
check check-packages: export BUILD_ARCHIVES := 1
check: prek
	$(MAKE) check-packages REUSE_ARCHIVES=1
	$(MAKE) check-integration check-context check-scripts check-coverage

prek:
	prek run -c .pre-commit-config.yml --all-files

# prek hides unstaged edits at commit time. Copy tracked files only, never existing dist outputs.
check-contracts:
	$(PYTHON) -m scripts.packages check
	@set -eu; tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
	git ls-files -z | tar --null -T - -cf - | tar -xf - -C "$$tmp"; \
	ln -s "$(ROOT)/node_modules" "$$tmp/node_modules"; \
	mkdir "$$tmp/archives"; \
	if [ "$${BUILD_ARCHIVES:-}" = 1 ]; then (cd "$$tmp" && npm run build -w packages/computer-use); fi; \
	(cd "$$tmp" && npm pack --silent --workspaces --pack-destination "$$tmp/archives"); \
	$(PYTHON) -m scripts.packages archive "$$tmp/archives"; \
	mkdir -p artifacts; rm -rf "$(PACKS)"; mv "$$tmp/archives" "$(PACKS)"

check-packages:
	$(if $(REUSE_ARCHIVES),,$(MAKE) check-contracts)
	@set -eu; for name in $(PACKAGES); do \
		$(MAKE) -C packages/$$name check contract TARBALL="$$(echo "$(PACKS)"/nredd-pi-$$name-*.tgz)"; \
	done

CONTEXT_TESTS := tests/integration/context-efficiency.test.ts tests/integration/context-compaction.test.ts
check-integration:
	node packages/test-lib/src/run-vitest.ts node --config tests/vitest.config.ts --coverage --reporter=verbose \
		$(addprefix --exclude ,$(CONTEXT_TESTS))
	node packages/test-lib/src/run-vitest.ts bun --config tests/vitest.config.ts --reporter=verbose \
		--coverage.reportsDirectory=artifacts/reports-integration-local/bun $(addprefix --exclude ,$(CONTEXT_TESTS))

# The fleet runs in child processes, so there is no coverage to collect.
check-context:
	@set -e; for engine in node bun; do \
		node packages/test-lib/src/run-vitest.ts $$engine --config tests/vitest.config.ts --reporter=verbose \
			--coverage.enabled=false $(CONTEXT_TESTS); \
	done

check-scripts:
	$(PYTHON) -m pytest tests --ignore=tests/test_private_probe_addresses.py --cov=scripts --cov-report=term-missing --cov-report=json:artifacts/reports-scripts-local/scripts.json

check-coverage:
	@for name in $(PACKAGES); do ln -sfn ../packages/$$name/coverage artifacts/reports-$$name-$(HOST)-local; done
	$(PYTHON) -m scripts.coverage $(HOST)

fold-changelog:
	$(PYTHON) -m scripts.packages fold "$(PACKAGE)"

clean:
	rm -rf artifacts packages/*/coverage packages/*/dist
endif
