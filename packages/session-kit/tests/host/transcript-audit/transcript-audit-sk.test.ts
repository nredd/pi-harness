import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

test("real diff overlay is transient across resize and reload", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-sk-overlay-", onTestFinished);
	const git = (...args: string[]) =>
		execFileSync(
			"git",
			[
				"-c",
				"user.name=synthetic",
				"-c",
				"user.email=synthetic@example.invalid",
				"-c",
				"commit.gpgsign=false",
				...args,
			],
			{ cwd: root, stdio: "ignore" },
		);
	git("init", "-q");
	writeFileSync(join(root, "synthetic.txt"), "old\n");
	git("add", "synthetic.txt");
	git("commit", "-qm", "synthetic");
	writeFileSync(join(root, "synthetic.txt"), "unique-synthetic-diff-content\n");
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "diff";
	const manager = SessionManager.create(root, join(root, "sessions"));
	let mounted!: () => void;
	const ready = new Promise<void>((resolve) => {
		mounted = resolve;
	});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			createSessionKit({ config, agentDir: root }),
			(pi) => {
				pi.on("session_start", (_event, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const component = factory(...args);
							mounted();
							return component;
						}, options);
				});
			},
		],
	});
	try {
		const command = host.harness.session.prompt("/diff");
		await ready;
		await host.settle();
		expect(host.viewport().join("\n")).toContain("unique-synthetic-diff-content");
		host.resize(100, 30);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("unique-synthetic-diff-content");
		host.input("q");
		await command;
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		expect(outgoing).not.toContain("unique-synthetic-diff-content");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).not.toContain("unique-synthetic-diff-content");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("unique-synthetic-diff-content");
	} finally {
		await host.dispose();
	}
});

for (const mode of ["text", "json"] as const) {
	test(`real session-kit diff error in stock ${mode} mode`, async ({ onTestFinished }) => {
		const root = makeTestTempDir("transcript-sk-headless-", onTestFinished);
		const config = defaultConfig();
		for (const feature of FEATURES) config.features[feature] = feature === "diff";
		const manager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories: [createSessionKit({ config, agentDir: root })],
		});
		let outgoing = "";
		harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		let stdout = "";
		let stderr = "";
		const capture = (append: (text: string) => void) =>
			((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
				append(String(chunk));
				const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
				if (typeof done === "function") done();
				return true;
			}) as typeof process.stdout.write;
		const out = vi.spyOn(process.stdout, "write").mockImplementation(
			capture((text) => {
				stdout += text;
			}),
		);
		const err = vi.spyOn(process.stderr, "write").mockImplementation(
			capture((text) => {
				stderr += text;
			}),
		);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode, initialMessage: "/diff", messages: ["synthetic-question"] })).toBe(0);
			const file = manager.getSessionFile();
			if (!file) throw new Error("session file missing");
			const persisted = readFileSync(file, "utf8");
			if (mode === "json") {
				expect(stdout).toContain("session-kit:diff");
				expect(persisted).toContain("session-kit:diff");
				expect(outgoing).toContain("/diff: not a git repository");
			} else {
				expect(stderr).toContain("/diff:");
				expect(persisted).not.toContain("/diff:");
				expect(outgoing).not.toContain("/diff:");
			}
		} finally {
			out.mockRestore();
			err.mockRestore();
			harness.cleanup();
		}
	});
}

test("real session-kit diff usage warnings do not enter the session or next request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-sk-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "diff";
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root })],
	});
	try {
		await host.submit("/diff synthetic-one synthetic-two");
		await host.submit("/diff synthetic-one synthetic-two");
		expect(host.viewport().join("\n")).toContain("usage: /diff [ref]");
		host.resize(100, 30);
		await host.settle();
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		expect(outgoing).not.toContain("usage: /diff [ref]");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).not.toContain("usage: /diff [ref]");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("usage: /diff [ref]");
	} finally {
		await host.dispose();
	}
});
