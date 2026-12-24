import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "typebox";
import { describe, expect, test, vi } from "vitest";
import registerMemory, { _clearUpdateTimer, _resetBaseDir, _setBaseDir } from "../../src/index.ts";

const PER_TURN_MARKER = "[Memory notes for this request.";

function crc32(bytes: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit += 1) {
			crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length, 0);
	const typeBuf = Buffer.from(type, "ascii");
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
	return Buffer.concat([length, typeBuf, data, crcBuf]);
}

function makeSolidPngBase64(width: number, height: number): string {
	const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // RGB
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;

	const rowBytes = 1 + width * 3;
	const raw = Buffer.alloc(rowBytes * height);
	const compressed = deflateSync(raw);
	const png = Buffer.concat([
		signature,
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", compressed),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
	return png.toString("base64");
}

// Pi resizes a prompt image wider than 2000px and appends a hint to the prompt, which is all these tests need.
// Keep it one pixel high: resizing 2400x2400 took about 1 s of CPU per test and timed out on a busy machine.
const OVERSIZED_PNG = makeSolidPngBase64(2001, 1);

type RecordedMessage = { role: string; customType?: string; content?: unknown };

function messageText(message: RecordedMessage | undefined): string {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter(
			(block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string",
		)
		.map((block) => block.text)
		.join("");
}

function isPerTurnMemoryMessage(message: RecordedMessage | undefined): boolean {
	return message?.role === "user" && messageText(message).includes(PER_TURN_MARKER);
}

async function setupPerTurnHost(
	onTestFinished: (fn: () => void | Promise<void>) => void,
	options?: { beforeMemoryFactories?: Array<(pi: ExtensionAPI) => void> },
) {
	const temp = makeOwnedTempDir("memory-anchor-");
	_setBaseDir(temp.dir);
	vi.stubEnv("PI_MEMORY_NO_SEARCH", "1");
	vi.stubEnv("PI_MEMORY_SNAPSHOT", "per-turn");
	writeFileSync(join(temp.dir, "MEMORY.md"), "ALPHA_SENTINEL_NOTE: remember the alpha deployment checklist.", "utf-8");

	const seenRequests: RecordedMessage[][] = [];
	const recorder = (pi: ExtensionAPI) => {
		pi.on("context", (event) => {
			seenRequests.push(
				event.messages.map((m) => ({
					role: m.role,
					customType: m.role === "custom" ? m.customType : undefined,
					content: "content" in m ? m.content : undefined,
				})),
			);
			return undefined;
		});
	};

	const harness = await createHarness({
		cwd: temp.dir,
		sessionManager: SessionManager.inMemory(temp.dir),
		models: [{ id: "faux-mem-anchor", input: ["text", "image"] }],
		extensionFactories: [...(options?.beforeMemoryFactories ?? []), registerMemory, recorder],
	});

	onTestFinished(async () => {
		await harness.cleanup();
		vi.unstubAllEnvs();
		_clearUpdateTimer();
		_resetBaseDir();
		temp.remove();
	});

	return { harness, seenRequests };
}

describe("memory per-turn block trigger anchoring (real host)", () => {
	test("anchors directly before a prompt with an image attachment that receives a post-before_agent_start hint", async ({
		onTestFinished,
	}) => {
		const { harness, seenRequests } = await setupPerTurnHost(onTestFinished);
		harness.setResponses([fauxAssistantMessage("described")]);

		await harness.session.prompt("check alpha", {
			images: [{ type: "image", data: OVERSIZED_PNG, mimeType: "image/png" }],
		});

		expect(seenRequests).toHaveLength(1);
		const messages = seenRequests[0] ?? [];
		expect(messages).toHaveLength(2);
		expect(isPerTurnMemoryMessage(messages[0])).toBe(true);
		expect(messageText(messages[0])).toContain("ALPHA_SENTINEL_NOTE");
		expect(messages[1]?.role).toBe("user");
		expect(messageText(messages[1])).toContain("check alpha");
		expect(messageText(messages[1])).not.toBe("check alpha");
	});

	test("anchors before the current trigger rather than an identical earlier prompt in the session", async ({
		onTestFinished,
	}) => {
		const { harness, seenRequests } = await setupPerTurnHost(onTestFinished);
		harness.setResponses([fauxAssistantMessage("turn 1 done"), fauxAssistantMessage("turn 2 done")]);

		await harness.session.prompt("check alpha");
		await harness.session.prompt("check alpha", {
			images: [{ type: "image", data: OVERSIZED_PNG, mimeType: "image/png" }],
		});

		expect(seenRequests).toHaveLength(2);
		const turn2 = seenRequests[1] ?? [];
		const memoryIndices = turn2.flatMap((m, i) => (isPerTurnMemoryMessage(m) ? [i] : []));
		expect(memoryIndices).toEqual([2]);
		expect(turn2.map((m) => m.role)).toEqual(["user", "assistant", "user", "user"]);
		expect(messageText(turn2[0])).toBe("check alpha");
		expect(isPerTurnMemoryMessage(turn2[2])).toBe(true);
		expect(messageText(turn2[3])).toContain("check alpha");
		expect(messageText(turn2[3])).not.toBe("check alpha");
	});

	test("keeps the block anchored before the run trigger when a steer message arrives during a tool loop", async ({
		onTestFinished,
	}) => {
		let steerFn: ((text: string) => Promise<void>) | null = null;
		const { harness, seenRequests } = await setupPerTurnHost(onTestFinished, {
			beforeMemoryFactories: [
				(pi) => {
					pi.registerTool({
						name: "steer_trigger_tool",
						label: "Steer Trigger Tool",
						description: "Queues a steer message during execution",
						parameters: Type.Object({}),
						async execute() {
							await steerFn?.("check alpha");
							return { content: [{ type: "text", text: "tool-ok" }], details: {} };
						},
					});
				},
			],
		});
		steerFn = async (text) => {
			await harness.session.steer(text);
		};
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("steer_trigger_tool", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("after steer"),
		]);

		await harness.session.prompt("check alpha");

		expect(seenRequests).toHaveLength(2);
		const req1 = seenRequests[0] ?? [];
		expect(req1).toHaveLength(2);
		expect(isPerTurnMemoryMessage(req1[0])).toBe(true);
		expect(req1[1]?.role).toBe("user");
		expect(messageText(req1[1])).toBe("check alpha");

		const req2 = seenRequests[1] ?? [];
		const memoryIndices = req2.flatMap((m, i) => (isPerTurnMemoryMessage(m) ? [i] : []));
		expect(memoryIndices).toEqual([0]);
		expect(req2.map((m) => m.role)).toEqual(["user", "user", "assistant", "toolResult", "user"]);
		expect(isPerTurnMemoryMessage(req2[0])).toBe(true);
		expect(messageText(req2[1])).toBe("check alpha");
		expect(messageText(req2[4])).toBe("check alpha");
	});

	test("anchors before a custom message that starts a new run", async ({ onTestFinished }) => {
		const { harness, seenRequests } = await setupPerTurnHost(onTestFinished);
		let now = Date.now();
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now++);
		onTestFinished(() => clock.mockRestore());
		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.sendCustomMessage(
			{ customType: "custom-trigger", content: "check alpha", display: false },
			{ triggerTurn: true },
		);
		const messages = seenRequests[0] ?? [];
		expect(messages).toHaveLength(2);
		expect(isPerTurnMemoryMessage(messages[0])).toBe(true);
		expect(messages[1]?.customType).toBe("custom-trigger");
		expect(JSON.stringify(harness.session.sessionManager.getEntries())).not.toContain(PER_TURN_MARKER);
	});

	test("anchors before the latest repeated custom trigger when an earlier hook rewrites only that one", async ({
		onTestFinished,
	}) => {
		const { harness, seenRequests } = await setupPerTurnHost(onTestFinished, {
			beforeMemoryFactories: [
				(pi) => {
					pi.on("context", (event) => {
						if (event.messages.length < 2) return undefined;
						const last = event.messages.at(-1);
						if (last?.role !== "custom") return undefined;
						return { messages: [...event.messages.slice(0, -1), { ...last, content: "rewritten trigger" }] };
					});
				},
			],
		});
		let now = Date.now();
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now++);
		onTestFinished(() => clock.mockRestore());
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		for (let turn = 0; turn < 2; turn += 1) {
			await harness.session.sendCustomMessage(
				{ customType: "custom-trigger", content: "check alpha", display: false },
				{ triggerTurn: true },
			);
		}
		const turn2 = seenRequests[1] ?? [];
		expect(turn2.map((m) => m.role)).toEqual(["custom", "assistant", "user", "custom"]);
		expect(isPerTurnMemoryMessage(turn2[2])).toBe(true);
		expect(messageText(turn2[3])).toBe("rewritten trigger");
		expect(messageText(turn2[0])).toBe("check alpha");
	});

	test("anchors before the current custom trigger when an earlier hook prepends messages ahead of an older matching custom turn", async ({
		onTestFinished,
	}) => {
		const { harness, seenRequests } = await setupPerTurnHost(onTestFinished, {
			beforeMemoryFactories: [
				(pi) => {
					pi.on("context", (event) => {
						const now = Date.now();
						const prefix = [0, 1].map((n) => ({
							role: "user" as const,
							content: `prepended ${n}`,
							timestamp: now + n,
						}));
						return { messages: [...prefix, ...event.messages] };
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.sendCustomMessage(
			{ customType: "custom-trigger", content: "old alpha", display: false },
			{ triggerTurn: true },
		);
		await harness.session.sendCustomMessage(
			{ customType: "custom-trigger", content: "check alpha", display: false },
			{ triggerTurn: true },
		);
		const turn2 = seenRequests[1] ?? [];
		expect(turn2.map((m) => m.role)).toEqual(["user", "user", "custom", "assistant", "user", "custom"]);
		expect(isPerTurnMemoryMessage(turn2[4])).toBe(true);
		expect(messageText(turn2[5])).toBe("check alpha");
		expect(turn2.flatMap((m, i) => (isPerTurnMemoryMessage(m) ? [i] : []))).toEqual([4]);
	});

	test("anchors before the trigger, not its same-millisecond twin, when predecessor and trigger share role, type and timestamp", async ({
		onTestFinished,
	}) => {
		const { harness, seenRequests } = await setupPerTurnHost(onTestFinished, {
			beforeMemoryFactories: [
				(pi) => {
					pi.on("context", (event) => {
						const prefix = [{ role: "user" as const, content: "prepended", timestamp: 1 }];
						const messages = [...prefix, ...event.messages];
						const last = messages.at(-1);
						if (last?.role !== "custom") return { messages };
						// Latest-only rewrite plus a trailing same-type message from a hook.
						return {
							messages: [
								...messages.slice(0, -1),
								{ ...last, content: "rewritten trigger" },
								{ ...last, content: "trailer" },
							],
						};
					});
				},
			],
		});
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		onTestFinished(() => clock.mockRestore());
		harness.setResponses([fauxAssistantMessage("one")]);
		await harness.session.sendCustomMessage({ customType: "custom-trigger", content: "check alpha", display: false });
		await harness.session.sendCustomMessage(
			{ customType: "custom-trigger", content: "check alpha", display: false },
			{ triggerTurn: true },
		);
		const turn = seenRequests[0] ?? [];
		expect(turn.map((m) => m.role)).toEqual(["user", "custom", "user", "custom", "custom"]);
		expect(isPerTurnMemoryMessage(turn[2])).toBe(true);
		expect(messageText(turn[3])).toBe("rewritten trigger");
		expect(turn.flatMap((m, i) => (isPerTurnMemoryMessage(m) ? [i] : []))).toEqual([2]);
	});

	test("anchors after two identical retained custom messages", async ({ onTestFinished }) => {
		const { harness, seenRequests } = await setupPerTurnHost(onTestFinished);
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
		onTestFinished(() => clock.mockRestore());
		harness.setResponses([fauxAssistantMessage("done")]);
		for (let i = 0; i < 2; i += 1) {
			await harness.session.sendCustomMessage({ customType: "custom-trigger", content: "check alpha", display: false });
		}
		await harness.session.sendCustomMessage(
			{ customType: "custom-trigger", content: "check alpha", display: false },
			{ triggerTurn: true },
		);
		const messages = seenRequests[0] ?? [];
		expect(messages.map((m) => m.role)).toEqual(["custom", "custom", "user", "custom"]);
		expect(isPerTurnMemoryMessage(messages[2])).toBe(true);
		expect(messageText(messages[3])).toBe("check alpha");
	});

	test("preserves trailing Todo-style reminder placement while anchoring directly before the trigger", async ({
		onTestFinished,
	}) => {
		const { harness, seenRequests } = await setupPerTurnHost(onTestFinished, {
			beforeMemoryFactories: [
				(pi) => {
					pi.on("context", (event) => ({
						messages: [
							...event.messages,
							{
								role: "custom",
								customType: "todo-reminder",
								content: "Keep working through the checklist.",
								display: false,
								timestamp: Date.now(),
							},
						],
					}));
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("done with reminder")]);

		await harness.session.prompt("check alpha", {
			images: [{ type: "image", data: OVERSIZED_PNG, mimeType: "image/png" }],
		});

		expect(seenRequests).toHaveLength(1);
		const messages = seenRequests[0] ?? [];
		expect(messages).toHaveLength(3);
		expect(isPerTurnMemoryMessage(messages[0])).toBe(true);
		expect(messages[1]?.role).toBe("user");
		expect(messageText(messages[1])).toContain("check alpha");
		expect(messages[2]?.role).toBe("custom");
		expect(messages[2]?.customType).toBe("todo-reminder");
	});
});
