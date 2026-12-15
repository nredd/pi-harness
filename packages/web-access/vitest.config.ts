import { definePackageConfig, sources } from "../test-lib/src/vitest-package.ts";

const config = definePackageConfig(sources, {
	provider: "istanbul",
	test: {
		include: ["tests/**/*.test.ts"],
		setupFiles: ["tests/fixtures/setup.ts"],
		pool: "forks",
		maxWorkers: 2,
		hookTimeout: 30_000,
		testTimeout: 30_000,
		unstubGlobals: true,
		clearMocks: true,
		restoreMocks: true,
	},
});

export default config;
