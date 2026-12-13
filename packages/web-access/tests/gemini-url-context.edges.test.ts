import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { freshImport } from "./fixtures/harness.ts";

type Mod = typeof import("../src/gemini-url-context.ts");
type Any = (...args: any[]) => any;

const world: Record<string, any> = {};
const LONG = `# Heading Title\n${"body text ".repeat(10)}`;

beforeEach(() => {
	Object.assign(world, {
		adc: false,
		apiKey: "key" as string | null,
		gateway: false,
		webCookies: null as unknown,
		queryResult: LONG as unknown,
		queryError: null as unknown,
		queryOptions: null as unknown,
		reply: (() => Response.json({ candidates: [{ content: { parts: [{ text: LONG }] } }] })) as Any,
		fetchCalls: [] as unknown[][],
		events: [] as unknown[][],
	});
	vi.doMock("../src/activity.ts", () => ({
		activityMonitor: {
			logStart: (entry: unknown) => {
				world.events.push(["start", entry]);
				return "id1";
			},
			logComplete: (...args: unknown[]) => world.events.push(["complete", ...args]),
			logError: (...args: unknown[]) => world.events.push(["error", ...args]),
		},
	}));
	vi.doMock("../src/gemini-adc.ts", () => ({ isGeminiAdcAvailable: () => world.adc }));
	vi.doMock("../src/gemini-api.ts", () => ({
		DEFAULT_MODEL: "model-x",
		getApiKey: async () => world.apiKey,
		getVersionedApiBase: () => "https://api.test/v1",
		isGatewayConfigured: () => world.gateway,
		fetchGeminiApi: async (...args: unknown[]) => {
			world.fetchCalls.push(args);
			return world.reply();
		},
	}));
	vi.doMock("../src/gemini-web.ts", () => ({
		isGeminiWebAvailable: async () => world.webCookies,
		queryWithCookies: async (_prompt: string, _cookies: unknown, options: unknown) => {
			world.queryOptions = options;
			if (world.queryError) throw world.queryError;
			return world.queryResult;
		},
	}));
});

afterEach(() => {
	for (const m of ["activity", "gemini-adc", "gemini-api", "gemini-web"]) vi.doUnmock(`../src/${m}.ts`);
});

const load = () => freshImport<Mod>("gemini-url-context.ts");
const reply = (body: unknown, status = 200) => {
	world.reply = () => Response.json(body, { status });
};
const lastEvent = () => world.events.at(-1);

test("url_context extraction returns the model text with a heading title", async () => {
	const { extractWithUrlContext } = await load();
	const result = await extractWithUrlContext("https://example.com/a/page");
	assert.deepEqual(result, { url: "https://example.com/a/page", title: "Heading Title", content: LONG, error: null });
	const [endpoint, init, key] = world.fetchCalls[0];
	assert.equal(endpoint, "https://api.test/v1/models/model-x:generateContent");
	assert.equal(init.method, "POST");
	assert.equal(key, "key");
	assert.deepEqual(JSON.parse(init.body).tools, [{ url_context: {} }]);
	assert.deepEqual(lastEvent(), ["complete", "id1", 200]);
});

test("url_context falls back to the path segment, then the url, for the title", async () => {
	const { extractWithUrlContext } = await load();
	const plain = "plain text without any heading ".repeat(5);
	reply({ candidates: [{ content: { parts: [{ text: plain }, {}] } }] });
	assert.equal((await extractWithUrlContext("https://example.com/docs/guide"))?.title, "guide");
	assert.equal((await extractWithUrlContext("https://example.com/"))?.title, "https://example.com/");
});

test("url_context skips the api key lookup under ADC, and accepts a gateway without a key", async () => {
	const { extractWithUrlContext } = await load();
	world.adc = true;
	world.apiKey = "never-used";
	assert.ok(await extractWithUrlContext("https://example.com/x", new AbortController().signal));
	assert.equal(world.fetchCalls[0][2], null);
	world.adc = false;
	world.apiKey = null;
	world.gateway = true;
	assert.ok(await extractWithUrlContext("https://example.com/x"));
});

test("url_context returns null without credentials and logs nothing", async () => {
	const { extractWithUrlContext } = await load();
	world.apiKey = null;
	assert.equal(await extractWithUrlContext("https://example.com/x"), null);
	assert.deepEqual(world.events, []);
});

test("url_context returns null for a non-ok response", async () => {
	const { extractWithUrlContext } = await load();
	reply({}, 503);
	assert.equal(await extractWithUrlContext("https://example.com/x"), null);
	assert.deepEqual(lastEvent(), ["complete", "id1", 503]);
});

test("url_context returns null when retrieval was unsafe or failed, but not when it succeeded or was empty", async () => {
	const { extractWithUrlContext } = await load();
	const withStatus = (url_retrieval_status: string) =>
		reply({
			candidates: [
				{
					content: { parts: [{ text: LONG }] },
					url_context_metadata: { url_metadata: [{ url_retrieval_status }] },
				},
			],
		});
	withStatus("URL_RETRIEVAL_STATUS_UNSAFE");
	assert.equal(await extractWithUrlContext("https://example.com/x"), null);
	withStatus("URL_RETRIEVAL_STATUS_ERROR");
	assert.equal(await extractWithUrlContext("https://example.com/x"), null);
	withStatus("URL_RETRIEVAL_STATUS_SUCCESS");
	assert.ok(await extractWithUrlContext("https://example.com/x"));
	reply({
		candidates: [{ content: { parts: [{ text: LONG }] }, url_context_metadata: { url_metadata: [] } }],
	});
	assert.ok(await extractWithUrlContext("https://example.com/x"));
});

test("url_context returns null for missing or short content", async () => {
	const { extractWithUrlContext } = await load();
	reply({});
	assert.equal(await extractWithUrlContext("https://example.com/x"), null);
	reply({ candidates: [{ content: { parts: [{ text: "short" }] } }] });
	assert.equal(await extractWithUrlContext("https://example.com/x"), null);
});

test("url_context rethrows credential and config parse failures", async () => {
	const { extractWithUrlContext } = await load();
	const { CredentialResolutionError } = await import("../src/credential-source.ts");
	world.reply = () => {
		throw new CredentialResolutionError("Gemini", "oauth-credential-rejected");
	};
	await assert.rejects(extractWithUrlContext("https://example.com/x"), /credential resolution failed/);
	world.reply = () => {
		throw new Error("Failed to parse /x/web-search.json: oops");
	};
	await assert.rejects(extractWithUrlContext("https://example.com/x"), /Failed to parse/);
});

test("url_context logs aborts as status 0 and other failures as errors, including non-Error throws", async () => {
	const { extractWithUrlContext } = await load();
	world.reply = () => {
		throw new Error("The operation was ABORTED");
	};
	assert.equal(await extractWithUrlContext("https://example.com/x"), null);
	assert.deepEqual(lastEvent(), ["complete", "id1", 0]);
	world.reply = () => {
		throw new Error("boom");
	};
	assert.equal(await extractWithUrlContext("https://example.com/x"), null);
	assert.deepEqual(lastEvent(), ["error", "id1", "boom"]);
	world.reply = () => {
		throw "plain string";
	};
	assert.equal(await extractWithUrlContext("https://example.com/x"), null);
	assert.deepEqual(lastEvent(), ["error", "id1", "plain string"]);
});

test("gemini web extraction needs cookies", async () => {
	const { extractWithGeminiWeb } = await load();
	assert.equal(await extractWithGeminiWeb("https://example.com/x"), null);
	assert.deepEqual(world.events, []);
});

test("gemini web extraction returns the answer text and forwards the signal", async () => {
	const { extractWithGeminiWeb } = await load();
	world.webCookies = { a: "b" };
	const signal = new AbortController().signal;
	const result = await extractWithGeminiWeb("https://example.com/p/q", signal);
	assert.deepEqual(result, { url: "https://example.com/p/q", title: "Heading Title", content: LONG, error: null });
	assert.deepEqual(world.queryOptions, { signal, timeoutMs: 60000 });
	assert.deepEqual(lastEvent(), ["complete", "id1", 200]);
});

test("gemini web extraction returns null for empty or short answers", async () => {
	const { extractWithGeminiWeb } = await load();
	world.webCookies = { a: "b" };
	world.queryResult = "";
	assert.equal(await extractWithGeminiWeb("https://example.com/x"), null);
	world.queryResult = "short";
	assert.equal(await extractWithGeminiWeb("https://example.com/x"), null);
});

test("gemini web extraction rethrows credential errors and logs the rest", async () => {
	const { extractWithGeminiWeb } = await load();
	const { CredentialResolutionError } = await import("../src/credential-source.ts");
	world.webCookies = { a: "b" };
	world.queryError = new CredentialResolutionError("Gemini", "oauth-credential-rejected");
	await assert.rejects(extractWithGeminiWeb("https://example.com/x"), /credential resolution failed/);
	world.queryError = new Error("request Aborted");
	assert.equal(await extractWithGeminiWeb("https://example.com/x"), null);
	assert.deepEqual(lastEvent(), ["complete", "id1", 0]);
	world.queryError = new Error("boom");
	assert.equal(await extractWithGeminiWeb("https://example.com/x"), null);
	assert.deepEqual(lastEvent(), ["error", "id1", "boom"]);
	world.queryError = "plain";
	assert.equal(await extractWithGeminiWeb("https://example.com/x"), null);
	assert.deepEqual(lastEvent(), ["error", "id1", "plain"]);
});
