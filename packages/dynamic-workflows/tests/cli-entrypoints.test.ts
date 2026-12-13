import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { runCli } from "./fixtures/run-cli.js";

describe("accept-workflow-guidance", () => {
	it("reports an unchanged frozen file as already accepted", async () => {
		const result = await runCli("accept-workflow-guidance", ["skills/workflow-authoring/SKILL.md"]);
		assert.equal(result.exitCode, undefined);
		assert.match(result.stdout, /Already accepted skills\/workflow-authoring\/SKILL\.md: [0-9a-f]{64}/);
	});

	it("prints the hash transition of a changed file", async () => {
		vi.doMock("../src/accept-workflow-guidance.js", () => ({
			acceptWorkflowGuidance: () => [{ path: "a.md", previousSha256: "old", sha256: "new", changed: true }],
		}));
		const result = await runCli("accept-workflow-guidance", ["a.md"]);
		vi.doUnmock("../src/accept-workflow-guidance.js");
		assert.match(result.stdout, /Accepted a\.md: old -> new/);
	});

	it("fails with the reason when nothing is named or the file is not frozen", async () => {
		const none = await runCli("accept-workflow-guidance");
		assert.equal(none.exitCode, 1);
		assert.match(none.stderr, /at least one frozen workflow-authoring path/);

		vi.doMock("../src/accept-workflow-guidance.js", () => ({
			acceptWorkflowGuidance: () => {
				throw "not an error object";
			},
		}));
		const odd = await runCli("accept-workflow-guidance", ["x"]);
		vi.doUnmock("../src/accept-workflow-guidance.js");
		assert.equal(odd.exitCode, 1);
		assert.match(odd.stderr, /not an error object/);
	});
});

describe("check-workflow-release", () => {
	const packOutput = JSON.stringify([{ files: [{ path: "README.md" }] }]);

	function mockRelease(diagnostics: unknown[]) {
		vi.doMock("node:child_process", () => ({ execFileSync: () => packOutput }));
		vi.doMock("../src/workflow-release-gate.js", () => ({
			parseNpmPackFilePaths: () => ["README.md"],
			checkWorkflowRelease: () => diagnostics,
		}));
	}

	function unmockRelease() {
		vi.doUnmock("node:child_process");
		vi.doUnmock("../src/workflow-release-gate.js");
	}

	it("passes and prints warnings", async () => {
		mockRelease([{ severity: "warning", code: "W", subject: "s", message: "m" }]);
		const result = await runCli("check-workflow-release");
		unmockRelease();
		assert.equal(result.exitCode, undefined);
		assert.match(result.stderr, /\[warning\] W \(s\): m/);
		assert.match(result.stdout, /passed with 1 warning/);
	});

	it("fails with the error count", async () => {
		mockRelease([{ severity: "error", code: "E", subject: "s", message: "m" }]);
		const result = await runCli("check-workflow-release");
		unmockRelease();
		assert.equal(result.exitCode, 1);
		assert.match(result.stderr, /\[error\] E \(s\): m/);
		assert.match(result.stderr, /failed with 1 error/);
	});
});

describe("generate-workflow-capabilities", () => {
	it("reports fresh publications in check mode", async () => {
		const result = await runCli("generate-workflow-capabilities", ["--check"]);
		assert.equal(result.exitCode, undefined);
		assert.match(result.stdout, /are fresh/);
	});

	it("lists stale publications and fails", async () => {
		vi.doMock("../src/workflow-authoring-reference.js", () => ({
			checkWorkflowCapabilityPublications: () => ["README.md"],
			writeWorkflowCapabilityPublications: () => {},
		}));
		const result = await runCli("generate-workflow-capabilities", ["--check"]);
		vi.doUnmock("../src/workflow-authoring-reference.js");
		assert.equal(result.exitCode, 1);
		assert.match(result.stderr, /Stale generated workflow capability publications:\n- README\.md/);
	});

	it("writes the publications otherwise", async () => {
		const write = vi.fn();
		vi.doMock("../src/workflow-authoring-reference.js", () => ({
			checkWorkflowCapabilityPublications: () => [],
			writeWorkflowCapabilityPublications: write,
		}));
		const result = await runCli("generate-workflow-capabilities");
		vi.doUnmock("../src/workflow-authoring-reference.js");
		assert.equal(write.mock.calls.length, 1);
		assert.match(result.stdout, /Generated workflow capability publications/);
	});
});

describe("generate-workflow-context-measurement", () => {
	it("prints the byte counts and reports a fresh measurement in check mode", async () => {
		const result = await runCli("generate-workflow-context-measurement", ["--check"]);
		assert.equal(result.exitCode, undefined);
		assert.match(result.stdout, /Permanent workflow prompt: \d+ bytes/);
		assert.match(result.stdout, /measurement is fresh/);
	});

	it("fails in check mode when the committed measurement is stale", async () => {
		const real = await vi.importActual<typeof import("../src/workflow-context-measurement.js")>(
			"../src/workflow-context-measurement.js",
		);
		vi.doMock("../src/workflow-context-measurement.js", () => ({
			...real,
			checkWorkflowContextMeasurement: () => false,
		}));
		const result = await runCli("generate-workflow-context-measurement", ["--check"]);
		vi.doUnmock("../src/workflow-context-measurement.js");
		assert.equal(result.exitCode, 1);
		assert.match(result.stderr, /Stale workflow context measurement: src\/generated\/workflow-context-surfaces\.json/);
	});

	it("writes the measurement otherwise", async () => {
		const real = await vi.importActual<typeof import("../src/workflow-context-measurement.js")>(
			"../src/workflow-context-measurement.js",
		);
		const write = vi.fn(() => real.measureWorkflowContextSurfaces());
		vi.doMock("../src/workflow-context-measurement.js", () => ({ ...real, writeWorkflowContextMeasurement: write }));
		const result = await runCli("generate-workflow-context-measurement");
		vi.doUnmock("../src/workflow-context-measurement.js");
		assert.equal(write.mock.calls.length, 1);
		assert.match(result.stdout, /Generated src\/generated\/workflow-context-surfaces\.json/);
	});
});

describe("generate-workflow-guidance-baseline", () => {
	it("reports an unchanged prose baseline in check mode", async () => {
		const result = await runCli("generate-workflow-guidance-baseline", ["--check"]);
		assert.match(result.stdout, /prose baseline is unchanged/);
	});

	it("warns about prose drift in check mode without failing", async () => {
		const real = await vi.importActual<typeof import("../src/workflow-release-gate.js")>(
			"../src/workflow-release-gate.js",
		);
		vi.doMock("../src/workflow-release-gate.js", () => ({ ...real, renderWorkflowGuidanceBaseline: () => "drifted" }));
		const result = await runCli("generate-workflow-guidance-baseline", ["--check"]);
		vi.doUnmock("../src/workflow-release-gate.js");
		assert.equal(result.exitCode, undefined);
		assert.match(
			result.stderr,
			/Non-contractual workflow prose drift: src\/generated\/workflow-guidance-baseline\.json/,
		);
	});

	it("writes the baseline otherwise", async () => {
		const real = await vi.importActual<typeof import("../src/workflow-release-gate.js")>(
			"../src/workflow-release-gate.js",
		);
		const write = vi.fn();
		vi.doMock("../src/workflow-release-gate.js", () => ({ ...real, writeWorkflowGuidanceBaseline: write }));
		const result = await runCli("generate-workflow-guidance-baseline");
		vi.doUnmock("../src/workflow-release-gate.js");
		assert.equal(write.mock.calls.length, 1);
		assert.match(result.stdout, /Generated src\/generated\/workflow-guidance-baseline\.json/);
	});
});
