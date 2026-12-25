import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, type TestContext, test, vi } from "vitest";
import memory, { _setBaseDir } from "../../src/index.ts";

/** One request's messages, as the model would get them. */
type Sent = { messages: { role: string; sections?: Record<string, string | null> }[] };

const scratchpad = (dir: string, ...items: string[]) =>
	writeFileSync(join(dir, "SCRATCHPAD.md"), `# Scratchpad\n\n${items.map((item) => `- ${item}\n`).join("")}`);
const write = (name: string, args: Record<string, string>) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const blocksIn = (request: Sent) =>
	request.messages.flatMap(({ sections }) => (sections?.memory === undefined ? [] : [sections.memory]));

/** A session with an open item and one about to be done, and the requests it sends. */
async function open({ onTestFinished }: TestContext, ...extensions: ExtensionFactory[]) {
	const { dir, remove } = makeOwnedTempDir("memory-one-block-");
	_setBaseDir(dir);
	vi.stubEnv("PI_MEMORY_NO_SEARCH", "1");
	scratchpad(dir, "[ ] DONE_ITEM", "[ ] OPEN_ITEM");
	const harness = await createHarness({
		extensionFactories: [memory, ...extensions],
		settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
	});
	onTestFinished(() => {
		harness.cleanup();
		vi.unstubAllEnvs();
		remove();
	});
	const sent: Sent[] = [];
	const answers = Array.from({ length: 8 }, () => (context: unknown) => {
		sent.push(structuredClone(context) as Sent);
		return fauxAssistantMessage("answer");
	});
	harness.setResponses(answers);
	await harness.session.bindExtensions({});
	/** Prompt, and return the last request that sent. */
	const prompt = async (text: string) => {
		await harness.session.prompt(text);
		return sent.at(-1) as Sent;
	};
	return { dir, harness, sent, answers, prompt };
}

/** Compacts at the end of the next turn once armed, as an extension can. Pi reports no such compaction. */
function silentCompaction() {
	let armed = false;
	const extension: ExtensionFactory = (pi) => {
		pi.on("turn_end", (_event, ctx) => {
			if (!armed) return undefined;
			armed = false;
			const firstKeptEntryId = ctx.sessionManager.getBranch().at(-1)?.id ?? "";
			return { entries: [{ type: "compaction", summary: "summary", firstKeptEntryId }] };
		});
	};
	const arm = () => {
		armed = true;
	};
	return { extension, arm, done: () => !armed };
}

test("a compaction that is cancelled changes nothing in the prompt", async (context) => {
	const { dir, harness, prompt } = await open(context, (pi) => {
		pi.on("session_before_compact", () => ({ cancel: true }));
	});
	const { messages } = await prompt("first");
	scratchpad(dir, "[x] DONE_ITEM", "[ ] OPEN_ITEM");
	await expect(harness.session.compact()).rejects.toThrow("Compaction cancelled");
	const request = await prompt("second");

	expect(request.messages.slice(0, messages.length)).toEqual(messages);
	expect(blocksIn(request)).toHaveLength(1);
});

test.for(["a reload", "a reload after a compaction", "a long-term write in refresh mode"])(
	"%s adds a changed block after the history, until the next compaction",
	async (change, context) => {
		if (change.endsWith("refresh mode")) vi.stubEnv("PI_MEMORY_SNAPSHOT", "refresh");
		const { dir, harness, answers, prompt } = await open(context);
		let before = await prompt("first");
		if (change.endsWith("after a compaction")) {
			scratchpad(dir, "[x] DONE_ITEM", "[ ] OPEN_ITEM");
			await harness.session.compact();
			before = await prompt("second");
		}
		if (change.startsWith("a reload")) {
			scratchpad(dir, "[ ] OPEN_ITEM", "[ ] NEW_ITEM");
			await harness.session.reload();
		} else {
			harness.setResponses([write("memory_write", { target: "long_term", content: "NEW_ITEM" }), ...answers]);
			before = await prompt("write");
		}
		const request = await prompt("next");

		expect(request.messages.slice(0, before.messages.length)).toEqual(before.messages);
		const blocks = blocksIn(request);
		expect(blocks).toHaveLength(2);
		expect(blocks[0]).not.toContain("NEW_ITEM");
		expect(blocks[1]).toContain("NEW_ITEM");

		await harness.session.compact();
		const after = blocksIn(await prompt("last"));
		expect(after).toHaveLength(1);
		expect(after[0]).toContain("NEW_ITEM");
	},
);

test.for(["a deletion", "a changed block"])(
	"a compaction without an event right after %s leaves the current block",
	async (change, context) => {
		const compaction = silentCompaction();
		const { dir, harness, answers, prompt } = await open(context, compaction.extension);
		writeFileSync(join(dir, "MEMORY.md"), "FORGOTTEN\n");
		await harness.session.reload();
		await prompt("first");
		await harness.session.compact();
		if (change === "a deletion") {
			harness.setResponses([write("memory_forget", { match: "FORGOTTEN" }), ...answers]);
			compaction.arm();
		} else {
			writeFileSync(join(dir, "MEMORY.md"), "NEW_FACT\n");
			await harness.session.reload();
			compaction.arm();
			await prompt("second");
		}
		const request = await prompt("last");

		expect(compaction.done()).toBe(true);
		const blocks = blocksIn(request);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).not.toContain("FORGOTTEN");
		expect(blocks[0]?.includes("NEW_FACT")).toBe(change === "a changed block");
	},
);

test("a block that is back to the one from before a compaction reaches the model", async (context) => {
	const compaction = silentCompaction();
	const { dir, harness, answers, prompt } = await open(context, compaction.extension);
	const first = blocksIn(await prompt("first"));
	harness.setResponses([write("memory_read", { target: "long_term" }), ...answers]);
	compaction.arm();
	scratchpad(dir, "[ ] NEW_ITEM");
	expect(blocksIn(await prompt("second"))).toEqual([expect.stringContaining("NEW_ITEM")]);

	// Pi compares it with the last block it recorded, which is this one.
	scratchpad(dir, "[ ] DONE_ITEM", "[ ] OPEN_ITEM");
	await harness.session.reload();
	expect(blocksIn(await prompt("third"))).toEqual(first);
});

test("a deletion leaves one block, also on the next run and when a `context` handler changed the messages", async (context) => {
	let edits = false;
	const { dir, harness, answers, prompt } = await open(context, (pi) => {
		// Pi folds all system messages into the first one then.
		pi.on("context", ({ messages }) => (edits ? { messages: messages.map((message) => ({ ...message })) } : undefined));
	});
	writeFileSync(join(dir, "MEMORY.md"), "FORGOTTEN\n");
	await harness.session.reload();
	await prompt("first");
	harness.setResponses([write("memory_forget", { match: "FORGOTTEN" }), ...answers]);
	const [kept, ...others] = blocksIn(await prompt("forget"));
	expect(others).toEqual([]);
	expect(kept).not.toContain("FORGOTTEN");
	expect(blocksIn(await prompt("next"))).toEqual([kept]);
	edits = true;
	expect(blocksIn(await prompt("edited"))).toEqual([kept]);

	scratchpad(dir, "[ ] OPEN_ITEM", "[ ] NEW_ITEM");
	await harness.session.reload();
	expect(blocksIn(await prompt("changed"))).toEqual([expect.stringContaining("NEW_ITEM")]);
	edits = false;
	expect(blocksIn(await prompt("last"))).toEqual([kept, expect.stringContaining("NEW_ITEM")]);
});

test("after a compaction Pi sends one current memory block", async (context) => {
	const { dir, harness, sent, prompt } = await open(context);
	await prompt("first");
	await prompt("second");
	scratchpad(dir, "[x] DONE_ITEM", "[ ] OPEN_ITEM");
	await harness.session.compact();
	await expect(harness.session.compact()).rejects.toThrow("Already compacted");
	const request = await prompt("third");

	const blocks = blocksIn(request);
	expect(blocks).toHaveLength(1);
	expect(blocks[0]).toBe(request.messages[0]?.sections?.memory);
	expect(blocks[0]).toContain("OPEN_ITEM");
	expect(JSON.stringify(request)).not.toContain("DONE_ITEM");

	// Until the next compaction the leading system message keeps its bytes, whatever
	// another session in the process does and whatever is written.
	const head = JSON.stringify(request.messages[0]);
	// Changed before the child starts, so its own snapshot differs from this session's.
	scratchpad(dir, "[ ] OPEN_ITEM", "[ ] NEW_ITEM");
	const child = await createHarness({ extensionFactories: [memory] });
	child.setResponses([
		write("scratchpad", { action: "add", text: "CHILD_ITEM" }),
		write("memory_write", { target: "daily", content: "CHILD_LOG" }),
		write("memory_write", { target: "long_term", content: "CHILD_FACT" }),
		fauxAssistantMessage("done"),
	]);
	await child.session.bindExtensions({});
	await child.session.prompt("write");
	await child.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	child.cleanup();
	expect(readFileSync(join(dir, "MEMORY.md"), "utf-8")).toContain("CHILD_FACT");
	expect(readFileSync(join(dir, "SCRATCHPAD.md"), "utf-8")).toContain("CHILD_ITEM");
	const from = sent.length;
	await prompt("fourth");
	await prompt("fifth");

	expect(sent.length).toBeGreaterThan(from);
	for (const later of sent.slice(from)) expect(JSON.stringify(later.messages[0])).toBe(head);
});
