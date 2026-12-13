import assert from "node:assert/strict";
import { test } from "vitest";
import { runNode } from "./fixtures/run-node.ts";

for (const kind of ["page", "rewrite"]) {
	for (const outcome of ["resolve", "reject"]) {
		test(`${kind} cancels before cold compat import ${outcome}s without late completion`, async () => {
			const moduleUrl = new URL(kind === "page" ? "../src/page-query.ts" : "../src/query-rewrite.ts", import.meta.url)
				.href;
			// A gated mock factory stands in for the child's ESM loader hook: the cold import stays pending.
			const mocks = `
				vi.doMock("@earendil-works/pi-ai/compat", async () => {
					globalThis.importStarted();
					await globalThis.importGate;
					return { complete() { globalThis.calls++; return { content: [{ text: "late" }] }; } };
				});
			`;
			const child = await runNode(["--input-type=module"], {
				encoding: "utf8",
				timeout: 10_000,
				input: `
					import assert from "node:assert/strict";
					import { mkdtemp, rm } from "node:fs/promises";
					import { tmpdir } from "node:os";
					import { join } from "node:path";
					${mocks}
					const root = await mkdtemp(join(tmpdir(), "query-cold-abort-"));
					process.env.PI_CODING_AGENT_DIR = root;
					try {
						const api = await import(${JSON.stringify(moduleUrl)});
						const started = new Promise(resolve => { globalThis.importStarted = resolve; });
						let release, reject;
						globalThis.importGate = new Promise((yes, no) => { release = yes; reject = no; });
						globalThis.calls = 0;
						const model = { provider: "anthropic", id: "claude-haiku-4-5", input: ["text"], contextWindow: 10000 };
						const ctx = { model, scopedModels: [], modelRegistry: {
							find: () => model, getAvailable: () => [model], getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }),
						} };
						const controller = new AbortController();
						const pending = ${JSON.stringify(kind)} === "page"
							? api.answerFromPage({ question: "Q", pageText: "P", sourceUrl: "https://example.com" }, ctx, controller.signal)
							: api.rewriteSearchQuery("Q", ctx, controller.signal);
						const rejected = assert.rejects(pending, /^Error: Aborted$/);
						await started;
						controller.abort();
						// Import remains gated until the public operation acknowledges cancellation.
						await rejected;
						if (${JSON.stringify(outcome)} === "reject") reject(new Error("late import failure"));
						else release();
						await import("@earendil-works/pi-ai/compat").catch(() => {});
						await new Promise(resolve => setImmediate(resolve));
						assert.equal(globalThis.calls, 0);
					} finally { await rm(root, { recursive: true, force: true }); }
				`,
			});
			assert.equal(child.status, 0, `${child.error ?? ""}\n${child.stderr}`);
		});
	}
}
