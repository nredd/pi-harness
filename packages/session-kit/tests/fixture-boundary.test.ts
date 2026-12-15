/** Exercise the bundled module graph, not a text search over just the fixture's direct imports. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);

/** Follow owned helper modules while treating the public host packages as external SDK boundaries. */
async function fixtureGraph(name: string, options: { injectFork?: boolean } = {}) {
	return build({
		entryPoints: [fileURLToPath(new URL(`./fixtures/${name}.ts`, import.meta.url))],
		bundle: true,
		platform: "node",
		format: "esm",
		packages: "external",
		write: false,
		metafile: true,
		logLevel: "silent",
		plugins: [
			{
				name: "public-sdk-only",
				setup(builder) {
					if (options.injectFork)
						builder.onLoad({ filter: /packages[\\/]test-lib[\\/]dist[\\/]interactive\.js$/ }, ({ path }) => ({
							loader: "ts",
							resolveDir: dirname(path),
							contents: `${readFileSync(path, "utf8")}\nimport "@earendil-works/pi-coding-agent/testing/interactive";`,
						}));
					builder.onResolve({ filter: /^@earendil-works\/.*\/testing(?:\/|$)/ }, (args) => ({
						errors: [{ text: `fork-only testing export: ${args.path}` }],
					}));
					builder.onResolve({ filter: /^@nredd\/pi-test-lib\// }, (args) => ({
						path: require.resolve(args.path),
					}));
				},
			},
		],
	});
}

it("headless fixtures traverse real shared helpers without importing fork testing exports", async () => {
	const graph = await fixtureGraph("session");
	const inputs = Object.keys(graph.metafile.inputs);
	expect(inputs.some((path) => path.endsWith("test-lib/dist/harness.js"))).toBe(true);
	expect(inputs.some((path) => path.endsWith("test-lib/dist/faux.js"))).toBe(true);
	expect(inputs.some((path) => path.endsWith("fixtures/terminal.ts"))).toBe(false);
});

it("rejects an injected fork terminal import", async () => {
	await expect(fixtureGraph("terminal", { injectFork: true })).rejects.toMatchObject({
		errors: [{ text: "fork-only testing export: @earendil-works/pi-coding-agent/testing/interactive" }],
	});
});

it("terminal fixtures reach the shared harness without fork testing exports", async () => {
	const { metafile } = await fixtureGraph("terminal");
	const inputs = Object.keys(metafile.inputs);
	expect(
		Object.values(metafile.inputs)
			.flatMap((input) => input.imports.map((edge) => edge.path))
			.filter((path) => path.startsWith("@earendil-works/") && path.includes("/testing")),
	).toEqual([]);
	expect(inputs.some((path) => path.endsWith("test-lib/dist/interactive.js"))).toBe(true);
	expect(inputs.some((path) => path.endsWith("test-lib/dist/harness.js"))).toBe(true);
});
