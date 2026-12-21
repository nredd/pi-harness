import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import registerMemory, {
	_clearUpdateTimer,
	_resetBaseDir,
	_resetExecFileForTest,
	_setBaseDir,
	_setExecFileForTest,
} from "../../src/index.ts";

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
