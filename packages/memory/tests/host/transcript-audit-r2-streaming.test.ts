/** r2 transcript audit: memory slash command typed while a turn streams in the stock TUI. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { openProbe, splitContext } from "@nredd/pi-test-lib/probe";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import registerMemory, {
	_clearEmbedInFlight,
	_clearQmdStatusCaches,
	_clearUpdateTimer,
	_resetBaseDir,
	_resetExecFileForTest,
	_resetMemorySnapshot,
	_setBaseDir,
	_setExecFileForTest,
	_setQmdAvailable,
} from "../../src/index.ts";

vi.setConfig({ testTimeout: 60_000 });

test("memory: /memory entries typed mid-stream opens the report without joining the running turn, session or next request", async ({
	onTestFinished,
}) => {
	const { dir, remove } = makeOwnedTempDir("pi-memory-r2-stream-");
	_setBaseDir(dir);
	_setQmdAvailable(false);
	_clearQmdStatusCaches();
	_clearEmbedInFlight();
	_resetMemorySnapshot();
	_setExecFileForTest(((_f: string, _a: unknown, _o: unknown, cb: (e: Error | null, o: string, s: string) => void) =>
		cb(new Error("spawn qmd ENOENT"), "", "")) as never);
	onTestFinished(() => {
		_clearUpdateTimer();
		_resetExecFileForTest();
		_clearQmdStatusCaches();
		_resetBaseDir();
		remove();
	});
	writeFileSync(join(dir, "MEMORY.md"), "# Synthetic memory\n\n- Remember a synthetic detail.\n");
	const probe = await openProbe(onTestFinished, [registerMemory], { cwd: join(dir, "..") });
	await probe.host.settle();
	const started = deferred();
	const release = deferred();
	const seen: string[] = [];
	probe.host.harness.setResponses([
		async (context) => {
			seen.push(JSON.stringify(context));
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("first-answer");
		},
		(context) => {
			seen.push(splitContext(context).convo);
			return fauxAssistantMessage("second-answer");
		},
	]);
	const expected = /Active MEMORY\.md entries/;
	const turn = probe.host.submit("question-r2");
	await started.promise;
	// the stock editor refuses submit while streaming; the session's own prompt path runs extension commands at once
	onTestFinished(() => release.resolve());
	await probe.host.harness.session.prompt("/memory entries");
	await probe.host.settle();
	// The report opens while the turn is still running.
	expect(probe.flat()).toMatch(expected);
	release.resolve();
	await turn;
	expect(seen[0]).not.toMatch(expected);
	probe.host.input("\x1b");
	await probe.host.settle();
	expect(probe.flat()).not.toMatch(expected);
	await probe.host.submit("follow-up-r2");
	expect(seen[1]).not.toMatch(expected);
	expect(probe.session()).not.toMatch(expected);
	expect(probe.stderr.join("")).toBe("");
});
