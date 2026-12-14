/** Coverage for authoring module seams that fixed contract data never reaches: a fact without an anchor and a capability without a static reference. */

import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";

afterEach(() => {
	vi.doUnmock("../src/workflow-capability-contract.js");
	vi.resetModules();
});

describe("authoring reference", () => {
	it("refuses to render a static fact that has no reference anchor", async () => {
		vi.resetModules();
		vi.doMock("../src/workflow-capability-contract.js", async (importOriginal) => {
			const actual = await importOriginal<typeof import("../src/workflow-capability-contract.js")>();
			const [fact] = actual.WORKFLOW_CAPABILITY_CONTRACT.projectStaticReferenceFacts();
			return {
				...actual,
				WORKFLOW_CAPABILITY_CONTRACT: {
					...actual.WORKFLOW_CAPABILITY_CONTRACT,
					projectStaticReferenceFacts: () => [{ ...fact, reference: null }],
				},
			};
		});
		const reference = await import("../src/workflow-authoring-reference.js");
		assert.throws(() => reference.renderWorkflowCapabilityDetails(), /has no reference anchor/);
	});
});

describe("authoring coverage", () => {
	it("points a capability without a static reference at the capability index", async () => {
		vi.resetModules();
		vi.doMock("../src/workflow-capability-contract.js", async (importOriginal) => {
			const actual = await importOriginal<typeof import("../src/workflow-capability-contract.js")>();
			const template = actual.WORKFLOW_CAPABILITY_DEFINITION.capabilities.find(
				(capability) => capability.classification === actual.CapabilityClassification.RUNTIME_GLOBAL,
			);
			assert.ok(template);
			const extra = { ...template, id: "workflow.runtime.unreferenced", staticReference: null };
			return {
				...actual,
				WORKFLOW_CAPABILITY_DEFINITION: {
					...actual.WORKFLOW_CAPABILITY_DEFINITION,
					capabilities: [...actual.WORKFLOW_CAPABILITY_DEFINITION.capabilities, extra],
				},
			};
		});
		const coverage = await import("../src/workflow-authoring-coverage.js");
		const entry = Object.values(coverage)
			.flat()
			.find(
				(value) =>
					typeof value === "object" &&
					value !== null &&
					(value as { id?: string }).id === "workflow.runtime.unreferenced",
			) as { reference: { path: string } } | undefined;
		assert.equal(entry?.reference.path, "skills/workflow-authoring/references/capabilities.md");
	});
});
