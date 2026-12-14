import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

type Ssrf = typeof import("../src/ssrf-protection.ts");

const ssrf = (config?: unknown, env: Record<string, string | undefined> = {}) => {
	withConfig(config, {
		HTTP_PROXY: undefined,
		http_proxy: undefined,
		HTTPS_PROXY: undefined,
		https_proxy: undefined,
		ALL_PROXY: undefined,
		all_proxy: undefined,
		NO_PROXY: undefined,
		no_proxy: undefined,
		...env,
	});
	return freshImport<Ssrf>("ssrf-protection.ts");
};

const lookupTo =
	(...addresses: string[]) =>
	async () =>
		addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
const PUBLIC = lookupTo("93.184.216.34");

test("config loading tolerates unreadable files and non-object roots", async () => {
	// A directory where the file should be: it exists, stats fine, and cannot be read.
	const dir = withConfig();
	mkdirSync(join(dir, "web-search.json"));
	let s = await freshImport<Ssrf>("ssrf-protection.ts");
	assert.deepEqual(s.loadSsrfConfig(), { allowRanges: [], trustEnvProxy: false });

	s = await ssrf([1]);
	assert.deepEqual(s.loadSsrfConfig(), { allowRanges: [], trustEnvProxy: false });
	s = await ssrf("{nope");
	assert.throws(() => s.loadSsrfConfig(), /Failed to parse .*web-search\.json/);
});

test("config loading treats a stat failure as an absent config", async () => {
	const dir = withConfig({ ssrf: { allowRanges: ["10.0.0.0/8"] } });
	vi.resetModules();
	vi.doMock("node:fs", async (original) => {
		const actual = await original<typeof import("node:fs")>();
		return {
			...actual,
			default: actual,
			statSync: (...args: Parameters<typeof actual.statSync>) => {
				if (String(args[0]).startsWith(dir)) throw new Error("stat failed");
				return actual.statSync(...args);
			},
		};
	});
	try {
		const s = await import("../src/ssrf-protection.ts");
		assert.deepEqual(s.loadSsrfConfig(), { allowRanges: [], trustEnvProxy: false });
	} finally {
		vi.doUnmock("node:fs");
	}
});

test("fetchContent and ssrf sections must be objects", async () => {
	const bad = await ssrf({ fetchContent: [] });
	assert.throws(() => bad.loadFetchContentUserAgent(), /fetchContent .* must be an object/);
	const policy = await ssrf({ fetchContent: { domainPolicy: [] } });
	assert.throws(() => policy.loadFetchContentDomainPolicy(), /domainPolicy .* must be an object/);
	const section = await ssrf({ ssrf: [] });
	assert.throws(() => section.loadSsrfConfig(), /ssrf in .* must be an object/);
	const range = await ssrf({ ssrf: { allowRanges: "10.0.0.0/8" } });
	assert.throws(() => range.loadSsrfConfig(), /allowRanges .* must be an array/);
});

test("domain policy entries reject blanks and accept IP literals", async () => {
	const s = await ssrf({ fetchContent: { domainPolicy: { allow: ["10.0.0.1", " Example.COM. "] } } });
	assert.deepEqual(s.loadFetchContentDomainPolicy().allow, ["10.0.0.1", "example.com"]);
	for (const entry of ["", "  ", "a b", "ho/st", "-bad-.com", `${"a".repeat(260)}.com`]) {
		const bad = await ssrf({ fetchContent: { domainPolicy: { deny: [entry] } } });
		assert.throws(() => bad.loadFetchContentDomainPolicy(), /invalid hostname/);
	}
});

test("validateRemoteUrl rejects empty hostnames, .localhost names and blank lookups", async () => {
	const s = await ssrf();
	await assert.rejects(s.validateRemoteUrl("http://./"), /must include a hostname/);
	await assert.rejects(s.validateRemoteUrl("http://a.localhost/"), /Blocked internal hostname/);
	await assert.rejects(s.validateRemoteUrl("http://x.test/", { lookup: async () => [] }), /no addresses returned/);
	await assert.rejects(
		s.validateRemoteUrl("http://x.test/", {
			lookup: async () => {
				throw "dns down";
			},
		}),
		/Failed to resolve x\.test: dns down$/,
	);
	await assert.rejects(
		s.validateRemoteUrl("http://x.test/", { lookup: async () => [{ address: "not-an-ip", family: 4 }] }),
		/Resolved non-IP address/,
	);
});

test("fetchRemoteUrl works with default arguments, bounds redirects and handles location-less ones", async () => {
	const s = await ssrf();
	vi.stubGlobal("fetch", async () => new Response("ok"));
	assert.equal(await (await s.fetchRemoteUrl("http://93.184.216.34/")).text(), "ok");

	const noLocation = async () => new Response(null, { status: 302 });
	assert.equal((await s.fetchRemoteUrl("http://93.184.216.34/", {}, { fetch: noLocation })).status, 302);

	const loop = async () => new Response(null, { status: 302, headers: { location: "/again" } });
	await assert.rejects(
		s.fetchRemoteUrl("http://93.184.216.34/", {}, { fetch: loop, maxRedirects: 2 }),
		/Too many redirects/,
	);
	await assert.rejects(
		s.fetchRemoteUrl("http://93.184.216.34/", {}, { fetch: loop, maxRedirects: -1 }),
		/Too many redirects/,
	);
});

test("trustEnvProxy honours protocol-specific proxies, NO_PROXY forms and port defaults", async () => {
	const trusted = async (url: string, env: Record<string, string | undefined>) => {
		const s = await ssrf(undefined, env);
		// A lookup that fails proves DNS was skipped when the call still succeeds.
		const lookup = async () => {
			throw new Error("dns used");
		};
		try {
			await s.validateRemoteUrl(url, { trustEnvProxy: true, lookup });
			return true;
		} catch {
			return false;
		}
	};
	const proxy = "http://proxy.test:3128";
	assert.equal(await trusted("http://a.test/", { HTTP_PROXY: proxy }), true);
	assert.equal(await trusted("http://a.test/", { HTTPS_PROXY: proxy }), false);
	assert.equal(await trusted("https://a.test/", { HTTPS_PROXY: proxy }), true);
	assert.equal(await trusted("https://a.test/", { HTTP_PROXY: proxy }), true);
	assert.equal(await trusted("http://a.test/", { HTTP_PROXY: proxy, NO_PROXY: "*" }), false);
	assert.equal(await trusted("http://a.test/", { HTTP_PROXY: proxy, NO_PROXY: " , other.test" }), true);
	assert.equal(await trusted("http://a.test/", { HTTP_PROXY: proxy, NO_PROXY: "a.test:80" }), false);
	assert.equal(await trusted("https://a.test/", { HTTPS_PROXY: proxy, NO_PROXY: "a.test:443" }), false);
	assert.equal(await trusted("http://a.test:8080/", { HTTP_PROXY: proxy, NO_PROXY: "a.test:80" }), true);
	assert.equal(await trusted("http://a.test/", { HTTP_PROXY: proxy, NO_PROXY: "*.test" }), false);
	assert.equal(await trusted("http://a.test/", { HTTP_PROXY: proxy, NO_PROXY: ".test" }), false);
	assert.equal(await trusted("http://a.test/", { HTTP_PROXY: proxy, NO_PROXY: "[" }), true);
	assert.equal(await trusted("http://a.test/", { HTTP_PROXY: proxy, NO_PROXY: ":80" }), true);
	assert.equal(await trusted("http://a.test/", { HTTP_PROXY: proxy, NO_PROXY: "[::1]:9" }), true);
	// A bracketed entry parses its numeric port: it bypasses the proxy only on that port. IP literals never
	// reach the proxy decision, so a bracketed hostname is what makes the branch observable.
	assert.equal(await trusted("http://a.test:8080/", { HTTP_PROXY: proxy, NO_PROXY: "[a.test]:8080" }), false);
	assert.equal(await trusted("http://a.test:9/", { HTTP_PROXY: proxy, NO_PROXY: "[a.test]:8080" }), true);
	assert.equal(await trusted("http://a.test/", { HTTP_PROXY: proxy, NO_PROXY: "[a.test]:80" }), false);
	assert.equal(await trusted("http://a.test:9/", { HTTP_PROXY: proxy, NO_PROXY: "[a.test]" }), false);
	assert.equal(await trusted("http://a.test/", { HTTP_PROXY: proxy, NO_PROXY: "[::1]:\\dd" }), true);
	assert.equal(await trusted("http://a.test/", { all_proxy: proxy }), true);
});

test("assertPublicAddress blocks reserved IPv4 ranges and mapped IPv4 in IPv6", async () => {
	const s = await ssrf();
	for (const address of ["198.19.0.1", "100.64.0.1", "100.127.255.1", "224.0.0.1", "::", "::ffff:10.0.0.1"]) {
		await assert.rejects(
			s.validateRemoteUrl("http://x.test/", { lookup: lookupTo(address) }),
			/Blocked internal address/,
			address,
		);
	}
	for (const address of ["100.63.0.1", "100.128.0.1", "::ffff:8.8.8.8", "2001:4860::1"]) {
		await s.validateRemoteUrl("http://x.test/", { lookup: lookupTo(address) });
	}
});

test("zone-id IPv6 addresses fail closed and never match allow ranges", async () => {
	const s = await ssrf();
	for (const address of ["2001:db8::1%eth0", "::ffff:1.2.3.4%eth0"]) {
		await assert.rejects(
			s.validateRemoteUrl("http://x.test/", { lookup: lookupTo(address) }),
			/Blocked internal address/,
			address,
		);
		await assert.rejects(
			s.validateRemoteUrl("http://x.test/", { lookup: lookupTo(address), allowRanges: ["2001:db8::/32"] }),
			/Blocked internal address/,
			address,
		);
	}
	await assert.rejects(
		s.validateRemoteUrl("http://x.test/", { allowRanges: ["fe80::1%eth0/10"], lookup: PUBLIC }),
		/Invalid CIDR notation/,
	);
});

test("allowRanges validation rejects non-array and non-string input", async () => {
	const s = await ssrf();
	await assert.rejects(
		s.validateRemoteUrl("http://x.test/", { lookup: PUBLIC, allowRanges: "10.0.0.0/8" as never }),
		/must be an array/,
	);
	await assert.rejects(
		s.validateRemoteUrl("http://x.test/", { lookup: PUBLIC, allowRanges: [5 as never] }),
		/must be strings, got number/,
	);
	await assert.rejects(
		s.validateRemoteUrl("http://x.test/", { lookup: PUBLIC, allowRanges: [""] }),
		/Invalid CIDR notation/,
	);
	await s.validateRemoteUrl("http://x.test/", { lookup: PUBLIC, allowRanges: null as never });
});

test("allowRanges matches across address families and partial-byte prefixes", async () => {
	const s = await ssrf();
	// An IPv6 rule must not match an IPv4 address, and a /9 compares a partial byte.
	await assert.rejects(
		s.validateRemoteUrl("http://x.test/", { lookup: lookupTo("10.200.0.1"), allowRanges: ["fd00::/8"] }),
		/Blocked internal address/,
	);
	await s.validateRemoteUrl("http://x.test/", { lookup: lookupTo("10.200.0.1"), allowRanges: ["10.128.0.0/9"] });
	await assert.rejects(
		s.validateRemoteUrl("http://x.test/", { lookup: lookupTo("10.100.0.1"), allowRanges: ["10.128.0.0/9"] }),
		/Blocked internal address/,
	);
});
