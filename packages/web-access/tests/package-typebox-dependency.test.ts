import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "vitest";

const repoRoot = resolve(new URL("..", import.meta.url).pathname);

test("packed payload ships sources and the MCP bin, and keeps typebox a peer (hosted by pi at runtime)", () => {
	execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] });
	const packOutput = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
		cwd: repoRoot,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const [{ files }] = JSON.parse(packOutput);
	const packedFiles: string[] = files.map((file: { path: string }) => file.path);
	for (const required of ["src/index.ts", "dist/mcp-cli.js", "CHANGELOG.md", "README.md", "LICENSE"]) {
		assert.ok(packedFiles.includes(required), `${required} missing from the packed payload`);
	}
	assert.ok(!packedFiles.some((path) => path.startsWith("skills/")));
	assert.ok(!packedFiles.some((path) => path.startsWith("tests/")));
	// Pi installs packages without peers and hosts typebox itself, so the package must not ship a private copy.
	const manifest = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"));
	assert.equal(manifest.peerDependencies?.typebox, "*");
	assert.equal(manifest.dependencies?.typebox, undefined);
	assert.equal(manifest.bin["pi-web-access-mcp"], "dist/mcp-cli.js");
});
