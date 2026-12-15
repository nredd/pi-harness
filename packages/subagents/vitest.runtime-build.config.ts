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
	},
});

export default config;
