/**
 * Curated first-party list-price table for the offline estimator.
 *
 * Every row below was read from an official first-party page on {@link PRICE_TABLE_CHECKED_AT} (UTC).
 * Sources: OpenAI API pricing, Anthropic pricing + models overview + model deprecations, Google Gemini
 * Developer API pricing, Cerebras inference docs. Rows are keyed by exact `(provider, id)`; nothing is
 * inferred from a name prefix, an alias, a subscription catalogue or a gateway. An identity that is not
 * listed, or is listed as `unknown`, stays unpriced, never zero.
 *
 * Deliberately NOT carried over from the fork's table (rates unverified or unverifiable today):
 * `openai-codex` (subscription vs API equivalence unestablished), `amazon-bedrock`, xAI (the long-context
 * threshold is not published), `openai` models absent from the current page (gpt-5, gpt-5-mini/nano/pro,
 * o3, o3-pro), Google models whose audio rate differs from the text rate (counters cannot tell them
 * apart) and the archived OpenRouter / Vercel AI Gateway feeds (third-party data, see the README).
 *
 * Rates are USD per million tokens, Standard tier, global. Batch, Flex, Fast, Priority, Ultrafast,
 * regional/data-residency uplifts and non-token charges are excluded by every row's `conditions`.
 */
import type { PricingModel } from "./pricing.ts";

/** UTC date the sources above were read. */
export const PRICE_TABLE_CHECKED_AT = "2026-12-13";

const OPENAI_SOURCE = "https://developers.openai.com/api/docs/pricing.md";
const ANTHROPIC_SOURCE =
	"https://platform.claude.com/docs/en/about-claude/pricing.md; https://platform.claude.com/docs/en/about-claude/model-deprecations.md; https://platform.claude.com/docs/en/about-claude/models/overview.md";
const GOOGLE_SOURCE = "https://ai.google.dev/gemini-api/docs/pricing.md.txt";
const CEREBRAS_SOURCE = "https://inference-docs.cerebras.ai/models/";

type Category = "input" | "output" | "cacheRead" | "cacheWrite";

interface Rates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	cacheWrite12h?: number;
}

interface Row {
	rates: Rates;
	/** Request-wide tier: applies when all input, cached included, exceeds `inputTokensAbove`. */
	tier?: Rates & { inputTokensAbove: number };
	source: string;
	conditions: string;
	unavailable?: Category[];
	retiredOn?: string;
	maxContextTokens?: number;
	maxOutputTokens?: number;
}

/** A listed identity whose price cannot be asserted; `reason` surfaces in the stats UI. */
interface UnknownRow {
	unknown: string;
}

const OPENAI_LONG = 272_000;
const OPENAI_CONDITIONS =
	"Standard, global, API list price; explicit 30m and 12h cache writes only, short writes need the caller's short-lifetime assertion. Batch, Flex, Fast, Ultrafast, regional uplift and non-token charges excluded. Long-context rates apply above 272000 input tokens.";
const OPENAI_FLAT_CONDITIONS =
	"Standard, global, API list price; no cache-write price is published. Batch, Flex, Fast, regional uplift and non-token charges excluded.";

/** `[input, output, cacheRead, write30m, write12h]`. */
type OpenAiRates = readonly [number, number, number, number, number];
const gpt = (short: OpenAiRates, long: OpenAiRates): Row => {
	const rates = (r: OpenAiRates): Rates => ({
		input: r[0],
		output: r[1],
		cacheRead: r[2],
		cacheWrite: r[3],
		cacheWrite12h: r[4],
	});
	return {
		rates: rates(short),
		tier: { inputTokensAbove: OPENAI_LONG, ...rates(long) },
		source: OPENAI_SOURCE,
		conditions: OPENAI_CONDITIONS,
	};
};
/** Rows whose table lists input, output and cached input, with long context but no write prices. */
const gptNoWrite = (short: readonly [number, number, number], long: readonly [number, number, number]): Row => ({
	rates: { input: short[0], output: short[1], cacheRead: short[2], cacheWrite: 0 },
	tier: { inputTokensAbove: OPENAI_LONG, input: long[0], output: long[1], cacheRead: long[2], cacheWrite: 0 },
	source: OPENAI_SOURCE,
	conditions: OPENAI_CONDITIONS,
	unavailable: ["cacheWrite"],
});
const gptFlat = (input: number, output: number, cacheRead: number | null): Row => ({
	rates: { input, output, cacheRead: cacheRead ?? 0, cacheWrite: 0 },
	source: OPENAI_SOURCE,
	conditions: OPENAI_FLAT_CONDITIONS,
	unavailable: cacheRead === null ? ["cacheRead", "cacheWrite"] : ["cacheWrite"],
});

const ASTRA_62 = gpt([8, 40, 0.4, 10, 20], [16, 60, 0.8, 20, 40]);
const SOL_61 = gpt([2, 10, 0.1, 2.5, 5], [4, 15, 0.2, 5, 10]);

const OPENAI: Record<string, Row | UnknownRow> = {
	"gpt-6.3-astra": ASTRA_62,
	"gpt-6.2-astra": ASTRA_62,
	"gpt-6.2-sol": SOL_61,
	"gpt-6.1-sol": SOL_61,
	"gpt-6.1-terra": gpt([1, 5, 0.05, 1.25, 2.5], [2, 7.5, 0.1, 2.5, 5]),
	"gpt-6-luna": gpt([0.1, 0.5, 0.01, 0.125, 0.25], [0.2, 0.75, 0.02, 0.25, 0.5]),
	"gpt-6-astra": gpt([10, 50, 1, 12.5, 25], [20, 75, 2, 25, 50]),
	"gpt-6-sol": gpt([2, 10, 0.2, 2.5, 5], [4, 15, 0.4, 5, 10]),
	"gpt-5.6-sol": gpt([5, 30, 0.5, 6.25, 12.5], [10, 45, 1, 12.5, 25]),
	"gpt-5.6-terra": gpt([2, 12, 0.2, 2.5, 5], [4, 18, 0.4, 5, 10]),
	"gpt-5.6-luna": gpt([0.2, 1.2, 0.02, 0.25, 0.5], [0.4, 1.8, 0.04, 0.5, 1]),
	"gpt-5.5": gptNoWrite([5, 30, 0.5], [10, 45, 1]),
	"gpt-5.4": gptNoWrite([2.5, 15, 0.25], [5, 22.5, 0.5]),
	"gpt-5.5-pro": {
		rates: { input: 30, output: 180, cacheRead: 0, cacheWrite: 0 },
		tier: { inputTokensAbove: OPENAI_LONG, input: 60, output: 270, cacheRead: 0, cacheWrite: 0 },
		source: OPENAI_SOURCE,
		conditions: OPENAI_CONDITIONS,
		unavailable: ["cacheRead", "cacheWrite"],
	},
	"gpt-5.4-pro": {
		rates: { input: 30, output: 180, cacheRead: 0, cacheWrite: 0 },
		tier: { inputTokensAbove: OPENAI_LONG, input: 60, output: 270, cacheRead: 0, cacheWrite: 0 },
		source: OPENAI_SOURCE,
		conditions: OPENAI_CONDITIONS,
		unavailable: ["cacheRead", "cacheWrite"],
	},
	"gpt-5.4-mini": gptFlat(0.75, 4.5, 0.075),
	"gpt-5.4-nano": gptFlat(0.2, 1.25, 0.02),
	"gpt-5.2": gptFlat(1.75, 14, 0.175),
	"gpt-5.2-pro": gptFlat(21, 168, null),
	"gpt-5.1": gptFlat(1.25, 10, 0.125),
	"gpt-4.1": gptFlat(2, 8, 0.5),
	"gpt-4.1-mini": gptFlat(0.4, 1.6, 0.1),
	"gpt-4o": gptFlat(2.5, 10, 1.25),
	"gpt-4o-mini": gptFlat(0.15, 0.6, 0.075),
};

const ANTHROPIC_CONDITIONS =
	"Standard, global first-party Claude API; 5m or 1h cache writes. Batch, Fast mode, US-only inference uplift (1.1x), regional/partner-cloud pricing and server-tool charges excluded.";

/** `[input, output, cacheRead, write5m, write1h]`. */
type ClaudeRates = readonly [number, number, number, number, number];
const claudeRates = (r: ClaudeRates): Rates => ({
	input: r[0],
	output: r[1],
	cacheRead: r[2],
	cacheWrite: r[3],
	cacheWrite1h: r[4],
});
const claude = (r: ClaudeRates, limits: Partial<Row> = {}): Row => ({
	rates: claudeRates(r),
	source: ANTHROPIC_SOURCE,
	conditions: ANTHROPIC_CONDITIONS,
	...limits,
});
const ONE_M = { maxContextTokens: 1_000_000, maxOutputTokens: 128_000 };
const SMALL = { maxContextTokens: 200_000, maxOutputTokens: 64_000 };
const OPUS_LEGACY: ClaudeRates = [5, 25, 0.5, 6.25, 10];
// Anthropic announced the retirement of claude-opus-4-5 (dated and undated) for 2027-01-22.
const OPUS_45 = claude(OPUS_LEGACY, { ...SMALL, retiredOn: "2027-01-22" });

const ANTHROPIC: Record<string, Row | UnknownRow> = {
	"claude-fable-5-2": claude([8, 40, 0.2, 10, 16], ONE_M),
	"claude-fable-5-1": claude([10, 50, 0.25, 12.5, 20]),
	"claude-fable-5": claude([10, 50, 1, 12.5, 20]),
	"claude-opus-5-5": claude([4, 20, 0.2, 5, 8], ONE_M),
	"claude-opus-5": claude(OPUS_LEGACY),
	"claude-opus-4-8": claude(OPUS_LEGACY),
	"claude-opus-4-7": claude(OPUS_LEGACY),
	"claude-opus-4-6": claude(OPUS_LEGACY, ONE_M),
	"claude-opus-4-5": OPUS_45,
	"claude-opus-4-5-20251101": OPUS_45,
	"claude-sonnet-5-5": claude([2, 10, 0.1, 2.5, 4], ONE_M),
	"claude-sonnet-5": claude([2, 10, 0.2, 2.5, 4], ONE_M),
	"claude-sonnet-4-6": claude([3, 15, 0.3, 3.75, 6], ONE_M),
	"claude-haiku-5-5": {
		...claude([0.1, 0.5, 0.01, 0.125, 0.2], ONE_M),
		tier: { inputTokensAbove: 100_000, ...claudeRates([0.5, 2.5, 0.05, 0.625, 1]) },
	},
	"claude-haiku-4-5-20251001": claude([1, 5, 0.1, 1.25, 2], SMALL),
};

const GOOGLE_STANDARD =
	"Gemini Developer API paid Standard tier, text/image/video input only; explicit-cache storage ($/M tokens/hour) is a separate meter and Batch, Flex, Priority, grounding and non-token charges are excluded.";
const geminiFlat = (input: number, output: number, cacheRead: number, extra: Partial<Row> = {}): Row => ({
	rates: { input, output, cacheRead, cacheWrite: 0 },
	source: GOOGLE_SOURCE,
	conditions: GOOGLE_STANDARD,
	unavailable: ["cacheWrite"],
	...extra,
});
const GEMINI_4_NOTE = `${GOOGLE_STANDARD} Caching is implicit only; Google bills Gemini 4 cache writes at 1.25x input from 2027-01-12, which has no token rate here, so writes stay unpriced.`;
const GEMINI_4_CARBON = geminiFlat(4, 20, 0.2, { conditions: GEMINI_4_NOTE });
// Time-limited launch price: Google doubles these rates on 2027-01-01, which one row cannot carry.
const GEMINI_FLASH_LAUNCH = geminiFlat(0.75, 3.75, 0.075, {
	retiredOn: "2027-01-01",
	conditions: `${GOOGLE_STANDARD} Listed rates end 2026-12-31 (doubled from 2027-01-01, not applied).`,
});
const GEMINI_31_PRO = (): Row => ({
	...geminiFlat(2, 12, 0.2),
	tier: { inputTokensAbove: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 },
});
const AUDIO_SPLIT =
	"Google publishes a different audio input/cache rate and the counters cannot distinguish audio, so a text-only rate would misstate the contract.";

const GOOGLE: Record<string, Row | UnknownRow> = {
	"gemini-4-carbon": GEMINI_4_CARBON,
	// Deprecated: requests route to Carbon at Carbon rates from 2026-12-15; the rates are identical.
	"gemini-4-argon": GEMINI_4_CARBON,
	"gemini-4-neon": geminiFlat(3, 15, 0.15, { conditions: GEMINI_4_NOTE }),
	"gemini-4-hydrogen": geminiFlat(1.5, 7.5, 0.075, { conditions: GEMINI_4_NOTE }),
	"gemini-3.8-flash": GEMINI_FLASH_LAUNCH,
	"gemini-3.6-flash": GEMINI_FLASH_LAUNCH,
	"gemini-3.5-flash-lite": geminiFlat(0.3, 2.5, 0.03),
	"gemini-3.1-pro-preview": GEMINI_31_PRO(),
	"gemini-3.1-pro-preview-customtools": GEMINI_31_PRO(),
	"gemini-3.1-flash-lite": { unknown: AUDIO_SPLIT },
	"gemini-3-flash-preview": { unknown: AUDIO_SPLIT },
	"gemini-2.5-flash-lite": { unknown: AUDIO_SPLIT },
};

const CEREBRAS_CONDITIONS =
	"Cerebras Developer (pay-as-you-go) shared inference list price; no cache price is published, so cache reads and writes stay unpriced. Enterprise, volume and dedicated pricing excluded.";
const cerebras = (input: number, output: number, slug: string): Row => ({
	rates: { input, output, cacheRead: 0, cacheWrite: 0 },
	source: `${CEREBRAS_SOURCE}${slug}.md`,
	conditions: CEREBRAS_CONDITIONS,
	unavailable: ["cacheRead", "cacheWrite"],
});

const CEREBRAS: Record<string, Row | UnknownRow> = {
	"gpt-oss-120b": cerebras(0.35, 0.75, "openai-oss"),
	"qwen-3.8-27b": cerebras(0.99, 1.49, "qwen-3.8-27b"),
};

const XAI_UNKNOWN =
	"xAI publishes a long-context rate surcharge without a documented threshold on its models page, so the base rate cannot be applied safely.";
const XAI: Record<string, Row | UnknownRow> = Object.fromEntries(
	["grok-4.3", "grok-4.5", "grok-4.6", "grok-4.7"].map((id) => [id, { unknown: XAI_UNKNOWN }]),
);

const TABLE: Record<string, Record<string, Row | UnknownRow>> = {
	openai: OPENAI,
	anthropic: ANTHROPIC,
	google: GOOGLE,
	cerebras: CEREBRAS,
	xai: XAI,
};

/** Every `[provider, id]` the table lists, priced or explicitly unknown. */
export function curatedIdentities(): [string, string][] {
	return Object.entries(TABLE).flatMap(([provider, rows]) =>
		Object.keys(rows).map((id): [string, string] => [provider, id]),
	);
}

/** The curated, assessed `cost` for an exact identity, or `undefined` when the table does not list it. */
export function curatedCost(provider: string, id: string): Record<string, unknown> | undefined {
	const providerRows = TABLE[provider];
	if (!providerRows || !Object.hasOwn(providerRows, id)) return undefined;
	const row = providerRows[id] as Row | UnknownRow;
	if ("unknown" in row)
		return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assessment: { status: "unknown", reason: row.unknown } };
	const { rates, tier, source, conditions, unavailable, retiredOn, maxContextTokens, maxOutputTokens } = row;
	return {
		...rates,
		...(tier ? { tiers: [tier] } : {}),
		assessment: {
			status: "verified",
			source,
			checkedAt: PRICE_TABLE_CHECKED_AT,
			unit: "usd-per-million-tokens",
			conditions,
			unavailable: unavailable ?? [],
			...(retiredOn ? { retiredOn } : {}),
			...(maxContextTokens ? { maxContextTokens } : {}),
			...(maxOutputTokens ? { maxOutputTokens } : {}),
		},
	};
}

/**
 * Overlay the curated table on a loaded model. A cost that already carries an `assessment` (a custom
 * `models.json` entry, a newer catalogue) is never replaced; an unlisted identity is returned untouched.
 */
export function withCuratedPricing(model: PricingModel): PricingModel {
	const own = model.cost;
	if (typeof own === "object" && own !== null && "assessment" in own && own.assessment !== undefined) return model;
	if ((model.type ?? "chat") !== "chat") return model;
	const cost = curatedCost(model.provider, model.id);
	return cost ? { ...model, cost } : model;
}
