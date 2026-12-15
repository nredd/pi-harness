import { definePackageConfig, sources } from "./src/vitest-package.ts";

const config = definePackageConfig([...sources, "!src/runtime-builder.mjs"], {
	provider: "v8",
	test: {
		pool: "forks",
		maxWorkers: 2,
	},
});

export default config;
