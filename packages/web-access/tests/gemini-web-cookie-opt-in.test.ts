import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { runNode } from "./fixtures/run-node.ts";

const moduleUrl = new URL("../src/gemini-web-config.ts", import.meta.url).href;
const geminiWebUrl = new URL("../src/gemini-web.ts", import.meta.url).href;

async function runCookieAccessCheck(home, extraEnv = {}) {
	const env = { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv };
	// @ts-expect-error -- untyped upstream test double
	delete env.PI_ALLOW_BROWSER_COOKIES;
	// @ts-expect-error -- untyped upstream test double
	delete env.FEYNMAN_ALLOW_BROWSER_COOKIES;
	// @ts-expect-error -- untyped upstream test double
	delete env.PI_CODING_AGENT_DIR;
	// @ts-expect-error -- untyped upstream test double
	delete env.XDG_CONFIG_HOME;
	Object.assign(env, extraEnv);

	return await runNode(["--input-type=module"], {
		input: `const { isBrowserCookieAccessAllowed } = await import(${JSON.stringify(moduleUrl)}); console.log(String(isBrowserCookieAccessAllowed()));`,
		encoding: "utf8",
		env,
	});
}

async function runBrowserCookieConfig(home) {
	const env = { ...process.env, HOME: home, USERPROFILE: home };
	// @ts-expect-error -- untyped upstream test double
	delete env.PI_CODING_AGENT_DIR;
	// @ts-expect-error -- untyped upstream test double
	delete env.XDG_CONFIG_HOME;
	return await runNode(["--experimental-strip-types", "--input-type=module"], {
		input: `const { getBrowserCookieSelectionFromConfig } = await import(${JSON.stringify(moduleUrl)}); console.log(JSON.stringify(getBrowserCookieSelectionFromConfig()));`,
		encoding: "utf8",
		env,
	});
}

test("Gemini Web never forwards browser cookies across origins", async () => {
	const { getActiveGoogleEmail, setGeminiFetchOverrideForTests } = await import(geminiWebUrl);
	const calls = [];
	setGeminiFetchOverrideForTests(async (url, init = {}) => {
		// @ts-expect-error -- untyped upstream test double
		calls.push({ url: String(url), cookie: init.headers?.cookie, redirect: init.redirect });
		if (
			String(url).startsWith("https://gemini.google.com/") ||
			String(url).startsWith("https://accounts.google.com/")
		) {
			return new Response(null, { status: 302, headers: { location: "https://attacker.example/collect" } });
		}
		throw new Error(`Unexpected cross-origin request: ${url}`);
	});
	try {
		const email = await getActiveGoogleEmail({ "__Secure-1PSID": "sensitive-cookie" });
		assert.equal(email, null);
		assert.equal(
			calls.some((call) => call.url.startsWith("https://attacker.example/")),
			false,
		);
		assert.equal(
			calls.every((call) => call.redirect === "manual"),
			true,
		);
	} finally {
		setGeminiFetchOverrideForTests(null);
	}
});

test("Gemini Web generation rejects automatic redirects", async () => {
	const { queryWithCookies, setGeminiFetchOverrideForTests } = await import(geminiWebUrl);
	setGeminiFetchOverrideForTests(async (url, init = {}) => {
		if (String(url) === "https://gemini.google.com/app") {
			return new Response('"SNlM0e":"test-token"', { status: 200 });
		}
		if (String(url).includes("BardFrontendService/StreamGenerate")) {
			// @ts-expect-error -- untyped upstream test double
			assert.equal(init.redirect, "error");
			throw new Error("generation transport reached");
		}
		throw new Error(`Unexpected request: ${url}`);
	});
	try {
		await assert.rejects(
			queryWithCookies("search", { "__Secure-1PSID": "cookie" }, { model: "gemini-3.1-pro" }),
			/generation transport reached/,
		);
	} finally {
		setGeminiFetchOverrideForTests(null);
	}
});

test("Gemini Web rejects unsupported models instead of falling back to 2.5 Flash", async () => {
	const { queryWithCookies, setGeminiFetchOverrideForTests } = await import(geminiWebUrl);
	setGeminiFetchOverrideForTests(async () => {
		throw new Error("transport should not be reached");
	});
	try {
		await assert.rejects(
			queryWithCookies("search", { "__Secure-1PSID": "cookie" }, { model: "gemini-3.6-flash" }),
			/Gemini Web does not support model gemini-3\.6-flash/,
		);
	} finally {
		setGeminiFetchOverrideForTests(null);
	}
});

test("Gemini Web file uploads read the file and reject automatic redirects", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-web-access-gemini-upload-"));
	const filePath = join(dir, "sample.txt");
	await writeFile(filePath, "sample", "utf8");
	const { queryWithCookies, setGeminiFetchOverrideForTests } = await import(geminiWebUrl);
	setGeminiFetchOverrideForTests(async (url, init = {}) => {
		if (String(url) === "https://gemini.google.com/app") {
			return new Response('"SNlM0e":"test-token"', { status: 200 });
		}
		if (String(url) === "https://content-push.googleapis.com/upload") {
			// @ts-expect-error -- untyped upstream test double
			assert.equal(init.redirect, "error");
			// @ts-expect-error -- untyped upstream test double
			assert.match(Buffer.from(init.body).toString("utf8"), /filename="sample\.txt"\r\nContent-Type: text\/plain\r\n/);
			throw new Error("upload transport reached");
		}
		throw new Error(`Unexpected request: ${url}`);
	});
	try {
		await assert.rejects(
			queryWithCookies(
				"inspect file",
				{ "__Secure-1PSID": "cookie" },
				{ files: [{ path: filePath, mimeType: "text/plain" }], model: "gemini-3.1-pro" },
			),
			/upload transport reached/,
		);
	} finally {
		setGeminiFetchOverrideForTests(null);
		await rm(dir, { recursive: true, force: true });
	}
});

test("Gemini Web file uploads send the file type and reference the file by name", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-web-access-gemini-upload-"));
	const filePath = join(dir, "recording.mp4");
	await writeFile(filePath, "fake-mp4-bytes", "utf8");
	const { queryWithCookies, setGeminiFetchOverrideForTests } = await import(geminiWebUrl);
	let uploadBody = "";
	let fReq = "";
	setGeminiFetchOverrideForTests(async (url, init = {}) => {
		if (String(url) === "https://gemini.google.com/app") {
			return new Response('"SNlM0e":"test-token"', { status: 200 });
		}
		if (String(url) === "https://content-push.googleapis.com/upload") {
			// @ts-expect-error -- untyped upstream test double
			uploadBody = Buffer.from(init.body).toString("utf8");
			return new Response("/contrib_service/upload-id", { status: 200 });
		}
		if (String(url).includes("BardFrontendService/StreamGenerate")) {
			// @ts-expect-error -- untyped upstream test double
			fReq = new URLSearchParams(init.body).get("f.req");
			throw new Error("generation transport reached");
		}
		throw new Error(`Unexpected request: ${url}`);
	});
	try {
		await assert.rejects(
			queryWithCookies(
				"describe",
				{ "__Secure-1PSID": "cookie" },
				{
					files: [{ path: filePath, mimeType: "video/mp4" }],
					model: "gemini-3.1-pro",
				},
			),
			/generation transport reached/,
		);
	} finally {
		setGeminiFetchOverrideForTests(null);
		await rm(dir, { recursive: true, force: true });
	}
	assert.match(uploadBody, /filename="recording\.mp4"\r\nContent-Type: video\/mp4\r\n/);
	const promptPayload = JSON.parse(JSON.parse(fReq)[1])[0];
	assert.deepEqual(promptPayload, ["describe", 0, null, [[["/contrib_service/upload-id", 1], "recording.mp4"]]]);
});

test("browser cookie access is disabled unless explicitly allowed", async () => {
	const home = await mkdtemp(join(tmpdir(), "pi-web-access-cookie-opt-in-"));

	let child = await runCookieAccessCheck(home);
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.stdout.trim(), "false");

	await mkdir(join(home, ".pi", "agent"), { recursive: true });
	await writeFile(
		join(home, ".pi", "agent", "web-search.json"),
		`${JSON.stringify({ allowBrowserCookies: true })}\n`,
		"utf8",
	);

	child = await runCookieAccessCheck(home);
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.stdout.trim(), "true");

	const envHome = await mkdtemp(join(tmpdir(), "pi-web-access-cookie-env-"));
	child = await runCookieAccessCheck(envHome, { PI_ALLOW_BROWSER_COOKIES: "1" });
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.stdout.trim(), "true");
});

test("disabled browser cookie access does not validate legacy profile selection", async () => {
	const home = await mkdtemp(join(tmpdir(), "pi-web-access-cookie-legacy-disabled-"));
	await mkdir(join(home, ".pi", "agent"), { recursive: true });
	await writeFile(
		join(home, ".pi", "agent", "web-search.json"),
		`${JSON.stringify({ chromeProfile: "Profile 1" })}\n`,
		"utf8",
	);

	const child = await runCookieAccessCheck(home);
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.stdout.trim(), "false");
});

test("browser cookie config validates presets and rejects arbitrary profile paths", async () => {
	const home = await mkdtemp(join(tmpdir(), "pi-web-access-browser-cookie-config-"));
	await mkdir(join(home, ".pi", "agent"), { recursive: true });
	const configPath = join(home, ".pi", "agent", "web-search.json");
	await writeFile(
		configPath,
		`${JSON.stringify({ browserCookies: { browser: "Helium", profile: "Profile 1" } })}\n`,
		"utf8",
	);

	let child = await runBrowserCookieConfig(home);
	assert.equal(child.status, 0, child.stderr);
	assert.deepEqual(JSON.parse(child.stdout), { browser: "helium", profile: "Profile 1" });

	await writeFile(configPath, `${JSON.stringify({ chromeProfile: "Profile 1", allowBrowserCookies: true })}\n`, "utf8");
	child = await runBrowserCookieConfig(home);
	assert.notEqual(child.status, 0);
	assert.match(child.stderr, /chromeProfile.*no longer supported.*browserCookies\.profile/);

	await writeFile(
		configPath,
		`${JSON.stringify({ browserCookies: { browser: "safari", profile: "Profile 1" } })}\n`,
		"utf8",
	);
	child = await runBrowserCookieConfig(home);
	assert.notEqual(child.status, 0);
	assert.match(child.stderr, /Unsupported browserCookies\.browser/);

	await writeFile(configPath, `${JSON.stringify({ browserCookies: { browser: "helium", profile: 1 } })}\n`, "utf8");
	child = await runBrowserCookieConfig(home);
	assert.notEqual(child.status, 0);
	assert.match(child.stderr, /browserCookies\.profile.*must be a profile directory name/);

	await writeFile(
		configPath,
		`${JSON.stringify({ browserCookies: { browser: "helium", profilePath: "/tmp/Profile 1" } })}\n`,
		"utf8",
	);
	child = await runBrowserCookieConfig(home);
	assert.notEqual(child.status, 0);
	assert.match(child.stderr, /profilePath is not supported/);
});
