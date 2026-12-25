import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import memory, { _setBaseDir } from "../../src/index.ts";

/** One request's messages, as the model would get them. */
type Sent = { messages: { role: string; sections?: Record<string, string | null> }[] };

test("after a compaction Pi sends one current memory block", async ({ onTestFinished }) => {
	const { dir, remove } = makeOwnedTempDir("memory-one-block-");
	_setBaseDir(dir);
	vi.stubEnv("PI_MEMORY_NO_SEARCH", "1");
	writeFileSync(join(dir, "SCRATCHPAD.md"), "# Scratchpad\n\n- [ ] DONE_ITEM\n- [ ] OPEN_ITEM\n");
	const harness = await createHarness({
		extensionFactories: [memory],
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
});
