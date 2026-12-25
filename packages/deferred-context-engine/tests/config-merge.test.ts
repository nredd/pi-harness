import fs from "node:fs";
import path from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	addAlwaysActive,
	blockedToolsCautionWarnings,
	emptyPinReplaceWarnings,
	hasBlockedConfig,
	heldPins,
	loadConfig,
	mergeConfig,
	packageDefaults,
	persistAlwaysActive,
	recordPins,
	removeBlockedTools,
	stripBlockedConflicts,
	stripDeferredProtectedConflicts,
} from "../src/config.ts";
import { errorMessage } from "../src/decode.ts";

let directory: string;
beforeEach(() => {
	directory = makeTestTempDir("dce-merge-", onTestFinished);
});
afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(directory, { recursive: true, force: true });
});

const defaults = { ...packageDefaults() };

describe("errorMessage", () => {
	it("reads Error messages and stringifies everything else", () => {
		expect(errorMessage(new Error("e"))).toBe("e");
		expect(errorMessage("s")).toBe("s");
	});
});

describe("mergeConfig", () => {
	it("works without a user partial and ignores an invalid lifetime", () => {
		expect(mergeConfig(defaults)).toEqual(defaults);
		expect(mergeConfig(defaults, { promotionLifetime: "bogus" as never }).promotionLifetime).toBe(
			defaults.promotionLifetime,
		);
		expect(mergeConfig(defaults, { promotionLifetime: "session" }).promotionLifetime).toBe("session");
		expect(mergeConfig(defaults, { promotionLifetime: "persist" }).promotionLifetime).toBe("persist");
	});

	it("replaces or extends pin lists and tolerates defaults without lists", () => {
		const bare = { ...defaults } as Record<string, unknown>;
		for (const key of ["alwaysActive", "neverDefer", "blockedTools", "deferredNames", "toolPriority"]) delete bare[key];
		const replaced = mergeConfig(bare, { replaceAlwaysActive: true, replaceBlockedTools: true });
		expect(replaced.alwaysActive).toEqual([]);
		expect(replaced.blockedTools).toEqual([]);
		expect(replaced.toolPriority).toEqual([]);
		expect(mergeConfig(bare, { alwaysActive: ["a"], toolPriority: ["x", "x"] })).toMatchObject({
			alwaysActive: ["a"],
			toolPriority: ["x"],
		});
	});

	it("insists on positive integer defaults and a valid default lifetime", () => {
		expect(() => mergeConfig({ ...defaults, maxSearchResults: 0 })).toThrow(/defaults.maxSearchResults/);
		expect(() => mergeConfig({ ...defaults, promotionLifetime: "x" })).toThrow(/promotionLifetime/);
	});
});

describe("conflict stripping", () => {
	it("accepts missing lists", () => {
		expect(stripDeferredProtectedConflicts(undefined, undefined, undefined)).toEqual({
			deferredNames: [],
			warnings: [],
		});
		expect(stripDeferredProtectedConflicts(["a"], undefined, ["a", "b"]).deferredNames).toEqual(["b"]);
		expect(stripBlockedConflicts(["search_tools", "x"], ["x"], ["x"], ["x"])).toMatchObject({
			blockedTools: ["x"],
			alwaysActive: [],
			neverDefer: [],
			deferredNames: [],
		});
	});
});

describe("warnings", () => {
	it("tolerates configs without lists", () => {
		expect(hasBlockedConfig({})).toBe(false);
		expect(hasBlockedConfig({ blockedPrefixes: ["x"] })).toBe(true);
		expect(blockedToolsCautionWarnings({})).toEqual([]);
		expect(blockedToolsCautionWarnings({ blockedTools: ["b", "a"] })[0]).toContain("tools=[a, b]");
		expect(blockedToolsCautionWarnings({ blockedPrefixes: ["p"] })[0]).toContain("prefixes=[p]");
		expect(emptyPinReplaceWarnings({ replaceAlwaysActive: true, replaceNeverDefer: true })).toHaveLength(2);
		expect(
			emptyPinReplaceWarnings({
				replaceAlwaysActive: true,
				alwaysActive: ["a"],
				replaceNeverDefer: true,
				neverDefer: ["a"],
			}),
		).toEqual([]);
	});
});

describe("loadConfig", () => {
	it("surfaces non-Error failures in strict mode and falls back to defaults otherwise", () => {
		const file = path.join(directory, "c.json");
		fs.writeFileSync(file, '{"enabled": "no"}');
		expect(() => loadConfig(file, { strict: true })).toThrow(/enabled must be a boolean/);
		expect(loadConfig(file)).toEqual(defaults);
		expect(loadConfig(path.join(directory, "missing.json"))).toEqual(defaults);
		vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", file);
		expect(loadConfig()).toEqual(defaults);
	});
});

describe("config store", () => {
	it("uses the resolved config path by default and handles absent lists", () => {
		const file = path.join(directory, "d.json");
		vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", file);
		fs.writeFileSync(file, "{}");
		expect(removeBlockedTools(["x"])).toEqual({ removed: [], missing: ["x"] });
		expect(addAlwaysActive(["pin"])).toEqual(["pin"]);
		expect(JSON.parse(fs.readFileSync(file, "utf8")).alwaysActive).toEqual(["pin"]);
		expect(addAlwaysActive([])).toEqual([]);
		expect(addAlwaysActive(["pin"])).toEqual([]);
		expect(removeBlockedTools([])).toEqual({ removed: [], missing: [] });
	});

	it("enforces live on-disk policy under lock in addAlwaysActive and persistAlwaysActive", () => {
		const file = path.join(directory, "live-policy.json");
		vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", file);
		fs.writeFileSync(
			file,
			JSON.stringify({
				promotionLifetime: "persist",
				blockedTools: ["weather"],
				blockedPrefixes: ["secret_"],
				alwaysActive: ["keep"],
				neverDefer: ["keep", "goal_update"],
			}),
		);
		expect(addAlwaysActive(["weather", "secret_key", "goal_update", "search_tools"], file)).toEqual([]);
		expect(JSON.parse(fs.readFileSync(file, "utf8")).alwaysActive).toEqual(["keep"]);

		expect(persistAlwaysActive(["weather", "keep", "fresh"], { configPath: file })).toEqual({
			added: ["fresh"],
			alreadyPinned: ["keep"],
			skipped: ["weather"],
		});
		expect(JSON.parse(fs.readFileSync(file, "utf8")).alwaysActive).toEqual(["keep", "fresh"]);

		expect(persistAlwaysActive(["fresh"])).toEqual({
			added: [],
			alreadyPinned: ["fresh"],
			skipped: [],
		});

		// Recorded pins follow the same live policy, and only under `persist`.
		expect(recordPins(["weather", "keep", "auto"], file)).toEqual({
			added: ["auto"],
			alreadyPinned: ["keep"],
			skipped: ["weather"],
			recorded: ["auto"],
		});
		expect(recordPins([], file)).toEqual({ added: [], alreadyPinned: [], skipped: [], recorded: [] });
		fs.writeFileSync(file, JSON.stringify({ promotionLifetime: "session", alwaysActive: [] }));
		expect(recordPins(["later"])).toEqual({ added: [], alreadyPinned: [], skipped: ["later"], recorded: [] });
		expect(heldPins().map(([name]) => name)).toEqual(["auto"]);

		fs.writeFileSync(file, JSON.stringify({ enabled: false, promotionLifetime: "persist", alwaysActive: [] }));
		expect(addAlwaysActive(["later"], file)).toEqual([]);
		expect(recordPins(["later"], file).skipped).toEqual(["later"]);
		expect(JSON.parse(fs.readFileSync(file, "utf8")).alwaysActive).toEqual([]);
	});

	it("rethrows lock failures that are not contention", () => {
		const file = path.join(directory, "e.json");
		const real = fs.openSync;
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
			if (String(target).endsWith(".lock")) throw Object.assign(new Error("io"), { code: "EIO" });
			return real(target, flags, mode);
		}) as typeof fs.openSync);
		expect(() => addAlwaysActive(["a"], file)).toThrow("io");
	});
});
