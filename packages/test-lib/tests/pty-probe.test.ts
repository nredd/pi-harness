import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { bundleWorkspaceProbe, runInPty } from "../src/pty-probe.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

test("bundleWorkspaceProbe bundles workspace sources and runInPty captures terminal output", async ({
	onTestFinished,
}) => {
	const dir = makeTestTempDir("pty-probe-", onTestFinished);
	const probeFile = join(dir, "probe.mjs");
	const fixture = join(dir, "fixture.ts");
	writeFileSync(fixture, 'export const value = "custom-alias";');
	const source = `
import { value } from "probe-fixture";
console.log("PTY_PROBE_OK=" + value);
`;
	const aliases = { "probe-fixture": fixture };
	await bundleWorkspaceProbe({ source, outFile: probeFile, repoRoot, aliases });
	// Re-bundling into the same directory reuses the existing node_modules symlink.
	await bundleWorkspaceProbe({ source, outFile: probeFile, repoRoot, aliases });

	const output = runInPty(process.execPath, [probeFile], { repoRoot });
	expect(output).toContain("PTY_PROBE_OK=custom-alias");
}, 25_000);
