import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import {
	ENTERPRISE_CORPUS_DIR,
	enterpriseCases,
	enterpriseFixtureJson,
	MANIFEST_NAME,
	materializeEnterpriseCase,
} from "../src/enterprise-corpus.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

function layout(name: string) {
	const entry = enterpriseCases().find((candidate) => candidate.name === name);
	if (!entry) throw new Error(`no corpus case ${name}`);
	const dir = makeTestTempDir("pi-test-lib-corpus-", onTestFinished);
	materializeEnterpriseCase(entry, dir);
	return { entry, dir, path: join(dir, MANIFEST_NAME) };
}

test("every case names a file that exists and a verdict-consistent reason", () => {
	const cases = enterpriseCases();
	expect(new Set(cases.map((entry) => entry.name)).size).toBe(cases.length);
	for (const entry of cases) {
		const needsFile = (entry.kind === "file" || entry.kind === "symlink") && entry.bytes_hex === undefined;
		expect(entry.file !== null).toBe(needsFile);
		if (entry.file !== null) expect(readFileSync(join(ENTERPRISE_CORPUS_DIR, entry.file)).length).toBeGreaterThan(0);
		expect(entry.reason === null).toBe(entry.verdict !== "invalid");
	}
});

test("absent creates nothing", () => {
	const { path } = layout("absent");
	expect(() => lstatSync(path)).toThrow();
});

test("directory creates an owner-only directory", () => {
	const { path } = layout("directory");
	expect(lstatSync(path).isDirectory()).toBe(true);
});

test.skipIf(process.platform === "win32")("file copies the fixture with the case's mode", () => {
	const { entry, path } = layout("mode_0644");
	expect(lstatSync(path).mode & 0o777).toBe(0o644);
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(enterpriseFixtureJson(entry));
});

test.skipIf(process.platform === "win32")("symlink points at an owner-only copy", () => {
	const { dir, path } = layout("symlink");
	expect(lstatSync(path).isSymbolicLink()).toBe(true);
	expect(readlinkSync(path)).toBe(join(dir, "target.json"));
	expect(lstatSync(join(dir, "target.json")).mode & 0o777).toBe(0o600);
});

test.skipIf(process.platform === "win32")("bytes_hex cases write the exact bytes, never a fixture file", () => {
	const { entry, path } = layout("non_utf8");
	expect(entry.file).toBeNull();
	expect(readFileSync(path)).toEqual(Buffer.from(entry.bytes_hex as string, "hex"));
	expect(() => new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path))).toThrow();
	expect(readFileSync(layout("bom").path).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
});
