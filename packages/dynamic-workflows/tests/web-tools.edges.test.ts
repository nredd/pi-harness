/** Coverage for web fetch limits: the request timeout and a body stream that refuses to cancel. */

import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import { createWebFetchTool, readBodyCapped } from "../src/web-tools.js";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("web fetch limits", () => {
	it("aborts a request that outlives its timeout", async () => {
		vi.useFakeTimers();
		vi.stubGlobal(
			"fetch",
			(_url: string, init: { signal: AbortSignal }) =>
				new Promise((_resolve, reject) => {
					init.signal.addEventListener("abort", () => reject(new Error("request aborted")));
				}),
		);
		const tool = createWebFetchTool();
		const pending = tool.execute("id", { url: "https://example.test/slow" }, undefined, undefined, {} as never);
		await vi.advanceTimersByTimeAsync(15_000);
		const result = await pending;
		assert.match(JSON.stringify(result.content), /web_fetch failed for https:\/\/example.test\/slow: request aborted/);
	});

	it("keeps the capped body even when cancelling the stream fails", async () => {
		const big = new Uint8Array(2 * 1024 * 1024 + 10).fill(97);
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(big);
			},
			cancel() {
				throw new Error("cancel refused");
			},
		});
		const text = await readBodyCapped(new Response(body));
		assert.equal(text.length, 2 * 1024 * 1024);
	});
});
