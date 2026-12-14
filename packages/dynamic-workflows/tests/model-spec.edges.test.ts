/** Coverage for model-spec resolution edges: thinking validation, spec splitting, id ranking and authenticated aggregator preference. */

import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { describe, it } from "vitest";
import {
	canonicalModelSpec,
	resolveModelSpecWithThinking,
	splitModelSpecThinking,
	validateThinkingLevel,
} from "../src/model-spec.js";

function model(provider: string, id: string): Model<Api> {
	return { provider, id, name: id } as Model<Api>;
}

function registry(models: Model<Api>[], authenticated?: (m: Model<Api>) => boolean) {
	return {
		getAll: () => models,
		...(authenticated ? { hasConfiguredAuth: authenticated } : {}),
	} as Pick<ModelRegistry, "getAll"> & Partial<Pick<ModelRegistry, "hasConfiguredAuth">>;
}

describe("validateThinkingLevel", () => {
	it("accepts undefined and known levels, rejects everything else", () => {
		validateThinkingLevel(undefined);
		validateThinkingLevel("high");
		assert.throws(() => validateThinkingLevel("extreme"), /thinking must be one of/);
		assert.throws(() => validateThinkingLevel(3), /thinking must be one of/);
	});
});

describe("splitModelSpecThinking", () => {
	it("keeps the spec whole when the prefix is empty or unknown", () => {
		assert.deepEqual(splitModelSpecThinking(":high"), { modelSpec: ":high", thinkingLevel: undefined });
		assert.deepEqual(splitModelSpecThinking("foo:high", ["bar"]), { modelSpec: "foo:high", thinkingLevel: undefined });
		assert.deepEqual(splitModelSpecThinking("bar:high", ["bar"]), { modelSpec: "bar", thinkingLevel: "high" });
		assert.deepEqual(splitModelSpecThinking("plain"), { modelSpec: "plain", thinkingLevel: undefined });
		assert.deepEqual(splitModelSpecThinking(undefined), { modelSpec: "", thinkingLevel: undefined });
	});
});

describe("resolveModelSpecWithThinking", () => {
	it("reports an empty registry and an unknown bare spec", () => {
		assert.match(resolveModelSpecWithThinking("m", registry([])).error ?? "", /No models available/);
		assert.match(resolveModelSpecWithThinking("zzz", registry([model("a", "m")])).error ?? "", /Model "zzz" not found/);
	});

	it("ranks several alias matches by descending id", () => {
		const models = registry([model("p", "m-a"), model("p", "m-b")]);
		assert.equal(resolveModelSpecWithThinking("m-", models).model?.id, "m-b");
	});

	it("builds a custom model for a provider without a curated default", () => {
		const custom = resolveModelSpecWithThinking("acme/new-id", registry([model("acme", "base")]));
		assert.equal(custom.model?.id, "new-id");
	});

	it("rejects a blank spec", () => {
		assert.equal(resolveModelSpecWithThinking("  ", registry([model("a", "m")])).error, "No model spec provided.");
	});

	it("prefers the newest dated id when no alias matches, and a -latest alias otherwise", () => {
		const dated = registry([model("p", "m-20240101"), model("p", "m-20250101")]);
		assert.equal(resolveModelSpecWithThinking("m", dated).model?.id, "m-20250101");
		const mixed = registry([model("p", "m-20250101"), model("p", "m-latest")]);
		assert.equal(resolveModelSpecWithThinking("m", mixed).model?.id, "m-latest");
	});

	it("matches a blank pattern after a provider prefix and ignores a blank provider segment", () => {
		const models = registry([model("p", "m1")]);
		assert.equal(resolveModelSpecWithThinking("p/", models).model?.id, "m1");
		assert.ok(resolveModelSpecWithThinking("/m1", models).error);
	});

	it("resolves a canonical spec for a provider whose own name contains a slash", () => {
		const models = [model("vendor/sub", "m")];
		assert.equal(resolveModelSpecWithThinking("vendor/sub/m", registry(models)).model, models[0]);
		const duplicates = registry([model("vendor/sub", "m"), model("vendor/sub", "m")]);
		assert.ok(resolveModelSpecWithThinking("vendor/sub/m", duplicates).error);
	});

	it("resolves spacing around the provider separator through the trimmed provider match", () => {
		const models = [model("openai", "gpt-5")];
		assert.equal(resolveModelSpecWithThinking("openai /gpt-5", registry(models)).model, models[0]);
		const duplicates = registry([model("openai", "gpt-5"), model("openai", "gpt-5")]);
		assert.ok(resolveModelSpecWithThinking("openai /gpt-5", duplicates).error);
	});

	it("falls back to a fuzzy match across providers when the provider has no such model", () => {
		const models = registry([model("foo", "other"), model("bar", "x-foo/baz-y")]);
		const resolved = resolveModelSpecWithThinking("foo/baz:high", models);
		assert.equal(resolved.model?.id, "x-foo/baz-y");
		assert.equal(resolved.thinkingLevel, "high");
		assert.equal(resolved.resolvedSpec, "bar/x-foo/baz-y:high");
	});

	it("keeps the default model when an unauthenticated native provider shadows an aggregator id", () => {
		const native = model("moonshotai", "moonshotai/kimi");
		const aggregator = model("openrouter", "moonshotai/kimi");
		const preferred = resolveModelSpecWithThinking(
			"moonshotai/kimi",
			registry([native, aggregator], (m) => m.provider === "openrouter"),
		);
		assert.equal(preferred.model, aggregator);
		const noneAuthenticated = resolveModelSpecWithThinking(
			"moonshotai/kimi",
			registry([native, aggregator], () => false),
		);
		assert.equal(noneAuthenticated.model, native);
	});

	it("builds a custom model from the provider default when it exists and from the first model otherwise", () => {
		const models = [model("anthropic", "other"), model("anthropic", "claude-opus-4-8")];
		const custom = resolveModelSpecWithThinking("anthropic/new-id:off", registry(models));
		assert.equal(canonicalModelSpec(custom.model as Model<Api>), "anthropic/new-id");
		assert.equal((custom.model as { reasoning?: boolean }).reasoning, undefined);
		const missingDefault = resolveModelSpecWithThinking(
			"anthropic/new-id:high",
			registry([model("anthropic", "other")]),
		);
		assert.equal((missingDefault.model as { reasoning?: boolean }).reasoning, true);
		assert.match(missingDefault.warning ?? "", /Using custom model id/);
	});
});
