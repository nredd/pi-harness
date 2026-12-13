import assert from "node:assert/strict";
import { test } from "vitest";
import { WorkflowError, WorkflowErrorCode } from "../src/errors.js";
import { applyPreSpawnModel, type PreSpawnModelContext } from "../src/pre-spawn-model.js";

const ctx = { label: "probe" } as PreSpawnModelContext;

async function rejection(resolver: unknown): Promise<WorkflowError> {
	try {
		await applyPreSpawnModel(resolver as never, ctx);
	} catch (error) {
		assert.ok(error instanceof WorkflowError);
		return error;
	}
	return assert.fail("expected the policy to be rejected");
}

test("applyPreSpawnModel wraps thrown values and rethrows workflow errors untouched", async () => {
	const own = new WorkflowError("own", WorkflowErrorCode.MODEL_SPAWN_REJECTED, { recoverable: false });
	assert.equal(
		await rejection(() => {
			throw own;
		}),
		own,
	);
	assert.equal(
		(
			await rejection(() => {
				throw new Error("boom");
			})
		).message,
		"boom",
	);
	assert.equal(
		(
			await rejection(() => {
				throw "plain string";
			})
		).message,
		"plain string",
	);
});

test("applyPreSpawnModel rejects malformed decisions and incomplete use or reject decisions", async () => {
	for (const decision of [undefined, null, "use", {}, { action: 3 }]) {
		assert.match((await rejection(() => decision)).message, /invalid decision/);
	}
	assert.match((await rejection(() => ({ action: "bogus" }))).message, /unknown action "bogus"/);
	assert.equal((await rejection(() => ({ action: "reject", reason: "no" }))).message, "no");
	assert.equal((await rejection(() => ({ action: "reject" }))).message, "preSpawnModel rejected this agent spawn");
	const missing = await rejection(() => ({ action: "use", model: "  " }));
	assert.equal(missing.code, WorkflowErrorCode.MODEL_NOT_FOUND);
	assert.deepEqual(await applyPreSpawnModel(() => ({ action: "use", model: "p/m" }), ctx), {
		action: "use",
		model: "p/m",
	});
});
