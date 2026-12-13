import assert from "node:assert/strict";
import { test } from "vitest";
import { awaitWithAbort } from "../src/abortable.ts";

test("without a signal the operation is returned untouched", async () => {
	assert.equal(await awaitWithAbort(Promise.resolve(7)), 7);
});

test("a signal that never fires lets the operation settle and is detached afterwards", async () => {
	const controller = new AbortController();
	assert.equal(await awaitWithAbort(Promise.resolve("ok"), controller.signal), "ok");
	controller.abort();
});

test("an already aborted signal rejects even if the operation would succeed", async () => {
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(awaitWithAbort(new Promise(() => {}), controller.signal), /^Error: Aborted$/);
	await assert.rejects(awaitWithAbort(Promise.resolve(1), controller.signal), /^Error: Aborted$/);
});

test("aborting while waiting rejects without waiting for the operation", async () => {
	const controller = new AbortController();
	const pending = awaitWithAbort(new Promise(() => {}), controller.signal);
	controller.abort();
	await assert.rejects(pending, /^Error: Aborted$/);
});

test("an abort that lands as the operation finishes still wins", async () => {
	const controller = new AbortController();
	const pending = awaitWithAbort(
		new Promise((resolve) => {
			setTimeout(() => {
				resolve("late");
				controller.abort();
			}, 0);
		}),
		controller.signal,
	);
	await assert.rejects(pending, /^Error: Aborted$/);
});
