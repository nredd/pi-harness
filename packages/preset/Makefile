PACKAGE := preset
include ../../Makefile

EXTRA_CHECKS = cd "$(ROOT)" && COVERAGE_FILE=packages/preset/coverage/.coverage $(PYTHON) -m pytest packages/preset/tests \
	--cov=packages/preset/skills/ship-issue --cov-report=term-missing \
	--cov-report=json:packages/preset/coverage/sweep.json

EXTRA_ASSERTIONS = assert(loader.getSkills().skills.some(s=>s.name==="code-review")); \
	assert(loader.getPrompts().prompts.some(p=>p.name==="orchestrator")); \
	assert(loader.getThemes().themes.some(t=>t.name==="belafonte-day"));
