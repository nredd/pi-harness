import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, onTestFinished, test, vi } from "vitest";
import registerMemory, {
	_clearUpdateTimer,
	_resetBaseDir,
	_resetExecFileForTest,
	_setBaseDir,
	_setExecFileForTest,
} from "../../src/index.ts";

test("disk resume from stable to per-turn retains the old snapshot alongside fresh notes", async ({
	onTestFinished,
}) => {
	const temp = makeOwnedTempDir("memory-mode-switch-");
	_setBaseDir(temp.dir);
	vi.stubEnv("PI_MEMORY_NO_SEARCH", "1");
	vi.stubEnv("PI_MEMORY_SNAPSHOT", "stable");
	onTestFinished(() => {
		vi.unstubAllEnvs();
		_clearUpdateTimer();
		_resetBaseDir();
		temp.remove();
	});
	writeFileSync(join(temp.dir, "MEMORY.md"), "OLD_STABLE_SNAPSHOT_MARKER", "utf-8");
	const manager = SessionManager.create(temp.dir, temp.dir);
	const first = await createHarness({ cwd: temp.dir, sessionManager: manager, extensionFactories: [registerMemory] });
	first.setResponses([fauxAssistantMessage("first reply")]);
	await first.session.prompt("first turn");
	const file = manager.getSessionFile();
	if (!file) throw new Error("Disk session file was not created");
	first.cleanup();
	vi.stubEnv("PI_MEMORY_SNAPSHOT", "per-turn");
	writeFileSync(join(temp.dir, "MEMORY.md"), "FRESH_PER_TURN_MARKER", "utf-8");
	const resumed = await createHarness({
		cwd: temp.dir,
		sessionManager: SessionManager.open(file),
		sessionStartEvent: { type: "session_start", reason: "resume" },
		extensionFactories: [registerMemory],
	});
	onTestFinished(() => resumed.cleanup());
	let system = "";
	let messages = "";
	resumed.setResponses([
		(ctx) => {
			system = JSON.stringify(ctx.messages.filter((message) => message.role === "system"));
			messages = JSON.stringify(ctx.messages.filter((message) => message.role === "user"));
			return fauxAssistantMessage("second reply");
		},
	]);
	await resumed.session.prompt("second turn");
	expect(messages).toContain("FRESH_PER_TURN_MARKER");
	expect(system).toContain("OLD_STABLE_SNAPSHOT_MARKER");
});

test("continuing without a new trigger does not reuse the previous request block", async ({ onTestFinished }) => {
	const temp = makeOwnedTempDir("memory-direct-continue-");
	_setBaseDir(temp.dir);
	vi.stubEnv("PI_MEMORY_NO_SEARCH", "1");
	vi.stubEnv("PI_MEMORY_SNAPSHOT", "per-turn");
	writeFileSync(join(temp.dir, "MEMORY.md"), "STALE_DIRECT_CONTINUE_MARKER", "utf-8");
	const harness = await createHarness({ extensionFactories: [registerMemory] });
	onTestFinished(() => {
		harness.cleanup();
		vi.unstubAllEnvs();
		_clearUpdateTimer();
		_resetBaseDir();
		temp.remove();
	});
	harness.setResponses([fauxAssistantMessage("first")]);
	await harness.session.prompt("same trigger");
	let request = "";
	harness.setResponses([
		(ctx) => {
			request = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("continued");
		},
	]);
	harness.session.agent.state.messages = [{ role: "user", content: "same trigger", timestamp: Date.now() }];
	await harness.session.agent.continue();
	expect(request).not.toContain("STALE_DIRECT_CONTINUE_MARKER");
});

test.each([true, false])("reminder registered before memory: %s", async (before) => {
	const temp = makeOwnedTempDir("memory-reminder-order-");
	_setBaseDir(temp.dir);
	vi.stubEnv("PI_MEMORY_SNAPSHOT", "per-turn");
	vi.stubEnv("PI_MEMORY_NO_SEARCH", "1");
	writeFileSync(join(temp.dir, "MEMORY.md"), "ORDER_MEMORY_MARKER", "utf-8");
	const reminder = (pi: ExtensionAPI) => {
		pi.on("context", (event) => ({
			messages: [
				...event.messages,
				{
					role: "custom",
					customType: "todo-reminder",
					content: "ORDER_REMINDER_MARKER",
					display: false,
					timestamp: Date.now(),
				},
			],
		}));
	};
	const harness = await createHarness({
		extensionFactories: before ? [reminder, registerMemory] : [registerMemory, reminder],
	});
	onTestFinished(async () => {
		await harness.cleanup();
		vi.unstubAllEnvs();
		_clearUpdateTimer();
		_resetBaseDir();
		temp.remove();
	});
	let request = "";
	harness.setResponses([
		(ctx) => {
			request = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("done");
		},
	]);
	await harness.session.prompt("ORDER_TRIGGER_MARKER");
	expect(request.indexOf("ORDER_MEMORY_MARKER")).toBeGreaterThan(-1);
	expect(request.indexOf("ORDER_TRIGGER_MARKER")).toBeGreaterThan(request.indexOf("ORDER_MEMORY_MARKER"));
	expect(request.indexOf("ORDER_REMINDER_MARKER")).toBeGreaterThan(request.indexOf("ORDER_TRIGGER_MARKER"));
});

test("switching sessions does not inject a stale per-turn block into the new session request", async ({
	onTestFinished,
}) => {
	const temp = makeOwnedTempDir("memory-per-turn-switch-");
	_setBaseDir(temp.dir);
	vi.stubEnv("PI_MEMORY_SNAPSHOT", "per-turn");
	_setExecFileForTest(((_file: string, _args: readonly string[], _options: unknown, callback: never) => {
		(callback as (error: Error, stdout: string, stderr: string) => void)(new Error("missing qmd"), "", "");
	}) as never);
	onTestFinished(() => {
		vi.unstubAllEnvs();
		_resetExecFileForTest();
		_clearUpdateTimer();
		_resetBaseDir();
		temp.remove();
	});

	writeFileSync(join(temp.dir, "MEMORY.md"), "SESSION_1_STALE_PER_TURN_MARKER", "utf-8");

	const harness = await createHarness({
		extensionFactories: [registerMemory],
	});
	onTestFinished(() => harness.cleanup());

	const seenRequests: string[] = [];
	harness.setResponses([
		(ctx) => {
			seenRequests.push(JSON.stringify(ctx.messages));
			return fauxAssistantMessage("session-1 reply");
		},
	]);
	await harness.session.prompt("turn in session 1");
	expect(seenRequests).toHaveLength(1);
	expect(seenRequests[0]).toContain("SESSION_1_STALE_PER_TURN_MARKER");

	// Switch to a resumed session whose transcript ends with a user message, so continuing
	// invokes `context` on the live extension before any new `before_agent_start`.
	await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "resume" });
	await harness.session.extensionRunner.emit({ type: "session_start", reason: "resume" });
	harness.session.agent.state.messages = [
		{ role: "user", content: "resumed turn in session 2", timestamp: Date.now() },
	];

	harness.setResponses([
		(ctx) => {
			seenRequests.push(JSON.stringify(ctx.messages));
			return fauxAssistantMessage("session-2 reply");
		},
	]);
	await harness.session.agent.continue();

	expect(seenRequests).toHaveLength(2);
	expect(seenRequests[1]).not.toContain("SESSION_1_STALE_PER_TURN_MARKER");
});
