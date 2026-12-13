/** Coverage for the guidance acceptance failure paths: a missing frozen file and a manifest without its entry. */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { onTestFinished, test } from "vitest";
import { acceptWorkflowGuidance } from "../src/accept-workflow-guidance.js";
import { WORKFLOW_AUTHORING_FROZEN_FILES } from "../src/workflow-authoring-coverage.js";

const MANIFEST_PATH = "src/workflow-authoring-coverage.ts";

function fixture(manifest: string): string {
	const root = makeTestTempDir("dw-accept-cov-", onTestFinished);
	mkdirSync(join(root, dirname(MANIFEST_PATH)), { recursive: true });
	writeFileSync(join(root, MANIFEST_PATH), manifest);
	return root;
}

test("rejects a frozen path whose file is missing from the root", () => {
	const root = fixture(readFileSync(join(import.meta.dirname, "..", MANIFEST_PATH), "utf8"));
	const frozen = WORKFLOW_AUTHORING_FROZEN_FILES[0];
	assert.throws(() => acceptWorkflowGuidance(root, [frozen.path]), /file is missing/);
});

test("rejects a manifest that no longer holds the expected frozen entry", () => {
	const root = fixture("export const unrelated = true;\n");
	const frozen = WORKFLOW_AUTHORING_FROZEN_FILES[0];
	const file = join(root, frozen.path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "guidance\n");
	assert.throws(() => acceptWorkflowGuidance(root, [frozen.path]), /does not contain the expected frozen entry/);
	assert.equal(readFileSync(join(root, MANIFEST_PATH), "utf8"), "export const unrelated = true;\n");
});
