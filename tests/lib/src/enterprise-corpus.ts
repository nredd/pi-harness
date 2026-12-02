import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The conformance corpus for `<agentDir>/enterprise.local.json`, shared with `pi_release.enterprise_local`. */
export const ENTERPRISE_CORPUS_DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"../tests/fixtures/enterprise-local",
);

export const MANIFEST_NAME = "enterprise.local.json";

/** One `cases.json` entry: how to lay the case out and what every reader must conclude. */
export interface EnterpriseCase {
	name: string;
	/** Fixture file under the corpus directory; `null` for absent, directory and `bytes_hex` cases. */
	file: string | null;
	/** Hex of the exact bytes to write, for contents that must never be committed raw (invalid UTF-8, BOM). */
	bytes_hex?: string;
	kind: "absent" | "directory" | "file" | "symlink";
	/** Octal mode string, or `null` when nothing is created. */
	mode: string | null;
	verdict: "absent" | "valid" | "invalid";
	/** The fixed reason an invalid manifest is refused for; `null` otherwise. */
	reason: string | null;
	/** `subagents.modelAliases` as the session-kit title reader resolves them. */
	aliases: Record<string, string[]>;
}

/** Every corpus case, in `cases.json` order. */
export function enterpriseCases(): EnterpriseCase[] {
	return (JSON.parse(readFileSync(join(ENTERPRISE_CORPUS_DIR, "cases.json"), "utf8")) as { cases: EnterpriseCase[] })
		.cases;
}

/** Parsed fixture JSON of a case with a `file`; only valid for cases whose bytes are JSON. */
export function enterpriseFixtureJson(entry: EnterpriseCase): unknown {
	return JSON.parse(readFileSync(join(ENTERPRISE_CORPUS_DIR, entry.file as string), "utf8"));
}

/** Lay a case out as `<agentDir>/enterprise.local.json` (an empty `agentDir` is required; POSIX modes). */
export function materializeEnterpriseCase(entry: EnterpriseCase, agentDir: string): void {
	const path = join(agentDir, MANIFEST_NAME);
	if (entry.kind === "absent") return;
	if (entry.kind === "directory") {
		mkdirSync(path, { mode: 0o700 });
		return;
	}
	const bytes =
		entry.bytes_hex === undefined
			? readFileSync(join(ENTERPRISE_CORPUS_DIR, entry.file as string))
			: Buffer.from(entry.bytes_hex, "hex");
	const mode = Number.parseInt(entry.mode as string, 8);
	if (entry.kind === "symlink") {
		const target = join(agentDir, "target.json");
		writeFileSync(target, bytes);
		chmodSync(target, mode);
		symlinkSync(target, path);
		return;
	}
	writeFileSync(path, bytes);
	chmodSync(path, mode);
}
