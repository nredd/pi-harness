import { definePackageConfig } from "../test-lib/src/vitest-package.ts";

const config = definePackageConfig(["src/**/*.ts"], {
	provider: "istanbul",
	test: { include: ["tests/**/*.test.ts"], setupFiles: ["./tests/fixtures/setup.ts"] },
});

export default config;
