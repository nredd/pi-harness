import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it, onTestFinished } from "vitest";
import { walkUp } from "../../src/core/index.ts";

const marked = (dir: string) => (existsSync(join(dir, "marker")) ? dir : undefined);

it("finds the nearest marker, stops after a .git boundary, and ends at the filesystem root", () => {
	const top = makeTestTempDir("pi-dev-tools-walkup-", onTestFinished);
	const repo = join(top, "repo");
	const deep = join(repo, "a", "b");
	mkdirSync(deep, { recursive: true });
	mkdirSync(join(repo, ".git"));
	writeFileSync(join(top, "marker"), "");
	expect(walkUp(deep, marked)).toBeUndefined();
	writeFileSync(join(repo, "a", "marker"), "");
	expect(walkUp(deep, marked)).toBe(realpathSync(join(repo, "a")));
	expect(walkUp("/", () => undefined)).toBeUndefined();
	expect(walkUp(join(top, "missing"), marked)).toBeUndefined();
});
