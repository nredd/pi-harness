import { definePackageConfig } from "../../scripts/vitest-package.ts";

const config = definePackageConfig("memory", {
	provider: "istanbul",
	test: { include: ["tests/**/*.test.ts"], setupFiles: ["./tests/fixtures/setup.ts"] },
});

export default config;
