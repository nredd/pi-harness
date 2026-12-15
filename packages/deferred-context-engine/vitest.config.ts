import { definePackageConfig } from "../test-lib/src/vitest-package.ts";

const config = definePackageConfig(["src/**/*.ts", "!src/types.ts"], {
	provider: "istanbul",
	test: {
		include: ["tests/**/*.test.ts"],
		pool: "forks",
		maxWorkers: 2,
		testTimeout: 15_000,
		unstubGlobals: true,
		clearMocks: true,
		restoreMocks: true,
	},
});

export default config;
