/** Coverage for the authoring reference seam that fixed contract data never reaches: a fact without an anchor. */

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
