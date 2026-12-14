import assert from "node:assert/strict";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import {
	CAPABILITY_DETAIL_PATH,
	checkWorkflowCapabilityPublications,
	writeWorkflowCapabilityPublications,
} from "../src/workflow-authoring-reference.js";

const PACKAGE = join(import.meta.dirname, "..");

/** A throwaway package root holding the files the generators read and write. */
function copyRoot(): string {
	const root = makeOwnedTempDir("pi-dw-root-").dir;
	cpSync(join(PACKAGE, "skills"), join(root, "skills"), { recursive: true });
	cpSync(join(PACKAGE, "README.md"), join(root, "README.md"));
	cpSync(join(PACKAGE, "package.json"), join(root, "package.json"));
	return root;
}

test("writeWorkflowCapabilityPublications refreshes every stale surface under a root", () => {
	const root = copyRoot();
	writeFileSync(join(root, CAPABILITY_DETAIL_PATH), "stale");
	writeFileSync(join(root, "skills/workflow-authoring/references/capabilities.md"), "stale");
	writeFileSync(
		join(root, "README.md"),
		readFileSync(join(root, "README.md"), "utf8").replace("| agent |", "| stale |"),
	);
	assert.equal(checkWorkflowCapabilityPublications(root).length, 3);
	writeWorkflowCapabilityPublications(root);
	assert.deepEqual(checkWorkflowCapabilityPublications(root), []);
});

test("writeWorkflowCapabilityPublications refuses a document without exactly one table anchor pair", () => {
	const root = copyRoot();
	writeFileSync(join(root, "README.md"), "# no generated table here\n");
	assert.throws(
		() => writeWorkflowCapabilityPublications(root),
		/Missing or duplicate generated capability-table anchors in README\.md/,
	);
	assert.deepEqual(checkWorkflowCapabilityPublications(root), ["README.md"]);
});
