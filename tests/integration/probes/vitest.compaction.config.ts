import { definePackageConfig } from "../../../scripts/vitest-package.ts";

// Built-package probe, run only by `scenarios/candidate/test_core_compaction.py` (needs `make build`),
// so it stays out of `vitest.config.ts`'s `check-probes` list. No coverage: it is a test, not owned source.
const config = definePackageConfig("probes-compaction", {
	test: {
		include: ["compaction-children.test.ts"],
		pool: "forks",
		maxWorkers: 1,
		testTimeout: 120_000,
	},
});

export default config;
