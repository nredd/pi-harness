import type { Harness } from "@nredd/pi-test-lib/harness";
import { runStockPrint } from "@nredd/pi-test-lib/stock-rpc";
import { defaultConfig, FEATURES, type Feature, type KitConfig } from "../../../src/config.ts";

/** Build a KitConfig with only the listed features enabled. */
export function onlyFeatures(...enabled: Feature[]): KitConfig {
	const set = new Set<Feature>(enabled);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = set.has(feature);
	return config;
}

/** Run stock `runPrintMode` while capturing both stdout and stderr. */
export const runPrintCapture = (harness: Harness, mode: "text" | "json", initialMessage: string) =>
	runStockPrint(harness, { mode, initialMessage });
