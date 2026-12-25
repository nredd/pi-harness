import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, type TestContext, test, vi } from "vitest";
import memory, { _setBaseDir } from "../../src/index.ts";

/** One request's messages, as the model would get them. */
type Sent = { messages: { role: string; sections?: Record<string, string | null> }[] };

/** A session with an open item and one about to be done, and the requests it sends. */
async function open({ onTestFinished }: TestContext, ...extensions: ExtensionFactory[]) {
	const { dir, remove } = makeOwnedTempDir("memory-one-block-");
	_setBaseDir(dir);
	vi.stubEnv("PI_MEMORY_NO_SEARCH", "1");
	writeFileSync(join(dir, "SCRATCHPAD.md"), "# Scratchpad\n\n- [ ] DONE_ITEM\n- [ ] OPEN_ITEM\n");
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
	const answer = (context: unknown) => {
		sent.push(structuredClone(context) as Sent);
		return fauxAssistantMessage("answer");
	};
	harness.setResponses(Array.from({ length: 8 }, () => answer));
	await harness.session.bindExtensions({});
	return { dir, harness, sent };
}

test("a compaction that is cancelled leaves the prompt as it was", async (context) => {
	const { dir, harness, sent } = await open(context, (pi) => {
		pi.on("session_before_compact", () => ({ cancel: true }));
	});
	await harness.session.prompt("first");
	await harness.session.prompt("second");
	const [head] = sent.at(-1)?.messages ?? [];
	writeFileSync(join(dir, "SCRATCHPAD.md"), "# Scratchpad\n\n- [x] DONE_ITEM\n- [ ] OPEN_ITEM\n");
	await expect(harness.session.compact()).rejects.toThrow("Compaction cancelled");
	await harness.session.prompt("third");

	expect(sent).toHaveLength(3);
	expect(sent.at(-1)?.messages[0]).toEqual(head);
});

test("after a compaction Pi sends one current memory block", async (context) => {
	const { dir, harness, sent } = await open(context);
	await harness.session.prompt("first");
	await harness.session.prompt("second");
	writeFileSync(join(dir, "SCRATCHPAD.md"), "# Scratchpad\n\n- [x] DONE_ITEM\n- [ ] OPEN_ITEM\n");
	await harness.session.compact();
	const before = sent.length;
	await harness.session.prompt("third");

	const request = sent.at(-1);
	expect(sent.length).toBeGreaterThan(before);
	const blocks = request?.messages.filter((message) => message.sections?.memory !== undefined) ?? [];
	expect(blocks).toHaveLength(1);
	expect(blocks[0]).toBe(request?.messages[0]);
	expect(blocks[0]?.sections?.memory).toContain("OPEN_ITEM");
	expect(JSON.stringify(request)).not.toContain("DONE_ITEM");

	// Until the next compaction the leading system message keeps its bytes, whatever
	// another session in the process does and whatever is written.
	const head = JSON.stringify(request?.messages[0]);
	// Changed before the child starts, so its own snapshot differs from this session's.
	writeFileSync(join(dir, "SCRATCHPAD.md"), "# Scratchpad\n\n- [ ] OPEN_ITEM\n- [ ] NEW_ITEM\n");
	const child = await createHarness({ extensionFactories: [memory] });
	const write = (name: string, args: Record<string, string>) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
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
	await harness.session.prompt("fourth");
	await harness.session.prompt("fifth");

	expect(sent.length).toBeGreaterThan(from);
	for (const later of sent.slice(from)) expect(JSON.stringify(later.messages[0])).toBe(head);
});
