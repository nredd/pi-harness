import { readFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { registerResourceTools } from "../../packages/dev-tools/src/resource/index.ts";
import { Budget, command, darwinHostMemory, darwinProcesses } from "../../packages/resource-sampler/src/collect.ts";
import { cpuSnapshot, hostCpu } from "../../packages/resource-sampler/src/counters.ts";
import { createResourceSampler } from "../../packages/resource-sampler/src/index.ts";
import { createSamplerSource } from "../../packages/session-kit/src/mon/source.ts";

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

test("resource-sampler lifecycle (sample, cancel, invalid bounds, dispose) writes zero stdout/stderr", async () => {
	const streams = spyStreams();
	const sampler = createResourceSampler({ maxDurationMs: 1_000, maxMemoryDurationMs: 1_500, maxPids: 64 });
	try {
		expect(() => createResourceSampler({ maxPids: 0 })).toThrow(RangeError);
		const snap = await sampler.sample();
		expect(snap.platform).toBe(process.platform);
		expect(snap.memory.totalBytes).toBeGreaterThan(0);

		const aborted = new AbortController();
		aborted.abort();
		await expect(sampler.sample(aborted.signal)).rejects.toThrow();

		await sampler.dispose();
		expect(streams.stdout()).toBe("");
		expect(streams.stderr()).toBe("");
	} finally {
		await sampler.dispose();
		streams.restore();
	}
}, 15_000);

test("resource-sampler collect.command consumes child stderr, failure, truncation, deadline and missing command silently", async () => {
	const streams = spyStreams();
	try {
		const ac = new AbortController();

		// 1. Child writes both stdout and stderr, exits 0 -> stderr is consumed, not leaked
		const b1 = new Budget(performance.now() + 5_000, 65_536, 64, ac.signal);
		const r1 = await command("/bin/sh", ["-c", "printf 'ok-out\\n'; printf 'child-err-marker\\n' >&2"], b1);
		expect(r1.complete).toBe(true);
		expect(r1.text).toBe("ok-out\n");

		// 2. Non-zero exit -> command-failed
		const b2 = new Budget(performance.now() + 5_000, 65_536, 64, ac.signal);
		const r2 = await command("/bin/sh", ["-c", "printf 'fail-err\\n' >&2; exit 1"], b2);
		expect(r2.complete).toBe(false);
		expect(b2.reasons.has("command-failed")).toBe(true);

		// 3. Byte-limit truncation
		const b3 = new Budget(performance.now() + 5_000, 16, 64, ac.signal);
		const r3 = await command("/bin/sh", ["-c", "printf '012345678901234567890123456789\\n'"], b3);
		expect(r3.complete).toBe(false);
		expect(b3.reasons.has("byte-limit")).toBe(true);

		// 4. Deadline expiry
		const b4 = new Budget(performance.now() + 40, 65_536, 64, ac.signal);
		const r4 = await command("/bin/sleep", ["2"], b4);
		expect(r4.complete).toBe(false);
		expect(b4.reasons.has("deadline")).toBe(true);

		// 5. Missing executable
		const b5 = new Budget(performance.now() + 5_000, 65_536, 64, ac.signal);
		const r5 = await command("/nonexistent/binary-audit-probe", [], b5);
		expect(r5.complete).toBe(false);
		expect(b5.reasons.has("command-unavailable")).toBe(true);

		expect(streams.stdout()).toBe("");
		// Helper child stderr markers must never leak to parent stderr (Node may emit a one-time FFI ExperimentalWarning).
		expect(streams.stderr()).not.toContain("child-err-marker");
		expect(streams.stderr()).not.toContain("fail-err");
	} finally {
		streams.restore();
	}
}, 15_000);

test("resource-sampler darwin native helpers and counters produce zero stdout/stderr", async () => {
	const streams = spyStreams();
	try {
		const c1 = cpuSnapshot(cpus());
		const c2 = cpuSnapshot(cpus());
		const cpu = hostCpu(c1, c2);
		expect(["available", "warming", "unavailable"]).toContain(cpu.state);
		if (process.platform === "darwin") {
			const ac = new AbortController();
			const mem = await darwinHostMemory(new Budget(performance.now() + 2_000, 2_097_152, 64, ac.signal), totalmem());
			expect(typeof mem).toBe("object");
			const procs = await darwinProcesses(new Budget(performance.now() + 2_000, 2_097_152, 64, ac.signal));
			expect(Array.isArray(procs)).toBe(true);
		}
		expect(streams.stdout()).toBe("");
		expect(streams.stderr()).toBe("");
	} finally {
		streams.restore();
	}
}, 15_000);

test("session-kit mon/source maps sampler snapshots with zero stdout/stderr", async () => {
	const streams = spyStreams();
	const source = createSamplerSource();
	try {
		const view = await source.sample(new AbortController().signal);
		expect(view.memoryTotalBytes).toBeGreaterThan(0);
		expect(streams.stdout()).toBe("");
		expect(streams.stderr()).toBe("");
	} finally {
		await source.dispose();
		streams.restore();
	}
}, 15_000);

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
