import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { registerResourceTools, resourceSnapshot } from "../../src/resource/index.ts";

function spyStreams() {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
		chunk: string | Uint8Array,
		encodingOrCallback?: unknown,
		callback?: unknown,
	) => {
		stdout.push(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stdout.write);
	const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((
		chunk: string | Uint8Array,
		encodingOrCallback?: unknown,
		callback?: unknown,
	) => {
		stderr.push(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stderr.write);
	return {
		stdout: () => stdout.join(""),
		stderr: () => stderr.join(""),
		restore: () => {
			stdoutSpy.mockRestore();
			stderrSpy.mockRestore();
		},
	};
}

test("dev-tools resource_snapshot tool and before_agent_start work in stock TUI host without stderr leak", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r3-resource-tool-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["resource_snapshot"],
		extensionFactories: [(pi) => registerResourceTools(pi)],
	});
	// Initialize the native sampler before capturing application output; Node may emit its own FFI warning.
	await resourceSnapshot(3, {}, undefined, 100);
	const streams = spyStreams();
	const outgoing: string[] = [];
	host.harness.setResponses([
		(context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage([fauxToolCall("resource_snapshot", { interval_ms: 100, process_limit: 3 })]);
		},
		(context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage([fauxText("synthetic-resource-answer")]);
		},
	]);
	try {
		await host.submit("synthetic-check-resources");
		const view = host.viewport().join("\n");
		expect(view).toContain("resource_snapshot");
		expect(view).toContain("synthetic-resource-answer");
		expect(outgoing.length).toBe(2);
		expect(outgoing[0]).toContain("resource_awareness");
		expect(outgoing[1]).toContain("resource_snapshot");
		expect(outgoing[1]).toContain(process.platform);
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const persisted = readFileSync(file, "utf8");
		expect(persisted).toContain("resource_snapshot");
		expect(persisted).toContain("synthetic-resource-answer");
		expect(streams.stderr()).toBe("");
	} finally {
		streams.restore();
		await host.dispose();
	}
}, 25_000);
