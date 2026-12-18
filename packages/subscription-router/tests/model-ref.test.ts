import { describe, expect, it } from "vitest";
import { parseAdmitRef, parseRef, refKey, sameModel } from "../src/model-ref.ts";

describe("model refs", () => {
	it("splits at the first slash so ids may contain slashes", () => {
		expect(parseRef("openrouter/meta/llama-4")).toEqual({ provider: "openrouter", id: "meta/llama-4" });
		expect(refKey({ provider: "openrouter", id: "meta/llama-4" })).toBe("openrouter/meta/llama-4");
	});

	it("rejects a missing provider or id", () => {
		for (const ref of ["", "nope", "/id", "provider/", "@deep"]) expect(parseRef(ref), ref).toBeUndefined();
	});

	it("parses @<tier> admission shorthands while falling back to provider/id", () => {
		expect(parseAdmitRef("@deep")).toEqual({ provider: "router", id: "deep" });
		expect(parseAdmitRef("@review-standards")).toEqual({ provider: "router", id: "review-standards" });
		expect(parseAdmitRef("@tier.1_a")).toEqual({ provider: "router", id: "tier.1_a" });
		expect(parseAdmitRef("router/deep")).toEqual({ provider: "router", id: "deep" });
		expect(parseAdmitRef("openrouter/meta/llama-4")).toEqual({ provider: "openrouter", id: "meta/llama-4" });
		expect(parseAdmitRef("@a/b")).toEqual({ provider: "@a", id: "b" });
		for (const ref of ["", "@", "@Deep", "@-bad", "nope", "/id", "provider/"]) {
			expect(parseAdmitRef(ref), ref).toBeUndefined();
		}
	});

	it("compares provider and id only", () => {
		expect(sameModel({ provider: "a", id: "b" }, { provider: "a", id: "b" })).toBe(true);
		expect(sameModel({ provider: "a", id: "b" }, { provider: "a", id: "c" })).toBe(false);
	});
});
