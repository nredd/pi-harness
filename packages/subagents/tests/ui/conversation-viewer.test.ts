import { initTheme } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../src/types.ts";
import type { ViewerBackgroundAction } from "../../src/ui/conversation-viewer.ts";
import { perfHost, viewerSession } from "../fixtures/perf-fixtures.ts";

// ── Mock wrapTextWithAnsi ──────────────────────────────────────────────
// We need to control what wrapTextWithAnsi returns to simulate the
// upstream bug (returning lines wider than requested width).
// vi.mock is hoisted and intercepts before conversation-viewer.ts binds
// its import.
/** Bumped per `new Markdown(...)`, so a test can assert the per-message cache holds. */
/** Bumped per Markdown render attempt, including failed ones. */
/** Forces the Markdown component to throw, for the viewer's fallback path. */

const { visibleWidth } = await import("@earendil-works/pi-tui");
const { ConversationViewer } = await import("../../src/ui/conversation-viewer.ts");

initTheme("dark");

// ── Helpers ────────────────────────────────────────────────────────────

function mockTui(rows = 40, columns = 80) {
	return {
		terminal: { rows, columns },
		requestRender: vi.fn(),
	} as any;
}

function mockSession(messages: any[] = []) {
	return { ...viewerSession(messages), subscribe: vi.fn(() => vi.fn()), dispose: vi.fn() };
}

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

function mockRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
	return {
		id: "test-1",
		type: "general-purpose",
		description: "test agent",
		status: "running",
		toolUses: 0,
		startedAt: Date.now(),
		...overrides,
	} as AgentRecord;
}

function ansiTheme() {
	return {
		fg: (_color: string, text: string) => `\x1b[38;5;240m${text}\x1b[0m`,
		bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	} as any;
}

function assertAllLinesFit(lines: string[], width: number) {
	for (let i = 0; i < lines.length; i++) {
		const vw = visibleWidth(lines[i]!);
		expect(vw, `line ${i} exceeds width (${vw} > ${width}): ${JSON.stringify(lines[i])}`).toBeLessThanOrEqual(width);
	}
}

// ── Tests ──────────────────────────────────────────────────────────────

describe("ConversationViewer invocation line", () => {
	/** The `↳` metadata row for a record, or "" when the viewer renders none. */
	function invocationLine(invocation: AgentRecord["invocation"]): string {
		const viewer = new ConversationViewer(
			perfHost,
			mockTui(30, 200),
			mockSession([]),
			mockRecord({ invocation }),
			undefined,
			{ fg: (_c: string, t: string) => t, bold: (t: string) => t } as any,
			vi.fn(),
		);
		// The row arrives inside the overlay's frame, padded out to the right
		// border; what is under test is the metadata it carries.
		const row = viewer.render(200).find((l) => l.includes("↳"));
		return row ? row.slice(row.indexOf("↳")).replace(/\s*│\s*$/, "") : "";
	}

	// The canonical id, not the short label the widget uses: this overlay is
	// opened to inspect one agent and has the width to disambiguate providers.
	it("names the model with its provider", () => {
		expect(
			invocationLine({
				modelName: "sonnet 4.6",
				modelId: "anthropic/claude-sonnet-4-6",
				thinking: "high",
				maxTurns: 60,
			}),
		).toBe("↳ anthropic/claude-sonnet-4-6 · thinking: high · max turns: 60");
	});

	it("falls back to the short label when no canonical id was captured", () => {
		expect(invocationLine({ modelName: "sonnet 4.6", thinking: "high" })).toBe("↳ sonnet 4.6 · thinking: high");
	});

	it("discloses a thinking level the run did not honor", () => {
		expect(
			invocationLine({
				modelName: "haiku 4.5",
				modelId: "anthropic/claude-haiku-4-5",
				thinking: "low",
				requestedThinking: "max",
			}),
		).toBe("↳ anthropic/claude-haiku-4-5 · thinking: low (asked max)");
	});

	it("names the model fallback on the row, between the model and the tags", () => {
		const viewer = new ConversationViewer(
			perfHost,
			mockTui(30, 200),
			mockSession([]),
			mockRecord({
				invocation: { modelName: "sonnet 4.6", modelId: "anthropic/claude-sonnet-4-6", thinking: "high" },
				modelFallback: { input: "ghost", used: "anthropic/claude-sonnet-4-6" },
			}),
			undefined,
			{ fg: (_c: string, t: string) => t, bold: (t: string) => t } as any,
			vi.fn(),
		);
		const row = viewer.render(200).find((l) => l.includes("↳")) ?? "";
		expect(row).toContain("[fallback] anthropic/claude-sonnet-4-6 · thinking: high");
	});

	it("renders no row at all for a record with no invocation", () => {
		expect(invocationLine(undefined)).toBe("");
	});
});

describe("ConversationViewer live activity", () => {
	const plain = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
	function indicator(columns: number, quiet: number): string {
		const clock = new FakeClock();
		const activity = {
			activeTools: new Map(),
			toolUses: 0,
			responseText: "",
			turnCount: 1,
			modelCall: {
				startedAt: clock.now() - 200_000,
				lastEventAt: clock.now() - quiet,
				kind: "thinking",
				writtenChars: 0,
			},
		};
		const viewer = new ConversationViewer(
			perfHost,
			mockTui(30, columns),
			mockSession([{ role: "user", content: "go" }]),
			mockRecord({ status: "running", startedAt: clock.now() - 300_000 }),
			activity as any,
			plain,
			vi.fn(),
			undefined,
			undefined,
			undefined,
			false,
			undefined,
			undefined,
			clock,
		);
		const row = viewer.render(columns).find((line) => line.includes("▍")) ?? "";
		return row.slice(row.indexOf("▍")).replace(/\s*│\s*$/, "");
	}

	// The header already shows the agent's elapsed time, so the call's own time says what it is.
	it.each([
		["thinking", 1_000, "thinking · call 3m20s", "thinking"],
		["stalled", 161_000, "stalled? · silent 2m41s", "stalled?"],
	])("labels the per-call time of a %s call, whole or not at all", (_name, quiet, timed, bare) => {
		expect(indicator(120, quiet)).toBe(`▍ ${timed}`);
		// The floating viewer frames its content in four columns.
		const fits = timed.length + 2 + 4;
		expect(indicator(fits, quiet)).toBe(`▍ ${timed}`);
		for (let columns = bare.length + 2 + 4; columns < fits; columns++) {
			expect(indicator(columns, quiet), String(columns)).toBe(`▍ ${bare}`);
		}
	});
});

describe("ConversationViewer cost display", () => {
	/** The header line, with a cost of `cost` on the record and showCost `on`. */
	function header(on: boolean, cost: number): string {
		const record = mockRecord({
			lifetimeUsage: { input: 1000, output: 200, cacheWrite: 0, cost },
		} as Partial<AgentRecord>);
		const viewer = new ConversationViewer(
			perfHost,
			mockTui(30, 200),
			mockSession([]),
			record,
			undefined,
			{ fg: (_c: string, t: string) => t, bold: (t: string) => t } as any,
			vi.fn(),
			undefined,
			undefined,
			undefined,
			on,
		);
		return viewer.render(200).join("\n");
	}

	it("shows the cost beside the token count when enabled", () => {
		// The viewer opens on finished agents, whose live activity entry is gone —
		// so this reads the record, and would show nothing if it did not.
		const out = header(true, 0.0042);
		expect(out).toContain("1.2k tokens");
		expect(out).toContain("~$0.0042");
	});

	it("shows no cost when disabled", () => {
		const out = header(false, 0.0042);
		expect(out).toContain("1.2k tokens");
		expect(out).not.toContain("$");
	});

	it("shows no cost for a model with no pricing data", () => {
		expect(header(true, 0)).not.toContain("$");
	});
});

describe("ConversationViewer", () => {
	it("closes with Ctrl+C when not composing", () => {
		const done = vi.fn();
		const viewer = new ConversationViewer(
			perfHost,
			mockTui(),
			mockSession(),
			mockRecord(),
			undefined,
			ansiTheme(),
			done,
		);

		viewer.handleInput("\x03");

		expect(done).toHaveBeenCalledOnce();
		expect(done).toHaveBeenCalledWith(undefined);
	});

	describe("render width safety", () => {
		const widths = [40, 80, 120, 216];

		it("no line exceeds width with empty messages", () => {
			for (const w of widths) {
				const viewer = new ConversationViewer(
					perfHost,
					mockTui(30, w),
					mockSession([]),
					mockRecord(),
					undefined,
					ansiTheme(),
					vi.fn(),
				);
				assertAllLinesFit(viewer.render(w), w);
			}
		});

		it("no line exceeds width with plain text messages", () => {
			const messages = [
				{ role: "user", content: "Hello, how are you?" },
				{ role: "assistant", content: [{ type: "text", text: "I am fine, thank you for asking." }] },
			];
			for (const w of widths) {
				const viewer = new ConversationViewer(
					perfHost,
					mockTui(30, w),
					mockSession(messages),
					mockRecord(),
					undefined,
					ansiTheme(),
					vi.fn(),
				);
				assertAllLinesFit(viewer.render(w), w);
			}
		});

		it("keeps bordered rows exact-width at a double-width truncation boundary", () => {
			const width = 40;
			for (let prefixLength = 0; prefixLength < width; prefixLength++) {
				const viewer = new ConversationViewer(
					perfHost,
					mockTui(30, width),
					mockSession([]),
					mockRecord({ description: `${"a".repeat(prefixLength)}界more` }),
					undefined,
					ansiTheme(),
					vi.fn(),
				);

				for (const line of viewer.render(width)) {
					expect(
						visibleWidth(line),
						`prefix ${prefixLength} produced an under-width bordered row: ${JSON.stringify(line)}`,
					).toBe(width);
				}
			}
		});

		it("no line exceeds width when text is longer than viewport", () => {
			const longLine = "A".repeat(500);
			const messages = [
				{ role: "user", content: longLine },
				{ role: "assistant", content: [{ type: "text", text: longLine }] },
				{ role: "toolResult", toolUseId: "t1", content: [{ type: "text", text: longLine }] },
			];
			for (const w of widths) {
				const viewer = new ConversationViewer(
					perfHost,
					mockTui(30, w),
					mockSession(messages),
					mockRecord(),
					undefined,
					ansiTheme(),
					vi.fn(),
				);
				assertAllLinesFit(viewer.render(w), w);
			}
		});

		it("no line exceeds width with embedded ANSI escape codes in content", () => {
			const ansiText = `\x1b[1mBold heading\x1b[22m and \x1b[31mred text\x1b[0m ${"X".repeat(300)}`;
			const messages = [{ role: "toolResult", toolUseId: "t1", content: [{ type: "text", text: ansiText }] }];
			for (const w of widths) {
				const viewer = new ConversationViewer(
					perfHost,
					mockTui(30, w),
					mockSession(messages),
					mockRecord(),
					undefined,
					ansiTheme(),
					vi.fn(),
				);
				assertAllLinesFit(viewer.render(w), w);
			}
		});

		it("no line exceeds width with long URLs", () => {
			const url = `https://example.com/${"a/b/c/d/e/".repeat(30)}?q=${"x".repeat(100)}`;
			const messages = [{ role: "assistant", content: [{ type: "text", text: `Check this link: ${url}` }] }];
			for (const w of widths) {
				const viewer = new ConversationViewer(
					perfHost,
					mockTui(30, w),
					mockSession(messages),
					mockRecord(),
					undefined,
					ansiTheme(),
					vi.fn(),
				);
				assertAllLinesFit(viewer.render(w), w);
			}
		});

		it("no line exceeds width with wide table-like content", () => {
			const header = `| ${Array.from({ length: 20 }, (_, i) => `Column${i}`).join(" | ")} |`;
			const dataRow = `| ${Array.from({ length: 20 }, () => "value123").join(" | ")} |`;
			const table = [header, dataRow, dataRow, dataRow].join("\n");
			const messages = [{ role: "toolResult", toolUseId: "t1", content: [{ type: "text", text: table }] }];
			for (const w of widths) {
				const viewer = new ConversationViewer(
					perfHost,
					mockTui(30, w),
					mockSession(messages),
					mockRecord(),
					undefined,
					ansiTheme(),
					vi.fn(),
				);
				assertAllLinesFit(viewer.render(w), w);
			}
		});

		it("no line exceeds width with bashExecution messages", () => {
			const messages = [
				{
					role: "bashExecution",
					command: `cat ${"/very/long/path/".repeat(20)}file.txt`,
					output: "O".repeat(600),
					exitCode: 0,
					cancelled: false,
					truncated: false,
					timestamp: Date.now(),
				},
			];
			for (const w of widths) {
				const viewer = new ConversationViewer(
					perfHost,
					mockTui(30, w),
					mockSession(messages),
					mockRecord(),
					undefined,
					ansiTheme(),
					vi.fn(),
				);
				assertAllLinesFit(viewer.render(w), w);
			}
		});

		it("no line exceeds width with running activity indicator", () => {
			const activity = {
				activeTools: new Map([
					["read", "file.ts"],
					["grep", "pattern"],
				]),
				toolUses: 5,
				tokens: "10k",
				responseText: "R".repeat(400),
				session: { getSessionStats: () => ({ tokens: { total: 50000 } }) },
			};
			const messages = [
				{ role: "user", content: "do the thing" },
				{ role: "assistant", content: [{ type: "text", text: "working on it" }] },
			];
			for (const w of widths) {
				const viewer = new ConversationViewer(
					perfHost,
					mockTui(30, w),
					mockSession(messages),
					mockRecord({ status: "running" }),
					activity as any,
					ansiTheme(),
					vi.fn(),
				);
				assertAllLinesFit(viewer.render(w), w);
			}
		});

		it("no line exceeds width with tool calls", () => {
			const messages = [
				{
					role: "assistant",
					content: [
						{ type: "text", text: "Let me check that." },
						{ type: "toolCall", toolUseId: "t1", name: `very_long_tool_name_${"x".repeat(200)}`, input: {} },
					],
				},
			];
			for (const w of widths) {
				const viewer = new ConversationViewer(
					perfHost,
					mockTui(30, w),
					mockSession(messages),
					mockRecord(),
					undefined,
					ansiTheme(),
					vi.fn(),
				);
				assertAllLinesFit(viewer.render(w), w);
			}
		});

		it("no line exceeds width at narrow terminal", () => {
			const messages = [
				{ role: "user", content: "Hello world, this is a normal sentence." },
				{ role: "assistant", content: [{ type: "text", text: "Sure, here's the answer." }] },
			];
			for (const w of [8, 10, 15, 20]) {
				const viewer = new ConversationViewer(
					perfHost,
					mockTui(30, w),
					mockSession(messages),
					mockRecord(),
					undefined,
					ansiTheme(),
					vi.fn(),
				);
				assertAllLinesFit(viewer.render(w), w);
			}
		});

		it("no line exceeds width with mixed ANSI + unicode content", () => {
			const text = `\x1b[32m✓\x1b[0m Test passed — 日本語テスト ${"あ".repeat(50)} \x1b[33m⚠\x1b[0m`;
			const messages = [{ role: "toolResult", toolUseId: "t1", content: [{ type: "text", text }] }];
			for (const w of widths) {
				const viewer = new ConversationViewer(
					perfHost,
					mockTui(30, w),
					mockSession(messages),
					mockRecord(),
					undefined,
					ansiTheme(),
					vi.fn(),
				);
				assertAllLinesFit(viewer.render(w), w);
			}
		});
	});

	describe("footer", () => {
		const assistant = (text: string) => [{ role: "assistant", content: [{ type: "text", text }] }];

		it("`m` does nothing: no redraw, no close, no footer control", () => {
			const tui = mockTui(200, 80);
			const done = vi.fn();
			const viewer = new ConversationViewer(
				perfHost,
				tui,
				mockSession([...assistant("# Heading"), { role: "user", content: "## raw" }]),
				mockRecord({ status: "completed" }),
				undefined,
				ansiTheme(),
				done,
			);
			const before = viewer.render(80);

			viewer.handleInput("m");

			expect(viewer.render(80)).toEqual(before);
			expect(tui.requestRender).not.toHaveBeenCalled();
			expect(done).not.toHaveBeenCalled();
			expect(strip(before.join("\n"))).not.toMatch(/\bm (raw|md)/);
		});

		it("keeps the footer's navigation hints intact at 80 columns", () => {
			const viewer = new ConversationViewer(
				perfHost,
				mockTui(200, 80),
				mockSession(assistant("hi")),
				mockRecord({ status: "running" }),
				undefined,
				ansiTheme(),
				vi.fn(),
				vi.fn(),
				undefined,
				vi.fn(),
			);
			const lines = viewer.render(80);
			const footer = strip(lines[lines.length - 2]!);

			expect(footer).toContain("Enter steer");
			expect(footer).toContain("x stop");
			expect(footer).toContain("Esc close");
		});
	});

	describe("stop key", () => {
		const W = 80;

		it("ignores every key once closed, so a late x cannot stop the agent", () => {
			const done = vi.fn();
			const onStop = vi.fn();
			const viewer = new ConversationViewer(
				perfHost,
				mockTui(30, W),
				mockSession(),
				mockRecord({ status: "running" }),
				undefined,
				ansiTheme(),
				done,
				onStop,
			);

			viewer.handleInput("x");
			viewer.handleInput("q");
			viewer.handleInput("x");
			viewer.handleInput("q");

			expect(done).toHaveBeenCalledOnce();
			expect(onStop).not.toHaveBeenCalled();
		});

		it("two-press x stops a running agent (first arms, second aborts)", () => {
			const onStop = vi.fn();
			const tui = mockTui(30, W);
			const viewer = new ConversationViewer(
				perfHost,
				tui,
				mockSession(),
				mockRecord({ status: "running" }),
				undefined,
				ansiTheme(),
				vi.fn(),
				onStop,
			);

			// Idle footer offers the stop affordance.
			expect(viewer.render(W).join("\n")).toContain("x stop");

			// First press arms (no abort yet) and re-renders.
			viewer.handleInput("x");
			expect(onStop).not.toHaveBeenCalled();
			expect(tui.requestRender).toHaveBeenCalled();
			expect(viewer.render(W).join("\n")).toContain("x again to STOP");

			// Second press aborts.
			viewer.handleInput("x");
			expect(onStop).toHaveBeenCalledTimes(1);
		});

		it("any other key disarms the confirm", () => {
			const onStop = vi.fn();
			const viewer = new ConversationViewer(
				perfHost,
				mockTui(30, W),
				mockSession(),
				mockRecord({ status: "running" }),
				undefined,
				ansiTheme(),
				vi.fn(),
				onStop,
			);

			viewer.handleInput("x"); // arm
			viewer.handleInput("j"); // scroll → disarm
			expect(viewer.render(W).join("\n")).toContain("x stop");
			expect(viewer.render(W).join("\n")).not.toContain("x again to STOP");

			viewer.handleInput("x"); // arms again, does NOT stop
			expect(onStop).not.toHaveBeenCalled();
		});

		it("does not offer or perform stop once the agent is no longer running", () => {
			const onStop = vi.fn();
			const viewer = new ConversationViewer(
				perfHost,
				mockTui(30, W),
				mockSession(),
				mockRecord({ status: "completed" }),
				undefined,
				ansiTheme(),
				vi.fn(),
				onStop,
			);

			expect(viewer.render(W).join("\n")).not.toContain("x stop");
			viewer.handleInput("x");
			viewer.handleInput("x");
			expect(onStop).not.toHaveBeenCalled();
		});

		it("no stop affordance when no onStop handler is provided (read-only history)", () => {
			const viewer = new ConversationViewer(
				perfHost,
				mockTui(30, W),
				mockSession(),
				mockRecord({ status: "running" }),
				undefined,
				ansiTheme(),
				vi.fn(),
			);
			expect(viewer.render(W).join("\n")).not.toContain("x stop");
			expect(() => {
				viewer.handleInput("x");
				viewer.handleInput("x");
			}).not.toThrow();
		});
	});

	describe("background key", () => {
		const W = 80;

		const backgroundViewer = (record: AgentRecord, action?: ViewerBackgroundAction, width = W) =>
			new ConversationViewer(
				perfHost,
				mockTui(30, width),
				mockSession([]),
				record,
				undefined,
				ansiTheme(),
				vi.fn(),
				vi.fn(),
				undefined,
				vi.fn(),
				false,
				"auto",
				action,
			);

		/** An action available until it is sent, as the extension's is. */
		const oneShotAction = () => {
			let available = true;
			const send = vi.fn(() => {
				available = false;
			});
			return { available: () => available, send };
		};

		it("offers b while the owner says the run can be handed off, and sends once", () => {
			const action = oneShotAction();
			const viewer = backgroundViewer(mockRecord({ status: "running" }), action);

			expect(viewer.render(W).join("\n")).toContain("b bg");
			viewer.handleInput("b");
			expect(action.send).toHaveBeenCalledTimes(1);

			expect(viewer.render(W).join("\n")).not.toContain("b bg");
			viewer.handleInput("b");
			expect(action.send).toHaveBeenCalledTimes(1);
		});

		it("hides and ignores b when the owner says it is unavailable", () => {
			// The record alone cannot say: a blocking, running agent-generator spawn
			// has no tool call to release. Only the owner's answer counts.
			const send = vi.fn();
			const viewer = backgroundViewer(mockRecord({ status: "running", blocking: true }), {
				available: () => false,
				send,
			});
			expect(viewer.render(W).join("\n")).not.toContain("b bg");
			viewer.handleInput("b");
			expect(send).not.toHaveBeenCalled();
		});

		it("omits b entirely when no action is supplied", () => {
			const viewer = backgroundViewer(mockRecord({ status: "running", blocking: true }), undefined);
			expect(viewer.render(W).join("\n")).not.toContain("b bg");
			expect(() => viewer.handleInput("b")).not.toThrow();
		});

		it("keeps the stop confirmation while dropping lower-priority actions", () => {
			const viewer = backgroundViewer(mockRecord({ status: "running" }), oneShotAction());
			viewer.handleInput("x");
			for (const width of [30, 24, 80]) {
				const lines = viewer.render(width);
				const footer = strip(lines[lines.length - 2]!);
				expect(footer).toContain("x again to STOP");
				expect(footer).toContain("Esc");
				if (width === 80) expect(footer).toContain("Enter steer · b bg · x again to STOP");
			}
		});

		it("keeps the footer within width at 80 columns with every action showing", () => {
			const viewer = backgroundViewer(mockRecord({ status: "running" }), oneShotAction(), 80);
			const lines = viewer.render(80);
			const footer = lines.find((l) => l.includes("b bg"));
			expect(footer).toBeDefined();
			expect(footer).toContain("Enter steer");
			expect(footer).toContain("x stop");
			assertAllLinesFit(lines, 80);
		});
	});

	describe("steer composer", () => {
		const W = 80;

		function makeViewer(opts: { status?: AgentRecord["status"]; onSteer?: (m: string) => void } = {}) {
			const onSteer = opts.onSteer ?? vi.fn();
			const tui = mockTui(30, W);
			const viewer = new ConversationViewer(
				perfHost,
				tui,
				mockSession(),
				mockRecord({ status: opts.status ?? "running" }),
				undefined,
				ansiTheme(),
				vi.fn(),
				undefined,
				undefined,
				onSteer,
			);
			return { viewer, tui, onSteer };
		}

		it("offers the steer affordance for a running agent and opens on Enter", () => {
			const { viewer } = makeViewer();
			expect(viewer.render(W).join("\n")).toContain("Enter steer");

			viewer.handleInput("\r"); // Enter
			// Composer is shown (its prompt + send/cancel hint), idle footer is gone.
			const out = viewer.render(W).join("\n");
			expect(out).toContain("Enter send · Esc cancel");
			expect(out).not.toContain("Enter steer");
		});

		it("typing then Enter sends the trimmed message and closes the composer", () => {
			const { viewer, onSteer } = makeViewer();
			viewer.handleInput("\r"); // open composer
			for (const ch of "  hello  ") viewer.handleInput(ch);
			viewer.handleInput("\r"); // send

			expect(onSteer).toHaveBeenCalledWith("hello");
			expect(viewer.render(W).join("\n")).not.toContain("Enter send"); // composer closed
		});

		it("Esc cancels the composer without sending", () => {
			const { viewer, onSteer } = makeViewer();
			viewer.handleInput("\r"); // open composer
			for (const ch of "draft") viewer.handleInput(ch);
			viewer.handleInput("\x1b"); // Esc

			expect(onSteer).not.toHaveBeenCalled();
			expect(viewer.render(W).join("\n")).not.toContain("Enter send");
		});

		it("an empty submit just returns (like Esc), without calling onSteer", () => {
			const { viewer, onSteer } = makeViewer();
			viewer.handleInput("\r"); // open composer
			viewer.handleInput("\r"); // empty submit
			expect(onSteer).not.toHaveBeenCalled();
			expect(viewer.render(W).join("\n")).not.toContain("Enter send"); // composer closed
		});

		it("scroll keys are inert while composing (input owns them)", () => {
			const { viewer } = makeViewer();
			viewer.handleInput("\r"); // open composer
			// 'j' would normally scroll, but here it types into the composer.
			viewer.handleInput("j");
			expect(viewer.render(W).join("\n")).toContain("Enter send · Esc cancel");
		});

		it("no steer affordance once the agent is no longer running", () => {
			const { viewer, onSteer } = makeViewer({ status: "completed" });
			expect(viewer.render(W).join("\n")).not.toContain("Enter steer");
			viewer.handleInput("\r");
			expect(viewer.render(W).join("\n")).not.toContain("Enter send");
			expect(onSteer).not.toHaveBeenCalled();
		});

		it("no steer affordance when no onSteer handler is provided", () => {
			const viewer = new ConversationViewer(
				perfHost,
				mockTui(30, W),
				mockSession(),
				mockRecord({ status: "running" }),
				undefined,
				ansiTheme(),
				vi.fn(),
			);
			expect(viewer.render(W).join("\n")).not.toContain("Enter steer");
			expect(() => viewer.handleInput("\r")).not.toThrow();
		});

		it("composer rows never exceed width", () => {
			for (const w of [40, 80, 120]) {
				const tui = mockTui(30, w);
				const viewer = new ConversationViewer(
					perfHost,
					tui,
					mockSession(),
					mockRecord({ status: "running" }),
					undefined,
					ansiTheme(),
					vi.fn(),
					undefined,
					undefined,
					vi.fn(),
				);
				viewer.handleInput("\r"); // open composer
				for (const ch of "x".repeat(200)) viewer.handleInput(ch);
				assertAllLinesFit(viewer.render(w), w);
			}
		});
	});
});
