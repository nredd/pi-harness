PACKAGE := preset
include ../../Makefile

PYTHON_SOURCE := skills/ship-issue
EXTRA_CHECKS = $(PYTHON_CHECK)

EXTRA_ASSERTIONS = assert(loader.getSkills().skills.some(s=>s.name==="code-review")); \
	assert(loader.getPrompts().prompts.some(p=>p.name==="orchestrator")); \
	assert(loader.getThemes().themes.some(t=>t.name==="belafonte-day"));
