import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentToolResult,
	createBashToolDefinition,
	createEditToolDefinition,
	createGrepToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
	initTheme,
	type Theme,
	ToolExecutionComponent,
	type ToolRendererResolver,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	stripTerminalSequences,
	Text,
	type TUI,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { paintRows } from "@nredd/pi-test-lib/terminal";
import { beforeEach, test, vi } from "vitest";
import { createDefaultConfig, presetConfig, setConfig } from "../src/config.ts";
import { activeGroup, memberOf, resetGrouping } from "../src/grouping.ts";
import extension from "../src/index.ts";
import { compactToolsResolver } from "../src/render/compact.ts";
import type { ToolRenderContext } from "../src/render/context.ts";
import { stockTheme } from "./test-helpers.ts";

initTheme("dark", false);

function makeResolver() {
	let resolver: ToolRendererResolver | undefined;
	const calls: string[] = [];
	const target: Record<string, unknown> = {
		registerToolRenderer(fn: ToolRendererResolver) {
			calls.push("registerToolRenderer");
			resolver = fn;
		},
		registerTool() {
			calls.push("registerTool");
		},
		registerCommand(name: string) {
			calls.push(`registerCommand:${name}`);
		},
		events: { on() {}, emit() {} },
		getFlag() {
			return undefined;
		},
		getAllTools() {
			return [];
		},
		getAllCommands() {
			return [];
		},
	};
	const pi = new Proxy(target, {
		get(obj, prop) {
			return typeof prop === "string" && prop in obj ? obj[prop] : () => undefined;
		},
	}) as unknown as ExtensionAPI;
	extension(pi);
	assert.ok(resolver, "extension must register a tool renderer");
	return { resolver: compactToolsResolver, calls };
}

const { resolver, calls } = makeResolver();
const ui = { requestRender() {} } as unknown as TUI;
const cwd = process.cwd();

// The extension factory loads config.json (so /reload rebuilds with real densities).
// Render tests must not inherit whatever config this machine happens to have.
beforeEach(() => {
	setConfig(createDefaultConfig());
	resetGrouping();
});

interface ResultInput {
	content: { type: string; text?: string; data?: string; mimeType?: string }[];
	details?: unknown;
}

interface RenderOptions {
	base?: unknown;
	definition?: unknown;
	expanded?: boolean;
	error?: boolean;
	width?: number;
	argsComplete?: boolean;
	outputPad?: number;
}

function asRenderers(def: unknown): ToolRenderers | undefined {
	return def as ToolRenderers | undefined;
}

function resolveTool(toolName: string, factory: () => unknown): ToolRenderers | undefined {
	return resolver(toolName, () => asRenderers(factory()));
}

function callIdOf(component: ToolExecutionComponent): string {
	return (component as unknown as { toolCallId: string }).toolCallId;
}

function render(
	toolName: string,
	args: Record<string, unknown>,
	result: ResultInput | undefined,
	{ base, expanded = false, error = false, width = 78, argsComplete }: RenderOptions = {},
) {
	const definition = resolver(toolName, () => asRenderers(base));
	return renderWith(toolName, args, result, { definition, expanded, error, width, argsComplete });
}

function renderWith(
	toolName: string,
	args: Record<string, unknown>,
	result: ResultInput | undefined,
	{ definition, expanded = false, error = false, width = 78, argsComplete }: RenderOptions = {},
) {
	const component = createComponent(toolName, args, result, { definition, error, argsComplete });
	if (expanded) component.setExpanded(true);
	return component.render(width);
}

function createComponent(
	toolName: string,
	args: Record<string, unknown>,
	result: ResultInput | undefined,
	{ definition, error = false, argsComplete = Boolean(result), outputPad }: RenderOptions = {},
) {
	const component = new ToolExecutionComponent(
		toolName,
		`id-${toolName}-${Math.random()}`,
		args,
		{ outputPad },
		asRenderers(definition),
		ui,
		cwd,
	);
	if (argsComplete) component.setArgsComplete();
	if (result) {
		component.markExecutionStarted();
		component.updateResult({ ...result, isError: error }, false);
	}
	return component;
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trim());

test("render-only: never registers or replaces a tool", () => {
	assert.deepEqual(calls, ["registerToolRenderer", "registerCommand:compact-tools"]);
});

test("broken custom call and result renderers fall back to readable output", () => {
	const base = {
		renderCall() {
			throw new Error("call renderer failed");
		},
		renderResult() {
			throw new Error("result renderer failed");
		},
	};
	const definition = resolver("custom-tool", () => base);
	const lines = renderWith(
		"custom-tool",
		{ query: "example" },
		{ content: [{ type: "text", text: "useful output" }], details: {} },
		{ definition, expanded: true },
	);
	assert.ok(plain(lines).some((line) => line.includes("useful output")));
});

test("native tools preserve their custom renderer at medium verbosity unless registered or non-native", () => {
	const base: ToolRenderers = {
		renderCall: () => new Text("custom call", 0, 0),
		renderResult: () => new Text("custom result", 0, 0),
	};
	for (const name of [
		"SubagentWorkflow",
		"Agent",
		"plan_mode_question",
		"plan_mode_complete",
		"exit_plan_mode",
		"request_plan_review",
	]) {
		assert.equal(
			resolver(name, () => base),
			base,
			name,
		);
	}
	for (const name of ["codemode", "get_subagent_result", "steer_subagent", "stop_subagent"]) {
		assert.notEqual(
			resolver(name, () => base),
			base,
			name,
		);
	}
});

test("renderShell: self tools skip EmptyFallback when expanded result is empty", () => {
	const base: ToolRenderers = {
		renderShell: "self",
		renderCall: () => new Text("boxed call+result", 0, 0),
		renderResult: () => new Text("", 0, 0),
	};
	const definition = resolver("custom-self-shell", () => base);
	const lines = renderWith(
		"custom-self-shell",
		{ query: "example" },
		{ content: [{ type: "text", text: "should not duplicate" }], details: {} },
		{ definition, expanded: true },
	);
	assert.deepEqual(plain(lines), ["", "boxed call+result"]);
});

test("read collapses to one content row with range stats", () => {
	const lines = render(
		"read",
		{ path: "src/auth.ts", offset: 1, limit: 40 },
		{
			content: [{ type: "text", text: "src/auth.ts · lines 1-40 of 120\n  1|a1b|import x" }],
			details: {},
		},
		{ base: createReadToolDefinition(cwd) },
	);
	assert.equal(lines.length, 2, "host spacer + one compact row");
	assert.match(plain(lines)[1] ?? "", /^● Read src\/auth\.ts · 1-40\/120$/);
});

test("outputPad keeps the row padded on both sides without overflowing", () => {
	resetGrouping();
	const component = new ToolExecutionComponent(
		"read",
		`id-pad-${Math.random()}`,
		{ path: "src/a.ts", offset: 1, limit: 40 },
		{ outputPad: 1 },
		resolver("read", () => asRenderers(createReadToolDefinition(cwd))),
		ui,
		cwd,
	);
	component.setArgsComplete();
	component.updateResult(
		{
			content: [{ type: "text", text: "src/a.ts · lines 1-40 of 120" }],
			details: {},
			isError: false,
		},
		false,
	);
	const lines = component.render(40).map((line) => stripTerminalSequences(line));
	assert.equal(lines.length, 2);
	const row = lines[1] ?? "";
	assert.equal(visibleWidth(row), 40, "the content row fills the width");
	assert.equal(row.startsWith(" "), true, "left pad");
	assert.equal(row.endsWith(" "), true, "right pad");
});

test("read of an image shows the image count instead of an empty title", async () => {
	resetGrouping();
	const lines = render(
		"read",
		{ path: "shots/demo.png" },
		{
			content: [{ type: "image", data: "abc", mimeType: "image/png" }],
			details: {},
		},
		{ base: createReadToolDefinition(cwd) },
	);
	// Pi may append an image component when the terminal supports graphics.
	assert.ok(lines.length >= 2);
	assert.match(plain(lines)[1] ?? "", /^● Read shots\/demo\.png · 1 image$/);
});

test("an image read with Pi's caption and resize hints still counts images", () => {
	resetGrouping();
	// Shape of Pi 1.10's real image result: the note is text content next to the image.
	const lines = render(
		"read",
		{ path: "shots/demo.png" },
		{
			content: [
				{
					type: "text",
					text: [
						"Read image file [image/png]",
						"[Image: original 1600x900, displayed at 800x450. Multiply coordinates by 2.00 to map to original image.]",
					].join("\n"),
				},
				{ type: "image", data: "abc", mimeType: "image/png" },
			],
			details: {},
		},
		{ base: createReadToolDefinition(cwd) },
	);
	assert.match(plain(lines)[1] ?? "", /^● Read shots\/demo\.png · 1 image$/);
});

test("an empty file keeps a zero-line stat", () => {
	resetGrouping();
	const lines = render(
		"read",
		{ path: "empty.txt" },
		{
			content: [{ type: "text", text: "" }],
			details: {},
		},
		{ base: createReadToolDefinition(cwd) },
	);
	assert.match(plain(lines)[1] ?? "", /^● Read empty\.txt · 0 lines$/);
});

test("successful bash collapses to one status row", () => {
	const lines = render(
		"bash",
		{ command: "pnpm test" },
		{
			content: [{ type: "text", text: "Test run started\nall good" }],
		},
		{ base: createBashToolDefinition(cwd) },
	);
	assert.equal(lines.length, 2);
	assert.match(plain(lines)[1] ?? "", /^● Ran pnpm test · \d+ms$/);
});

test("running bash stays one status row", () => {
	const lines = render("bash", { command: "pnpm build" }, undefined, {
		base: createBashToolDefinition(cwd),
		argsComplete: true,
	});
	assert.equal(lines.length, 2);
	assert.match(plain(lines)[1] ?? "", /^○ Running pnpm build · \d+ms$/);
});

test("arguments still streaming show a placeholder instead of a half-written target", () => {
	resetGrouping();
	const lines = plain(render("read", { path: "src/au" }, undefined, { base: createReadToolDefinition(cwd) }));
	assert.deepEqual(lines, ["", "○ Reading…"]);
});

test("failed bash keeps the exit code and first error line", () => {
	const lines = render(
		"bash",
		{ command: "pnpm test" },
		{
			content: [{ type: "text", text: "FAIL src/auth.test.ts: AssertionError\nCommand exited with code 1" }],
		},
		{ base: createBashToolDefinition(cwd), error: true },
	);
	assert.equal(lines.length, 3);
	assert.match(plain(lines)[1] ?? "", /^✗ bash pnpm test · exit 1$/);
	assert.match(plain(lines)[2] ?? "", /^✗ FAIL src\/auth\.test\.ts/);
});

test("bash preview mode still shows the last output line", () => {
	const config = createDefaultConfig();
	config.tools.bash = { mode: "preview" };
	setConfig(config);
	try {
		const lines = render(
			"bash",
			{ command: "pnpm test" },
			{
				content: [{ type: "text", text: "Test run started\nall good" }],
			},
			{ base: createBashToolDefinition(cwd) },
		);
		assert.equal(lines.length, 3);
		assert.match(plain(lines)[1] ?? "", /^▸ bash pnpm test · ✓/);
		assert.match(plain(lines)[2] ?? "", /^all good$/);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("write preview strips bidi controls from raw file content", () => {
	const config = createDefaultConfig();
	config.tools.write = { mode: "preview" };
	setConfig(config);
	try {
		const lines = render(
			"write",
			{ path: "src/a.ts", content: "src/\u202Eevil.ts\nnext" },
			{
				content: [{ type: "text", text: "written" }],
			},
		);
		assert.equal(lines.length, 3);
		assert.doesNotMatch(lines.join("\n"), /\u202E/);
		assert.match(plain(lines)[2] ?? "", /^src\/evil\.ts$/);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("edit preview reads a sanitized details.diff", () => {
	const config = createDefaultConfig();
	config.tools.edit = { mode: "diff" };
	setConfig(config);
	try {
		const lines = render(
			"edit",
			{},
			{
				content: [{ type: "text", text: "edited" }],
				details: { diff: "\u202E-a\n+b" },
			},
		);
		assert.equal(lines.length, 4);
		assert.match(plain(lines)[2] ?? "", /^-a$/);
		assert.match(plain(lines)[3] ?? "", /^\+b$/);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("errors keep title plus first error line", () => {
	const lines = render(
		"read",
		{ path: "src/auth.ts" },
		{
			content: [{ type: "text", text: "ENOENT: no such file or directory" }],
		},
		{ base: createReadToolDefinition(cwd), error: true },
	);
	assert.equal(lines.length, 3);
	assert.match(plain(lines)[1] ?? "", /^✗ read src\/auth\.ts$/);
	assert.match(plain(lines)[2] ?? "", /^✗ ENOENT/);
});

test("image-only fallback has no extra blank lead row", async () => {
	resetGrouping();
	const definition = resolver("mcp/image", () => undefined);
	const component = createComponent(
		"mcp/image",
		{ query: "cat" },
		{
			content: [{ type: "image", data: "abc", mimeType: "image/png" }],
			details: {},
		},
		{ definition },
	);
	component.setShowImages(false);
	component.setExpanded(true);

	const lines = plain(component.render(40));
	const title = lines.findIndex((line) => line.startsWith("▾"));
	const image = lines.findIndex((line) => line.includes("[1 image]"));
	assert.equal(image - title, 1);
});

test("tool with no renderer never dumps JSON arguments", () => {
	const args = { query: "secret-token", nested: { huge: "x".repeat(200) } };
	const lines = render("mcp/remote_search", args, {
		content: [{ type: "text", text: '{"rows":[1,2,3]}' }],
	});
	assert.equal(lines.length, 2);
	assert.doesNotMatch(plain(lines).join("\n"), /x{200}/);
	assert.match(plain(lines)[1] ?? "", /^● Used mcp\/remote_search secret-token$/);
});

test("edit diff shows both removed and added lines", () => {
	const diff = "@@ -1,1 +1,1 @@\n-1 not-a-real-regex-content\n+1 edited-by-compact-tools-test";
	const lines = render(
		"edit",
		{ path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
		{
			content: [{ type: "text", text: "edited src/a.ts (+1 -1)" }],
			details: { diff, firstChangedLine: 1 },
		},
		{ base: createEditToolDefinition(cwd) },
	);
	assert.equal(lines.length, 4);
	assert.match(plain(lines)[1] ?? "", /^▸ edit src\/a\.ts · \+1 -1$/);
	assert.match(plain(lines)[2] ?? "", /^-1 not-a-real-regex-content$/);
	assert.match(plain(lines)[3] ?? "", /^\+1 edited-by-compact-tools-test$/);
});

test("edit diff only shows one side when the change is pure add or remove", () => {
	const added = plain(
		render(
			"edit",
			{ path: "src/a.ts" },
			{
				content: [{ type: "text", text: "edited src/a.ts (+1 -0)" }],
				details: { diff: "@@ -0,0 +1,1 @@\n+b" },
			},
			{ base: createEditToolDefinition(cwd) },
		),
	);
	assert.equal(added.length, 3);
	assert.match(added[2] ?? "", /^\+b$/);

	resetGrouping();
	const removed = plain(
		render(
			"edit",
			{ path: "src/a.ts" },
			{
				content: [{ type: "text", text: "edited src/a.ts (+0 -1)" }],
				details: { diff: "@@ -1,1 +0,0 @@\n-a" },
			},
			{ base: createEditToolDefinition(cwd) },
		),
	);
	assert.equal(removed.length, 3);
	assert.match(removed[2] ?? "", /^-a$/);
});

test("edit diff stays inside the first changed block", () => {
	const diff = "@@ -1,1 +1,1 @@\n-a\n+b\n@@ -10,1 +10,1 @@\n-c\n+d";
	const lines = plain(
		render(
			"edit",
			{ path: "src/a.ts" },
			{
				content: [{ type: "text", text: "edited src/a.ts (+2 -2)" }],
				details: { diff },
			},
			{ base: createEditToolDefinition(cwd) },
		),
	);
	assert.equal(lines.length, 4);
	assert.match(lines[2] ?? "", /^-a$/);
	assert.match(lines[3] ?? "", /^\+b$/);
	assert.ok(!lines.some((line) => line === "-c" || line === "+d"));
});

test("edit preview mode keeps a single diff line", () => {
	const config = createDefaultConfig();
	config.tools.edit = { mode: "preview" };
	setConfig(config);
	try {
		const lines = plain(
			render(
				"edit",
				{ path: "src/a.ts" },
				{
					content: [{ type: "text", text: "edited src/a.ts (+1 -1)" }],
					details: { diff: "@@ -1,1 +1,1 @@\n-a\n+b" },
				},
				{ base: createEditToolDefinition(cwd) },
			),
		);
		assert.equal(lines.length, 3);
		assert.match(lines[2] ?? "", /^\+b$/);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("expanded edit strips reverse video even without self shell", () => {
	const base = {
		renderCall() {
			return { render: () => ["\x1b[31m-1 \x1b[7mold\x1b[27m\x1b[39m"], invalidate() {} };
		},
		renderResult() {
			return { render: () => [], invalidate() {} };
		},
	};
	const component = createComponent(
		"edit",
		{ path: "src/a.ts" },
		{
			content: [{ type: "text", text: "edited src/a.ts" }],
		},
		{ definition: resolver("edit", () => base) },
	);
	component.setExpanded(true);
	const lines = component.render(78);
	assert.ok(lines.some((line) => line.includes("\x1b[1mold\x1b[22m")));
	assert.ok(!lines.some((line) => line.includes("\x1b[7m")));
});

test("expanded native edit stays pixel-identical to native Pi", () => {
	resetGrouping();
	const definition = createEditToolDefinition(cwd);
	const args = { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] };
	const result = {
		content: [{ type: "text", text: "edited src/a.ts (+1 -1)" }],
		details: { diff: "@@ -1,1 +1,1 @@\n-a\n+b", firstChangedLine: 1 },
	};
	const nativeLines = renderWith("edit", args, result, { definition, expanded: true });
	const compactLines = render("edit", args, result, { base: definition, expanded: true });
	assert.deepEqual(compactLines, nativeLines);
});

test("expanded edit shows the result text when the host renderer draws an empty block", () => {
	const base = {
		renderCall() {
			return { render: () => ["▸ edit demo.md"], invalidate() {} };
		},
		renderResult() {
			return { render: () => [], invalidate() {} };
		},
	};
	const component = createComponent(
		"edit",
		{ path: "demo.md", edits: [{ from: "0hr", text: "beta" }] },
		{
			content: [{ type: "text", text: "edited demo.md (-1 +1)\n- 0hr|alpha\n+ p0x|beta" }],
			details: { path: "demo.md", added: 1, removed: 1, publication: "PUBLISHED" },
		},
		{ definition: resolver("edit", () => base) },
	);
	component.setExpanded(true);
	const body = plain(component.render(78)).join("\n");
	assert.match(body, /edited demo\.md \(-1 \+1\)/);
	assert.match(body, /0hr\|alpha/);
	assert.match(body, /p0x\|beta/);
});

test("expanded edit shows a single-line foreign result instead of an empty block", () => {
	const base = {
		renderCall() {
			return { render: () => ["▸ edit demo.md"], invalidate() {} };
		},
		renderResult() {
			return { render: () => [], invalidate() {} };
		},
	};
	const component = createComponent(
		"edit",
		{ path: "demo.md", undo: true },
		{
			content: [{ type: "text", text: "undone demo.md" }],
			details: { path: "demo.md", publication: "PUBLISHED" },
		},
		{ definition: resolver("edit", () => base) },
	);
	component.setExpanded(true);
	assert.match(plain(component.render(78)).join("\n"), /undone demo\.md/);
});

test("fallback text stays inside 40 columns", () => {
	const base = {
		renderCall() {
			return { render: () => ["▸ edit demo.md"], invalidate() {} };
		},
		renderResult() {
			return { render: () => [], invalidate() {} };
		},
	};
	const component = createComponent(
		"edit",
		{ path: "demo.md" },
		{
			content: [
				{
					type: "text",
					text: `edited demo.md\n- 0hr│${"长".repeat(40)}\n+ p0x│${"字".repeat(40)}`,
				},
			],
			details: {},
		},
		{ definition: resolver("edit", () => base) },
	);
	component.setExpanded(true);
	for (const line of component.render(40)) {
		assert.ok(visibleWidth(stripTerminalSequences(line)) <= 40, `overflow: ${JSON.stringify(line)}`);
	}
});

test("host result renderer keeps its own component across repaints", () => {
	const seen: unknown[] = [];
	const host = { render: () => [""], invalidate() {}, setText() {} };
	const base: ToolRenderers = {
		renderCall() {
			return { render: () => ["▸ edit demo.md"], invalidate() {} };
		},
		renderResult(_result, _options, _theme, context) {
			seen.push(context.lastComponent);
			return host;
		},
	};
	const component = createComponent(
		"edit",
		{ path: "demo.md", edits: [{ from: "0hr", text: "beta" }] },
		{
			content: [{ type: "text", text: "edited demo.md (-1 +1)\n- 0hr|alpha\n+ p0x|beta" }],
			details: { path: "demo.md", added: 1, removed: 1 },
		},
		{ definition: resolver("edit", () => base) },
	);
	component.setExpanded(true);
	component.invalidate();
	const lines = component.render(78);
	assert.ok(seen.length >= 2, "the result renderer runs on every repaint");
	assert.equal(seen[0], undefined, "first paint has no previous component");
	assert.ok(
		seen.slice(1).every((previous) => previous === host),
		"repaints hand back the host component, not the guard",
	);
	assert.match(plain(lines).join("\n"), /0hr\|alpha/);
});

test("quiet preset collapses bash and edit to one content line", () => {
	setConfig(presetConfig("quiet"));
	try {
		const bash = plain(
			render(
				"bash",
				{ command: "pnpm test" },
				{
					content: [{ type: "text", text: "Test run started\nall good" }],
				},
				{ base: createBashToolDefinition(cwd) },
			),
		);
		assert.equal(bash.length, 2);
		assert.match(bash[1] ?? "", /^● Ran pnpm test/);

		resetGrouping();
		const edit = plain(
			render(
				"edit",
				{ path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
				{
					content: [{ type: "text", text: "edited src/a.ts (+1 -1)" }],
					details: { diff: "@@ -1,1 +1,1 @@\n-a\n+b", firstChangedLine: 1 },
				},
				{ base: createEditToolDefinition(cwd) },
			),
		);
		assert.equal(edit.length, 2);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("group off renders consecutive reads as independent rows", async () => {
	const config = createDefaultConfig();
	config.grouping.enabled = false;
	setConfig(config);
	resetGrouping();
	try {
		const definition = resolveTool("read", () => createReadToolDefinition(cwd));
		const a = createComponent(
			"read",
			{ path: "src/a.ts", offset: 1, limit: 40 },
			{
				content: [{ type: "text", text: "src/a.ts · lines 1-1 of 1\n  1|a1b|a" }],
				details: {},
			},
			{ definition },
		);
		const b = createComponent(
			"read",
			{ path: "src/b.ts", offset: 1, limit: 40 },
			{
				content: [{ type: "text", text: "src/b.ts · lines 1-1 of 1\n  1|k3f|b" }],
				details: {},
			},
			{ definition },
		);
		await tick();
		const first = plain(a.render(78));
		const second = plain(b.render(78));
		assert.match(first[1] ?? "", /^● Read src\/a\.ts/);
		assert.match(second[1] ?? "", /^● Read src\/b\.ts/);
		assert.equal(second.length, 2);
	} finally {
		setConfig(createDefaultConfig());
		resetGrouping();
	}
});

test("verbose preset gives read a preview line", () => {
	setConfig(presetConfig("verbose"));
	try {
		const lines = plain(
			render(
				"read",
				{ path: "src/auth.ts", offset: 1, limit: 40 },
				{
					content: [{ type: "text", text: "src/auth.ts · lines 1-1 of 1\n  1|a1b|import x" }],
					details: {},
				},
				{ base: createReadToolDefinition(cwd) },
			),
		);
		assert.equal(lines.length, 3);
		assert.match(lines[2] ?? "", /1\|a1b\|import x/);
	} finally {
		setConfig(createDefaultConfig());
		resetGrouping();
	}
});

test("native mode hands the tool back to its base renderer", () => {
	const config = createDefaultConfig();
	config.tools.read = { mode: "native" };
	setConfig(config);
	try {
		const base = createReadToolDefinition(cwd);
		assert.equal(
			resolveTool("read", () => base),
			asRenderers(base),
		);
		assert.equal(
			resolver("SubagentWorkflow", () => undefined),
			undefined,
		);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("expanded read keeps native content without vertical tint padding", () => {
	resetGrouping();
	const args = { path: "src/auth.ts", offset: 1, limit: 40 };
	const result = {
		content: [{ type: "text", text: "src/auth.ts · lines 1-40 of 120\n  1|a1b|import x\n  2|k3f|export y" }],
		details: {},
	};
	const base = createReadToolDefinition(cwd);
	const compact = plain(render("read", args, result, { base, expanded: true }));
	const native = plain(renderWith("read", args, result, { definition: base, expanded: true }));
	assert.deepEqual(
		compact,
		native.filter((_, index) => index !== 1 && index !== native.length - 1),
	);
});

test("40 columns never overflow", () => {
	const lines = render(
		"mcp/remote_search",
		{ query: "a".repeat(100) },
		{
			content: [{ type: "text", text: "x".repeat(200) }],
		},
		{ width: 40 },
	);
	for (const line of lines) {
		assert.ok(visibleWidth(stripTerminalSequences(line)) <= 40, `overflow: ${JSON.stringify(line)}`);
	}

	const edit = render(
		"edit",
		{ path: "src/a.ts" },
		{
			content: [{ type: "text", text: "edited src/a.ts (+1 -1)" }],
			details: { diff: `@@ -1,1 +1,1 @@\n-1 ${"x".repeat(100)}\n+1 ${"y".repeat(100)}` },
		},
		{ base: createEditToolDefinition(cwd), width: 40 },
	);
	for (const line of edit) {
		assert.ok(visibleWidth(stripTerminalSequences(line)) <= 40, `overflow: ${JSON.stringify(line)}`);
	}
});

test("consecutive reads collapse into a group card and expand all members", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const a = createComponent(
		"read",
		{ path: "src/a.ts", offset: 1, limit: 40 },
		{
			content: [{ type: "text", text: "src/a.ts · lines 1-40 of 120\n  1|a1b|a" }],
			details: {},
		},
		{ definition },
	);
	const b = createComponent(
		"read",
		{ path: "src/b.ts", offset: 1, limit: 40 },
		{
			content: [{ type: "text", text: "src/b.ts · lines 1-40 of 42\n  1|k3f|b" }],
			details: {},
		},
		{ definition },
	);
	await tick();

	const collapsed = plain(a.render(78));
	assert.equal(collapsed.length, 2);
	assert.match(collapsed[1] ?? "", /^● Read 2 files \(/);
	assert.equal(b.render(78).length, 0, "hidden member must render zero rows");

	a.setExpanded(true);
	const expanded = plain(a.render(78));
	assert.equal(expanded[1], "▾ Read 2 files (src/a.ts, +1)");
	assert.ok(expanded.some((line) => /^✓ read src\/a\.ts/.test(line)));
	assert.ok(expanded.some((line) => /^✓ read src\/b\.ts/.test(line)));
	assert.ok(expanded.some((line) => line.includes("src/a.ts · lines 1-40 of 120")));
});

test("an expanded group member shows text when the host renders an empty block", async () => {
	resetGrouping();
	const config = createDefaultConfig();
	config.grouping.kinds = ["edit"];
	setConfig(config);
	try {
		const base = {
			renderCall() {
				return { render: () => ["edit demo.md"], invalidate() {} };
			},
			renderResult() {
				return { render: () => [], invalidate() {} };
			},
		};
		const definition = resolver("edit", () => base);
		const result = (name: string): ResultInput => ({
			content: [{ type: "text", text: `edited ${name} (-1 +1)\n- 0hr|alpha\n+ p0x|beta` }],
			details: { path: name, added: 1, removed: 1 },
		});
		const a = createComponent(
			"edit",
			{ path: "demo1.md", edits: [{ from: "0hr", text: "beta" }] },
			result("demo1.md"),
			{ definition },
		);
		createComponent("edit", { path: "demo2.md", edits: [{ from: "0hr", text: "beta" }] }, result("demo2.md"), {
			definition,
		});
		await tick();

		a.setExpanded(true);
		const expanded = plain(a.render(78));
		assert.match(expanded[1] ?? "", /^▾ Edited 2 files \(/, "the two edits form a group");
		assert.ok(
			expanded.some((line) => line.includes("0hr|alpha")),
			"member body falls back to the receipt",
		);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("an expanded grouped edit draws the diff kept in details", async () => {
	resetGrouping();
	const config = createDefaultConfig();
	config.grouping.kinds = ["edit"];
	setConfig(config);
	try {
		const definition = resolveTool("edit", () => createEditToolDefinition(cwd));
		const result = (name: string): ResultInput => ({
			content: [{ type: "text", text: `edited ${name} (+1 -1)` }],
			details: { diff: "@@ -1,1 +1,1 @@\n-a\n+b", firstChangedLine: 1 },
		});
		const a = createComponent(
			"edit",
			{ path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
			result("src/a.ts"),
			{ definition },
		);
		createComponent("edit", { path: "src/b.ts", edits: [{ oldText: "a", newText: "b" }] }, result("src/b.ts"), {
			definition,
		});
		await tick();

		a.setExpanded(true);
		const body = plain(a.render(78)).join("\n");
		assert.match(body, /^▾ Edited 2 files \(/m, "the two edits form a group");
		assert.match(body, /@@ -1,1 \+1,1 @@/, "the member body shows the diff payload");
		assert.match(body, /^\+b$/m);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("a grouped edit body clips its diff and counts the hidden rows", async () => {
	resetGrouping();
	const config = createDefaultConfig();
	config.grouping.kinds = ["edit"];
	setConfig(config);
	try {
		const base = {
			renderCall() {
				return { render: () => ["edit demo.md"], invalidate() {} };
			},
			renderResult() {
				return { render: () => [], invalidate() {} };
			},
		};
		const definition = resolver("edit", () => base);
		const diff = ["@@ -1,40 +1,40 @@", ...Array.from({ length: 40 }, (_, index) => `-old${index}`)].join("\n");
		const result = (name: string): ResultInput => ({
			content: [{ type: "text", text: `edited ${name}` }],
			details: { path: name, diff },
		});
		const a = createComponent("edit", { path: "demo1.md" }, result("demo1.md"), { definition });
		createComponent("edit", { path: "demo2.md" }, result("demo2.md"), { definition });
		await tick();

		a.setExpanded(true);
		const expanded = plain(a.render(78)).join("\n");
		assert.match(expanded, /… 37 more lines · click to expand/, "41 diff rows: 4 visible plus 37 hidden");
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("group card paints its title rows to the full width", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const a = createComponent(
		"read",
		{ path: "src/a.ts" },
		{
			content: [{ type: "text", text: "src/a.ts · lines 1-1 of 1\n1|a" }],
			details: {},
		},
		{ definition },
	);
	createComponent(
		"read",
		{ path: "src/b.ts" },
		{
			content: [{ type: "text", text: "src/b.ts · lines 1-1 of 1\n1|b" }],
			details: {},
		},
		{ definition },
	);
	await tick();

	const collapsed = a.render(78);
	assert.equal(visibleWidth(stripTerminalSequences(collapsed[1] ?? "")), 78);

	a.setExpanded(true);
	const expanded = a.render(78);
	const titleRows = expanded.filter((line) => {
		const text = stripTerminalSequences(line).trim();
		return text.startsWith("▾") || text.startsWith("✓ read");
	});
	assert.ok(titleRows.length >= 2);
	for (const line of titleRows) {
		assert.equal(visibleWidth(stripTerminalSequences(line)), 78);
	}
});

test("group duration uses the shared minute formatting", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const a = createComponent(
		"read",
		{ path: "src/a.ts" },
		{
			content: [{ type: "text", text: "src/a.ts · lines 1-1 of 1\n1|a" }],
			details: {},
		},
		{ definition },
	);
	createComponent(
		"read",
		{ path: "src/b.ts" },
		{
			content: [{ type: "text", text: "src/b.ts · lines 1-1 of 1\n1|b" }],
			details: {},
		},
		{ definition },
	);
	await tick();

	const group = memberOf(callIdOf(a))?.group;
	assert.ok(group);
	group.closed = true;
	const [head, last] = group.members;
	assert.ok(head && last);
	last.finishedAt = head.startedAt + 119_600;

	const line = plain(a.render(78))[1];
	assert.match(line ?? "", /· 2m 0s$/);
	assert.doesNotMatch(line ?? "", /60s/);
});

test("an already-painted first read upgrades to the five-call group", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const result = {
		content: [{ type: "text", text: "probe.txt · 8 lines\nabc|L1" }],
		details: { lines: 8 },
	};

	const first = createComponent("read", { path: "probe.txt" }, result, { definition });
	assert.match(plain(first.render(78))[1] ?? "", /^● Read probe\.txt · 8 lines$/, "first row starts standalone");

	const rest: ToolExecutionComponent[] = [];
	for (let index = 0; index < 4; index++) {
		rest.push(createComponent("read", { path: "probe.txt" }, result, { definition }));
	}
	await tick();

	assert.match(plain(first.render(78))[1] ?? "", /^● Read 5 files \(/);
	for (const member of rest) assert.equal(member.render(78).length, 0);
});

test("a failed call detaches from its group and an expanded card keeps its spacer transparent", async () => {
	resetGrouping();
	const read = createComponent(
		"read",
		{ path: "src/a.ts" },
		{
			content: [{ type: "text", text: "src/a.ts · lines 1-1 of 1" }],
			details: {},
		},
		{ definition: resolver("read", () => asRenderers(createReadToolDefinition(cwd))) },
	);
	const failed = createComponent(
		"grep",
		{ pattern: "foo" },
		{
			content: [{ type: "text", text: "E_REGEX: invalid pattern" }],
			details: {},
		},
		{ definition: resolver("grep", () => asRenderers(createGrepToolDefinition(cwd))), error: true },
	);
	await tick();

	// Errored grep detaches so the error is surfaced standalone.
	const readLines = plain(read.render(78));
	const failedLines = plain(failed.render(78));
	assert.ok(!failed.render(78)[1]?.includes("\x1b[48;"), "a failure has no background block");
	assert.match(readLines[1] ?? "", /^● Read src\/a\.ts/);
	assert.match(failedLines[1] ?? "", /^✗ grep "foo"/);
	assert.match(failedLines[2] ?? "", /^✗ E_REGEX/);

	// A failure never stays in a run. A card built by hand still paints one without tinting its spacer.
	const { GroupCard } = await import("../src/render/group.ts");
	const cardTheme = {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
	const okMember = memberOf(callIdOf(read));
	const errMember = memberOf(callIdOf(failed));
	assert.ok(okMember && errMember);
	okMember.detached = false;
	errMember.detached = false;
	const syntheticGroup = { id: 77, members: [okMember, errMember], closed: true };
	const expandedCard = new GroupCard(syntheticGroup, cardTheme, true, 0, () => {});
	const bottom = expandedCard.render(78).at(-1);
	assert.ok(bottom && !bottom.includes("\x1b["), `bottom spacer must be transparent: ${JSON.stringify(bottom)}`);
});

test("one muted line grows from a single call to the current work and settles in place", async () => {
	resetGrouping();
	const read = resolveTool("read", () => createReadToolDefinition(cwd));
	const shell = resolveTool("bash", () => createBashToolDefinition(cwd));
	const first = createComponent("read", { path: "notes.md" }, undefined, { definition: read, outputPad: 0 });
	const activity = () => {
		const rows = first.render(80);
		assert.equal(rows.length, 2);
		const line = rows[1] ?? "";
		assert.ok(!line.includes("\x1b[48;"), "no background block");
		assert.ok(line.includes("\x1b[38;"), "muted foregrounds");
		assert.equal(visibleWidth(line), 80);
		return stripTerminalSequences(line).trimEnd();
	};
	assert.equal(activity(), "  ○ Reading…");
	first.setArgsComplete();
	first.markExecutionStarted();
	assert.equal(activity(), "  ○ Reading notes.md");
	first.updateResult({ content: [{ type: "text", text: "one line" }], details: {}, isError: false }, false);
	assert.equal(activity(), "  ● Read notes.md · 1 line");

	const second = createComponent("bash", { command: "echo unfinished" }, undefined, { definition: shell });
	await tick();
	assert.equal(activity(), "  ○ 2 calls · Running…");
	second.updateArgs({ command: "npm test" });
	second.setArgsComplete();
	second.markExecutionStarted();
	await tick();
	assert.equal(activity(), "  ○ 2 calls · Running npm test");
	// A queued call must not displace the one that is executing.
	const third = createComponent("read", { path: "other.md" }, undefined, { definition: read });
	await tick();
	assert.equal(activity(), "  ○ 3 calls · Running npm test");
	second.updateResult({ content: [{ type: "text", text: "ok" }], details: {}, isError: false }, false);
	await tick();
	assert.equal(activity(), "  ○ 3 calls · Reading…");
	third.setArgsComplete();
	third.markExecutionStarted();
	assert.equal(activity(), "  ○ 3 calls · Reading other.md");
	third.updateResult({ content: [{ type: "text", text: "one line" }], details: {}, isError: false }, false);
	await tick();
	assert.equal(activity(), "  ● Read 2 files (notes.md, +1) · Ran npm test");
	assert.equal(stripTerminalSequences(first.render(20)[1] ?? "").trimEnd(), "● Read 2 files");
	assert.deepEqual(second.render(80), []);
	assert.deepEqual(third.render(80), []);

	first.setExpanded(true);
	assert.ok(first.render(80)[1]?.includes("\x1b[48;"), "ctrl+o keeps the tinted card");
	assert.ok(plain(first.render(80)).some((line) => line.includes("other.md")));
	first.setExpanded(false);
	assert.match(activity(), /^ {2}● Read 2 files/);
});

test("only a collapsed compact call drops its block", () => {
	const read = resolveTool("read", () => createReadToolDefinition(cwd));
	const ok = { content: [{ type: "text", text: "one line" }], details: {} };
	const tinted = (lines: readonly string[]) => lines.slice(1).map((line) => line.includes("\x1b[48;"));
	const texts = (lines: readonly string[]) => lines.slice(1).map((line) => stripTerminalSequences(line).trimEnd());

	const quiet = renderWith("read", { path: "a.ts" }, ok, { definition: read });
	assert.deepEqual(texts(quiet), ["   ● Read a.ts · 1 line"]);
	assert.deepEqual(tinted(quiet), [false]);
	resetGrouping();
	assert.deepEqual(texts(renderWith("read", { path: "a.ts" }, ok, { definition: read, width: 30 })), [" ● Read a.ts"]);

	resetGrouping();
	const failed = renderWith("read", { path: "a.ts" }, ok, { definition: read, error: true });
	assert.deepEqual(texts(failed), ["   ✗ read a.ts", "     ✗ one line"]);
	assert.deepEqual(tinted(failed), [false, false]);
	resetGrouping();
	const narrow = renderWith("read", { path: "a.ts" }, ok, { definition: read, error: true, width: 30 });
	assert.deepEqual(texts(narrow), [" ✗ read a.ts", "   ✗ one line"]);

	resetGrouping();
	assert.ok(tinted(renderWith("read", { path: "a.ts" }, ok, { definition: read, expanded: true })).every(Boolean));

	resetGrouping();
	const config = createDefaultConfig();
	config.tools.read = { mode: "preview" };
	setConfig(config);
	const preview = renderWith("read", { path: "a.ts" }, ok, { definition: resolveTool("read", () => undefined) });
	assert.deepEqual(texts(preview), [" ▸ read a.ts · 1 line", "   one line"]);
	assert.deepEqual(tinted(preview), [true, true]);
});

test("a collapsed failed call has no background through its clipped rows, and reads without color", async () => {
	const path = `src/${"directory/".repeat(20)}file.ts`;
	const output = { content: [{ type: "text", text: "word ".repeat(60) }], details: {} };
	const read = resolveTool("read", () => createReadToolDefinition(cwd));
	for (const theme of ["dark", "light"] as const) {
		initTheme(theme, false);
		for (const width of [40, 80, 140]) {
			resetGrouping();
			const options = { definition: read, error: true, width };
			const rows = renderWith("read", { path }, output, options).slice(1);
			const [title = "", preview = ""] = rows.map((row) => stripTerminalSequences(row));
			assert.match(title, /^ {3}✗ read .*… *$/, `${theme} ${width}`);
			assert.match(preview, /^ {5}✗ word .*… *$/, `${theme} ${width}`);
			for (const cells of await backgrounds(rows, width)) {
				assert.deepEqual(
					cells,
					cells.map(() => undefined),
					`${theme} ${width}`,
				);
			}
		}
	}
	initTheme("dark", false);
});

test("the indent of a failed row does not cost it its stats", () => {
	const bash = resolveTool("bash", () => createBashToolDefinition(cwd));
	const output = { content: [{ type: "text", text: "boom\n\nCommand exited with code 1" }], details: {} };
	for (const width of [52, 53]) {
		resetGrouping();
		const rows = renderWith("bash", { command: "false" }, output, { definition: bash, error: true, width });
		assert.match(stripTerminalSequences(rows[1] ?? ""), /^ {3}✗ bash false · exit 1/, `${width}`);
	}
});

test("a collapsed failed edit or preview row has no background either, whatever its density", async () => {
	const output = { content: [{ type: "text", text: "Could not find the exact text in a.ts." }], details: {} };
	const args = { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] };
	const preview = createDefaultConfig();
	preview.tools.read = { mode: "preview" };
	for (const theme of ["dark", "light"] as const) {
		initTheme(theme, false);
		for (const width of [40, 80, 140]) {
			for (const [name, config, definition] of [
				["edit", createDefaultConfig(), createEditToolDefinition(cwd)],
				["read", preview, createReadToolDefinition(cwd)],
			] as const) {
				setConfig(config);
				resetGrouping();
				const options = { definition: resolveTool(name, () => definition), error: true, width };
				const rows = renderWith(name, args, output, options).slice(1);
				const label = `${name} ${theme} ${width}`;
				assert.equal(rows.length, 2, label);
				assert.match(stripTerminalSequences(rows[0] ?? ""), new RegExp(`^ {3}✗ ${name} a\\.ts`), label);
				assert.match(stripTerminalSequences(rows[1] ?? ""), /^ {5}✗ Could not find/, label);
				for (const cells of await backgrounds(rows, width)) {
					assert.deepEqual(
						cells,
						cells.map(() => undefined),
						label,
					);
				}
			}
		}
	}
	initTheme("dark", false);
});

test("an edit that fails after showing its pending diff leaves neither the block nor the diff", async () => {
	const scratch = makeOwnedTempDir("compact-edit-");
	try {
		const path = join(scratch.dir, "a.ts");
		writeFileSync(path, "const alpha = 1;\n");
		const edit = resolveTool("edit", () => createEditToolDefinition(scratch.dir));
		const args = { path, edits: [{ oldText: "alpha = 1", newText: "beta = 2" }] };
		const component = createComponent("edit", args, undefined, { definition: edit, argsComplete: true });
		const rows = () => component.render(140);
		await vi.waitFor(() => assert.match(plain(rows()).join("\n"), /\+1 const beta = 2;/));
		const pending = await backgrounds(rows().slice(1), 140);
		assert.ok(pending.every((cells) => cells.every((cell) => cell !== undefined)));

		component.markExecutionStarted();
		component.updateResult(
			{ content: [{ type: "text", text: "EACCES: permission denied" }], details: undefined, isError: true },
			false,
		);
		// The very next frame, and the one after the preview's own repaint has had its turn.
		for (const frame of ["first", "settled"]) {
			const failed = rows().slice(1);
			assert.deepEqual(
				failed.map((row) => stripTerminalSequences(row).trimEnd().replace(path, "a.ts")),
				["   ✗ edit a.ts", "     ✗ EACCES: permission denied"],
				frame,
			);
			for (const cells of await backgrounds(failed, 140)) {
				assert.deepEqual(
					cells,
					cells.map(() => undefined),
					frame,
				);
			}
			await tick();
		}
	} finally {
		scratch.remove();
	}
});

/** The background of every column of each row, as a terminal paints it. */
async function backgrounds(lines: readonly string[], width: number) {
	return (await paintRows(lines, width)).map((cells) => cells.map((cell) => cell.background));
}

/** Every row fills `width` and carries one background on every column. */
async function assertShaded(lines: readonly string[], width: number) {
	assert.deepEqual(
		lines.map(visibleWidth),
		lines.map(() => width),
	);
	for (const row of await backgrounds(lines, width)) {
		assert.notEqual(row[0], undefined);
		assert.deepEqual(
			row,
			row.map(() => row[0]),
		);
	}
}

test("a row that keeps its block is shaded through a clipped ellipsis and the right edge", async () => {
	const path = `src/${"directory/".repeat(10)}file.ts`;
	const output = { content: [{ type: "text", text: "word ".repeat(40) }], details: {} };
	const read = resolveTool("read", () => createReadToolDefinition(cwd));
	const clipped = (lines: readonly string[]) => lines.filter((line) => stripTerminalSequences(line).includes("…"));
	const check = async (lines: readonly string[], rows: number) => {
		assert.equal(lines.length, rows);
		await assertShaded(lines, 44);
	};

	// An expanded row whose title is ours, then one drawn by the stock renderer, below Pi's transparent spacer.
	resetGrouping();
	const plainTool = resolver("mcp/search", () => undefined);
	await check(
		clipped(renderWith("mcp/search", { query: path }, output, { definition: plainTool, expanded: true, width: 44 })),
		1,
	);
	resetGrouping();
	const native = renderWith("read", { path }, output, { definition: read, expanded: true, width: 44 });
	await check(native.slice(1), native.length - 1);

	// The `preview` and `diff` densities keep their block while collapsed.
	resetGrouping();
	const config = createDefaultConfig();
	config.tools.read = { mode: "preview" };
	config.tools.edit = { mode: "diff" };
	setConfig(config);
	await check(
		clipped(renderWith("read", { path }, output, { definition: resolveTool("read", () => undefined), width: 44 })),
		2,
	);
	resetGrouping();
	const diff = { content: [{ type: "text", text: "edited" }], details: { diff: `-${path}\n+${path}.new` } };
	// Below 50 columns a preview is the title and one line.
	await check(clipped(render("edit", { path }, diff, { width: 44 })), 2);

	// An expanded group card: its title and every member row.
	setConfig(createDefaultConfig());
	resetGrouping();
	const head = createComponent("read", { path }, output, { definition: read });
	createComponent("read", { path: `${path}.bak` }, output, { definition: read });
	await tick();
	head.setExpanded(true);
	const card = head.render(44);
	assert.ok(clipped(card).some((line) => stripTerminalSequences(line).includes("✓ read")));
	// Pi's spacer above the card stays transparent; the expanded GroupCard has no trailing blank row.
	await check(card.slice(1), card.length - 1);

	// An export snapshot draws the result row once, outside the live transcript.
	const theme = stockTheme();
	const context = (isPartial: boolean, state: object) =>
		({
			cwd,
			args: { path },
			toolCallId: "export-clipped",
			invalidate: () => {},
			lastComponent: undefined,
			state,
			executionStarted: true,
			argsComplete: true,
			isPartial,
			expanded: false,
			isError: !isPartial,
			outputPad: 1,
		}) as never;
	const state = {};
	assert.ok(read?.renderCall && read.renderResult);
	read.renderCall({ path } as never, theme, context(true, state)).render(44);
	const snapshot = read.renderResult(
		output as never,
		{ expanded: false, isPartial: false },
		theme,
		context(false, state),
	);
	await check(clipped(snapshot.render(44)), 1);
});

test("a line a host renderer clips inside an expanded row is shaded as stock Pi shades it", async () => {
	const path = `src/${"directory/".repeat(10)}file.ts`;
	// Stock truncation ends every style at its ellipsis. Nothing here restores the tint after it.
	const hostLine = () => ({ render: (width: number) => [truncateToWidth(path, width, "…")], invalidate() {} });
	const custom = resolver("custom-clip", () => ({ renderCall: () => new Text("call", 0, 0), renderResult: hostLine }));
	const output = { content: [{ type: "text", text: "ok" }], details: {} };
	const rendered = renderWith("custom-clip", {}, output, { definition: custom, expanded: true, width: 44 });
	const row = rendered.filter((line) => stripTerminalSequences(line).includes("…"));
	assert.equal(row.length, 1);
	const theme = stockTheme();
	const stock = new Box(1, 0, (text) => theme.bg("toolSuccessBg", text));
	stock.addChild(hostLine());
	assert.deepEqual(await backgrounds(row, 44), await backgrounds(stock.render(44), 44));
	// The row's own lines around it are still shaded through the right edge.
	await assertShaded(
		rendered.slice(1).filter((line) => !row.includes(line)),
		44,
	);
});

test("the current action stays on one line at every width", async () => {
	resetGrouping();
	const first = createComponent(
		"read",
		{ path: "intro.md" },
		{ content: [], details: {} },
		{ definition: resolveTool("read", () => createReadToolDefinition(cwd)), outputPad: 0 },
	);
	const second = createComponent("bash", { command: `printf '\\n'\n  ${"文".repeat(80)}` }, undefined, {
		definition: resolveTool("bash", () => createBashToolDefinition(cwd)),
		argsComplete: true,
	});
	second.markExecutionStarted();
	await tick();
	for (let width = 1; width <= 140; width++) {
		const lines = first.render(width);
		assert.equal(lines.length, 2);
		const title = plain(lines)[1] ?? "";
		assert.ok(visibleWidth(lines[1] ?? "") <= width);
		assert.doesNotMatch(title, /[\n\r]|intro/);
		if (width >= 9) assert.match(title, /^○ 2 calls/);
		if (width >= 19) assert.match(title, /^○ 2 calls · Running/);
		if (width >= 34) assert.match(title, /^○ 2 calls · Running printf /);
	}
	assert.equal(plain(first.render(18))[1], "○ 2 calls");
	assert.equal(plain(first.render(19))[1], "○ 2 calls · Running");
	assert.match(plain(first.render(54))[1] ?? "", /^○ 2 calls · Running printf .*…$/);
});

test("live actions name the work and withhold arbitrary tool arguments", async () => {
	const actions: [string, Record<string, unknown>, string][] = [
		["read", { path: "a.ts" }, "Reading a.ts"],
		["write", { path: "out.txt" }, "Writing out.txt"],
		["edit", { path: "next.txt" }, "Editing next.txt"],
		["grep", { pattern: "alpha" }, 'Searching "alpha"'],
		["ls", { path: "src" }, "Listing src"],
		["find", { pattern: "*.ts" }, 'Searching "*.ts"'],
		["powershell", { command: "Get-Date" }, "Running Get-Date"],
		["update_steps", { steps: [] }, "Updating steps"],
		["memory_write", { content: "example body" }, "Saving memory"],
		["sample_tool", { value: "example input" }, "Using sample_tool"],
	];
	for (const [name, args, action] of actions) {
		resetGrouping();
		const config = createDefaultConfig();
		config.tools[name] = { mode: "compact" };
		setConfig(config);
		const first = createComponent(
			"read",
			{ path: "first.md" },
			{ content: [], details: {} },
			{ definition: resolveTool("read", () => createReadToolDefinition(cwd)) },
		);
		const next = createComponent(name, args, undefined, {
			definition: resolveTool(name, () => undefined),
			argsComplete: true,
		});
		next.markExecutionStarted();
		await tick();
		assert.equal(plain(first.render(80))[1], `○ 2 calls · ${action}`);
	}
});

test("a live action shows its verb whole or not at all, and only its target is cut", async () => {
	const families: [string, Record<string, unknown>, string, string][] = [
		["read", { path: "notes/chapter.md" }, "Reading", "Reading notes/chapter.md"],
		["write", { path: "notes/out.txt" }, "Writing", "Writing notes/out.txt"],
		["edit", { path: "notes/next.txt" }, "Editing", "Editing notes/next.txt"],
		["bash", { command: "npm run test" }, "Running", "Running npm run test"],
		["grep", { pattern: "alpha beta" }, "Searching", 'Searching "alpha beta"'],
		["ls", { path: "src/render" }, "Listing", "Listing src/render"],
		["fetch_content", { url: "https://example.test/a" }, "Fetching", "Fetching https://example.test/a"],
		["update_steps", { steps: [] }, "Updating steps", "Updating steps"],
		["memory_write", { content: "example body" }, "Saving memory", "Saving memory"],
		// A tool outside the table is the target of `Using`, so its name is what gives up cells.
		["sample_tool", { value: "example input" }, "Using", "Using sample_tool"],
		[
			"mcp__example_server__create_long_report",
			{ value: "example input" },
			"Using",
			"Using mcp__example_server__create_long_report",
		],
	];
	const count = "○ 2 calls";
	for (const [name, args, verb, full] of families) {
		resetGrouping();
		const config = createDefaultConfig();
		config.tools[name] = { mode: "compact" };
		setConfig(config);
		const first = createComponent(
			"read",
			{ path: "first.md" },
			{ content: [], details: {} },
			{ definition: resolveTool("read", () => createReadToolDefinition(cwd)), outputPad: 0 },
		);
		const next = createComponent(name, args, undefined, {
			definition: resolveTool(name, () => undefined),
			argsComplete: true,
		});
		next.markExecutionStarted();
		await tick();
		// The narrowest row that holds the count, a separator and the verb.
		const fits = `${count} · ${verb}`.length;
		for (let width = fits - 4; width <= fits + full.length + 2; width++) {
			const title = plain(first.render(width))[1] ?? "";
			const where = `${name} at ${width}`;
			// A row of 32 columns or more spends two on its indent.
			const room = width >= 32 ? width - 2 : width;
			if (room < fits) assert.equal(title, count, where);
			else if (room === fits) assert.equal(title, `${count} · ${verb}`, where);
			else if (room >= `${count} · ${full}`.length) assert.equal(title, `${count} · ${full}`, where);
			else {
				// The cut falls in the target, after the whole verb.
				assert.ok(title.startsWith(`${count} · ${verb}`) && title.endsWith("…"), `${where}: ${title}`);
				// A cut at a space gives that cell up, so no space hangs before the ellipsis.
				assert.doesNotMatch(title, /\s…$/, where);
				assert.ok(title.length === room || title.length === room - 1, `${where}: ${title}`);
			}
		}
	}
});

test("a target cut at a space leaves no space before the ellipsis", async () => {
	resetGrouping();
	const first = createComponent(
		"read",
		{ path: "first.md" },
		{ content: [], details: {} },
		{ definition: resolveTool("read", () => createReadToolDefinition(cwd)), outputPad: 0 },
	);
	const next = createComponent("bash", { command: "a b c d e f" }, undefined, {
		definition: resolveTool("bash", () => createBashToolDefinition(cwd)),
		argsComplete: true,
	});
	next.markExecutionStarted();
	await tick();
	// `○ 2 calls · Running` is 19 cells: one, two, three and four cells past the verb.
	const title = (width: number) => plain(first.render(width))[1];
	assert.equal(title(20), "○ 2 calls · Running…");
	assert.equal(title(21), "○ 2 calls · Running…");
	assert.equal(title(22), "○ 2 calls · Running a…");
	assert.equal(title(23), "○ 2 calls · Running a…");
	assert.equal(title(24), "○ 2 calls · Running a b…");
	assert.equal(title(30), "○ 2 calls · Running a b c d e…");
	assert.equal(title(31), "○ 2 calls · Running a b c d e f");
});

test("a live action without a target yet gives up its ellipsis before its verb", async () => {
	resetGrouping();
	const definition = resolveTool("grep", () => createGrepToolDefinition(cwd));
	const first = createComponent("grep", { pattern: "a" }, { content: [], details: {} }, { definition, outputPad: 0 });
	createComponent("grep", {}, undefined, { definition, argsComplete: false });
	await tick();
	const title = (width: number) => plain(first.render(width))[1];
	assert.equal(title(20), "○ 2 calls");
	assert.equal(title(21), "○ 2 calls · Searching");
	assert.equal(title(22), "○ 2 calls · Searching…");
	assert.equal(title(80), "○ 2 calls · Searching…");
});

test("a live group shows the pending read instead of an earlier target", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const done = createComponent(
		"read",
		{ path: "src/a.ts" },
		{
			content: [{ type: "text", text: "src/a.ts · lines 1-1 of 1" }],
			details: {},
		},
		{ definition },
	);
	createComponent("read", { path: "src/b.ts" }, undefined, { definition });
	await tick();

	assert.equal(plain(done.render(78))[1], "○ 2 calls · Reading…");
	done.setExpanded(true);
	const line = plain(done.render(78))[1];
	assert.equal(line, "▾ Read 2 files (src/a.ts, +1) · 1 running");
	assert.doesNotMatch(line ?? "", /· \d+(?:\.\d+)?(?:ms|s)\b/);
});

test("a live group still counts a kind that left grouping.kinds", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const first = createComponent(
		"read",
		{ path: "src/a.ts" },
		{
			content: [{ type: "text", text: "src/a.ts · lines 1-1 of 1" }],
			details: {},
		},
		{ definition },
	);
	createComponent(
		"read",
		{ path: "src/b.ts" },
		{
			content: [{ type: "text", text: "src/b.ts · lines 1-1 of 1" }],
			details: {},
		},
		{ definition },
	);
	await tick();

	const config = createDefaultConfig();
	config.grouping.kinds = ["grep"];
	setConfig(config);

	const line = plain(first.render(78))[1] ?? "";
	assert.match(line ?? "", /^● Read 2 files \(/, "the open run keeps its members and count");
	assert.match(line ?? "", /src\/a\.ts, \+1\)$/);
});

test("a fully pending live group hides unfinished arguments and duration", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const first = createComponent("read", { path: "src/a.ts" }, undefined, { definition });
	createComponent("read", { path: "src/b.ts" }, undefined, { definition });
	await tick();

	const line = plain(first.render(60))[1];
	assert.equal(line, "○ 2 calls · Reading…");
});

test("the collapsed header names the current action and expands to the full breakdown", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const first = createComponent("read", { path: "src/a.ts" }, undefined, { definition });
	createComponent("read", { path: "src/b.ts" }, undefined, { definition });
	await tick();

	for (const width of [40, 52, 62, 72, 78, 120]) assert.equal(plain(first.render(width))[1], "○ 2 calls · Reading…");
	first.setExpanded(true);
	// The sentence comes first, then the live state claims its cells, then the target.
	assert.equal(plain(first.render(12))[1], "▾ Read 2 …");
	assert.equal(plain(first.render(22))[1], "▾ Read 2 files");
	assert.equal(plain(first.render(29))[1], "▾ Read 2 files · running…");
	assert.equal(plain(first.render(40))[1], "▾ Read 2 files · running…");
	assert.equal(plain(first.render(44))[1], "▾ Read 2 files (src/a.ts, +1) · running…");
	assert.equal(plain(first.render(120))[1], "▾ Read 2 files (src/a.ts, +1) · running…");
});

test("expanded groups clip across multiple text blocks", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const long = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
	const first = createComponent(
		"read",
		{ path: "a.txt" },
		{
			content: [
				{ type: "text", text: long },
				{ type: "text", text: "tail\nend" },
			],
			details: {},
		},
		{ definition },
	);
	createComponent(
		"read",
		{ path: "b.txt" },
		{
			content: [
				{ type: "text", text: "first" },
				{ type: "text", text: long },
			],
			details: {},
		},
		{ definition },
	);
	await tick();
	first.setExpanded(true);
	const lines = plain(first.render(78));
	assert.ok(lines.some((line) => line.includes("read a.txt")));
	assert.ok(lines.some((line) => line.includes("read b.txt")));
});

function leftClick(y: number, height: number): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x: 1,
		y,
		screenX: 1,
		screenY: y,
		width: 78,
		height,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

async function checklistGroup(total: number, heading: string, shown = total, lastTitle = `Task ${total}`) {
	resetGrouping();
	const steps = Array.from({ length: total }, (_, i) => ({ title: `Task ${i + 1}`, status: "done" }));
	if (lastTitle !== `Task ${total}`) steps.splice(-1, 1, { title: lastTitle, status: "in_progress" });
	const lines = [heading, ...steps.slice(0, shown).map((step) => `  ✓ ${step.title} (done)`)];
	const first = createComponent(
		"update_steps",
		{ steps },
		{ content: [{ type: "text", text: "updated" }] },
		{
			definition: resolveTool("update_steps", () => ({
				renderResult: () => ({ render: () => lines, invalidate() {} }),
			})),
		},
	);
	createComponent(
		"read",
		{ path: "steps.txt" },
		{ content: [{ type: "text", text: "Task from file" }] },
		{ definition: resolveTool("read", () => ({})) },
	);
	await tick();
	first.setExpanded(true);
	return first;
}

test("a checklist heading yields its preview row to a step when the title shows the count", async () => {
	const first = await checklistGroup(6, "\x1b[35mSteps\x1b[0m [6/6]  ");
	const preview = plain(first.render(78));
	const start = preview.findIndex((line) => line.startsWith("▸ ✓ update_steps · 6/6 done"));
	assert.deepEqual(preview.slice(start + 1, start + 6), [
		"✓ Task 1 (done)",
		"✓ Task 2 (done)",
		"✓ Task 3 (done)",
		"✓ Task 4 (done)",
		"… 2 more lines · click to expand",
	]);
	assert.ok(!preview.includes("Steps [6/6]"));

	assert.equal(first.handleMouse(leftClick(start + 5, preview.length))?.handled, true);
	const full = plain(first.render(78));
	assert.ok(full.includes("✓ Task 6 (done)"));
	assert.ok(!full.some((line) => line.includes("more line") || line === "Steps [6/6]"));
});

test("a reworded checklist heading still yields to a title with the same count", async () => {
	const first = await checklistGroup(4, "Checklist: 4/4 complete");
	const lines = plain(first.render(78));
	assert.ok(lines.includes("✓ update_steps · 4/4 done"));
	assert.ok(lines.includes("✓ Task 4 (done)"));
	assert.ok(!lines.some((line) => line.includes("more line") || line.startsWith("Checklist")));
});

test("four steps fit without a disclosure and a clipped title keeps the heading", async () => {
	const first = await checklistGroup(4, "Steps [4/4]");
	const lines = plain(first.render(78));
	assert.ok(lines.includes("✓ update_steps · 4/4 done"));
	assert.ok(lines.includes("✓ Task 4 (done)"));
	assert.ok(!lines.some((line) => line.includes("more line") || line === "Steps [4/4]"));

	// A narrow title still carries the count without `done`, so the heading stays dropped.
	const narrow = plain(first.render(26));
	assert.ok(narrow.includes("✓ update_steps · 4/4"));
	assert.ok(!narrow.includes("Steps [4/4]"));

	// Once the title has no room for the count, the heading is the only one.
	const clipped = plain(first.render(20));
	assert.ok(clipped.includes("Steps [4/4]"));
	assert.ok(clipped.some((line) => line.startsWith("… 1 more line")));
});

test("a checklist heading with different progress or no steps under it stays", async () => {
	const stale = await checklistGroup(2, "Steps [1/2]");
	assert.ok(plain(stale.render(78)).includes("Steps [1/2]"));
	const bare = await checklistGroup(3, "Steps [3/3]", 0);
	assert.ok(plain(bare.render(78)).includes("Steps [3/3]"));

	// A longer count that only contains the title's digits is another count.
	const longer = await checklistGroup(2, "Steps [12/22]");
	assert.ok(plain(longer.render(78)).includes("Steps [12/22]"));

	// Another tool can print the same heading under a title that happens to carry the count.
	resetGrouping();
	const read = resolveTool("read", () => ({}));
	const quoted = createComponent(
		"read",
		{ path: "notes · 2/2 done" },
		{ content: [{ type: "text", text: "Steps [2/2]\nfrom the file" }] },
		{ definition: read },
	);
	createComponent("read", { path: "b.txt" }, { content: [{ type: "text", text: "b" }] }, { definition: read });
	await tick();
	quoted.setExpanded(true);
	const lines = plain(quoted.render(78));
	assert.ok(lines.some((line) => line.startsWith("✓ read notes · 2/2 done")));
	assert.ok(lines.includes("Steps [2/2]"));
});

test("the overflow hint stays whole at narrow widths and keeps its click target", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => ({}));
	const body = (lines: number) => ({
		content: [{ type: "text", text: Array.from({ length: lines }, (_, i) => `row ${i + 1}`).join("\n") }],
	});
	const five = createComponent("read", { path: "five.txt" }, body(5), { definition });
	createComponent("read", { path: "nine.txt" }, body(9), { definition });
	await tick();
	five.setExpanded(true);
	const hints = (width: number) => plain(five.render(width)).filter((line) => /^(…|\+\d)/.test(line));

	assert.deepEqual(hints(78), ["… 1 more line · click to expand", "… 5 more lines · click to expand"]);
	// Rows are indented six cells: the widest whole hint that fits wins.
	assert.deepEqual(hints(38), ["… 1 more line · click to expand", "… 5 more lines · click to expand"]);
	assert.deepEqual(hints(37), ["… 1 more line · click to expand", "… 5 more lines"]);
	assert.deepEqual(hints(36), ["… 1 more line", "… 5 more lines"]);
	assert.deepEqual(hints(26), ["… 1 more line", "… 5 more lines"]);
	assert.deepEqual(hints(19), ["… 1 more line", "+5"]);
	assert.deepEqual(hints(18), ["+1", "+5"]);
	assert.deepEqual(hints(8), ["+1", "+5"]);

	const narrow = plain(five.render(18));
	const target = narrow.indexOf("+1");
	assert.equal(five.handleMouse(leftClick(target, narrow.length))?.handled, true);
	const opened = plain(five.render(18));
	assert.ok(opened.includes("row 5"));
	assert.deepEqual(
		opened.filter((line) => /^\+\d/.test(line)),
		["+5"],
	);
});

test("a count too wide for the row gives way to a whole unnumbered hint", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => ({}));
	const body = (lines: number) => ({
		content: [{ type: "text", text: Array.from({ length: lines }, (_, i) => `row ${i + 1}`).join("\n") }],
	});
	const first = createComponent("read", { path: "tens.txt" }, body(14), { definition });
	createComponent("read", { path: "hundreds.txt" }, body(104), { definition });
	await tick();
	first.setExpanded(true);
	const hints = (width: number) => plain(first.render(width)).filter((line) => /^(…|\+)/.test(line));
	// Rows are indented six cells. `+10` needs three more and `+100` four.
	const expected: [number, string, string][] = [
		[8, "…", "…"],
		[9, "+10", "…"],
		[10, "+10", "+100"],
		[20, "+10", "+100"],
		[21, "… 10 more lines", "+100"],
		[22, "… 10 more lines", "… 100 more lines"],
		[39, "… 10 more lines · click to expand", "… 100 more lines"],
		[40, "… 10 more lines · click to expand", "… 100 more lines · click to expand"],
	];
	for (const [width, tens, hundreds] of expected) assert.deepEqual(hints(width), [tens, hundreds], `width ${width}`);

	const narrow = plain(first.render(8));
	assert.equal(first.handleMouse(leftClick(narrow.indexOf("…"), narrow.length))?.handled, true);
	assert.ok(plain(first.render(40)).includes("row 14"));
});

/** An expanded run of two reads drawn by a wrapping host renderer; returns the first. */
async function wrappedRead(content: AgentToolResult<unknown>["content"], args: Record<string, unknown> = {}) {
	resetGrouping();
	const wrapping: ToolRenderers = {
		renderCall: () => new Text("call", 0, 0),
		renderResult: (result: AgentToolResult<unknown>) =>
			new Text(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"), 0, 0),
	};
	const definition = resolver("read", () => wrapping);
	const first = createComponent("read", { path: "notes.md", ...args }, { content, details: {} }, { definition });
	createComponent(
		"read",
		{ path: "peer.md" },
		{ content: [{ type: "text", text: "peer" }], details: {} },
		{ definition },
	);
	await tick();
	first.setExpanded(true);
	return first;
}

const hintRows = (lines: readonly string[]) => lines.filter((line) => /^(…|\+\d)/.test(line));
const bullets = (count: number, words: number) =>
	Array.from({ length: count }, (_, index) => `- item ${index + 1} ${"wrapped words ".repeat(words)}end`).join("\n");

test("the hidden count of a wrapped body is in source lines at every width", async () => {
	// 24 lines of about 180 cells: each wraps into two to five rows at these widths.
	const file = await wrappedRead([{ type: "text", text: bullets(24, 12) }]);
	for (const width of [140, 80, 54]) {
		const lines = plain(file.render(width));
		assert.deepEqual(hintRows(lines), ["… 20 more lines · click to expand"], `width ${width}`);
		assert.ok(lines.some((line) => line.startsWith("- item 1 ")));
	}
	// Wide enough that nothing wraps: the same number.
	assert.deepEqual(hintRows(plain(file.render(400))), ["… 20 more lines · click to expand"]);

	const collapsed = plain(file.render(80));
	const target = collapsed.indexOf("… 20 more lines · click to expand");
	assert.equal(file.handleMouse(leftClick(target, collapsed.length))?.handled, true);
	const opened = plain(file.render(80));
	assert.deepEqual(hintRows(opened), []);
	assert.equal(opened.filter((line) => line.startsWith("- item ")).length, 24);
});

test("a partial read counts its text lines and an image result has no hint", async () => {
	const trailer = "[10 more lines in file. Use offset=17 to continue.]";
	const partial = await wrappedRead([{ type: "text", text: `${bullets(6, 12)}\n\n${trailer}` }], {
		offset: 11,
		limit: 6,
	});
	// Six lines, a blank and the trailer: eight source lines, four shown at most.
	for (const width of [140, 80, 54]) {
		assert.deepEqual(hintRows(plain(partial.render(width))), ["… 4 more lines · click to expand"], `width ${width}`);
	}

	const image = await wrappedRead([
		{ type: "text", text: `Read image file [image/png]\n${bullets(5, 12)}` },
		{ type: "image", data: "AAAA", mimeType: "image/png" },
	]);
	// An image result leaves the run and keeps the host block, which cuts nothing.
	for (const width of [140, 54]) {
		const lines = plain(image.render(width));
		assert.deepEqual(hintRows(lines), [], `width ${width}`);
		assert.ok(lines.some((line) => line.startsWith("- item 5 ")));
	}
});

test("a body that fits has no hint and one cut inside a wrapped line shows no number", async () => {
	const fits = await wrappedRead([{ type: "text", text: "one\ntwo\nthree\nfour" }]);
	assert.deepEqual(hintRows(plain(fits.render(80))), []);
	assert.ok(plain(fits.render(80)).includes("four"));

	// Three long lines wrap past four rows at 54 columns but hide no whole line.
	const short = await wrappedRead([{ type: "text", text: bullets(3, 12) }]);
	assert.deepEqual(hintRows(plain(short.render(400))), []);
	assert.deepEqual(hintRows(plain(short.render(54))), ["… more · click to expand"]);
	assert.deepEqual(hintRows(plain(short.render(29))), ["… more"]);
	assert.deepEqual(hintRows(plain(short.render(11))), ["…"]);

	const narrow = plain(short.render(54));
	assert.equal(short.handleMouse(leftClick(narrow.indexOf("… more · click to expand"), narrow.length))?.handled, true);
	const opened = plain(short.render(54));
	assert.deepEqual(hintRows(opened), []);
	assert.ok(opened.some((line) => line.startsWith("- item 3 ")));
});

test("a renderer that draws fewer rows than the text has lines shows no number", async () => {
	resetGrouping();
	const rows = ["total 30", "passed 28", "failed 2", "slowest a", "slowest b", "slowest c"];
	const digest = resolver("read", () => ({
		renderCall: () => new Text("call", 0, 0),
		renderResult: () => new Text(rows.join("\n"), 0, 0),
	}));
	const text = Array.from({ length: 30 }, (_, index) => `case ${index + 1}`).join("\n");
	const first = createComponent(
		"read",
		{ path: "report.txt" },
		{ content: [{ type: "text", text }] },
		{ definition: digest },
	);
	createComponent(
		"read",
		{ path: "b.txt" },
		{ content: [{ type: "text", text: "b" }] },
		{ definition: resolveTool("read", () => ({})) },
	);
	await tick();
	first.setExpanded(true);
	// Six rows stand for thirty lines, so neither number says what a click reveals.
	const lines = plain(first.render(78));
	assert.deepEqual(hintRows(lines), ["… more · click to expand"]);
	assert.ok(lines.includes("slowest a"));
	assert.equal(first.handleMouse(leftClick(lines.indexOf("… more · click to expand"), lines.length))?.handled, true);
	assert.ok(plain(first.render(78)).includes("slowest c"));
});

test("a checklist counts its hidden steps, not the rows their titles wrap into", async () => {
	resetGrouping();
	const steps = Array.from({ length: 7 }, (_, i) => ({
		title: `Step ${i + 1} ${"with a long title ".repeat(4)}`,
		status: "done",
	}));
	const drawn = ["Steps [7/7]", ...steps.map((step) => `✓ ${step.title}`)].join("\n");
	const definition = resolveTool("update_steps", () => ({ renderResult: () => new Text(drawn, 0, 0) }));
	// The result text is one sentence for the model. The rows come from the steps.
	const result = { content: [{ type: "text", text: "Updated 7 steps (7/7 done)." }] };
	const first = createComponent("update_steps", { steps }, result, { definition });
	createComponent(
		"read",
		{ path: "b.txt" },
		{ content: [{ type: "text", text: "b" }] },
		{ definition: resolveTool("read", () => ({})) },
	);
	await tick();
	first.setExpanded(true);
	for (const width of [140, 80, 54]) {
		assert.deepEqual(hintRows(plain(first.render(width))), ["… 3 more lines · click to expand"], `width ${width}`);
	}
});

test("a long checklist title leaves room for its disclosure arrow", async () => {
	const first = await checklistGroup(6, "Steps [5/6]", 6, "Reconcile the generated fixtures with the updated schema");
	const lines = plain(first.render(78));
	// The title is fitted two cells short, so the arrow in front of it does not clip its end.
	assert.equal(lines[2], "▸ ✓ update_steps · 5/6 done · Reconcile the generated fixtures with the u…");
	assert.equal(lines[3], "✓ Task 1 (done)");
	assert.ok(!lines.includes("Steps [5/6]"));
});

test("expanded groups cap long bodies and open one member on click", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const longText = [
		"big.txt · lines 1-120 of 120",
		...Array.from({ length: 120 }, (_, index) => `${index + 1}|line ${index + 1}`),
	].join("\n");
	const big = createComponent(
		"read",
		{ path: "big.txt", offset: 1, limit: 120 },
		{
			content: [{ type: "text", text: longText }],
			details: {},
		},
		{ definition },
	);
	createComponent(
		"read",
		{ path: "small.txt" },
		{
			content: [{ type: "text", text: "small.txt · lines 1-1 of 1\n1|small" }],
			details: {},
		},
		{ definition },
	);
	await tick();

	big.setExpanded(true);
	const collapsedBody = plain(big.render(78));
	assert.ok(
		collapsedBody.some((line) => line.includes("read small.txt")),
		"sibling title must stay visible",
	);
	assert.ok(collapsedBody.some((line) => line.includes("more lines · click to expand")));
	assert.equal(collapsedBody.filter((line) => /\|line \d+/.test(line)).length, 3);

	const titleRow = collapsedBody.findIndex((line) => line.trim().startsWith("▸ ✓ read big.txt"));
	const overflowRow = collapsedBody.findIndex((line) => line.includes("more lines · click to expand"));
	assert.ok(titleRow > 0);
	assert.ok(overflowRow > titleRow);
	const mouse: TuiMouseEvent = {
		type: "click",
		button: "left",
		x: 1,
		y: titleRow,
		screenX: 1,
		screenY: titleRow,
		width: 78,
		height: collapsedBody.length,
		shift: false,
		alt: false,
		ctrl: false,
	};
	assert.equal(big.handleMouse({ ...mouse, y: overflowRow })?.handled, true);

	const fullBody = plain(big.render(78));
	assert.ok(fullBody.some((line) => line.trim().startsWith("▾ ✓ read big.txt")));
	assert.equal(fullBody.filter((line) => /\|line \d+/.test(line)).length, 120);

	assert.equal(big.handleMouse(mouse)?.handled, true);
	assert.equal(plain(big.render(78)).filter((line) => /\|line \d+/.test(line)).length, 3);
});

test("consecutive compact calls and diff edits group together at medium verbosity", async () => {
	resetGrouping();
	const head = createComponent(
		"read",
		{ path: "src/before.ts" },
		{
			content: [{ type: "text", text: "src/before.ts · lines 1-1 of 1" }],
			details: {},
		},
		{ definition: resolver("read", () => asRenderers(createReadToolDefinition(cwd))) },
	);
	createComponent(
		"bash",
		{ command: "echo hi" },
		{
			content: [{ type: "text", text: "hi" }],
		},
		{ definition: resolver("bash", () => asRenderers(createBashToolDefinition(cwd))) },
	);
	const afterBash = createComponent(
		"read",
		{ path: "src/mid.ts" },
		{
			content: [{ type: "text", text: "src/mid.ts · lines 1-1 of 1" }],
			details: {},
		},
		{ definition: resolver("read", () => asRenderers(createReadToolDefinition(cwd))) },
	);
	createComponent(
		"edit",
		{ path: "src/mid.ts" },
		{
			content: [{ type: "text", text: "edited src/mid.ts (+1 -1)" }],
			details: { diff: "@@ -1 +1 @@\n-a\n+b" },
		},
		{ definition: resolver("edit", () => asRenderers(createEditToolDefinition(cwd))) },
	);
	const afterEdit = createComponent(
		"read",
		{ path: "src/after.ts" },
		{
			content: [{ type: "text", text: "src/after.ts · lines 1-1 of 1" }],
			details: {},
		},
		{ definition: resolver("read", () => asRenderers(createReadToolDefinition(cwd))) },
	);
	await tick();

	assert.match(
		plain(head.render(78))[1] ?? "",
		/^● Read 3 files \(src\/before\.ts, \+2\) · Edited src\/mid\.ts · Ran echo hi(?: · \d+ms)?$/,
	);
	assert.equal(afterBash.render(78).length, 0);
	assert.equal(afterEdit.render(78).length, 0);
});

test("powershell success, failure and preview follow the shell contract", () => {
	const base = createPowerShellToolDefinition(cwd);
	const success = plain(
		render(
			"powershell",
			{ command: "Get-ChildItem" },
			{
				content: [{ type: "text", text: "a\nb" }],
			},
			{ base },
		),
	);
	assert.equal(success.length, 2);
	assert.match(success[1] ?? "", /^● Ran Get-ChildItem · \d+ms$/);

	const failure = plain(
		render(
			"powershell",
			{ command: "Get-ChildItem" },
			{
				content: [{ type: "text", text: "Write-Error: access denied\nCommand exited with code 1" }],
			},
			{ base, error: true },
		),
	);
	assert.equal(failure.length, 3);
	assert.match(failure[1] ?? "", /^✗ powershell Get-ChildItem · exit 1$/);
	assert.match(failure[2] ?? "", /^✗ Write-Error: access denied$/);

	const config = createDefaultConfig();
	config.tools.powershell = { mode: "preview" };
	setConfig(config);
	try {
		const preview = plain(
			render(
				"powershell",
				{ command: "Get-ChildItem" },
				{
					content: [{ type: "text", text: "first\nlast" }],
				},
				{ base },
			),
		);
		assert.equal(preview.length, 3);
		assert.match(preview[2] ?? "", /^last$/);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("write has compact stats and an optional preview", () => {
	const base = createWriteToolDefinition(cwd);
	const result = { content: [{ type: "text", text: "Successfully wrote to src/new.ts" }] };
	const compact = plain(render("write", { path: "src/new.ts", content: "a\nb" }, result, { base }));
	assert.equal(compact.length, 2);
	assert.match(compact[1] ?? "", /^● Wrote src\/new\.ts · \+2 lines · 3 B$/);

	const config = createDefaultConfig();
	config.tools.write = { mode: "preview" };
	setConfig(config);
	try {
		const preview = plain(render("write", { path: "src/new.ts", content: "first line\nsecond" }, result, { base }));
		assert.equal(preview.length, 3);
		assert.match(preview[2] ?? "", /^first line$/);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("group title shows a compact unique target summary", async () => {
	resetGrouping();
	const a = createComponent(
		"read",
		{ path: "src/a.ts" },
		{
			content: [{ type: "text", text: "src/a.ts · lines 1-1 of 1" }],
			details: {},
		},
		{ definition: resolveTool("read", () => createReadToolDefinition(cwd)) },
	);
	createComponent(
		"read",
		{ path: "src/b.ts" },
		{
			content: [{ type: "text", text: "src/b.ts · lines 1-1 of 1" }],
			details: {},
		},
		{ definition: resolveTool("read", () => createReadToolDefinition(cwd)) },
	);
	await tick();

	const title = plain(a.render(78))[1];
	assert.match(title ?? "", /^● Read 2 files \(src\/a\.ts, \+1\)/);
	assert.ok(visibleWidth(stripTerminalSequences(title ?? "")) <= 78);
});

test("a checklist update adds a call without inventing a file target", async () => {
	resetGrouping();
	const first = createComponent(
		"update_steps",
		{ steps: [{ title: "Check files", status: "in_progress" }] },
		{ content: [{ type: "text", text: "Updated" }], details: {} },
		{ definition: resolveTool("update_steps", () => ({})) },
	);
	createComponent(
		"read",
		{ path: "src/a.ts" },
		{ content: [{ type: "text", text: "a" }], details: {} },
		{ definition: resolveTool("read", () => createReadToolDefinition(cwd)) },
	);
	await tick();
	assert.match(plain(first.render(100))[1] ?? "", /^● Read src\/a\.ts · Updated steps$/);
});

test("long shell commands keep both ends when middle-truncated", () => {
	const command = `git checkout -b feature/${"very-long-segment-".repeat(8)}final/path.ts`;
	const lines = plain(
		render(
			"bash",
			{ command },
			{
				content: [{ type: "text", text: "ok" }],
			},
			{ base: createBashToolDefinition(cwd), width: 80 },
		),
	);
	const line1 = lines[1] ?? "";
	assert.match(line1, /^● Ran git checkout/);
	assert.ok(line1.includes("…"));
	assert.ok(line1.includes("final/path.ts"));
	assert.ok(visibleWidth(stripTerminalSequences(line1)) <= 80);
});

test("long grep search scopes keep the pattern and path tail", () => {
	const path = `packages/${"very-long-directory-".repeat(8)}app`;
	const lines = plain(
		render(
			"grep",
			{ pattern: "useEffect", path },
			{
				content: [{ type: "text", text: `${path}/view.tsx:1:useEffect` }],
				details: {},
			},
			{ base: createGrepToolDefinition(cwd), width: 60 },
		),
	);
	const line1 = lines[1] ?? "";
	assert.match(line1, /^● Searched "useEffect" in /);
	assert.match(line1, /app/);
	assert.ok(line1.includes("…"));
	assert.ok(visibleWidth(stripTerminalSequences(line1)) <= 60);
});

test("CJK and emoji stay inside narrow widths", () => {
	const lines = render(
		"read",
		{ path: "文档/说明喵😹.txt" },
		{
			content: [{ type: "text", text: "文档/说明喵😹.txt · 1 line\n内容😹" }],
			details: { lines: 1 },
		},
		{ width: 40 },
	);
	for (const line of lines) {
		assert.ok(visibleWidth(stripTerminalSequences(line)) <= 40, `overflow: ${JSON.stringify(line)}`);
	}
});

test("light theme renders the same compact group structure", async () => {
	resetGrouping();
	initTheme("light", false);
	try {
		const first = createComponent(
			"read",
			{ path: "a.txt" },
			{
				content: [{ type: "text", text: "a.txt · 1 line\n1|a" }],
				details: { lines: 1 },
			},
			{ definition: resolveTool("read", () => createReadToolDefinition(cwd)) },
		);
		createComponent(
			"read",
			{ path: "b.txt" },
			{
				content: [{ type: "text", text: "b.txt · 1 line\n1|b" }],
				details: { lines: 1 },
			},
			{ definition: resolveTool("read", () => createReadToolDefinition(cwd)) },
		);
		await tick();
		const lines = plain(first.render(78));
		assert.match(lines[1] ?? "", /^● Read 2 files \(/);
		assert.equal(first.render(78).length, 2);
	} finally {
		initTheme("dark", false);
		resetGrouping();
	}
});

test("below 50 columns a row keeps at most one preview line", () => {
	const result = {
		content: [{ type: "text", text: "@@ -1,1 +1,1 @@\n-a\n+b" }],
		details: {},
	};
	const base = createEditToolDefinition(cwd);
	const narrow = plain(render("edit", { path: "src/a.ts" }, result, { base, width: 40 }));
	assert.equal(narrow.length, 3, "host spacer + title + one preview");
	assert.match(narrow[1] ?? "", /^▸ edit src\/a\.ts/);
	assert.match(narrow[2] ?? "", /^-a$/);

	resetGrouping();
	const wide = plain(render("edit", { path: "src/a.ts" }, result, { base, width: 78 }));
	assert.equal(wide.length, 4, "host spacer + title + removed + added");
	assert.match(wide[2] ?? "", /^-a$/);
	assert.match(wide[3] ?? "", /^\+b$/);
});

test("a running edit already reports its block count", () => {
	resetGrouping();
	const lines = plain(
		render("edit", { path: "src/a.ts", edits: [{ from: "k3f", text: "const a = 2;" }] }, undefined, {
			base: createEditToolDefinition(cwd),
			argsComplete: true,
		}),
	);
	assert.match(lines[1] ?? "", /^▸ edit src\/a\.ts · 1 edit$/);
	assert.match(lines[2] ?? "", /^k3f → 1 line$/);
});

test("a streaming member keeps the run pending until its final result", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const first = createComponent("read", { path: "src/a.ts" }, undefined, { definition });
	createComponent(
		"read",
		{ path: "src/b.ts" },
		{
			content: [{ type: "text", text: "src/b.ts · lines 1-1 of 1" }],
			details: {},
		},
		{ definition },
	);
	await tick();

	// A partial result is not a finished call: the head must still say one member runs.
	first.updateResult(
		{ content: [{ type: "text", text: "src/a.ts · lines 1-1 of 1" }], details: {}, isError: false },
		true,
	);
	await tick();
	assert.equal(plain(first.render(78))[1], "○ 2 calls · Reading src/a.ts");

	first.updateResult(
		{ content: [{ type: "text", text: "src/a.ts · lines 1-1 of 1" }], details: {}, isError: false },
		false,
	);
	await tick();
	assert.doesNotMatch(plain(first.render(78))[1] ?? "", /running/);
});

test("a clipped member body keeps the exact overflow count", async () => {
	resetGrouping();
	const lineCount = 60;
	const text = Array.from({ length: lineCount }, (_, index) => `line ${index + 1}`).join("\n");
	const fakeBase: ToolRenderers = {
		renderCall: () => new Text("call", 0, 0),
		renderResult: (result: AgentToolResult<unknown>) =>
			new Text(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"), 0, 0),
	};
	const definition = resolver("read", () => fakeBase);
	const long = createComponent(
		"read",
		{ path: "a.txt" },
		{
			content: [{ type: "text", text }],
			details: {},
		},
		{ definition },
	);
	createComponent(
		"read",
		{ path: "b.txt" },
		{
			content: [{ type: "text", text: "b" }],
			details: {},
		},
		{ definition },
	);
	await tick();

	long.setExpanded(true);
	const lines = plain(long.render(78));
	const overflow = lines.find((line) => line.includes("more lines · click to expand"));
	assert.ok(overflow, "a long body must collapse into an overflow row");
	assert.match(overflow, new RegExp(`… ${lineCount - 4} more lines`));
	assert.equal(lines.filter((line) => /^line \d+$/.test(line)).length, 4);
});

test("a clipped body spans multiple text parts and still counts every dropped line", async () => {
	resetGrouping();
	const fakeBase: ToolRenderers = {
		renderCall: () => new Text("call", 0, 0),
		renderResult: (result: AgentToolResult<unknown>) =>
			new Text(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"), 0, 0),
	};
	const definition = resolver("read", () => fakeBase);
	const first = Array.from({ length: 8 }, (_, index) => `a${index + 1}`).join("\n");
	const second = Array.from({ length: 8 }, (_, index) => `b${index + 1}`).join("\n");
	const long = createComponent(
		"read",
		{ path: "multi.txt" },
		{
			content: [
				{ type: "text", text: first },
				{ type: "text", text: second },
			],
			details: {},
		},
		{ definition },
	);
	createComponent(
		"read",
		{ path: "peer.txt" },
		{
			content: [{ type: "text", text: "peer" }],
			details: {},
		},
		{ definition },
	);
	await tick();

	long.setExpanded(true);
	const lines = plain(long.render(78));
	const overflow = lines.find((line) => line.includes("more lines · click to expand"));
	// 16 logical lines: the clip must cut inside the second text block, and the
	// dropped lines must still be counted (16 - 4 shown = 12 hidden).
	assert.match(overflow ?? "", /… 12 more lines/);
	assert.deepEqual(
		lines.filter((line) => /^[ab]\d+$/.test(line)),
		["a1", "a2", "a3", "a4"],
	);
});

test("a member's cached rows follow its streaming result", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const first = createComponent(
		"read",
		{ path: "src/a.ts" },
		{
			content: [{ type: "text", text: "src/a.ts · lines 1-1 of 10\n1|a" }],
			details: {},
		},
		{ definition },
	);
	const second = createComponent(
		"read",
		{ path: "src/b.ts" },
		{
			content: [{ type: "text", text: "src/b.ts · lines 1-3 of 10\n1|b\n2|c\n3|d" }],
			details: {},
		},
		{ definition },
	);
	await tick();
	first.setExpanded(true);
	assert.ok(!plain(first.render(78)).some((line) => line.includes("more lines")));

	// The head repaint reuses each member's painted rows; a growing result must
	// invalidate exactly that member instead of freezing the first frame.
	const long = ["src/b.ts · lines 1-40 of 40", ...Array.from({ length: 40 }, (_, i) => `${i + 1}|row ${i + 1}`)].join(
		"\n",
	);
	second.updateResult({ content: [{ type: "text", text: long }], details: {}, isError: false }, true);
	await tick();
	const streaming = plain(first.render(78));
	assert.ok(streaming.some((line) => line.includes("more lines · click to expand")));
	const head = streaming.find((line) => line.startsWith("▾")) ?? "";
	assert.match(head, /1 running/);

	second.updateResult({ content: [{ type: "text", text: long }], details: {}, isError: false }, false);
	await tick();
	const settled = plain(first.render(78)).find((line) => line.includes("calls")) ?? "";
	assert.doesNotMatch(settled, /running/);
});

test("compactToolsResolver is idempotent and handles expanded diff removals and broken edit callBase", () => {
	resetGrouping();
	const base = {
		renderCall() {
			throw new Error("boom");
		},
		renderResult: () => new Text("", 0, 0),
	};
	const firstWrap = resolver("edit", () => base);
	const secondWrap = resolver("edit", () => firstWrap);
	assert.equal(secondWrap, firstWrap);

	// Collapsed edit with throwing renderCall keeps state.callBase undefined; expanded diff with only '-' lines
	// triggers hasDiffBody('-').
	const editComp = createComponent(
		"edit",
		{ path: "src/a.ts" },
		{ content: [{ type: "text", text: "-removed only" }], details: { diff: "-removed only" } },
		{ definition: firstWrap },
	);
	assert.ok(plain(editComp.render(78)).length >= 1);
	editComp.setExpanded(true);
	assert.ok(plain(editComp.render(78)).some((line) => line.includes("-removed only")));
});

test("group card handles blank body lines, expanded diff bodies, mouse events, and dissolved groups", async () => {
	resetGrouping();
	const fakeBase: ToolRenderers = {
		renderCall: () => new Text("call", 0, 0),
		renderResult: (result: AgentToolResult<unknown>) =>
			new Text(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"), 0, 0),
	};
	const definition = resolver("read", () => fakeBase);
	// Group with missing path (empty target), an empty error result, and multi-line with blank middle line.
	const head = createComponent(
		"read",
		{},
		{ content: [{ type: "text", text: "" }], details: {} },
		{ definition, error: true },
	);
	const second = createComponent(
		"read",
		{},
		{ content: [{ type: "text", text: "first\n\nlast" }], details: {} },
		{ definition },
	);
	await tick();

	const cardTheme = {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
	const { GroupCard } = await import("../src/render/group.ts");
	const headMember = memberOf(callIdOf(head));
	const secondMember = memberOf(callIdOf(second));
	assert.ok(headMember && secondMember);
	headMember.detached = false;
	secondMember.detached = false;
	const syntheticGroup = { id: 88, members: [headMember, secondMember], closed: true };
	const expandedLines = new GroupCard(syntheticGroup, cardTheme, true, 0, () => {}).render(78);
	assert.ok(expandedLines.some((line) => stripTerminalSequences(line).trim() === ""));

	// Test GroupCard mouse handling and <2 members guard via direct resolver renderCall.

	// Use custom group with GroupCard directly through resolver on a Group with an edit diff body that expands >4 lines.
	resetGrouping();
	const cfg = createDefaultConfig();
	cfg.grouping.kinds = ["edit", "read"];
	setConfig(cfg);
	const editDiff = Array.from({ length: 12 }, (_, i) => `+line ${i + 1}`).join("\n");
	const blankDiff = `${"\n".repeat(13)}+later`;
	const editNoBase = resolver("edit", () => ({
		renderCall: () => new Text("call", 0, 0),
		renderResult: () => new Text("", 0, 0),
	}));
	const e1 = createComponent(
		"edit",
		{ path: "a.ts" },
		{ content: [{ type: "text", text: "ok" }], details: { diff: editDiff } },
		{ definition: editNoBase },
	);
	createComponent(
		"edit",
		{ path: "b.ts" },
		{ content: [{ type: "text", text: "fallback text" }], details: { diff: blankDiff } },
		{ definition: editNoBase },
	);
	await tick();
	e1.setExpanded(true);
	// Rendered lines include GroupCard; find overflow target and click, plus non-left/non-click/miss.
	const renderedBefore = e1.render(78);
	const overflowIdx = renderedBefore.findIndex((line) => stripTerminalSequences(line).includes("more lines"));
	assert.ok(overflowIdx >= 0);

	// Walk internal GroupCard by simulating mouse events on a direct GroupCard instance via renderCall.
	const rawDef = resolver("edit", () => editNoBase);
	assert.equal(rawDef, editNoBase);

	// GroupCard.render() needs theme from initTheme; pass the same minimal theme shape used in summarize tests.
	const singleGroup = { id: 99, members: [], closed: true };
	const card = new GroupCard(singleGroup, cardTheme, true, 0, () => {});
	assert.deepEqual(card.render(78), []);
	assert.equal(card.handleMouse({ type: "move", button: "left", x: 0, y: 0 } as unknown as TuiMouseEvent), undefined);
	assert.equal(card.handleMouse({ type: "click", button: "right", x: 0, y: 0 } as unknown as TuiMouseEvent), undefined);
	assert.equal(
		card.handleMouse({ type: "click", button: "left", x: 0, y: 999 } as unknown as TuiMouseEvent),
		undefined,
	);

	// Expand member body via GroupCard click so bodyExpanded = true hits Infinity limit branch in renderBaseLines.
	const g = activeGroup(memberOf(callIdOf(e1)));
	assert.ok(g);
	const liveCard = new GroupCard(g, cardTheme, true, 0, () => {});
	const lines = liveCard.render(78);
	const targetRow = lines.findIndex((line) => stripTerminalSequences(line).includes("more lines"));
	assert.ok(targetRow >= 0);
	assert.deepEqual(
		liveCard.handleMouse({ type: "click", button: "left", x: 0, y: targetRow } as unknown as TuiMouseEvent),
		{ handled: true },
	);
	const expandedCard = liveCard.render(78).map((l) => stripTerminalSequences(l));
	assert.ok(expandedCard.some((l) => l.includes("+line 12")));
	setConfig(createDefaultConfig());
});

test("/export HTML snapshots render settled title-only headers and compact results without clobbering live groups or callbacks", async () => {
	resetGrouping();
	let liveInvalidates = 0;
	let groupInvalidates = 0;
	const grepDef = resolveTool("grep", () => createGrepToolDefinition(cwd));
	assert.ok(grepDef?.renderCall && grepDef.renderResult);
	const c1 = new ToolExecutionComponent(
		"grep",
		"export-grep-1",
		{ pattern: "alpha", path: "src" },
		{ outputPad: 1 },
		grepDef,
		{
			requestRender() {
				groupInvalidates++;
			},
		} as unknown as TUI,
		cwd,
	);
	const c2 = new ToolExecutionComponent(
		"grep",
		"export-grep-2",
		{ pattern: "needle", path: "src" },
		{ outputPad: 1 },
		grepDef,
		{
			requestRender() {
				liveInvalidates++;
			},
		} as unknown as TUI,
		cwd,
	);
	c1.setArgsComplete();
	c2.setArgsComplete();
	c1.updateResult({ content: [{ type: "text", text: "src/a.ts:1:alpha" }], details: {}, isError: false }, false);
	c2.updateResult(
		{ content: [{ type: "text", text: "src/b.ts:2:needle\nsrc/c.ts:5:needle" }], details: {}, isError: false },
		false,
	);
	c1.render(80);
	c2.render(80);

	// Replicate Pi's export-html/tool-renderer.js: renderCall(..., isPartial=true) BEFORE renderResult() with fresh state.
	const bgTokens: string[] = [];
	const spyTheme = {
		fg: (_c: string, s: string) => s,
		bg: (token: string, s: string) => {
			bgTokens.push(token);
			return s;
		},
		bold: (s: string) => s,
	} as unknown as Theme;
	const exportState = {};
	const exportCtx = (
		toolCallId: string,
		args: Record<string, unknown>,
		expanded: boolean,
		isPartial: boolean,
		isError = false,
		state: Record<string, unknown> = exportState,
	): ToolRenderContext => ({
		cwd,
		args,
		toolCallId,
		invalidate: () => {},
		lastComponent: undefined,
		state,
		executionStarted: true,
		argsComplete: true,
		isPartial,
		expanded,
		isError,
		outputPad: 1,
	});
	const snapCall = grepDef.renderCall(
		{ pattern: "needle", path: "src" } as never,
		spyTheme,
		exportCtx("export-grep-2", { pattern: "needle", path: "src" }, false, true) as never,
	);
	const callLines = plain(snapCall.render(80));
	assert.ok(callLines.some((line) => line.includes('grep "needle"')));
	assert.equal(
		callLines.some((line) => line.includes("searching…") || line.includes("running")),
		false,
	);
	assert.equal(bgTokens.includes("toolPendingBg"), false);

	const snapCollapsed = grepDef.renderResult(
		{ content: [{ type: "text", text: "src/b.ts:2:needle\nsrc/c.ts:5:needle" }], details: {} } as never,
		{ expanded: false, isPartial: false },
		spyTheme,
		exportCtx("export-grep-2", { pattern: "needle", path: "src" }, false, false) as never,
	);
	const collapsedLines = plain(snapCollapsed.render(80));
	assert.ok(collapsedLines.some((line) => line.includes("2 matches")));
	assert.equal(
		collapsedLines.some((line) => line.includes('grep "needle"')),
		false,
	);
	assert.ok(bgTokens.includes("toolSuccessBg"));

	const snapExpanded = grepDef.renderResult(
		{ content: [{ type: "text", text: "src/b.ts:2:needle\nsrc/c.ts:5:needle" }], details: {} } as never,
		{ expanded: true, isPartial: false },
		spyTheme,
		exportCtx("export-grep-2", { pattern: "needle", path: "src" }, true, false) as never,
	);
	assert.ok(plain(snapExpanded.render(80)).some((line) => line.includes("src/b.ts:2:needle")));

	// Exercise error badge, success badge (powershell without duration), and head-less preview export rows.
	const errState = {};
	grepDef
		.renderCall(
			{ pattern: "missing", path: "src" } as never,
			spyTheme,
			exportCtx("export-err", { pattern: "missing", path: "src" }, false, true, false, errState) as never,
		)
		.render(80);
	const errResult = grepDef.renderResult(
		{ content: [{ type: "text", text: "rg failed" }], details: {} } as never,
		{ expanded: false, isPartial: false },
		spyTheme,
		exportCtx("export-err", { pattern: "missing", path: "src" }, false, false, true, errState) as never,
	);
	assert.deepEqual(plain(errResult.render(80)), ["✗ rg failed"]);

	const psDef = resolveTool("powershell", () => createPowerShellToolDefinition(cwd));
	assert.ok(psDef?.renderCall && psDef.renderResult);
	const psState = {};
	const psCall = plain(
		psDef
			.renderCall(
				{ command: "echo ok" } as never,
				spyTheme,
				exportCtx("export-ps", { command: "echo ok" }, false, true, false, psState) as never,
			)
			.render(80),
	);
	assert.equal(
		psCall.some((line) => line.includes("running")),
		false,
	);
	const psCollapsed = plain(
		psDef
			.renderResult(
				{ content: [{ type: "text", text: "ok" }], details: {} } as never,
				{ expanded: false, isPartial: false },
				spyTheme,
				exportCtx("export-ps", { command: "echo ok" }, false, false, false, psState) as never,
			)
			.render(80),
	);
	assert.deepEqual(psCollapsed, ["✓"]);

	const previewCfg = createDefaultConfig();
	previewCfg.tools.custom_preview_tool = { mode: "preview" };
	setConfig(previewCfg);
	const customDef = resolver("custom_preview_tool", () => undefined);
	assert.ok(customDef?.renderCall && customDef.renderResult);
	const customState = {};
	const customCall = plain(
		customDef
			.renderCall(
				{ query: "notes" } as never,
				spyTheme,
				exportCtx("export-custom", { query: "notes" }, false, true, false, customState) as never,
			)
			.render(80),
	);
	assert.equal(
		customCall.some((line) => line.includes("running")),
		false,
	);
	const customCollapsed = plain(
		customDef
			.renderResult(
				{ content: [{ type: "text", text: "matched chunk" }], details: {} } as never,
				{ expanded: false, isPartial: false },
				spyTheme,
				exportCtx("export-custom", { query: "notes" }, false, false, false, customState) as never,
			)
			.render(80),
	);
	assert.deepEqual(customCollapsed, ["matched chunk"]);

	// Under "quiet" (compact default) and whitespace-only errors, /export keeps a non-empty collapsible badge.
	setConfig(presetConfig("quiet"));
	const quietDef = resolver("custom_quiet_tool", () => undefined);
	assert.ok(quietDef?.renderCall && quietDef.renderResult);
	try {
		const quietState = {};
		quietDef
			.renderCall(
				{ query: "notes" } as never,
				spyTheme,
				exportCtx("export-quiet", { query: "notes" }, false, true, false, quietState) as never,
			)
			.render(80);
		const quietCollapsed = plain(
			quietDef
				.renderResult(
					{ content: [{ type: "text", text: "matched chunk" }], details: {} } as never,
					{ expanded: false, isPartial: false },
					spyTheme,
					exportCtx("export-quiet", { query: "notes" }, false, false, false, quietState) as never,
				)
				.render(80),
		);
		assert.deepEqual(quietCollapsed, ["✓"]);

		const blankErrState = {};
		quietDef
			.renderCall(
				{ query: "bad" } as never,
				spyTheme,
				exportCtx("export-blank-err", { query: "bad" }, false, true, false, blankErrState) as never,
			)
			.render(80);
		const blankErrCollapsed = plain(
			quietDef
				.renderResult(
					{ content: [{ type: "text", text: "   " }], details: {} } as never,
					{ expanded: false, isPartial: false },
					spyTheme,
					exportCtx("export-blank-err", { query: "bad" }, false, false, true, blankErrState) as never,
				)
				.render(80),
		);
		assert.deepEqual(blankErrCollapsed, ["✗ failed"]);
	} finally {
		setConfig(createDefaultConfig());
	}

	// Non-snapshot collapsed renderResult keeps its standalone title row.
	const nonSnapLines = plain(
		grepDef
			.renderResult(
				{ content: [{ type: "text", text: "src/d.ts:1:z" }], details: {} } as never,
				{ expanded: false, isPartial: false },
				spyTheme,
				{
					cwd,
					args: { pattern: "z", path: "src" },
					toolCallId: "direct-collapsed-result",
					invalidate: () => {},
					lastComponent: undefined,
					state: {},
					executionStarted: false,
					argsComplete: true,
					isPartial: false,
					expanded: false,
					isError: false,
					outputPad: 1,
				} as never,
			)
			.render(80),
	);
	assert.ok(nonSnapLines.some((line) => line.includes('Searched "z"') && line.includes("1 match")));

	// Live grouped member and tracked callbacks remain intact after /export snapshots.
	assert.equal(activeGroup(memberOf("export-grep-2"))?.members.length, 2);
	const { repaintRenderedRows } = await import("../src/grouping.ts");
	repaintRenderedRows();
	assert.ok(liveInvalidates > 0 || groupInvalidates > 0);

	// An off-branch/untracked tool call rendered via /export must not create a group member.
	const offBranchState = {};
	const offBranchCall = grepDef.renderCall(
		{ pattern: "off", path: "src" } as never,
		spyTheme,
		exportCtx("export-off-branch", { pattern: "off", path: "src" }, false, true, false, offBranchState) as never,
	);
	offBranchCall.render(80);
	assert.equal(memberOf("export-off-branch"), undefined);

	// Interactive renders with executionStarted=true before argsComplete/settlement are not snapshots.
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	assert.ok(definition?.renderCall);
	const partialInteractive = new ToolExecutionComponent(
		"read",
		"interactive-started",
		{ path: "c.ts" },
		{ outputPad: 1 },
		definition,
		ui,
		cwd,
	);
	partialInteractive.markExecutionStarted();
	partialInteractive.render(80);
	assert.ok(memberOf("interactive-started"));
	definition.renderCall({ path: "settled.ts" } as never, spyTheme, {
		cwd,
		args: { path: "settled.ts" },
		toolCallId: "settled-non-snapshot",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		isError: false,
		outputPad: 1,
	} as never);
	assert.ok(memberOf("settled-non-snapshot"));
	resetGrouping();
});

test("a one-line read names its line once in the collapsed row and the expanded member", async () => {
	resetGrouping();
	const definition = resolveTool("read", () => createReadToolDefinition(cwd));
	const oneLine = { content: [{ type: "text", text: "first\n\n[215 more lines in file. Use offset=2 to continue.]" }] };
	const single = createComponent("read", { path: "a.ts", limit: 1 }, oneLine, { definition });
	// Pi says in prose how many lines remain, and nothing in the result states the file size.
	assert.equal(plain(single.render(80))[1], "● Read a.ts · L1");

	createComponent(
		"read",
		{ path: "b.ts", offset: 7, limit: 1 },
		{ content: [{ type: "text", text: "seventh" }] },
		{
			definition,
		},
	);
	await tick();
	single.setExpanded(true);
	const lines = plain(single.render(80));
	assert.ok(lines.includes("✓ read a.ts · L1"), lines.join("\n"));
	assert.ok(lines.includes("✓ read b.ts · L7"), lines.join("\n"));
	// The continuation notice Pi appended stays in the expanded body.
	assert.ok(lines.some((line) => line.includes("215 more lines in file")));
});

test("collapsed validation failure row shows the first detail line while expanded keeps the full error", () => {
	resetGrouping();
	const definition = resolveTool("update_steps", () => undefined);
	const errorText = [
		'Validation failed for tool "update_steps":',
		'  - steps.1.status: expected "pending"',
		"",
		"Received arguments:",
		'{"steps":[{"title":"a","status":"blocked"}]}',
	].join("\n");
	const component = createComponent(
		"update_steps",
		{ steps: [{ title: "a", status: "blocked" }] },
		{ content: [{ type: "text", text: errorText }] },
		{ definition, error: true },
	);

	const collapsed = plain(component.render(100));
	assert.ok(
		collapsed.some((line) => line.includes('update_steps: steps.1.status: expected "pending"')),
		collapsed.join("\n"),
	);
	assert.ok(
		collapsed.every((line) => !line.includes('Validation failed for tool "update_steps":')),
		collapsed.join("\n"),
	);

	component.setExpanded(true);
	const expanded = plain(component.render(100));
	assert.ok(
		expanded.some((line) => line.includes('Validation failed for tool "update_steps":')),
		expanded.join("\n"),
	);
	assert.ok(
		expanded.some((line) => line.includes('steps.1.status: expected "pending"')),
		expanded.join("\n"),
	);
	assert.ok(
		expanded.some((line) => line.includes("Received arguments:")),
		expanded.join("\n"),
	);
});
