/** Exercise the public npm test entry point, not a hand-isolated Vitest invocation. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedHomeEnv } from "@nredd/pi-test-lib/isolated-home";
import { runTree } from "@nredd/pi-test-lib/run-tree";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it, onTestFinished, vi } from "vitest";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const CHILD_TIMEOUT_MS = 60_000;

it(
	"npm test cannot inherit operator model tiers through HOME or explicit config roots",
	async () => {
		const home = makeTestTempDir("pi-subagents-hostile-home-", onTestFinished);
		const agentDir = join(home, ".pi", "agent");
		const cfg = JSON.stringify({
			agentModels: { "*": "@default" },
			modelTiers: { default: ["router/default"] },
			modelResolution: { onUnmapped: "error", onUnavailable: "error" },
		});
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "subagents.json"), cfg);
		const result = await runTree(
			"npm",
			["test", "--", "tests/background-by-default.test.ts", "--coverage.enabled=false", "--maxWorkers=1"],
			{ cwd: packageDir, timeoutMs: CHILD_TIMEOUT_MS, env: { ...process.env, ...isolatedHomeEnv(home) } },
		);
		expect(result.error).toBeUndefined();
		expect(result.timedOut).toBe(false);
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(result.stdout).toContain("3 passed");
		// Isolation must not repair or erase the caller's config to get green.
		expect(readFileSync(join(agentDir, "subagents.json"), "utf8")).toBe(cfg);
	},
	CHILD_TIMEOUT_MS + 10_000,
);

it.each([
	["3", 3],
	[undefined, 2],
] as const)("subagents respects the worker limit %s before isolating home writers", async (limit, expected) => {
	vi.resetModules();
	vi.stubEnv("VITEST_MAX_WORKERS", limit);
	try {
		const { default: config } = await import("../vitest.config.ts");
		expect(config.test?.maxWorkers).toBe(expected);
		expect(config.test?.projects).toContainEqual(
			expect.objectContaining({
				test: expect.objectContaining({ name: "home", fileParallelism: false, maxWorkers: 1 }),
			}),
		);
		expect(process.env.VITEST_MAX_WORKERS).toBeUndefined();
	} finally {
		vi.unstubAllEnvs();
	}
});
