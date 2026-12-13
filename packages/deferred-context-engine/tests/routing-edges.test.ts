import { describe, expect, it } from "vitest";
import { prioritizeContext, prioritizePayload, toolPriorityGuidance, toolPriorityText } from "../src/routing.ts";
import type { Dict } from "../src/types.ts";

const tool = (name: string) => ({ name, parameters: {} });

describe("priority text", () => {
	it("is empty without a configured order", () => {
		expect(toolPriorityText()).toBe("");
		expect(toolPriorityGuidance()).toBe("");
		expect(toolPriorityGuidance(["a"])).toMatch(/^<dce_tool_priority>\n/);
	});
});

describe("prioritizePayload", () => {
	it("leaves non-object payloads and unchanged payloads alone", () => {
		expect(prioritizePayload("x")).toBe("x");
		expect(prioritizePayload([1])).toEqual([1]);
		expect(prioritizePayload(null)).toBeNull();
		const payload = { tools: [tool("a")], messages: [{ role: "user", content: "hi" }] };
		expect(prioritizePayload(payload)).toBe(payload);
	});

	it("filters blocked tools and orders the rest by priority, with and without a blocklist", () => {
		const payload = { tools: [tool("c"), tool("b"), tool("a")] };
		const ordered = prioritizePayload(payload, ["a", "b"]) as { tools: { name: string }[] };
		expect(ordered.tools.map((t) => t.name)).toEqual(["a", "b", "c"]);
		const filtered = prioritizePayload(payload, [], (name) => name === "b") as { tools: { name: string }[] };
		expect(filtered.tools.map((t) => t.name)).toEqual(["c", "a"]);
		const fn = prioritizePayload(
			{ tools: [{ type: "function", function: { name: "x" } }, tool("y")] },
			[],
			(n) => n === "x",
		);
		expect((fn as { tools: unknown[] }).tools).toHaveLength(1);
		const mixed = prioritizePayload({ tools: [{ weird: true }, tool("a")] }, [], (n) => n === "a") as {
			tools: unknown[];
		};
		expect(mixed.tools).toEqual([{ weird: true }]);
	});

	it("rewrites system text on every provider shape and removes stale guidance", () => {
		const policy = toolPriorityGuidance(["a"]);
		const stale = "base\n\n<dce_tool_priority>\nold\n</dce_tool_priority>";
		const out = (payload: Dict) => prioritizePayload(payload, ["a"]) as Dict;
		expect(out({ instructions: "base" }).instructions).toBe(`base\n\n${policy}`);
		expect(out({ system: stale }).system).toBe(`base\n\n${policy}`);
		expect(out({ system: [{ text: "one" }, { text: "two" }, { other: 1 }, { text: 5 }] }).system).toEqual([
			{ text: "one" },
			{ text: `two\n\n${policy}` },
			{ other: 1 },
			{ text: 5 },
		]);
		const noText = [{ type: "image" }];
		expect(prioritizePayload({ system: noText }, ["a"])).toEqual({ system: noText });
		expect(out({ messages: [{ role: "user", content: "u" }] }).messages).toEqual([{ role: "user", content: "u" }]);
		const withSystem = out({
			messages: [
				{ role: "system", content: "s1" },
				{ role: "developer", content: "s2" },
				{ role: "user", content: "u" },
			],
		});
		expect((withSystem.messages as Dict[])[0]?.content).toBe("s1");
		expect((withSystem.messages as Dict[])[1]?.content).toBe(`s2\n\n${policy}`);
		expect(out({ input: [{ role: "developer", content: "d" }] }).input).toEqual([
			{ role: "developer", content: `d\n\n${policy}` },
		]);
		expect(out({ messages: "not-an-array" }).messages).toBe("not-an-array");
	});

	it("handles Gemini instructions and function declaration groups", () => {
		const policy = toolPriorityGuidance(["a"]);
		const direct = prioritizePayload({ systemInstruction: { parts: [{ text: "g" }] } }, ["a"]) as Dict;
		expect(direct.systemInstruction.parts[0].text).toBe(`g\n\n${policy}`);
		const text = prioritizePayload({ systemInstruction: "g" }, ["a"]) as Dict;
		expect(text.systemInstruction).toBe(`g\n\n${policy}`);
		const sdk = prioritizePayload(
			{ config: { systemInstruction: "g", temperature: 1, tools: [{ functionDeclarations: [tool("b"), tool("a")] }] } },
			["a"],
			(n) => n === "zzz",
		) as Dict;
		expect(sdk.config.temperature).toBe(1);
		expect(sdk.config.tools[0].functionDeclarations.map((t: Dict) => t.name)).toEqual(["a", "b"]);
		const emptied = prioritizePayload(
			{ tools: [{ functionDeclarations: [tool("x")] }, { functionDeclarations: [tool("x")], keep: 1 }] },
			[],
			(n) => n === "x",
		) as Dict;
		expect(emptied.tools).toEqual([{ keep: 1 }]);
		const same = prioritizePayload({ tools: [{ functionDeclarations: [tool("x")] }] }, []);
		expect(same).toEqual({ tools: [{ functionDeclarations: [tool("x")] }] });
		const unchanged = { config: { temperature: 1 } };
		expect(prioritizePayload(unchanged)).toBe(unchanged);
	});
});

describe("prioritizeContext", () => {
	it("ignores non-arrays and histories without system messages", () => {
		expect(prioritizeContext("x" as never)).toBe("x");
		const messages = [{ role: "user", content: "u" }];
		expect(prioritizeContext(messages)).toBe(messages);
	});

	it("manages section-based guidance and content-based guidance", () => {
		const text = toolPriorityText(["a"]);
		const sectioned = [{ role: "system", sections: { base: "x" } }];
		const first = prioritizeContext(sectioned, ["a"]) as Dict[];
		expect(first[0]?.sections.dce_tool_priority).toBe(text);
		expect(prioritizeContext(first, ["a"])).toBe(first);
		const cleared = prioritizeContext(first, []) as Dict[];
		expect("dce_tool_priority" in (cleared[0] as Dict).sections).toBe(false);
		const tombstone = [{ role: "system", sections: { dce_tool_priority: null } }];
		expect(prioritizeContext(tombstone, [])).toBe(tombstone);
		const older = [
			{ role: "system", sections: { dce_tool_priority: text } },
			{ role: "system", sections: { base: "x" } },
		];
		const moved = prioritizeContext(older, ["a"]) as Dict[];
		expect("dce_tool_priority" in (moved[0] as Dict).sections).toBe(false);
		expect(moved[1]?.sections.dce_tool_priority).toBe(text);
		const reordered = prioritizeContext([{ role: "system", tools: [tool("a"), tool("b")] }], ["b"]) as Dict[];
		expect(reordered[0]?.tools.map((t: Dict) => t.name)).toEqual(["b", "a"]);
		const content = prioritizeContext([{ role: "system", content: "s" }], ["a"]) as Dict[];
		expect(content[0]?.content).toContain("dce_tool_priority");
	});
});
