import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { captureStream } from "@nredd/pi-test-lib/capture";
import {
	createHarness,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
	registerFauxProvider,
} from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "@sinclair/typebox";
import { expect, test, vi } from "vitest";
import registerCompactTools from "../../src/index.ts";

test("compact-tools renders grouped tool calls, tool errors, resize and replay without altering host records", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r1-compact-render-", onTestFinished);
	const configPath = join(root, "compact-tools.json");
	writeFileSync(configPath, JSON.stringify({ verbosity: "medium", grouping: { enabled: true } }));
	vi.stubEnv("PI_COMPACT_TOOLS_CONFIG", configPath);
	const sampleA = join(root, "a.txt");
	const sampleB = join(root, "b.txt");
	writeFileSync(sampleA, "alpha-content\n");
	writeFileSync(sampleB, "beta-content\n");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["read", "synth_fail"],
		extensionFactories: [
			registerCompactTools,
			(pi) => {
				pi.registerTool({
					name: "synth_fail",
					label: "SynthFail",
					description: "Always fails for audit probe",
					parameters: Type.Object({}),
					async execute() {
						throw new Error("synthetic-tool-boom");
					},
				});
			},
		],
	});
	const outgoing: string[] = [];
	const stderr: string[] = [];
	const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(captureStream((text) => stderr.push(text)));
	host.harness.setResponses([
		(context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage([
				fauxToolCall("read", { path: sampleA }),
				fauxToolCall("read", { path: sampleB }),
				fauxToolCall("synth_fail", {}),
			]);
		},
		(context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage([fauxText("synthetic-grouped-answer")]);
		},
	]);
	try {
		await host.submit("synthetic-read-two-files");
		const view = host.viewport().join("\n");
		expect(view).toContain("synthetic-grouped-answer");
		expect(view).toMatch(/Used synth_fail · 1 failed/);
		expect(view).not.toContain("synthetic-tool-boom");
		host.input("\x0f");
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-tool-boom");
		host.input("\x0f");
		await host.settle();

		// Underlying host records and next request preserve exact real tool outputs
		expect(outgoing[1]).toContain("alpha-content");
		expect(outgoing[1]).toContain("beta-content");
		expect(outgoing[1]).toContain("synthetic-tool-boom");
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const persisted = readFileSync(file, "utf8");
		expect(persisted).toContain("alpha-content");
		expect(persisted).toContain("beta-content");

		// Resize and reload re-render cleanly
		host.resize(80, 30);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-grouped-answer");
		await host.harness.session.reload();
		await host.settle();
		expect(stderr.join("")).toBe("");
	} finally {
		stderrSpy.mockRestore();
		await host.dispose();
		vi.unstubAllEnvs();
	}
}, 30_000);

test("compact-tools token-by-token thinking delta transforms display while preserving raw thinking in session", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r1-compact-think-", onTestFinished);
	const configPath = join(root, "compact-tools.json");
	writeFileSync(configPath, JSON.stringify({ verbosity: "medium", thinking: "compact" }));
	vi.stubEnv("PI_COMPACT_TOOLS_CONFIG", configPath);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const faux = registerFauxProvider({
		tokensPerSecond: 1000,
		tokenSize: { min: 4, max: 6 },
	});
	onTestFinished(() => faux.unregister());
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		fauxProvider: faux,
		extensionFactories: [registerCompactTools],
	});
	const thinkingUpdates: number[] = [];
	host.harness.session.subscribe((event) => {
		if (event.type === "message_update" && event.assistantMessageEvent.type === "thinking_delta") {
			thinkingUpdates.push(1);
		}
	});
	const rawThinking = "**Analyzing synthetic inputs**\nChecking details line by line before answering.";
	let secondRequest = "";
	faux.setResponses([
		() => fauxAssistantMessage([fauxThinking(rawThinking), fauxText("synthetic-thinking-answer")]),
		(context) => {
			secondRequest = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-followup-answer");
		},
	]);
	try {
		await host.submit("synthetic-think-question");
		expect(thinkingUpdates.length).toBeGreaterThan(2);
		expect(host.viewport().join("\n")).toContain("synthetic-thinking-answer");

		// Original host thinking text remains intact in persisted session JSONL
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const persisted = readFileSync(file, "utf8");
		expect(persisted).toContain("Analyzing synthetic inputs");
		expect(persisted).toContain("synthetic-thinking-answer");

		// Next turn works cleanly and sees no UI artifacts
		await host.submit("synthetic-followup");
		expect(host.viewport().join("\n")).toContain("synthetic-followup-answer");
		expect(secondRequest).toContain("synthetic-thinking-answer");
	} finally {
		await host.dispose();
	}

	// Headless (hasUI: false): thinking delta hook skips UI work cleanly
	const headless = await createHarness({
		cwd: root,
		fauxProvider: faux,
		extensionFactories: [registerCompactTools],
	});
	faux.setResponses([
		() => fauxAssistantMessage([fauxThinking("**Headless thought**\nbody"), fauxText("headless-answer")]),
	]);
	try {
		await headless.session.prompt("headless-question");
		expect(JSON.stringify(headless.session.messages)).toContain("headless-answer");
	} finally {
		headless.cleanup();
		vi.unstubAllEnvs();
	}
}, 30_000);
