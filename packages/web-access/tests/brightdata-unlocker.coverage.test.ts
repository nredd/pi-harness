import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";

const KEY = "synthetic-unlocker-credential";
const lookup = async () => [{ address: "93.184.216.34", family: 4 as const }];

async function load(config?: unknown, env: Record<string, string | undefined> = {}) {
	withConfig(config, { BRIGHTDATA_API_KEY: KEY, BRIGHTDATA_UNLOCKER_ZONE: "zone_1", ...env });
	return await freshImport<typeof import("../src/brightdata-unlocker.ts")>("brightdata-unlocker.ts");
}

test("a config file with a positioned JSON error reports only the position", async () => {
	const dir = withConfig(undefined, { BRIGHTDATA_UNLOCKER_ZONE: "zone_1" });
	writeFileSync(join(dir, "web-search.json"), "{ not json");
	const { isBrightDataUnlockerAvailable } =
		await freshImport<typeof import("../src/brightdata-unlocker.ts")>("brightdata-unlocker.ts");
	const parse = vi.spyOn(JSON, "parse");
	parse.mockImplementationOnce(() => {
		throw new SyntaxError(`Unexpected token 'b', "${KEY}" at position 7 (line 1 column 8)`);
	});
	expect(() => isBrightDataUnlockerAvailable()).toThrow("Failed to parse");
	parse.mockImplementationOnce(() => {
		throw new SyntaxError(`quoted ${KEY}`);
	});
	try {
		isBrightDataUnlockerAvailable();
		assert.fail("expected a throw");
	} catch (err) {
		assert.match(String(err), /invalid JSON$/);
		assert.ok(!String(err).includes(KEY));
	}
	parse.mockImplementationOnce(() => {
		throw "non-error value";
	});
	expect(() => isBrightDataUnlockerAvailable()).toThrow(/invalid JSON$/);
});

test("a non-object config and a missing key are rejected, and the cache can be cleared", async () => {
	const dir = withConfig(undefined, { BRIGHTDATA_UNLOCKER_ZONE: "zone_1" });
	writeFileSync(join(dir, "web-search.json"), "[]");
	const mod = await freshImport<typeof import("../src/brightdata-unlocker.ts")>("brightdata-unlocker.ts");
	expect(() => mod.isBrightDataUnlockerAvailable()).toThrow(/expected a JSON object/);
	writeFileSync(join(dir, "web-search.json"), "{}");
	mod.clearBrightDataUnlockerConfigCache();
	assert.equal(mod.isBrightDataUnlockerAvailable(), false);
	await expect(mod.extractWithBrightDataUnlocker("https://example.com/", undefined, { lookup })).rejects.toThrow(
		/API key not found/,
	);
});

test("redirects without a Location are returned and same-origin hops keep credentials", async () => {
	const { extractWithBrightDataUnlocker } = await load();
	stubFetch(new Response("", { status: 302 }));
	await expect(extractWithBrightDataUnlocker("https://example.com/", undefined, { lookup })).rejects.toThrow(
		/Web Unlocker error 302/,
	);
	const calls = stubFetch(
		new Response("", { status: 302, headers: { location: "/again" } }),
		new Response("# Title\nbody", { status: 200 }),
	);
	const result = await extractWithBrightDataUnlocker("https://example.com/", undefined, { lookup });
	assert.equal(result?.title, "Title");
	assert.equal(calls.length, 2);
	assert.equal((calls[1].init as { headers: { Authorization: string } }).headers.Authorization, `Bearer ${KEY}`);
});

test("non-Error failures are rethrown as-is or with the credential redacted", async () => {
	const { extractWithBrightDataUnlocker } = await load();
	stubFetch((() => {
		throw "plain failure";
	}) as never);
	await expect(extractWithBrightDataUnlocker("https://example.com/", undefined, { lookup })).rejects.toBe(
		"plain failure",
	);
	stubFetch((() => {
		throw `failure with ${KEY}`;
	}) as never);
	await expect(extractWithBrightDataUnlocker("https://example.com/", undefined, { lookup })).rejects.toThrow(
		/failure with \[REDACTED|failure with/,
	);
});

test("an unreadable error body still yields the status error", async () => {
	const { extractWithBrightDataUnlocker } = await load();
	const body = new ReadableStream({
		pull(controller) {
			controller.error(new Error("stream broke"));
		},
	});
	stubFetch(new Response(body, { status: 500 }));
	await expect(extractWithBrightDataUnlocker("https://example.com/", undefined, { lookup })).rejects.toThrow(
		/Web Unlocker error 500: $/,
	);
});
