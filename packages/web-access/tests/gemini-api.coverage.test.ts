import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { freshImport, json, stubFetch, tempDir, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/gemini-api.ts");

const CLEAN_ENV = {
	GOOGLE_APPLICATION_CREDENTIALS: undefined,
	GOOGLE_CLOUD_PROJECT: undefined,
	GCLOUD_PROJECT: undefined,
	GOOGLE_CLOUD_LOCATION: undefined,
	GOOGLE_GEMINI_BASE_URL: undefined,
	GEMINI_API_KEY: undefined,
	CLOUDFLARE_API_KEY: undefined,
	GCE_METADATA_HOST: undefined,
	METADATA_SERVER_DETECTION: "none",
};
const GATEWAY = "https://gateway.ai.cloudflare.com/v1/acct/gw/google-ai-studio";

async function setup(config?: unknown, env: Record<string, string | undefined> = {}) {
	withConfig(config, { ...CLEAN_ENV, HOME: tempDir("pi-gemini-api-home-"), ...env });
	return freshImport<Mod>("gemini-api.ts");
}

function adcSetup(extraConfig: Record<string, unknown> = {}) {
	const file = join(tempDir("pi-gemini-api-adc-"), "adc.json");
	writeFileSync(
		file,
		JSON.stringify({ type: "authorized_user", client_id: "i", client_secret: "s", refresh_token: "r" }),
	);
	return setup(
		{ geminiAuth: "adc", geminiProject: "proj", geminiLocation: "loc", ...extraConfig },
		{ GOOGLE_APPLICATION_CREDENTIALS: file },
	);
}

const generateReply = (parts: unknown[], extra: Record<string, unknown> = {}) =>
	json({ candidates: [{ content: { parts }, ...extra }] });

test("config: missing, malformed and cached", async () => {
	assert.equal(await (await setup()).getApiKey(), null);
	const bad = await setup("{nope");
	await assert.rejects(bad.getApiKey(), /Failed to parse .*web-search\.json/);
	const mod = await setup({ geminiApiKey: " k " });
	assert.equal(await mod.getApiKey(), "k");
	assert.equal(await mod.getApiKey(new AbortController().signal), "k");
});

test("api host normalizes environment and configured base urls", async () => {
	assert.equal((await setup()).getApiHost(), "https://generativelanguage.googleapis.com");
	assert.equal((await setup({ geminiBaseUrl: " https://cfg.test/// " })).getApiHost(), "https://cfg.test");
	assert.equal((await setup({ geminiBaseUrl: 3 })).getApiHost(), "https://generativelanguage.googleapis.com");
	assert.equal((await setup({ geminiBaseUrl: " / " })).getApiHost(), "https://generativelanguage.googleapis.com");
	const env = await setup({ geminiBaseUrl: "https://cfg.test" }, { GOOGLE_GEMINI_BASE_URL: "https://env.test/" });
	assert.equal(env.getApiHost(), "https://env.test");
	assert.equal(env.getUploadBase(), "https://env.test/upload/v1beta");
	assert.equal(env.getVersionedApiBase(), "https://env.test/v1beta");
});

test("versioned base switches to Vertex under ADC", async () => {
	const mod = await adcSetup();
	assert.equal(
		mod.getVersionedApiBase(),
		"https://aiplatform.googleapis.com/v1/projects/proj/locations/loc/publishers/google",
	);
});

test("rewriteUploadUrlOrigin re-points foreign origins and leaves the rest alone", async () => {
	const mod = await setup({}, { GOOGLE_GEMINI_BASE_URL: "https://gw.test/prefix" });
	assert.equal(mod.rewriteUploadUrlOrigin("https://gw.test/x?y=1"), "https://gw.test/x?y=1");
	assert.equal(mod.rewriteUploadUrlOrigin("https://other.test/up/1?id=2"), "https://gw.test/prefix/up/1?id=2");
	assert.equal(mod.rewriteUploadUrlOrigin("not a url"), "not a url");
});

test("cloudflare key lookup and gateway detection", async () => {
	const plain = await setup({ cloudflareApiKey: " cfg " });
	assert.equal(plain.getCloudflareApiKey(), "cfg");
	assert.equal(plain.isGatewayConfigured(), false);
	const env = await setup({ cloudflareApiKey: "cfg" }, { CLOUDFLARE_API_KEY: " env " });
	assert.equal(env.getCloudflareApiKey(), "env");
	assert.equal((await setup({ cloudflareApiKey: 3 })).getCloudflareApiKey(), null);
	assert.equal((await setup({}, { CLOUDFLARE_API_KEY: "  " })).getCloudflareApiKey(), null);
	const gateway = await setup({}, { GOOGLE_GEMINI_BASE_URL: GATEWAY, CLOUDFLARE_API_KEY: "cf" });
	assert.equal(gateway.isGatewayConfigured(), true);
	assert.equal((await setup({}, { GOOGLE_GEMINI_BASE_URL: GATEWAY })).isGatewayConfigured(), false);
});

test("buildAuthHeaders chooses the header by routing", async () => {
	const direct = await setup();
	assert.deepEqual(direct.buildAuthHeaders("k"), { "x-goog-api-key": "k" });
	assert.deepEqual(direct.buildAuthHeaders(), {});
	const gateway = await setup({}, { GOOGLE_GEMINI_BASE_URL: GATEWAY, CLOUDFLARE_API_KEY: "cf" });
	assert.deepEqual(gateway.buildAuthHeaders("k"), { "cf-aig-authorization": "Bearer cf" });
	assert.deepEqual(gateway.buildAuthHeaders("k", "explicit"), { "cf-aig-authorization": "Bearer explicit" });
	assert.deepEqual(gateway.buildAuthHeaders("k", null), {});
});

test("availability predicates", async () => {
	assert.equal((await setup()).isGeminiApiAvailable(), false);
	assert.equal((await setup({ geminiApiKey: "k" })).isGeminiApiAvailable(), true);
	assert.equal((await setup({ geminiApiKey: "k" })).isGeminiApiAvailableWithVideo(), true);
	const gateway = await setup({}, { GOOGLE_GEMINI_BASE_URL: GATEWAY, CLOUDFLARE_API_KEY: "cf" });
	assert.equal(gateway.isGeminiApiAvailable(), true);
	assert.equal(gateway.isGeminiApiAvailableWithVideo(), true);
	const adc = await adcSetup();
	assert.equal(adc.isGeminiApiAvailable(), true);
	assert.equal(adc.isGeminiApiAvailableWithVideo(), false);
});

test("fetchGeminiApi rejects credential query parameters", async () => {
	const mod = await setup({ geminiApiKey: "k" });
	for (const name of ["key", "API_KEY"]) {
		await assert.rejects(
			mod.fetchGeminiApi(`https://generativelanguage.googleapis.com/x?${name}=z`),
			/query parameters/,
		);
	}
});

test("fetchGeminiApi sends the resolved key, replacing caller credential headers", async () => {
	const mod = await setup({ geminiApiKey: "cfg-key" });
	const calls = stubFetch(json({ ok: true }));
	const res = await mod.fetchGeminiApi("https://generativelanguage.googleapis.com/v1beta/x", {
		headers: { "x-goog-api-key": "stale", authorization: "Bearer stale", "cf-aig-authorization": "stale", keep: "1" },
		signal: new AbortController().signal,
	});
	const headers = new Headers(calls[0].init?.headers);
	assert.equal(headers.get("x-goog-api-key"), "cfg-key");
	assert.equal(headers.get("authorization"), null);
	assert.equal(headers.get("keep"), "1");
	assert.equal(mod.redactGeminiApiResponse(res, "body cfg-key"), "body [redacted]");
});

test("an explicit null key sends no credentials and permits any host", async () => {
	const mod = await setup({ geminiApiKey: "cfg-key" });
	const calls = stubFetch(json({}));
	await mod.fetchGeminiApi("https://elsewhere.test/x", {}, null);
	assert.equal(new Headers(calls[0].init?.headers).get("x-goog-api-key"), null);
});

test("authenticated requests to other hosts are refused", async () => {
	const mod = await setup({ geminiApiKey: "k" });
	stubFetch(json({}));
	await assert.rejects(mod.fetchGeminiApi("https://elsewhere.test/x"), /host is not allowed/);
	const gateway = await setup({}, { GOOGLE_GEMINI_BASE_URL: GATEWAY, CLOUDFLARE_API_KEY: "cf" });
	await assert.rejects(gateway.fetchGeminiApi("https://elsewhere.test/x"), /host is not allowed/);
	const calls = stubFetch(json({}));
	await gateway.fetchGeminiApi(`${GATEWAY}/v1beta/x`, {}, null);
	assert.equal(new Headers(calls[0].init?.headers).get("cf-aig-authorization"), "Bearer cf");
});

test("ADC mode sends a bearer token to the Vertex host", async () => {
	const mod = await adcSetup();
	const calls = stubFetch((url) =>
		url.startsWith("https://oauth2") ? json({ access_token: "adc-token" }) : json({ ok: true }),
	);
	const signal = new AbortController().signal;
	const res = await mod.fetchGeminiApi("https://aiplatform.googleapis.com/v1/x", { signal }, "ignored");
	assert.equal(new Headers(calls[1].init?.headers).get("authorization"), "Bearer adc-token");
	await mod.fetchGeminiApi("https://aiplatform.googleapis.com/v1/x?alt=sse");
	assert.equal(new Headers(calls[1].init?.headers).get("x-goog-api-key"), null);
	assert.equal(mod.redactGeminiApiResponse(res, "has adc-token inside"), "has [redacted] inside");
	assert.equal(mod.redactGeminiApiResponse(new Response(), "t adc-token", null, "adc-token"), "t [redacted]");
});

test("ADC mode still sends the supplied key to non-Vertex hosts", async () => {
	const mod = await adcSetup();
	const calls = stubFetch(json({}));
	await mod.fetchGeminiApi("https://generativelanguage.googleapis.com/v1beta/x", {}, "k");
	assert.equal(new Headers(calls[0].init?.headers).get("x-goog-api-key"), "k");
	assert.equal(calls.length, 1);
});

test("transport errors are redacted and keep their name", async () => {
	const mod = await setup({ geminiApiKey: "secret-key" });
	const named = Object.assign(new Error("connect failed for secret-key"), { name: "TypeError" });
	stubFetch(named);
	await assert.rejects(mod.fetchGeminiApi("https://generativelanguage.googleapis.com/x"), (error: Error) => {
		assert.equal(error.message, "connect failed for [redacted]");
		assert.equal(error.name, "TypeError");
		return error !== named;
	});
	stubFetch(() => {
		throw "secret-key leaked";
	});
	await assert.rejects(mod.fetchGeminiApi("https://generativelanguage.googleapis.com/x"), (error: Error) => {
		assert.equal(error.message, "[redacted] leaked");
		assert.equal(error.name, "Error");
		return true;
	});
	const clean = new Error("plain");
	stubFetch(clean);
	await assert.rejects(mod.fetchGeminiApi("https://generativelanguage.googleapis.com/x"), (error) => error === clean);
});

test("inline data queries post the payload and return text with reasons", async () => {
	const mod = await setup({ geminiApiKey: "k" });
	const calls = stubFetch(
		generateReply([{ text: "a" }, { text: "" }, { other: 1 }, { text: "b" }], { finishReason: "STOP" }),
	);
	const result = await mod.queryGeminiApiWithInlineData("prompt", "BASE64", "application/pdf", { model: "m1" });
	assert.deepEqual(result, { text: "a\nb", finishReason: "STOP" });
	assert.match(calls[0].url, /\/v1beta\/models\/m1:generateContent$/);
	const body = JSON.parse(calls[0].init?.body as string);
	assert.deepEqual(body.contents[0].parts, [
		{ inlineData: { mimeType: "application/pdf", data: "BASE64" } },
		{ text: "prompt" },
	]);
});

test("inline data queries report block reasons, empty candidates and the supplied key", async () => {
	const mod = await setup();
	const calls = stubFetch(json({ promptFeedback: { blockReason: "SAFETY" } }));
	const result = await mod.queryGeminiApiWithInlineData("p", "d", "image/png", {
		apiKey: "explicit",
		signal: new AbortController().signal,
		timeoutMs: 1000,
	});
	assert.deepEqual(result, { text: "", blockReason: "SAFETY" });
	assert.equal(new Headers(calls[0].init?.headers).get("x-goog-api-key"), "explicit");
	stubFetch(json({ candidates: [{}] }));
	assert.deepEqual(await mod.queryGeminiApiWithInlineData("p", "d", "image/png", { apiKey: "k" }), { text: "" });
});

test("inline data queries need a credential source and surface API errors", async () => {
	const none = await setup();
	await assert.rejects(none.queryGeminiApiWithInlineData("p", "d", "m"), /Gemini API not configured/);
	const mod = await setup({ geminiApiKey: "k" });
	stubFetch(new Response(`bad request k ${"z".repeat(400)}`, { status: 400 }));
	await assert.rejects(mod.queryGeminiApiWithInlineData("p", "d", "m"), (error: Error) => {
		assert.match(error.message, /^Gemini API error 400: bad request \[redacted\] z+$/);
		assert.equal(error.message.length, "Gemini API error 400: ".length + 300);
		return true;
	});
});

test("inline data queries run under ADC without an api key, and under a gateway without one", async () => {
	const adc = await adcSetup();
	const calls = stubFetch((url) =>
		url.startsWith("https://oauth2") ? json({ access_token: "t" }) : generateReply([{ text: "ok" }]),
	);
	assert.deepEqual(await adc.queryGeminiApiWithInlineData("p", "d", "m"), { text: "ok" });
	assert.match(calls[1].url, /^https:\/\/aiplatform\.googleapis\.com\/v1\/projects\/proj\/locations\/loc\//);
	const gateway = await setup({}, { GOOGLE_GEMINI_BASE_URL: GATEWAY, CLOUDFLARE_API_KEY: "cf" });
	stubFetch(generateReply([{ text: "gw" }]));
	assert.deepEqual(await gateway.queryGeminiApiWithInlineData("p", "d", "m"), { text: "gw" });
});

test("video queries post a file reference, with or without a mime type", async () => {
	const mod = await setup({ geminiApiKey: "k" });
	const calls = stubFetch(generateReply([{ text: "x" }, { text: "" }, { text: "y" }]));
	assert.equal(await mod.queryGeminiApiWithVideo("describe", "gs://v", { mimeType: "video/mp4", model: "m2" }), "x\ny");
	assert.match(calls[0].url, /models\/m2:generateContent$/);
	assert.deepEqual(JSON.parse(calls[0].init?.body as string).contents[0].parts, [
		{ fileData: { fileUri: "gs://v", mimeType: "video/mp4" } },
		{ text: "describe" },
	]);
	await mod.queryGeminiApiWithVideo("describe", "gs://v", {});
	assert.deepEqual(JSON.parse(calls[1].init?.body as string).contents[0].parts[0], { fileData: { fileUri: "gs://v" } });
	assert.match(calls[1].url, new RegExp(`models/${mod.DEFAULT_MODEL}:generateContent$`));
});

test("video queries need a key or gateway, surface errors and reject empty answers", async () => {
	const none = await setup();
	await assert.rejects(none.queryGeminiApiWithVideo("p", "u"), /Gemini API not configured/);
	const mod = await setup({ geminiApiKey: "k" });
	stubFetch(new Response("nope k", { status: 500 }));
	await assert.rejects(
		mod.queryGeminiApiWithVideo("p", "u", { signal: new AbortController().signal }),
		/error 500: nope \[redacted\]/,
	);
	stubFetch(json({}));
	await assert.rejects(mod.queryGeminiApiWithVideo("p", "u"), /returned empty response/);
	stubFetch(json({ candidates: [{ content: { parts: [{ text: "" }] } }] }));
	await assert.rejects(mod.queryGeminiApiWithVideo("p", "u"), /returned empty response/);
	const gateway = await setup({}, { GOOGLE_GEMINI_BASE_URL: GATEWAY, CLOUDFLARE_API_KEY: "cf" });
	stubFetch(generateReply([{ text: "via gateway" }]));
	assert.equal(await gateway.queryGeminiApiWithVideo("p", "u", { apiKey: "explicit" }), "via gateway");
	assert.equal(await gateway.queryGeminiApiWithVideo("p", "u"), "via gateway");
});
