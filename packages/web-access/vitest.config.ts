import { definePackageConfig } from "../test-lib/src/vitest-package.ts";

const config = definePackageConfig(["src/**/*.ts", "!src/promise-try.d.ts", "!src/web-tool-contract.ts"], {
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
