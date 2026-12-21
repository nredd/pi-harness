import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeOwnedTempDir, makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import registerMemory, {
	_clearUpdateTimer,
	_resetBaseDir,
	_resetExecFileForTest,
	_setBaseDir,
	_setExecFileForTest,
} from "../../src/index.ts";

test("missing qmd advisory is not repeated on stock host reload", async ({ onTestFinished }) => {
	const temp = makeOwnedTempDir("memory-reload-advisory-");
	_setBaseDir(temp.dir);
	onTestFinished(() => {
		_clearUpdateTimer();
		_resetBaseDir();
		temp.remove();
	});
	_setExecFileForTest(((_file: string, _args: readonly string[], _options: unknown, callback: never) => {
		(callback as (error: Error, stdout: string, stderr: string) => void)(new Error("missing qmd"), "", "");
	}) as never);
	onTestFinished(_resetExecFileForTest);
	const host = await createInteractiveHarness({
		cwd: makeTestTempDir("memory-reload-host-", onTestFinished),
		extensionFactories: [registerMemory],
		columns: 120,
		rows: 36,
	});
	onTestFinished(() => host.dispose());
	const flat = () => host.viewport().join(" ").replace(/\s+/g, " ");
	await host.settle();
	expect((flat().match(/memory_search requires qmd/g) ?? []).length).toBe(1);
	await host.harness.session.reload();
	await host.settle();
	expect((flat().match(/memory_search requires qmd/g) ?? []).length).toBe(1);
});
