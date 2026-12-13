import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/extract.ts");
type Any = (...args: any[]) => any;

const TARGET = "https://93.184.216.34/docs/page";
const lookup = async () => [{ address: "93.184.216.34", family: 4 as const }];
const world: Record<string, Any> = {};

beforeEach(() => {
	Object.assign(world, {
		resize: async () => ({ data: "RESIZED", mimeType: "image/png", width: 4, height: 3 }),
		rsc: () => null,
		defuddle: async () => ({ title: "Defuddled", content: "" }),
		pdf: async () => ({ title: "Doc", content: "pdf text", outputPath: "/out/doc.md", pages: 3, chars: 8 }),
	});
	vi.doMock("@earendil-works/pi-coding-agent", () => ({ resizeImage: (...args: unknown[]) => world.resize(...args) }));
	vi.doMock("../src/rsc-extract.ts", () => ({ extractRSCContent: (...args: unknown[]) => world.rsc(...args) }));
	vi.doMock("defuddle/node", () => ({ Defuddle: (...args: unknown[]) => world.defuddle(...args) }));
});

afterEach(() => {
	vi.doUnmock("@earendil-works/pi-coding-agent");
	vi.doUnmock("../src/rsc-extract.ts");
	vi.doUnmock("defuddle/node");
	vi.doUnmock("../src/pdf-extract.ts");
});

async function load(config: Record<string, unknown> = {}): Promise<Mod> {
	withConfig({ fetchRouting: { providers: ["http"] }, ...config });
	// Registered per load: the original module resolves its config path when it is first imported.
	vi.doMock("../src/pdf-extract.ts", async (original) => ({
		...(await original<object>()),
		extractPDFToMarkdown: (...args: unknown[]) => world.pdf(...args),
	}));
	return await freshImport<Mod>("extract.ts");
}

const reply = (body: BodyInit | null, type: string | null, init: ResponseInit = {}) =>
	new Response(body, {
		status: 200,
		...init,
		headers: { ...(type ? { "content-type": type } : {}), ...(init.headers as object) },
	});
const get = async (mod: Mod, options: Parameters<Mod["extractContent"]>[2] = {}, url = TARGET, signal?: AbortSignal) =>
	mod.extractContent(url, signal, { lookup, ...options });
/** The first line of an error: failed fetches append the provider checklist after it. */
const first = (result: { error: string | null }) => (result.error ?? "").split("\n")[0];
const long = (n = 600) => "word ".repeat(n);
const html = (body: string, head = "<title>Page</title>") => `<html><head>${head}</head><body>${body}</body></html>`;

test("loadSsrfAllowRanges exposes the configured ranges", async () => {
	const mod = await load({ ssrf: { allowRanges: ["10.0.0.0/8"] } });
	assert.deepEqual(mod.loadSsrfAllowRanges(), mod.loadSsrfConfig().allowRanges);
});

test("raw mode returns text bodies, including error responses, and refuses binary types", async () => {
	const mod = await load();
	stubFetch(reply("# Heading\nbody", "application/json", { status: 404 }));
	const found = await get(mod, { mode: "raw" });
	assert.equal(found.title, "Heading");
	assert.equal(found.status, 404);
	for (const type of [
		"text/plain",
		"application/json",
		"application/ld+json",
		"application/xml",
		"application/xhtml+xml",
		"application/javascript",
		"application/x-javascript",
		"application/vnd.api+json",
		"application/atom+xml",
	]) {
		stubFetch(reply("plain body", type));
		const result = await get(mod, { mode: "raw" }, "https://93.184.216.34/");
		assert.equal(result.content, "plain body", type);
		assert.equal(result.title, "https://93.184.216.34/");
	}
	stubFetch(reply("x", "application/octet-stream"));
	assert.match(
		(await get(mod, { mode: "raw" })).error ?? "",
		/Unsupported content type in raw mode: application\/octet-stream$/,
	);
	stubFetch(reply(new Uint8Array([1]), null));
	assert.match(first(await get(mod, { mode: "raw" })), /raw mode: missing$/);
	stubFetch(reply("x", "application/pdf"));
	assert.match((await get(mod, { mode: "raw" })).error ?? "", /retry without mode for Markdown/);
	stubFetch(reply("caf\u00e9", "text/plain; charset=nonsense-9"));
	assert.equal((await get(mod, { mode: "raw" })).content, "caf\u00e9");
	stubFetch(reply("# ***\nplain", "text/plain"));
	assert.equal((await get(mod, { mode: "raw" })).title, "page");
});

test("size limits apply to declared and streamed bodies", async () => {
	const mod = await load();
	stubFetch(reply("x", "text/html", { headers: { "content-length": String(6 * 1024 * 1024) } }));
	assert.match((await get(mod)).error ?? "", /Response too large \(6MB\)/);
	stubFetch(reply("x", "text/html", { headers: { "content-length": "nope" } }));
	assert.equal((await get(mod, { mode: "raw" })).content, "x");
	const pdfMod = await load({ pdf: { maxSizeMB: 1 } });
	stubFetch(reply("x", "application/pdf", { headers: { "content-length": String(3 * 1024 * 1024) } }));
	assert.match((await get(pdfMod)).error ?? "", /PDF exceeds configured pdf.maxSizeMB limit \(1 MB\)/);
	stubFetch(() => reply("x".repeat(6 * 1024 * 1024), "text/plain"));
	assert.match((await get(mod)).error ?? "", /Response too large/);
	stubFetch(() => reply("x".repeat(2 * 1024 * 1024), "application/pdf"));
	assert.match((await get(pdfMod)).error ?? "", /PDF exceeds configured/);
});

test("readPDFResponseBuffer reads streams and bodiless responses within the limit", async () => {
	const mod = await load();
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(undefined);
			controller.enqueue(new Uint8Array([1, 2, 3]));
			controller.close();
		},
	});
	assert.equal((await mod.readPDFResponseBuffer(new Response(stream), 1)).byteLength, 3);
	const bodiless = (size: number) =>
		({ body: null, arrayBuffer: async () => new ArrayBuffer(size) }) as unknown as Response;
	assert.equal((await mod.readPDFResponseBuffer(bodiless(10), 1)).byteLength, 10);
	await expect(mod.readPDFResponseBuffer(bodiless(2 * 1024 * 1024), 1)).rejects.toThrow(/PDF exceeds/);
});

test("PDF handling: disabled, extracted, and every failure kind", async () => {
	const disabled = await load({ pdf: { enabled: false } });
	stubFetch(reply("%PDF", "application/pdf"));
	assert.match((await get(disabled)).error ?? "", /PDF extraction is disabled by pdf.enabled/);
	const mod = await load();
	stubFetch(reply("%PDF", "application/pdf"));
	assert.match((await get(mod)).content, /PDF extracted and saved to: \/out\/doc.md\n\nPages: 3\nCharacters: 8/);
	world.pdf = async () => ({ title: "Doc", content: "pdf text", outputPath: "/out/doc.md", pages: 0, chars: 8 });
	stubFetch(reply("%PDF", "application/pdf"));
	assert.doesNotMatch((await get(mod)).content, /Pages:/);
	stubFetch(reply("%PDF", "application/pdf"));
	assert.equal((await get(mod, { mode: "answer" })).content, "pdf text");
	const { CredentialResolutionError } = await import("../src/credential-source.ts");
	for (const [failure, pattern] of [
		[new Error("PDF exceeds configured pdf.maxSizeMB limit (1 MB)"), /^PDF exceeds configured/],
		[new CredentialResolutionError("Datalab", "command-failed"), /credential resolution failed/],
		[new Error("Failed to parse config"), /^Failed to parse config$/],
		[new Error("boom"), /^PDF extraction failed: boom$/],
		["string boom", /^PDF extraction failed: string boom$/],
	] as const) {
		world.pdf = async () => {
			throw failure;
		};
		stubFetch(reply("%PDF", "application/pdf"));
		assert.match(first(await get(mod)), pattern);
	}
	const controller = new AbortController();
	world.pdf = async () => ({ title: "x", content: "x", outputPath: "x", pages: 1, chars: 1 });
	stubFetch(
		() =>
			new Response(
				new ReadableStream({
					pull(c) {
						controller.abort();
						c.enqueue(new Uint8Array([1]));
						c.close();
					},
				}),
				{ headers: { "content-type": "application/pdf" } },
			),
	);
	assert.equal((await get(mod, {}, TARGET, controller.signal)).error, "Aborted");
});

test("images are decoded, rejected, or reported", async () => {
	const mod = await load();
	stubFetch(reply(new Uint8Array([1]), "image/png"));
	const ok = await get(mod, {}, "https://93.184.216.34/pics/a.png");
	assert.equal(ok.title, "a.png");
	assert.equal(ok.thumbnail?.data, "RESIZED");
	stubFetch(reply(new Uint8Array([1]), "image/png"));
	assert.equal((await get(mod, {}, "https://93.184.216.34/")).title, "https://93.184.216.34/");
	world.resize = async () => null;
	stubFetch(reply(new Uint8Array([1]), "image/png"));
	assert.match((await get(mod)).error ?? "", /Could not decode image: image\/png/);
	world.resize = async () => {
		throw new Error("decoder crashed");
	};
	stubFetch(reply(new Uint8Array([1]), "image/png"));
	assert.equal(first(await get(mod)), "decoder crashed");
	stubFetch(() => reply(new Uint8Array(6 * 1024 * 1024), "image/png"));
	assert.match((await get(mod)).error ?? "", /Response too large/);
	stubFetch(reply(new Uint8Array([1]), "image/png"));
	assert.equal((await get(mod, { rejectDirectImages: "no images here" })).error, "no images here");
	const off = await load({ image: { enabled: false } });
	stubFetch(reply(new Uint8Array([1]), "image/png"));
	assert.match((await get(off)).error ?? "", /Image fetching is disabled/);
});

test("binary types, Cloudflare challenges and plain text are classified", async () => {
	const mod = await load();
	for (const type of ["application/octet-stream", "audio/mpeg", "video/mp4", "application/zip", "image/svg+xml"]) {
		stubFetch(reply("x", type));
		assert.match((await get(mod)).error ?? "", /Unsupported content type/, type);
	}
	stubFetch(reply("x", "text/html", { headers: { "cf-mitigated": "challenge" } }));
	assert.match((await get(mod)).error ?? "", /Blocked by Cloudflare challenge/);
	const challenge = `<title>Just a moment...</title>window._cf_chl_opt /cdn-cgi/challenge-platform/`;
	stubFetch(reply(challenge, "text/html"));
	assert.match((await get(mod)).error ?? "", /Cloudflare challenge/);
	stubFetch(reply(challenge, "text/html", { status: 203 }));
	assert.doesNotMatch((await get(mod)).error ?? "", /Cloudflare/);
	stubFetch(reply("hello text", "text/plain"));
	assert.equal((await get(mod)).content, "hello text");
});

test("markdown responses keep declared links and are re-requested when short", async () => {
	const mod = await load();
	const md = (text: string, init: ResponseInit = {}) => reply(text, "text/markdown", init);
	stubFetch(md(`# Doc\n${long(200)}`, { headers: { link: '</api>; rel="service-doc"' } }));
	assert.match((await get(mod)).content, /Declared links/);
	// Short markdown, browser retry returns real HTML content.
	stubFetch(md("# Short"), reply(html(`<article><h1>Real</h1><p>${long(200)}</p></article>`), "text/html"));
	assert.match((await get(mod)).content, /Real/);
	// Short markdown, browser retry fails recoverably: the markdown is returned marked incomplete.
	stubFetch(md("# Short\nsome text"), new Response("down", { status: 502, statusText: "Bad Gateway" }));
	const incomplete = await get(mod);
	assert.match(incomplete.error ?? "", /Extracted content appears incomplete\nBrowser retry failed: HTTP 502/);
	assert.match(incomplete.content, /some text/);
	// Short markdown but the retry reports a 404: that answer wins.
	stubFetch(md("# Short"), new Response("gone", { status: 404 }));
	assert.equal((await get(mod)).status, 404);
	// Empty markdown and an empty retry body.
	stubFetch(md("  "), new Response("down", { status: 502 }));
	assert.match((await get(mod)).error ?? "", /HTTP 502/);
	// Retry that stops when the caller aborts.
	const controller = new AbortController();
	stubFetch(md("# Short"), () => {
		controller.abort();
		return new Response("late", { status: 502 });
	});
	assert.equal((await get(mod, {}, TARGET, controller.signal)).error, "Aborted");
	stubFetch(md("# Short"), new Response("x", { status: 403 }));
	assert.match((await get(mod)).error ?? "", /HTTP 403/);
	stubFetch(md("# Short\nbody text"), reply("blocked", "application/octet-stream"));
	assert.match((await get(mod)).error ?? "", /Unsupported content type/);
	stubFetch(md("# Short\nbody"), () => {
		throw new Error("This operation was aborted");
	});
	assert.match((await get(mod)).error ?? "", /aborted/);
});

test("HTML articles are converted, with fallbacks for thin pages", async () => {
	const mod = await load();
	stubFetch(reply(html(`<article><h1>Big</h1><p>${long(200)}</p></article>`, "<title>Big</title>"), "text/html"));
	const big = await get(mod);
	assert.equal(big.error, null);
	assert.equal(big.title, "Big");

	// Thin article: RSC content wins, then Defuddle, then the incompleteness heuristics.
	const thin = html("<article><h1>T</h1><p>tiny</p></article>");
	world.rsc = () => ({ title: "RSC", content: long(200) });
	stubFetch(reply(thin, "text/html"));
	assert.equal((await get(mod)).title, "RSC");
	world.rsc = () => null;
	world.defuddle = async () => ({ title: "Defuddled", content: long(200) });
	stubFetch(reply(thin, "text/html"));
	assert.equal((await get(mod)).title, "Page");
	stubFetch(reply(html("<article><p>tiny</p></article>", ""), "text/html"));
	assert.equal((await get(mod)).title, "Defuddled");
	world.defuddle = async () => ({ title: "", content: undefined });
	stubFetch(reply(thin, "text/html"));
	assert.equal((await get(mod)).error, null);
	stubFetch(
		reply(html(`<article><h1>T</h1><p>tiny</p></article><div style="display:none">${long(150)}</div>`), "text/html"),
	);
	assert.match(
		(await get(mod)).error ?? "",
		/extracted \d+ characters from a page with \d+ characters of visible text/,
	);
	stubFetch(reply(html(`<article><h1>T</h1><p>tiny</p></article><script>run()</script>`), "text/html"));
	assert.match((await get(mod)).error ?? "", /runs scripts, so content may load dynamically/);
	const scripts = "<script>a()</script>".repeat(5);
	stubFetch(reply(html(`<article><h1>T</h1><p>tiny</p></article>${scripts}`), "text/html"));
	assert.match((await get(mod)).error ?? "", /JavaScript-rendered/);
	stubFetch(
		reply(
			html(`<article><h1>T</h1></article><script type="application/ld+json">{}</script><noscript>x</noscript>`),
			"text/html",
		),
	);
	assert.equal((await get(mod)).error, null);
});

test("pages Readability cannot parse fall back to RSC, Defuddle, or an explanation", async () => {
	const mod = await load();
	const bare = html("");
	world.rsc = () => ({ title: "RSC", content: long(200) });
	stubFetch(reply(bare, "text/html"));
	assert.equal((await get(mod)).title, "RSC");
	world.rsc = () => null;
	world.defuddle = async () => ({ title: "Defuddled", content: long(200) });
	stubFetch(reply(bare, "text/html"));
	assert.equal((await get(mod)).title, "Page");
	stubFetch(reply("<html><body></body></html>", "text/html"));
	assert.equal((await get(mod)).title, "Defuddled");
	world.defuddle = async () => ({ title: "D", content: "short" });
	stubFetch(reply(bare, "text/html"));
	assert.match((await get(mod)).error ?? "", /Could not extract readable content/);
	const scripts = "<script>a()</script>".repeat(5);
	stubFetch(reply(html(scripts), "text/html"));
	assert.match((await get(mod)).error ?? "", /JavaScript-rendered/);
	stubFetch(reply("<html>no body at all</html>", "text/html"));
	assert.match((await get(mod)).error ?? "", /Could not extract readable content/);
});

test("Defuddle diagnostics are captured without swallowing unrelated console output", async () => {
	const mod = await load();
	const original = vi.spyOn(console, "error").mockImplementation(() => undefined);
	world.defuddle = async () => {
		console.error("Defuddle", "Error processing document:", new Error("bad dom"));
		return { title: "x", content: long(200) };
	};
	stubFetch(reply(html(""), "text/html"));
	assert.match((await get(mod)).error ?? "", /Defuddle failed to process document: bad dom/);
	world.defuddle = async () => {
		console.error("Defuddle: note");
		console.error("Defuddle", "other");
		console.error(5);
		console.error("unrelated");
		return { title: "x", content: 5 };
	};
	stubFetch(reply(html(""), "text/html"));
	assert.match((await get(mod)).error ?? "", /Could not extract readable content/);
	assert.deepEqual(original.mock.calls, [[5], ["unrelated"]]);
	world.defuddle = async () => {
		throw "not an error";
	};
	stubFetch(reply(html(""), "text/html"));
	assert.equal(first(await get(mod)), "not an error");
});

test("unusable Readability output is reported", async () => {
	vi.doMock("@mozilla/readability", () => ({
		Readability: class {
			parse() {
				return { title: "t", content: 5 };
			}
		},
	}));
	try {
		const mod = await load();
		stubFetch(reply(html("<p>x</p>"), "text/html"));
		assert.match((await get(mod)).error ?? "", /Readability returned invalid article content/);
	} finally {
		vi.doUnmock("@mozilla/readability");
	}
});

test("transport failures, timeouts and caller aborts end the HTTP route", async () => {
	const mod = await load();
	stubFetch(() => {
		throw "string failure";
	});
	assert.equal(first(await get(mod)), "string failure");
	stubFetch(() => {
		throw new Error("This operation was aborted");
	});
	assert.match((await get(mod)).error ?? "", /aborted/);
	stubFetch(
		(_url, init) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")));
			}),
	);
	assert.equal(first(await get(mod, { timeoutMs: 30 })), "The operation was aborted.");
	const controller = new AbortController();
	stubFetch(() => {
		controller.abort();
		throw new Error("late");
	});
	assert.equal((await get(mod, {}, TARGET, controller.signal)).error, "Aborted");
});

test("fetchAllContent sanitizes inline data URIs unless raw output is requested", async () => {
	const mod = await load();
	const payload = `# T\n${long(120)}\n![x](data:image/png;base64,QUJD)`;
	stubFetch(reply(payload, "text/markdown"));
	const [result] = await mod.fetchAllContent([TARGET], undefined, { lookup });
	assert.match(result.content, /inline data URI omitted/);
	stubFetch(reply(payload, "text/markdown"));
	const [raw] = await mod.fetchAllContent([TARGET], undefined, { lookup, mode: "raw" });
	assert.match(raw.content, /data:image\/png/);
	stubFetch(reply("x", "application/octet-stream"));
	const [failed] = await mod.fetchAllContent([TARGET], undefined, { lookup });
	assert.equal(failed.content, "");
	stubFetch(reply(`# T\n${long(120)}`, "text/markdown"));
	const [clean] = await mod.fetchAllContent([TARGET], undefined, { lookup });
	assert.doesNotMatch(clean.content, /omitted/);
});

test("a retry that returns an empty, error-free body marks the markdown incomplete without a failure note", async () => {
	const mod = await load();
	stubFetch(reply("# Short\nsome", "text/markdown"), reply("", "text/plain"));
	const result = await get(mod);
	assert.equal(first(result), "Extracted content appears incomplete");
	assert.match(result.content, /some/);
});

test("documents without a head or title still yield a title fallback", async () => {
	const mod = await load();
	world.defuddle = async () => ({ title: "", content: undefined });
	stubFetch(reply("<body><article><p>tiny</p></article></body>", "text/html"));
	const result = await get(mod);
	assert.equal(result.title, "");
	stubFetch(reply("<html><body><article><p>&nbsp;</p><p>.</p></article></body></html>", "text/html"));
	await get(mod);
});

test("configuration problems that only surface for non-remote URLs or explicit timeouts", async () => {
	for (const [content, pattern] of [
		["{ nope", /Failed to parse/],
		["[]", /expected a JSON object/],
	] as const) {
		const dir = withConfig();
		const { writeFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		writeFileSync(join(dir, "web-search.json"), content);
		const mod = await freshImport<Mod>("extract.ts");
		assert.match((await mod.extractContent("ftp://files.example/x")).error ?? "", pattern);
		assert.match(
			(await mod.extractContent("ftp://files.example/x", undefined, { timeoutMs: 100 })).error ?? "",
			pattern,
		);
	}
	const none = await load({ fetchRouting: undefined });
	const result = await none.extractContent("ftp://files.example/x", undefined, { timeoutMs: 100 });
	assert.match(result.error ?? "", /Only HTTP and HTTPS|Invalid|fetch/i);
	const bad = await load({ fetch: { timeout: "x" } });
	assert.match(
		(await bad.extractContent(TARGET, undefined, { lookup, mode: "raw" })).error ?? "",
		/Invalid fetch.timeout/,
	);
});

test("a provider config error before HTTP ran surfaces without an HTTP result, and early HTTP answers end routing", async () => {
	const fakes = { impl: async (): Promise<unknown> => null };
	vi.doMock("../src/firecrawl.ts", () => ({
		isFirecrawlAvailable: () => true,
		extractWithFirecrawl: () => fakes.impl(),
	}));
	try {
		const mod = await load({ fetchRouting: { providers: ["firecrawl"] } });
		fakes.impl = async () => {
			throw new Error("Failed to parse firecrawl config");
		};
		assert.equal((await mod.extractContent("ftp://files.example/x")).error, "Failed to parse firecrawl config");
		const gated = await load({ fetchRouting: { providers: ["firecrawl", "http"], allowRemoteHostedProviders: true } });
		stubFetch(reply("x", "application/octet-stream"));
		assert.match((await get(gated)).error ?? "", /Unsupported content type/);
		const controller = new AbortController();
		fakes.impl = async () => {
			controller.abort();
			return null;
		};
		stubFetch(reply("blocked", "text/plain", { status: 500 }));
		const later = await load({
			fetchRouting: { providers: ["http", "firecrawl", "firecrawl"].slice(0, 2), allowRemoteHostedProviders: true },
		});
		assert.equal((await get(later, {}, TARGET, controller.signal)).error, "Aborted");
	} finally {
		vi.doUnmock("../src/firecrawl.ts");
	}
});

const PROFILE = { name: "p", hosts: ["93.184.216.34"], redirects: "same-origin" as const, cache: "session" as const };

test("authenticated fetches attach browser cookies and follow redirects safely", async () => {
	const cookies = {
		value: null as null | { cookies: object; warnings: string[]; cookieHeader?: string },
		diagnostic: null as string | null,
	};
	vi.doMock("../src/chrome-cookies.ts", () => ({
		getBrowserCookiesForHosts: async () => cookies.value,
		getLastBrowserCookieDiagnostic: () => cookies.diagnostic,
	}));
	try {
		const mod = await load();
		const run = (options: Parameters<Mod["extractContent"]>[2] = {}, signal?: AbortSignal) =>
			mod.extractContent(TARGET, signal, { authFetchProfile: PROFILE, ...options });
		cookies.value = null;
		cookies.diagnostic = "keychain locked";
		assert.match(first(await run({ lookup })), /could not read browser cookies: keychain locked/);
		cookies.diagnostic = null;
		assert.match(first(await run()), /could not read browser cookies$/);
		cookies.value = { cookies: {}, warnings: [] };
		assert.match(first(await run()), /could not build a cookie header/);

		cookies.value = { cookies: {}, warnings: [], cookieHeader: "sid=1" };
		const seen: string[] = [];
		let hop = 0;
		stubFetch((url, init) => {
			seen.push(`${url} ${new Headers(init?.headers).get("cookie")} ${init?.method ?? "GET"}`);
			hop++;
			if (hop === 1) return new Response("", { status: 302, headers: { location: "/next" } });
			if (hop === 2) return new Response("", { status: 303, headers: { location: "/final" } });
			return reply("# Auth page\nbody text", "text/plain");
		});
		const ok = await run({ lookup });
		assert.equal(ok.content, "# Auth page\nbody text");
		assert.equal(seen.length, 3);
		assert.ok(seen.every((line) => line.includes("sid=1")));
		hop = 0;
		stubFetch(() =>
			hop++ === 0 ? new Response("", { status: 307, headers: { location: "/x" } }) : reply("again", "text/plain"),
		);
		assert.equal((await run()).content, "again");

		stubFetch(new Response("", { status: 302 }));
		assert.match(first(await run({ lookup })), /HTTP 302/);
		stubFetch(() => new Response("", { status: 302, headers: { location: "/loop" } }));
		assert.match(first(await run({ lookup })), /Too many redirects/);
		stubFetch(new Response("", { status: 302, headers: { location: "https://elsewhere.example/" } }));
		assert.match(
			first(await run({ lookup, redirects: "same-origin" })),
			/Refused cross-origin redirect by fetch_content redirect policy/,
		);
		stubFetch(new Response("", { status: 302, headers: { location: "https://elsewhere.example/" } }));
		assert.match(first(await run({ lookup })), /Authenticated fetch refused cross-origin redirect/);
	} finally {
		vi.doUnmock("../src/chrome-cookies.ts");
	}
});

test("SSRF-blocked targets are refused before any provider runs", async () => {
	const mod = await load();
	assert.match((await mod.extractContent("http://10.0.0.1/x")).error ?? "", /Blocked internal/);
});

test("direct timeout resolution rejects unreadable configuration", async () => {
	for (const content of ["{ nope", "[]"]) {
		const dir = withConfig();
		const { writeFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		writeFileSync(join(dir, "web-search.json"), content);
		const mod = await freshImport<Mod>("extract.ts");
		expect(() => mod.resolveFetchTimeoutMs()).toThrow(/Failed to parse|expected a JSON object/);
	}
});

test("untitled pages fall back through every title source", async () => {
	const mod = await load();
	const body = (text: string) => `<body><article><p>${text}</p></article></body>`;
	world.defuddle = async () => ({ title: "From Defuddle", content: long(200) });
	stubFetch(reply(body("tiny"), "text/html"));
	assert.equal((await get(mod)).title, "From Defuddle");
	world.defuddle = async () => ({ title: "", content: undefined });
	stubFetch(reply(body("tiny"), "text/html"));
	assert.equal((await get(mod)).title, "");
	stubFetch(reply(body(long(200)), "text/html"));
	assert.equal((await get(mod)).title, "");
	stubFetch(reply(html(`<article><p>${long(200)}</p></article>`), "text/html"));
	assert.equal((await get(mod)).title, "Page");
});

test("the Jina reader forwards the caller signal and titles pages without headings by URL", async () => {
	const mod = await load({ fetchRouting: { providers: ["http", "jina"], allowRemoteHostedProviders: true } });
	stubFetch((url) =>
		url.startsWith("https://r.jina.ai/")
			? new Response(`Markdown Content:\n${long(60)}`)
			: new Response("blocked", { status: 500 }),
	);
	const result = await get(mod, {}, "https://93.184.216.34/", new AbortController().signal);
	assert.equal(result.title, "https://93.184.216.34/");
});

test("an article that converts to nothing reports the character counts", async () => {
	vi.doMock("@mozilla/readability", () => ({
		Readability: class {
			parse() {
				return { title: "t", content: "<p></p>" };
			}
		},
	}));
	try {
		const mod = await load();
		world.defuddle = async () => ({ title: "", content: undefined });
		stubFetch(reply(html("<p>visible</p>"), "text/html"));
		assert.match(first(await get(mod)), /extracted 0 characters from a page with 7 characters of visible text/);
	} finally {
		vi.doUnmock("@mozilla/readability");
	}
});
