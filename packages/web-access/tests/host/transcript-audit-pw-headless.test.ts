import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentSessionRuntime,
	type ExtensionFactory,
	runPrintMode,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";

test("real empty search in print and JSON modes does not enter the next request", async ({ onTestFinished }) => {
	const sandbox = sandboxAgentDir();
	onTestFinished(() => sandbox.restore());
	writeFileSync(join(sandbox.dir, "web-search.json"), "{}\n");
	// Load via runtime URL so test-lib's stricter tsconfig does not typecheck web-access/src
	// (which has its own tsconfig with noUncheckedIndexedAccess: false and module: NodeNext).
	const webAccessEntry = new URL("../../src/index.ts", import.meta.url).href;
	const { default: webAccess } = (await import(webAccessEntry)) as { default: ExtensionFactory };
	for (const mode of ["text", "json"] as const) {
		const root = makeTestTempDir(`transcript-pw-${mode}-`, onTestFinished);
		const manager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({ cwd: root, sessionManager: manager, extensionFactories: [webAccess] });
		let output = "";
		const writer = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			output += String(chunk);
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write;
		const spy = vi.spyOn(process.stdout, "write").mockImplementation(writer);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode, initialMessage: "/search" })).toBe(0);
			let outgoing = "";
			harness.setResponses([
				(context) => {
					outgoing = JSON.stringify(context);
					return fauxAssistantMessage("synthetic answer");
				},
			]);
			await harness.session.prompt("synthetic question");
			expect(output).not.toContain("No stored search results");
			expect(outgoing).not.toContain("No stored search results");
			expect(JSON.stringify(manager.getBranch())).not.toContain("No stored search results");
			expect(await runPrintMode(runtime, { mode, initialMessage: "/curator off" })).toBe(0);
			expect(JSON.stringify(manager.getBranch())).toContain("Curator disabled");
			if (mode === "json") expect(output).toContain("Curator disabled");
			else expect(output).not.toContain("Curator disabled");
			let curatorRequest = "";
			harness.setResponses([
				(context) => {
					curatorRequest = JSON.stringify(context);
					return fauxAssistantMessage("synthetic curator answer");
				},
			]);
			await harness.session.prompt("synthetic curator question");
			expect(curatorRequest).toContain("Curator disabled");
		} finally {
			spy.mockRestore();
			harness.cleanup();
		}
	}
});
