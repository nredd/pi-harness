import { definePackageConfig } from "../../scripts/vitest-package.ts";

export default definePackageConfig("memory", {
	provider: "istanbul",
	test: { include: ["tests/**/*.test.ts"], setupFiles: ["./tests/fixtures/setup.ts"] },
});
