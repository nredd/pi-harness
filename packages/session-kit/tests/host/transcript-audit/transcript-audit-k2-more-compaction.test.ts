import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { register as registerCompaction } from "../../../src/compaction/index.ts";
import { readSession, spyStreams } from "./transcript-audit-support.ts";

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
