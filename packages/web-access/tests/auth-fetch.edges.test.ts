import assert from "node:assert/strict";
import { expect, test } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/auth-fetch.ts");

async function load(config?: unknown): Promise<Mod> {
	withConfig(config);
	return await freshImport<Mod>("auth-fetch.ts");
}

test("resolution requires a configured profile", async () => {
	for (const config of [undefined, {}, { authFetch: null }]) {
		const mod = await load(config);
		expect(() => mod.resolveAuthFetchProfile(true)).toThrow(/at least one authFetch profile/);
	}
});

test("`true` needs exactly one profile and names are trimmed and matched", async () => {
	const many = await load({ authFetch: { a: ["a.example"], b: ["b.example"] } });
	expect(() => many.resolveAuthFetchProfile(true)).toThrow(/exactly one authFetch profile/);
	assert.equal(many.resolveAuthFetchProfile(" b ").name, "b");
	expect(() => many.resolveAuthFetchProfile("c")).toThrow(/Unknown authFetch profile: c/);
	const one = await load({
		authFetch: { main: { hosts: ["A.Example.", "a.example"], chromeProfile: " Profile 1 ", cache: "off" } },
	});
	assert.deepEqual(one.resolveAuthFetchProfile(true), {
		name: "main",
		hosts: ["a.example"],
		chromeProfile: "Profile 1",
		redirects: "same-origin",
		cache: "off",
	});
	const plain = await load({ authFetch: { main: { hosts: ["a.example"] } } });
	assert.deepEqual(plain.resolveAuthFetchProfile("main"), {
		name: "main",
		hosts: ["a.example"],
		redirects: "same-origin",
		cache: "session",
	});
});

test("malformed config is rejected with a located message", async () => {
	const cases: [unknown, RegExp][] = [
		["{ nope", /Failed to parse .*web-search\.json/],
		["[]", /expected a JSON object/],
		["null", /expected a JSON object/],
		[{ authFetch: "x" }, /authFetch in .* must be an object/],
		[{ authFetch: [] }, /must be an object/],
		[{ authFetch: { "1bad": ["a.example"] } }, /profile name "1bad" must start with a letter/],
		[{ authFetch: { p: 5 } }, /authFetch\.p .* must be an array of hosts or an object/],
		[{ authFetch: { p: null } }, /must be an array of hosts or an object/],
		[{ authFetch: { p: {} } }, /authFetch\.p\.hosts .* non-empty array/],
		[{ authFetch: { p: { hosts: ["a.example"], redirects: "follow" } } }, /redirects .* "same-origin"/],
		[{ authFetch: { p: { hosts: ["a.example"], cache: "forever" } } }, /cache .* "session" or "off"/],
		[{ authFetch: { p: [] } }, /authFetch\.p .* non-empty array of hostnames/],
		[{ authFetch: { p: [1] } }, /must contain only hostnames/],
		[{ authFetch: { p: { hosts: ["a.example"], chromeProfile: 3 } } }, /chromeProfile .* must be a string/],
	];
	for (const [config, pattern] of cases) {
		const mod = await load(config);
		expect(() => mod.resolveAuthFetchProfile(true), JSON.stringify(config)).toThrow(pattern);
	}
});

test("invalid hostnames and profile directories are rejected", async () => {
	const hosts = [
		"  ",
		".a.example",
		"a b.example",
		"a/b",
		"a:80",
		"*.a.example",
		`${"a".repeat(64)}.example`,
		"-a.example",
	];
	for (const host of hosts) {
		const mod = await load({ authFetch: { p: [host] } });
		expect(() => mod.resolveAuthFetchProfile(true), host).toThrow(/contains an invalid hostname/);
	}
	const long = `${Array.from({ length: 60 }, () => "abcd").join(".")}.example`;
	const tooLong = await load({ authFetch: { p: [long] } });
	expect(() => tooLong.resolveAuthFetchProfile(true)).toThrow(/invalid hostname/);
	for (const chromeProfile of ["", " ", ".", "..", "a/b", "a\\b"]) {
		const mod = await load({ authFetch: { p: { hosts: ["a.example"], chromeProfile } } });
		expect(() => mod.resolveAuthFetchProfile(true), chromeProfile).toThrow(/profile directory name, not a path/);
	}
	const nullProfile = await load({ authFetch: { p: { hosts: ["a.example"], chromeProfile: null } } });
	assert.equal(nullProfile.resolveAuthFetchProfile(true).chromeProfile, undefined);
});

test("URLs must be HTTPS on an allowed host and redirects stay on one origin", async () => {
	const mod = await load({ authFetch: { p: ["a.example"] } });
	const profile = mod.resolveAuthFetchProfile(true);
	expect(() => mod.assertAuthFetchUrl(profile, "not a url")).toThrow(/requires an HTTPS URL: /);
	expect(() => mod.assertAuthFetchUrl(profile, "http://a.example/")).toThrow(/requires an HTTPS URL$/);
	expect(() => mod.assertAuthFetchUrl(profile, "https://evil.example/")).toThrow(/not allowed by authFetch profile p/);
	assert.equal(mod.assertAuthFetchUrl(profile, "https://sub.a.example/x").hostname, "sub.a.example");
	const from = new URL("https://a.example/x");
	mod.authFetchRedirectGuard(profile, from, new URL("https://a.example/y"));
	expect(() => mod.authFetchRedirectGuard(profile, from, new URL("https://b.example/"))).toThrow(
		/refused cross-origin redirect: https:\/\/a\.example -> https:\/\/b\.example/,
	);
});
