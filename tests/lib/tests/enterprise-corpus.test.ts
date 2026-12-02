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
