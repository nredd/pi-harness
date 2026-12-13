import { describe, expect, it } from "vitest";
import { createSchemaCompactor, pruneSchemaInPlace, truncateProse } from "../src/compact.ts";
import { parseDeferredCommand } from "../src/params.ts";
import type { Config, ToolLike } from "../src/types.ts";

describe("truncateProse", () => {
	it("passes non-strings through and rejects a bad cap", () => {
		expect(truncateProse(42, 5)).toBe(42);
		expect(() => truncateProse("text", -1)).toThrow(RangeError);
		expect(() => truncateProse("text", 1.5)).toThrow(RangeError);
	});
});

describe("pruneSchemaInPlace", () => {
	it("prunes with default options", () => {
		const schema = { description: "x".repeat(400), examples: [1] };
		pruneSchemaInPlace(schema);
		expect(schema.description.length).toBeLessThanOrEqual(160);
		expect("examples" in schema).toBe(false);
	});

	it("rejects and rolls back when the owner refuses an annotation write", () => {
		const target = new Proxy(
			{ description: "y".repeat(400) },
			{
				set: () => false,
			},
		);
		expect(() => pruneSchemaInPlace(target)).toThrow(/mutation was rejected/);
		expect(target.description).toHaveLength(400);
	});
});

describe("createSchemaCompactor fingerprint", () => {
	const config = { enabled: true, compactSchemas: { enabled: true, maxParamDescriptionChars: 20 } } as Config;
	const make = (name: string): ToolLike => ({ name, parameters: { type: "object", description: "d".repeat(100) } });

	it("re-applies when the promoted set or the registry size changes", () => {
		let tools = [make("a"), make("b")];
		const compactor = createSchemaCompactor(() => tools, []);
		compactor.apply(config, new Set(["x"]));
		compactor.apply(config, new Set(["x"]));
		const first = compactor.stats();
		compactor.apply(config, new Set(["y"]));
		expect(compactor.stats().compactedTools).toBe(first.compactedTools);
		tools = [...tools, make("c")];
		compactor.apply(config, new Set(["y"]));
		expect(compactor.stats().compactedTools).toBe(3);
		compactor.apply(config, new Set(["y", "z"]));
		compactor.restore();
		expect(compactor.stats().compactedTools).toBe(0);
	});
});

describe("parseDeferredCommand", () => {
	it("treats blank input as status", () => {
		expect(parseDeferredCommand("   ")).toEqual({ ok: true, value: "status" });
	});
});
