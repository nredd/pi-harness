import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { createExpandedFooter } from "../../preset/src/index.ts";
import { createHarness, fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

const marker = "preset:footer-request";

test("preset repeated TUI turns persist markers without presenting or sending them", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-r3-preset-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createExpandedFooter()],
	});
	const outgoing: string[] = [];
	host.harness.setResponses(
		["one", "two"].map((word) => (context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage(`synthetic-answer-${word}`);
		}),
	);
	try {
		await host.submit("synthetic-question-one");
		await host.submit("synthetic-question-two");
		const rows = host.viewport().join("\n");
		expect(rows).toContain("synthetic-answer-two");
		expect(rows).not.toContain(marker);
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const entries = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(entries.filter((entry) => entry.type === "custom" && entry.customType === marker)).toHaveLength(2);
		expect(outgoing).toHaveLength(2);
		for (const request of outgoing) expect(request).not.toContain(marker);
		host.resize(50, 30);
		await host.settle();
		expect(host.viewport().join("\n")).not.toContain(marker);
		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain(marker);
	} finally {
		await host.dispose();
	}
}, 20_000);

for (const mode of ["text", "json"] as const) {
	test(`preset does not mount footer or persist markers in stock ${mode} mode`, async ({ onTestFinished }) => {
		const root = makeTestTempDir("audit-r3-headless-", onTestFinished);
		const manager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories: [createExpandedFooter()],
		});
		let outgoing = "";
		harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-headless-answer");
			},
		]);
		let stdout = "";
		const writer = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			stdout += String(chunk);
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
			expect(await runPrintMode(runtime, { mode, initialMessage: "synthetic-headless-question" })).toBe(0);
			expect(stdout).toContain("synthetic-headless-answer");
			expect(stdout).not.toContain(marker);
			expect(outgoing).not.toContain(marker);
			const file = manager.getSessionFile();
			if (!file) throw new Error("Missing session file");
			expect(readFileSync(file, "utf8")).not.toContain(marker);
		} finally {
			spy.mockRestore();
			harness.cleanup();
		}
	}, 20_000);
}
