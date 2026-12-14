import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { freshImport } from "./fixtures/harness.ts";

type Mod = typeof import("../src/github-api.ts");
type Result = { err?: Error | null; stdout?: string };

const world = {
	calls: [] as { args: string[]; options: Record<string, unknown> }[],
	respond: ((): Result => ({ stdout: "" })) as (args: string[]) => Result,
};

beforeEach(() => {
	world.calls = [];
	world.respond = () => ({ stdout: "" });
	vi.doMock("node:child_process", () => ({
		execFile: (
			_cmd: string,
			args: string[],
			options: Record<string, unknown>,
			callback: (err: Error | null, stdout: string) => void,
		) => {
			world.calls.push({ args, options });
			const { err = null, stdout = "" } = world.respond(args);
			callback(err, stdout);
		},
	}));
});

afterEach(() => {
	vi.doUnmock("node:child_process");
});

const load = () => freshImport<Mod>("github-api.ts");
const b64 = (text: string) => Buffer.from(text).toString("base64");
const INFO = { owner: "o", repo: "r", type: "root" } as any;
const gh = (map: (args: string[]) => Result | undefined) => {
	world.respond = (args) => {
		if (args[0] === "--version") return {};
		return map(args) ?? { err: new Error("unrouted") };
	};
};

test("checkGhAvailable caches a result and passes the signal through", async () => {
	const { checkGhAvailable } = await load();
	const controller = new AbortController();
	assert.equal(await checkGhAvailable(controller.signal), true);
	assert.equal(world.calls[0].options.signal, controller.signal);
	assert.equal(await checkGhAvailable(), true);
	assert.equal(world.calls.length, 1);
});

test("checkGhAvailable reports a missing binary and does not cache an aborted probe", async () => {
	const { checkGhAvailable } = await load();
	const controller = new AbortController();
	world.respond = () => {
		controller.abort();
		return { err: new Error("aborted") };
	};
	assert.equal(await checkGhAvailable(controller.signal), false);
	world.respond = () => ({ err: new Error("ENOENT") });
	assert.equal(await checkGhAvailable(), false);
	assert.equal(world.calls.length, 2);
	assert.equal("signal" in world.calls[1].options, false);
	assert.equal(await checkGhAvailable(), false);
	assert.equal(world.calls.length, 2);
});

test("showGhHint prints once", async () => {
	const { showGhHint } = await load();
	const spy = vi.spyOn(console, "error").mockImplementation(() => {});
	showGhHint();
	showGhHint();
	expect(spy).toHaveBeenCalledTimes(1);
	spy.mockRestore();
});

test("checkRepoSize parses the size and maps failures to null", async () => {
	const { checkRepoSize } = await load();
	gh(() => ({ stdout: " 42\n" }));
	assert.equal(await checkRepoSize("o", "r"), 42);
	gh(() => ({ stdout: "nope" }));
	assert.equal(await checkRepoSize("o", "r"), null);
	gh(() => ({ err: new Error("404") }));
	assert.equal(await checkRepoSize("o", "r"), null);
});

test("every api helper returns null when gh is unavailable", async () => {
	const { checkRepoSize, fetchViaApi } = await load();
	world.respond = () => ({ err: new Error("ENOENT") });
	assert.equal(await checkRepoSize("o", "r"), null);
	assert.equal(await fetchViaApi("u", "o", "r", INFO), null);
	assert.equal(await fetchViaApi("u", "o", "r", { ...INFO, ref: "main" }), null);
	assert.equal(await fetchViaApi("u", "o", "r", { ...INFO, type: "blob", ref: "main", path: "a.ts" }), null);
});

test("fetchViaApi returns null when the default branch cannot be resolved", async () => {
	const { fetchViaApi } = await load();
	gh(() => ({ err: new Error("404") }));
	assert.equal(await fetchViaApi("u", "o", "r", INFO), null);
	gh(() => ({ stdout: "  \n" }));
	assert.equal(await fetchViaApi("u", "o", "r", INFO), null);
});

test("fetchViaApi renders structure and readme for a repo root with a size note", async () => {
	const { fetchViaApi } = await load();
	gh((args) => {
		if (args[1] === "repos/o/r") return { stdout: "trunk\n" };
		if (args[1].startsWith("repos/o/r/git/trees/trunk")) return { stdout: "a.ts\nb.ts\n" };
		if (args[1].startsWith("repos/o/r/readme?ref=trunk")) return { stdout: b64("# Hi") };
	});
	const result = await fetchViaApi("https://github.com/o/r", "o", "r", INFO, "big repo");
	assert.deepEqual(result, {
		url: "https://github.com/o/r",
		title: "o/r",
		content: [
			"big repo",
			"",
			"## Structure",
			"a.ts\nb.ts",
			"",
			"## README.md",
			"# Hi",
			"",
			"This is an API-only view. Clone the repo or use `read`/`bash` for deeper exploration.",
		].join("\n"),
		error: null,
	});
});

test("fetchViaApi truncates long trees and readmes and titles a subpath", async () => {
	const { fetchViaApi } = await load();
	const paths = Array.from({ length: 205 }, (_, i) => `f${i}`);
	gh((args) => {
		if (args[1].includes("/git/trees/")) return { stdout: paths.join("\n") };
		if (args[1].includes("/readme")) return { stdout: b64("x".repeat(100_001)) };
	});
	const result = await fetchViaApi("u", "o", "r", { ...INFO, type: "tree", ref: "dev", path: "src" });
	assert.equal(result?.title, "o/r - src");
	assert.match(result?.content ?? "", /f199\n\.\.\. \(205 total entries\)/);
	assert.doesNotMatch(result?.content ?? "", /f200/);
	assert.match(result?.content ?? "", /x{100000}\n\n\[README truncated at 100K chars\]/);
});

test("fetchViaApi works from the tree alone or the readme alone, and fails when neither exists", async () => {
	const { fetchViaApi } = await load();
	const info = { ...INFO, ref: "main" };
	gh((args) => (args[1].includes("/git/trees/") ? { stdout: "a\n" } : { err: new Error("404") }));
	const treeOnly = await fetchViaApi("u", "o", "r", info);
	assert.doesNotMatch(treeOnly?.content ?? "", /README/);
	assert.match(treeOnly?.content ?? "", /## Structure\na\n/);
	gh((args) => (args[1].includes("/readme") ? { stdout: b64("doc") } : { stdout: "\n" }));
	const readmeOnly = await fetchViaApi("u", "o", "r", info);
	assert.doesNotMatch(readmeOnly?.content ?? "", /Structure/);
	assert.match(readmeOnly?.content ?? "", /## README\.md\ndoc\n/);
	gh(() => ({ err: new Error("404") }));
	assert.equal(await fetchViaApi("u", "o", "r", info), null);
});

test("fetchViaApi returns a blob inline, with a size note, and truncates oversized files", async () => {
	const { fetchViaApi } = await load();
	const info = { ...INFO, type: "blob", ref: "main", path: "src/a.ts" };
	gh(() => ({ stdout: b64("const a = 1;") }));
	const small = await fetchViaApi("u", "o", "r", info, "note");
	assert.deepEqual(small, {
		url: "u",
		title: "o/r - src/a.ts",
		content: "note\n\n## src/a.ts\nconst a = 1;",
		error: null,
	});
	gh(() => ({ stdout: b64("y".repeat(100_001)) }));
	const big = await fetchViaApi("u", "o", "r", info);
	assert.match(big?.content ?? "", /y{100000}\n\n\[File truncated at 100K chars\]$/);
	gh(() => ({ err: new Error("404") }));
	assert.equal(await fetchViaApi("u", "o", "r", info), null);
	gh(() => ({ stdout: "" }));
	assert.equal(await fetchViaApi("u", "o", "r", info), null);
});
