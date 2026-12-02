import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { createOwnedHelper } from "./fixtures/owned-helper.mjs";

test("teardown reaps only the started daemon and removes its private socket", async () => {
	const helper = createOwnedHelper(process.execPath, [
		fileURLToPath(new URL("./fixtures/fake-serve.mjs", import.meta.url)),
	]);
	const other = createOwnedHelper(process.execPath, [
		fileURLToPath(new URL("./fixtures/fake-serve.mjs", import.meta.url)),
	]);
	try {
		await helper.start();
		await other.start();
		const pid = helper.pid;
		assert.ok(pid);
		assert.ok(existsSync(helper.socketPath));
		await helper.stop();
		assert.equal(existsSync(helper.socketPath), false);
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		assert.ok(existsSync(other.socketPath));
		const otherPid = other.pid;
		assert.ok(otherPid);
		process.kill(otherPid, 0);
	} finally {
		await helper.dispose();
		await other.dispose();
	}
});
