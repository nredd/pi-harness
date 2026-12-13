import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test, vi } from "vitest";

import { createGeminiFetch, GEMINI_MAX_HEADER_SIZE } from "../src/gemini-web.ts";
import { runNode } from "./fixtures/run-node.ts";

// Proxy env vars would route the dedicated EnvHttpProxyAgent (and the
// simulated host-agent dispatcher) away from the local test server.
const PROXY_ENV = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"http_proxy",
	"https_proxy",
	"ALL_PROXY",
	"all_proxy",
	"NO_PROXY",
	"no_proxy",
];

test("createGeminiFetch wires a dedicated agent with a >16 KiB header budget", async () => {
	const agentOpts = [];
	const agentInstances = [];
	const fetchCalls = [];
	const stubUndici = {
		EnvHttpProxyAgent: class {
			constructor(opts) {
				agentOpts.push(opts);
				agentInstances.push(this);
			}
		},
		fetch: async (input, init) => {
			fetchCalls.push({ input, init });
			return new Response("ok");
		},
	};

	// @ts-expect-error -- untyped upstream test double
	const geminiFetch = createGeminiFetch(stubUndici);
	await geminiFetch("https://gemini.google.com/app", { headers: { cookie: "a=b" } });

	assert.equal(agentOpts.length, 1);
	const opts = agentOpts[0];
	assert.equal(opts.maxHeaderSize, GEMINI_MAX_HEADER_SIZE);
	// The whole point: Google frontend responses exceed undici's 16 KiB default
	// over HTTP/1.1, so the dedicated budget must be well above it.
	assert.ok(opts.maxHeaderSize > 16 * 1024, "header budget must exceed undici's 16 KiB default");
	assert.equal(opts.allowH2, false);
	assert.equal(opts.pipelining, 1);

	assert.equal(fetchCalls.length, 1);
	// Requests must go through the dedicated agent, not the ambient global dispatcher.
	assert.equal(fetchCalls[0].input, "https://gemini.google.com/app");
	assert.equal(fetchCalls[0].init.dispatcher, agentInstances[0]);
});

test("dedicated agent fetches oversized-header responses the pi-style global dispatcher rejects", async () => {
	const server = createServer((_req, res) => {
		// ~85 KiB of response headers: Google's /app page routinely exceeds the
		// 16 KiB default maxHeaderSize when served over HTTP/1.1.
		for (let i = 0; i < 40; i++) res.setHeader(`X-Large-${i}`, "x".repeat(2048));
		res.end("payload-ok");
	});
	// @ts-expect-error -- untyped upstream test double
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	// @ts-expect-error -- untyped upstream test double
	const url = `http://127.0.0.1:${server.address().port}/`;

	const undici = await import("undici");
	const savedDispatcher = undici.getGlobalDispatcher();
	const savedEnv = Object.fromEntries(PROXY_ENV.map((k) => [k, process.env[k]]));
	for (const k of PROXY_ENV) delete process.env[k];

	try {
		// Simulate the host agent (pi): an HTTP/1.1-only global dispatcher with
		// undici's default 16 KiB maxHeaderSize.
		undici.setGlobalDispatcher(new undici.EnvHttpProxyAgent({ allowH2: false }));

		// Control: the ambient global fetch must choke on the oversized headers.
		await assert.rejects(
			() => fetch(url).then((r) => r.text()),
			(err) => {
				// @ts-expect-error -- untyped upstream test double
				const detail = String(err.cause?.code ?? err.message);
				assert.match(detail, /HEADERS_OVERFLOW|fetch failed/i);
				return true;
			},
		);

		// Fix: the dedicated agent returns the same response without error.
		const geminiFetch = createGeminiFetch(undici);
		const res = await geminiFetch(url);
		assert.equal(res.status, 200);
		assert.equal(await res.text(), "payload-ok");
	} finally {
		undici.setGlobalDispatcher(savedDispatcher);
		for (const k of PROXY_ENV) {
			if (savedEnv[k] === undefined) delete process.env[k];
			else process.env[k] = savedEnv[k];
		}
		server.close();
	}
});

test("resolveGeminiFetch falls back to the ambient global fetch when undici is not resolvable", async () => {
	// A throwing factory makes the dynamic undici import fail, exercising the fallback path.
	vi.resetModules();
	vi.doMock("undici", () => {
		throw new Error("Cannot find package 'undici'");
	});
	try {
		const { resolveGeminiFetch: resolveWithoutUndici } = await import("../src/gemini-web.ts");
		assert.equal(await resolveWithoutUndici(), globalThis.fetch);
	} finally {
		vi.doUnmock("undici");
		vi.resetModules();
	}
});

test("resolveGeminiFetch surfaces dedicated agent construction errors", async () => {
	const env = { ...process.env, HTTPS_PROXY: "not a url" };
	const script = [
		`import { resolveGeminiFetch } from ${JSON.stringify(new URL("../src/gemini-web.ts", import.meta.url).href)};`,
		"await resolveGeminiFetch();",
	].join("\n");
	const result = await runNode(["--input-type=module"], {
		input: script,
		encoding: "utf8",
		env,
	});

	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /Invalid URL/);
});
