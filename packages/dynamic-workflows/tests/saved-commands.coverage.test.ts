/** Coverage for saved commands: the inline fallback's progress, failure and report shapes, and registry failures. */

import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, it, onTestFinished } from "vitest";
import { registerAllSavedWorkflows, registerSavedWorkflow } from "../src/saved-commands.js";
import type { WorkflowStorage } from "../src/workflow-saved.js";
import { withFakeHomeAsync } from "./fixtures/fake-home.js";
import { makeCommandRegistryPi } from "./fixtures/mock-pi.js";

function statusCtx() {
	const statuses: [string, string | undefined][] = [];
	const notified: Array<{ message: string; type?: string }> = [];
	const ctx = {
		ui: {
			notify: (message: string, type?: string) => notified.push({ message, type }),
			setStatus: (key: string, text?: string) => statuses.push([key, text]),
		},
	} as unknown as ExtensionCommandContext;
	return { ctx, statuses, notified };
}

const meta = "export const meta = { name: 't', description: 't' };\n";

describe("inline fallback", () => {
	it("reports phases and falls back to JSON for a result without a report", async () => {
		const home = makeTestTempDir("dw-saved-cov-", onTestFinished);
		const { pi, commands, sent } = makeCommandRegistryPi();
		registerSavedWorkflow(pi, "/cwd", {
			name: "phased",
			description: "",
			script: `${meta}phase('Go');\nreturn { report: '  ' };`,
		});
		const { ctx, statuses } = statusCtx();
		await withFakeHomeAsync(home, () => Promise.resolve(commands[0].handler("", ctx)));
		assert.ok(statuses.some(([key, text]) => key === "wf:phased" && text === "phased: Go"));
		assert.match(sent[0].content ?? "", /"report"/);
	});

	it("stringifies a falsy result", async () => {
		const home = makeTestTempDir("dw-saved-cov-", onTestFinished);
		const { pi, commands, sent } = makeCommandRegistryPi();
		registerSavedWorkflow(pi, "/cwd", { name: "zero", description: "d", script: `${meta}return 0;` });
		await withFakeHomeAsync(home, () => Promise.resolve(commands[0].handler("", statusCtx().ctx)));
		assert.equal(sent[0].content, "0");
	});

	it("reports an Error and a thrown string as failures", async () => {
		const home = makeTestTempDir("dw-saved-cov-", onTestFinished);
		for (const [name, body] of [
			["err", "throw new Error('boom');"],
			["str", "throw 'plain';"],
		] as const) {
			const { pi, commands, sent } = makeCommandRegistryPi();
			registerSavedWorkflow(pi, "/cwd", { name, description: "d", script: `${meta}${body}` });
			const { ctx, notified, statuses } = statusCtx();
			await withFakeHomeAsync(home, () => Promise.resolve(commands[0].handler("", ctx)));
			assert.equal(sent.length, 0);
			assert.equal(notified.at(-1)?.type, "error");
			assert.match(notified.at(-1)?.message ?? "", new RegExp(`/${name} failed:`));
			assert.deepEqual(statuses.at(-1), [`wf:${name}`, undefined]);
		}
	});
});

describe("delivery failure", () => {
	it("reports an Error raised while sending the report", async () => {
		const home = makeTestTempDir("dw-saved-cov-", onTestFinished);
		const { pi, commands } = makeCommandRegistryPi();
		(pi as unknown as { sendMessage: () => never }).sendMessage = () => {
			throw new Error("send failed");
		};
		registerSavedWorkflow(pi, "/cwd", { name: "send", description: "d", script: `${meta}return 1;` });
		const { ctx, notified } = statusCtx();
		await withFakeHomeAsync(home, () => Promise.resolve(commands[0].handler("", ctx)));
		assert.equal(notified.at(-1)?.message, "/send failed: send failed");
	});
});

describe("registration failures", () => {
	it("reports an Error registration failure by its message", () => {
		const { pi } = makeCommandRegistryPi();
		(pi as unknown as { registerCommand: () => never }).registerCommand = () => {
			throw new Error("registry broke");
		};
		assert.deepEqual(registerSavedWorkflow(pi, "/cwd", { name: "x", description: "d", script: meta }), {
			ok: false,
			message: "registry broke",
		});
	});

	it("reports a non-Error registration failure by its string form", () => {
		const { pi } = makeCommandRegistryPi();
		(pi as unknown as { registerCommand: () => never }).registerCommand = () => {
			throw "registry closed";
		};
		const result = registerSavedWorkflow(pi, "/cwd", { name: "x", description: "d", script: meta });
		assert.deepEqual(result, { ok: false, message: "registry closed" });
	});
});

describe("registerAllSavedWorkflows", () => {
	it("accepts a plain cwd and storage", async () => {
		const home = makeTestTempDir("dw-saved-cov-", onTestFinished);
		const workflow = { name: "plain", description: "d", script: `${meta}return 'x';` };
		const storage = { list: () => [workflow], load: () => workflow };
		const { pi, commands, sent } = makeCommandRegistryPi();
		registerAllSavedWorkflows(pi as ExtensionAPI, "/cwd", storage as unknown as WorkflowStorage);
		await withFakeHomeAsync(home, () => Promise.resolve(commands[0].handler("", statusCtx().ctx)));
		assert.equal(sent.length, 1);
	});

	it("registers every stored workflow and loads it fresh on invocation", async () => {
		const home = makeTestTempDir("dw-saved-cov-", onTestFinished);
		const stored = new Map([
			["live", { name: "live", description: "d", script: `${meta}return { report: 'fresh' };` }],
		]);
		const storage = {
			list: () => [...stored.values()],
			load: (name: string) => stored.get(name) ?? null,
		} as unknown as WorkflowStorage;
		const { pi, commands, sent } = makeCommandRegistryPi();
		registerAllSavedWorkflows(
			pi as ExtensionAPI,
			() => "/cwd",
			() => storage,
		);
		assert.deepEqual(
			commands.map((command) => command.name),
			["live"],
		);
		await withFakeHomeAsync(home, () => Promise.resolve(commands[0].handler("", statusCtx().ctx)));
		assert.equal(sent[0].content, "fresh");
	});
});
