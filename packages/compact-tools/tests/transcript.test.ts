import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBashToolDefinition, type ExtensionAPI, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { createHarness } from "@nredd/pi-test-lib/harness";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeEach, onTestFinished, test } from "vitest";
import { createDefaultConfig, type DisplayMode, setConfig } from "../src/config.ts";
import { resetGrouping } from "../src/grouping.ts";
import registerCompactTools from "../src/index.ts";
import { compactToolsResolver } from "../src/render/compact.ts";
import { setBlockRows } from "../src/runtime.ts";
import {
	isTranscriptRowsQuery,
	markCompactRenderers,
	TRANSCRIPT_ROWS_QUERY_EVENT,
	type TranscriptOptions,
	type TranscriptRowsQuery,
	type TranscriptSession,
	unwrapCompactRenderers,
} from "../src/transcript.ts";

beforeEach(() => {
	setConfig(createDefaultConfig());
	setBlockRows(new Map());
	resetGrouping({ repaint: false });
});

function renderers(): ToolRenderers {
	return { renderCall: () => new Text("call", 0, 0), renderResult: () => new Text("result", 0, 0) };
}

/** What compact-tools marked its renderers with before the mark carried the base. */
function markedByEarlierRelease(): ToolRenderers {
	const marked = renderers();
	Object.defineProperty(marked, Symbol.for("pi-compact-tools.renderer"), { value: true });
	return marked;
}

/** Resolve `toolName` over `base` and require the compact layer to come off again. */
function assertRoundTrip(toolName: string, base: ToolRenderers | undefined): void {
	const wrapped = compactToolsResolver(toolName, () => base);
	assert.ok(wrapped && wrapped !== base, `${toolName} is wrapped`);
	assert.equal(unwrapCompactRenderers(wrapped, renderers()), base);
	// Another compact-tools copy, or another pass of the same one, adds no second layer.
	assert.equal(
		compactToolsResolver(toolName, () => wrapped),
		wrapped,
	);
}

test("unmarked renderers stay, a mark gives its base, and an earlier mark gives the merged renderers", () => {
	const plain = renderers();
	const merged = renderers();
	assert.equal(unwrapCompactRenderers(plain, merged), plain);
	assert.equal(unwrapCompactRenderers(undefined, merged), undefined);

	const base = renderers();
	const marked = renderers();
	markCompactRenderers(marked, base);
	assert.equal(unwrapCompactRenderers(marked, merged), base);
	assert.deepEqual(Object.keys(marked), ["renderCall", "renderResult"]);
	const bare = renderers();
	markCompactRenderers(bare, undefined);
	assert.equal(unwrapCompactRenderers(bare, merged), undefined);

	const earlier = markedByEarlierRelease();
	assert.equal(unwrapCompactRenderers(earlier, merged), merged);
	assert.equal(
		compactToolsResolver("read", () => earlier),
		earlier,
	);
});

test("a compact renderer unwraps to the exact renderers it wrapped in every density", () => {
	const densities: [string, DisplayMode][] = [
		["read", "compact"],
		["read", "preview"],
		["edit", "diff"],
	];
	for (const [toolName, mode] of densities) {
		const config = createDefaultConfig();
		config.tools[toolName] = { mode };
		setConfig(config);
		assertRoundTrip(toolName, renderers());
		assertRoundTrip(toolName, { ...renderers(), renderShell: "self" });
		assertRoundTrip(toolName, undefined);
	}

	// A native row has no layer to remove.
	const config = createDefaultConfig();
	config.tools.read = { mode: "native" };
	setConfig(config);
	const base = renderers();
	const native = compactToolsResolver("read", () => base);
	assert.equal(native, base);
	assert.equal(unwrapCompactRenderers(native, undefined), base);
});

test("a block row unwraps to the exact renderers it wrapped", () => {
	setBlockRows(new Map([["Agent", () => true]]));
	assertRoundTrip("Agent", renderers());
	assertRoundTrip("Agent", { renderCall: renderers().renderCall });
	assertRoundTrip("Agent", undefined);
});

test("a session with compact-tools unwraps to what Pi would have drawn", async () => {
	const { dir: cwd, remove } = makeOwnedTempDir("compact-tools-transcript-");
	onTestFinished(remove);
	let pi: ExtensionAPI | undefined;
	const harness = await createHarness({
		cwd,
		extensionFactories: [
			registerCompactTools,
			(api) => {
				pi = api;
			},
		],
	});
	onTestFinished(() => harness.cleanup());

	// The stock session and `pi` satisfy what a painter is opened with.
	const session: TranscriptSession = harness.session;
	const host: TranscriptOptions["host"] = pi as ExtensionAPI;
	assert.equal(typeof host.getSettings, "function");

	const base = createBashToolDefinition(cwd) as ToolRenderers;
	const resolved = session.extensionRunner.resolveToolRenderers("bash", () => base);
	assert.notEqual(resolved, base);
	assert.equal(unwrapCompactRenderers(resolved, undefined), base);
});

test("only a complete v1 rows query is accepted", () => {
	const query: TranscriptRowsQuery = {
		version: 1,
		source: {
			sessionManager: { buildContextEntries: () => [], getLeafId: () => null, getEntry: () => undefined },
			drawsEntry: () => true,
			capResult: (result) => result,
		},
		provide() {},
	};
	assert.equal(isTranscriptRowsQuery(query), true);
	const { source } = query;
	for (const invalid of [
		undefined,
		null,
		1,
		{},
		{ ...query, version: 2 },
		{ ...query, provide: undefined },
		{ ...query, source: undefined },
		{ ...query, source: { ...source, drawsEntry: undefined } },
		{ ...query, source: { ...source, capResult: undefined } },
		{ ...query, source: { ...source, sessionManager: undefined } },
		{ ...query, source: { ...source, sessionManager: { ...source.sessionManager, getEntry: undefined } } },
	]) {
		assert.equal(isTranscriptRowsQuery(invalid), false);
	}
});

test("the runtime builder inlines the export and the bundled copy shares the mark", async () => {
	const owned = makeOwnedTempDir("compact-tools-bundle-");
	onTestFinished(owned.remove);
	// The builder compares real paths, and macOS puts its temp directory behind a symlink.
	const dir = realpathSync(owned.dir);
	const scope = join(dir, "node_modules", "@nredd");
	mkdirSync(scope, { recursive: true });
	mkdirSync(join(dir, "src"));
	symlinkSync(fileURLToPath(new URL("..", import.meta.url)), join(scope, "pi-compact-tools"), "dir");
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@fixture/consumer", type: "module" }));
	writeFileSync(
		join(dir, "src", "index.ts"),
		'export * from "@nredd/pi-compact-tools/transcript";\n// consumer entry\n',
	);

	// The builder is plain JavaScript without declarations, so its shape is stated here.
	const builder = (await import(
		pathToFileURL(fileURLToPath(new URL("../../test-lib/src/runtime-builder.mjs", import.meta.url))).href
	)) as {
		createRuntimeBuilder(options: { packageRoot: string; temporaryPrefix: string; banner: string; inline: string[] }): {
			buildRuntime(): Promise<unknown>;
		};
	};
	await builder
		.createRuntimeBuilder({
			packageRoot: dir,
			temporaryPrefix: ".pi-fixture",
			banner: "// transcript fixture",
			inline: ["@nredd/pi-compact-tools/transcript"],
		})
		.buildRuntime();

	const output = join(dir, "dist", "index.ts");
	assert.doesNotMatch(readFileSync(output, "utf8"), /from "@nredd\//);
	const bundled = (await import(pathToFileURL(output).href)) as typeof import("../src/transcript.ts");
	assert.equal(bundled.TRANSCRIPT_ROWS_QUERY_EVENT, TRANSCRIPT_ROWS_QUERY_EVENT);
	assert.notEqual(bundled.unwrapCompactRenderers, unwrapCompactRenderers, "a second copy of the module");
	const base = renderers();
	assert.equal(
		bundled.unwrapCompactRenderers(
			compactToolsResolver("read", () => base),
			undefined,
		),
		base,
	);
});
