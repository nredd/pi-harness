import { describe, expect, it } from "vitest";
import { descriptionPreview, filterRows, formatCatalog, rankCapabilities } from "../src/catalog.ts";
import type { CatalogRow, SkillLike } from "../src/types.ts";

const skill = (name: string, description = ""): SkillLike => ({
	name,
	description,
	filePath: `/skills/${name}/SKILL.md`,
});

describe("descriptionPreview", () => {
	it("keeps short text and cuts long text without splitting a surrogate pair", () => {
		expect(descriptionPreview("  a   b ", 10)).toBe("a b");
		expect(descriptionPreview(undefined, 5)).toBe("");
		expect(descriptionPreview("ab😀cd", 3)).toBe("ab");
		expect(descriptionPreview("abcdef", 3)).toBe("abc");
	});
});

describe("filterRows", () => {
	const rows: CatalogRow[] = [
		{ kind: "tool", name: "alpha", state: "active", description: "first" },
		{ kind: "skill", name: "beta", state: "deferred", description: "second" },
		{
			kind: "tool",
			name: undefined as unknown as string,
			state: "deferred",
			description: undefined as unknown as string,
		},
	];

	it("returns every row without options and filters by text, state and kind", () => {
		expect(filterRows(rows)).toEqual(rows);
		expect(filterRows(rows, { filter: "SEC" }).map((row) => row.name)).toEqual(["beta"]);
		expect(filterRows(rows, { filter: "alp" }).map((row) => row.name)).toEqual(["alpha"]);
		expect(filterRows(rows, { state: "deferred" })).toHaveLength(2);
		expect(filterRows(rows, { state: "all", kind: "all" })).toHaveLength(3);
		expect(filterRows(rows, { kind: "skill" })).toHaveLength(1);
	});
});

describe("formatCatalog", () => {
	it("reports state and reachability, tolerating nameless tools", () => {
		const rows = formatCatalog(
			[
				{ name: "b", exposure: "hidden" },
				{ name: "a", exposure: "direct" },
				{ name: "c", exposure: "codemode" },
				{ name: "d", exposure: "deferred" },
				{ name: "e", exposure: "direct" },
				{ name: "f" },
				{ name: undefined as unknown as string },
			],
			new Set(["d"]),
			new Set(["a"]),
			new Set(["e", "c"]),
		);
		const by = Object.fromEntries(rows.map((row) => [row.name, row]));
		expect(by.b).toMatchObject({ state: "hidden", callable: false });
		expect(by.a).toMatchObject({ state: "active", callable: true });
		expect(by.c).toMatchObject({ state: "blocked", callable: false });
		expect(by.d).toMatchObject({ state: "deferred", callable: true });
		expect(by.e).toMatchObject({ state: "blocked", callable: false });
		expect(by.f).toMatchObject({ state: "registered" });
		expect(by.f).not.toHaveProperty("exposure");
		expect(by[""]).toBeDefined();
		expect(formatCatalog([{ name: "z" }], new Set(), new Set()).at(0)?.state).toBe("registered");
	});
});

describe("rankCapabilities", () => {
	it("rejects a non-positive limit", () => {
		expect(() => rankCapabilities("q", [], [], 0)).toThrow(/positive integer limit/);
		expect(() => rankCapabilities("q", [], [], "3")).toThrow(/positive integer limit/);
	});

	it("scores exact names, name substrings, labels, descriptions and prompt text", () => {
		const tools = [
			{ name: "web_search", description: "find pages" },
			{ name: "websearcher", description: "other" },
			{ name: "plain", label: "Searching things", description: "x" },
			{ name: "snippet", description: "y", promptSnippet: "use to search", promptGuidelines: ["Search first"] },
			{ name: "unrelated", description: "nothing" },
		];
		const ranked = rankCapabilities("web search", tools, [], 10);
		expect(ranked[0]?.name).toBe("web_search");
		expect(ranked.map((match) => match.name)).not.toContain("unrelated");
		const sub = rankCapabilities("searc", tools, [], 10).map((match) => match.name);
		expect(sub).toEqual(expect.arrayContaining(["web_search", "websearcher", "plain", "snippet"]));
		expect(rankCapabilities("web_search", tools, [], 1)[0]?.name).toBe("web_search");
		expect(rankCapabilities("find pages", tools, [], 5)[0]?.name).toBe("web_search");
	});

	it("returns nothing for stop-word-only queries and skips nameless items", () => {
		expect(rankCapabilities("the and of", [{ name: "the_tool" }], [], 3)).toEqual([]);
		expect(rankCapabilities("tool", [{ name: "" }, { name: 5 as unknown as string }], [], 3)).toEqual([]);
	});

	it("orders ties by kind then name and keeps only the best `limit`", () => {
		const tools = [
			{ name: "b_tool", description: "match" },
			{ name: "a_tool", description: "match" },
		];
		const skills = [skill("a_skill", "match"), skill("c_skill", "match")];
		const all = rankCapabilities("match", tools, skills, 10);
		expect(all.map((match) => `${match.kind}:${match.name}`)).toEqual([
			"skill:a_skill",
			"skill:c_skill",
			"tool:a_tool",
			"tool:b_tool",
		]);
		const top = rankCapabilities("match", tools, skills, 2);
		expect(top.map((match) => match.name)).toEqual(["a_skill", "c_skill"]);
		const late = rankCapabilities("match", [{ name: "match_z", description: "match" }, ...tools], [], 2);
		expect(late.map((match) => match.name)).toEqual(["match_z", "a_tool"]);
	});

	it("re-prepares a tool whose searchable fields changed and reuses it otherwise", () => {
		const tool = { name: "cached", description: "alpha" };
		expect(rankCapabilities("alpha", [tool], [], 1)).toHaveLength(1);
		expect(rankCapabilities("alpha", [tool], [], 1)).toHaveLength(1);
		tool.description = "beta";
		expect(rankCapabilities("alpha", [tool], [], 1)).toHaveLength(0);
		expect(rankCapabilities("beta", [tool], [], 1)).toHaveLength(1);
		const labelled = { name: "lab", label: "one", description: "d" };
		rankCapabilities("one", [labelled], [], 1);
		labelled.label = "two";
		expect(rankCapabilities("two", [labelled], [], 1)).toHaveLength(1);
		const prompted = { name: "pr", description: "d", promptSnippet: "one", promptGuidelines: ["g"] };
		rankCapabilities("one", [prompted], [], 1);
		prompted.promptSnippet = "two";
		expect(rankCapabilities("two", [prompted], [], 1)).toHaveLength(1);
		prompted.promptGuidelines = ["h"];
		expect(rankCapabilities("two", [prompted], [], 1)).toHaveLength(1);
	});
});
