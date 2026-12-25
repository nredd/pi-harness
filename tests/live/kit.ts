/** This checkout's `session-kit` with compaction alone, so it adds no tool, prompt text or request. */
import { defaultConfig, FEATURES } from "../../packages/session-kit/src/config.ts";
import { createSessionKit } from "../../packages/session-kit/src/index.ts";

const config = defaultConfig();
for (const feature of FEATURES) config.features[feature] = feature === "compaction";
// No background summary: it would be a paid request that nothing uses.
config.compaction.minNetSavingsTokens = Number.MAX_SAFE_INTEGER;

export default createSessionKit({ config });
