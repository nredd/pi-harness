import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	DefaultResourceLoader,
	type ExtensionFactory,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import {
	createHarness,
	createTestUiContext,
	fauxAssistantMessage,
	fauxToolCall,
	type Harness,
} from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { createSessionKit } from "../src/index.ts";
import { INSPECTOR_OPEN_EVENT, type InspectorOpenPayload } from "../src/inspector-client.ts";
import { configFor } from "./fixtures/session.ts";

/** Reports go to the inspector, the stock TUI editor, or the unchanged notice sink. */
describe("report-style commands", () => {
	let harness: Harness | undefined;
	afterEach(async () => {
		if (harness) {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
			harness = undefined;
		}
	});

	async function run(claim: boolean, commands: string[], mode: "tui" | "rpc" = "tui") {
		const root = makeTestTempDir("report-cmd-", onTestFinished);
		const agentDir = join(root, "agent");
		const notices: string[] = [];
		const edited: string[] = [];
		const opened: { title: string; body: string }[] = [];
		const listener: ExtensionFactory = (pi) => {
			pi.events.on(INSPECTOR_OPEN_EVENT, (raw) => {
				const payload = raw as InspectorOpenPayload;
				if (!claim) return;
				opened.push({ title: payload.title, body: payload.body });
				payload.claim({ update() {}, close() {}, closed: Promise.resolve() });
			});
		};
		mkdirSync(join(agentDir, "prompts"), { recursive: true });
		writeFileSync(join(agentDir, "prompts", "orchestrator.md"), "Orchestrate: $@\n", "utf8");
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [
				listener,
				createSessionKit({
					config: configFor("loop", "goal", "monitor", "tasks", "watchdog"),
					agentDir,
					monitorRoot: join(root, "monitors"),
					clock: new FakeClock(),
				}),
			],
		});
		await loader.reload();
		harness = await createHarness({
			cwd: root,
			sessionManager: SessionManager.create(root, join(root, "sessions")),
			resourceLoader: loader,
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		await harness.session.bindExtensions({
			mode,
			uiContext: createTestUiContext({
				notify: (text) => notices.push(text),
				editor: async (title) => {
					edited.push(title);
					return undefined;
				},
			}),
		});
		// Seed an active watchdog assignment and a scheduled task so /orchestrator-watchdog, /tasks, and /tasks <id> emit reports.
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("schedule", { prompt: "check in", durationSeconds: 60 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("scheduled"),
		]);
		await harness.session.prompt("/orchestrator track work");
		notices.length = 0;
		opened.length = 0;
		for (const command of commands) await harness.session.prompt(command);
		return { notices, opened, edited };
	}

	const commands = [
		"/loop list",
		"/goal status",
		"/monitor list",
		"/tasks",
		"/tasks sched-1",
		"/orchestrator-watchdog",
	];

	it("opens the inspector and stays off the transcript notices when claimed", async () => {
		const { notices, opened } = await run(true, commands);
		expect(opened.map((o) => o.title)).toEqual([
			"Loops",
			"Goal",
			"Monitors",
			"Tasks",
			"Task sched-1",
			"Orchestrator watchdog",
		]);
		expect(notices).toEqual([]);
	});

	it("opens multiline reports in the editor when nothing claims them", async () => {
		const { notices, opened, edited } = await run(false, commands);
		expect(opened).toEqual([]);
		expect(edited).toContain("Task sched-1 (inspector unavailable)");
		expect(notices.length + edited.length).toBe(commands.length);
		expect(notices.every((notice) => !notice.includes("\n"))).toBe(true);
	});

	it("keeps RPC reports on notify without emitting to the inspector", async () => {
		const { notices, opened } = await run(true, commands, "rpc");
		expect(opened).toEqual([]);
		expect(notices.length).toBe(commands.length);
	});
});
