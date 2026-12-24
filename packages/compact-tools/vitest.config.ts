import { definePackageConfig, sources } from "../test-lib/src/vitest-package.ts";

const config = definePackageConfig([...sources, "tests/host/helpers.ts"], {
	provider: "istanbul",
	test: { maxWorkers: 1 },
});

export default config;
