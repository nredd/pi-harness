import * as fs from "node:fs";
import { chmodSync, closeSync, constants, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

import { loadModelAliases, openManifest } from "../../src/titles/aliases.ts";

const MANIFEST = '{"version":1,"subagents":{"modelAliases":{"fast":["example-provider/example-model"]}}}';

beforeEach(() => {
	vi.mocked(fs.readFileSync).mockClear();
});

describe.skipIf(process.platform === "win32")("enterprise.local.json descriptor handling", () => {
	it("never loads a group-readable manifest into memory", () => {
		const dir = makeTestTempDir("kit-aliases-descriptor-", onTestFinished);
		const file = join(dir, "enterprise.local.json");
		writeFileSync(file, MANIFEST);
		chmodSync(file, 0o644);
		expect(loadModelAliases(dir)).toEqual({});
		expect(fs.readFileSync).not.toHaveBeenCalled();
	});

	it("reads an owner-only manifest exactly once", () => {
		const dir = makeTestTempDir("kit-aliases-descriptor-", onTestFinished);
		const file = join(dir, "enterprise.local.json");
		writeFileSync(file, MANIFEST);
		chmodSync(file, 0o600);
		expect(loadModelAliases(dir)).toEqual({ fast: ["example-provider/example-model"] });
		expect(fs.readFileSync).toHaveBeenCalledTimes(1);
	});

	it("lets the kernel refuse a symlink where O_NOFOLLOW exists", () => {
		const dir = makeTestTempDir("kit-aliases-nofollow-", onTestFinished);
		writeFileSync(join(dir, "target.json"), MANIFEST, { mode: 0o600 });
		symlinkSync(join(dir, "target.json"), join(dir, "enterprise.local.json"));
		expect(() => openManifest(join(dir, "enterprise.local.json"), constants.O_NOFOLLOW)).toThrow(/ELOOP|EMLINK/);
		expect(loadModelAliases(dir)).toEqual({});
	});

	describe("without O_NOFOLLOW (injected)", () => {
		function layout() {
			const dir = makeTestTempDir("kit-aliases-nofollow-", onTestFinished);
			const target = join(dir, "target.json");
			writeFileSync(target, MANIFEST);
			chmodSync(target, 0o600);
			const link = join(dir, "link.json");
			symlinkSync(target, link);
			return { target, link };
		}

		it("refuses a symlink explicitly instead of following it", () => {
			expect(() => openManifest(layout().link, undefined)).toThrow("symlink");
		});

		it("still opens a regular file", () => {
			const fd = openManifest(layout().target, undefined);
			expect(fd).toBeGreaterThanOrEqual(0);
			closeSync(fd);
		});
	});
});
