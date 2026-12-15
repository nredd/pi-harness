import { definePackageConfig } from "../test-lib/src/vitest-package.ts";

const config = definePackageConfig(["src/**/*.ts", "!src/types.ts"], {
	provider: "v8",
	test: { maxWorkers: 1 },
});

export default config;
