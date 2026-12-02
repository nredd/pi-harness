import { chmodSync, copyFileSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { readEnterpriseLocalManifest } from "../src/enterprise-local.ts";

/** One shared corpus: `pi_release.enterprise_local` and the session-kit alias reader run the same cases. */
const CORPUS = join(dirname(fileURLToPath(import.meta.url)), "../../../tests/lib/tests/fixtures/enterprise-local");

interface Case {
	name: string;
	file: string | null;
	kind: "absent" | "directory" | "file" | "symlink";
	mode: string | null;
	verdict: "absent" | "valid" | "invalid";
}

const cases = (JSON.parse(readFileSync(join(CORPUS, "cases.json"), "utf8")) as { cases: Case[] }).cases;
const posix = process.platform !== "win32";

describe.skipIf(!posix)("enterprise.local.json conformance corpus", () => {
	it.each(cases)("$name -> $verdict", (entry) => {
		const agentDir = makeTestTempDir("subagents-enterprise-corpus-", onTestFinished);
		if (entry.kind === "symlink") {
			const target = join(agentDir, "target.json");
			copyFileSync(join(CORPUS, entry.file as string), target);
			chmodSync(target, Number.parseInt(entry.mode as string, 8));
			symlinkSync(target, join(agentDir, "enterprise.local.json"));
		} else if (entry.kind === "directory") {
			mkdirSync(join(agentDir, "enterprise.local.json"), { mode: 0o700 });
		} else if (entry.kind === "file") {
			const path = join(agentDir, "enterprise.local.json");
			copyFileSync(join(CORPUS, entry.file as string), path);
			chmodSync(path, Number.parseInt(entry.mode as string, 8));
		}
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const manifest = readEnterpriseLocalManifest(agentDir);
			if (entry.verdict === "valid") {
				expect(manifest).toEqual(JSON.parse(readFileSync(join(CORPUS, entry.file as string), "utf8")));
				expect(warn).not.toHaveBeenCalled();
			} else {
				expect(manifest).toBeUndefined();
			}
			if (entry.verdict === "invalid") {
				expect(warn).toHaveBeenCalledOnce();
				const logged = String(warn.mock.calls[0]?.[0]);
				for (const secret of ["example-credential-command", "example.invalid"]) {
					expect(logged).not.toContain(secret);
				}
			}
		} finally {
			warn.mockRestore();
			vi.unstubAllEnvs();
		}
	});
});
