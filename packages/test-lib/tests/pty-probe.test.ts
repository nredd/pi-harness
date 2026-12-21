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
	const source = `
import * as sampler from "@nredd/pi-resource-sampler";
console.log("PTY_PROBE_OK=" + (typeof sampler === "object"));
`;
	await bundleWorkspaceProbe({ source, outFile: probeFile, repoRoot });
	// Re-bundling into the same directory reuses the existing node_modules symlink.
	await bundleWorkspaceProbe({ source, outFile: probeFile, repoRoot });

	const output = runInPty(process.execPath, [probeFile], { repoRoot });
	expect(output).toContain("PTY_PROBE_OK=true");
}, 25_000);
