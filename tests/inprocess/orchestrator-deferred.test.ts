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
import { createSessionKit } from "../../packages/session-kit/src/index.ts";
import { configFor } from "../../packages/session-kit/tests/fixtures/session.ts";
import { reconcileTurn } from "../../packages/session-kit/tests/fixtures/watchdog.ts";
import { isolateStackHome, loadThirdParty } from "./support.ts";

let home: Awaited<ReturnType<typeof isolateStackHome>> | undefined;
let h: Harness | undefined;

afterEach(async () => {
	await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	h?.cleanup();
	h = undefined;
	await home?.cleanup();
	home = undefined;
});

async function start(blockedTools: string[] = []) {
	home = await isolateStackHome();
	const agentDir = join(home.root, "agent");
	mkdirSync(join(agentDir, "prompts"), { recursive: true });
	writeFileSync(join(agentDir, "prompts", "orchestrator.md"), "Drive the queue: $ARGUMENTS\n");
	writeFileSync(
		join(agentDir, "deferred-tools.json"),
		JSON.stringify({
			deferByDefault: true,
			promotionLifetime: "session",
			alwaysActive: ["search_tools", "orchestrator_checkpoint"],
			neverDefer: ["search_tools", "orchestrator_checkpoint"],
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
			await loadThirdParty("deferred"),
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
			requests.push(getCurrentTools(ctx.messages).map((tool) => tool.name));
			return fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], {
				stopReason: "toolUse",
			});
		},
		...reconcileTurn("complete"),
		(ctx) => {
			requests.push(getCurrentTools(ctx.messages).map((tool) => tool.name));
			return fauxAssistantMessage("done");
		},
	]);
	await session.session.prompt("/orchestrator queue");
	expect(requests).toHaveLength(2);
	for (const request of requests) expect(request).toContain("orchestrator_checkpoint");
	expect(session.eventsOfType("tool_execution_end").every((event) => !event.isError)).toBe(true);
	expect(confirm).not.toHaveBeenCalled();
});

it("honors an explicit checkpoint block over the pin", async () => {
	const { session, confirm } = await start(["orchestrator_checkpoint"]);
	let tools: string[] = [];
	session.setResponses([
		(ctx) => {
			tools = getCurrentTools(ctx.messages).map((tool) => tool.name);
			return fauxAssistantMessage("blocked");
		},
	]);
	await session.session.prompt("/orchestrator queue");
	expect(tools).not.toContain("orchestrator_checkpoint");
	expect(confirm).not.toHaveBeenCalled();
});
