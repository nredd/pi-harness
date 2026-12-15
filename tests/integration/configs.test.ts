import assert from "node:assert/strict";
import { globSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import type { ViteUserConfig } from "vitest/config";

async function readConfig(path: string): Promise<ViteUserConfig> {
	return (await import(/* @vite-ignore */ resolve(path))).default;
}

test("each suite writes its own coverage reports, including after test failures", async () => {
	const outputs = new Set<string>();
	for (const path of ["tests/vitest.config.ts", ...globSync("packages/*/vitest*.config.ts")]) {
		const config = await readConfig(path);
		const coverage = config.test?.coverage;
		expect(coverage, path).toMatchObject({
			reporter: expect.arrayContaining(["json-summary", "lcov"]),
			reportOnFailure: true,
		});
		expect(coverage, path).not.toHaveProperty("thresholds");
		assert(coverage?.reportsDirectory, path);
		const output = resolve(config.root ?? dirname(path), coverage.reportsDirectory);
		expect(outputs.has(output), path).toBe(false);
		outputs.add(output);
	}
});

test.each([
	["3", 3],
	[undefined, 2],
] as const)("subagents respects the worker limit %s before isolating home writers", async (limit, expected) => {
	vi.resetModules();
	vi.stubEnv("VITEST_MAX_WORKERS", limit);
	try {
		const config = await readConfig("packages/subagents/vitest.config.ts");
		expect(config.test?.maxWorkers).toBe(expected);
		expect(process.env.VITEST_MAX_WORKERS).toBeUndefined();
	} finally {
		vi.unstubAllEnvs();
	}
});
