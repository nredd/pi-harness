/**
 * Real-host regression test: `/agents` -> Settings must persist `.pi/subagents.json`
 * into the session's `ctx.cwd`, never `process.cwd()`, when the two differ.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Harness } from "@nredd/pi-test-lib/harness";
import { afterEach, describe, expect, it } from "vitest";
import { isolateStackHome, loadExtension, startStack } from "./support.ts";

describe("/agents Settings persistence cwd on the real host", () => {
	let harness: Harness | undefined;
	let home: ReturnType<typeof isolateStackHome> | undefined;

	afterEach(async () => {
		if (harness) {
			await harness.session.dispose();
			harness.cleanup();
			harness = undefined;
		}
		if (home) {
			home.cleanup();
			home = undefined;
		}
	});

	it("writes .pi/subagents.json to ctx.cwd rather than process.cwd() when they differ", async () => {
		home = isolateStackHome();
		const processDir = join(home.root, "process-cwd");
		const sessionDir = join(home.root, "session-cwd");
		mkdirSync(processDir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });

		let selectCalls = 0;
		let customCalls = 0;
		const ui = {
			notify: () => {},
			select: async () => (selectCalls++ === 0 ? "Settings" : undefined),
			custom: async () => (customCalls++ === 0 ? "maxConcurrent" : undefined),
			input: async () => "7",
		} as unknown as ExtensionUIContext;

		const subagents = await loadExtension("subagents");
		const prevCwd = process.cwd();
		process.chdir(processDir);
		try {
			harness = await startStack({
				cwd: sessionDir,
				factories: [subagents],
				mode: "tui",
				ui,
			});

			await harness.session.prompt("/agents");
		} finally {
			process.chdir(prevCwd);
		}

		const sessionSettings = join(sessionDir, ".pi", "subagents.json");
		const processSettings = join(processDir, ".pi", "subagents.json");

		expect(existsSync(sessionSettings)).toBe(true);
		expect(JSON.parse(readFileSync(sessionSettings, "utf-8"))).toMatchObject({ maxConcurrent: 7 });
		expect(existsSync(processSettings)).toBe(false);
	});
});
