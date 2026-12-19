/** The deferred-engine configuration contract for the root orchestrator checkpoint. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import {
	createHarness,
	createTestUiContext,
	fauxAssistantMessage,
	fauxToolCall,
	type Harness,
} from "@nredd/pi-test-lib/harness";
import { afterEach, expect, it, vi } from "vitest";
import { isolateStackHome, loadExtension } from "../../../subagents/tests/host/support.ts";
import { createSessionKit } from "../../src/index.ts";
import { configFor } from "../fixtures/session.ts";
import { reconcileTurn } from "../fixtures/watchdog.ts";

const PINNED_TOOLS = ["search_tools", "orchestrator_checkpoint"];

/** Names of the tools offered in a provider request. */
const toolNames = (messages: Parameters<typeof getCurrentTools>[0]) =>
	getCurrentTools(messages).map((tool) => tool.name);

let home: ReturnType<typeof isolateStackHome> | undefined;
let h: Harness | undefined;

afterEach(async () => {
	await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h?.cleanup();
	h = undefined;
	home?.cleanup();
	home = undefined;
});

async function start(blockedTools: string[] = []) {
	home = isolateStackHome();
	const agentDir = join(home.root, "agent");
	mkdirSync(join(agentDir, "prompts"), { recursive: true });
	writeFileSync(join(agentDir, "prompts", "orchestrator.md"), "Drive the queue: $ARGUMENTS\n");
	writeFileSync(
		join(agentDir, "deferred-tools.json"),
		JSON.stringify({
			deferByDefault: true,
			promotionLifetime: "session",
			alwaysActive: PINNED_TOOLS,
			neverDefer: PINNED_TOOLS,
			blockedTools,
		}),
	);
	const loader = new DefaultResourceLoader({
		cwd: home.root,
		agentDir,
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noSkills: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [
			createSessionKit({ config: configFor("watchdog"), agentDir, clock: new FakeClock() }),
			await loadExtension("deferred-context-engine"),
		],
	});
	await loader.reload();
	h = await createHarness({ cwd: home.root, resourceLoader: loader });
	const confirm = vi.fn(async () => false);
	await h.session.bindExtensions({ mode: "rpc", uiContext: createTestUiContext({ confirm }) });
	return { session: h, confirm };
}

it("keeps the pinned checkpoint in first and later provider requests without promotion", async () => {
	const { session, confirm } = await start();
	const requests: string[][] = [];
	session.setResponses([
		(ctx) => {
			requests.push(toolNames(ctx.messages));
			return fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], {
				stopReason: "toolUse",
			});
		},
		...reconcileTurn("complete"),
		(ctx) => {
			requests.push(toolNames(ctx.messages));
			return fauxAssistantMessage("done");
		},
	]);
	await session.session.prompt("/orchestrator queue");
	await session.session.waitForIdle();
	expect(requests).toHaveLength(2);
	for (const request of requests) expect(request).toContain("orchestrator_checkpoint");
	// The follow-up sends the `reconcile` arguments `status` returned, so no call needs a retry.
	expect(session.eventsOfType("tool_execution_end").every((event) => !event.isError)).toBe(true);
	expect(confirm).not.toHaveBeenCalled();
});

it("honors an explicit checkpoint block over the pin", async () => {
	const { session, confirm } = await start(["orchestrator_checkpoint"]);
	let tools: string[] | undefined;
	session.setResponses([
		(ctx) => {
			tools = toolNames(ctx.messages);
			return fauxAssistantMessage("blocked");
		},
	]);
	await session.session.prompt("/orchestrator queue");
	await session.session.waitForIdle();
	// Positive control: the request ran and the always-active pin still applies to other tools.
	expect(tools).toContain("search_tools");
	expect(tools).not.toContain("orchestrator_checkpoint");
	expect(confirm).not.toHaveBeenCalled();
});
