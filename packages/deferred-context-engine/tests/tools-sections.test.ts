import { describe, expect, it } from "vitest";
import { registerDeferredTools } from "../src/tools.ts";
import type { Dict, PromotionResult } from "../src/types.ts";

/** Run `search_tools` against a controller whose `promote` answers with `promotion`. */
async function search(promotion: Partial<PromotionResult>): Promise<string> {
	const tools = new Map<string, Dict>();
	const controller = {
		promote: async () => ({ added: [], already: [], unknown: [], blocked: [], ...promotion }),
		isNameBlocked: () => false,
		catalog: () => [],
	};
	const pi = {
		registerTool: (definition: Dict) => tools.set(definition.name, definition),
		getAllTools: () => [{ name: "weather", description: "forecast", exposure: "direct" }],
		getActiveTools: () => [],
	};
	registerDeferredTools(
		pi as never,
		controller as never,
		() => ({ maxSearchResults: 5, maxSkillBytes: 100 }) as never,
		() => [],
	);
	const result = await ((tools.get("search_tools") as Dict).execute as (id: string, p: unknown) => Promise<Dict>)(
		"id",
		{
			query: "forecast",
		},
	);
	return result.content[0].text;
}

describe("search_tools promotion summary", () => {
	it("explains each promotion outcome", async () => {
		expect(await search({ rejected: ["a"], added: ["b"] })).toBe("Host rejected activation: a | Promoted: b");
		expect(await search({ rejected: ["a"] })).toBe("Host rejected activation: a");
		expect(await search({ added: ["a"] })).toBe("Promoted tools: a");
		expect(await search({ already: ["a"] })).toBe("Matching tools already active: a");
		expect(await search({ blocked: ["a", "b"] })).toContain(
			"blocked by deferred-tools.json: a, b (human: /deferred unblock a b)",
		);
		expect(await search({})).toBe("Matched deferred capabilities.");
	});
});
