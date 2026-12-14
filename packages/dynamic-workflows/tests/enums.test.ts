import assert from "node:assert/strict";
import { test } from "vitest";
import {
	CapabilityClassification,
	CapabilityOrigin,
	CapabilitySupport,
	DiagnosticSeverity,
	DiscoveryPlacement,
} from "../src/enums.js";

test("workflow enums preserve their wire values", () => {
	assert.deepEqual(Object.values(CapabilityClassification), [
		"runtime-global",
		"workflow-tool-input",
		"script-contract",
		"compatibility-behavior",
		"internal-substrate",
		"dynamic-reference",
	]);
	assert.deepEqual(Object.values(CapabilitySupport), ["supported", "compatibility", "internal"]);
	assert.deepEqual(Object.values(DiscoveryPlacement), ["compact-guidance", "workflow-authoring-skill", "none"]);
	assert.deepEqual(Object.values(CapabilityOrigin), ["project", "tool-adapter", "vm-realm", "live-configuration"]);
	assert.deepEqual(Object.values(DiagnosticSeverity), ["error", "warning", "information"]);
});
