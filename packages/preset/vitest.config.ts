import { definePackageConfig, sources } from "../test-lib/src/vitest-package.ts";

// Interactive theme/keybinding state is process-global; keep hosts serial per worker.
const config = definePackageConfig(
	[...sources, "skills/code-review/scripts/evidence.mjs", "tests/host/agents-support.ts"],
	{
		provider: "istanbul",
		test: {
			pool: "forks",
			maxWorkers: 2,
			testTimeout: 20_000,
		},
	},
);

export default config;
