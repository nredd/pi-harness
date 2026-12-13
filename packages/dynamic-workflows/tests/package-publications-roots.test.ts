import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import {
	CAPABILITY_DETAIL_PATH,
	checkWorkflowCapabilityPublications,
	writeWorkflowCapabilityPublications,
} from "../src/workflow-authoring-reference.js";
import {
	checkWorkflowContextMeasurement,
	measureWorkflowContextSurfaces,
	WORKFLOW_CONTEXT_MEASUREMENT_PATH,
	writeWorkflowContextMeasurement,
} from "../src/workflow-context-measurement.js";

const PACKAGE = join(import.meta.dirname, "..");

/** A throwaway package root holding the files the generators read and write. */
function copyRoot(): string {
	const root = makeOwnedTempDir("pi-dw-root-").dir;
	cpSync(join(PACKAGE, "skills"), join(root, "skills"), { recursive: true });
	cpSync(join(PACKAGE, "README.md"), join(root, "README.md"));
	cpSync(join(PACKAGE, "package.json"), join(root, "package.json"));
	mkdirSync(join(root, "src/generated"), { recursive: true });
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

test("writeWorkflowContextMeasurement writes a measurement the check accepts", () => {
	const root = copyRoot();
	const measurement = writeWorkflowContextMeasurement(root);
	assert.equal(measurement.formatVersion, 3);
	assert.equal(checkWorkflowContextMeasurement(root), true);
	assert.ok(readFileSync(join(root, WORKFLOW_CONTEXT_MEASUREMENT_PATH), "utf8").endsWith("}\n"));
	writeFileSync(
		join(root, "skills/workflow-authoring/SKILL.md"),
		`${readFileSync(join(root, "skills/workflow-authoring/SKILL.md"), "utf8")}\nmore`,
	);
	assert.equal(checkWorkflowContextMeasurement(root), false);
});

test("measureWorkflowContextSurfaces resolves pi.skills entries that name one skill or a directory of skills", () => {
	const root = copyRoot();
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	for (const skills of [["./skills/workflow-authoring"], ["skills/workflow-authoring", "./skills"]]) {
		writeFileSync(join(root, "package.json"), JSON.stringify({ ...manifest, pi: { ...manifest.pi, skills } }));
		const roots = measureWorkflowContextSurfaces(root).surfaces.registeredSkillsDiscovery.skills.map(
			(skill) => skill.root,
		);
		assert.ok(roots.includes("skills/workflow-authoring"));
	}
	// A directory entry that is a plain file or holds a directory without SKILL.md contributes nothing.
	mkdirSync(join(root, "skills/not-a-skill"), { recursive: true });
	writeFileSync(join(root, "skills/loose.md"), "x");
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ ...manifest, pi: { ...manifest.pi, skills: ["./skills"] } }),
	);
	const roots = measureWorkflowContextSurfaces(root).surfaces.registeredSkillsDiscovery.skills.map(
		(skill) => skill.root,
	);
	assert.deepEqual(roots, ["skills/workflow-authoring", "skills/workflow-patterns"]);
});

test("measureWorkflowContextSurfaces rejects an unusable skills manifest and a skill without metadata", () => {
	const root = copyRoot();
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	for (const skills of [undefined, [], "skills", [1]]) {
		writeFileSync(join(root, "package.json"), JSON.stringify({ ...manifest, pi: { ...manifest.pi, skills } }));
		assert.throws(() => measureWorkflowContextSurfaces(root), /non-empty pi\.skills array/);
	}
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ ...manifest, pi: { ...manifest.pi, skills: ["./skills"] } }),
	);
	writeFileSync(join(root, "skills/workflow-patterns/SKILL.md"), "no front matter");
	assert.throws(() => measureWorkflowContextSurfaces(root), /must declare name and description/);
	rmSync(root, { recursive: true, force: true });
});
