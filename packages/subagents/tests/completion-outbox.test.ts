import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@earendil-works/pi-coding-agent/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompletionOutbox, NOTIFICATION_HOLD_MS, type OutboxItem } from "../src/completion-outbox.ts";
import type { NotificationDetails } from "../src/types.ts";

function details(id: string, others?: NotificationDetails[]): NotificationDetails {
	return {
		id,
		description: `task ${id}`,
		status: "completed",
		toolUses: 0,
		turnCount: 1,
		totalTokens: 0,
		durationMs: 1,
		resultPreview: "",
		...(others ? { others } : {}),
	};
}

const message = (id: string) => ({ content: `<done ${id}>`, details: details(id) });
const item = (id: string): OutboxItem => ({ ids: [id], build: () => message(id) });
const groupBuilder = () => vi.fn((ids: readonly string[]) => ({ content: ids.join(","), details: details(ids[0]!) }));

it("does not keep a process alive indefinitely while a parent remains busy", () => {
	const modulePath = new URL("../src/completion-outbox.ts", import.meta.url).href;
	const source = `import { CompletionOutbox } from ${JSON.stringify(modulePath)};
		new CompletionOutbox(() => {}, () => true).add({ ids: ["a"], build() { throw new Error("unexpected drain"); } });`;
	const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
		cwd: fileURLToPath(new URL("..", import.meta.url)),
		encoding: "utf8",
		timeout: 3000,
	});
	expect(result.error).toBeUndefined();
	expect(result.status, result.stderr).toBe(0);
});

it("keeps the process alive to deliver after the run ends following a busy recheck", () => {
	const modulePath = new URL("../src/completion-outbox.ts", import.meta.url).href;
	const source = `import { CompletionOutbox } from ${JSON.stringify(modulePath)};
		let running = true;
		const box = new CompletionOutbox(() => console.log("sent"), () => running);
		box.add({ ids: ["a"], build: () => ({ content: "x", details: { id: "a" } }) });
		setTimeout(() => { running = false; box.onAgentEnd(); }, 250);`;
	const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
		cwd: fileURLToPath(new URL("..", import.meta.url)),
		encoding: "utf8",
		timeout: 3000,
	});
	expect(result.error).toBeUndefined();
	expect(result.stdout.trim()).toBe("sent");
});

describe("CompletionOutbox", () => {
	let running: boolean;
	let send: ReturnType<typeof vi.fn<ConstructorParameters<typeof CompletionOutbox>[0]>>;
	let outbox: CompletionOutbox;

	beforeEach(() => {
		vi.useFakeTimers();
		running = false;
		send = vi.fn();
		outbox = new CompletionOutbox(send, () => running);
	});

	afterEach(() => {
		outbox.dispose();
		vi.useRealTimers();
	});

	describe("idle parent", () => {
		it("sends after the hold, triggering a turn", () => {
			outbox.add(item("a"));
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS - 1);
			expect(send).not.toHaveBeenCalled();

			vi.advanceTimersByTime(1);
			expect(send).toHaveBeenCalledExactlyOnceWith({ content: "<done a>", details: details("a") });
		});

		it("waits for an eligible turn end if the parent started running during the hold", () => {
			outbox.add(item("a"));
			running = true;
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			expect(send).not.toHaveBeenCalled();
			outbox.onTurnEnd("toolUse");
			expect(send).toHaveBeenCalledExactlyOnceWith(message("a"));
			running = false;
			outbox.onAgentEnd();
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			expect(send).toHaveBeenCalledOnce();
		});

		it("folds a completion inside the hold into the same message, without pushing the first back", () => {
			outbox.add(item("a"));
			vi.advanceTimersByTime(150);
			outbox.add(item("b"));
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS - 150);

			expect(send).toHaveBeenCalledOnce();
			expect(send.mock.calls[0]![0].content).toBe("2 background tasks finished.\n\n<done a>\n\n<done b>");
		});
	});

	it.each([true, false])("wakes after silent preparation failure (busy at arrival: %s)", (busyAtArrival) => {
		running = busyAtArrival;
		outbox.add(item("a"));
		running = true;
		vi.advanceTimersByTime(3 * NOTIFICATION_HOLD_MS);
		expect(vi.getTimerCount()).toBe(1);
		expect(send).not.toHaveBeenCalled();
		running = false; // Prompt preparation failed without a lifecycle event.
		vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
		expect(send).toHaveBeenCalledExactlyOnceWith(message("a"));
		outbox.onTurnEnd("stop");
		expect(send).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	describe("busy parent", () => {
		beforeEach(() => {
			running = true;
		});

		it("holds everything until the turn ends, then sends it as one message", () => {
			outbox.add(item("a"));
			outbox.add(item("b"));
			vi.advanceTimersByTime(60_000);
			expect(send).not.toHaveBeenCalled();

			outbox.onTurnEnd("toolUse");
			expect(send).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					details: expect.objectContaining({ id: "a", others: [details("b")] }),
				}),
			);
		});

		it.each(["aborted", "error"])("re-arms at idle after a busy %s run ends", (reason) => {
			outbox.add(item("a"));
			outbox.onTurnEnd(reason);
			outbox.onAgentEnd(); // agent_end while the signal is still present
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			expect(send).not.toHaveBeenCalled();

			running = false;
			outbox.onAgentEnd(); // agent_settled after the signal cleared
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS - 1);
			expect(send).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(send).toHaveBeenCalledExactlyOnceWith(message("a"));
			outbox.onTurnEnd("stop");
			expect(send).toHaveBeenCalledOnce();
		});

		it("keeps completions through a failed turn, which pi may retry", () => {
			outbox.add(item("a"));
			outbox.onTurnEnd("error");
			expect(send).not.toHaveBeenCalled();

			outbox.onTurnEnd("stop");
			expect(send).toHaveBeenCalledOnce();
		});

		it("sends what landed after the run's last turn once the run ends", () => {
			outbox.add(item("a"));
			running = false;
			outbox.onAgentEnd();
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			expect(send).toHaveBeenCalledOnce();
		});

		it("delivers a late completion when a timer check observes the cleared run signal", () => {
			outbox.onAgentEnd();
			outbox.add(item("a"));
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			expect(send).not.toHaveBeenCalled();
			running = false;
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS - 1);
			expect(send).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(send).toHaveBeenCalledExactlyOnceWith(message("a"));
		});
	});

	describe("cancel — the result was read before the send", () => {
		it("drops that agent's notification", () => {
			outbox.add(item("a"));
			outbox.add(item("b"));
			outbox.cancel("a");
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			expect(send).toHaveBeenCalledExactlyOnceWith(message("b"));
		});

		it("builds a group's notification from the members still unread", () => {
			const build = groupBuilder();
			outbox.add({ ids: ["a", "b"], build });
			outbox.cancel("a");
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			expect(build).toHaveBeenCalledExactlyOnceWith(["b"], {});
			expect(send).toHaveBeenCalledExactlyOnceWith({ content: "b", details: details("b") });
		});

		it("sends nothing once every member was read", () => {
			const build = vi.fn(() => message("a"));
			outbox.add({ ids: ["a", "b"], build });
			outbox.cancel("a");
			outbox.cancel("b");
			expect(vi.getTimerCount()).toBe(0);
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			expect(build).not.toHaveBeenCalled();
			expect(send).not.toHaveBeenCalled();
		});
	});

	it("consumes one busy sibling before the boundary and never redelivers it", () => {
		running = true;
		const build = groupBuilder();
		outbox.add({ ids: ["a", "b"], build });
		outbox.cancel("a");
		vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
		expect(send).not.toHaveBeenCalled();
		outbox.onTurnEnd("stop");
		expect(send).toHaveBeenCalledExactlyOnceWith({ content: "b", details: details("b") });
		outbox.onAgentEnd();
		vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
		expect(build).toHaveBeenCalledExactlyOnceWith(["b"], {});
		expect(send).toHaveBeenCalledOnce();
	});

	it("replaces one grouped completion without losing its unread sibling", () => {
		const build = groupBuilder();
		outbox.add({ ids: ["a", "b"], build });
		outbox.add({ ids: ["a"], build: () => ({ content: "new a", details: details("a") }) });
		vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
		expect(build).toHaveBeenCalledExactlyOnceWith(["b"], {});
		expect(send).toHaveBeenCalledExactlyOnceWith({
			content: "2 background tasks finished.\n\nb\n\nnew a",
			details: details("b", [details("a")]),
		});
	});

	it("replaces an agent's pending notification with its newer completion", () => {
		outbox.add(item("a"));
		outbox.add({ ids: ["a"], build: () => ({ content: "<done a again>", details: details("a") }) });
		vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
		expect(send).toHaveBeenCalledExactlyOnceWith({ content: "<done a again>", details: details("a") });
	});

	it("flattens a group's agents into one list of details", () => {
		outbox.add({ ids: ["a", "b"], build: () => ({ content: "<group>", details: details("a", [details("b")]) }) });
		outbox.add(item("c"));
		vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
		expect(send.mock.calls[0]![0].details).toEqual({ ...details("a"), others: [details("b"), details("c")] });
	});

	it("survives a send that throws on a stale context", () => {
		send.mockImplementation(() => {
			throw new Error("stale extension context");
		});
		outbox.add(item("a"));
		expect(() => vi.advanceTimersByTime(NOTIFICATION_HOLD_MS)).not.toThrow();
	});

	it("stops checking and sending when SDK disposal invalidates the signal without shutdown", async () => {
		let parentCtx: ExtensionContext | undefined;
		const shutdown = vi.fn();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						parentCtx = ctx;
					});
					pi.on("session_shutdown", shutdown);
				},
			],
		});
		try {
			await harness.session.bindExtensions({ mode: "print" });
			expect(parentCtx).toBeDefined();
			outbox.dispose();
			outbox = new CompletionOutbox(send, () => parentCtx?.signal !== undefined);
			outbox.add(item("a"));
			harness.session.dispose();
			expect(shutdown).not.toHaveBeenCalled();

			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			outbox.onAgentEnd();
			outbox.onTurnEnd("stop");
			expect(vi.getTimerCount()).toBe(0);
			expect(send).not.toHaveBeenCalled();
			expect(outbox.takePending()).toEqual(message("a"));
			expect(outbox.takePending()).toBeUndefined();
		} finally {
			harness.cleanup();
		}
	});

	it("preserves the pending batch when an entered SDK turn_end handler resumes after disposal", async () => {
		let enterTurnEnd!: () => void;
		const entered = new Promise<void>((resolve) => {
			enterTurnEnd = resolve;
		});
		let resumeTurnEnd!: () => void;
		const resume = new Promise<void>((resolve) => {
			resumeTurnEnd = resolve;
		});
		const shutdown = vi.fn();
		const laterTurnEnd = vi.fn();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						outbox.dispose();
						send.mockImplementation(({ content }) =>
							pi.sendMessage({ customType: "outbox-test", content, display: false }),
						);
						outbox = new CompletionOutbox(send, () => ctx.signal !== undefined);
					});
					// The production listener is synchronous. Suspend this fixture only after the runner enters it.
					pi.on("turn_end", async ({ message }) => {
						enterTurnEnd();
						await resume;
						outbox.onTurnEnd(message.role === "assistant" ? message.stopReason : undefined);
					});
					pi.on("turn_end", laterTurnEnd);
					pi.on("session_shutdown", shutdown);
				},
			],
		});
		try {
			await harness.session.bindExtensions({ mode: "print" });
			harness.setResponses([fauxAssistantMessage("done")]);
			const prompt = harness.session.prompt("finish this turn");
			try {
				await Promise.race([
					entered,
					prompt.then(() => {
						throw new Error("Prompt ended before turn_end");
					}),
				]);
				outbox.add(item("a"));
				harness.session.dispose();
			} finally {
				resumeTurnEnd();
				await prompt;
			}
			expect(shutdown).not.toHaveBeenCalled();
			expect(laterTurnEnd).not.toHaveBeenCalled();
			expect({ sends: send.mock.calls.length, pending: outbox.takePending() }).toEqual({
				sends: 0,
				pending: message("a"),
			});
			expect(outbox.takePending()).toBeUndefined();
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			expect(send).not.toHaveBeenCalled();
		} finally {
			harness.cleanup();
		}
	});

	it("takes a coalesced snapshot for a session transfer without also delivering it", () => {
		outbox.add(item("a"));
		outbox.add(item("b"));
		outbox.cancel("a");
		expect(outbox.takePending()).toEqual(message("b"));
		expect(outbox.takePending()).toBeUndefined();
		vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
		expect(send).not.toHaveBeenCalled();
	});

	describe("a batch's result budget", () => {
		it("allots the batch from every pending item's result length and merges what each delivered whole", () => {
			const allot = vi.fn((chars: Readonly<Record<string, number>>) =>
				Object.fromEntries(Object.keys(chars).map((id) => [id, 7])),
			);
			outbox.dispose();
			outbox = new CompletionOutbox(send, () => running, undefined, allot);
			const sized = (id: string): OutboxItem => ({
				ids: [id],
				resultChars: { [id]: 100 },
				build: (_ids, caps) => ({ ...message(`${id}@${caps[id]}`), delivered: [id] }),
			});
			outbox.add(sized("a"));
			outbox.add(sized("b"));
			outbox.add(item("c")); // fixed content: no length, nothing delivered
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);

			expect(allot).toHaveBeenCalledExactlyOnceWith({ a: 100, b: 100 });
			const [sent] = send.mock.calls[0]!;
			expect(sent.content).toBe("3 background tasks finished.\n\n<done a@7>\n\n<done b@7>\n\n<done c>");
			expect(sent.delivered).toEqual(["a", "b"]);
		});

		it("merges the agents each message noticed whole, failures included", () => {
			const noticing = (id: string): OutboxItem => ({ ids: [id], build: () => ({ ...message(id), noticed: [id] }) });
			outbox.add(noticing("a"));
			outbox.add(noticing("b"));
			outbox.add(item("c"));
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			expect(send.mock.calls[0]![0].noticed).toEqual(["a", "b"]);
			expect(send.mock.calls[0]![0]).not.toHaveProperty("delivered");
		});

		it("allots nothing by default, and a coalesced message without whole results has no delivered list", () => {
			const build = vi.fn((_ids: readonly string[], _caps: Readonly<Record<string, number>>) => message("a"));
			outbox.add({ ids: ["a"], resultChars: { a: 100 }, build });
			outbox.add(item("b"));
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			expect(build).toHaveBeenCalledExactlyOnceWith(["a"], {});
			expect(send.mock.calls[0]![0]).not.toHaveProperty("delivered");
		});
	});

	it("hold keeps accepting completions for takePending but never sends one", () => {
		outbox.add(item("a"));
		outbox.hold();
		outbox.add(item("b"));
		outbox.onTurnEnd("stop");
		outbox.onAgentEnd();
		expect(vi.getTimerCount(), "no hold timer while held").toBe(0);
		vi.advanceTimersByTime(NOTIFICATION_HOLD_MS * 2);
		expect(send).not.toHaveBeenCalled();
		expect(outbox.takePending()!.content).toBe("2 background tasks finished.\n\n<done a>\n\n<done b>");
	});

	it("drops pending work on dispose independently of a new outbox", () => {
		const replacementSend = vi.fn();
		running = true;
		outbox.add(item("old"));
		vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
		outbox.dispose();
		running = false;
		outbox.add(item("late old"));
		expect(vi.getTimerCount()).toBe(0);
		const replacement = new CompletionOutbox(replacementSend, () => false);
		try {
			replacement.add(item("new"));
			outbox.onAgentEnd();
			outbox.onTurnEnd("stop");
			vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
			expect(send).not.toHaveBeenCalled();
			expect(replacementSend).toHaveBeenCalledExactlyOnceWith(message("new"));
		} finally {
			replacement.dispose();
		}
	});

	it("dispose drops pending completions and their timer", () => {
		outbox.add(item("a"));
		outbox.dispose();
		vi.advanceTimersByTime(NOTIFICATION_HOLD_MS);
		expect(send).not.toHaveBeenCalled();
	});
});
