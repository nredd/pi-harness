import { fileURLToPath } from "node:url";
import { definePackageConfig, sources } from "../test-lib/src/vitest-package.ts";

const config = definePackageConfig([...sources, "tests/host/todo-support.ts"], {
	provider: "istanbul",
	resolve: {
		alias: {
			"@juicesharp/rpiv-test-utils": fileURLToPath(new URL("./tests/fixtures/upstream/index.ts", import.meta.url)),
		},
	},
	test: {
		include: ["tests/**/*.test.ts"],
		setupFiles: ["./tests/fixtures/setup.ts"],
		pool: "forks",
		maxWorkers: 2,
		hookTimeout: 30_000,
		testTimeout: 15_000,
		unstubGlobals: true,
		clearMocks: true,
		restoreMocks: true,
	},
});

export default config;
