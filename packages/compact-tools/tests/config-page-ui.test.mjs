import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import { createDefaultConfig, getConfig, getConfigPath, setConfig } from "../src/config.ts";
import { openConfigPage } from "../src/config-page.ts";

test("config page renders and Enter applies a preset", async () => {
	const dir = makeOwnedTempDir("pi-compact-page-ui-").dir;
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		initTheme("dark");
		const theme = {
			fg: (_color, text) => text,
			bold: (text) => text,
		};
		let component;
		let closed = false;
		const tui = { requestRender() {} };
		const ctx = {
			ui: {
				async custom(factory) {
					component = factory(tui, theme, {}, () => {
						closed = true;
					});
				},
				notify() {},
			},
		};

		await openConfigPage(ctx);
		const lines = component.render(80);
		assert.ok(lines.some((line) => line.includes("pi-compact-tools · 配置")));
		assert.ok(lines.some((line) => line.includes("语言 / Language")));
		assert.ok(lines.some((line) => line.includes("预设")));
		assert.ok(lines.some((line) => line.includes("连续读取/搜索合并")));
		assert.ok(!lines.some((line) => line.includes("Type to search")));
		assert.ok(!lines.some((line) => line.includes("to change")));
		assert.ok(!lines.some((line) => line.includes("config:")));
		assert.ok(!lines.some((line) => line.includes("unset")));
		assert.ok(lines.some((line) => line.includes("PgUp/PgDn") && line.includes("Enter/空格")));
		assert.ok(!lines.some((line) => line.includes("已保存")));
		assert.ok(lines.some((line) => line.includes("工具 · edit") && line.includes("diff")));

		// Selecting edit shows the diff mode in its description.
		for (let i = 0; i < 7; i++) component.handleInput("\x1b[B");
		assert.ok(component.render(80).some((line) => line.includes("diff=最多 3 行")));
		for (let i = 0; i < 7; i++) component.handleInput("\x1b[A");

		// The selected item starts at preset=balanced; Enter cycles to quiet.
		component.handleInput("\r");
		let written = JSON.parse(readFileSync(getConfigPath(dir), "utf8"));
		assert.equal(written.default.mode, "compact");
		assert.equal(written.tools.read.mode, "compact");
		assert.equal(written.language, "zh-CN");
		assert.ok(!component.render(80).some((line) => line.includes("已保存")));

		// Move up to Language and cycle 中文 -> English.
		component.handleInput("\x1b[A");
		component.handleInput("\r");
		const englishLines = component.render(80);
		assert.ok(englishLines.some((line) => line.includes("pi-compact-tools · Settings")));
		assert.ok(englishLines.some((line) => line.includes("Merge consecutive reads")));
		written = JSON.parse(readFileSync(getConfigPath(dir), "utf8"));
		assert.equal(written.language, "en");
		component.handleInput("\x1b");
		assert.equal(closed, true);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test.each(["zh-CN", "en"])("failed writes are visible in %s without changing the live config", async (language) => {
	const { dir, remove } = makeOwnedTempDir("compact-page-failure-");
	const previous = process.env.PI_CODING_AGENT_DIR;
	const path = join(dir, "not-a-directory");
	writeFileSync(path, "x");
	process.env.PI_CODING_AGENT_DIR = path;
	const config = createDefaultConfig();
	config.language = language;
	setConfig(config);
	const notifications = [];
	try {
		initTheme("dark");
		let component;
		await openConfigPage({
			ui: {
				async custom(factory) {
					component = factory(
						{ requestRender() {} },
						{ fg: (_color, text) => text, bold: (text) => text },
						{},
						() => {},
					);
				},
				notify: (...args) => notifications.push(args),
			},
		});
		component.handleInput("\r");
		assert.equal(notifications.at(-1)[1], "error");
		assert.deepEqual(getConfig(), config);
		assert.ok(component.render(100).some((line) => line.includes(language === "en" ? "Not saved" : "未保存")));
	} finally {
		setConfig(createDefaultConfig());
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		remove();
	}
});

test("config page shows the effective mode instead of unset", async () => {
	const dir = makeOwnedTempDir("pi-compact-page-ui-").dir;
	const previous = process.env.PI_CODING_AGENT_DIR;
	const previousConfig = createDefaultConfig();
	process.env.PI_CODING_AGENT_DIR = dir;
	const config = createDefaultConfig();
	config.tools.edit = {};
	setConfig(config);
	try {
		initTheme("dark");
		const theme = {
			fg: (_color, text) => text,
			bold: (text) => text,
		};
		let component;
		const tui = { requestRender() {} };
		const ctx = {
			ui: {
				async custom(factory) {
					component = factory(tui, theme, {}, () => {});
				},
				notify() {},
			},
		};

		await openConfigPage(ctx);
		const lines = component.render(80);
		const editLine = lines.find((line) => line.includes("工具 · edit"));
		assert.ok(editLine?.includes("diff"), `edit should show its effective mode: ${editLine}`);
		assert.ok(!lines.some((line) => line.includes("unset")));
	} finally {
		setConfig(previousConfig);
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("config page covers search hint, custom preview limit, regrouping, native hint, and non-Error throws", async () => {
	const dir = makeOwnedTempDir("pi-compact-page-extra-").dir;
	const previous = process.env.PI_CODING_AGENT_DIR;
	const previousConfig = createDefaultConfig();
	process.env.PI_CODING_AGENT_DIR = dir;
	const config = createDefaultConfig();
	config.grouping.enabled = false;
	config.previewMaxChars = 128;
	config.default = { mode: "diff" };
	config.tools.read = { mode: "diff" };
	for (let i = 1; i <= 16; i++) config.tools[`custom${i}`] = { mode: "compact" };
	setConfig(config);

	const notifications = [];
	try {
		initTheme("dark");
		let component;
		await openConfigPage({
			ui: {
				async custom(factory) {
					component = factory(
						{ requestRender() {} },
						{ fg: (_color, text) => text, bold: (text) => text },
						{},
						() => {},
					);
				},
				notify: (...args) => notifications.push(args),
			},
			get sessionManager() {
				throw "non-error session failure";
			},
		});
		const initialLines = component.render(120);
		assert.ok(initialLines.some((line) => line.includes("输入即搜索")));
		assert.ok(initialLines.some((line) => line.includes("128")));

		// Move to grouping (language -> preset -> grouping) and toggle on: triggers regroup and hits non-Error throw.
		component.handleInput("\x1b[B");
		component.handleInput("\r");
		assert.equal(notifications.at(-1)[1], "error");
		assert.ok(notifications.at(-1)[0].includes("non-error session failure"));

		// Move to default (currently diff -> normalized preview) and cycle to native: sets native hint.
		component.handleInput("\x1b[B");
		component.handleInput("\r");
		const afterNative = component.render(120);
		assert.ok(afterNative.some((line) => line.includes("native 只影响之后的新调用")));

		// Cover unset default in presetOf/currentValue on a page open.
		const unsetDefault = createDefaultConfig();
		unsetDefault.default = {};
		setConfig(unsetDefault);
		await openConfigPage({
			ui: {
				async custom(factory) {
					factory({ requestRender() {} }, { fg: (_color, text) => text, bold: (text) => text }, {}, () => {});
				},
				notify: (...args) => notifications.push(args),
			},
		});

		// Cover minimal tool list (<= 20 items, enableSearch disabled).
		const minimalTools = createDefaultConfig();
		minimalTools.tools = { read: { mode: "compact" } };
		setConfig(minimalTools);
		await openConfigPage({
			ui: {
				async custom(factory) {
					const page = factory(
						{ requestRender() {} },
						{ fg: (_color, text) => text, bold: (text) => text },
						{},
						() => {},
					);
					assert.ok(!page.render(80).some((line) => line.includes("输入过滤")));
				},
				notify: (...args) => notifications.push(args),
			},
		});

		// Cover custom tool lookup and missing preset tool in presetOf when default matches preset.
		const missingTool = createDefaultConfig();
		delete missingTool.tools.read;
		setConfig(missingTool);
		await openConfigPage({
			ui: {
				async custom(factory) {
					factory({ requestRender() {} }, { fg: (_color, text) => text, bold: (text) => text }, {}, () => {});
				},
				notify: (...args) => notifications.push(args),
			},
		});

		const customTool = createDefaultConfig();
		customTool.tools.extraTool = {};
		setConfig(customTool);
		await openConfigPage({
			ui: {
				async custom(factory) {
					factory({ requestRender() {} }, { fg: (_color, text) => text, bold: (text) => text }, {}, () => {});
				},
				notify: (...args) => notifications.push(args),
			},
		});

		// Cover non-Error throw from ui.custom().
		await openConfigPage({
			ui: {
				async custom() {
					throw "custom-string-boom";
				},
				notify: (...args) => notifications.push(args),
			},
		});
		assert.ok(notifications.at(-1)[0].includes("custom-string-boom"));
	} finally {
		setConfig(previousConfig);
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});
