import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { freshImport, tempDir } from "./fixtures/harness.ts";

type Mod = typeof import("../src/gemini-web.ts");
type Any = (...args: any[]) => any;

const world: Record<string, Any | unknown> = {};
const COOKIES = { "__Secure-1PSID": "a", "__Secure-1PSIDTS": "b", empty: "" };

beforeEach(() => {
	Object.assign(world, {
		allowed: true,
		selection: { browser: "chrome", profile: "Default" },
		cookieResult: { cookies: COOKIES, warnings: [] },
		cookieCalls: [] as unknown[],
		diagnostic: "diag",
		details: { message: "m", attempts: [] },
	});
	vi.doMock("../src/chrome-cookies.ts", () => ({
		getGoogleCookies: async (options: unknown) => {
			(world.cookieCalls as unknown[]).push(options);
			return world.cookieResult;
		},
		getLastGoogleCookieDiagnostic: () => world.diagnostic,
		getLastGoogleCookieDiagnosticDetails: () => world.details,
	}));
	vi.doMock("../src/gemini-web-config.ts", () => ({
		isBrowserCookieAccessAllowed: () => world.allowed,
		getBrowserCookieSelectionFromConfig: () => world.selection,
		normalizeChromeProfile: (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined),
	}));
});

afterEach(() => {
	vi.doUnmock("../src/chrome-cookies.ts");
	vi.doUnmock("../src/gemini-web-config.ts");
});

const load = () => freshImport<Mod>("gemini-web.ts");

type Route = (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;

function transport(mod: Mod, ...routes: Route[]) {
	const calls: { url: string; init?: RequestInit }[] = [];
	mod.setGeminiFetchOverrideForTests(async (input, init) => {
		const url = String(input);
		calls.push({ url, init });
		for (const route of routes) {
			const response = await route(url, init);
			if (response) return response;
		}
		throw new Error(`unrouted ${url}`);
	});
	return calls;
}

const APP = (url: string) => url.startsWith("https://gemini.google.com/app");
const STREAM = (url: string) => url.includes("StreamGenerate");
const appPage = (body = '"SNlM0e":"token-1"') => new Response(`<html>${body}</html>`);
const envelope = (...inner: unknown[]) =>
	`)]}'\n${JSON.stringify(inner.map((item) => [null, null, typeof item === "string" ? item : JSON.stringify(item)]))}`;
const candidate = (text: string, extra: Record<number, unknown> = {}) => {
	const value: unknown[] = ["rc", [text]];
	for (const [index, entry] of Object.entries(extra)) value[Number(index)] = entry;
	return value;
};
const reply = (...candidates: unknown[]) => [null, null, null, null, candidates];

test("availability follows the opt-in and passes the configured browser and profile", async () => {
	const mod = await load();
	world.allowed = false;
	assert.equal(await mod.isGeminiWebAvailable(), null);
	assert.equal(mod.getGeminiWebAvailabilityDiagnostic(), null);
	assert.equal(mod.getGeminiWebAvailabilityDiagnosticDetails(), null);
	world.allowed = true;
	assert.deepEqual(await mod.isGeminiWebAvailable(), COOKIES);
	assert.deepEqual(await mod.isGeminiWebAvailable("  Work "), COOKIES);
	const calls = world.cookieCalls as Array<{ profile: string }>;
	assert.deepEqual(
		calls.map((call) => call.profile),
		["Default", "Work"],
	);
	assert.equal(mod.getGeminiWebAvailabilityDiagnostic(), "diag");
	assert.deepEqual(mod.getGeminiWebAvailabilityDiagnosticDetails(), { message: "m", attempts: [] });
	world.cookieResult = null;
	assert.equal(await mod.isGeminiWebAvailable(), null);
});

test("the default transport resolves undici once and the override takes precedence", async () => {
	const mod = await load();
	const first = await mod.resolveGeminiFetch();
	assert.equal(typeof first, "function");
	assert.equal(await mod.resolveGeminiFetch(), first);
	const fallback = await (await load()).resolveGeminiFetch(async () => {
		throw new Error("no undici");
	});
	assert.equal(fallback, fetch);
	const override = async () => new Response("override");
	mod.setGeminiFetchOverrideForTests(override);
	assert.equal(await mod.resolveGeminiFetch(), override);
});

test("the active account email is read from the app page or the account list", async () => {
	const mod = await load();
	assert.equal(await mod.getActiveGoogleEmail({ empty: "" }), null);
	const patterns = [
		'"oPEP7c":"first@example.com"',
		'aria-label="Google Account: Name (aria@example.com)"',
		'"displayEmail":"display@example.com"',
		'"defaultEmail":"default@example.com"',
		'"email":"plain@example.com"',
		'"identifier":"ident@example.com"',
		'"gaiaIdentifier":"gaia@example.com"',
		'"oPEP7c":"not-an-email" "other": "stray\\u0040example.com"',
	];
	for (const body of patterns) {
		transport(mod, (url) => (APP(url) ? new Response(body) : undefined));
		const email = await mod.getActiveGoogleEmail(COOKIES);
		assert.match(String(email), /@example\.com$/, body);
	}
	transport(
		mod,
		(url) => (APP(url) ? new Response("no email here") : undefined),
		(url) =>
			url.includes("ListAccounts")
				? new Response(`)]}'\n[["gaia.l.a.r",[["x",1,"Name","list@example.com"]]]]`)
				: undefined,
	);
	assert.equal(await mod.getActiveGoogleEmail(COOKIES), "list@example.com");
	for (const [text, expected] of [
		[`{"a":{"b":["x",{"c":"object@example.com"}]},"n":5}`, "object@example.com"],
		[`not json mention@example.com`, "mention@example.com"],
		[`[1,null,["nope"],[]]`, null],
		[`["a&#64;b.co"]`, "a@b.co"],
		[`{"deep":{"also":null}}`, null],
	] as const) {
		transport(
			mod,
			(url) => (APP(url) ? new Response("none") : undefined),
			(url) => (url.includes("ListAccounts") ? new Response(text) : undefined),
		);
		assert.equal(await mod.getActiveGoogleEmail(COOKIES), expected, text);
	}
	transport(mod, () => {
		throw new Error("offline");
	});
	assert.equal(await mod.getActiveGoogleEmail(COOKIES), null);
});

test("cookie-bearing redirects stay on the original origin and are bounded", async () => {
	const mod = await load();
	let hop = 0;
	transport(
		mod,
		(url) => {
			if (!APP(url)) return undefined;
			hop++;
			if (hop <= 2) return new Response(null, { status: 302, headers: { location: `/app/hop${hop}` } });
			return new Response('<html>"thykhd":"token-2"</html>');
		},
		(url) => (STREAM(url) ? new Response(envelope(reply(candidate("hello")))) : undefined),
	);
	assert.equal(await mod.queryWithCookies("prompt", COOKIES), "hello");
	transport(mod, (url) =>
		APP(url) ? new Response(null, { status: 302, headers: { location: "https://gemini.google.com/app" } }) : undefined,
	);
	await expect(mod.queryWithCookies("prompt", COOKIES)).rejects.toThrow(/Too many redirects \(>10\)/);
	transport(mod, (url) =>
		APP(url) ? new Response("<html>redirect without location</html>", { status: 302 }) : undefined,
	);
	await expect(mod.queryWithCookies("prompt", COOKIES)).rejects.toThrow(/Unable to authenticate with Gemini/);
});

test("queries validate models, upload files and surface transport errors", async () => {
	const mod = await load();
	await expect(mod.queryWithCookies("p", COOKIES, { model: "nope" })).rejects.toThrow(/does not support model nope/);
	const dir = tempDir("pi-gemini-web-");
	const file = join(dir, "clip.bin");
	writeFileSync(file, "bytes");
	const calls = transport(
		mod,
		(url) => (APP(url) ? appPage() : undefined),
		(url) => (url.includes("upload") ? new Response("file-id-1") : undefined),
		(url) => (STREAM(url) ? new Response(envelope(reply(candidate("answer")))) : undefined),
	);
	const text = await mod.queryWithCookies("prompt", COOKIES, {
		model: "gemini-2.5-flash",
		youtubeUrl: "https://youtu.be/x",
		files: [{ path: file, mimeType: "video/mp4" }],
		signal: new AbortController().signal,
		timeoutMs: 5000,
	});
	assert.equal(text, "answer");
	const stream = calls.find((call) => STREAM(call.url));
	const sent = decodeURIComponent(String(stream?.init?.body).replace(/\+/g, " "));
	assert.match(sent, /YouTube video/);
	assert.match(sent, /file-id-1/);
	transport(
		mod,
		(url) => (APP(url) ? appPage() : undefined),
		(url) => (url.includes("upload") ? new Response("denied", { status: 403 }) : undefined),
	);
	await expect(
		mod.queryWithCookies("prompt", COOKIES, { files: [{ path: file, mimeType: "video/mp4" }] }),
	).rejects.toThrow(/File upload failed: 403 \(denied\)/);
	transport(
		mod,
		(url) => (APP(url) ? appPage() : undefined),
		(url) => (STREAM(url) ? new Response("boom", { status: 500 }) : undefined),
	);
	await expect(mod.queryWithCookies("prompt", COOKIES)).rejects.toThrow(/Gemini request failed: 500/);
});

test("response parsing handles every payload shape", async () => {
	const mod = await load();
	const ask = async (raw: string) => {
		transport(
			mod,
			(url) => (APP(url) ? appPage() : undefined),
			(url) => (STREAM(url) ? new Response(raw) : undefined),
		);
		return mod.queryWithCookies("prompt", COOKIES);
	};
	assert.equal(await ask(envelope(reply(candidate("first")), reply(candidate("second")))), "second");
	assert.equal(await ask(envelope(reply(candidate("kept")), reply(candidate("")))), "kept");
	assert.equal(
		await ask(envelope(reply(candidate("http://googleusercontent.com/card_content/123", { 22: ["alt text"] })))),
		"alt text",
	);
	assert.equal(
		await ask(envelope(reply(candidate("http://googleusercontent.com/card_content/9", { 22: [""] })))),
		"http://googleusercontent.com/card_content/9",
	);
	assert.equal(
		await ask(envelope(reply(candidate("http://googleusercontent.com/card_content/9", { 22: [5] })))),
		"http://googleusercontent.com/card_content/9",
	);
	assert.equal(
		await ask(
			envelope(
				reply({ not: "array" } as never, candidate("x")),
				"plain string part",
				"{ broken json",
				reply(),
				{ 0: 1 },
				reply(candidate("tail")),
			),
		),
		"tail",
	);
	await expect(ask(envelope(reply(candidate(""))))).rejects.toThrow(/empty response/);
	await expect(ask(envelope(reply()))).rejects.toThrow(/empty response/);
	await expect(ask("no json here")).rejects.toThrow(/did not contain a JSON payload/);
	await expect(ask("]ending[")).rejects.toThrow(/did not contain a JSON payload/);
	await expect(ask("{}")).rejects.toThrow(/did not contain a JSON payload/);
	const errorCode = [[null, null, null, null, null, [null, null, [[null, [7]]]]]];
	await expect(ask(`)]}'\n${JSON.stringify(errorCode)}`)).rejects.toThrow(/empty response/);
	await expect(
		ask(`)]}'\n${JSON.stringify([[null, null, null, null, null, [null, null, [[null, [-1]]]]]])}`),
	).rejects.toThrow(/empty response/);
	await expect(ask(')]}\'\n{"object": true, "list": [1]}\n[unbalanced')).rejects.toThrow();
	transport(
		mod,
		(url) => (APP(url) ? appPage() : undefined),
		() => {
			throw "string transport failure";
		},
	);
	await expect(mod.queryWithCookies("prompt", COOKIES)).rejects.toBe("string transport failure");
});

test("unparsable stream bodies report the parser error", async () => {
	const mod = await load();
	transport(
		mod,
		(url) => (APP(url) ? appPage() : undefined),
		(url) => (STREAM(url) ? new Response(")]}'\n[not valid json]") : undefined),
	);
	await expect(mod.queryWithCookies("prompt", COOKIES)).rejects.toThrow(/JSON/);
	transport(
		mod,
		(url) => (APP(url) ? appPage() : undefined),
		(url) => (STREAM(url) ? new Response("nothing") : undefined),
	);
	await expect(mod.queryWithCookies("prompt", COOKIES)).rejects.toThrow(/did not contain a JSON payload/);
});
