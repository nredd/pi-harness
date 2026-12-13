/** Coverage for capability contract validation: every identity and reference conflict a definition can contain. */

import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { WorkflowCapabilityContractError } from "../src/errors.js";
import {
	CapabilityClassification,
	CapabilityOrigin,
	defineWorkflowCapabilityContract,
	WORKFLOW_CAPABILITY_CONTRACT,
	WORKFLOW_CAPABILITY_DEFINITION,
	type WorkflowCapabilityDefinition,
} from "../src/workflow-capability-contract.js";

interface Mutable {
	capabilities: Record<string, unknown>[];
	optionShapes: unknown[];
	dynamicReferences: unknown[];
}

function clone(): Mutable {
	return structuredClone(WORKFLOW_CAPABILITY_DEFINITION) as unknown as Mutable;
}

function messages(definition: Mutable): string[] {
	try {
		defineWorkflowCapabilityContract(definition as unknown as WorkflowCapabilityDefinition);
	} catch (error) {
		assert.ok(error instanceof WorkflowCapabilityContractError);
		return error.diagnostics.map((diagnostic) => diagnostic.message);
	}
	return [];
}

function runtimeGlobal(definition: Mutable, index = 0): Record<string, unknown> {
	return definition.capabilities.filter((c) => c.classification === CapabilityClassification.RUNTIME_GLOBAL)[index];
}

describe("definition validation", () => {
	it("accepts the shipped definition", () => {
		assert.deepEqual(messages(clone()), []);
	});

	it("reports duplicate option shapes, dynamic references and capability ids", () => {
		const definition = clone();
		definition.optionShapes.push(definition.optionShapes[0]);
		definition.dynamicReferences.push(definition.dynamicReferences[0]);
		definition.capabilities.push(definition.capabilities[0]);
		const found = messages(definition).join("\n");
		assert.match(found, /Duplicate option shape/);
		assert.match(found, /Duplicate dynamic reference/);
		assert.match(found, /Duplicate capability id/);
	});

	it("requires a binding on runtime globals and rejects duplicate bindings", () => {
		const unbound = clone();
		runtimeGlobal(unbound).runtimeBinding = null;
		assert.match(messages(unbound).join("\n"), /require a runtime binding/);

		const duplicate = clone();
		const second = runtimeGlobal(duplicate, 1);
		second.runtimeBinding = { ...(runtimeGlobal(duplicate, 0).runtimeBinding as object) };
		const found = messages(duplicate).join("\n");
		assert.match(found, /Duplicate runtime global/);
		assert.match(found, /Duplicate runtime implementation identity/);
	});

	it("rejects bindings on non-project or non-global capabilities", () => {
		const definition = clone();
		const capability = runtimeGlobal(definition);
		capability.origin = CapabilityOrigin.VM_REALM;
		assert.match(messages(definition).join("\n"), /require runtime-global classification and project origin/);
	});

	it("rejects unknown option shapes and dynamic references", () => {
		const definition = clone();
		const capability = runtimeGlobal(definition);
		capability.optionShape = "no-such-shape";
		capability.dynamicReference = "no-such-reference";
		const found = messages(definition).join("\n");
		assert.match(found, /Unknown option shape "no-such-shape"/);
		assert.match(found, /Unknown dynamic reference "no-such-reference"/);
	});
});

describe("static reference facts", () => {
	it("projects only capabilities that have a static reference, with option and dynamic details", () => {
		const facts = WORKFLOW_CAPABILITY_CONTRACT.projectStaticReferenceFacts();
		assert.ok(facts.length > 0);
		assert.ok(facts.every((fact) => typeof fact.reference === "string" && fact.reference.includes("#")));
		assert.ok(facts.some((fact) => fact.options !== null));
		assert.ok(facts.some((fact) => fact.dynamicReference !== null));
	});
});
