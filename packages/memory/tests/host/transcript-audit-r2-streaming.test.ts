/** r2 transcript audit: memory slash command typed while a turn streams in the stock TUI. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeOwnedTempDir, makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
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

function splitContext(context: { messages: unknown[] }): { system: string; convo: string } {
	const [first, ...rest] = context.messages as Array<{ role?: string }>;
	if (first?.role === "system") return { system: JSON.stringify(first), convo: JSON.stringify(rest) };
	return { system: "", convo: JSON.stringify(context.messages) };
}

async function openProbe(
	onTestFinished: (fn: () => void | Promise<void>) => void,
	extensionFactories: ExtensionFactory[],
	options: { cwd?: string } = {},
) {
	const root = options.cwd ?? makeTestTempDir("transcript-r2-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const stderr: string[] = [];
	const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(((
		chunk: string | Uint8Array,
		encodingOrCallback?: unknown,
		callback?: unknown,
	) => {
		stderr.push(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stderr.write);
	let host: InteractiveHarness;
	try {
		host = await createInteractiveHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories,
			columns: 140,
			rows: 60,
		});
	} catch (error) {
		errSpy.mockRestore();
		throw error;
	}
	onTestFinished(async () => {
		await host.dispose();
		errSpy.mockRestore();
	});
	return {
		host,
		stderr,
		flat: () => host.viewport().join(" ").replace(/\s+/g, " "),
		session() {
			const file = manager.getSessionFile();
			const disk = file && existsSync(file) ? readFileSync(file, "utf8") : "";
			return `${disk}\n${JSON.stringify(manager.getEntries())}`;
		},
	};
}

test("memory: /memory entries typed mid-stream notifies without joining the running turn, session or next request", async ({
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
	const expected = /MEMORY\.md has no active entries/;
	const turn = probe.host.submit("question-r2");
	await started.promise;
	// the stock editor refuses submit while streaming; the session's own prompt path runs extension commands at once
	onTestFinished(() => release.resolve());
	await probe.host.harness.session.prompt("/memory entries");
	await probe.host.settle();
	// (a)/(b): the notice is painted while the turn is still running
	expect(probe.flat()).toMatch(expected);
	release.resolve();
	await turn;
	expect(seen[0]).not.toMatch(expected);
	await probe.host.submit("follow-up-r2");
	expect(seen[1]).not.toMatch(expected);
	expect(probe.session()).not.toMatch(expected);
	expect(probe.stderr.join("")).toBe("");
});
