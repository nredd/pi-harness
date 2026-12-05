import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeCwd, streamToOutputFile, writeInitialEntry } from "../src/output-file.ts";

describe("encodeCwd", () => {
	it("encodes a POSIX absolute path by stripping the leading slash and replacing separators", () => {
		expect(encodeCwd("/home/user/project")).toBe("home-user-project");
	});

	it("handles a POSIX root path", () => {
		expect(encodeCwd("/")).toBe("");
	});

	it("encodes a Windows drive-letter path by stripping the drive prefix", () => {
		expect(encodeCwd("C:\\Users\\foo\\project")).toBe("Users-foo-project");
	});

	it("handles lowercase Windows drives", () => {
		expect(encodeCwd("c:\\foo")).toBe("foo");
	});

	it("handles a Windows path written with forward slashes", () => {
		expect(encodeCwd("C:/Users/foo/project")).toBe("Users-foo-project");
	});

	it("preserves server and share for UNC paths", () => {
		expect(encodeCwd("\\\\server\\share\\project")).toBe("server-share-project");
	});

	it("handles mixed separators", () => {
		expect(encodeCwd("/home\\user/project")).toBe("home-user-project");
	});

	it("collapses runs of leading dashes after separator replacement", () => {
		expect(encodeCwd("///foo")).toBe("foo");
	});

	it("returns an empty string for an empty cwd", () => {
		expect(encodeCwd("")).toBe("");
	});

	it("leaves a relative-looking path with no leading separator alone", () => {
		expect(encodeCwd("foo/bar")).toBe("foo-bar");
	});
});

/**
 * Minimal AgentSession fake. streamToOutputFile only reads `session.messages`
 * and calls `session.subscribe(cb)`, so we provide just those — plus test-only
 * helpers to mutate state and fire events deterministically.
 */
function makeFakeSession(initialMessages: unknown[] = []) {
	let messages: unknown[] = [...initialMessages];
	let cb: ((event: unknown) => void) | null = null;
	return {
		get messages() {
			return messages;
		},
		subscribe(fn: (event: unknown) => void) {
			cb = fn;
			return () => {
				cb = null;
			};
		},
		push(...msgs: unknown[]) {
			messages.push(...msgs);
		},
		/** Swap the whole array, like pi's compaction (`agent.state.messages = ...`). */
		replaceAll(msgs: unknown[]) {
			messages = msgs;
		},
		fire(event: unknown) {
			cb?.(event);
		},
		isSubscribed() {
			return cb !== null;
		},
	};
}

/** Drain the microtask queue (the compaction re-anchor is deferred one tick). */
const microtask = () => Promise.resolve();

describe("streamToOutputFile", () => {
	let tmp: string;
	let outPath: string;

	beforeEach(({ onTestFinished }) => {
		tmp = makeTestTempDir("stream-out-test-", onTestFinished);
		outPath = join(tmp, "agent.output");
		writeInitialEntry(outPath, "agent-1", "do the thing", "/work");
	});

	afterEach(() => vi.unstubAllEnvs());

	function readEntries(): Record<string, unknown>[] {
		return readFileSync(outPath, "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	}

	it("writes nothing past the initial entry until turn_end fires", () => {
		const session = makeFakeSession([{ role: "user", content: "do the thing" }]);
		streamToOutputFile(session as never, outPath, "agent-1", "/work");

		session.push({ role: "assistant", content: [{ type: "text", text: "ok" }] });
		expect(readEntries()).toHaveLength(1); // only the initial entry

		session.fire({ type: "turn_end" });
		expect(readEntries()).toHaveLength(2);
	});

	it("tags assistant, user, and tool messages with the correct type field", () => {
		const session = makeFakeSession([{ role: "user", content: "go" }]);
		streamToOutputFile(session as never, outPath, "agent-1", "/work");

		session.push(
			{ role: "assistant", content: [{ type: "text", text: "thinking" }] },
			{ role: "user", content: "follow-up" },
			{ role: "tool", content: [{ type: "tool_result", content: "x" }] },
		);
		session.fire({ type: "turn_end" });

		const entries = readEntries();
		expect(entries.map((e) => e.type)).toEqual(["user", "assistant", "user", "toolResult"]);
		expect(entries.every((e) => e.agentId === "agent-1" && e.isSidechain === true)).toBe(true);
		expect(entries.every((e) => e.cwd === "/work")).toBe(true);
	});

	it("records finalized messages across compaction without replaying the projection", () => {
		const session = makeFakeSession();
		const cleanup = streamToOutputFile(session as never, outPath, "agent-1", "/work");
		const user = { role: "user", content: "do the thing" };
		const first = { role: "assistant", content: "before" };
		const second = { role: "assistant", content: "after" };
		session.fire({ type: "message_recorded", entry: { type: "message", message: user } });
		session.fire({ type: "message_recorded", entry: { type: "message", message: first } });
		session.push(user, first);
		session.fire({ type: "compaction_start" });
		session.replaceAll([]);
		session.fire({ type: "compaction_end", result: {} });
		session.fire({ type: "message_recorded", entry: { type: "message", message: second } });
		session.fire({ type: "turn_end" });
		cleanup();
		expect(readEntries().map((entry) => (entry.message as { content: string }).content)).toEqual([
			"do the thing",
			"before",
			"after",
		]);
	});

	it("warns once when cleanup selects the legacy writer in debug mode", () => {
		vi.stubEnv("PI_SUBAGENTS_DEBUG", "1");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const session = makeFakeSession([
				{ role: "user", content: "go" },
				{ role: "assistant", content: "tail" },
			]);
			const cleanup = streamToOutputFile(session as never, outPath, "agent-1", "/work");
			cleanup();
			cleanup();
			expect(readEntries()).toHaveLength(2);
			expect(warn).toHaveBeenCalledTimes(1);
		} finally {
			warn.mockRestore();
		}
	});

	it("skips system messages in legacy mode", () => {
		const session = makeFakeSession([{ role: "user", content: "go" }]);
		const cleanup = streamToOutputFile(session as never, outPath, "agent-1", "/work");
		session.push({ role: "system", content: "loadout" }, { role: "assistant", content: "done" });
		session.fire({ type: "turn_end" });
		cleanup();
		expect(readEntries().map((entry) => entry.type)).toEqual(["user", "assistant"]);
	});

	it("keeps legacy transcript streaming silent on stderr by default", () => {
		vi.stubEnv("PI_SUBAGENTS_DEBUG", "");
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const session = makeFakeSession([{ role: "user", content: "go" }]);
			const cleanup = streamToOutputFile(session as never, outPath, "agent-1", "/work");
			session.push({ role: "assistant", content: "done" });
			session.fire({ type: "turn_end" });
			cleanup();
			expect(readEntries()).toHaveLength(2);
			expect(stderr).not.toHaveBeenCalled();
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
			stderr.mockRestore();
		}
	});

	it("omits custom message records in recorded mode", () => {
		const session = makeFakeSession();
		const cleanup = streamToOutputFile(session as never, outPath, "agent-1", "/work");
		session.fire({ type: "message_recorded", entry: { type: "message", message: { role: "user", content: "go" } } });
		const message = { role: "custom", customType: "notice", content: "finished", display: true };
		session.fire({ type: "message_recorded", message, entry: { type: "custom_message" } });
		session.fire({
			type: "message_recorded",
			entry: { type: "message", message: { role: "assistant", content: "done" } },
		});
		cleanup();
		expect(readEntries().map((entry) => entry.type)).toEqual(["user", "assistant"]);
	});

	it("selects legacy on early compaction and never switches writers", () => {
		vi.stubEnv("PI_SUBAGENTS_DEBUG", "1");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const session = makeFakeSession([{ role: "user", content: "go" }]);
			const cleanup = streamToOutputFile(session as never, outPath, "agent-1", "/work");
			const message = { role: "assistant", content: "first" };
			session.push(message);
			session.fire({ type: "compaction_start" });
			session.fire({ type: "message_recorded", entry: { type: "message", message } });
			session.fire({ type: "turn_end" });
			cleanup();
			expect(readEntries()).toHaveLength(2);
			expect(warn).toHaveBeenCalledTimes(1);
		} finally {
			warn.mockRestore();
		}
	});

	it("stays undecided through a run-start compaction and records the run's messages", () => {
		// pi compacts before it records the resumed run's messages, so compaction_start can arrive first.
		const prior = [
			{ role: "user", content: "go" },
			{ role: "assistant", content: "earlier" },
		];
		const session = makeFakeSession(prior);
		const cleanup = streamToOutputFile(session as never, outPath, "agent-1", "/work", prior.length);
		session.fire({ type: "compaction_start" });
		session.replaceAll([{ role: "user", content: "summary" }]);
		session.fire({ type: "compaction_end", result: {} });
		const resumed = { role: "user", content: "resume" };
		const retried = { role: "assistant", content: "retried" };
		session.fire({ type: "message_recorded", entry: { type: "message", message: resumed } });
		session.fire({ type: "message_recorded", entry: { type: "message", message: retried } });
		session.fire({ type: "turn_end" });
		cleanup();
		expect(readEntries().map((entry) => (entry.message as { content: string }).content)).toEqual([
			"do the thing",
			"resume",
			"retried",
		]);
	});

	it("re-anchors the legacy cursor after a run-start compaction when no record event arrives", async () => {
		const prior = [
			{ role: "user", content: "go" },
			{ role: "assistant", content: "earlier" },
		];
		const session = makeFakeSession(prior);
		const cleanup = streamToOutputFile(session as never, outPath, "agent-1", "/work", prior.length);
		session.fire({ type: "compaction_start" });
		session.replaceAll([{ role: "user", content: "summary" }]);
		session.fire({ type: "compaction_end", result: {} });
		await microtask();
		session.push({ role: "assistant", content: "after" });
		session.fire({ type: "turn_end" });
		cleanup();
		expect(readEntries().map((entry) => (entry.message as { content: string }).content)).toEqual([
			"do the thing",
			"after",
		]);
	});

	it("never re-emits messages already flushed on a previous turn_end", () => {
		const session = makeFakeSession([{ role: "user", content: "go" }]);
		streamToOutputFile(session as never, outPath, "agent-1", "/work");

		session.push({ role: "assistant", content: [{ type: "text", text: "one" }] });
		session.fire({ type: "turn_end" });

		session.push({ role: "assistant", content: [{ type: "text", text: "two" }] });
		session.fire({ type: "turn_end" });

		// Fire a redundant turn_end with no new messages — must not duplicate
		session.fire({ type: "turn_end" });

		expect(readEntries()).toHaveLength(3);
	});

	it("ignores session events other than turn_end", () => {
		const session = makeFakeSession([{ role: "user", content: "go" }]);
		streamToOutputFile(session as never, outPath, "agent-1", "/work");

		session.push({ role: "assistant", content: [{ type: "text", text: "x" }] });
		session.fire({ type: "message_start" });
		session.fire({ type: "tool_call" });
		session.fire({ type: "message_end" });

		expect(readEntries()).toHaveLength(1);
	});

	// ---- Compaction (#145): pi replaces session.messages with a shorter,
	// summarized array; streaming must survive it. Event sequences below mirror
	// pi's real order of operations (verified against agent-session 0.80.6).

	it("resumes streaming after compaction shrinks the message array (#145)", async () => {
		const session = makeFakeSession([{ role: "user", content: "go" }]);
		streamToOutputFile(session as never, outPath, "agent-1", "/work");

		session.push(
			{ role: "assistant", content: [{ type: "text", text: "one" }] },
			{ role: "user", content: "q2" },
			{ role: "assistant", content: [{ type: "text", text: "two" }] },
		);
		session.fire({ type: "turn_end" }); // 4 messages flushed

		// Compaction: summary + kept tail, much shorter than what was written.
		session.fire({ type: "compaction_start", reason: "manual" });
		session.replaceAll([
			{ role: "user", content: "summary of earlier turns" },
			{ role: "assistant", content: [{ type: "text", text: "two" }] },
		]);
		session.fire({ type: "compaction_end", reason: "manual", aborted: false, result: { summary: "s" } });
		await microtask();

		session.push({ role: "assistant", content: [{ type: "text", text: "AFTER" }] });
		session.fire({ type: "turn_end" });

		const entries = readEntries();
		// initial + one + q2 + two + AFTER — the kept tail is NOT re-written.
		expect(entries).toHaveLength(5);
		expect(JSON.stringify(entries.at(-1))).toContain("AFTER");
	});

	it("flushes the not-yet-written tail before compaction discards it (#145)", () => {
		const session = makeFakeSession([{ role: "user", content: "go" }]);
		streamToOutputFile(session as never, outPath, "agent-1", "/work");

		// A message lands with no turn_end yet (e.g. overflow mid-turn)...
		session.push({ role: "assistant", content: [{ type: "text", text: "tail-before-compact" }] });
		expect(readEntries()).toHaveLength(1);

		// ...then compaction starts: the tail must reach the file before the array is replaced.
		session.fire({ type: "compaction_start", reason: "overflow" });
		expect(JSON.stringify(readEntries().at(-1))).toContain("tail-before-compact");
	});

	it("re-anchors after the overflow-retry trim, not at compaction_end (#145)", async () => {
		const session = makeFakeSession([{ role: "user", content: "go" }]);
		streamToOutputFile(session as never, outPath, "agent-1", "/work");

		session.push({ role: "assistant", content: [{ type: "text", text: "big" }] });
		session.fire({ type: "turn_end" });

		// pi's overflow-retry order: compaction_end fires, THEN the trailing error
		// assistant message is sliced off. A synchronous anchor would sit one past
		// the trimmed array and skip the first post-compaction message.
		session.fire({ type: "compaction_start", reason: "overflow" });
		session.replaceAll([
			{ role: "user", content: "summary" },
			{ role: "assistant", content: [{ type: "text", text: "err" }], stopReason: "error" },
		]);
		session.fire({
			type: "compaction_end",
			reason: "overflow",
			aborted: false,
			result: { summary: "s" },
			willRetry: true,
		});
		session.replaceAll([{ role: "user", content: "summary" }]); // the post-emit trim
		await microtask();

		session.push({ role: "assistant", content: [{ type: "text", text: "RETRY-ANSWER" }] });
		session.fire({ type: "turn_end" });

		expect(JSON.stringify(readEntries().at(-1))).toContain("RETRY-ANSWER");
	});

	it("does not re-anchor on aborted or failed compaction (#145)", async () => {
		const session = makeFakeSession([{ role: "user", content: "go" }]);
		streamToOutputFile(session as never, outPath, "agent-1", "/work");

		session.fire({ type: "compaction_start", reason: "manual" });
		// Aborted/failed: session.messages is left untouched by pi.
		session.fire({ type: "compaction_end", reason: "manual", aborted: true, result: undefined });
		session.fire({ type: "compaction_end", reason: "manual", aborted: false, result: undefined, errorMessage: "boom" });
		await microtask();

		session.push({ role: "assistant", content: [{ type: "text", text: "still-streaming" }] });
		session.fire({ type: "turn_end" });

		const entries = readEntries();
		expect(entries).toHaveLength(2); // nothing skipped, nothing duplicated
		expect(JSON.stringify(entries.at(-1))).toContain("still-streaming");
	});

	it("cleanup() does a final flush and detaches the subscription", () => {
		const session = makeFakeSession([{ role: "user", content: "go" }]);
		const cleanup = streamToOutputFile(session as never, outPath, "agent-1", "/work");

		// Trailing message arrives with no turn_end before shutdown
		session.push({ role: "assistant", content: [{ type: "text", text: "tail" }] });
		expect(readEntries()).toHaveLength(1);

		cleanup();
		expect(readEntries()).toHaveLength(2);
		expect(session.isSubscribed()).toBe(false);

		// Post-cleanup messages must not be written, even if events would otherwise fire
		session.push({ role: "assistant", content: [{ type: "text", text: "ghost" }] });
		session.fire({ type: "turn_end" });
		expect(readEntries()).toHaveLength(2);
	});

	// A background resume reuses the agent's existing transcript and its existing
	// session, which already holds every prior turn. Anchoring at the default 1
	// would re-emit that whole history into the file behind the new run's turns.
	it("starts at the given index so a resume appends only its own turns", () => {
		const prior = [
			{ role: "user", content: "do the thing" },
			{ role: "assistant", content: [{ type: "text", text: "first answer" }] },
			{ role: "user", content: "and again" },
			{ role: "assistant", content: [{ type: "text", text: "second answer" }] },
		];
		const session = makeFakeSession(prior);
		streamToOutputFile(session as never, outPath, "agent-1", "/work", session.messages.length);

		// The resumed prompt lands as an ordinary user message at the anchor index.
		session.push({ role: "user", content: "keep going" });
		session.push({ role: "assistant", content: [{ type: "text", text: "third answer" }] });
		session.fire({ type: "turn_end" });

		const entries = readEntries();
		// Initial entry from beforeEach + exactly the two new messages — none of the
		// four the session was already carrying.
		expect(entries).toHaveLength(3);
		const body = JSON.stringify(entries);
		expect(body).toContain("keep going");
		expect(body).toContain("third answer");
		expect(body).not.toContain("first answer");
		expect(body).not.toContain("second answer");
	});
});
