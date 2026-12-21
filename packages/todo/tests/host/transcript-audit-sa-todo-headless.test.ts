import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import steps from "../../src/index.ts";

const plan = [
	{ title: "alpha-step", status: "in_progress" },
	{ title: "beta-step", status: "pending" },
];

for (const mode of ["text", "json"] as const) {
	test(`real todo extension in stock ${mode} mode: tool, settle reminder, /steps, compaction`, async ({
		onTestFinished,
	}) => {
		const root = makeTestTempDir("sa-todo-headless-", onTestFinished);
		const manager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories: [steps],
			initialActiveToolNames: ["update_steps"],
			allowedToolNames: ["update_steps"],
		});
		const outgoing: string[] = [];
		const capture = (message: ReturnType<typeof fauxAssistantMessage>) => (context: unknown) => {
			outgoing.push(JSON.stringify(context));
			return message;
		};
		harness.setResponses([
			capture(fauxAssistantMessage([fauxToolCall("update_steps", { steps: plan })])),
			capture(fauxAssistantMessage("stop-one")),
			capture(fauxAssistantMessage("stop-two")),
		]);
		let stdout = "";
		const spy = vi.spyOn(process.stdout, "write").mockImplementation(((
			chunk: string | Uint8Array,
			a?: unknown,
			b?: unknown,
		) => {
			stdout += String(chunk);
			const done = typeof a === "function" ? a : b;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write);
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode, initialMessage: "plan-it" })).toBe(0);
			expect(stdout).toContain("stop-two");
			// (a) no checklist chrome or settle reminder text on stdout in text mode.
			if (mode === "text") {
				expect(stdout).not.toContain("alpha-step");
				expect(stdout).not.toContain("still marked");
			} else {
				// JSON streams the hidden reminder message (display:false is not an event filter) in its short marker form.
				expect(stdout).toContain("pi-steps-settle-reminder");
				expect(stdout).not.toContain("These steps are still marked");
			}
			// (d) expanded reminder reaches only the third request.
			expect(outgoing).toHaveLength(3);
			expect(outgoing[1]).not.toContain("still marked");
			expect(outgoing[2]).toContain("These steps are still marked");
			// (b) stderr stays empty.
			expect(errSpy).not.toHaveBeenCalled();
			// (c) session
			const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
			expect(persisted).toContain("pi-steps-state");
			expect(persisted).toContain("pi-steps-settle-reminder");
			expect(persisted).not.toContain("These steps are still marked");

			// /steps in a non-UI session: writes the interactive-only error to stderr, never stdout or session.
			stdout = "";
			harness.setResponses([capture(fauxAssistantMessage("unused"))]);
			await harness.session.prompt("/steps");
			expect(stdout).not.toContain("alpha-step");
			expect(stdout).not.toContain("Steps command requires an interactive session.");
			expect(errSpy).toHaveBeenCalledWith("Steps command requires an interactive session.\n");
		} finally {
			spy.mockRestore();
			errSpy.mockRestore();
			harness.cleanup();
		}
	});
}

test("real todo extension: compaction reminder is hidden, one-shot, absent from session", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("sa-todo-compact-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [steps],
		initialActiveToolNames: ["update_steps"],
		allowedToolNames: ["update_steps"],
	});
	const outgoing: string[] = [];
	const capture = (message: ReturnType<typeof fauxAssistantMessage>) => (context: unknown) => {
		outgoing.push(JSON.stringify(context));
		return message;
	};
	try {
		harness.setResponses([
			capture(
				fauxAssistantMessage([fauxToolCall("update_steps", { steps: [{ title: "gamma-step", status: "pending" }] })]),
			),
			capture(fauxAssistantMessage("done-one")),
		]);
		await harness.session.prompt("seed");
		for (const i of [1, 2, 3]) {
			harness.setResponses([capture(fauxAssistantMessage(`filler-${i} ${"x".repeat(40_000)}`))]);
			await harness.session.prompt(`pad-${i} ${"y".repeat(40_000)}`);
		}
		harness.setResponses([
			capture(fauxAssistantMessage("summary-text")),
			capture(fauxAssistantMessage("after-compact")),
			capture(fauxAssistantMessage("again")),
		]);
		const n = outgoing.length;
		await harness.session.compact();
		await harness.session.prompt("next");
		await harness.session.prompt("next2");
		const after = outgoing.slice(n);
		const withReminder = after.filter((r) => r.includes("Context was compacted"));
		// one-shot: exactly one request carries it
		expect(withReminder).toHaveLength(1);
		expect(after.findIndex((r) => r.includes("Context was compacted"))).toBe(1);
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).not.toContain("Context was compacted. Current checklist");
	} finally {
		harness.cleanup();
	}
});
