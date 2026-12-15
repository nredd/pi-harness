import { definePackageConfig, sources } from "../test-lib/src/vitest-package.ts";

const config = definePackageConfig(sources, {
	provider: "istanbul",
	test: { include: ["tests/**/*.test.ts"], setupFiles: ["./tests/fixtures/setup.ts"] },
});

export default config;
