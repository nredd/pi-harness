import { definePackageConfig } from "../../../scripts/vitest-package.ts";

// Built-package probe, run only by `scenarios/candidate/test_core_compaction.py` (needs `make build`),
// so it stays out of `vitest.config.ts`'s `check-probes` list. Never run with coverage: it is a test, not owned source (`probes-compaction` is pending/excluded in `coverage/policy.json`).
const config = definePackageConfig("probes-compaction", {
	provider: "v8",
	test: {
		include: ["compaction-children.test.ts"],
		pool: "forks",
		maxWorkers: 1,
		testTimeout: 120_000,
	},
});

export default config;
