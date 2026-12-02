/** Shared fixtures for the `toMatchObject` guard tests: real sources written to a temp root and scanned by `tsgo`. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";
import { makeTestTempDir } from "../../tests/lib/src/temp-dir.ts";
import { checkFiles } from "../check-test-matchers.ts";

/** Write `sources` under a fresh root, removed when the current test finishes, and return it. */
export function fixture(sources: Record<string, string>): string {
	const root = makeTestTempDir("pi-test-matchers-fixture-", onTestFinished);
	for (const [name, text] of Object.entries(sources)) {
		const path = join(root, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	}
	return root;
}

/** The findings for `sources` (every file by default). */
export async function scanAll(sources: Record<string, string>, names = Object.keys(sources)): Promise<string[]> {
	return await checkFiles(fixture(sources), names);
}

/** The findings for one source, by default named `a.test.ts`. */
export async function scan(source: string, name = "a.test.ts"): Promise<string[]> {
	return await scanAll({ [name]: source });
}
