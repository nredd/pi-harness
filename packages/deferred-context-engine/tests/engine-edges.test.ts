import { describe, expect, it } from "vitest";
import { mergeConfig, packageDefaults } from "../src/config.ts";
import { createDeferredController, orderByPriority } from "../src/engine.ts";
import type { Config, HostTools, ToolLike } from "../src/types.ts";

function setup(overrides: Partial<Config> = {}, names = ["a", "b", "c"]) {
	const tools: ToolLike[] = names.map((name) => ({ name, description: name, parameters: {} }));
	let active = [...names];
	const pi: HostTools = {
		getAllTools: () => tools,
		getActiveTools: () => [...active],
		setActiveTools: (next) => {
			active = [...next];
		},
	};
	const config = mergeConfig(packageDefaults(), overrides);
	return { pi, controller: createDeferredController(pi, config), config, active: () => active };
}

describe("orderByPriority", () => {
	it("returns the registration order when no priority entry is registered", () => {
		const names = ["a", "b"];
		expect(orderByPriority(names, ["zzz"])).toBe(names);
		expect(orderByPriority(names, [])).toBe(names);
		expect(orderByPriority(names, undefined)).toBe(names);
		expect(orderByPriority(["a", "b", "c"], ["c", "c", "a"])).toEqual(["c", "a", "b"]);
	});
});

describe("controller policy queries", () => {
	it("answers whether the policy defers a registered tool", () => {
		const { controller } = setup({ deferByDefault: true, alwaysActive: ["pinned"], neverDefer: ["guarded"] }, [
			"a",
			"pinned",
			"guarded",
		]);
		expect(controller.isNameDeferred("a")).toBe(true);
		expect(controller.isNameDeferred("pinned")).toBe(false);
		expect(controller.isNameDeferred("guarded")).toBe(false);
		expect(controller.isNameDeferred("ghost")).toBe(false);
		const off = setup({ enabled: false }).controller;
		expect(off.isNameDeferred("a")).toBe(false);
		expect(off.deferredNames().size).toBe(0);
		const plain = setup({ deferByDefault: false }).controller;
		expect(plain.isNameDeferred("a")).toBe(false);
		expect(plain.deferredNames().size).toBe(0);
	});

	it("tracks promotion so a promoted tool is no longer policy-deferred", async () => {
		const { controller } = setup({ deferByDefault: true });
		await controller.synchronize();
		expect([...controller.deferredNames()].sort()).toEqual(["a", "b", "c"]);
		await controller.promote(["a"]);
		expect(controller.isNameDeferred("a")).toBe(false);
		expect(controller.deferredNames().has("a")).toBe(false);
		await controller.demote(["a"]);
		expect(controller.deferredNames().has("a")).toBe(true);
	});

	it("re-applies schema compaction on request", async () => {
		const { controller } = setup({ compactSchemas: { enabled: true, maxParamDescriptionChars: 10 } });
		await controller.applyCompaction();
		expect(controller.compactionStats().compactedTools).toBe(0);
		await controller.restoreCompaction();
	});
});

describe("session unblock", () => {
	it("classifies unknown, spine, unblocked, already-exempt and never-blocked names", async () => {
		const { controller } = setup({ blockedTools: ["b"] }, ["a", "b", "search_tools"]);
		const result = await controller.sessionUnblock(["ghost", "search_tools", "a", "b", "b"], { activate: false });
		expect(result).toMatchObject({
			unknown: ["ghost"],
			already: ["search_tools"],
			notBlocked: ["a"],
			unblocked: ["b"],
		});
		const again = await controller.sessionUnblock(["b"], { activate: false });
		expect(again.already).toEqual(["b"]);
		expect(controller.status().sessionUnblocked).toEqual(["b"]);
		await controller.synchronize();
		expect(controller.status()).toMatchObject({ blocked: 0 });
		controller.clearSessionUnblocks();
		expect(controller.status().sessionUnblocked).toBeUndefined();
	});
});
