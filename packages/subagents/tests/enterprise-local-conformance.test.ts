import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	enterpriseCases,
	enterpriseFixtureJson,
	MANIFEST_NAME,
	materializeEnterpriseCase,
} from "@nredd/pi-test-lib/enterprise-corpus";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { readEnterpriseLocalManifest } from "../src/enterprise-local.ts";

/** One shared corpus: `pi_release.enterprise_local` and the session-kit alias reader run the same cases. */
describe.skipIf(process.platform === "win32")("enterprise.local.json conformance corpus", () => {
	it.each(enterpriseCases())("$name -> $verdict", (entry) => {
		// A home whose default agent dir is the case's directory; the env override must not win.
		const homeDir = makeTestTempDir("subagents-enterprise-corpus-", onTestFinished);
		const agentDir = join(homeDir, ".pi", "agent");
		mkdirSync(agentDir, { recursive: true });
		materializeEnterpriseCase(entry, agentDir);
		vi.stubEnv("PI_CODING_AGENT_DIR", "");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const manifest = readEnterpriseLocalManifest(homeDir);
			if (entry.verdict === "valid") {
				expect(manifest).toEqual(enterpriseFixtureJson(entry));
				expect(warn).not.toHaveBeenCalled();
			} else if (entry.verdict === "absent") {
				expect(manifest).toBeUndefined();
				expect(warn).not.toHaveBeenCalled();
			} else {
				expect(manifest).toBeUndefined();
				// Exact text: a fixed reason, never a parser excerpt, errno text or manifest contents.
				expect(warn.mock.calls).toEqual([
					[`[pi-subagents] Ignoring invalid ${join(agentDir, MANIFEST_NAME)}: ${entry.reason}`],
				]);
			}
		} finally {
			warn.mockRestore();
			vi.unstubAllEnvs();
		}
	});

	it("warns a fixed reason, not errno text or the path's cause, when the path cannot be opened", () => {
		const homeDir = makeTestTempDir("subagents-enterprise-corpus-", onTestFinished);
		writeFileSync(join(homeDir, ".pi"), "not a directory");
		vi.stubEnv("PI_CODING_AGENT_DIR", "");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(readEnterpriseLocalManifest(homeDir)).toBeUndefined();
			expect(warn.mock.calls).toEqual([
				[`[pi-subagents] Ignoring invalid ${join(homeDir, ".pi", "agent", MANIFEST_NAME)}: cannot be read`],
			]);
		} finally {
			warn.mockRestore();
			vi.unstubAllEnvs();
		}
	});
});
