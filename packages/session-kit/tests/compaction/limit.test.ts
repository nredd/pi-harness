/** The limit of each model, and what `turn_end` does at it (#2017). */
import type { CompactionResult, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { register } from "../../src/compaction/index.ts";
import { compactionLimit } from "../../src/compaction/limit.ts";
import type { LocalCompactionPreparation } from "../../src/compaction/precompact.ts";
import { DEFAULT_COMPACTION_CONFIG } from "../../src/config.ts";

const model = (contextWindow: number, ...steps: number[]) => ({
	contextWindow,
	cost: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		tiers: steps.map((inputTokensAbove) => ({ input: 2, output: 2, cacheRead: 0, cacheWrite: 0, inputTokensAbove })),
	},
});

describe("compactionLimit", () => {
	it.each([
		["claude-opus-5-6, claude-sonnet-5-6, claude-fable-5-2", model(1_000_000), 367_000],
		["claude-haiku-5-5, whose step is too low to count", model(1_000_000, 100_000), 367_000],
		["openai-codex gpt-6.1-terra, gpt-6.2-sol", model(500_000, 272_000), 244_800],
		["openai-codex gpt-6.2-astra, gpt-6.3-astra, gpt-6-luna", model(272_000, 272_000), 244_800],
		["openai gpt-6-luna", model(922_000, 272_000), 244_800],
		["gemini-4", model(1_048_576), 367_000],
		["a small window", model(128_000), 115_200],
		["a step at 200,000", model(1_000_000, 200_000), 180_000],
	])("%s", (_name, input, expected) => {
		expect(compactionLimit(input)).toBe(expected);
	});

	it("has none for a model without a known window", () => {
		expect(compactionLimit(undefined)).toBeUndefined();
		expect(compactionLimit(model(0))).toBeUndefined();
		expect(compactionLimit({ contextWindow: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })).toBe(
			900,
		);
	});
});

const entries = Array.from({ length: 8 }, (_, i) => ({
	type: "message",
	id: `m-${i}`,
	parentId: i ? `m-${i - 1}` : null,
	timestamp: new Date(i).toISOString(),
	message: { role: "user", content: "x".repeat(40_000), timestamp: i },
})) as unknown as SessionEntry[];

type Settings = ReturnType<ExtensionAPI["getSettings"]>;

const models: Record<string, ReturnType<typeof model>> = {
	big: model(1_000_000),
	small: model(272_000, 272_000),
	tiny: model(100_000),
};

function setup(settings: Settings["compaction"] = {}, modelLimits = true) {
	const runCompact = vi.fn(
		async (preparation: LocalCompactionPreparation): Promise<CompactionResult> => ({
			summary: "SUMMARY",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		}),
	);
	const rec = createRecordingPi({ settings: { compaction: settings } as Settings });
	// The router answers the admission check at once; without an answer it takes 100 ms to fail open.
	rec.pi.events.on("router:rpc:admit", (request) => {
		const { requestId } = request as { requestId: string };
		rec.pi.events.emit(`router:rpc:admit:reply:${requestId}`, { success: true, data: { ok: true } });
	});
	register(rec.pi, {
		compaction: { ...DEFAULT_COMPACTION_CONFIG, modelLimits },
		runCompact,
	});
	/** One reply of `name` that leaves `tokens` in context; the drafts the handlers return. */
	const turn = async (
		tokens: number | null,
		name = "small",
		{ outcome = "completed", stopReason = "toolUse", drafts = [] as unknown[] } = {},
	) => {
		const ctx = {
			model: { provider: "p", id: "big" },
			modelRegistry: { find: (_provider: string, id: string) => models[id] },
			getContextUsage: () => ({ tokens, contextWindow: models[name]?.contextWindow ?? 272_000, percent: 0 }),
			sessionManager: {
				getSessionId: () => "s",
				getSessionFile: () => "/synthetic/session.jsonl",
				getBranch: () => entries,
			},
		} as unknown as ExtensionContext;
		let returned: unknown[] | undefined;
		for (const handler of rec.handlers.get("turn_end") ?? []) {
			const result = (await handler(
				{ message: { role: "assistant", provider: "p", model: name, stopReason }, outcome, entries: drafts },
				ctx,
			)) as { entries?: unknown[] } | undefined;
			returned = result?.entries ?? returned;
		}
		await new Promise((resolve) => setImmediate(resolve));
		return returned;
	};
	return { turn, runCompact };
}

describe("turn_end at the limit", () => {
	it("writes the summary at the limit of the model that answered and puts it in on a later turn", async () => {
		const { turn, runCompact } = setup();
		expect(await turn(244_799)).toBeUndefined();
		expect(await turn(244_800, "big")).toBeUndefined();
		expect(runCompact).not.toHaveBeenCalled();
		expect(await turn(244_800)).toBeUndefined();
		expect(runCompact).toHaveBeenCalledTimes(1);

		const earlier = { type: "custom", customType: "theirs" };
		const drafts = await turn(250_000, "small", { drafts: [earlier] });
		expect(drafts).toEqual([
			earlier,
			expect.objectContaining({
				type: "compaction",
				firstKeptEntryId: runCompact.mock.calls[0]?.[0].firstKeptEntryId,
				summary: expect.stringMatching(/^SUMMARY\n\n.*\$PI_SESSION_FILE/),
			}),
		]);
		expect(runCompact).toHaveBeenCalledTimes(1);
	});

	it.each([
		["a failed reply", { outcome: "error", stopReason: "error" }],
		["an aborted one", { outcome: "aborted", stopReason: "aborted" }],
		["a truncated one", { stopReason: "length" }],
		["another extension's compaction", { drafts: [{ type: "compaction", summary: "theirs" }] }],
	])("keeps the ready summary back after %s", async (_name, turnOptions) => {
		const { turn, runCompact } = setup();
		await turn(250_000);
		expect(await turn(250_000, "small", turnOptions)).toBeUndefined();
		expect(await turn(250_000)).toHaveLength(1);
		expect(runCompact).toHaveBeenCalledTimes(1);
	});

	// Held for the higher limit, it would keep everything since its anchor: too much for the lower one.
	it("puts it in at the limit it was written for while a model with a higher limit answers", async () => {
		const { turn } = setup();
		await turn(250_000);
		expect(await turn(244_799, "big")).toBeUndefined();
		expect(await turn(null)).toBeUndefined();
		expect(await turn(250_000, "big")).toHaveLength(1);
	});

	it("puts in at the current limit one written while no limit was known", async () => {
		const { turn, runCompact } = setup();
		await turn(200_000, "unknown");
		expect(runCompact).toHaveBeenCalledTimes(1);
		expect(await turn(250_000)).toHaveLength(1);
	});

	it("puts it in at the current limit where that is the lower one", async () => {
		const { turn, runCompact } = setup();
		await turn(367_000, "big");
		expect(runCompact).toHaveBeenCalledTimes(1);
		expect(await turn(250_000)).toHaveLength(1);
	});

	it("does nothing with `compaction.enabled: false`", async () => {
		const { turn, runCompact } = setup({ enabled: false });
		await turn(250_000);
		expect(await turn(900_000)).toBeUndefined();
		expect(runCompact).not.toHaveBeenCalled();
	});

	it.each([
		["compaction.keepRecentTokens", { keepRecentTokens: 30_000 }, 30_000],
		[
			"the override of the selected model",
			{ keepRecentTokens: 30_000, modelOverrides: { "p/big": { keepRecentTokens: 25_000 } } },
			25_000,
		],
	])("keeps what %s says", async (_name, settings, keep) => {
		const { turn, runCompact } = setup(settings);
		await turn(250_000);
		expect(runCompact.mock.calls[0]?.[0].settings.keepRecentTokens).toBe(keep);
	});

	it.each([
		["the switch off", false, "small"],
		["a model the registry doesn't know", true, "unknown"],
	])("leaves Pi's trigger alone with %s, writing ahead of it", async (_name, modelLimits, name) => {
		const { turn, runCompact } = setup({}, modelLimits);
		await turn(191_000, name);
		expect(runCompact).not.toHaveBeenCalled();
		// 75% of 272,000 - 16,384.
		await turn(191_712, name);
		expect(runCompact).toHaveBeenCalledTimes(1);
		expect(await turn(250_000, name)).toBeUndefined();
	});

	// A summary written early against a lowered trigger would keep so much that Pi compacted twice.
	it("doesn't start earlier for a larger reserve, which puts Pi's trigger below the limit", async () => {
		const { turn, runCompact } = setup({ reserveTokens: 100_000 });
		// Neither at 75% of Pi's budget of 172,000 nor at the limit of 244,800.
		await turn(191_000);
		expect(runCompact).not.toHaveBeenCalled();
		await turn(191_712);
		expect(runCompact).toHaveBeenCalledTimes(1);
		expect(runCompact.mock.calls[0]?.[0].settings.reserveTokens).toBe(16_384);
	});

	it("writes ahead of Pi's trigger where that comes before the limit", async () => {
		const { turn, runCompact } = setup();
		// 75% of 100,000 - 16,384, below the limit of 90,000.
		await turn(62_712, "tiny");
		expect(runCompact).toHaveBeenCalledTimes(1);
		expect(await turn(70_000, "tiny")).toBeUndefined();
	});
});
