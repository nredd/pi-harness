import { definePackageConfig } from "../test-lib/src/vitest-package.ts";

// No home guard: this producer never read one.
const config = definePackageConfig(["scripts/build-runtime.mjs"], {
	provider: "istanbul",
	reportsDirectory: "coverage/runtime-build-tooling",
	homeGuard: false,
	test: {
		maxWorkers: 1,
		include: ["tests/runtime-scripts.test.ts"],
		testTimeout: 15_000,
		coverage: {
			thresholds: {
				"scripts/build-runtime.mjs": { lines: 100, functions: 100, branches: 100, statements: 100 },
			},
		},
	},
});

export default config;
