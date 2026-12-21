/** Shipped JSON Schema and runtime parser share the same policy acceptance fixtures. */
import { readdirSync, readFileSync } from "node:fs";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { expect, it } from "vitest";
import { parseConfig, parseConfigDocument } from "../src/config.ts";
import { compilePolicy } from "../src/policy.ts";
import { evaluatePolicy } from "./fixtures/hand-stated.ts";
import { POLICY_CASES } from "./fixtures/policy-cases.ts";

const schema = JSON.parse(
	readFileSync(new URL("../schemas/subscription-router.schema.json", import.meta.url), "utf8"),
) as TSchema;
it.each(POLICY_CASES)("schema/runtime acceptance parity: $policy", ({ policy, valid }) => {
	const document = { profiles: { test: { policy, chain: [{ model: "p/a" }] } } };
	expect(Check(schema, document)).toBe(valid);
	if (valid) expect(() => parseConfig(document)).not.toThrow();
	else expect(() => parseConfig(document)).toThrow();
});
const examples = new URL("../examples/", import.meta.url);
const exampleFiles = readdirSync(examples)
	.filter((name) => name.endsWith(".json"))
	.sort();

it.each(exampleFiles)("accepts shipped example %s in both validators", (name) => {
	const document = JSON.parse(readFileSync(new URL(name, examples), "utf8"));
	expect(Check(schema, document)).toBe(true);
	expect(() => parseConfigDocument(document)).not.toThrow();
});

it.each([
	["subscription-router.json", 0],
	["policies.json", 3],
	["providers.json", 0],
] as const)("ships %s with %i explicit profiles", (name, count) => {
	const document = JSON.parse(readFileSync(new URL(name, examples), "utf8"));
	expect(parseConfig(document)).toHaveLength(count);
});

const rolling = { name: "roll", kind: "rolling", durationMinutes: 10, unit: "usd", scope: "provider" };
const resetRule = { at: "00:00", timeZone: "America/Los_Angeles", every: "day" };
const calendar = { name: "daily", kind: "calendar", resetRule, unit: "requests", scope: "model" };

it("accepts the section 7 Google subscription config and its worked collector declaration", () => {
	// The spec's literal JSON contains only labels; its surrounding worked example describes the windows.
	const document = JSON.parse(
		readFileSync(new URL("./fixtures/google-subscription-config.json", import.meta.url), "utf8"),
	);
	const providers = {
		"google-subscription": {
			...document.providers["google-subscription"],
			collector: { id: "google-subscription" },
			windows: [
				{ name: "5h", kind: "rolling", durationMinutes: 300, unit: "requests", scope: "provider" },
				{ name: "7d", kind: "rolling", durationMinutes: 10080, unit: "requests", scope: "provider" },
				calendar,
			],
		},
	};
	const profiles = [
		{
			id: "deep",
			name: "Router deep",
			strategy: "balanced",
			chain: [
				{ provider: "anthropic", id: "claude-sonnet-5-5" },
				{ provider: "google-subscription", id: "gemini-4-neon" },
				{ provider: "google", id: "gemini-4-neon" },
			],
		},
	];
	for (const worked of [document, { ...document, providers }]) {
		expect(Check(schema, worked)).toBe(true);
		expect(parseConfigDocument(worked)).toEqual({ profiles, providers: worked.providers });
	}
});

it("accepts Unknown/Nowhere in the schema shape but rejects it in the loader via Intl", () => {
	const document = {
		profiles: {},
		providers: { p: { windows: [{ ...calendar, resetRule: { ...resetRule, timeZone: "Unknown/Nowhere" } }] } },
	};
	expect(Check(schema, document)).toBe(true);
	expect(() => parseConfigDocument(document)).toThrow(
		'providers.p.windows[0].resetRule.timeZone: unknown IANA time zone "Unknown/Nowhere"',
	);
});

it.each([
	{},
	{ p: {} },
	{ p: { windows: [], collector: { options: {} } } },
	{
		p: { windows: [rolling, { ...calendar, limits: {} }], collector: { id: "new-id" } },
	},
	{ p: { collector: { options: { custom: [{ nested: null }] } } } },
])("accepts optional provider data: %j", (providers) => {
	const document = { profiles: {}, providers, otherRootKey: true };
	expect(Check(schema, document)).toBe(true);
	expect(parseConfigDocument(document)).toEqual({ profiles: [], providers });
});

it.each(["UTC", "GMT", "Etc/UTC", "US/Pacific"])("accepts Intl time zone %s in both validators", (timeZone) => {
	const providers = { p: { windows: [{ ...calendar, resetRule: { ...resetRule, timeZone } }] } };
	const document = { profiles: {}, providers };
	expect(Check(schema, document)).toBe(true);
	expect(parseConfigDocument(document)).toEqual({ profiles: [], providers });
});

it.each(["PST", "pst", "CET", "EST"])("rejects bare time zone abbreviation %s in both validators", (timeZone) => {
	const document = {
		profiles: {},
		providers: { p: { windows: [{ ...calendar, resetRule: { ...resetRule, timeZone } }] } },
	};
	expect(Check(schema, document)).toBe(false);
	expect(() => parseConfigDocument(document)).toThrow("providers.p.windows[0].resetRule.timeZone:");
});

it.each([
	[null, "providers: expected an object"],
	[[], "providers: expected an object"],
	[{ "a/b": {} }, "providers: expected non-blank provider ids"],
	[{ p: "new" }, "providers.p: expected an object"],
	[{ p: { typo: true } }, "providers.p.typo: unknown key"],
	[{ p: { label: { compact: "New" } } }, "providers.p.label.full:"],
	[{ p: { label: { full: "New", compact: " " } } }, "providers.p.label.compact:"],
	[{ p: { label: { full: "New", compact: "N", typo: 0 } } }, "providers.p.label.typo: unknown key"],
	[{ p: { quotaGroup: " " } }, "providers.p.quotaGroup:"],
	// Removed by cut D4 (#1715): these keys are now unknown.
	[{ p: { evidence: ["read"] } }, "providers.p.evidence: unknown key"],
	[{ p: { fallbackOnReadError: true } }, "providers.p.fallbackOnReadError: unknown key"],
	[{ p: { failure: {} } }, "providers.p.failure: unknown key"],
	[{ p: { collector: { options: [] } } }, "providers.p.collector.options: expected an object"],
	[{ p: { collector: { module: "example" } } }, "providers.p.collector.module: unknown key"],
	[{ p: { windows: {} } }, "providers.p.windows: expected an array"],
	[{ p: { windows: [{ ...rolling, kind: "annual" }] } }, "providers.p.windows[0].kind:"],
	[{ p: { windows: [{ ...rolling, name: "" }] } }, "providers.p.windows[0].name:"],
	[{ p: { windows: [{ ...rolling, unit: "money" }] } }, "providers.p.windows[0].unit:"],
	[{ p: { windows: [{ ...rolling, scope: "account" }] } }, "providers.p.windows[0].scope:"],
	[{ p: { windows: [{ ...rolling, resetRule }] } }, "providers.p.windows[0].resetRule: unknown key"],
	[{ p: { windows: [{ ...rolling, durationMinutes: -1 }] } }, "providers.p.windows[0].durationMinutes:"],
	[
		{ p: { windows: [{ ...rolling, limits: { model: 100 } }] } },
		"providers.p.windows[0].limits: expected a finite positive number",
	],
	[{ p: { windows: [{ ...calendar, durationMinutes: 10 }] } }, "providers.p.windows[0].durationMinutes: unknown key"],
	[{ p: { windows: [{ ...calendar, resetRule: null }] } }, "providers.p.windows[0].resetRule: expected an object"],
	[
		{ p: { windows: [{ ...calendar, resetRule: { ...resetRule, at: "24:00" } }] } },
		"providers.p.windows[0].resetRule.at:",
	],
	[
		{ p: { windows: [{ ...calendar, resetRule: { ...resetRule, timeZone: "+02:00" } }] } },
		"providers.p.windows[0].resetRule.timeZone:",
	],
	[
		{ p: { windows: [{ ...calendar, resetRule: { ...resetRule, every: "month" } }] } },
		"providers.p.windows[0].resetRule.every:",
	],
	[
		{ p: { windows: [{ ...calendar, resetRule: { ...resetRule, every: "day", dayOfWeek: "monday" } }] } },
		"providers.p.windows[0].resetRule.dayOfWeek:",
	],
	[
		{ p: { windows: [{ ...calendar, resetRule: { ...resetRule, every: "week", dayOfWeek: "funday" } }] } },
		"providers.p.windows[0].resetRule.dayOfWeek:",
	],
	[
		{ p: { windows: [{ ...rolling, durationHours: 5 }] } },
		"providers.p.windows[0]: durationMinutes and durationHours are mutually exclusive",
	],
	[
		{ p: { windows: [{ name: "roll", kind: "rolling", unit: "usd", scope: "provider", durationHours: 0 }] } },
		"providers.p.windows[0].durationHours:",
	],
	[{ p: { windows: [{ ...calendar, durationHours: 5 }] } }, "providers.p.windows[0].durationHours: unknown key"],
	[
		{ p: { windows: [{ ...calendar, resetRule: { ...resetRule, typo: 0 } }] } },
		"providers.p.windows[0].resetRule.typo: unknown key",
	],
	[{ p: { windows: [{ ...calendar, limits: 100 }] } }, "providers.p.windows[0].limits: expected an object"],
	[
		{ p: { windows: [{ ...calendar, limits: { " ": 100 } }] } },
		"providers.p.windows[0].limits: expected non-blank model-id keys",
	],
	[{ p: { windows: [{ ...calendar, limits: { model: 0 } }] } }, 'providers.p.windows[0].limits["model"]:'],
] as const)("rejects invalid provider data: %j", (providers, error) => {
	const document = { profiles: {}, providers };
	expect(() => parseConfig(document)).toThrow(error);
	expect(Check(schema, document)).toBe(false);
});

it.each([
	"http://x",
	"https://x",
	"../x",
	"..\\x",
	"file:x",
	"a/b",
	"a\\b",
	".",
	"..",
	"",
	"Upper",
	"has space",
	"рrovider",
	"1reader",
	"a--b",
	"a-",
	"reader\n",
	"a".repeat(65),
	null,
])("rejects invalid collector ID %j in both validators", (id) => {
	const document = { profiles: {}, providers: { p: { collector: { id } } } };
	expect(Check(schema, document)).toBe(false);
	expect(() => parseConfigDocument(document)).toThrow("providers.p.collector.id:");
});

it("keeps Pi provider IDs independent of collector ID rules", () => {
	const providers = {
		"google-vertex": { collector: { id: "google-reader2" } },
		"openai-codex": {},
		anthropic: {},
		"Custom.Provider_1": { collector: { id: "a".repeat(64) } },
	};
	const document = { profiles: {}, providers };
	expect(Check(schema, document)).toBe(true);
	expect(parseConfigDocument(document)).toEqual({ profiles: [], providers });
});

it("lets both providers compete in the shipped lexicographic example", () => {
	const document = JSON.parse(readFileSync(new URL("../examples/policies.json", import.meta.url), "utf8"));
	const profile = parseConfig(document).find((entry) => entry.id === "lexicographic-example");
	if (!profile) throw new Error("missing lexicographic example");
	const members = profile.chain.map((ref, index) => ({
		ref,
		index,
		filters: [],
		fresh: true,
		snapshot: {
			provider: ref.provider,
			status: "available" as const,
			retrievedAt: 0,
			expiresAt: 2,
			windows: [
				{
					name: index === 0 ? "seven_day_fable" : "7d",
					scope: "provider" as const,
					usedPercent: index === 0 ? 50 : 20,
				},
			],
		},
	}));
	const previous = "anthropic/claude-fable-5-1";
	expect(evaluatePolicy(compilePolicy(profile), members, 1, { reason: "user", previous }).chosen).toBe(
		"openai-codex/gpt-6-astra",
	);
});

it("describes legacy optional defaults and rejects outer mutual exclusion", () => {
	for (const extra of [{}, { strategy: "balanced" }, { policy: { version: 1, kind: "strict-priority" } }])
		expect(Check(schema, { profiles: { test: { ...extra, chain: [{ model: "p/a" }] } } })).toBe(true);
	for (const extra of [{ strategy: "ordered" }, { policyByCaller: {} }])
		expect(
			Check(schema, {
				profiles: { test: { ...extra, policy: { version: 1, kind: "strict-priority" }, chain: [{ model: "p/a" }] } },
			}),
		).toBe(false);
});

it.each([
	[{ auto: true }, true],
	[{ auto: true, providerOrder: ["anthropic", "openai-codex"] }, true],
	[{ auto: true, profiles: { deep: { chain: [{ model: "mine/one" }] } } }, true],
	[{ auto: false, profiles: {} }, true],
	[{ auto: "yes" }, false],
	[{ auto: false }, false],
	[{ auto: true, profiles: null }, false],
	[{ auto: true, providerOrder: [] }, false],
	[{ auto: true, providerOrder: ["a", "a"] }, false],
	[{ auto: true, providerOrder: ["a/b"] }, false],
	[{ auto: true, providerOrder: "openai" }, false],
	[{ profiles: {}, providerOrder: ["anthropic"] }, false],
] as const)("checks automatic routing options in schema and parser for %j", (input, valid) => {
	expect(Check(schema, input)).toBe(valid);
	if (valid) expect(parseConfigDocument(input)).toMatchObject({ profiles: expect.any(Array) });
	else expect(() => parseConfigDocument(input)).toThrow();
});

it("accepts durationHours, weekly calendarReset, and diversity-balanced policy in both validators", () => {
	const document = {
		profiles: {
			div: {
				policy: {
					version: 1,
					kind: "diversity-balanced",
					switchMargin: 0.2,
					stickiness: "session",
					halfLifeMinutes: 5,
				},
				chain: [{ model: "p/a" }],
			},
		},
		providers: {
			p: {
				windows: [
					{ name: "5h", kind: "rolling", durationHours: 5, unit: "tokens", scope: "provider", limits: 1000 },
					{
						name: "weekly",
						kind: "calendar",
						resetRule: { at: "00:00", timeZone: "UTC", every: "week", dayOfWeek: "sunday" },
						unit: "requests",
						scope: "provider",
						limits: 500,
					},
					{
						name: "weekly-default",
						kind: "calendar",
						resetRule: { at: "00:00", timeZone: "UTC", every: "week" },
						unit: "requests",
						scope: "provider",
					},
				],
			},
		},
	};
	expect(Check(schema, document)).toBe(true);
	const parsed = parseConfigDocument(document);
	expect(parsed.providers?.p?.windows?.[0]).toEqual({
		name: "5h",
		kind: "rolling",
		durationMinutes: 300,
		unit: "tokens",
		scope: "provider",
		limits: 1000,
	});
	for (const badPolicy of [
		{ version: 1, kind: "diversity-balanced", halfLifeMinutes: 0 },
		{ version: 1, kind: "diversity-balanced", stickiness: "invalid" },
		{ version: 1, kind: "diversity-balanced", by: [] },
		{ version: 1, kind: "remaining-balanced", halfLifeMinutes: 5 },
		{ version: 1, kind: "remaining-balanced", stickiness: "session" },
	]) {
		const badDoc = { profiles: { test: { policy: badPolicy, chain: [{ model: "p/a" }] } } };
		expect(Check(schema, badDoc)).toBe(false);
		expect(() => parseConfig(badDoc)).toThrow();
	}
});

const chainKey = { metric: "chain-index", direction: "asc" };
const remainingKey = { metric: "remaining", window: "binding", direction: "desc" };

it.each([
	{ version: 1, kind: "strict-priority" },
	{ version: 1, kind: "lexicographic", by: [chainKey] },
	{ version: 1, kind: "remaining-balanced" },
	{ version: 1, kind: "remaining-balanced", switchMargin: 0.2, stickiness: "none" },
	{ version: 1, kind: "lexicographic", by: [remainingKey] },
	{ version: 1, kind: "lexicographic", by: [remainingKey, chainKey], switchMargin: 0.2, stickiness: "none" },
])("loads a config that names either alias as it was written: %j", (policy) => {
	const document = { profiles: { test: { policy, chain: [{ model: "p/a" }] } } };
	const written = JSON.stringify(document);
	expect(Check(schema, document)).toBe(true);
	// Nothing is renamed or expanded: the profile holds the policy under the name the file gave it.
	expect(parseConfig(document)).toStrictEqual([
		{ id: "test", name: "Router test", chain: [{ provider: "p", id: "a" }], policy },
	]);
	expect(JSON.stringify(document)).toBe(written);
});

it("describes the aliases in the shipped schema", () => {
	const { description, oneOf } = (
		schema as unknown as {
			definitions: {
				policy: { description: string; oneOf: { description: string; properties: { kind: { const: string } } }[] };
			};
		}
	).definitions.policy;
	const described = Object.fromEntries(oneOf.map((branch) => [branch.properties.kind.const, branch.description]));
	expect(Object.keys(described)).toEqual([
		"strict-priority",
		"remaining-balanced",
		"diversity-balanced",
		"lexicographic",
	]);
	for (const kind of ["strict-priority", "remaining-balanced", "lexicographic"]) expect(description).toContain(kind);
	expect(description).toMatch(/aliases of lexicographic/);
	// Each alias names its long form, as JSON a reader can paste; the long form names both aliases.
	expect(described["strict-priority"]).toContain(`Alias of lexicographic with by: [${JSON.stringify(chainKey)}]`);
	expect(described["remaining-balanced"]).toContain(
		`Alias of lexicographic with by: [${JSON.stringify(remainingKey)},${JSON.stringify(chainKey)}]`,
	);
	expect(described.lexicographic).toMatch(/strict-priority and remaining-balanced are aliases of/);
	expect(described["diversity-balanced"]).toContain("Not an alias");
});

it("ships each example under the alias its name states", () => {
	const document = JSON.parse(readFileSync(new URL("../examples/policies.json", import.meta.url), "utf8"));
	const shipped = Object.fromEntries(parseConfig(document).map((profile) => [profile.id, profile]));
	const spelled = (policy: unknown) =>
		compilePolicy(parseConfig({ profiles: { test: { policy, chain: [{ model: "p/a" }] } } })[0] as never);
	const compiled = (id: string) => {
		const profile = shipped[id];
		if (!profile) throw new Error(`missing ${id}`);
		expect(profile.name).toContain(profile.policy?.kind);
		expect(profile.name).toMatch(/lexicographic/);
		return compilePolicy(profile);
	};
	expect(compiled("priority-example")).toStrictEqual(spelled({ version: 1, kind: "lexicographic", by: [chainKey] }));
	expect(compiled("remaining-example")).toStrictEqual(
		spelled({
			version: 1,
			kind: "lexicographic",
			by: [remainingKey, chainKey],
			switchMargin: 0,
			stickiness: "continuation",
		}),
	);
	expect(compiled("lexicographic-example")).toStrictEqual(
		spelled({ version: 1, kind: "remaining-balanced", switchMargin: 0.2, stickiness: "none" }),
	);
});
