import { definePackageConfig } from "./src/vitest-package.ts";

const config = definePackageConfig(["src/**/*.ts"], {
	provider: "v8",
	test: {
		pool: "forks",
		maxWorkers: 2,
	},
});

export default config;
