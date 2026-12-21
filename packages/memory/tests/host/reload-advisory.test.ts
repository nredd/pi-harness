import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { openProbe } from "../../../test-lib/tests/transcript-audit-r2-support.ts";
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
	const probe = await openProbe(onTestFinished, [registerMemory]);
	await probe.host.settle();
	expect((probe.flat().match(/memory_search requires qmd/g) ?? []).length).toBe(1);
	await probe.host.harness.session.reload();
	await probe.host.settle();
	expect((probe.flat().match(/memory_search requires qmd/g) ?? []).length).toBe(1);
});
