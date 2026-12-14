/** Coverage for settings saves over a file that is not a JSON object. */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { it, onTestFinished } from "vitest";
import { loadWorkflowSettings, saveWorkflowSettings } from "../src/workflow-settings.js";

for (const [label, body] of [
	["a JSON array", "[1, 2]"],
	["broken JSON", "{not json"],
] as const) {
	it(`replaces ${label} with the saved settings object`, () => {
		const path = join(makeTestTempDir("dw-settings-cov-", onTestFinished), "settings.json");
		writeFileSync(path, body);
		saveWorkflowSettings({ keywordTriggerEnabled: false }, path);
		assert.equal(JSON.parse(readFileSync(path, "utf8")).keywordTriggerEnabled, false);
		assert.equal(loadWorkflowSettings(path).keywordTriggerEnabled, false);
	});
}
