import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { nextEvent } from "../src/faux.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";
import { kit, QUESTION, readSession, spyStderr } from "./transcript-audit-k1-support.ts";

test("monitor root creation failure warns in root, suppresses in child, and stays out of session/request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-mon-rootfail-", onTestFinished);
	const badRoot = join(root, "not-a-dir");
	writeFileSync(badRoot, "blocker", "utf8");

	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ["monitor"], { monitorRoot: badRoot })],
	});
	const errSpy = spyStderr();
	try {
		expect(host.viewport().join("\n")).toContain("/monitor: cannot create");
		let outgoing = "";
		host.harness.setResponses([
			(ctx) => {
				outgoing = JSON.stringify(ctx);
				return fauxAssistantMessage("synthetic-ok");
			},
		]);
		await host.submit(QUESTION);
		expect(readSession(manager)).not.toContain("/monitor: cannot create");
		expect(outgoing).not.toContain("/monitor: cannot create");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}

	// Child session suppresses root failure warning
	const childRoot = makeTestTempDir("audit-k1-mon-rootfail-child-", onTestFinished);
	const childBadRoot = join(childRoot, "not-a-dir");
	writeFileSync(childBadRoot, "blocker", "utf8");
	const childManager = SessionManager.create(childRoot, join(childRoot, "sessions"));
	childManager.appendSessionInfo("worker#deadbeef");
	const childHost = await createInteractiveHarness({
		cwd: childRoot,
		sessionManager: childManager,
		extensionFactories: [kit(childRoot, ["monitor"], { monitorRoot: childBadRoot })],
	});
	try {
		expect(childHost.viewport().join("\n")).not.toContain("/monitor: cannot create");
	} finally {
		await childHost.dispose();
	}
});

test("monitor orphan cleanup failure warns on busy sweep guard and stays out of session/request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-mon-orphan-", onTestFinished);
	const monRoot = join(root, "monitors");
	const orphanDir = join(monRoot, "dead-session");
	mkdirSync(join(orphanDir, "m1.json.sweep"), { recursive: true });
	writeFileSync(
		join(orphanDir, "m1.json"),
		JSON.stringify({
			ownerPid: 999_999_999,
			childPid: 999_999_998,
			pgid: 999_999_998,
			startedAt: Date.now() - 10_000,
			name: "orphan-mon",
			command: "sleep 60",
		}),
		"utf8",
	);
	// Live owner file inside sweep guard directory forces busy-guard retention -> failed warning
	writeFileSync(join(orphanDir, "m1.json.sweep", `${process.pid}.busy`), "", "utf8");

	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ["monitor"], { monitorRoot: monRoot })],
	});
	const errSpy = spyStderr();
	try {
		await vi.waitFor(() => {
			expect(host.viewport().join("\n")).toContain("retained uncertain or busy orphan records");
		});
		let outgoing = "";
		host.harness.setResponses([
			(ctx) => {
				outgoing = JSON.stringify(ctx);
				return fauxAssistantMessage("synthetic-ok");
			},
		]);
		await host.submit(QUESTION);
		expect(readSession(manager)).not.toContain("retained uncertain or busy orphan records");
		expect(outgoing).not.toContain("retained uncertain or busy orphan records");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});

test("monitor armed-on-settle notification, match wake, exit wake, passive output and reload replay", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-mon-wake-", onTestFinished);
	const monRoot = join(root, "monitors");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ["monitor"], { monitorRoot: monRoot })],
		allowedToolNames: ["monitor_start", "monitor_read", "monitor_stop"],
	});
	const errSpy = spyStderr();
	try {
		const seenContexts: string[] = [];
		// Turn 1: model calls monitor_start with a script that prints passive line, then matching line after 200ms, then exits
		host.harness.setResponses([
			(ctx) => {
				seenContexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage([
					fauxToolCall("monitor_start", {
						name: "watcher",
						argv: [
							process.execPath,
							"-e",
							"console.log('PASSIVE_' + 'NOISE_' + 'LINE'); setTimeout(() => { console.log('MATCH_' + 'TRIGGER_' + 'LINE'); }, 250); setTimeout(() => process.exit(0), 500);",
						],
						match: "MATCH_TRIGGER_LINE",
					}),
				]);
			},
			(ctx) => {
				seenContexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("armed-and-settling");
			},
			// Follow-up turn triggered by match/exit wake
			(ctx) => {
				seenContexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("handled-wake-1");
			},
			// Possible second follow-up turn if match and exit arrive in separate batches
			(ctx) => {
				seenContexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("handled-wake-2");
			},
		]);

		const firstSettle = nextEvent(host.harness, "agent_settled");
		await host.submit("start the monitor");
		await firstSettle;
		// While watcher is running on first settle, root gets info notify naming armed monitor
		expect(host.viewport().join("\n")).toContain("Run ended with 1 monitor running");
		expect(host.viewport().join("\n")).toContain("watcher");

		// Wait for watcher to match and exit, triggering followUp custom message session-kit:monitor
		await vi.waitFor(
			() => {
				const jsonl = readSession(manager);
				expect(jsonl).toContain("session-kit:monitor");
				expect(jsonl).toContain("MATCH_TRIGGER_LINE");
			},
			{ timeout: 10_000 },
		);
		await host.harness.session.waitForIdle();
		await host.settle();

		const jsonl = readSession(manager);
		// Armed-on-settle notify is NOT persisted
		expect(jsonl).not.toContain("Run ended with 1 monitor running");
		// Passive non-matching line is NOT persisted in wake message
		expect(jsonl).not.toContain("PASSIVE_NOISE_LINE");
		// Match wake IS persisted as custom_message session-kit:monitor and rendered in viewport
		expect(host.viewport().join("\n")).toContain("MATCH_TRIGGER_LINE");
		// Next request after wake received the custom message content, not passive noise or running notify
		const wakeCtx = seenContexts.slice(2).join("\n");
		expect(wakeCtx).toContain("MATCH_TRIGGER_LINE");
		expect(wakeCtx).not.toContain("PASSIVE_NOISE_LINE");
		expect(wakeCtx).not.toContain("Run ended with 1 monitor running");

		// Reload preserves session-kit:monitor custom message in session messages
		await host.harness.session.reload();
		const reloaded = JSON.stringify(host.harness.session.messages);
		expect(reloaded).toContain("MATCH_TRIGGER_LINE");
		expect(reloaded).not.toContain("Run ended with 1 monitor running");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});
