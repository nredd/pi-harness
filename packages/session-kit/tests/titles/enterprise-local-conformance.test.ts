import { chmodSync, copyFileSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, onTestFinished } from "vitest";
import { loadModelAliases } from "../../src/titles/aliases.ts";

/** One shared corpus: `pi_release.enterprise_local` and the subagents reader run the same cases. */
const CORPUS = join(dirname(fileURLToPath(import.meta.url)), "../../../../tests/lib/tests/fixtures/enterprise-local");

interface Case {
	name: string;
	file: string | null;
	kind: "absent" | "directory" | "file" | "symlink";
	mode: string | null;
	verdict: "absent" | "valid" | "invalid";
	aliases: Record<string, string[]>;
}

const cases = (JSON.parse(readFileSync(join(CORPUS, "cases.json"), "utf8")) as { cases: Case[] }).cases;

describe.skipIf(process.platform === "win32")("enterprise.local.json conformance corpus (aliases)", () => {
	// This reader consumes only `subagents.modelAliases`; every non-valid case must yield none.
	it.each(cases)("$name -> aliases for a $verdict manifest", (entry) => {
		const agentDir = makeTestTempDir("kit-enterprise-corpus-", onTestFinished);
		const path = join(agentDir, "enterprise.local.json");
		if (entry.kind === "symlink") {
			const target = join(agentDir, "target.json");
			copyFileSync(join(CORPUS, entry.file as string), target);
			chmodSync(target, Number.parseInt(entry.mode as string, 8));
			symlinkSync(target, path);
		} else if (entry.kind === "directory") {
			mkdirSync(join(agentDir, "enterprise.local.json"), { mode: 0o700 });
		} else if (entry.kind === "file") {
			copyFileSync(join(CORPUS, entry.file as string), path);
			chmodSync(path, Number.parseInt(entry.mode as string, 8));
		}
		expect(loadModelAliases(agentDir)).toEqual(entry.aliases);
	});
});
