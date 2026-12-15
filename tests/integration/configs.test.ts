import assert from "node:assert/strict";
import { globSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import type { ViteUserConfig } from "vitest/config";

async function readConfig(path: string): Promise<ViteUserConfig> {
	return (await import(/* @vite-ignore */ resolve(path))).default;
}

test.each([undefined, "3"])("suite reports stay separate with worker limit %s", async (limit) => {
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	vi.resetModules();
	const outputs = new Set<string>();
	for (const path of ["tests/vitest.config.ts", ...globSync("packages/*/vitest*.config.ts")]) {
		// Serial suites can consume the worker limit while configuring their pool.
		vi.stubEnv("VITEST_MAX_WORKERS", limit);
		const config = await readConfig(path);
		const coverage = config.test?.coverage;
		expect(coverage, path).toMatchObject({
			reporter: expect.arrayContaining(["json-summary", "lcov"]),
			reportOnFailure: true,
		});
		expect(coverage, path).not.toHaveProperty("thresholds");
		assert(coverage?.reportsDirectory, path);
		const output = resolve(
			config.root ?? (path.startsWith("packages/") ? dirname(path) : "."),
			coverage.reportsDirectory,
		);
		expect(outputs.has(output), path).toBe(false);
		outputs.add(output);
	}
});
