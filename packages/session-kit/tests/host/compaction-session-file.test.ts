/** Summaries point at the session file, and the model's shell has `$PI_SESSION_FILE` to follow the pointer (#2014). */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage, fauxToolCall, type Harness } from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, type TestContext, vi } from "vitest";
import { runTools } from "../../../dev-tools/tests/fixtures/session.ts";
import { register as registerCompaction } from "../../src/compaction/index.ts";
import { defaultConfig } from "../../src/config.ts";
import { register as registerMonitor } from "../../src/monitor/index.ts";
import { register as registerTasks } from "../../src/tasks/index.ts";

const COMMAND = String.raw`awk '{gsub(/\\n/,"\n")}1' "$PI_SESSION_FILE" | grep NAME`;
const LINE = `The full history from before this summary, including complete tool output, is in the file named by $PI_SESSION_FILE. Search it for exact values that are missing here. Each entry is one long line, and tools cut long lines, so split the entries first: \`${COMMAND}\``;

const harnesses: Harness[] = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const h of harnesses.splice(0)) {
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		h.cleanup();
	}
});

/** The earlier summaries a summarizer was given. */
const read: string[] = [];

async function start(onTestFinished: TestContext["onTestFinished"], persisted = true): Promise<Harness> {
	const root = makeTestTempDir("session-file-", onTestFinished);
	const h = await createHarness({
		cwd: root,
		sessionManager: persisted ? SessionManager.create(root, join(root, "sessions")) : SessionManager.inMemory(root),
		settings: { compaction: { keepRecentTokens: 1 } },
		extensionFactories: [
			(pi) =>
				registerCompaction(pi, {
					// A summarizer that copies the line out of what it read, as a model can.
					runCompact: async (preparation) => {
						if (preparation.previousSummary !== undefined) read.push(preparation.previousSummary);
						return {
							summary: `SUMMARY\n${LINE}`,
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						};
					},
				}),
			(pi) => registerTasks(pi, { monitorRoot: join(root, "monitors") }),
			(pi) => registerMonitor(pi, defaultConfig(), join(root, "monitors")),
		],
	});
	harnesses.push(h);
	await h.session.bindExtensions({ mode: "print" });
	return h;
}

async function turn(h: Harness): Promise<void> {
	h.setResponses([fauxAssistantMessage("answer ".repeat(200))]);
	await h.session.prompt("question ".repeat(200));
}

const occurrences = (text: string) => text.split(LINE).length - 1;

describe("the pointer at the session file", () => {
	it("ends a summary once, also after the third compaction", async ({ onTestFinished }) => {
		const h = await start(onTestFinished);
		await turn(h);
		for (let i = 0; i < 3; i++) {
			await turn(h);
			const { summary } = await h.session.compact();
			expect(occurrences(summary)).toBe(1);
			expect(summary.endsWith(`\n\n${LINE}`)).toBe(true);
		}
		expect(read).toHaveLength(2);
		for (const earlier of read) expect(occurrences(earlier)).toBe(0);
	});

	it("is left out of a session without a file, a copy included", async ({ onTestFinished }) => {
		const h = await start(onTestFinished, false);
		await turn(h);
		await turn(h);
		expect((await h.session.compact()).summary).toBe("SUMMARY");
	});

	it("names a command that finds a value deep in a long tool output", async ({ onTestFinished }) => {
		const h = await start(onTestFinished);
		const filler = Array.from({ length: 400 }, (_, n) => `other.setting_${n} = ${n * 25}`).join("\n");
		writeFileSync(join(h.cwd, "export.txt"), `${filler}\ngrid.max_rows = 40    # headers not counted\n${filler}\n`);
		await runTools(h, [{ name: "bash", args: { command: "cat export.txt" } }]);
		const { summary } = await h.session.compact();
		const command = /`(awk .+)`$/.exec(summary)?.[1] ?? "";
		const search = async (command: string) => (await runTools(h, [{ name: "bash", args: { command } }]))[0].text;
		// This package's own `bash` cuts the entry before it gets to the value.
		const cut = await search('grep max_rows "$PI_SESSION_FILE"');
		expect(cut).toContain("[line truncated]");
		expect(cut).not.toContain("grid.max_rows = 40");
		const found = await search(command.replace("NAME", "max_rows"));
		expect(found.split("\n")).toContain("grid.max_rows = 40    # headers not counted");
	});

	it("gives a monitor the session's own variables too", async ({ onTestFinished }) => {
		vi.stubEnv("PI_SESSION_FILE", "/synthetic/outer-session.jsonl");
		vi.stubEnv("PI_SESSION_ID", "outer");
		const h = await start(onTestFinished);
		const out = join(h.cwd, "env.txt");
		const script = `echo "$PI_SESSION_ID|$PI_SESSION_FILE" > ${out}.tmp && mv ${out}.tmp ${out}`;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("monitor_start", { name: "env", argv: ["/bin/sh", "-c", script] }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("started"),
			fauxAssistantMessage("woken"),
		]);
		await h.session.prompt("go");
		await vi.waitFor(() => expect(existsSync(out)).toBe(true));
		expect(readFileSync(out, "utf8").trim()).toBe(
			`${h.sessionManager.getSessionId()}|${h.sessionManager.getSessionFile()}`,
		);
		await h.session.waitForIdle();
	});

	it("names the session's own file in the shell, whatever this process inherited", async ({ onTestFinished }) => {
		vi.stubEnv("PI_SESSION_FILE", "/synthetic/outer-session.jsonl");
		vi.stubEnv("PI_SESSION_ID", "outer");
		const echo = { name: "bash", args: { command: 'echo "$PI_SESSION_ID|$PI_SESSION_FILE|$PI_PROVIDER|$PI_MODEL"' } };
		// Two sessions in one process, as a parent and its subagent are.
		for (const h of [await start(onTestFinished), await start(onTestFinished)]) {
			const [out] = await runTools(h, [echo]);
			const manager = h.sessionManager;
			const model = h.getModel();
			expect(out.text.trim()).toBe(
				`${manager.getSessionId()}|${manager.getSessionFile()}|${model.provider}|${model.id}`,
			);
		}
		const [out] = await runTools(await start(onTestFinished, false), [echo]);
		expect(out.text.trim().split("|")[1]).toBe("");
	});
});
