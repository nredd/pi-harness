/** #1899: disposing the host with a background child still running must not throw a stale-ctx error from its completion. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage, type Harness } from "@nredd/pi-test-lib/harness";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fauxModelsJson } from "../fixtures/faux-models-json.ts";
import { isolateStackHome, loadExtension, packageDir, startStack } from "./support.ts";

function writeJson(path: string, data: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(data));
}

let home: ReturnType<typeof isolateStackHome>;
let h: Harness;
beforeAll(async () => {
	home = isolateStackHome();
	const agentDir = join(home.root, "agent");
	const faux = registerFauxProvider();
	const transport = getApiProvider(faux.api);
	if (!transport) throw new Error(`Missing faux transport '${faux.api}'`);
	const bridgeKey = Symbol.for("pi-subagents:test-faux-bridge");
	Reflect.set(globalThis, bridgeKey, new Map([[faux.api, transport]]));
	const bridge = join(packageDir("subagents"), "tests/fixtures/faux-transport-bridge.mjs");
	const modelsJson = fauxModelsJson([faux]);
	writeJson(join(agentDir, "models.json"), modelsJson);
	writeJson(join(agentDir, "settings.json"), { extensions: [bridge] });
	writeJson(join(agentDir, "subagents.json"), {
		rememberAgents: false,
		outputTranscript: false,
		maxSubagentDepth: 2,
		fallbackSubagent: "none",
	});
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	writeFileSync(
		join(agentDir, "agents/worker.md"),
		"---\nname: worker\ndescription: Synthetic background worker\ntools: []\n---\nWork.\n",
	);
	try {
		h = await startStack({
			cwd: home.root,
			fauxProvider: faux,
			modelsJson,
			withConfiguredAuth: false,
			factories: [await loadExtension("subagents")],
		});
		const cleanup = h.cleanup.bind(h);
		h.cleanup = () => {
			try {
				cleanup();
			} finally {
				Reflect.deleteProperty(globalThis, bridgeKey);
				faux.unregister();
			}
		};
	} catch (error) {
		Reflect.deleteProperty(globalThis, bridgeKey);
		faux.unregister();
		throw error;
	}
});
afterAll(() => home.cleanup());

it("quit with a running background child leaves no stale-ctx error behind", async () => {
	const errors: string[] = [];
	const onRejection = (reason: unknown) => errors.push(String((reason as Error)?.stack ?? reason));
	const onException = (error: Error) => errors.push(String(error.stack));
	process.on("unhandledRejection", onRejection);
	process.on("uncaughtException", onException);
	const started = deferred();
	const release = deferred();
	h.setResponses([
		toolCall("Agent", {
			subagent_type: "worker",
			description: "slow child",
			prompt: "work",
			model: `${h.getModel().provider}/${h.getModel().id}`,
			run_in_background: true,
		}),
		async () => {
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("late");
		},
		fauxAssistantMessage("PARENT DONE"),
	]);
	try {
		const prompt = h.session.prompt("go").catch(() => {});
		await started.promise;
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		h.session.dispose();
		release.resolve();
		await prompt;
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(errors.filter((line) => line.includes("stale"))).toEqual([]);
	} finally {
		process.off("unhandledRejection", onRejection);
		process.off("uncaughtException", onException);
		h.cleanup();
	}
});
