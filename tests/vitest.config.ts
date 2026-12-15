import { definePackageConfig } from "../packages/test-lib/src/vitest-package.ts";

export default definePackageConfig(["packages/*/vitest*.config.ts"], {
	provider: "istanbul",
	reportsDirectory: "artifacts/reports-integration-local/primary",
	test: {
		include: ["tests/integration/*.test.ts"],
		env: { PI_OFFLINE: "1", PI_NO_LOCAL_LLM: "1", npm_config_offline: "true" },
		pool: "forks",
		testTimeout: 60_000,
	},
});
