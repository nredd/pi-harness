import assert from "node:assert/strict";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { onTestFinished, test, vi } from "vitest";
import { freshImport, json, stubFetch, tempDir, withConfig } from "./fixtures/harness.ts";

type Utils = typeof import("../src/utils.ts");
type CurlStep = {
	status?: number | null;
	statusText?: string;
	rawHeaders?: string;
	headers?: Record<string, string>;
	body?: string;
	stdout?: string;
	exit?: number;
	stderr?: string;
	stderrBigChunks?: number;
	noFiles?: boolean;
	delayMs?: number;
	selfKill?: boolean;
};

const utils = (config?: unknown, env: Record<string, string | undefined> = {}) => {
	withConfig(config, env);
	return freshImport<Utils>("utils.ts");
};

// A curl stand-in driven by a JSON script: step N answers invocation N, and the last step repeats.
async function fakeCurl(steps: CurlStep[]): Promise<{ calls: () => Promise<string[][]> }> {
	const dir = tempDir("pi-utils-curl-");
	const log = join(dir, "log.jsonl");
	await writeFile(
		join(dir, "curl"),
		`#!/usr/bin/env node
const fs = require("node:fs");
const steps = JSON.parse(process.env.PI_FAKE_CURL_STEPS);
const log = process.env.PI_FAKE_CURL_LOG;
const args = process.argv.slice(2);
fs.appendFileSync(log, JSON.stringify(args) + "\\n");
const n = fs.readFileSync(log, "utf8").trim().split("\\n").length - 1;
const step = steps[Math.min(n, steps.length - 1)];
const after = (flag) => args[args.indexOf(flag) + 1];
if (!step.noFiles) {
  const dump = step.rawHeaders ?? (step.status === null ? "" :
    "HTTP/1.1 " + (step.status ?? 200) + (step.statusText === "" ? "" : " " + (step.statusText ?? "OK")) + "\\r\\n" +
    Object.entries(step.headers ?? {}).map(([k, v]) => k + ": " + v + "\\r\\n").join("") + "\\r\\n");
  fs.writeFileSync(after("-D"), dump);
  fs.writeFileSync(after("--output"), step.body ?? "");
}
if (step.stderr) process.stderr.write(step.stderr);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  for (let i = 0; i < (step.stderrBigChunks ?? 0); i++) { process.stderr.write("e".repeat(5000)); await sleep(150); }
  if (step.delayMs) await sleep(step.delayMs);
  if (step.selfKill) process.kill(process.pid, "SIGKILL");
  process.stdout.write(step.stdout ?? "");
  process.exit(step.exit ?? 0);
})();
`,
	);
	await chmod(join(dir, "curl"), 0o755);
	const saved = { path: process.env.PATH };
	process.env.PATH = `${dir}:${saved.path ?? ""}`;
	process.env.PI_FAKE_CURL_STEPS = JSON.stringify(steps);
	process.env.PI_FAKE_CURL_LOG = log;
	onTestFinished(() => {
		process.env.PATH = saved.path;
		delete process.env.PI_FAKE_CURL_STEPS;
		delete process.env.PI_FAKE_CURL_LOG;
	});
	return {
		calls: async () =>
			(await readFile(log, "utf8").catch(() => ""))
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line)),
	};
}

/** Install the proxy wrapper over a pristine fetch and run `fn` with the given proxy active. */
async function viaProxy<T>(u: Utils, proxy: string, fn: () => Promise<T>): Promise<T> {
	vi.stubGlobal("fetch", async () => new Response("native"));
	u.installGlobalProxyFetch();
	return u.runWithProxy(proxy, fn);
}

const PROXY = "http://proxy.test:3128";

test("userHome falls back to os.homedir when the home variable is empty", async () => {
	const u = await utils(undefined, { HOME: undefined, USERPROFILE: undefined });
	assert.ok(u.userHome("linux").length > 0);
	assert.ok(u.userHome("win32").length > 0);
	const own = await utils(undefined, { USERPROFILE: "C:\\Users\\x" });
	assert.equal(own.userHome("win32"), "C:\\Users\\x");
});

test("resolveApiBaseUrl rejects non-string configured values", async () => {
	const u = await utils();
	assert.throws(
		() =>
			u.resolveApiBaseUrl({
				configKey: "k",
				configuredValue: 5,
				defaultValue: "https://d.example",
				environmentKey: "E",
				environmentValue: undefined,
			}),
		/must be an absolute HTTP\(S\) URL/,
	);
});

test("HTTP base URL policy distinguishes invalid JSON from non-object configuration", async () => {
	const opts = {
		configKey: "k",
		configuredValue: "http://host.test",
		defaultValue: "https://host.test",
		environmentKey: "E",
		environmentValue: undefined,
	};
	const broken = await utils("{");
	assert.throws(() => broken.resolveApiBaseUrl(opts), /Failed to parse.*web-search\.json/);
	const array = await utils([]);
	assert.throws(() => array.resolveApiBaseUrl(opts), /HTTPS/);
});

test("curl transport accepts a Request without init and names the command when no status is returned", async () => {
	const u = await utils();
	await fakeCurl([{ body: "first" }, { status: null }]);
	const fetch = u.createCurlFetch(["curl"], { maxBytes: 1000, envProxy: () => null });
	assert.equal(await (await fetch(new Request("https://a.example/"))).text(), "first");
	await assert.rejects(fetch("https://a.example/"), /curl fetch .* returned no HTTP status/);
});

test("fetchWithCredentialRedirects returns location-less redirects and bounds the chain", async () => {
	const u = await utils();
	stubFetch(new Response(null, { status: 302 }));
	assert.equal((await u.fetchWithCredentialRedirects("https://a.example/", {}, [])).status, 302);

	stubFetch(() => new Response(null, { status: 302, headers: { location: "/again" } }));
	await assert.rejects(u.fetchWithCredentialRedirects("https://a.example/", {}, []), /Too many API redirects/);

	stubFetch(new Response(null, { status: 302, headers: { location: "ftp://a.example/x" } }));
	await assert.rejects(u.fetchWithCredentialRedirects("https://a.example/", {}, []), /must use HTTP\(S\)/);
});

test("fetchWithCredentialRedirects keeps method for same-origin GET redirects and strips credentials cross-origin", async () => {
	const u = await utils();
	const calls = stubFetch(
		new Response(null, { status: 303, headers: { location: "/next" } }),
		new Response(null, { status: 307, headers: { location: "https://other.example/x" } }),
		json({ ok: true }),
	);
	const response = await u.fetchWithCredentialRedirects(
		"https://a.example/",
		{ headers: { Authorization: "Bearer x", Accept: "a" } },
		["Authorization"],
	);
	assert.equal(response.status, 200);
	assert.equal(new Headers(calls[1]?.init?.headers).get("authorization"), "Bearer x");
	assert.equal(new Headers(calls[2]?.init?.headers).get("authorization"), null);
	assert.equal(new Headers(calls[2]?.init?.headers).get("accept"), "a");
	assert.equal(calls[0]?.init?.method, undefined);
});

test("fetchWithCredentialRedirects turns a 303 after PUT into a bodyless GET", async () => {
	const u = await utils();
	const calls = stubFetch(new Response(null, { status: 303, headers: { location: "/n" } }), json({}));
	await u.fetchWithCredentialRedirects("https://a.example/", { method: "PUT", body: "x" }, []);
	assert.equal(calls[1]?.init?.method, "GET");
	assert.equal(calls[1]?.init?.body, undefined);
});

test("resolveCuratorNetworkConfig reads every curatorRemote shape", async () => {
	const local = { enabled: false, host: "localhost", bind: "127.0.0.1" };
	assert.deepEqual((await utils()).resolveCuratorNetworkConfig(), local);
	assert.deepEqual((await utils("{bad")).resolveCuratorNetworkConfig(), local);
	assert.deepEqual((await utils("[]")).resolveCuratorNetworkConfig(), local);
	assert.deepEqual((await utils({})).resolveCuratorNetworkConfig(), local);
	assert.deepEqual((await utils({ curatorRemote: true })).resolveCuratorNetworkConfig(), {
		enabled: true,
		host: hostname(),
		bind: "0.0.0.0",
	});
	assert.deepEqual(
		(await utils({ curatorRemote: { host: " box.lan ", bind: " 10.0.0.1 " } })).resolveCuratorNetworkConfig(),
		{ enabled: true, host: "box.lan", bind: "10.0.0.1" },
	);
	assert.deepEqual((await utils({ curatorRemote: { host: "  ", bind: 4 } })).resolveCuratorNetworkConfig(), {
		enabled: true,
		host: hostname(),
		bind: "0.0.0.0",
	});
	assert.deepEqual((await utils({ curatorRemote: [] })).resolveCuratorNetworkConfig(), local);
});

test("formatSeconds renders hours only when present", async () => {
	const u = await utils();
	assert.equal(u.formatSeconds(65), "1:05");
	assert.equal(u.formatSeconds(3725), "1:02:05");
});

test("readExecError, isTimeoutError and mapFfmpegError classify failures", async () => {
	const u = await utils();
	assert.deepEqual(u.readExecError("plain"), { stderr: "", message: "plain" });
	assert.deepEqual(u.readExecError({ code: "X", stderr: Buffer.from("buf") }), {
		code: "X",
		stderr: "buf",
		message: "",
	});
	assert.deepEqual(u.readExecError({ message: "m", stderr: "str" }), { code: undefined, stderr: "str", message: "m" });
	assert.equal(u.readExecError({ stderr: 5 }).stderr, "");

	assert.equal(u.isTimeoutError("x"), false);
	assert.equal(u.isTimeoutError(null), false);
	assert.equal(u.isTimeoutError({ killed: true }), true);
	assert.equal(u.isTimeoutError({ name: "AbortError" }), true);
	assert.equal(u.isTimeoutError({ code: "ETIMEDOUT" }), true);
	assert.equal(u.isTimeoutError({ message: "Timed Out" }), true);
	assert.equal(u.isTimeoutError({}), false);

	assert.match(u.mapFfmpegError({ code: "ENOENT" }), /not installed/);
	assert.match(u.mapFfmpegError({ killed: true }), /timed out/);
	assert.match(u.mapFfmpegError({ stderr: "HTTP error 403" }), /403/);
	assert.equal(u.mapFfmpegError({ stderr: "  bad\n thing " }), "ffmpeg failed: bad thing");
	assert.equal(u.mapFfmpegError({ message: "from message" }), "ffmpeg failed: from message");
	assert.equal(u.mapFfmpegError({}), "ffmpeg failed");
});

test("normalizeProxyUrl validates type, syntax, scheme and host", async () => {
	const u = await utils();
	assert.equal(u.normalizeProxyUrl(undefined, "p"), null);
	assert.equal(u.normalizeProxyUrl(null, "p"), null);
	assert.equal(u.normalizeProxyUrl("   ", "p"), null);
	assert.throws(() => u.normalizeProxyUrl(5, "p"), /must be an http\(s\) or socks proxy URL string/);
	assert.throws(() => u.normalizeProxyUrl("not a url", "p"), /must be a valid proxy URL/);
	assert.throws(() => u.normalizeProxyUrl("ftp://h:1", "p"), /http:\/\/, https:\/\/, or socks scheme/);
	assert.throws(() => u.normalizeProxyUrl("socks5://", "p"), /must include a proxy host/);
	assert.equal(u.normalizeProxyUrl(" http://h:1/?q=1#f ", "p"), "http://h:1/");
});

test("loadConfiguredProxy reads the config, rejects bad JSON and ignores non-objects", async () => {
	assert.equal((await utils()).loadConfiguredProxy(), null);
	assert.equal((await utils({ proxy: PROXY })).loadConfiguredProxy(), `${PROXY}/`);
	assert.equal((await utils({})).loadConfiguredProxy(), null);
	assert.equal((await utils("[]")).loadConfiguredProxy(), null);
	const bad = await utils("{nope");
	assert.throws(() => bad.loadConfiguredProxy(), /Failed to load proxy config from .*web-search\.json/);
});

test("runWithProxy scopes explicit, configured and absent proxies", async () => {
	vi.stubGlobal("fetch", async () => new Response("native"));
	const none = await utils();
	assert.equal(
		none.runWithProxy(undefined, () => none.hasScopedProxyDecision()),
		false,
	);
	assert.equal(
		none.runWithProxy("", () => none.getActiveProxy()),
		null,
	);
	assert.equal(
		none.runWithProxy("", () => none.hasScopedProxyDecision()),
		true,
	);
	const configured = await utils({ proxy: PROXY });
	assert.equal(
		configured.runWithProxy(undefined, () => configured.getActiveProxy()),
		`${PROXY}/`,
	);
});

test("isProxyBypassedUrl honours loopback, metadata hosts and NO_PROXY entries", async () => {
	const bypass = async (url: string, env: Record<string, string | undefined> = {}) => {
		const u = await utils(undefined, {
			NO_PROXY: undefined,
			no_proxy: undefined,
			GCE_METADATA_HOST: undefined,
			...env,
		});
		return u.isProxyBypassedUrl(new URL(url));
	};
	assert.equal(await bypass("http://localhost/"), true);
	assert.equal(await bypass("http://a.localhost/"), true);
	assert.equal(await bypass("http://127.0.0.1/"), true);
	assert.equal(await bypass("http://[::1]/"), true);
	assert.equal(await bypass("http://metadata.google.internal/"), true);
	assert.equal(await bypass("http://169.254.169.254/"), true);
	assert.equal(await bypass("http://gce.test/", { GCE_METADATA_HOST: "https://gce.test/" }), true);
	assert.equal(await bypass("http://other.test/", { GCE_METADATA_HOST: "gce.test" }), false);
	assert.equal(await bypass("http://example.com/"), false);
	assert.equal(await bypass("http://example.com/", { NO_PROXY: "*" }), true);
	assert.equal(await bypass("http://example.com/", { no_proxy: ",  ,other.com" }), false);
	assert.equal(await bypass("http://a.example.com/", { NO_PROXY: "example.com" }), true);
	assert.equal(await bypass("http://a.example.com/", { NO_PROXY: ".example.com:8080" }), true);
	assert.equal(await bypass("http://example.com/", { NO_PROXY: "example.com:abc" }), false);
	assert.equal(await bypass("http://[2001:db8::1]/", { NO_PROXY: "[2001:db8::1]:80" }), true);
	assert.equal(await bypass("http://abc/", { NO_PROXY: "[abc" }), true);
	assert.equal(await bypass("http://abc/", { NO_PROXY: "[]" }), false);
	assert.equal(await bypass("http://abc/", { NO_PROXY: ":80" }), false);
});

test("proxy fetch passes through unproxied, unparseable and non-http requests", async () => {
	const u = await utils();
	const seen: unknown[] = [];
	vi.stubGlobal("fetch", async (input: unknown) => {
		seen.push(input);
		return new Response("native");
	});
	u.installGlobalProxyFetch();
	u.installGlobalProxyFetch();
	await fetch("https://a.example/");
	await u.runWithProxy(PROXY, async () => {
		await fetch("not a url");
		await fetch("ftp://a.example/");
		await fetch("http://localhost/");
	});
	assert.equal(seen.length, 4);
});

test("proxy fetch routes through curl with bodies, headers and error mapping", async () => {
	const u = await utils();
	const curl = await fakeCurl([{ body: "ok", headers: { "X-A": "1", "Content-Length": "2" } }]);
	await viaProxy(u, PROXY, async () => {
		const response = await fetch("https://a.example/x", {
			method: "GET",
			headers: { "X-Empty": "", "X-Keep": "v" },
			body: new URLSearchParams({ a: "1" }),
		});
		assert.equal(await response.text(), "ok");
		assert.equal(response.headers.get("x-a"), "1");
		assert.equal(response.headers.get("content-length"), null);
		await fetch("https://a.example/x", { method: "POST", body: new Uint8Array([1, 2]).buffer });
		await fetch("https://a.example/x", { method: "POST", body: new Uint8Array([1, 2]) });
		await fetch("https://a.example/x", { method: "POST" });
		await fetch("https://a.example/x", { method: "PUT", headers: { "content-length": "0" } });
		await assert.rejects(
			fetch("https://a.example/x", { method: "POST", body: new Blob(["b"]) }),
			/Unsupported request body type/,
		);
	});
	const calls = await curl.calls();
	assert.ok(calls[0]?.includes("-X") && calls[0]?.includes("GET"));
	assert.ok(!calls[0]?.some((arg) => arg.startsWith("X-Empty")));
	assert.ok(calls[3]?.includes("Content-Length: 0"));
	assert.ok(!calls[4]?.includes("Content-Length: 0"));
});

test("proxy fetch accepts Request inputs with and without a body", async () => {
	const u = await utils();
	const curl = await fakeCurl([{ body: "ok" }]);
	await viaProxy(u, PROXY, async () => {
		await fetch(new Request("https://a.example/x"));
		await fetch(new Request("https://a.example/x", { method: "POST", body: "payload" }));
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(fetch(new Request("https://a.example/x"), { signal: controller.signal }));
	});
	assert.equal((await curl.calls()).length, 2);
});

test("proxy fetch HEAD keeps length headers and returns a null body", async () => {
	const u = await utils();
	await fakeCurl([{ headers: { "Content-Length": "9", "Content-Encoding": "gzip" }, body: "ignored" }]);
	await viaProxy(u, PROXY, async () => {
		const response = await fetch("https://a.example/x", { method: "HEAD" });
		assert.equal(response.headers.get("content-length"), "9");
		assert.equal(response.body, null);
	});
});

test("proxy fetch follows redirects, drops credentials cross-origin and reports redirected", async () => {
	const u = await utils();
	const curl = await fakeCurl([
		{ status: 302, headers: { Location: "/two" } },
		{ status: 303, headers: { Location: "https://b.example/three" } },
		{ status: 307, headers: { Location: "/four" } },
		{ body: "done", stdout: JSON.stringify({ url_effective: "https://b.example/four", num_redirects: 1 }) },
	]);
	await viaProxy(u, PROXY, async () => {
		const response = await fetch("https://a.example/one", {
			method: "POST",
			body: "b",
			headers: { Authorization: "x", "Content-Type": "text/plain" },
		});
		assert.equal(response.redirected, true);
		assert.equal(response.url, "https://b.example/four");
	});
	const calls = await curl.calls();
	assert.equal(calls.length, 4);
	assert.ok(calls[0]?.includes("--data-binary"));
	assert.ok(!calls[1]?.includes("--data-binary"));
	assert.ok(!calls[2]?.some((arg) => arg.toLowerCase().startsWith("authorization")));
});

test("proxy fetch honours manual and error redirect modes and bounds the chain", async () => {
	const u = await utils();
	await fakeCurl([{ status: 302, headers: { Location: "/next" } }]);
	await viaProxy(u, PROXY, async () => {
		assert.equal((await fetch("https://a.example/", { redirect: "manual" })).status, 302);
		await assert.rejects(fetch("https://a.example/", { redirect: "error" }), /redirect blocked/);
		await assert.rejects(fetch("https://a.example/"), /Too many proxy redirects/);
	});
	const ftp = await fakeCurl([{ status: 301, headers: { Location: "ftp://a.example/x" } }]);
	await viaProxy(u, PROXY, async () => {
		await assert.rejects(fetch("https://a.example/"), /must use HTTP\(S\)/);
	});
	assert.equal((await ftp.calls()).length, 1);
});

test("proxy fetch reports curl failures without leaking proxy credentials", async () => {
	const u = await utils();
	await fakeCurl([{ exit: 7, stderr: "connect failed", noFiles: true }]);
	await viaProxy(u, "http://user:pw@proxy.test:3128", async () => {
		await assert.rejects(fetch("https://a.example/"), (error: Error) => {
			assert.match(
				error.message,
				/curl exited with code 7 via http:\/\/redacted:redacted@proxy\.test:3128\/: connect failed/,
			);
			assert.equal(error.message.includes("pw"), false);
			return true;
		});
	});
	await fakeCurl([{ exit: 9, noFiles: true, stderrBigChunks: 8 }]);
	await viaProxy(u, PROXY, async () => {
		await assert.rejects(fetch("https://a.example/"), /curl exited with code 9 via http:\/\/proxy\.test:3128\/: e+$/);
	});
});

test("proxy fetch reports a curl killed by a signal without output", async () => {
	const u = await utils();
	await fakeCurl([{ selfKill: true, noFiles: true }]);
	await viaProxy(u, PROXY, async () => {
		await assert.rejects(fetch("https://a.example/"), /curl exited with code unknown via http:\/\/proxy\.test:3128\/$/);
	});
});

test("proxy fetch turns a 303 after HEAD into a plain follow-up", async () => {
	const u = await utils();
	const curl = await fakeCurl([{ status: 303, headers: { Location: "/n" } }, { body: "" }]);
	await viaProxy(u, PROXY, async () => {
		await fetch("https://a.example/", { method: "HEAD" });
	});
	assert.equal((await curl.calls()).length, 2);
});

test("proxy fetch reports a missing or unstartable curl", async () => {
	const u = await utils();
	const empty = tempDir("pi-utils-nocurl-");
	const saved = process.env.PATH;
	onTestFinished(() => {
		process.env.PATH = saved;
	});
	process.env.PATH = empty;
	await viaProxy(u, PROXY, async () => {
		await assert.rejects(fetch("https://a.example/"), /curl executable not found/);
	});
	await writeFile(join(empty, "curl"), "not executable");
	await chmod(join(empty, "curl"), 0o644);
	await viaProxy(u, PROXY, async () => {
		await assert.rejects(fetch("https://a.example/"), /curl (failed to start|executable not found)/);
	});
});

test("proxy fetch rejects a response with no status and tolerates odd write-out", async () => {
	const u = await utils();
	await fakeCurl([{ status: null }]);
	await viaProxy(u, PROXY, async () => {
		await assert.rejects(fetch("https://a.example/"), /returned no HTTP status/);
	});
	await fakeCurl([{ noFiles: true }]);
	await viaProxy(u, PROXY, async () => {
		await assert.rejects(fetch("https://a.example/"), /returned no HTTP status/);
	});
	for (const stdout of [
		"not json",
		"{broken",
		"{}",
		JSON.stringify({ url_effective: "https://z.example/", num_redirects: 2 }),
	]) {
		await fakeCurl([{ stdout, body: "b", status: 204 }]);
		await viaProxy(u, PROXY, async () => {
			const response = await fetch("https://a.example/");
			assert.equal(response.body, null);
		});
	}
});

test("proxy fetch parses multi-block header dumps and statuses without text", async () => {
	const u = await utils();
	await fakeCurl([
		{
			rawHeaders:
				"HTTP/1.1 100 Continue\r\n\r\nHTTP/2 200\r\nX-One: 1\r\nmalformed line\r\n: nameless\r\nHTTP/2 201\r\nX-Two: 2\r\n\r\n",
			body: "b",
		},
	]);
	await viaProxy(u, PROXY, async () => {
		const response = await fetch("https://a.example/");
		assert.equal(response.status, 201);
		assert.equal(response.headers.get("x-one"), null);
		assert.equal(response.headers.get("x-two"), "2");
	});
	await fakeCurl([{ status: 200, statusText: "" }]);
	await viaProxy(u, PROXY, async () => {
		assert.equal((await fetch("https://a.example/")).statusText, "");
	});
});

test("proxy fetch aborts before and during the curl process", async () => {
	const u = await utils();
	await fakeCurl([{ body: "x" }]);
	await viaProxy(u, PROXY, async () => {
		const early = new AbortController();
		early.abort();
		await assert.rejects(fetch("https://a.example/", { signal: early.signal }), { name: "AbortError" });
	});
	await fakeCurl([{ body: "x", delayMs: 3000 }]);
	await viaProxy(u, PROXY, async () => {
		const late = new AbortController();
		const pending = fetch("https://a.example/", { signal: late.signal });
		setTimeout(() => late.abort(), 400);
		await assert.rejects(pending, { name: "AbortError" });
	});
});

test("proxy fetch survives temp directory cleanup failures", async () => {
	await fakeCurl([{ body: "ok" }, { exit: 3, noFiles: true }]);
	vi.resetModules();
	vi.doMock("node:fs/promises", async (original) => {
		const actual = await original<typeof import("node:fs/promises")>();
		return {
			...actual,
			rm: async (...args: Parameters<typeof actual.rm>) => {
				await actual.rm(...args);
				throw new Error("cleanup failed");
			},
		};
	});
	onTestFinished(() => {
		vi.doUnmock("node:fs/promises");
	});
	const flaky = await freshImport<Utils>("utils.ts");
	await viaProxy(flaky, PROXY, async () => {
		assert.equal(await (await fetch("https://a.example/")).text(), "ok");
		await assert.rejects(fetch("https://a.example/"), /curl exited with code 3/);
	});
});
