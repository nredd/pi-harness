import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { TierDisclosure } from "../../src/model-tiers.ts";
import {
	fallbackFlag,
	fallbackFlagText,
	groupFallbackFlags,
	hasFallback,
	withLeadingFlag,
} from "../../src/ui/fallback-flag.ts";

const FLAG = fallbackFlagText(); // "[fallback]", 10 columns
const REST = "R".repeat(100);

describe("withLeadingFlag", () => {
	it("reserves prefix and flag, then truncates the rest", () => {
		const line = withLeadingFlag("> ", FLAG, REST, 30);
		expect(line.startsWith("> [fallback] R")).toBe(true);
		expect(visibleWidth(line)).toBe(30);
	});

	it("drops the prefix before the flag when prefix+flag does not fit", () => {
		const line = withLeadingFlag("  >>> ", FLAG, REST, 12);
		expect(line.startsWith(FLAG)).toBe(true);
		expect(line).not.toContain(">");
		expect(visibleWidth(line)).toBeLessThanOrEqual(12);
	});

	it("drops the rest before the flag, rendering the flag alone", () => {
		expect(withLeadingFlag("> ", FLAG, REST, 10)).toBe(FLAG);
	});

	it("degrades to [fb], then !, never a clamped fragment, below the flag width", () => {
		expect(withLeadingFlag("> ", FLAG, REST, 9)).toBe("[fb]");
		expect(withLeadingFlag("> ", FLAG, REST, 4)).toBe("[fb]");
		expect(withLeadingFlag("> ", FLAG, REST, 3)).toBe("!");
		expect(withLeadingFlag("> ", FLAG, REST, 1)).toBe("!");
		expect(withLeadingFlag("> ", FLAG, REST, 0)).toBe("");
	});

	it("never exceeds the width at any width, and always keeps a recognizable marker", () => {
		for (let width = 1; width <= 40; width++) {
			const line = withLeadingFlag("  ● ", FLAG, REST, width);
			expect(visibleWidth(line), `width ${width}`).toBeLessThanOrEqual(width);
			expect(line.includes("[fallback]") || line === "[fb]" || line === "!", `width ${width}: ${line}`).toBe(true);
		}
	});

	it("ends a clipped rest after a warning flag with an ellipsis, never a lone dot", () => {
		expect(stripVTControlCharacters(withLeadingFlag("  >>> ", FLAG, REST, 12))).toBe(`${FLAG} …`);
		expect(stripVTControlCharacters(withLeadingFlag("  >>> ", FLAG, REST, 13))).toBe(`${FLAG} R…`);
		expect(stripVTControlCharacters(withLeadingFlag("> ", FLAG, REST, 14))).toBe(`> ${FLAG} …`);
	});

	it("renders an empty rest as the bare flag with no trailing separator", () => {
		expect(withLeadingFlag("", FLAG, "", 20)).toBe("[fallback]");
		expect(withLeadingFlag("", FLAG, "", 9)).toBe("[fb]");
		expect(withLeadingFlag("", FLAG, "", 3)).toBe("!");
	});

	it("sizes a function rest to what is left beside the flag in the narrow case", () => {
		const rest = (inner: number) => "R".repeat(inner);
		// "  >>> [fallback] " is 17 wide, so the prefix drops and 4 columns remain.
		expect(withLeadingFlag("  >>> ", FLAG, rest, 15)).toBe(`${FLAG} RRRR`);
	});

	it("drops a healthy tier flag when it does not fit or leaves less than minRest, never shortening it", () => {
		const TIER = "[@cheap]"; // identity of a healthy route, 8 columns
		const healthy = {
			modelTier: {
				kind: "static",
				tier: "cheap",
				model: { provider: "p", id: "m", name: "m", api: "openai-responses" },
				member: "p/m",
				answered: "p/m",
				skipped: [],
				quotaSignal: false,
			} satisfies TierDisclosure,
		};
		const warning = {
			modelTier: { kind: "unavailable", tier: "cheap", tried: [] } satisfies TierDisclosure,
		};
		expect(withLeadingFlag("> ", TIER, REST, 30, { carrier: healthy }).startsWith("> [@cheap] R")).toBe(true);
		for (let width = 0; width <= 10; width++) {
			// "> [@cheap] " needs 11 columns: below that the row is laid out as if it had no flag.
			expect(withLeadingFlag("> ", TIER, REST, width, { carrier: healthy }), `width ${width}`).toBe(
				withLeadingFlag("> ", "", REST, width),
			);
		}
		// With minRest: drops whole unless `minRest` columns remain after the flag.
		expect(withLeadingFlag("> ", TIER, REST, 16, { carrier: healthy, minRest: 6 })).toBe(
			withLeadingFlag("> ", "", REST, 16),
		);
		expect(withLeadingFlag("> ", TIER, REST, 17, { carrier: healthy, minRest: 6 }).startsWith("> [@cheap] R")).toBe(
			true,
		);
		expect(withLeadingFlag("", TIER, "", 7, { carrier: healthy })).toBe("");
		expect(withLeadingFlag("", TIER, "", 8, { carrier: healthy })).toBe(TIER);
		// The same flag on a fallback carrier still degrades whole, even with minRest.
		expect(withLeadingFlag("", TIER, "", 7, { carrier: warning, minRest: 20 })).toBe("[fb]");
	});

	it("is plain truncation when there is no flag", () => {
		const line = withLeadingFlag("> ", "", REST, 10);
		expect(line.startsWith("> RRRRR")).toBe(true);
		expect(visibleWidth(line)).toBeLessThanOrEqual(10);
	});
});

describe("hasFallback", () => {
	const theme = { fg: (color: string, text: string) => `<${color}>${text}` };

	it("treats an exhausted tier as identity, not a within-tier switch", () => {
		// Exhausted runs carry no admitted/answered pair to compare; only the
		// routed and static kinds can have switched member.
		const tier = { kind: "exhausted", tier: "deep", block: {}, skipped: [] } as unknown as TierDisclosure;
		expect(hasFallback({ modelTier: tier })).toBe(false);
		expect(fallbackFlag(theme, { modelTier: tier })).toBe("<dim>[@deep exhausted]");
	});
});

describe("groupFallbackFlags", () => {
	it("counts equal flags once and leaves out carriers with nothing to flag", () => {
		const tier = { kind: "unavailable", tier: "cheap", tried: [] } as unknown as TierDisclosure;
		const rerouted = { modelNote: "rerouted" };
		const groups = groupFallbackFlags([{}, rerouted, { modelTier: tier }, { modelNote: "again" }, {}]);
		expect(groups).toEqual([
			{ carrier: rerouted, count: 2 },
			{ carrier: { modelTier: tier }, count: 1 },
		]);
	});
});
