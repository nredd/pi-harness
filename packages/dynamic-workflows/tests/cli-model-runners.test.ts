import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, it } from "vitest";
import { FAUX_MODEL, type FauxCli, mockFauxModelRuntime } from "./fixtures/faux-cli.js";
import { runCli } from "./fixtures/run-cli.js";

const SKILL_PATH = join(import.meta.dirname, "..", "skills/workflow-authoring/SKILL.md");
const WORKFLOW = "export const meta = { name: 'w', description: 'd' }\nreturn 1\n";

let faux: FauxCli | undefined;
afterEach(() => {
	faux?.restore();
	faux = undefined;
});

function output(): string {
	return join(makeOwnedTempDir("pi-dw-cli-out-").dir, "nested", "evidence.json");
}

describe("run-workflow-comprehension", () => {
	it("records evidence for a model that reads the skill and submits a workflow", async () => {
		faux = mockFauxModelRuntime();
		faux.core.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: SKILL_PATH })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("submit_comprehension", { workflow: WORKFLOW })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const path = output();
		const result = await runCli("run-workflow-comprehension", ["--model", FAUX_MODEL, "--output", path]);
		assert.equal(result.exitCode, undefined, result.stderr);
		assert.match(result.stdout, /\[comprehension\] quick-write with fauxtest\/faux-model/);
		assert.match(result.stdout, /scenarios passed \(evidence only; non-blocking\)/);
		const evidence = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(evidence.formatVersion, 2);
		assert.equal(evidence.suite, "quick");
		assert.equal(evidence.summary.total, 1);
		assert.equal(evidence.modelSelection.resolved, FAUX_MODEL);
	});

	it("records a generation failure when the model never submits and runs a targeted scenario", async () => {
		faux = mockFauxModelRuntime();
		faux.core.setResponses([fauxAssistantMessage("I will not call the tool")]);
		const path = output();
		const result = await runCli("run-workflow-comprehension", [
			"--model",
			`${FAUX_MODEL}:low`,
			"--scenario",
			"full-write",
			"--output",
			path,
		]);
		assert.equal(result.exitCode, undefined, result.stderr);
		assert.match(result.stdout, /\[comprehension\] full-write with fauxtest\/faux-model/);
		const evidence = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(evidence.targetedScenario, "full-write");
		assert.equal(evidence.summary.failed, 1);
	});

	it("wraps a non-Error prompt failure and ignores unrelated tool activity", async () => {
		faux = mockFauxModelRuntime({
			configureSession(session) {
				session.prompt = async () => {
					throw "provider exploded";
				};
			},
		});
		const path = output();
		const result = await runCli("run-workflow-comprehension", ["--model", FAUX_MODEL, "--output", path]);
		assert.equal(result.exitCode, undefined, result.stderr);
		assert.match(readFileSync(path, "utf8"), /provider exploded/);
	});

	it("ignores reads of other files and non-read tool calls when collecting skill evidence", async () => {
		faux = mockFauxModelRuntime();
		faux.core.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "/definitely/not/there.md" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("read", { offset: 1 })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("submit_comprehension", { workflow: WORKFLOW })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const path = output();
		await runCli("run-workflow-comprehension", ["--model", FAUX_MODEL, "--output", path]);
		const evidence = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(evidence.scenarios.length, 1);
	});

	it("rejects bad arguments before any model work", async () => {
		const cases: Array<[string[], RegExp]> = [
			[[], /--model <provider\/model> is required/],
			[["--model", "m", "--suite", "bogus"], /Unknown suite bogus; expected quick, full, or coverage/],
			[["--model", "m", "--suite", "full", "--scenario", "full-write"], /mutually exclusive/],
			[["--model", "m", "--scenario", "nope"], /Unknown scenario nope/],
			[["--bogus"], /Unknown or incomplete argument: --bogus/],
			[["--model"], /Unknown or incomplete argument: --model/],
		];
		for (const [args, message] of cases) {
			const result = await runCli("run-workflow-comprehension", args);
			assert.equal(result.exitCode, 1, args.join(" "));
			assert.match(result.stderr, message);
		}
		for (const suite of ["quick", "full", "coverage"]) {
			faux = mockFauxModelRuntime();
			// An unknown provider fails after argument parsing, so the default output path is derived but unused.
			const result = await runCli("run-workflow-comprehension", ["--model", "nonesuch/model", "--suite", suite]);
			faux.restore();
			faux = undefined;
			assert.equal(result.exitCode, 1);
			assert.match(result.stderr, /nonesuch|Could not resolve|not found|No models/i);
		}
	});

	it("warns about a model id the registry only knows by provider and still runs", async () => {
		faux = mockFauxModelRuntime();
		faux.core.setResponses([fauxAssistantMessage("no tool call")]);
		const path = output();
		const result = await runCli("run-workflow-comprehension", ["--model", "fauxtest/custom-id", "--output", path]);
		assert.equal(result.exitCode, undefined, result.stderr);
		assert.match(result.stderr, /\[model\] /);
	});

	it("fails when the model has no configured auth", async () => {
		faux = mockFauxModelRuntime();
		const { dir } = makeOwnedTempDir("pi-dw-noauth-");
		void dir;
		const result = await runCli("run-workflow-comprehension", ["--model", "anthropic/claude-sonnet-4-5"]);
		assert.equal(result.exitCode, 1);
		assert.match(result.stderr, /not currently available|Could not resolve|No models/i);
	});

	it("fails clearly when the skill has no version line", async () => {
		faux = mockFauxModelRuntime();
		const real = await import("node:fs");
		const { vi } = await import("vitest");
		vi.doMock("node:fs", () => ({ ...real, readFileSync: () => "no version here" }));
		const result = await runCli("run-workflow-comprehension", ["--model", FAUX_MODEL, "--output", output()]);
		vi.doUnmock("node:fs");
		assert.equal(result.exitCode, 1);
		assert.match(result.stderr, /Could not read skill version/);
	});
});

describe("model runner failure reporting", () => {
	it("reports a model that resolves to neither a model nor an error", async () => {
		faux = mockFauxModelRuntime({ resolveCliModel: () => ({}) });
		for (const name of ["run-workflow-comprehension", "run-workflow-delivery-choice"] as const) {
			const result = await runCli(name, ["--model", FAUX_MODEL]);
			assert.equal(result.exitCode, 1);
			assert.match(result.stderr, /Could not resolve fauxtest\/faux-model/);
		}
	});

	it("prints a non-Error failure verbatim", async () => {
		const { vi } = await import("vitest");
		vi.doMock("@earendil-works/pi-coding-agent", async () => ({
			...(await vi.importActual<object>("@earendil-works/pi-coding-agent")),
			getAgentDir: () => {
				throw "plain string failure";
			},
		}));
		for (const name of ["run-workflow-comprehension", "run-workflow-delivery-choice"] as const) {
			const result = await runCli(name, ["--model", FAUX_MODEL]);
			assert.equal(result.exitCode, 1);
			assert.match(result.stderr, /plain string failure/);
		}
		vi.doUnmock("@earendil-works/pi-coding-agent");
	});

	it("records the requested suite when no scenario was selected", async () => {
		const { vi } = await import("vitest");
		faux = mockFauxModelRuntime();
		const real = await vi.importActual<typeof import("../src/workflow-comprehension.js")>(
			"../src/workflow-comprehension.js",
		);
		vi.doMock("../src/workflow-comprehension.js", () => ({ ...real, selectComprehensionScenarios: () => [] }));
		const path = output();
		const result = await runCli("run-workflow-comprehension", [
			"--model",
			FAUX_MODEL,
			"--suite",
			"full",
			"--output",
			path,
		]);
		vi.doUnmock("../src/workflow-comprehension.js");
		assert.equal(result.exitCode, undefined, result.stderr);
		assert.equal(JSON.parse(readFileSync(path, "utf8")).suite, "full");
	});
});

describe("run-workflow-delivery-choice", () => {
	it("records the captured workflow call for each scenario", async () => {
		faux = mockFauxModelRuntime();
		faux.core.setResponses([
			fauxAssistantMessage([fauxToolCall("workflow", { script: WORKFLOW, background: true })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("captured"),
			fauxAssistantMessage([fauxToolCall("workflow", { script: WORKFLOW, background: false })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("captured"),
			fauxAssistantMessage("no tool call at all"),
		]);
		const path = output();
		const result = await runCli("run-workflow-delivery-choice", ["--model", FAUX_MODEL, "--output", path]);
		assert.equal(result.exitCode, undefined, result.stderr);
		assert.match(result.stdout, /\[delivery-choice\] .* with fauxtest\/faux-model/);
		assert.match(result.stdout, /scenarios passed \(non-blocking\)/);
		const evidence = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(evidence.formatVersion, 1);
		assert.equal(evidence.summary.total, 3);
		assert.equal(evidence.scenarios[2].capturedArguments, null);
	});

	it("warns about a model id the registry only knows by provider and still runs", async () => {
		faux = mockFauxModelRuntime();
		faux.core.setResponses([
			fauxAssistantMessage("no tool call"),
			fauxAssistantMessage("no tool call"),
			fauxAssistantMessage("no tool call"),
		]);
		const path = output();
		const result = await runCli("run-workflow-delivery-choice", ["--model", "fauxtest/custom-id", "--output", path]);
		assert.equal(result.exitCode, undefined, result.stderr);
		assert.match(result.stderr, /\[model\] /);
	});

	it("rejects bad arguments and unavailable models", async () => {
		for (const [args, message] of [
			[[], /--model <provider\/model> is required/],
			[["--bogus"], /Unknown or incomplete argument: --bogus/],
			[["--model"], /Unknown or incomplete argument: --model/],
		] as const) {
			const result = await runCli("run-workflow-delivery-choice", [...args]);
			assert.equal(result.exitCode, 1);
			assert.match(result.stderr, message);
		}
		faux = mockFauxModelRuntime();
		const missing = await runCli("run-workflow-delivery-choice", ["--model", "nonesuch/model"]);
		assert.equal(missing.exitCode, 1);
		const unauth = await runCli("run-workflow-delivery-choice", ["--model", "anthropic/claude-sonnet-4-5"]);
		assert.equal(unauth.exitCode, 1);
		assert.match(unauth.stderr, /not currently available|Could not resolve|No models/i);
	});
});
