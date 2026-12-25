/** The registered tools and prompt hooks, against a temp memory directory and a scripted `qmd`. */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import registerExtension, {
	_getEmbedInFlight,
	_getUpdateTimer,
	_setExecFileForTest,
	_setQmdAvailable,
	dailyPath,
	scheduleQmdUpdate,
	searchRelevantMemories,
	todayStr,
} from "../src/index.ts";
import { appendJournalOp } from "../src/journal.ts";
import { createCtx, createMockPi, type Loose, runTool, stubQmd, useMemoryDir, withDenied } from "./fixtures/harness.ts";

let memory: ReturnType<typeof useMemoryDir>;
let tools: Record<string, Loose>;
let hooks: Record<string, Loose>;

beforeEach(() => {
	memory = useMemoryDir();
	const mockPi = createMockPi();
	tools = mockPi.tools;
	hooks = mockPi.hooks;
	registerExtension(mockPi.pi);
});
afterEach(() => {
	memory.teardown();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

const write = (file: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(memory.dir, file)), { recursive: true });
	fs.writeFileSync(path.join(memory.dir, file), text, "utf-8");
};

describe("searchRelevantMemories", () => {
	const hit = JSON.stringify([
		{ path: "MEMORY.md", content: " first " },
		{ file: "b.md", snippet: "second" },
		{ chunk: "third, no path" },
		{ path: "blank.md", content: "  " },
	]);

	test("returns nothing without qmd or a usable prompt", async () => {
		expect(await searchRelevantMemories("anything")).toBe("");
		_setQmdAvailable(true);
		expect(await searchRelevantMemories("   ")).toBe("");
		expect(await searchRelevantMemories("\u0001\u0002")).toBe("");
	});

	test("returns nothing without the collection, results or readable snippets", async () => {
		_setQmdAvailable(true);
		stubQmd(() => ({ stdout: "[]" }));
		expect(await searchRelevantMemories("query")).toBe("");
		memory.teardown();
		memory = useMemoryDir();
		_setQmdAvailable(true);
		stubQmd((args) => (args[2] === "--json" ? { stdout: '["pi-memory"]' } : { stdout: "[]" }));
		expect(await searchRelevantMemories("query")).toBe("");
		stubQmd((args) => (args[2] === "--json" ? { stdout: '["pi-memory"]' } : { stdout: '[{"content":"  "}]' }));
		expect(await searchRelevantMemories("query")).toBe("");
	});

	test("formats snippets with their file names and swallows search failures", async () => {
		_setQmdAvailable(true);
		stubQmd((args) => (args[2] === "--json" ? { stdout: '["pi-memory"]' } : { stdout: hit }));
		expect(await searchRelevantMemories("what\ndid we decide")).toBe(
			"_MEMORY.md_\nfirst\n\n---\n\n_b.md_\nsecond\n\n---\n\nthird, no path",
		);
		stubQmd((args) => (args[2] === "--json" ? { stdout: '["pi-memory"]' } : { error: new Error("boom") }));
		expect(await searchRelevantMemories("query")).toBe("");
	});

	test("gives up quietly when qmd is too slow", async () => {
		_setQmdAvailable(true);
		let calls = 0;
		const never = (_f: string, args: readonly string[], _o: unknown, cb: Loose) => {
			calls++;
			if (args[2] === "--json") cb(null, '["pi-memory"]', "");
		};
		_setExecFileForTest(never as Loose);
		vi.useFakeTimers();
		const pending = searchRelevantMemories("query");
		await vi.advanceTimersByTimeAsync(3_100);
		expect(await pending).toBe("");
		expect(calls).toBe(2);
	});
});

describe("before_agent_start", () => {
	const userEvent = (prompt = "hello") => ({ systemPrompt: "base", messageType: "user", prompt });

	test("per-turn mode searches with the user prompt and with custom message text", async () => {
		vi.stubEnv("PI_MEMORY_SNAPSHOT", "per-turn");
		_setQmdAvailable(true);
		const seen: string[] = [];
		stubQmd((args) => {
			if (args[2] === "--json") return { stdout: '["pi-memory"]' };
			seen.push(args[args.length - 1] as string);
			return { stdout: '[{"path":"p.md","content":"remembered fact"}]' };
		});
		const user = await hooks.before_agent_start(userEvent("where is the db"), createCtx());
		expect(user).toBeUndefined();
		const userMsg = { role: "user", content: "where is the db", timestamp: 1 };
		hooks.message_end({ message: userMsg }, createCtx());
		expect(JSON.stringify(hooks.context({ messages: [userMsg] }, {}))).toContain("remembered fact");
		const asString = { systemPrompt: "base", messageType: "custom", message: { content: "string payload" } };
		await hooks.before_agent_start(asString, createCtx());
		const blocks = [
			{ type: "text", text: "one" },
			{ type: "image", data: "x" },
			{ type: "text", text: "two" },
		];
		await hooks.before_agent_start(
			{ systemPrompt: "base", messageType: "custom", message: { content: blocks } },
			createCtx(),
		);
		expect(seen).toEqual(["where is the db", "string payload", "one two"]);
	});

	test("per-turn mode skips the search when PI_MEMORY_NO_SEARCH is set", async () => {
		vi.stubEnv("PI_MEMORY_SNAPSHOT", "per-turn");
		vi.stubEnv("PI_MEMORY_NO_SEARCH", "1");
		write("MEMORY.md", "durable fact");
		const qmd = stubQmd();
		_setQmdAvailable(true);
		const result = await hooks.before_agent_start(userEvent(), createCtx());
		expect(result).toBeUndefined();
		const helloMsg = { role: "user", content: "hello", timestamp: 2 };
		hooks.message_end({ message: helloMsg }, createCtx());
		expect(JSON.stringify(hooks.context({ messages: [helloMsg] }, {}))).toContain("durable fact");
		expect(qmd.calls).toEqual([]);
	});

	test("refresh mode re-reads after a long-term write and after midnight", async () => {
		vi.stubEnv("PI_MEMORY_SNAPSHOT", "refresh");
		write("MEMORY.md", "first");
		const initial = await hooks.before_agent_start(userEvent(), createCtx());
		expect(initial.systemPrompt).toContain("Snapshot before_agent_start at");

		await runTool(tools, "memory_write", { target: "long_term", content: "second", mode: "append" });
		const dirty = await hooks.before_agent_start(userEvent(), createCtx());
		expect(dirty.systemPrompt).toContain("Snapshot long_term_write at");
		expect(dirty.systemPrompt).toContain("second");

		vi.useFakeTimers();
		vi.setSystemTime(new Date(Date.now() + 36 * 3_600_000));
		const rolled = await hooks.before_agent_start(userEvent(), createCtx());
		expect(rolled.systemPrompt).toContain("Snapshot day_rollover at");
	});

	test("stable mode keeps the first snapshot", async () => {
		write("MEMORY.md", "first");
		const one = await hooks.before_agent_start(userEvent(), createCtx());
		write("MEMORY.md", "changed");
		const two = await hooks.before_agent_start(userEvent(), createCtx());
		expect(two.systemPrompt).toBe(one.systemPrompt);
		expect(one.systemPrompt).toContain("Loaded once at session start");
	});
});

describe("a compaction", () => {
	const userEvent = () => ({ systemPrompt: "base", messageType: "user", prompt: "hello" });
	const compacted = () =>
		createCtx({ sessionManager: { getSessionId: () => "s", getBranch: () => [{ type: "compaction" }] } });

	test("brings what another writer's journal holds into the block and the index, and writes no handoff", async () => {
		_setQmdAvailable(true);
		const { calls } = stubQmd();
		vi.useFakeTimers();
		write("SCRATCHPAD.md", "# Scratchpad\n\n- [ ] open one\n");
		await hooks.before_agent_start(userEvent(), createCtx());
		appendJournalOp(
			memory.dir,
			{ kind: "write_daily", isoDate: todayStr(), entryId: "peer-entry", content: "peer note" },
			"peer-writer",
		);
		await hooks.session_before_compact({}, createCtx());
		const next = await hooks.before_agent_start(userEvent(), compacted());
		await vi.advanceTimersByTimeAsync(500);
		expect(next.systemPrompt).toContain("peer note");
		expect(calls).toContainEqual(["update"]);
		expect(fs.readFileSync(dailyPath(todayStr()), "utf-8")).toBe("peer note");
	});

	test("indexes a hand edit, which changes no file when it is synced", async () => {
		_setQmdAvailable(true);
		const { calls } = stubQmd();
		vi.useFakeTimers();
		write("SCRATCHPAD.md", "# Scratchpad\n\n- [ ] open one\n");
		await hooks.session_before_compact({}, createCtx());
		await vi.advanceTimersByTimeAsync(500);
		calls.length = 0;
		write("SCRATCHPAD.md", "# Scratchpad\n\n- [ ] edited by hand\n");
		await hooks.session_before_compact({}, createCtx());
		await vi.advanceTimersByTimeAsync(500);
		expect(calls).toContainEqual(["update"]);
	});
});

describe("scheduleQmdUpdate", () => {
	test("does nothing outside background mode", () => {
		vi.stubEnv("PI_MEMORY_QMD_UPDATE", "manual");
		_setQmdAvailable(true);
		scheduleQmdUpdate();
		expect(_getUpdateTimer()).toBeNull();
	});
});

describe("memory_write", () => {
	test("appends to an existing long-term file after a blank line", async () => {
		write("MEMORY.md", "kept");
		await runTool(tools, "memory_write", { target: "long_term", content: "added" });
		expect(fs.readFileSync(path.join(memory.dir, "MEMORY.md"), "utf-8")).toMatch(/^kept\n\n<!-- .* -->\nadded$/);
	});

	test.for([
		["daily", "Appended to daily log: "],
		["long_term", "Appended to MEMORY.md"],
	])("does not echo earlier notes back from a %s append", async ([target, confirmation]) => {
		await runTool(tools, "memory_write", { target, content: "first-note" });
		const { text, result } = await runTool(tools, "memory_write", { target, content: "second-note" });
		expect(text.startsWith(confirmation as string)).toBe(true);
		expect(JSON.stringify(result)).not.toContain("first-note");
	});

	const overwrite = (content: string) =>
		runTool(tools, "memory_write", { target: "long_term", mode: "overwrite", content });
	const memoryFile = () => fs.readFileSync(path.join(memory.dir, "MEMORY.md"), "utf-8");
	const recoveries = () => fs.readdirSync(path.join(memory.dir, "recovery"));

	const firstEntryId = async () => {
		const listed = await runTool(tools, "memory_read", { target: "long_term", includeIds: true });
		return (/\[entryId: ([^\s\]|,]+)/.exec(listed.text) as RegExpExecArray)[1];
	};

	test("keeps overwritten entries recoverable without echoing them", async () => {
		await runTool(tools, "memory_write", { target: "long_term", content: "first-note" });
		await runTool(tools, "memory_write", { target: "long_term", content: "second-note" });
		const { text, result } = await overwrite("replacement");
		expect(text).toMatch(/^Overwrote MEMORY\.md\. Replaced 2 entries\. Recovery ID: /);
		expect(JSON.stringify(result)).not.toMatch(/first-note|second-note/);
		expect(memoryFile()).not.toContain("first-note");

		await runTool(tools, "memory_restore", { recoveryId: result.details.recoveryId });
		for (const kept of ["replacement", "first-note", "second-note"]) expect(memoryFile()).toContain(kept);
	});

	test("counts one replaced entry and lets consolidation reuse its text", async () => {
		// Long enough for the tombstone collision check, which skips short text.
		const note = "Prefer the first layout for release notes";
		await runTool(tools, "memory_write", { target: "long_term", content: note });
		expect((await overwrite("replacement")).text).toContain("Replaced 1 entry.");
		const merged = await runTool(tools, "memory_consolidate", {
			supersededEntryIds: [await firstEntryId()],
			mergedEntries: [note],
		});
		expect(merged.text).toContain("Consolidated 1 entry");
	});

	test("restores an overwritten entry whose text is part of the replacement", async () => {
		fs.writeFileSync(path.join(memory.dir, "MEMORY.md"), "Use tabs\n");
		const replaced = await overwrite("Use tabs only in Makefiles");
		const { result } = await runTool(tools, "memory_restore", { recoveryId: replaced.result.details.recoveryId });
		expect(result.details.restored).toBe(1);
		expect(memoryFile()).toMatch(/^Use tabs$/m);
	});

	describe("restore presence", () => {
		const restore = async (recoveryId: unknown) => (await runTool(tools, "memory_restore", { recoveryId })).result;
		const setMemory = (content: string) => fs.writeFileSync(path.join(memory.dir, "MEMORY.md"), content);
		const occurrences = (line: string) =>
			memoryFile()
				.split(/\r?\n/)
				.filter((each) => each === line).length;
		const forget = async (match: string) =>
			(await runTool(tools, "memory_forget", { match })).result.details.recoveryId;

		test.for(["stamped", "unstamped"])("does not duplicate a %s entry an overwrite kept", async (kind) => {
			if (kind === "stamped") {
				await runTool(tools, "memory_write", { target: "long_term", content: "Entry A" });
				await runTool(tools, "memory_write", { target: "long_term", content: "Entry B" });
			} else {
				setMemory("Entry A\n\nEntry B\n");
			}
			const kept = memoryFile().split(/\n\n(?=<!--|Entry B)/)[0] as string;
			const replaced = await overwrite(kept);
			expect((await restore(replaced.result.details.recoveryId)).details.restored).toBe(1);
			expect(occurrences("Entry A")).toBe(1);
			expect(occurrences("Entry B")).toBe(1);
		});

		test.for([
			["an indented paragraph", "Notes\n\n  - Entry A\n", "Notes\n\n  - Entry A\n\nNew fact"],
			["trailing spaces", "Entry A  \n\nEntry B\n", "Entry A  \n\nEntry B\n\nNew fact"],
			["an indented stamped body", "<!-- 2026-01-01 00:00:00 [test] -->\n    npm test\n", "Header\n\n    npm test"],
		])("does not duplicate a kept entry with %s", async ([, before, after]) => {
			setMemory(before as string);
			const replaced = await overwrite(after as string);
			const written = memoryFile();
			expect((await restore(replaced.result.details.recoveryId)).details.restored).toBe(0);
			expect(memoryFile()).toBe(written);
		});

		test("restores a consolidated entry whose text is part of the merged one", async () => {
			setMemory("Use tabs\n");
			const merged = await runTool(tools, "memory_consolidate", {
				supersededEntryIds: [await firstEntryId()],
				mergedEntries: ["Use tabs only in Makefiles"],
				force: true,
			});
			expect((await restore(merged.result.details.recoveryId)).details.restored).toBe(1);
			expect(occurrences("Use tabs")).toBe(1);
		});

		test("restores a forgotten entry that a later write only quotes", async () => {
			setMemory("Use tabs\n");
			const recoveryId = await forget("Use tabs");
			await runTool(tools, "memory_write", { target: "long_term", content: "Use tabs only in Makefiles" });
			expect((await restore(recoveryId)).details.restored).toBe(1);
			expect(occurrences("Use tabs")).toBe(1);
		});

		const DAY = "2026-01-01";
		const later = "<!-- 2026-01-01 15:00:00 [bbbb2222] -->\nTests pass";
		const daily = () => path.join(memory.dir, "daily", `${DAY}.md`);
		const setDaily = (content: string) => {
			fs.mkdirSync(path.dirname(daily()), { recursive: true });
			fs.writeFileSync(daily(), content);
		};
		const forgetDaily = async (match: string) =>
			(await runTool(tools, "memory_forget", { target: "daily", date: DAY, match })).result.details.recoveryId;

		test("restores a daily entry whose text also has another stamp, once", async () => {
			const earlier = "<!-- 2026-01-01 10:00:00 [aaaa1111] -->\nTests pass";
			setDaily(`${earlier}\n\n${later}\n`);
			const recoveryId = await forgetDaily("10:00:00");
			expect((await restore(recoveryId)).details.restored).toBe(1);
			const restored = fs.readFileSync(daily(), "utf-8");
			expect(restored.split(earlier)).toHaveLength(2);
			expect(restored.split(later)).toHaveLength(2);
			expect((await restore(recoveryId)).content[0].text).toContain("already restored");
			expect(fs.readFileSync(daily(), "utf-8")).toBe(restored);
		});

		test("restores an unstamped daily entry whose text is there under a stamp", async () => {
			setDaily("Tests pass\n");
			const recoveryId = await forgetDaily("Tests pass");
			setDaily(`${later}\n`);
			expect((await restore(recoveryId)).details.restored).toBe(1);
			expect(fs.readFileSync(daily(), "utf-8").match(/^Tests pass$/gm)).toHaveLength(2);
		});

		test("finds a multi-paragraph entry in a CRLF file and changes nothing on a second restore", async () => {
			await runTool(tools, "memory_write", { target: "long_term", content: "Entry A\n\nMore about A" });
			const recoveryId = await forget("Entry A");
			setMemory("Entry A\r\n\r\nMore about A\r\n");
			expect((await restore(recoveryId)).details.restored).toBe(0);
			const before = memoryFile();
			expect((await restore(recoveryId)).content[0].text).toContain("already restored");
			expect(memoryFile()).toBe(before);
		});

		test("restores a multi-paragraph entry when only part of it was kept", async () => {
			await runTool(tools, "memory_write", { target: "long_term", content: "Entry A\n\nMore about A" });
			const replaced = await overwrite("Entry A");
			expect((await restore(replaced.result.details.recoveryId)).details.restored).toBe(1);
			expect(occurrences("More about A")).toBe(1);
		});

		test("has nothing to restore for an entry that is only a stamp", async () => {
			await overwrite("");
			const replaced = await overwrite("fresh");
			const before = memoryFile();
			expect((await restore(replaced.result.details.recoveryId)).details.restored).toBe(0);
			expect(memoryFile()).toBe(before);
		});
	});

	test("saves no recovery record when there is nothing to replace", async () => {
		const { text, result } = await overwrite("fresh");
		expect(text).toBe("Overwrote MEMORY.md.");
		expect(result.details).not.toHaveProperty("recoveryId");
		expect(recoveries()).toEqual([]);
	});

	test.skipIf(process.getuid?.() === 0)("leaves MEMORY.md alone when the recovery record cannot be saved", async () => {
		await runTool(tools, "memory_write", { target: "long_term", content: "first-note" });
		const denied = withDenied(path.join(memory.dir, "recovery"), () => overwrite("replacement"));
		await expect(denied).rejects.toThrow(/EACCES|EPERM/);
		expect(memoryFile()).toContain("first-note");
		expect(memoryFile()).not.toContain("replacement");
	});

	test("schedules a qmd update when qmd is available", async () => {
		_setQmdAvailable(true);
		stubQmd();
		await runTool(tools, "memory_write", { target: "daily", content: "note" });
		await runTool(tools, "scratchpad", { action: "add", text: "task" });
		expect(fs.existsSync(dailyPath(todayStr()))).toBe(true);
	});
});

describe("scratchpad", () => {
	test("rejects an unknown action", async () => {
		const { text } = await runTool(tools, "scratchpad", { action: "bogus" });
		expect(text).toBe("Unknown action: bogus");
	});

	test("clears done items and reports the count", async () => {
		await runTool(tools, "scratchpad", { action: "add", text: "alpha" });
		await runTool(tools, "scratchpad", { action: "add", text: "beta" });
		await runTool(tools, "scratchpad", { action: "done", text: "alpha" });
		const { text } = await runTool(tools, "scratchpad", { action: "clear_done" });
		expect(text).toContain("Cleared 1 done item(s).");
	});
});

describe("memory_read", () => {
	test.skipIf(process.getuid?.() === 0)("reports an unreadable daily directory", async () => {
		await runTool(tools, "memory_read", { target: "list" });
		const outcome = withDenied(path.join(memory.dir, "daily"), () => runTool(tools, "memory_read", { target: "list" }));
		expect((await outcome).text).toBe("No daily logs directory.");
	});
});

describe("memory_forget and memory_restore", () => {
	const idOf = (text: string) => /Recovery ID: ([0-9a-f-]{36})/.exec(text)?.[1] as string;

	test("forgets from today's daily log by default and restores the plural case", async () => {
		await runTool(tools, "memory_write", { target: "daily", content: "alpha secret" });
		await runTool(tools, "memory_write", { target: "daily", content: "beta secret" });
		const forgot = await runTool(tools, "memory_forget", { target: "daily", match: "secret" });
		expect(forgot.text).toContain("Removed 2 entries");
		const restored = await runTool(tools, "memory_restore", { recoveryId: idOf(forgot.text) });
		expect(restored.text).toContain("Restored 2 entries");
		const again = await runTool(tools, "memory_restore", { recoveryId: idOf(forgot.text) });
		expect(again.text).toContain("was already restored at");
	});

	test("forgets a handoff an earlier version wrote, and nothing around it", async () => {
		const before = "<!-- 2026-07-01 10:00:00 [abc] -->\nkept before";
		const handoff =
			"<!-- HANDOFF 2026-07-01 11:00:00 [abc] -->\n## Session Handoff\n**Open scratchpad items:**\n- [ ] old item";
		write(`daily/${todayStr()}.md`, `${before}\n\n${handoff}\n`);
		const forgot = await runTool(tools, "memory_forget", { target: "daily", match: "old item" });
		expect(forgot.text).toContain("Removed 1 entry");
		expect(fs.readFileSync(dailyPath(todayStr()), "utf-8")).toBe(before);
	});

	test("forgets a whole entry when a later paragraph matches in another case", async () => {
		write(
			"MEMORY.md",
			"<!-- 2026-07-01 10:00:00 [abc] -->\nBalance fact\n\nSupporting detail is STALE.\n\n<!-- 2026-07-03 09:00:00 [def] -->\nPrefers dark mode\n",
		);
		const forgot = await runTool(tools, "memory_forget", { match: "Detail Is Stale" });
		expect(forgot.text).toContain("Removed 1 entry");
		expect(fs.readFileSync(path.join(memory.dir, "MEMORY.md"), "utf-8")).toBe(
			"<!-- 2026-07-03 09:00:00 [def] -->\nPrefers dark mode",
		);
	});

	test("restores a single entry into an empty file and notices when it is already back", async () => {
		await runTool(tools, "memory_write", { target: "long_term", content: "only fact" });
		const forgot = await runTool(tools, "memory_forget", { match: "only fact" });
		expect(forgot.text).toContain("Removed 1 entry");
		const id = idOf(forgot.text);
		expect(fs.readFileSync(path.join(memory.dir, "MEMORY.md"), "utf-8")).toBe("");
		fs.rmSync(path.join(memory.dir, "MEMORY.md"));
		const restored = await runTool(tools, "memory_restore", { recoveryId: id });
		expect(restored.text).toContain("Restored 1 entry to");

		const second = await runTool(tools, "memory_forget", { match: "only fact" });
		const secondId = idOf(second.text);
		const record = JSON.parse(fs.readFileSync(path.join(memory.dir, "recovery", `${secondId}.json`), "utf-8"));
		write("MEMORY.md", `${record.removedContent[0]}\n`);
		const present = await runTool(tools, "memory_restore", { recoveryId: secondId });
		expect(present.text).toContain("already present in");
	});

	test("restore keeps later writes when the file is not empty", async () => {
		await runTool(tools, "memory_write", { target: "long_term", content: "to forget" });
		const forgot = await runTool(tools, "memory_forget", { match: "to forget" });
		write("MEMORY.md", "later write\n");
		await runTool(tools, "memory_restore", { recoveryId: idOf(forgot.text) });
		expect(fs.readFileSync(path.join(memory.dir, "MEMORY.md"), "utf-8")).toMatch(/^later write\n\n.*to forget/s);
	});

	test("rejects ids that name no valid record", async () => {
		const missing = "123e4567-e89b-42d3-a456-426614174000";
		expect((await runTool(tools, "memory_restore", { recoveryId: missing })).text).toContain(
			"No valid recovery record",
		);
		expect((await runTool(tools, "memory_restore", { recoveryId: "../etc/passwd" })).result.isError).toBe(true);
		write(`recovery/${missing}.json`, "{ not json");
		expect((await runTool(tools, "memory_restore", { recoveryId: missing })).result.isError).toBe(true);
		write(`recovery/${missing}.json`, JSON.stringify({ version: 1, id: "other" }));
		expect((await runTool(tools, "memory_restore", { recoveryId: missing })).result.isError).toBe(true);
		const mismatched = JSON.stringify({
			version: 1,
			id: "223e4567-e89b-42d3-a456-426614174000",
			target: "long_term",
			removedContent: ["x"],
		});
		write(`recovery/${missing}.json`, mismatched);
		expect((await runTool(tools, "memory_restore", { recoveryId: missing })).result.isError).toBe(true);
	});

	test("restore reschedules qmd when entries come back", async () => {
		_setQmdAvailable(true);
		stubQmd();
		await runTool(tools, "memory_write", { target: "long_term", content: "fact" });
		const forgot = await runTool(tools, "memory_forget", { match: "fact" });
		await runTool(tools, "memory_restore", { recoveryId: idOf(forgot.text) });
		expect(fs.readFileSync(path.join(memory.dir, "MEMORY.md"), "utf-8")).toContain("fact");
	});
});

describe("memory_search", () => {
	const collection = (args: readonly string[]) => (args[2] === "--json" ? { stdout: '["pi-memory"]' } : undefined);

	test("explains how to install qmd when it is missing", async () => {
		stubQmd(() => ({ error: new Error("none") }));
		const { text, result } = await runTool(tools, "memory_search", { query: "x" });
		expect(result.isError).toBe(true);
		expect(text).toContain("memory_search requires qmd");
	});

	test("notices qmd installed mid-session and creates the collection", async () => {
		const qmd = stubQmd((args) => (args[2] === "--json" ? { stdout: "[]" } : { stdout: "[]" }));
		const { text } = await runTool(tools, "memory_search", { query: "needle" });
		expect(text).toContain('No results found for "needle" (mode: keyword).');
		expect(qmd.calls.map((c) => c.slice(0, 2).join(" "))).toContain("collection add");
	});

	test("fails when the collection cannot be created", async () => {
		_setQmdAvailable(true);
		stubQmd((args) => (args[1] === "add" ? { error: new Error("denied") } : { stdout: "[]" }));
		const { text, result } = await runTool(tools, "memory_search", { query: "x" });
		expect(result.isError).toBe(true);
		expect(text).toContain("Could not set up qmd pi-memory collection");
	});

	test("formats results with file, score and text, tolerating sparse entries", async () => {
		_setQmdAvailable(true);
		stubQmd(
			(args) =>
				collection(args) ?? {
					stdout: JSON.stringify([{ path: "a.md", score: 0.5, content: "body" }, { score: 0 }, {}]),
				},
		);
		const { text } = await runTool(tools, "memory_search", { query: "x", limit: 2 });
		expect(text).toContain("### Result 1\n**File:** a.md\n**Score:** 0.5\n\nbody");
		expect(text).toContain("### Result 2\n**Score:** 0");
		expect(text).toContain("### Result 3");
	});

	test("starts an embed when semantic search finds nothing and embeddings are missing", async () => {
		_setQmdAvailable(true);
		const qmd = stubQmd((args) => collection(args) ?? { stdout: "[]", stderr: "Documents need embeddings" });
		const { text } = await runTool(tools, "memory_search", { query: "x", mode: "semantic" });
		expect(text).toContain("Embedding has been started in the background");
		expect(qmd.calls.some((c) => c[0] === "embed")).toBe(true);
	});

	test("tells the user to run qmd embed when no embed can start", async () => {
		_setQmdAvailable(true);
		vi.stubEnv("PI_MEMORY_QMD_UPDATE", "manual");
		stubQmd((args) => collection(args) ?? { stdout: "[]", stderr: "need embeddings" });
		const { text } = await runTool(tools, "memory_search", { query: "x", mode: "deep" });
		expect(text).toContain("Run this once, then retry:\n  qmd embed");
	});

	test("keyword search with an embeddings warning just reports no results", async () => {
		_setQmdAvailable(true);
		stubQmd((args) => collection(args) ?? { stdout: "[]", stderr: "need embeddings" });
		const { text, result } = await runTool(tools, "memory_search", { query: "x" });
		expect(text).toBe('No results found for "x" (mode: keyword).');
		expect(result.details.needsEmbed).toBe(true);
	});

	test("reports qmd failures as errors", async () => {
		_setQmdAvailable(true);
		stubQmd((args) => collection(args) ?? { error: new Error("qmd crashed") });
		const { text, result } = await runTool(tools, "memory_search", { query: "x" });
		expect(result.isError).toBe(true);
		expect(text).toBe("memory_search error: qmd crashed");
	});

	test("ensureQmdEmbed is not re-entered while an embed runs", async () => {
		_setQmdAvailable(true);
		stubQmd((args) => collection(args) ?? { stdout: "[]", stderr: "need embeddings" });
		await runTool(tools, "memory_search", { query: "x", mode: "semantic" });
		expect(_getEmbedInFlight()).toBe(false);
	});
});

describe("memory_status", () => {
	const statusText = async () => (await runTool(tools, "memory_status", {})).text;

	test("without qmd it shows the install instructions and the configuration", async () => {
		stubQmd(() => ({ error: new Error("none") }));
		const text = await statusText();
		expect(text).toContain("- qmd available: ✗");
		expect(text).toContain("memory_search requires qmd");
		expect(text).toContain("- PI_MEMORY_DIR: default");
		expect(text).toContain("- PI_MEMORY_EXIT_SUMMARY_MODEL: session model");
	});

	test("with qmd but no collection it points at memory_search", async () => {
		stubQmd(() => ({ stdout: "[]" }));
		const text = await statusText();
		expect(text).toContain("- Collection `pi-memory`: ✗");
		expect(text).toContain("auto-creates it");
	});

	test("reports ready embeddings, and the configured environment", async () => {
		vi.stubEnv("PI_MEMORY_DIR", memory.dir);
		vi.stubEnv("PI_MEMORY_EXIT_SUMMARY", "off");
		vi.stubEnv("PI_MEMORY_EXIT_SUMMARY_MODEL", "x/y");
		vi.stubEnv("PI_MEMORY_EXIT_SUMMARY_REASONING_EFFORT", "off");
		write("daily/2026-01-02.md", "x");
		stubQmd((args) => (args[2] === "--json" ? { stdout: '["pi-memory"]' } : { stdout: "[]" }));
		const text = await statusText();
		expect(text).toContain("- Embeddings (semantic/deep): ✓ ready");
		expect(text).toContain("- Daily logs: 1 (latest 2026-01-02)");
		expect(text).toContain("- PI_MEMORY_DIR: set");
		expect(text).toContain("- PI_MEMORY_EXIT_SUMMARY: disabled");
		expect(text).toContain("- PI_MEMORY_EXIT_SUMMARY_MODEL: x/y");
		expect(text).toContain("- PI_MEMORY_EXIT_SUMMARY_REASONING_EFFORT: off");
	});

	test("missing embeddings start an embed, or ask for one when updates are off", async () => {
		const handler = (args: readonly string[]) =>
			args[2] === "--json" ? { stdout: '["pi-memory"]' } : { stdout: "[]", stderr: "need embeddings" };
		stubQmd(handler);
		const started = await statusText();
		expect(started).toContain("⚠ missing");
		expect(started).toContain("Embedding started in the background");
		vi.stubEnv("PI_MEMORY_QMD_UPDATE", "off");
		const manual = await statusText();
		expect(manual).toContain("Run `qmd embed` once");
	});

	test("an unverifiable probe is reported as unknown with the timeout", async () => {
		stubQmd((args) =>
			args[0] === "collection" ? { stdout: args[2] === "--json" ? '["pi-memory"]' : "" } : { error: new Error("slow") },
		);
		const text = await statusText();
		expect(text).toContain("? unknown");
		expect(text).toContain("probe timeout");
	});
});
