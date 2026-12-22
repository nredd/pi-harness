import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { makeTestTempDir } from "../src/temp-dir.ts";

interface RuntimeBuilder {
	buildRuntime(): Promise<unknown>;
}

interface BuilderOptions {
	packageRoot: string;
	temporaryPrefix: string;
	banner: string;
	inline?: readonly string[];
}

/** The builder is plain JavaScript without declarations, so its shape is stated here. */
async function builderFor(packageRoot: string, inline?: readonly string[]): Promise<RuntimeBuilder> {
	const module = (await import(pathToFileURL(join(import.meta.dirname, "..", "src", "runtime-builder.mjs")).href)) as {
		createRuntimeBuilder(options: BuilderOptions): RuntimeBuilder;
	};
	return module.createRuntimeBuilder({
		packageRoot,
		temporaryPrefix: ".pi-test-lib",
		banner: "// runtime builder fixture",
		inline,
	});
}

test("bundles only the exported workspace specifiers named in `inline` and refuses any other file outside the package", async () => {
	const workspace = makeTestTempDir("pi-test-lib-builder-", onTestFinished);
	const root = join(workspace, "consumer");
	const owner = join(workspace, "owner");
	const entry = join(root, "src", "index.ts");
	const built = () => readFileSync(join(root, "dist", "index.ts"), "utf8");
	mkdirSync(join(root, "src"), { recursive: true });
	mkdirSync(join(root, "node_modules", "@fixture"), { recursive: true });
	mkdirSync(join(owner, "src"), { recursive: true });
	writeFileSync(
		join(owner, "package.json"),
		JSON.stringify({
			name: "@fixture/owner",
			type: "module",
			exports: { "./row": "./src/row.ts", "./esm": { import: "./src/esm.ts" } },
		}),
	);
	writeFileSync(join(owner, "src", "row.ts"), 'export const row = "shared row";\n');
	writeFileSync(join(owner, "src", "esm.ts"), 'export const esm = "esm only";\n');
	writeFileSync(join(owner, "src", "other.ts"), 'export const other = "not shared";\n');
	symlinkSync(owner, join(root, "node_modules", "@fixture", "owner"), "dir");
	const inline = ["@fixture/owner/row", "@fixture/owner/esm"];

	writeFileSync(
		entry,
		'import { row } from "@fixture/owner/row";\nimport { esm } from "@fixture/owner/esm";\nimport { peer } from "@fixture/peer";\nexport const use = [row, esm, peer];\n',
	);
	await (await builderFor(root, inline)).buildRuntime();
	expect(built()).toContain('"shared row"');
	expect(built()).toContain('"esm only"');
	expect(built()).not.toContain("@fixture/owner");
	// A package that is not named stays external.
	expect(built()).toContain('from "@fixture/peer"');

	// A subpath missing from the owner's `exports` map is refused even if named in `inline`.
	writeFileSync(entry, 'export { other } from "@fixture/owner/other";\n');
	await expect((await builderFor(root, ["@fixture/owner/other"])).buildRuntime()).rejects.toThrow();

	// A sibling file the option does not name is refused, and the earlier output stays in place.
	writeFileSync(
		entry,
		'export { row } from "@fixture/owner/row";\nexport { other } from "../../owner/src/other.ts";\n',
	);
	const before = built();
	await expect((await builderFor(root, inline)).buildRuntime()).rejects.toThrow(
		"Bundled input outside the package: /../owner/src/other.ts",
	);
	expect(built()).toBe(before);

	// Without the option the same specifier is an ordinary external package.
	writeFileSync(entry, 'export { row } from "@fixture/owner/row";\n');
	await (await builderFor(root)).buildRuntime();
	expect(built()).toContain('from "@fixture/owner/row"');
	expect(built()).not.toContain('"shared row"');
});
