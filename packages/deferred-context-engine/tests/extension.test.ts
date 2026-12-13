import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHost, type FakeHost } from "./fixtures/fake-host.ts";

const hosts: FakeHost[] = [];
const host = async (...args: Parameters<typeof createHost>): Promise<FakeHost> => {
	const created = await createHost(...args);
	hosts.push(created);
	return created;
};
afterEach(() => {
	vi.unstubAllEnvs();
	for (const created of hosts.splice(0)) created.cleanup();
});

const tool = (name: string, description = `${name} tool`) => ({ name, description, parameters: {} });

describe("search_tools, promote_tools, demote_tools", () => {
	it("promotes a matching tool and reports promotion, rejection and skills", async () => {
		const h = await host({}, [tool("weather", "forecast lookup"), tool("alpha")]);
		expect(h.active).toEqual(
			["search_tools", "promote_tools", "demote_tools", "list_capabilities"].filter((n) => h.active.includes(n)),
		);
		const found = await h.run("search_tools", { query: "forecast", kind: "tool" });
		expect(found.content[0].text).toContain("Promoted tools: weather");
		expect(h.active).toContain("weather");
		const none = await h.run("search_tools", { query: "zzzz" });
		expect(none.content[0].text).toContain("No deferred capabilities matched");
		const bad = await h.run("search_tools", { query: 5 });
		expect(bad.isError).toBe(true);
	});

	it("reports a host that rejects activation", async () => {
		const h = await host({}, [tool("weather", "forecast lookup")]);
		h.setActiveTools = () => undefined;
		const found = await h.run("search_tools", { query: "forecast" });
		expect(found.content[0].text).toContain("Host rejected activation: weather");
		h.active = ["search_tools"];
		h.setActiveTools = (names) => {
			h.active = [...new Set([...names, "other"])].filter((name) => name !== "weather");
		};
		const partial = await h.run("search_tools", { query: "forecast" });
		expect(partial.content[0].text).toContain("Host rejected activation");
	});

	it("loads the best matching skill and reports unreadable ones", async () => {
		const h = await host({}, []);
		const good = path.join(h.directory, "SKILL.md");
		fs.writeFileSync(good, "# Release\nsteps");
		const skills = [
			{ name: "release-notes", description: "write release notes", filePath: good },
			{
				name: "release-notes-extra",
				description: "write release notes release",
				filePath: path.join(h.directory, "missing.md"),
			},
			{ name: "weak", description: "release", filePath: good },
		];
		await h.emit("before_agent_start", { systemPrompt: "base", systemPromptOptions: { sections: {}, skills } });
		const loaded = await h.run("search_tools", { query: "release notes", kind: "skill" });
		expect(loaded.content[0].text).toMatch(/Loaded skill|failed to load/);
		const failing = await h.run("search_tools", { query: "release notes release extra", kind: "skill" });
		expect(failing.content[0].text).toContain("failed to load");
	});

	it("promotes and demotes by exact name", async () => {
		const h = await host({}, [tool("weather"), tool("alpha")]);
		const promoted = await h.run("promote_tools", { names: ["weather", "ghost"] });
		expect(promoted.details.added).toEqual(["weather"]);
		expect(promoted.details.unknown).toEqual(["ghost"]);
		expect((await h.run("promote_tools", { names: [] })).isError).toBe(true);
		const demoted = await h.run("demote_tools", { names: ["weather", "search_tools"] });
		expect(demoted.details.removed).toEqual(["weather"]);
		expect(demoted.details.protected).toEqual(["search_tools"]);
		expect((await h.run("demote_tools", { names: 5 })).isError).toBe(true);
	});
});

describe("list_capabilities", () => {
	it("lists tools and skills, filtered, and validates its parameters", async () => {
		const h = await host({ activeSkills: ["kept"] }, [tool("weather"), tool("alpha")]);
		await h.emit("before_agent_start", {
			systemPrompt: "base",
			systemPromptOptions: {
				sections: {},
				skills: [
					{ name: "kept", description: "d", filePath: "/s/kept/SKILL.md" },
					{ name: "other", description: "d", filePath: "/s/other/SKILL.md" },
				],
			},
		});
		const all = await h.run("list_capabilities", undefined);
		expect(all.content[0].text).toContain("Capabilities (");
		expect(all.content[0].text).toContain("skill");
		const filtered = await h.run("list_capabilities", { filter: "weath", state: "all", kind: "tool" });
		expect(filtered.details.count).toBe(1);
		const empty = await h.run("list_capabilities", { filter: "nothing-matches" });
		expect(empty.content[0].text).toContain("(none)");
		expect((await h.run("list_capabilities", "text")).isError).toBe(true);
		expect((await h.run("list_capabilities", [])).isError).toBe(true);
		expect((await h.run("list_capabilities", { filter: 3 })).isError).toBe(true);
	});
});
