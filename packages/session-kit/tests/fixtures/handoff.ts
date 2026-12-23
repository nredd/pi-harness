import { join } from "node:path";
import { AgentSessionRuntime, type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { defaultConfig, FEATURES } from "../../src/config.ts";
import { createSessionKit } from "../../src/index.ts";

/** Session-kit with only `ergonomics`, the feature that registers `/handoff`. */
export function handoffKit(agentDir: string): ExtensionFactory {
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "ergonomics";
	return createSessionKit({ config, agentDir });
}

/**
 * A stock session runtime, which can replace its session, over faux model harnesses.
 *
 * Each session answers one source turn, then drafts the brief `approved-brief`. Run `cleanup` when done.
 */
export async function openHandoffRuntime(root: string, extension?: ExtensionFactory) {
	const open = async (sessionManager: SessionManager) => {
		const harness = await createHarness({
			cwd: root,
			sessionManager,
			extensionFactories: [handoffKit(root), ...(extension ? [extension] : [])],
		});
		harness.setResponses([fauxAssistantMessage("before"), fauxAssistantMessage("approved-brief")]);
		return harness;
	};
	const services = (harness: Awaited<ReturnType<typeof open>>) => ({
		cwd: root,
		agentDir: harness.tempDir,
		settingsManager: harness.settingsManager,
		modelRuntime: harness.session.modelRuntime,
		resourceLoader: harness.session.resourceLoader,
		diagnostics: [],
	});
	let harness = await open(SessionManager.create(root, join(root, "sessions")));
	const runtime = new AgentSessionRuntime(harness.session, services(harness), async ({ sessionManager }) => {
		harness.cleanup();
		harness = await open(sessionManager);
		return {
			session: harness.session,
			services: services(harness),
			diagnostics: [],
			extensionsResult: harness.session.resourceLoader.getExtensions(),
		};
	});
	return { runtime, cleanup: () => harness.cleanup() };
}
