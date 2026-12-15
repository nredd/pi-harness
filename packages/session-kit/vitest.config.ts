import { definePackageConfig } from "../test-lib/src/vitest-package.ts";

// forks, not threads: same reason as pi-dev-tools (extension timers stall under the threads pool).
const config = definePackageConfig(
	["src/**/*.ts", "!src/monitor/types.ts", "!src/stats/library.ts", "tests/host/goal-support.ts"],
	{
		provider: "istanbul",
		test: {
			server: { deps: { inline: ["@nredd/pi-resource-sampler"] } },
			pool: "forks",
			maxWorkers: 2,
			testTimeout: 20_000,
		},
	},
);

export default config;
