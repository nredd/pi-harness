import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/gemini-web-config.ts");

const NO_ENV = { PI_ALLOW_BROWSER_COOKIES: undefined, FEYNMAN_ALLOW_BROWSER_COOKIES: undefined };
const load = () => freshImport<Mod>("gemini-web-config.ts");

test("normalizeChromeProfile trims strings and rejects everything else", async () => {
	const { normalizeChromeProfile } = await load();
	assert.equal(normalizeChromeProfile("  Profile 1 "), "Profile 1");
	assert.equal(normalizeChromeProfile("   "), undefined);
	assert.equal(normalizeChromeProfile(7), undefined);
});

test("selection is empty without a config file", async () => {
	withConfig(undefined, NO_ENV);
	const mod = await load();
	assert.deepEqual(mod.getBrowserCookieSelectionFromConfig(), {});
});

test("selection is empty when browserCookies is absent", async () => {
	withConfig({}, NO_ENV);
	const mod = await load();
	assert.deepEqual(mod.getBrowserCookieSelectionFromConfig(), {});
});

test("selection normalizes browser and profile, and caches the parsed config", async () => {
	withConfig({ browserCookies: { browser: " Chrome ", profile: " Default " } }, NO_ENV);
	const mod = await load();
	const first = mod.getBrowserCookieSelectionFromConfig();
	assert.deepEqual(first, { browser: "chrome", profile: "Default" });
	first.browser = "arc";
	assert.deepEqual(mod.getBrowserCookieSelectionFromConfig(), { browser: "chrome", profile: "Default" });
});

test("selection keeps only the field that was given", async () => {
	withConfig({ browserCookies: { profile: "P" } }, NO_ENV);
	assert.deepEqual((await load()).getBrowserCookieSelectionFromConfig(), { profile: "P" });
	withConfig({ browserCookies: { browser: "brave", profile: "  " } }, NO_ENV);
	assert.deepEqual((await load()).getBrowserCookieSelectionFromConfig(), { browser: "brave" });
});

test("allowBrowserCookies in the config is honoured only when exactly true", async () => {
	withConfig({ allowBrowserCookies: true }, NO_ENV);
	assert.equal((await load()).isBrowserCookieAccessAllowed(), true);
	withConfig({ allowBrowserCookies: "yes" }, NO_ENV);
	assert.equal((await load()).isBrowserCookieAccessAllowed(), false);
});

test("cookie access is denied without a config file or opt-in", async () => {
	withConfig(undefined, NO_ENV);
	assert.equal((await load()).isBrowserCookieAccessAllowed(), false);
});

test("either environment opt-in allows cookie access without reading the config", async () => {
	withConfig("{not json", { ...NO_ENV, PI_ALLOW_BROWSER_COOKIES: "1" });
	assert.equal((await load()).isBrowserCookieAccessAllowed(), true);
	withConfig("{not json", { ...NO_ENV, FEYNMAN_ALLOW_BROWSER_COOKIES: "1" });
	assert.equal((await load()).isBrowserCookieAccessAllowed(), true);
});

test("malformed JSON is reported by both readers", async () => {
	withConfig("{not json", NO_ENV);
	const mod = await load();
	assert.throws(() => mod.isBrowserCookieAccessAllowed(), /Failed to parse .*web-search\.json/);
	assert.throws(() => mod.getBrowserCookieSelectionFromConfig(), /Failed to parse .*web-search\.json/);
});

test("the removed chromeProfile key is rejected", async () => {
	withConfig({ chromeProfile: "Default" }, NO_ENV);
	const mod = await load();
	assert.throws(() => mod.getBrowserCookieSelectionFromConfig(), /chromeProfile .* no longer supported/);
});

test("invalid browserCookies values are rejected with specific errors", async () => {
	const cases: [unknown, RegExp][] = [
		["chrome", /must be an object/],
		[null, /must be an object/],
		[[], /must be an object/],
		[{ profilePath: "/x" }, /profilePath is not supported/],
		[{ browser: 3 }, /browser .* must be a supported browser name/],
		[{ browser: "netscape" }, /Unsupported browserCookies\.browser "netscape"/],
		[{ profile: 3 }, /profile .* must be a profile directory name$/],
		[{ profile: "." }, /not a path/],
		[{ profile: ".." }, /not a path/],
		[{ profile: "a/b" }, /not a path/],
		[{ profile: "a\\b" }, /not a path/],
	];
	for (const [browserCookies, pattern] of cases) {
		withConfig({ browserCookies }, NO_ENV);
		const mod = await load();
		assert.throws(() => mod.getBrowserCookieSelectionFromConfig(), pattern, JSON.stringify(browserCookies));
	}
});
