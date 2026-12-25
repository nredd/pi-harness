/** What the terminal shows when `session-kit` puts a summary in while a task runs (#2017). */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import compactTools from "../../packages/compact-tools/src/index.ts";
import { register as registerCompaction } from "../../packages/session-kit/src/compaction/index.ts";
import { defaultCompactRunner } from "../../packages/session-kit/src/compaction/precompact.ts";

test("a swap during a run redraws the chat with the summary, its tool rows and the new footer", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("compaction-tui-", onTestFinished);
	// 10,000 tokens a read, by the faux provider's estimate.
	const files = Array.from({ length: 10 }, (_, i) => {
		const file = join(root, `part-${i}.txt`);
		writeFileSync(file, `${"w".repeat(100)}\n`.repeat(396));
		return file;
	});
	let summarized: Promise<unknown> = Promise.resolve();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: SessionManager.create(root, join(root, "sessions")),
		models: [{ id: "medium", contextWindow: 100_000 }],
		settings: { compaction: { enabled: true, reserveTokens: 5_000, keepRecentTokens: 12_000 } },
		initialActiveToolNames: ["read"],
		extensionFactories: [
			compactTools,
			(pi) =>
				registerCompaction(pi, {
					runCompact: (preparation, ctx, signal, instructions) => {
						const done = defaultCompactRunner(preparation, ctx, signal, instructions);
						summarized = done;
						return done;
					},
				}),
		],
	});
	try {
		const read = (path: string) => fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" });
		const replies = files.map(read);
		let before: string[] = [];
		const respond = async (context: unknown) => {
			if (JSON.stringify(context).includes("context summarization assistant")) {
				return fauxAssistantMessage("SUMMARY-OF-THE-EARLY-READS");
			}
			await summarized;
			const next = replies.shift();
			// The last read's request is the last one before the swap.
			if (replies.length === 0 && next) {
				await host.settle();
				before = host.viewport();
			}
			return next ?? fauxAssistantMessage("TASK-DONE");
		};
		host.harness.setResponses(Array.from({ length: 20 }, () => respond));
		await host.submit("TASK-START");

		// Before: one group of nine reads, and a footer at the limit.
		expect(before.join("\n")).toContain("Read 9 files");
		expect(before.join("\n")).toMatch(/9\d\.\d%\/100k/);
		// After: the reads that were kept, grouped anew, then the summary, and the footer at its new size.
		const screen = host.viewport().join("\n");
		expect(screen).not.toContain("Read 9 files");
		expect(screen).toMatch(/Read 2 files[^\n]*\n\s*\n\s*\[compaction\]\s*\n\s*\n\s*Compacted from [\d,]+ tokens/);
		expect(screen).toContain("TASK-DONE");
		expect(screen).toMatch(/2\d\.\d%\/100k/);
	} finally {
		await host.dispose();
	}
});
