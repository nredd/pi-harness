/** Coverage for context measurement: non-file entries in the skill corpus and the even-count profile median. */

import assert from "node:assert/strict";
import { cpSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, it, onTestFinished, vi } from "vitest";
import { measureWorkflowContextSurfaces, WORKFLOW_AUTHORING_PROFILES } from "../src/workflow-context-measurement.js";

const PACKAGE = join(import.meta.dirname, "..");

function copyRoot(): string {
	const root = makeTestTempDir("dw-context-cov-", onTestFinished);
	cpSync(join(PACKAGE, "skills"), join(root, "skills"), { recursive: true });
	cpSync(join(PACKAGE, "package.json"), join(root, "package.json"));
	mkdirSync(join(root, "src/generated"), { recursive: true });
	return root;
}

afterEach(() => {
	vi.doUnmock("../src/workflow-tool.js");
	vi.resetModules();
});

describe("measureWorkflowContextSurfaces", () => {
	it("measures a tool that declares no prompt guidelines", async () => {
		vi.resetModules();
		vi.doMock("../src/workflow-tool.js", async (importOriginal) => {
			const actual = await importOriginal<typeof import("../src/workflow-tool.js")>();
			return {
				...actual,
				createWorkflowTool: (...args: Parameters<typeof actual.createWorkflowTool>) => ({
					...actual.createWorkflowTool(...args),
					promptGuidelines: undefined,
				}),
			};
		});
		const { measureWorkflowContextSurfaces: measure } = await import("../src/workflow-context-measurement.js");
		const prompt = measure().surfaces.permanentWorkflowPrompt;
		assert.ok(prompt.bytes > 0);
	});

	it("ignores entries in the skill corpus that are neither files nor directories", () => {
		const root = copyRoot();
		const baseline = measureWorkflowContextSurfaces(root).surfaces.workflowAuthoringSkillCorpus.files;
		symlinkSync(join(root, "missing-target"), join(root, "skills/workflow-authoring/dangling-link"));
		assert.equal(measureWorkflowContextSurfaces(root).surfaces.workflowAuthoringSkillCorpus.files, baseline);
	});

	it("reports the median for both an odd and an even number of profiles", () => {
		const profiles = WORKFLOW_AUTHORING_PROFILES as unknown as (typeof WORKFLOW_AUTHORING_PROFILES)[number][];
		const original = profiles.length;
		const expectedMedian = (values: number[]) => {
			const sorted = [...values].sort((a, b) => a - b);
			const mid = Math.floor(sorted.length / 2);
			return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
		};
		const measure = (extra: boolean) => {
			if (extra) profiles.push(profiles[0]);
			try {
				// No argument: measures the package itself.
				return measureWorkflowContextSurfaces().surfaces.representativeAuthoringProfiles;
			} finally {
				profiles.length = original;
			}
		};
		for (const extra of [false, true]) {
			const measured = measure(extra);
			assert.equal(measured.medianBytes, expectedMedian(measured.profiles.map((profile) => profile.bytes)));
		}
		assert.notEqual(measure(false).profiles.length % 2, measure(true).profiles.length % 2);
	});
});
