import { describe, expect, it } from "vitest";
import { parsePromotionLifetime, parseUserConfig } from "../src/config-parse.ts";

describe("parsePromotionLifetime", () => {
	it("accepts run, session, and persist only", () => {
		expect(parsePromotionLifetime("run")).toEqual({ ok: true, value: "run" });
		expect(parsePromotionLifetime("session")).toEqual({ ok: true, value: "session" });
		expect(parsePromotionLifetime("persist")).toEqual({ ok: true, value: "persist" });
		expect(parsePromotionLifetime("forever")).toEqual({
			ok: false,
			error: "promotionLifetime must be run|session|persist",
		});
	});
});

describe("parseUserConfig", () => {
	const full = {
		enabled: true,
		promotionLifetime: "session",
		maxSearchResults: 4,
		alwaysActive: ["a"],
		activeSkills: ["s"],
		activeSkillDirs: ["~/.agents/skills"],
		compactSchemas: { enabled: true, maxParamDescriptionChars: 30, keepFull: ["k"] },
	};

	it("copies every valid field in strict and lenient mode", () => {
		expect(parseUserConfig(full, { strict: true })).toEqual({ ok: true, value: full });
		expect(parseUserConfig(full)).toEqual({ ok: true, value: full });
	});

	it("rejects non-objects", () => {
		for (const raw of [null, [], "x", 3])
			expect(parseUserConfig(raw)).toEqual({ ok: false, error: "config must be a JSON object" });
	});

	it("reports unknown keys only in strict mode", () => {
		expect(parseUserConfig({ nope: 1 }, { strict: true })).toEqual({ ok: false, error: "unknown config key(s): nope" });
		expect(parseUserConfig({ nope: 1 })).toEqual({ ok: true, value: {} });
	});

	it("reports the first strict error per field type and silently drops it when lenient", () => {
		const bad: [Record<string, unknown>, string][] = [
			[{ enabled: "yes" }, "enabled must be a boolean"],
			[{ promotionLifetime: "x" }, "promotionLifetime must be run|session|persist"],
			[{ maxSkillBytes: 0 }, "maxSkillBytes must be a positive integer"],
			[{ alwaysActive: "a" }, "alwaysActive must be an array of strings"],
			[{ activeSkillDirs: "dir" }, "activeSkillDirs must be an array of strings"],
			[{ activeSkillDirs: ["dir", 1] }, "activeSkillDirs must contain only strings"],
			[{ blockedTools: ["a", 1] }, "blockedTools must contain only strings"],
			[{ compactSchemas: 1 }, "compactSchemas must be a JSON object"],
			[{ compactSchemas: { bogus: 1 } }, "unknown compactSchemas key(s): bogus"],
			[{ compactSchemas: { enabled: "x" } }, "compactSchemas.enabled must be a boolean"],
			[
				{ compactSchemas: { maxParamDescriptionChars: -1 } },
				"compactSchemas.maxParamDescriptionChars must be a positive integer",
			],
			[{ compactSchemas: { keepFull: [""] } }, "compactSchemas.keepFull must be an array of non-empty strings"],
		];
		for (const [raw, error] of bad) {
			expect(parseUserConfig(raw, { strict: true })).toEqual({ ok: false, error });
			expect(parseUserConfig(raw).ok).toBe(true);
		}
		expect(parseUserConfig({ compactSchemas: 1 })).toEqual({ ok: true, value: {} });
		expect(parseUserConfig({ compactSchemas: { enabled: "x", keepFull: ["a"] } })).toEqual({
			ok: true,
			value: { compactSchemas: { keepFull: ["a"] } },
		});
	});
});
