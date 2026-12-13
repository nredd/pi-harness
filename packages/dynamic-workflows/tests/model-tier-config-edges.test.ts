import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import {
	formatTierFallbackNotice,
	loadModelTierConfig,
	rankByCapability,
	sortedTierNames,
} from "../src/model-tier-config.js";

test("rankByCapability projects unpriced models onto the known price range by name hint", () => {
	const ranked = rankByCapability([
		{ spec: "p/priced-mid", costOutput: 5 },
		{ spec: "p/priced-high", costOutput: 20 },
		{ spec: "p/priced-low", costOutput: 1 },
		{ spec: "p/unpriced-big-opus" },
		{ spec: "p/unpriced-small-mini" },
		{ spec: "p/unpriced-neutral" },
	]).map((model) => model.spec);
	// Projected costs: small-hint -> min, neutral -> median, big-hint -> max; ties break on hint, then order.
	assert.deepEqual(ranked, [
		"p/unpriced-small-mini",
		"p/priced-low",
		"p/priced-mid",
		"p/unpriced-neutral",
		"p/priced-high",
		"p/unpriced-big-opus",
	]);
});

test("formatTierFallbackNotice shows a placeholder when no model can be suggested", () => {
	assert.match(formatTierFallbackNotice(undefined, []), /small=\? {2}medium=\? {2}big=\?/);
	assert.match(formatTierFallbackNotice("p/current", []), /fall back to p\/current/);
});

test("loadModelTierConfig ignores an empty cwd overlay and merges project tiers over global ones", () => {
	const root = makeOwnedTempDir("pi-dw-tiers-").dir;
	const global = join(root, "global.json");
	const project = join(root, "project.json");
	writeFileSync(global, JSON.stringify({ tiers: { small: "g/small", big: "g/big" } }));
	assert.deepEqual(loadModelTierConfig({ configPath: global, cwd: "" }), { tiers: { small: "g/small", big: "g/big" } });
	writeFileSync(project, JSON.stringify({ tiers: { big: "p/big", extra: "p/extra" } }));
	assert.deepEqual(loadModelTierConfig({ configPath: global, projectConfigPath: project }), {
		tiers: { small: "g/small", big: "p/big", extra: "p/extra" },
	});
});

test("sortedTierNames orders the standard tiers first and unknown tiers alphabetically after them", () => {
	assert.deepEqual(sortedTierNames({ tiers: { zeta: "z", big: "b", alpha: "a", small: "s", medium: "m" } }), [
		"small",
		"medium",
		"big",
		"alpha",
		"zeta",
	]);
	mkdirSync(join(makeOwnedTempDir("pi-dw-tiers-unused-").dir, "x"));
});
