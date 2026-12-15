import { definePackageConfig, sources } from "../test-lib/src/vitest-package.ts";

const config = definePackageConfig(sources, {
	provider: "istanbul",
	test: { maxWorkers: 2 },
});

export default config;
