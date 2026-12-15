import { expect, test } from "vitest";
import { definePackageConfig } from "../src/vitest-package.ts";

test("the default reporter isolates a worker and measures the requested source", () => {
	const cfg = definePackageConfig(["src/*.ts", "!src/types.ts"], { provider: "v8", test: {} });
	expect(cfg.test?.setupFiles).toEqual([expect.stringMatching(/home-setup.ts$/)]);
	expect(cfg.test?.coverage).toMatchObject({
		include: ["src/*.ts"],
		exclude: ["src/types.ts"],
		reportsDirectory: "coverage/primary",
	});
});
test("serial projects override engine parallelism and preserve custom setup", () => {
	const old = process.env.VITEST_MAX_WORKERS;
	try {
		process.env.VITEST_MAX_WORKERS = "6";
		const cfg = definePackageConfig(["x.ts"], {
			provider: "istanbul",
			homeGuard: false,
			reportsDirectory: "other",
			test: { maxWorkers: 1, setupFiles: "setup.ts" },
		});
		expect(process.env.VITEST_MAX_WORKERS).toBeUndefined();
		expect(cfg.test?.fileParallelism).toBe(false);
		expect(cfg.test?.setupFiles).toEqual(["setup.ts"]);
		expect(
			definePackageConfig([], { provider: "v8", homeGuard: false, test: { setupFiles: [] } }).test?.setupFiles,
		).toBeUndefined();
	} finally {
		if (old === undefined) delete process.env.VITEST_MAX_WORKERS;
		else process.env.VITEST_MAX_WORKERS = old;
	}
});
