import { definePackageConfig } from "../test-lib/src/vitest-package.ts";

// Child processes, not worker threads: pi loads extensions on the main thread, and the process
// runner's signal handling showed stalls under the threads pool that never reproduce in forks.
// Two workers at most: the cargo and uv suites compile real projects, and a cold build running
// next to the timing-sensitive core tests made them flaky.
const config = definePackageConfig(["src/**/*.ts", "!src/core/index.ts"], {
	provider: "istanbul",
	test: {
		pool: "forks",
		maxWorkers: 2,
		testTimeout: 20_000,
	},
});

export default config;
