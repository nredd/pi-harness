import { describe, expect, it } from "vitest";
import { prioritizeContext } from "../src/routing.ts";

const read = { name: "read", parameters: {} };
const web = { name: "web_search", parameters: {} };

describe("prioritizeContext tool history", () => {
	const inactive = (name: string) => name === "web_search";

	it("drops a tool's removal together with its declaration", () => {
		const messages = [
			{ role: "system", content: "Base", tools: [read], toolsAdded: [read] },
			{ role: "user", content: "search" },
			{ role: "system", content: "promote", toolsAdded: [web] },
			{ role: "system", content: "reset", toolsRemoved: [{ name: "web_search" }, { name: "read" }] },
		];
		const original = structuredClone(messages);
		const projected = prioritizeContext(messages, [], inactive) as typeof messages;
		expect(projected[2]).toMatchObject({ toolsAdded: [] });
		expect(projected[3]).toMatchObject({ toolsRemoved: [{ name: "read" }] });
		expect(messages).toEqual(original);
		expect(prioritizeContext(projected, [], inactive)).toBe(projected);
	});

	it("keeps both the declaration and the removal of an active tool", () => {
		const messages = [{ role: "system", content: "x", toolsAdded: [read], toolsRemoved: [{ name: "read" }] }];
		expect(prioritizeContext(messages, [], inactive)).toBe(messages);
	});
});
