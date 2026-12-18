import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const HOME_GUARD = fileURLToPath(new URL("../../packages/test-lib/home-setup.ts", import.meta.url));

export default defineConfig({
	test: {
		include: ["tests/benches/*.bench.test.ts"],
		setupFiles: [HOME_GUARD],
		env: { PI_OFFLINE: "1", PI_NO_LOCAL_LLM: "1", npm_config_offline: "true" },
		pool: "forks",
		fileParallelism: false,
		maxWorkers: 1,
		testTimeout: 30_000,
		coverage: { enabled: false },
	},
});
