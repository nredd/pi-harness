import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import { createDefaultConfig, getConfigPath, saveConfig } from "../src/config.ts";
import { applyConfigChange, nativeModeChanged, nativeModeHint } from "../src/config-page.ts";

test("config page preset keeps grouping, preview limit, language and custom tools", () => {
	const base = createDefaultConfig();
	base.language = "en";
	base.grouping.enabled = false;
	base.previewMaxChars = 128;
	base.tools.custom = { mode: "native" };

	const next = applyConfigChange(base, "preset", "verbose");
	assert.equal(next.config.default.mode, "preview");
	assert.equal(next.config.verbosity, "medium");
	assert.deepEqual(next.config.thinking, { mode: "native", liveStatus: false });
	assert.equal(next.config.language, "en");
	assert.equal(next.config.grouping.enabled, false);
	assert.equal(next.config.previewMaxChars, 128);
	assert.equal(next.config.tools.custom?.mode, "native");
	assert.equal(next.regroup, false);

	const quiet = applyConfigChange(base, "preset", "quiet");
	assert.equal(quiet.config.verbosity, "low");
	assert.deepEqual(quiet.config.thinking, { mode: "compact", liveStatus: true });
	assert.equal(quiet.regroup, true);
});

test("config page can switch the page language and verbosity", () => {
	const chinese = applyConfigChange(createDefaultConfig(), "language", "中文");
	assert.equal(chinese.config.language, "zh-CN");
	const english = applyConfigChange(chinese.config, "language", "English");
	assert.equal(english.config.language, "en");
	assert.throws(() => applyConfigChange(createDefaultConfig(), "language", "fr"));

	const low = applyConfigChange(createDefaultConfig(), "verbosity", "low");
	assert.equal(low.config.verbosity, "low");
	assert.equal(low.regroup, true);
	assert.throws(() => applyConfigChange(createDefaultConfig(), "verbosity", "loud"));
});

test("config page grouping off asks for a regrouping pass", () => {
	const next = applyConfigChange(createDefaultConfig(), "grouping", "off");
	assert.equal(next.config.grouping.enabled, false);
	assert.equal(next.regroup, true);
});

test("config page can set default, thinking, per-tool mode and preview limit", () => {
	let config = applyConfigChange(createDefaultConfig(), "default", "compact").config;
	config = applyConfigChange(config, "thinkingMode", "native").config;
	config = applyConfigChange(config, "thinkingLiveStatus", "off").config;
	config = applyConfigChange(config, "tool:read", "native").config;
	config = applyConfigChange(config, "previewMaxChars", "128").config;

	assert.equal(config.default.mode, "compact");
	assert.deepEqual(config.thinking, { mode: "native", liveStatus: false });
	assert.equal(config.tools.read?.mode, "native");
	assert.equal(config.previewMaxChars, 128);
});

test("config page rejects invalid values", () => {
	assert.throws(() => applyConfigChange(createDefaultConfig(), "preset", "wat"));
	assert.throws(() => applyConfigChange(createDefaultConfig(), "grouping", "wat"));
	assert.throws(() => applyConfigChange(createDefaultConfig(), "thinkingMode", "wat"));
	assert.throws(() => applyConfigChange(createDefaultConfig(), "thinkingLiveStatus", "wat"));
	assert.throws(() => applyConfigChange(createDefaultConfig(), "tool:", "compact"));
	assert.throws(() => applyConfigChange(createDefaultConfig(), "default", "wat"));
	assert.throws(() => applyConfigChange(createDefaultConfig(), "tool:read", "wat"));
	assert.throws(() => applyConfigChange(createDefaultConfig(), "previewMaxChars", "0"));
	assert.throws(() => applyConfigChange(createDefaultConfig(), "nope", "on"));
});

test("only a native switch needs the rebuild warning", () => {
	const base = createDefaultConfig();
	const toNative = applyConfigChange(base, "tool:read", "native").config;
	assert.equal(nativeModeChanged(base, toNative), true, "compact → native rewrites no existing row");
	assert.equal(nativeModeChanged(toNative, base), true, "native → compact leaves native rows alone");
	assert.equal(nativeModeChanged(base, applyConfigChange(base, "tool:read", "preview").config), false);
	assert.equal(nativeModeChanged(base, applyConfigChange(base, "previewMaxChars", "128").config), false);
	assert.equal(nativeModeChanged(base, applyConfigChange(base, "default", "native").config), true);
	assert.equal(nativeModeChanged(base, applyConfigChange(base, "verbosity", "high").config), true);
	assert.equal(nativeModeHint("zh-CN"), "native 只影响之后的新调用；已显示的旧行需 /reload 重建");
	assert.match(nativeModeHint("en"), /reload/);
	const missing = createDefaultConfig();
	missing.default = {};
	assert.equal(nativeModeChanged(base, missing), false);
	assert.equal(applyConfigChange(base, "language", "en").config.language, "en");
});

test("saveConfig writes a loadable config under the agent dir", () => {
	const dir = makeOwnedTempDir("pi-compact-page-").dir;
	try {
		const config = createDefaultConfig();
		config.tools.read = { mode: "native" };
		const path = saveConfig(config, dir);
		assert.equal(path, getConfigPath(dir));
		const written = JSON.parse(readFileSync(path, "utf8")) as {
			tools: { read: { mode: string } };
			grouping: { enabled: boolean };
		};
		assert.equal(written.tools.read.mode, "native");
		assert.equal(written.grouping.enabled, true);
		// Write-then-rename must not leave the temporary file behind...
		assert.equal(existsSync(`${path}.tmp`), false);
		// ...and a second save must replace the existing file in place.
		config.tools.read = { mode: "compact" };
		saveConfig(config, dir);
		const updated = JSON.parse(readFileSync(path, "utf8")) as { tools: { read: { mode: string } } };
		assert.equal(updated.tools.read.mode, "compact");
		assert.equal(existsSync(`${path}.tmp`), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
