import { fileURLToPath } from "node:url";
import { definePackageConfig } from "../test-lib/src/vitest-package.ts";

// `runtime-build-tooling`: plan-mode's `scripts/build-runtime.mjs` plus the shared root `packages/test-lib/src/runtime-builder.mjs`
// that `test:runtime-build` measures, not `src/`. The root is the repository so both files sit inside it.
// No home guard: this producer never read one.
const config = definePackageConfig(
	["packages/plan-mode/scripts/build-runtime.mjs", "packages/test-lib/src/runtime-builder.mjs"],
	{
		provider: "istanbul",
		reportsDirectory: "packages/plan-mode/coverage/runtime-build-tooling",
		homeGuard: false,
		root: fileURLToPath(new URL("../..", import.meta.url)),
		test: {
			environment: "node",
			env: {
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "commit.gpgsign",
				GIT_CONFIG_VALUE_0: "false",
			},
			hookTimeout: 30_000,
			include: ["packages/plan-mode/tests/build-runtime.test.ts"],
			globalSetup: ["./packages/plan-mode/tests/fixtures/vitest.global-setup.ts"],
			pool: "forks",
			runner: "./packages/plan-mode/tests/fixtures/vitest.runner.ts",
			setupFiles: ["./packages/plan-mode/tests/fixtures/vitest.setup.ts"],
			teardownTimeout: 10_000,
			testTimeout: 5_000,
		},
	},
);

export default config;
