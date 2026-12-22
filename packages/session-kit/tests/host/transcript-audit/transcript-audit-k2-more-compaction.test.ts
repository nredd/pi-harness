import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { register as registerCompaction } from "../../../src/compaction/index.ts";
import { readSession, runHeadless, spyStreams } from "./transcript-audit-support.ts";

test("compaction micro no-op preserves small and recent tool outputs without rewriting context or JSONL", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k2-compact-noop-", onTestFinished);
	writeFileSync(join(root, "small.txt"), "synthetic-small-output\n");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const streams = spyStreams();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["read"],
		extensionFactories: [(pi) => registerCompaction(pi)],
	});
	try {
		let outgoing = "";
		host.harness.setResponses([
			toolCall("read", { path: "small.txt" }),
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-small-answer");
			},
		]);
		await host.submit("read small file");
		expect(outgoing).toContain("synthetic-small-output");
		expect(outgoing).not.toContain("compacted tool output:");
		expect(readSession(manager)).toContain("synthetic-small-output");
		expect(streams.stderr).toBe("");
	} finally {
		streams.restore();
		await host.dispose();
	}
});

test("session_before_compact enriches successful runner result with spine and defers cleanly on throw", async ({
	onTestFinished,
}) => {
	// 1. Successful custom runner result enriched with Orchestration Spine
	const root = makeTestTempDir("transcript-k2-compact-ok-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const streams = spyStreams();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) =>
				registerCompaction(pi, {
					runCompact: async (preparation) => ({
						summary: "SYNTHETIC-PRECOMPACT-SUMMARY",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
					}),
				}),
		],
	});
	try {
		const pad = "w".repeat(40_000);
		host.harness.setResponses([fauxAssistantMessage(`turn-1-answer ${pad}`)]);
		await host.submit(`turn 1 question ${pad}`);
		host.harness.setResponses([fauxAssistantMessage(`turn-2-answer ${pad}`)]);
		await host.submit(`turn 2 question ${pad}`);
		host.harness.setResponses([fauxAssistantMessage("turn-3-answer")]);
		await host.submit("turn 3 question");

		const compacted = await host.harness.session.compact();
		expect(compacted.summary).toContain("SYNTHETIC-PRECOMPACT-SUMMARY");
		const jsonl = readSession(manager);
		expect(jsonl).toContain('"type":"compaction"');
		expect(jsonl).toContain("SYNTHETIC-PRECOMPACT-SUMMARY");

		let afterCompactCtx = "";
		host.harness.setResponses([
			(context) => {
				afterCompactCtx = JSON.stringify(context);
				return fauxAssistantMessage("post-compact-answer");
			},
		]);
		await host.submit("post compact question");
		expect(afterCompactCtx).toContain("SYNTHETIC-PRECOMPACT-SUMMARY");
		expect(streams.stderr).toBe("");
	} finally {
		streams.restore();
		await host.dispose();
	}

	// 2. Throwing runner returns undefined and defers to stock host compaction without leaking error text
	const errRoot = makeTestTempDir("transcript-k2-compact-throw-", onTestFinished);
	const errManager = SessionManager.create(errRoot, join(errRoot, "sessions"));
	const errStreams = spyStreams();
	const errHost = await createInteractiveHarness({
		cwd: errRoot,
		sessionManager: errManager,
		extensionFactories: [
			(pi) =>
				registerCompaction(pi, {
					runCompact: async () => {
						throw new Error("synthetic-compact-boom");
					},
				}),
		],
	});
	try {
		const pad = "w".repeat(40_000);
		errHost.harness.setResponses([fauxAssistantMessage(`err-turn-1 ${pad}`)]);
		await errHost.submit(`err turn 1 ${pad}`);
		errHost.harness.setResponses([fauxAssistantMessage(`err-turn-2 ${pad}`)]);
		await errHost.submit(`err turn 2 ${pad}`);
		errHost.harness.setResponses([fauxAssistantMessage("err-turn-3")]);
		await errHost.submit("err turn 3");
		// Stock fallback compaction calls the faux model for its own summary
		errHost.harness.setResponses([fauxAssistantMessage("STOCK-FALLBACK-SUMMARY")]);
		const fallback = await errHost.harness.session.compact();
		expect(fallback.summary).toContain("STOCK-FALLBACK-SUMMARY");
		expect(errStreams.stderr).toBe("");
		expect(readSession(errManager)).not.toContain("synthetic-compact-boom");
	} finally {
		errStreams.restore();
		await errHost.dispose();
	}
});

test("microcompaction transforms outgoing context across print, JSON, and RPC without rewriting session JSONL", async ({
	onTestFinished,
}) => {
	const bulk = `synthetic-bulk-marker ${"x".repeat(6000)}`;

	// Print text & JSON modes
	for (const mode of ["text", "json"] as const) {
		const root = makeTestTempDir(`transcript-k2-compact-${mode}-`, onTestFinished);
		writeFileSync(join(root, "bulk.txt"), bulk);
		let lastOutgoing = "";
		const obsResult = await runHeadless(mode, {
			root,
			initialActiveToolNames: ["read"],
			factories: [(pi) => registerCompaction(pi)],
			commands: [
				"read bulk.txt",
				"followup 0",
				"followup 1",
				"followup 2",
				"followup 3",
				"followup 4",
				"followup 5",
				"followup 6",
			],
			setup: (h) => {
				h.setResponses([
					toolCall("read", { path: "bulk.txt" }),
					fauxAssistantMessage("read-done"),
					...Array.from({ length: 7 }, () => (context: unknown) => {
						lastOutgoing = JSON.stringify(context);
						return fauxAssistantMessage(`synthetic-compact-answer-${mode}`);
					}),
				]);
			},
		});
		expect(obsResult.code).toBe(0);
		const obs = { ...obsResult, outgoing: obsResult.requests };
		expect(lastOutgoing).toContain("compacted tool output: read");
		expect(lastOutgoing).not.toContain("synthetic-bulk-marker");
		expect(obs.persisted).toContain("synthetic-bulk-marker");
		expect(obs.stderr).toBe("");
		if (mode === "text") {
			expect(obs.stdout).toContain("synthetic-compact-answer-text");
			expect(obs.stdout).not.toContain("compacted tool output: read");
		}
	}

	// RPC mode
	const rpcRoot = makeTestTempDir("transcript-k2-compact-rpc-", onTestFinished);
	writeFileSync(join(rpcRoot, "bulk.txt"), bulk);
	const rpcManager = SessionManager.create(rpcRoot, join(rpcRoot, "sessions"));
	let rpcLastOutgoing = "";
	const rpcHarness = await createHarness({
		cwd: rpcRoot,
		sessionManager: rpcManager,
		initialActiveToolNames: ["read"],
		extensionFactories: [(pi) => registerCompaction(pi)],
	});
	rpcHarness.setResponses([
		toolCall("read", { path: "bulk.txt" }),
		fauxAssistantMessage("rpc-read-done"),
		...Array.from({ length: 7 }, () => (context: unknown) => {
			rpcLastOutgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-compact-answer-rpc");
		}),
	]);
	try {
		const steps = [
			"read bulk.txt",
			"followup 0",
			"followup 1",
			"followup 2",
			"followup 3",
			"followup 4",
			"followup 5",
			"followup 6",
		].map((message, index) => ({
			message,
			settled: (o: { lines: Record<string, unknown>[] }) =>
				o.lines.filter((line) => line.type === "agent_end").length >= index + 1,
		}));
		const out = await runStockRpc(rpcHarness, steps);
		expect(rpcLastOutgoing).toContain("compacted tool output: read");
		expect(rpcLastOutgoing).not.toContain("synthetic-bulk-marker");
		expect(readSession(rpcManager)).toContain("synthetic-bulk-marker");
		expect(out.stderr).toBe("");
	} finally {
		rpcHarness.cleanup();
	}
});
