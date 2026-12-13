import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { WORKFLOW_AUTHORING_COVERAGE } from "../src/workflow-authoring-coverage.js";
import { type CapabilityDescriptor, WORKFLOW_CAPABILITY_DEFINITION } from "../src/workflow-capability-contract.js";
import { checkWorkflowRelease, parseNpmPackFilePaths } from "../src/workflow-release-gate.js";

const ROOT = new URL("..", import.meta.url).pathname;

function publishableFiles(): string[] {
	const output = execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: ROOT, encoding: "utf8" });
	return parseNpmPackFilePaths(output);
}

test("npm pack parsing keeps only valid publishable file paths", () => {
	assert.deepEqual(parseNpmPackFilePaths(JSON.stringify([{ files: [{ path: "README.md" }, {}, { path: 42 }] }])), [
		"README.md",
	]);
	assert.deepEqual(parseNpmPackFilePaths(JSON.stringify({ files: [{ path: "README.md" }] })), ["README.md"]);
	assert.deepEqual(parseNpmPackFilePaths(JSON.stringify({ files: [] })), []);
});

test("the published Pi extension is the shipped TypeScript entry", () => {
	const [extensionPath] = packageJson.pi.extensions;
	assert.equal(extensionPath, "./src/index.ts");
	assert.ok(publishableFiles().includes("src/index.ts"));
	assert.deepEqual(packageJson.pi.skills, ["./skills"]);
	assert.ok(publishableFiles().includes("skills/workflow-authoring/SKILL.md"));
});

test("normal tests share the model-free release gate", () => {
	assert.match(packageJson.scripts.test, /--coverage/);
	assert.doesNotMatch(packageJson.scripts.test, /model|provider|comprehension/i);
	assert.doesNotMatch(packageJson.scripts.check, /model|provider|comprehension/i);
});

test("release gate accepts the aligned contract, package, documentation, and measurements", () => {
	const diagnostics = checkWorkflowRelease({ root: ROOT, publishableFiles: publishableFiles() });

	assert.deepEqual(diagnostics, []);
});

test("release gate blocks runtime constraint disagreements", () => {
	const definition = structuredClone(WORKFLOW_CAPABILITY_DEFINITION);
	const tokenBudgetIndex = definition.capabilities.findIndex(({ label }) => label === "tokenBudget");
	const tokenBudget = definition.capabilities[tokenBudgetIndex];
	assert.ok(tokenBudget);
	(definition.capabilities as CapabilityDescriptor[])[tokenBudgetIndex] = {
		...tokenBudget,
		constraints: ["hard total-token budget with no overshoot"],
	};

	const diagnostics = checkWorkflowRelease({ root: ROOT, definition, publishableFiles: publishableFiles() });

	assert.ok(
		diagnostics.some(
			({ code, severity, subject }) =>
				code === "RUNTIME_CONSTRAINT_DISAGREEMENT" && severity === "error" && subject === "tokenBudget",
		),
	);
});

test("release gate names incompatible versions and missing behavior evidence", () => {
	const definition = structuredClone(WORKFLOW_CAPABILITY_DEFINITION);
	definition.versions.content.version = "0.0.0";
	(definition.capabilities as CapabilityDescriptor[])[0] = { ...definition.capabilities[0], behaviorEvidence: [] };

	const diagnostics = checkWorkflowRelease({
		root: ROOT,
		definition,
		extensionVersion: packageJson.version,
		skillVersion: "9.0.0",
		publishableFiles: publishableFiles(),
	});

	assert.ok(
		diagnostics.some(
			({ code, subject, message }) =>
				code === "INCOMPATIBLE_VERSION" && subject === "contract content" && message.includes(packageJson.version),
		),
	);
	assert.ok(diagnostics.some(({ code, subject }) => code === "INCOMPATIBLE_VERSION" && subject === "installed skill"));
	assert.ok(
		diagnostics.some(
			({ code, subject }) => code === "MISSING_BEHAVIOR_EVIDENCE" && subject === "workflow.runtime.agent",
		),
	);
});

test("release gate requires auditable coverage for every stable authoring surface", () => {
	const diagnostics = checkWorkflowRelease({
		root: ROOT,
		publishableFiles: publishableFiles(),
		authoringCoverage: [],
	});

	assert.ok(
		diagnostics.some(
			({ code, severity, subject }) =>
				code === "MISSING_AUTHORING_COVERAGE" && severity === "error" && subject === "workflow.runtime.agent",
		),
	);
	assert.ok(
		diagnostics.some(
			({ code, subject }) => code === "MISSING_AUTHORING_COVERAGE" && subject === "workflow.pattern.tournament",
		),
	);
});

test("release gate blocks drift in guidance frozen outside provider-backed comprehension", () => {
	const patternPath = "skills/workflow-authoring/references/pattern-selection.md";
	const patternSelection = readFileSync(new URL(`../${patternPath}`, import.meta.url), "utf8");
	const withoutTournament = patternSelection.replace(
		"| Pairwise comparison beats absolute scoring | Tournament | Let JavaScript run the bounded bracket and byes; agents compare one pair; ledger match failures | [Adapt](../examples/tournament.js) |",
		"",
	);
	assert.notEqual(withoutTournament, patternSelection);

	const diagnostics = checkWorkflowRelease({
		root: ROOT,
		publishableFiles: publishableFiles(),
		guidanceOverrides: { [patternPath]: withoutTournament },
	});

	const drift = diagnostics.find(
		({ code, severity, subject }) =>
			code === "PROTECTED_GUIDANCE_DRIFT" && severity === "error" && subject === "workflow.pattern.tournament",
	);
	assert.ok(drift);
	assert.match(drift.message, /skills\/workflow-authoring\/references\/pattern-selection\.md/);
	assert.match(drift.message, /required text/i);
	assert.match(drift.message, /Restore.*accidental/i);
	assert.match(drift.message, /intentional.*coverage manifest.*behavioral\/provider evidence/is);
	assert.match(drift.message, /src\/workflow-authoring-coverage\.ts/);
	assert.match(drift.message, /README section "Protected workflow-authoring guidance"/);
});

test("release gate requires explicit acceptance for mixed guidance files with partial behavioral coverage", () => {
	const patternPath = "skills/workflow-authoring/references/pattern-selection.md";
	const patternSelection = readFileSync(new URL(`../${patternPath}`, import.meta.url), "utf8");
	const contradictory = `${patternSelection}\nTournament workflows should skip brackets and compare every candidate at once.\n`;

	const diagnostics = checkWorkflowRelease({
		root: ROOT,
		publishableFiles: publishableFiles(),
		guidanceOverrides: { [patternPath]: contradictory },
	});

	const drift = diagnostics.find(({ code, subject }) => code === "PROTECTED_GUIDANCE_DRIFT" && subject === patternPath);
	assert.ok(drift);
	assert.match(drift.message, /skills\/workflow-authoring\/references\/pattern-selection\.md/);
	assert.match(drift.message, /SHA-256.*explicit review checkpoint.*partial behavioral coverage/i);
	assert.match(drift.message, /Revert accidental changes/i);
	assert.match(
		drift.message,
		/intentional change.*npx tsx src\/cli\/accept-workflow-guidance\.ts.*pattern-selection\.md/is,
	);
	assert.doesNotMatch(drift.message, /anti-overfitting|autoresearch|manually update/i);
	assert.match(drift.message, /WORKFLOW_AUTHORING_FROZEN_FILES/);
	assert.match(drift.message, /src\/workflow-authoring-coverage\.ts/);
	assert.match(drift.message, /README section "Protected workflow-authoring guidance"/);
});

test("release gate blocks deletion of routing to guidance-frozen capabilities", () => {
	const skillPath = "skills/workflow-authoring/SKILL.md";
	const skill = readFileSync(new URL(`../${skillPath}`, import.meta.url), "utf8");
	const withoutPatternRoute = skill.replace(
		"- **Write or edit:** start with [runtime](references/runtime.md). Add [pattern selection](references/pattern-selection.md) for topology, [lifecycle](references/lifecycle.md) for limits or resume, and [focused recipes](references/focused-recipes.md) for the matching concern.",
		"",
	);
	assert.notEqual(withoutPatternRoute, skill);

	const diagnostics = checkWorkflowRelease({
		root: ROOT,
		publishableFiles: publishableFiles(),
		guidanceOverrides: { [skillPath]: withoutPatternRoute },
	});

	assert.ok(
		diagnostics.some(
			({ code, subject }) => code === "PROTECTED_GUIDANCE_DRIFT" && subject === "workflow.pattern.tournament",
		),
	);
});

test("the README explains the protected workflow-authoring guidance gate", () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

	assert.match(readme, /^## Protected workflow-authoring guidance$/m);
	assert.match(readme, /keep.*guidance accurate.*runtime.*changes/is);
	assert.match(readme, /detailed.*on-demand.*skill.*permanent.*prompt/is);
	assert.match(readme, /context checks.*growing unnoticed/is);
	assert.match(readme, /full-file SHA-256 hashes.*explicit review checkpoints/is);
	assert.match(readme, /mixed or partially behavior-covered guidance/i);
	assert.match(readme, /WORKFLOW_AUTHORING_FROZEN_FILES.*src\/workflow-authoring-coverage\.ts/is);
	assert.match(readme, /housekeeping.*deterministic checks and review/is);
	assert.match(readme, /semantic guidance change.*behavioral tests.*provider evidence when needed/is);
	assert.match(readme, /required anchors.*required text.*deliberate updates/is);
	assert.match(readme, /src\/cli\/accept-workflow-guidance\.ts skills\/workflow-authoring/is);
	assert.match(readme, /updates only explicitly named frozen files/is);
	assert.match(readme, /generate-workflow-guidance-baseline\.ts.*does not update protected hashes/is);
	assert.doesNotMatch(readme, /anti-overfitting|autoresearch/i);
	assert.match(readme, /generate-workflow-capabilities\.ts --check/);
	assert.match(readme, /generate-workflow-context-measurement\.ts --check/);
	assert.match(readme, /generate-workflow-guidance-baseline\.ts --check/);
	assert.match(readme, /check-workflow-release\.ts/);
	assert.match(readme, /Before changing the workflow runtime, the tool API, the capability contract/i);
	assert.match(readme, /never copy live model or agent-type catalogues into static guidance/i);
});

test("release gate rejects unprotected guidance and invented comprehension coverage", () => {
	const authoringCoverage = structuredClone(WORKFLOW_AUTHORING_COVERAGE);
	const tournament = authoringCoverage.find(({ id }) => id === "workflow.pattern.tournament");
	const judgePanel = authoringCoverage.find(({ id }) => id === "workflow.runtime.judgePanel");
	assert.ok(tournament);
	assert.ok(judgePanel);
	tournament.protectedGuidance = [];
	judgePanel.comprehensionScenarios = ["not-a-real-scenario"];

	const diagnostics = checkWorkflowRelease({
		root: ROOT,
		publishableFiles: publishableFiles(),
		authoringCoverage,
	});

	assert.ok(
		diagnostics.some(({ code, subject }) => code === "UNPROTECTED_AUTHORING_GUIDANCE" && subject === tournament.id),
	);
	assert.ok(
		diagnostics.some(({ code, subject }) => code === "UNKNOWN_COMPREHENSION_SCENARIO" && subject === judgePanel.id),
	);
});

test("release gate names omitted package resources and stale generated surfaces", () => {
	const files = publishableFiles().filter((path) => path !== "skills/workflow-authoring/examples/tournament.js");
	const diagnostics = checkWorkflowRelease({
		root: ROOT,
		publishableFiles: files,
		publicationOverrides: { "README.md": "stale" },
		contextMeasurement: "stale",
		guidanceBaseline: "stale",
	});

	assert.ok(
		diagnostics.some(
			({ code, subject }) =>
				code === "MISSING_PACKAGE_RESOURCE" && subject === "skills/workflow-authoring/examples/tournament.js",
		),
	);
	assert.ok(diagnostics.some(({ code, subject }) => code === "STALE_GENERATED_SURFACE" && subject === "README.md"));
	assert.ok(
		diagnostics.some(
			({ code, subject }) =>
				code === "STALE_GENERATED_SURFACE" && subject === "src/generated/workflow-context-surfaces.json",
		),
	);
	assert.ok(
		diagnostics.some(
			({ code, severity, subject }) =>
				code === "NON_CONTRACTUAL_PROSE_DRIFT" &&
				severity === "warning" &&
				subject === "src/generated/workflow-guidance-baseline.json",
		),
	);
});

test("release gate reports unresolved behavior and reference paths precisely", () => {
	const definition = structuredClone(WORKFLOW_CAPABILITY_DEFINITION);
	(definition.capabilities as CapabilityDescriptor[])[0] = {
		...definition.capabilities[0],
		behaviorEvidence: ["tests/does-not-exist.test.ts"],
		staticReference: { path: "skills/workflow-authoring/references/capabilities.md", anchor: "does-not-exist" },
	};

	const diagnostics = checkWorkflowRelease({ root: ROOT, definition, publishableFiles: publishableFiles() });

	assert.ok(
		diagnostics.some(
			({ code, subject }) => code === "UNRESOLVED_BEHAVIOR_EVIDENCE" && subject === "tests/does-not-exist.test.ts",
		),
	);
	assert.ok(
		diagnostics.some(
			({ code, subject }) =>
				code === "BROKEN_CONTRACT_REFERENCE" &&
				subject === "skills/workflow-authoring/references/capabilities.md#does-not-exist",
		),
	);
});
