import { definePackageConfig } from "../test-lib/src/vitest-package.ts";

// Verification tooling is measured independently of the runtime's 35-file slice.
const config = definePackageConfig(["tests/fixtures/check-async.mjs"], {
	provider: "istanbul",
	reportsDirectory: "coverage/async",
	test: {
		include: ["test/async.test.mjs", "test/async-observer.test.mjs", "test/async-safety.test.mjs"],
		pool: "forks",
		maxWorkers: 1,
		testTimeout: 20_000,
	},
});

export default config;
