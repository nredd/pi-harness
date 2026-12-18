import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import { createDefaultConfig, getConfig, getConfigPath, setConfig, type UiLanguage } from "../src/config.ts";
import { type ConfigPageContext, openConfigPage } from "../src/config-page.ts";
import { mockTheme } from "./test-helpers.ts";

type InteractivePage = Component & { handleInput(data: string): void };

function makePageContext(
	onBuilt: (page: InteractivePage, done: () => void) => void,
	onNotify: (message: string, type?: string) => void = () => {},
): ConfigPageContext {
	const tui = { requestRender() {} };
	const custom = (async (factory: (...args: unknown[]) => InteractivePage) => {
		let closed = false;
		const done = () => {
			closed = true;
		};
		const page = factory(tui, mockTheme, {}, done);
		onBuilt(page, () => {
			assert.equal(closed, true);
		});
		return undefined;
	}) as unknown as ConfigPageContext["ui"]["custom"];
	return {
		ui: {
			custom,
			notify: onNotify,
		},
	};
}

test("config page renders in English by default and Enter cycles verbosity and language", async () => {
	const dir = makeOwnedTempDir("pi-compact-page-ui-").dir;
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	setConfig(createDefaultConfig());
	try {
		initTheme("dark");
		let component: InteractivePage | undefined;
		let assertClosed: (() => void) | undefined;

		await openConfigPage(
			makePageContext((page, checkClosed) => {
				component = page;
				assertClosed = checkClosed;
			}),
		);
		assert.ok(component);
		const lines = component.render(80);
		assert.ok(lines.some((line) => line.includes("pi-compact-tools · Settings")));
		assert.ok(lines.some((line) => line.includes("Language / 语言")));
		assert.ok(lines.some((line) => line.includes("Verbosity")));
		assert.ok(lines.some((line) => line.includes("Preset")));
		assert.ok(lines.some((line) => line.includes("Merge consecutive calls")));
		assert.ok(lines.some((line) => line.includes("Thinking display")));
		assert.ok(lines.some((line) => line.includes("Live thinking status")));
		assert.ok(!lines.some((line) => line.includes("to change")));
		assert.ok(!lines.some((line) => line.includes("config:")));
		assert.ok(!lines.some((line) => line.includes("unset")));
		assert.ok(lines.some((line) => line.includes("PgUp/PgDn") && line.includes("Enter/Space")));

		// Selected item starts at verbosity=medium; Enter cycles to high.
		component.handleInput("\r");
		let written = JSON.parse(readFileSync(getConfigPath(dir), "utf8")) as {
			verbosity: string;
			language: string;
		};
		assert.equal(written.verbosity, "high");
		assert.equal(written.language, "en");

		// Move up to Language and cycle English -> 中文.
		component.handleInput("\x1b[A");
		component.handleInput("\r");
		const zhLines = component.render(80);
		assert.ok(zhLines.some((line) => line.includes("pi-compact-tools · 配置")));
		assert.ok(zhLines.some((line) => line.includes("连续工具调用合并")));
		written = JSON.parse(readFileSync(getConfigPath(dir), "utf8")) as {
			verbosity: string;
			language: string;
		};
		assert.equal(written.language, "zh-CN");

		// Esc closes the page.
		component.handleInput("\x1b");
		assertClosed?.();
	} finally {
		setConfig(createDefaultConfig());
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test.each<UiLanguage>(["zh-CN", "en"])(
	"failed writes are visible in %s without changing the live config",
	async (language) => {
		const { dir, remove } = makeOwnedTempDir("compact-page-failure-");
		const previous = process.env.PI_CODING_AGENT_DIR;
		const path = join(dir, "not-a-directory");
		writeFileSync(path, "x");
		process.env.PI_CODING_AGENT_DIR = path;
		const config = createDefaultConfig();
		config.language = language;
		setConfig(config);
		const notifications: [string, string | undefined][] = [];
		try {
			initTheme("dark");
			let component: InteractivePage | undefined;
			await openConfigPage(
				makePageContext(
					(page) => {
						component = page;
					},
					(message, type) => {
						notifications.push([message, type]);
					},
				),
			);
			assert.ok(component);
			component.handleInput("\r");
			assert.equal(notifications.at(-1)?.[1], "error");
			assert.deepEqual(getConfig(), config);
			assert.ok(component.render(100).some((line) => line.includes(language === "en" ? "Not saved" : "未保存")));
		} finally {
			setConfig(createDefaultConfig());
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			remove();
		}
	},
);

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
		let component: InteractivePage | undefined;
		await openConfigPage(
			makePageContext((page) => {
				component = page;
			}),
		);
		assert.ok(component);
		// Filter to `edit` via search so Tool · edit is guaranteed visible in the 10-row viewport.
		for (const ch of "edit") component.handleInput(ch);
		const lines = component.render(80);
		const editLine = lines.find((line) => line.includes("Tool · edit"));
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
	config.language = "zh-CN";
	config.grouping.enabled = false;
	config.previewMaxChars = 128;
	config.default = { mode: "diff" };
	config.tools.read = { mode: "diff" };
	for (let i = 1; i <= 16; i++) config.tools[`custom${i}`] = { mode: "compact" };
	setConfig(config);

	const notifications: [string, string | undefined][] = [];
	try {
		initTheme("dark");
		let component: InteractivePage | undefined;
		const baseCtx = makePageContext(
			(page) => {
				component = page;
			},
			(message, type) => {
				notifications.push([message, type]);
			},
		);
		await openConfigPage({
			ui: baseCtx.ui,
			get sessionManager(): never {
				throw "non-error session failure";
			},
		});
		assert.ok(component);
		const initialLines = component.render(120);
		assert.ok(initialLines.some((line) => line.includes("输入即搜索")));
		assert.ok(initialLines.some((line) => line.includes("128")));

		// Move down from verbosity -> preset -> grouping and toggle on: triggers regroup and hits non-Error throw.
		component.handleInput("\x1b[B");
		component.handleInput("\x1b[B");
		component.handleInput("\r");
		assert.equal(notifications.at(-1)?.[1], "error");
		assert.ok(notifications.at(-1)?.[0].includes("non-error session failure"));

		// Move past thinkingMode and thinkingLiveStatus to default (currently diff -> normalized compact) and cycle to preview -> native: sets native hint.
		component.handleInput("\x1b[B");
		component.handleInput("\x1b[B");
		component.handleInput("\x1b[B");
		component.handleInput("\r");
		component.handleInput("\r");
		const afterNative = component.render(120);
		assert.ok(afterNative.some((line) => line.includes("native 只影响之后的新调用")));

		// Cover custom thinking settings and built-in tool override mismatch in presetOf.
		const customThinking = createDefaultConfig();
		customThinking.thinking = { mode: "compact", liveStatus: false };
		setConfig(customThinking);
		await openConfigPage(makePageContext(() => {}));
		customThinking.thinking = { mode: "native", liveStatus: true };
		setConfig(customThinking);
		await openConfigPage(makePageContext(() => {}));
		const toolOverride = createDefaultConfig();
		toolOverride.tools.read = { mode: "preview" };
		setConfig(toolOverride);
		await openConfigPage(makePageContext(() => {}));

		// Cover unset default in presetOf/currentValue on a page open.
		const unsetDefault = createDefaultConfig();
		unsetDefault.default = {};
		setConfig(unsetDefault);
		await openConfigPage(makePageContext(() => {}));

		// Cover custom tool lookup in presetOf when default matches preset.
		const customTool = createDefaultConfig();
		customTool.tools.extraTool = {};
		setConfig(customTool);
		await openConfigPage(makePageContext(() => {}));

		// Cover non-Error throw from ui.custom().
		await openConfigPage({
			ui: {
				custom: (async () => {
					throw "custom-string-boom";
				}) as unknown as ConfigPageContext["ui"]["custom"],
				notify(message: string, type?: string) {
					notifications.push([message, type]);
				},
			},
		});
		assert.ok(notifications.at(-1)?.[0].includes("custom-string-boom"));
	} finally {
		setConfig(previousConfig);
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});
