import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["tests/integration/*.test.ts"],
		setupFiles: ["./packages/test-lib/home-setup.ts"],
		env: { PI_OFFLINE: "1", PI_NO_LOCAL_LLM: "1", npm_config_offline: "true" },
		pool: "forks",
		testTimeout: 60_000,
	},
});
