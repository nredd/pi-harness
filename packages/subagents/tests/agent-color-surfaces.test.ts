import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { paintRows } from "@nredd/pi-test-lib/terminal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAgents } from "../src/agent-types.ts";
import subagentsExtension from "../src/index.ts";
import type { AgentConfig, AgentRecord } from "../src/types.ts";
import { type AgentActivity, AgentWidget } from "../src/ui/agent-widget.ts";
import { ConversationViewer } from "../src/ui/conversation-viewer.ts";
import { FleetList, type FleetUICtx } from "../src/ui/fleet-list.ts";
import { FLEET_STATE_ENTRY, FLEET_STATE_VERSION } from "../src/ui/fleet-state.ts";
import { bootPi } from "./fixtures/boot-extension.ts";
import { perfHost, viewerSession } from "./fixtures/perf-fixtures.ts";

const TYPE = "colored-reviewer";
const DISPLAY_NAME = "Code Reviewer";
const PURPLE_BACKGROUND = "\u001b[48;2;130;125;189m";

const config: AgentConfig = {
	name: TYPE,
	displayName: DISPLAY_NAME,
	color: "purple",
	description: "Reviews code",
	extensions: false,
	skills: false,
	systemPrompt: "Review code.",
	promptMode: "replace",
};

const theme = {
	fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
	bg: (color: string, text: string) => `<${color}>${text}\u001b[49m`,
	bold: (text: string) => `*${text}*`,
	getBgAnsi: (color: string) => `<${color}>`,
	getColorMode: () => "truecolor" as const,
};

type RenderedComponent = { render(width?: number): string[] };
type WidgetFactory = (
	tui: { terminal: { columns: number; rows?: number }; requestRender: ReturnType<typeof vi.fn> },
	activeTheme: typeof theme,
) => RenderedComponent;
function registerColoredReviewer(color = "purple"): void {
	registerAgents(new Map([[TYPE, { ...config, color }]]));
}

function makeRecord(): AgentRecord {
	return {
		id: "review-1",
		depth: 0,
		type: TYPE,
		description: "Review this change",
		status: "running",
		toolUses: 0,
		startedAt: Date.now(),
		session: {
			messages: [],
			subscribe: vi.fn(() => vi.fn()),
		} as unknown as AgentRecord["session"],
		lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
		compactionCount: 0,
	};
}

function makeActivity(): AgentActivity {
	return {
		activeTools: new Map(),
		toolUses: 0,
		responseText: "",
		turnCount: 1,
	};
}

beforeEach(() => {
	registerColoredReviewer();
});

afterEach(() => {
	registerAgents(new Map());
});

describe("custom agent color runtime surfaces", () => {
	it("renders the registered Agent tool call header with the display name and color", async () => {
		const { pi, tools, handlers } = bootPi();
		subagentsExtension(pi);
		registerColoredReviewer();

		try {
			const tool = tools.get("Agent");
			if (!tool) throw new Error("Agent tool was not registered");
			const render = (context: { isPartial: boolean; isError: boolean; expanded?: boolean; outputPad?: number }) =>
				tool
					.renderCall({ subagent_type: TYPE, description: "Review this change" }, theme, context)
					.render(120)
					.join("\n");
			// Collapsed and not failed, running or settled, the row is a quiet line: no row tint,
			// the two-column indent of collapsed tool activity, muted words around the name. The
			// agent color is the name's foreground there, so no background is left on the line.
			for (const isPartial of [true, false]) {
				const quiet = render({ isPartial, isError: false, outputPad: 1 });
				expect(quiet).not.toMatch(/<tool\w+Bg>/);
				expect(quiet).not.toContain("\u001b[48;");
				expect(quiet.trimEnd()).toBe(
					`   <muted>○</muted> \u001b[38;2;130;125;189m*${DISPLAY_NAME}*\u001b[39m` +
						"  <muted>Review this change</muted>",
				);
			}
			const output = render({ isPartial: false, isError: false, expanded: true });

			expect(output).toContain(DISPLAY_NAME);
			expect(output).toContain(PURPLE_BACKGROUND);
			// An expanded card keeps its tint: opened at the start of the bar, restored right after
			// the badge, and closed only once at the end of the full-width padded line.
			expect(output.indexOf("<toolSuccessBg>")).toBeLessThan(output.indexOf(PURPLE_BACKGROUND));
			expect(output.split("<toolSuccessBg>")).toHaveLength(3); // opened once by shell, restored after badge
			expect(output.endsWith("\u001b[49m")).toBe(true);
			expect(output.slice(0, -"\u001b[49m".length)).not.toContain("\u001b[49m");
			expect(render({ isPartial: true, isError: false, expanded: true })).toContain("<toolPendingBg>");
			// A failed or blocked call has no block when collapsed either: its mark and wording,
			// at the indent of the quiet rows, with the agent color as text.
			const failed = render({ isPartial: false, isError: true, outputPad: 1 });
			expect(failed).not.toMatch(/<tool\w+Bg>/);
			expect(failed).not.toContain("\u001b[48;");
			expect(failed.startsWith("   <error>✗</error> Interacted with ")).toBe(true);
			// A clipped row keeps its block: every column is on a background through the ellipsis to the
			// right edge, as a terminal paints it. The badge keeps its own color before it.
			const tint = "\u001b[48;5;17m";
			const tinted = {
				...theme,
				bg: (_color: string, text: string) => `${tint}${text}\u001b[49m`,
				getBgAnsi: () => tint,
			};
			const clip = (context: { isPartial: boolean; isError: boolean; expanded?: boolean }) =>
				tool
					.renderCall({ subagent_type: TYPE, description: "Review the entire project ".repeat(6) }, tinted, {
						...context,
						outputPad: 1,
					})
					.render(80)[0] ?? "";
			const shaded = async (row: string, width: number) => {
				expect(stripTerminalSequences(row)).toMatch(/… $/);
				const [cells = []] = await paintRows([row], width);
				expect(cells.map((cell) => cell.background !== undefined)).toEqual(cells.map(() => true));
				// From the ellipsis on, the row is on its own tint again.
				const cut = cells.findIndex((cell) => cell.text === "…");
				expect(cells.slice(cut).map((cell) => cell.background)).toEqual(cells.slice(cut).map(() => 17));
			};
			await shaded(clip({ isPartial: true, isError: false, expanded: true }), 80);
			await shaded(clip({ isPartial: false, isError: true, expanded: true }), 80);
			// The quiet row clips inside its width and has no background at all.
			const quietClip = clip({ isPartial: true, isError: false });
			expect(stripTerminalSequences(quietClip)).toMatch(/^ {3}<muted>○<\/muted> .*… $/);
			const [quietCells = []] = await paintRows([quietClip], 80);
			expect(quietCells.every((cell) => cell.background === undefined)).toBe(true);
			const [clippedResult = ""] = tool
				.renderResult(
					{
						content: [{ type: "text", text: "done report" }],
						details: { displayName: DISPLAY_NAME, subagentType: TYPE, status: "completed" },
					},
					{ expanded: true, isPartial: false },
					tinted,
					{ isError: false, outputPad: 1 },
				)
				.render(24);
			await shaded(clippedResult, 24);
			// /export HTML snapshots invoke renderCall with executionStarted=true, argsComplete=true,
			// isPartial=true, lastComponent=undefined, outputPad=1. Settled exported headers and results
			// must return unwrapped views (no ANSI row backgrounds, no leading outputPad space, no width padding) (#1782, #1809).
			const exportState: Record<string, unknown> = {};
			const exportedComponent = tool.renderCall({ subagent_type: TYPE, description: "Review this change" }, theme, {
				isPartial: true,
				isError: false,
				executionStarted: true,
				argsComplete: true,
				lastComponent: undefined,
				outputPad: 1,
				state: exportState,
			});
			const exported = exportedComponent.render(120).join("\n");
			expect(exported).toContain(PURPLE_BACKGROUND);
			expect(exported).not.toContain("<toolPendingBg>");
			expect(exported).toContain("\u001b[49m");
			expect(exported.startsWith("▸ Interacted with")).toBe(true);
			expect(exported.endsWith(" ")).toBe(false);
			// A subsequent renderCall on the same latched export state stays unwrapped even with lastComponent set.
			const exportedRepeat = tool
				.renderCall({ subagent_type: TYPE, description: "Review this change" }, theme, {
					isPartial: false,
					isError: false,
					executionStarted: true,
					argsComplete: true,
					lastComponent: exportedComponent,
					outputPad: 1,
					state: exportState,
				})
				.render(120)
				.join("\n");
			expect(exportedRepeat).not.toContain("<toolSuccessBg>");
			expect(exportedRepeat.startsWith("▸ Interacted with")).toBe(true);
			const exportedResult = tool
				.renderResult(
					{
						content: [{ type: "text", text: "done report" }],
						details: {
							displayName: DISPLAY_NAME,
							description: "Review this change",
							subagentType: TYPE,
							toolUses: 1,
							tokens: "1.0k tokens",
							durationMs: 1000,
							status: "completed",
						},
					},
					{ expanded: false, isPartial: false },
					theme,
					{ isError: false, outputPad: 1, state: exportState },
				)
				.render(120)
				.join("\n");
			expect(exportedResult).toContain("done");
			expect(exportedResult).not.toContain("<toolSuccessBg>");
			expect(exportedResult.startsWith(" ")).toBe(false);
			expect(exportedResult.endsWith(" ")).toBe(false);
			// Expanded, the call also shows the prompt beneath the header.
			const expanded = tool
				.renderCall({ subagent_type: TYPE, description: "Review", prompt: "check the diff" }, theme, {
					isPartial: false,
					isError: false,
					expanded: true,
				})
				.render(120)
				.join("\n");
			expect(expanded).toContain("check the diff");
			// Without a description the header is just the agent name.
			const bare = tool
				.renderCall({ subagent_type: TYPE }, theme, { isPartial: false, isError: false })
				.render(120)
				.join("\n");
			expect(bare).toContain(DISPLAY_NAME);

			const missingType = tool
				.renderCall({ description: "Review this change" }, theme, { isPartial: false, isError: false })
				.render(120)
				.join("\n");
			expect(missingType).toContain("<accent>*Agent*</accent>");
			expect(missingType).not.toContain(PURPLE_BACKGROUND);

			// An agent without a color takes the accent on the quiet row, keeps its title color
			// on a tinted row, and has no row background during /export HTML snapshots.
			registerAgents(new Map([[TYPE, { ...config, color: undefined }]]));
			expect(render({ isPartial: false, isError: false }).trimEnd()).toBe(
				`  <muted>○</muted> <accent>*${DISPLAY_NAME}*</accent>  <muted>Review this change</muted>`,
			);
			const uncolored = render({ isPartial: false, isError: false, expanded: true });
			expect(uncolored).toContain("<toolSuccessBg>");
			expect(uncolored).toContain(
				`▾ Interacted with <toolTitle>*${DISPLAY_NAME}*</toolTitle>  <muted>Review this change</muted>`,
			);
			const uncoloredExport = tool
				.renderCall({ subagent_type: TYPE, description: "Review this change" }, theme, {
					isPartial: true,
					isError: false,
					executionStarted: true,
					argsComplete: true,
					lastComponent: undefined,
					outputPad: 1,
				})
				.render(120)
				.join("\n");
			expect(uncoloredExport).not.toContain("<toolPendingBg>");
			expect(uncoloredExport).toBe(
				`▸ Interacted with <toolTitle>*${DISPLAY_NAME}*</toolTitle>  <muted>Review this change</muted>`,
			);
		} finally {
			await handlers.get("session_shutdown")?.({}, { hasUI: false, ui: {} });
		}
	});

	it("renders the above-editor Agent widget with the display name and color", () => {
		const record = makeRecord();
		const widget = new AgentWidget(
			{ listAgents: () => [record] } as unknown as ConstructorParameters<typeof AgentWidget>[0],
			new Map([[record.id, makeActivity()]]),
			() => "all",
		);
		let factory: WidgetFactory | undefined;
		let placement: string | undefined;
		widget.setUICtx({
			setStatus: vi.fn(),
			setWidget: (_key, content, options) => {
				if (typeof content === "function") factory = content as WidgetFactory;
				placement = options?.placement;
			},
		});

		try {
			widget.update();
			const output = factory?.({ terminal: { columns: 120 }, requestRender: vi.fn() }, theme)
				.render()
				.join("\n");

			expect(placement).toBe("aboveEditor");
			expect(output).toContain(DISPLAY_NAME);
			expect(output).toContain(PURPLE_BACKGROUND);
		} finally {
			widget.dispose();
		}
	});

	it("renders the FleetView row with the display name and color", () => {
		const record = makeRecord();
		const manager = {
			listAgents: () => [record],
			abort: vi.fn(() => true),
			steer: vi.fn(() => true),
		} as unknown as ConstructorParameters<typeof FleetList>[1];
		const fleet = new FleetList(perfHost, manager, new Map());
		let factory: WidgetFactory | undefined;
		fleet.setUICtx({
			setWidget: (_key, content) => {
				if (typeof content === "function") factory = content as WidgetFactory;
			},
			onTerminalInput: vi.fn(() => vi.fn()),
			getEditorText: vi.fn(() => ""),
			notify: vi.fn(),
			custom: (() => new Promise<undefined>(() => {})) as FleetUICtx["custom"],
		});

		try {
			fleet.restoreSession(
				[{ type: "custom", customType: FLEET_STATE_ENTRY, data: { version: FLEET_STATE_VERSION, collapsed: false } }],
				() => {},
			);
			fleet.update();
			const output = factory?.({ requestRender: vi.fn(), terminal: { columns: 120, rows: 40 } }, theme)
				.render(120)
				.join("\n");

			expect(output).toContain(DISPLAY_NAME);
			expect(output).toContain(PURPLE_BACKGROUND);

			registerColoredReviewer("invalid");
			const fallback = factory?.({ requestRender: vi.fn(), terminal: { columns: 120, rows: 40 } }, theme)
				.render(120)
				.join("\n");
			expect(fallback).toContain(`<muted>${DISPLAY_NAME}</muted>`);
			expect(fallback).not.toContain(PURPLE_BACKGROUND);
		} finally {
			fleet.dispose();
		}
	});

	it("renders the conversation viewer header with the display name and color", () => {
		const record = makeRecord();
		const viewer = new ConversationViewer(
			perfHost,
			{ terminal: { rows: 30, columns: 120 }, requestRender: vi.fn() } as unknown as ConstructorParameters<
				typeof ConversationViewer
			>[1],
			viewerSession([]),
			record,
			undefined,
			theme,
			vi.fn(),
		);

		try {
			const output = viewer.render(120).join("\n");
			expect(output).toContain(DISPLAY_NAME);
			expect(output).toContain(PURPLE_BACKGROUND);
		} finally {
			viewer.dispose();
		}
	});
});
