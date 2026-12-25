/**
 * The context size at which a session compacts, read from the model that answered:
 * `min(367,000, 90% of the window, 90% of the prompt size where the price goes up)`.
 * The registry supplies both numbers, so there is no list of models to maintain.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Upper bound for every model: where Claude Code compacts its 1M models. */
export const MAX_LIMIT_TOKENS = 367_000;

/** The share of a window or of a price step that the limit allows. */
export const LIMIT_SHARE = 0.9;

/** Lower price steps don't count: right after a compaction a session can be above one already. */
const MIN_PRICE_STEP = 200_000;

type Model = NonNullable<ExtensionContext["model"]>;

/** The limit of `model`, or `undefined` for one without a known window, which keeps Pi's trigger. */
export function compactionLimit(model: Pick<Model, "contextWindow" | "cost"> | undefined): number | undefined {
	if (!model || !(model.contextWindow > 0)) return undefined;
	const steps = (model.cost.tiers ?? []).map((tier) => tier.inputTokensAbove).filter((step) => step >= MIN_PRICE_STEP);
	return Math.floor(Math.min(MAX_LIMIT_TOKENS, LIMIT_SHARE * Math.min(model.contextWindow, ...steps)));
}
