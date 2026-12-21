/** r2 transcript audit: slash commands typed while a turn streams (memory, computer-use) in the stock TUI. */
import { join } from "node:path";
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
} from "../../memory/src/index.ts";
import { deferred } from "../src/deferred.ts";
import { fauxAssistantMessage } from "../src/harness.ts";
import { makeOwnedTempDir } from "../src/temp-dir.ts";
import { openProbe, splitContext } from "./transcript-audit-r2-support.ts";

vi.setConfig({ testTimeout: 60_000 });

// biome-ignore lint/suspicious/noExplicitAny: computer-use sources are checked under their own tsconfig
const load = (path: string) => import(/* @vite-ignore */ new URL(path, import.meta.url).href) as Promise<any>;
const index = await load("../../computer-use/src/index.ts");
const support = await load("../../computer-use/tests/support/fake-desktop.mjs");

for (const [label, line, expected] of [
	["memory", "/memory entries", /MEMORY\.md has no active entries/],
	["computer-use", "/computer-use", /pi-computer-use configuration/],
] as const) {
	test(`${label}: ${line} typed mid-stream notifies without joining the running turn, session or next request`, async ({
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
		await support.installFakeDesktop(onTestFinished);
		const probe = await openProbe(onTestFinished, [registerMemory, index.default], { cwd: join(dir, "..") });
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
		const turn = probe.host.submit("question-r2");
		await started.promise;
		// the stock editor refuses submit while streaming; the session's own prompt path runs extension commands at once
		onTestFinished(() => release.resolve());
		await probe.host.harness.session.prompt(line);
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
}
