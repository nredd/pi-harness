import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { expect, test, vi } from "vitest";
import { createExpandedFooter } from "../../preset/src/index.ts";
import { UsageBus } from "../../preset/tests/fixtures/usage.ts";
import { deferred } from "../src/deferred.ts";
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

test("preset marker stays hidden while a real TUI turn is in flight", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-r3-stream-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createExpandedFooter()],
	});
	const started = deferred();
	const release = deferred();
	let outgoing = "";
	host.harness.setResponses([
		async (context) => {
			outgoing = JSON.stringify(context);
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("synthetic-stream-answer");
		},
	]);
	try {
		const turn = host.submit("synthetic-stream-question");
		await started.promise;
		await host.settle();
		expect(host.viewport().join("\n")).not.toContain(marker);
		expect(outgoing).not.toContain(marker);
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		expect(readFileSync(file, "utf8")).toContain(marker);
		release.resolve();
		await turn;
		expect(host.viewport().join("\n")).toContain("synthetic-stream-answer");
	} finally {
		release.resolve();
		await host.dispose();
	}
}, 20_000);

test("preset usage events stay outside transcript, session and requests", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-r3-usage-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const clock = new FakeClock();
	const bus = new UsageBus(clock);
	bus.anthropic = [42, 42];
	const settings: NonNullable<Parameters<typeof createInteractiveHarness>[0]["settings"]> & {
		piHarness: { footer: string };
	} = { piHarness: { footer: "full" } };
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		columns: 120,
		settings,
		extensionFactories: [createExpandedFooter({ clock }), bus.extension],
	});
	let outgoing = "";
	host.harness.setResponses([
		(context) => {
			outgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-usage-answer");
		},
	]);
	try {
		await host.settle();
		clock.advance(0);
		await bus.waitForFirstRequest();
		await host.settle();
		expect(bus.requests).toHaveLength(1);
		expect(host.viewport().join("\n")).toContain("58%");
		await host.submit("synthetic-usage-question");
		const rows = host.viewport().join("\n");
		expect(rows).toContain("synthetic-usage-answer");
		bus.anthropic = undefined;
		bus.codex = undefined;
		clock.advance(60_000);
		await host.settle();
		expect(bus.requests).toHaveLength(2);
		bus.mode = "error";
		clock.advance(60_000);
		await host.settle();
		expect(bus.requests).toHaveLength(3);
		bus.mode = "hang";
		clock.advance(60_000);
		clock.advance(12_000);
		await host.settle();
		expect(bus.requests).toHaveLength(4);
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-after-timeout");
			},
		]);
		await host.submit("synthetic-after-timeout-question");
		expect(host.viewport().join("\n")).not.toContain("router:rpc:usage");
		expect(outgoing).not.toContain("router:rpc:usage");
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		expect(readFileSync(file, "utf8")).not.toContain("router:rpc:usage");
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
