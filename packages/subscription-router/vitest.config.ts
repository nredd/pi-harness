import { definePackageConfig } from "../test-lib/src/vitest-package.ts";

const config = definePackageConfig(["src/**/*.ts", "!src/view.ts"], {
	provider: "istanbul",
	test: { maxWorkers: 2 },
});

export default config;
