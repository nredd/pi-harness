/**
 * fallback-flag-renderers.test.ts -- ONE table walks EVERY renderer that shows
 * model info with a fallback record and pathological text, and asserts the
 * fallback flag is present (compact for a narrow fleet), comes BEFORE the unbounded text, and the line
 * fits the width. A renderer that bypasses `src/ui/fallback-flag.ts` and appends
 * its marker after the label/stats fails here at the narrow widths.
 */
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentManager } from "../../src/agent-manager.ts";
import type { TierDisclosure } from "../../src/model-tiers.ts";
import type { AgentRecord, NotificationDetails } from "../../src/types.ts";
import { AgentResultView, agentRowSummary } from "../../src/ui/agent-row.ts";
import { type AgentActivity, AgentWidget } from "../../src/ui/agent-widget.ts";
import { ConversationViewer } from "../../src/ui/conversation-viewer.ts";
import { boundedWrappedRows, hasFallback } from "../../src/ui/fallback-flag.ts";
import { FleetList, type FleetUICtx } from "../../src/ui/fleet-list.ts";
import { FLEET_STATE_ENTRY, FLEET_STATE_VERSION } from "../../src/ui/fleet-state.ts";
import { groupSummary, renderNotification } from "../../src/ui/notification-view.ts";
import { layoutWorkflowCard, plainWorkflowCardLines, type WorkflowCardTask } from "../../src/ui/workflow-card.ts";
import {
	initialWorkflowDialogState,
	layoutWorkflowDialog,
	MIN_PANE_BODY_ROWS,
	plainWorkflowDialogLines,
	type WorkflowDialogInput,
} from "../../src/ui/workflow-dialog.ts";
import type { WorkflowAgentEntry } from "../../src/workflow/progress.ts";

const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s } as any;
const coloredTheme = { fg: (color: string, text: string) => `${color}:${text}`, bold: (text: string) => text } as any;
const FALLBACK = { input: "ghost", used: "anthropic/x" };
const NOTE = 'Note: configured model "ghost" did not resolve; running on parent model anthropic/x.';
const NOW = 10_000_000;

/** Pathological text: its first visible char is the marker the flag must precede. */
const UGLY = {
	ascii: "Z".repeat(300),
	cjk: "銀".repeat(150),
	emoji: "🧠".repeat(100),
	ansi: `\u001b[31m${"Z".repeat(300)}\u001b[0m`,
};

const strip = (s: string) => stripTerminalSequences(s).replace(/<\/?[a-zA-Z]+>/g, "");

interface Case {
	name: string;
	/** The rendered line that carries the unbounded text. */
	render: (ugly: string, width: number) => string;
	/** Widths where this renderer shows a row at all (the agent-level dialog has no list pane when narrow). */
	widths?: number[];
	/** Rows that compact the shared flag at narrow widths, and the exact marker they compact to. */
	compactFlag?: { at: number; marker: string };
}

const record = (over: Partial<AgentRecord> = {}): AgentRecord =>
	({
		id: "a1",
		type: "general-purpose",
		description: "d",
		status: "running",
		toolUses: 0,
		startedAt: NOW - 12_000,
		lifetimeUsage: { input: 3_200, output: 0, cacheWrite: 0 },
		compactionCount: 0,
		modelFallback: FALLBACK,
		session: { subscribe: () => () => {}, messages: [] } as any,
		...over,
	}) as AgentRecord;

/**
 * Render the above-editor agent widget for one record and return its fallback-flag row.
 *
 * @param rec - The agent record to display.
 * @param width - Terminal columns to render at.
 * @param renderTheme - Theme used for styling; defaults to the plain test theme.
 * @returns The row containing the `[fallback` marker, or the whole render when none is present.
 */
function widgetLine(rec: AgentRecord, width: number, renderTheme = theme): string {
	const widget = new AgentWidget(
		{ listAgents: () => [rec] } as unknown as AgentManager,
		new Map<string, AgentActivity>([[rec.id, { activeTools: new Map(), toolUses: 0, responseText: "", turnCount: 1 }]]),
		undefined,
		() => false,
		() => true,
	);
	let factory: any;
	widget.setUICtx({
		setStatus: () => {},
		setWidget: (_k: string, c: unknown) => {
			factory = c;
		},
	} as any);
	widget.update();
	const lines: string[] = factory({ terminal: { columns: width }, requestRender: () => {} }, renderTheme).render();
	return lines.find((l) => l.includes("[fallback")) ?? lines.join("\n");
}

/**
 * Render the below-editor fleet list for one record and return its flagged row.
 *
 * @param rec - The agent record to display.
 * @param width - Terminal columns to render at.
 * @param renderTheme - Theme used for styling; defaults to the plain test theme.
 * @returns The first row carrying a fallback marker, or the whole render when none is present.
 */
function fleetLine(rec: AgentRecord, width: number, renderTheme = theme): string {
	const fleet = new FleetList(
		{ listAgents: () => [rec], abort: () => true, steer: vi.fn(() => true) } as unknown as AgentManager,
		new Map(),
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		() => true,
	);
	let factory: any;
	fleet.setUICtx({
		setWidget: (_k: string, c: unknown) => {
			factory = c;
		},
		onTerminalInput: () => () => {},
		getEditorText: () => "",
		notify: () => {},
		custom: (() => new Promise(() => {})) as FleetUICtx["custom"],
	} as FleetUICtx);
	fleet.restoreSession(
		[{ type: "custom", customType: FLEET_STATE_ENTRY, data: { version: FLEET_STATE_VERSION, collapsed: false } }],
		() => {},
	);
	fleet.update();
	const lines: string[] = factory(
		{ requestRender: () => {}, terminal: { columns: width, rows: 40 } },
		renderTheme,
	).render(width);
	return lines.find((l) => /\[fallback|\[fb\]|^\s*[●○]\s+!/.test(l)) ?? lines.join("\n");
}

const agentEntry = (over: Partial<WorkflowAgentEntry>): WorkflowAgentEntry =>
	({
		type: "workflow_agent",
		index: 0,
		label: "agent-0",
		phaseIndex: 0,
		state: "done",
		modelNote: NOTE,
		...over,
	}) as WorkflowAgentEntry;

const task: WorkflowCardTask = { status: "running", workflowName: "wf", startTime: NOW };

function dialogInput(
	width: number,
	progress: WorkflowAgentEntry[],
	level: "phases" | "agent" = "phases",
): WorkflowDialogInput {
	return {
		width,
		now: NOW + 1000,
		task,
		progress,
		state: { ...initialWorkflowDialogState(), level },
	} as unknown as WorkflowDialogInput;
}

const notice = (over: Partial<NotificationDetails>): NotificationDetails => ({
	id: "a",
	description: "d",
	status: "completed",
	toolUses: 1,
	turnCount: 1,
	totalTokens: 1,
	durationMs: 1,
	resultPreview: "r",
	...over,
});

describe("bounded wrapped control text", () => {
	it("reserves physical rows for an omission marker while retaining both ends", () => {
		expect(boundedWrappedRows("one", 80, 4, "…")).toEqual(["one"]);
		expect(boundedWrappedRows("first\nsecond\nthird\nfourth\nlast", 80, 4, "…")).toEqual([
			"first",
			"… 2 more lines",
			"fourth",
			"last",
		]);
		expect(boundedWrappedRows("first\nsecond\nthird\nlast", 80, 1, "…")).toEqual(["first", "… 2 more lines", "last"]);
		for (const maxRows of [Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(boundedWrappedRows("first\nsecond\nthird\nlast", 80, maxRows, "…"), String(maxRows)).toEqual([
				"first",
				"… 2 more lines",
				"last",
			]);
		}
	});
});

const TIER_FLAGS: { modelTier: TierDisclosure; flag: string }[] = [
	{
		modelTier: {
			kind: "routed",
			tier: "cheap",
			profile: "router/cheap",
			model: { provider: "router", id: "cheap", name: "Cheap", api: "pi-virtual" },
		},
		flag: "[@cheap]",
	},
	{
		modelTier: {
			kind: "static",
			tier: "cheap",
			member: "fixture/fast",
			model: { provider: "fixture", id: "fast", name: "Fast", api: "openai-completions" },
			skipped: [],
			quotaSignal: true,
		},
		flag: "[@cheap]",
	},
	{ modelTier: { kind: "unavailable", tier: "cheap", tried: ["router/cheap"] }, flag: "[@cheap unavailable]" },
];

it("workflow cards use the actual tier flag ahead of long labels, not a healthy fallback", () => {
	for (const { modelTier, flag } of TIER_FLAGS) {
		for (const width of [40, 80, 120]) {
			const lines = plainWorkflowCardLines(
				layoutWorkflowCard({
					width,
					now: NOW,
					task,
					progress: [agentEntry({ label: UGLY.ascii, modelNote: undefined, modelTier })],
				}),
			);
			const row = lines.find((line) => line.includes(flag));
			expect(row, lines.join("\n")).toBeDefined();
			expect(row).not.toContain("[fallback]");
			if (!row) throw new Error("Missing tier card row");
			expect(row.indexOf(flag)).toBeLessThan(row.indexOf("Z"));
			expect(visibleWidth(row)).toBeLessThanOrEqual(width);
		}
	}
});

it("keeps a routed response without an admission label healthy across every renderer", () => {
	const routedWithoutAdmission: TierDisclosure = {
		...(TIER_FLAGS[0]!.modelTier as Extract<TierDisclosure, { kind: "routed" }>),
		answered: "fixture/fast",
	};
	const switched: TierDisclosure = { ...routedWithoutAdmission, admitted: "fixture/fast", answered: "fixture/safer" };
	expect(hasFallback({ modelTier: routedWithoutAdmission })).toBe(false);
	expect(hasFallback({ modelTier: switched })).toBe(true);

	const neutralCard = layoutWorkflowCard({
		width: 120,
		now: NOW,
		task,
		progress: [agentEntry({ modelTier: routedWithoutAdmission })],
	});
	const warningCard = layoutWorkflowCard({
		width: 120,
		now: NOW,
		task,
		progress: [agentEntry({ modelTier: switched })],
	});
	expect(neutralCard.flat().find((segment) => segment.text.includes("[@cheap]"))).toMatchObject({ color: "dim" });
	expect(warningCard.flat().find((segment) => segment.text.includes("[@cheap]"))).toMatchObject({ color: "warning" });

	const neutralDialog = layoutWorkflowDialog(dialogInput(120, [agentEntry({ modelTier: routedWithoutAdmission })]));
	const warningDialog = layoutWorkflowDialog(dialogInput(120, [agentEntry({ modelTier: switched })]));
	expect(neutralDialog.flat().find((segment) => segment.text.includes("[@cheap]"))).toMatchObject({ color: "dim" });
	expect(warningDialog.flat().find((segment) => segment.text.includes("[@cheap]"))).toMatchObject({ color: "warning" });

	const neutralNotice = strip(
		renderNotification(notice({ modelTier: routedWithoutAdmission }), false, coloredTheme, false).render(120)[0]!,
	);
	const warningNotice = strip(
		renderNotification(notice({ modelTier: switched }), false, coloredTheme, false).render(120)[0]!,
	);
	expect(neutralNotice).toContain("dim:[@cheap]");
	expect(neutralNotice).not.toContain("warning:");
	expect(warningNotice).toContain("warning:[@cheap]");
	expect(
		groupSummary([notice({ modelTier: routedWithoutAdmission }), notice({ modelTier: switched })], coloredTheme),
	).toContain("warning:[@cheap]");

	const details = {
		displayName: "x",
		description: "d",
		subagentType: "x",
		toolUses: 0,
		tokens: "",
		durationMs: 0,
		status: "completed",
		agentId: "a1",
		modelTier: routedWithoutAdmission,
	} as any;
	const row = new AgentResultView(
		details,
		"",
		false,
		{ getRecord: () => undefined, getActivity: () => undefined, showCost: () => false },
		coloredTheme,
	)
		.render(120)
		.join("\n");
	expect(strip(row)).toContain("dim:[@cheap]");
	expect(strip(row)).not.toContain("warning:");

	const tierRecord = record({ modelFallback: undefined, modelTier: routedWithoutAdmission });
	expect(strip(widgetLine(tierRecord, 120, coloredTheme))).toContain("dim:[@cheap]");
	expect(strip(fleetLine(tierRecord, 120, coloredTheme))).toContain("dim:[@cheap]");
});

it("drops a healthy tier flag that does not fit, and keeps [fb] for a fallback that happened", () => {
	const healthy = TIER_FLAGS[0]!.modelTier as Extract<TierDisclosure, { kind: "routed" }>;
	const switched: TierDisclosure = { ...healthy, admitted: "fixture/fast", answered: "fixture/safer" };
	const SHORTENED = /\[fb\]|!|\[@/;

	const fleetRow = (modelTier: TierDisclosure, width: number) =>
		strip(fleetLine(record({ modelFallback: undefined, modelTier, description: "Audit the parser" }), width))
			.split("\n")
			.find((line) => line.includes("▶"));
	expect(fleetRow(healthy, 120)).toContain("[@cheap]");
	// A narrow row draws no flag for a healthy tier, and a fallback's flag whole while it fits.
	expect(fleetRow(healthy, 40)).toBeDefined();
	expect(fleetRow(healthy, 40)).not.toMatch(SHORTENED);
	expect(fleetRow(switched, 40)).toContain("[@cheap]");
	expect(fleetRow(switched, 24)).toMatch(/\[fb\]|!/);

	const dialogRow = (modelTier: TierDisclosure, width: number) =>
		plainWorkflowDialogLines(
			layoutWorkflowDialog(dialogInput(width, [agentEntry({ label: "ZZ", modelNote: undefined, modelTier })], "agent")),
		).find((line) => line.includes("❯"));
	expect(dialogRow(healthy, 100)).toContain("❯ ✔ [@cheap] ZZ ");
	expect(dialogRow(healthy, 40)).toContain("❯ ✔ ZZ");
	expect(dialogRow(healthy, 40)).not.toMatch(SHORTENED);
	expect(dialogRow(switched, 40)).toContain("❯ ✔ [fb]");

	const details = (modelTier: TierDisclosure) => ({ status: "completed", agentId: "a1", modelTier });
	const rowAt = (modelTier: TierDisclosure, width: number) =>
		strip(
			agentRowSummary(
				{
					displayName: "x",
					description: "d",
					subagentType: "x",
					toolUses: 0,
					tokens: "",
					...details(modelTier),
				} as any,
				{ getRecord: () => undefined, getActivity: () => undefined, showCost: () => false },
				theme,
				NOW,
				width,
			),
		);
	expect(rowAt(healthy, 40)).toContain("[@cheap]");
	expect(rowAt(healthy, 6)).not.toMatch(SHORTENED);
	expect(rowAt(healthy, 6)).toContain("✓");
	expect(rowAt(switched, 6)).toMatch(/\[fb\]|!/);
});

it.each([
	["running", {}],
	["finished", { status: "completed", completedAt: NOW }],
] as const)("fits the tier flag whole on a %s widget row", (_name, over) => {
	const healthy = TIER_FLAGS[0]!.modelTier as Extract<TierDisclosure, { kind: "routed" }>;
	const switched: TierDisclosure = { ...healthy, admitted: "fixture/fast", answered: "fixture/safer" };
	const rowAt = (modelTier: TierDisclosure, width: number) =>
		strip(
			widgetLine(record({ modelFallback: undefined, modelTier, description: "Audit the parser", ...over }), width),
		).split("\n")[1]!;
	// The agent's name as the full row writes it, between the flag and the description.
	const name = /\[@cheap\] (.+?) {2}Audit/.exec(rowAt(healthy, 120))![1]!;
	const lead = rowAt(healthy, 120).indexOf("[@cheap]");
	const whole = lead + "[@cheap] ".length + name.length + "...".length;
	// A healthy tier's flag is drawn beside the whole name, and gives way to it below that.
	expect(rowAt(healthy, whole)).toContain(`[@cheap] ${name}...`);
	expect(rowAt(healthy, whole - 1)).not.toContain("[");
	expect(rowAt(healthy, whole - 1).slice(lead)).toMatch(new RegExp(`^${name.slice(0, 4)}`));
	for (let width = 4; width <= 120; width++) {
		const quiet = rowAt(healthy, width);
		expect(quiet, `${width}: ${quiet}`).not.toMatch(/\[fb\]|!|\[@(?!cheap\] )/);
		expect(quiet.includes("[@cheap]"), `${width}: ${quiet}`).toBe(width >= whole);
		// A flag that warns is never cut: whole, then `[fb]`, then `!`.
		const warned = rowAt(switched, width);
		expect(warned, `${width}: ${warned}`).toContain(width >= 8 ? "[@cheap]" : "[fb]");
		expect(visibleWidth(warned)).toBeLessThanOrEqual(width);
	}
	expect(rowAt(switched, 3)).toBe("!");
});

it("fits the tier flag whole in both workflow dialog panes", () => {
	const healthy = TIER_FLAGS[0]!.modelTier as Extract<TierDisclosure, { kind: "routed" }>;
	const switched: TierDisclosure = { ...healthy, admitted: "fixture/fast", answered: "fixture/safer" };
	const rowAt = (level: "phases" | "agent", modelTier: TierDisclosure, width: number) => {
		const entry = agentEntry({ label: "audit", modelNote: undefined, modelTier, durationMs: 4000 });
		const lines = plainWorkflowDialogLines(layoutWorkflowDialog(dialogInput(width, [entry], level)));
		// The overview lists agents in the right pane, the subview in the left; both rows carry the tick.
		const row = lines.find((line) => line.includes("❯") && (level === "agent" || line.includes("4s")));
		for (const line of lines) expect(line, `${width}: ${line}`).not.toContain("\x1b");
		return level === "agent" ? row?.split("│")[1] : row?.split("│")[2];
	};
	// The phase overview: the flag yields to the label and its right-aligned duration.
	expect(rowAt("phases", healthy, 29)).toBe(" ❯ ✔ aud… 4s ");
	expect(rowAt("phases", healthy, 30)).toBe(" ❯ ✔ audit 4s ");
	expect(rowAt("phases", healthy, 43)).toBe(" ❯ ✔ audit         4s ");
	expect(rowAt("phases", healthy, 44)).toBe(" ❯ ✔ [@cheap] audit 4s ");
	// A route that switched warns: it degrades whole and the label is cut around it with an ellipsis.
	expect(rowAt("phases", switched, 24)).toBe(" ❯ ✔ ! 4s ");
	expect(rowAt("phases", switched, 28)).toBe(" ❯ ✔ ! … 4s ");
	expect(rowAt("phases", switched, 29)).toBe(" ❯ ✔ [fb] 4s ");
	expect(rowAt("phases", switched, 34)).toBe(" ❯ ✔ [fb] a… 4s ");
	expect(rowAt("phases", switched, 35)).toBe(" ❯ ✔ [@cheap] 4s ");
	expect(rowAt("phases", switched, 44)).toBe(" ❯ ✔ [@cheap] audit 4s ");
	// The agent list of the subview follows the same rule.
	expect(rowAt("agent", healthy, 54)).toBe(" ❯ ✔ audit    ");
	expect(rowAt("agent", healthy, 100)).toMatch(/^ ❯ ✔ audit +$/);
	expect(rowAt("agent", switched, 48)).toBe(" ❯ ✔ [fb] a…");
	expect(rowAt("agent", switched, 56)).toBe(" ❯ ✔ [@cheap] …");
	for (const level of ["phases", "agent"] as const) {
		for (let width = 12; width <= 120; width++) {
			const quiet = rowAt(level, healthy, width) ?? "";
			// Whole beside a whole label, or not drawn: never a fragment, never a fallback mark.
			expect(quiet, `${level} ${width}`).not.toMatch(/\[fb\]|!|\[@(?!cheap\] audit)/);
			const warned = rowAt(level, switched, width) ?? "";
			expect(warned, `${level} ${width}`).not.toMatch(/\[@(?!cheap\])|\[f(?!b\])|\[$|\[…/);
			// From the first width with a column after the row's glyph, the warning is always there.
			if (/✔ (?!4s )\S/.test(warned)) expect(warned, `${level} ${width}`).toMatch(/✔ (\[@cheap\]|\[fb\]|!)/);
		}
	}
});

it("individual and grouped notices distinguish tiers, outcome and real fallback counts", () => {
	for (const { modelTier, flag } of TIER_FLAGS) {
		const member = notice({ description: UGLY.ascii, modelTier });
		const individual = strip(renderNotification(member, false, theme, false).render(120)[0]!);
		expect(individual).toContain(flag);
		expect(individual).not.toContain("[fallback]");
		const grouped = groupSummary([member, notice({ modelTier }), notice({ modelNote: NOTE })], theme);
		expect(grouped).toContain(flag.replace("]", " x2]"));
		expect(grouped).toContain("[fallback]");
		expect(grouped).not.toContain("[fallback x3]");
		expect(grouped.indexOf(flag.replace("]", " x2]"))).toBeLessThan(grouped.indexOf("Z"));
	}
	const mixed = groupSummary(
		[notice({ modelTier: TIER_FLAGS[0]!.modelTier }), notice({ modelTier: { kind: "unmapped", tier: "deep" } })],
		theme,
	);
	expect(mixed).toContain("[@cheap]");
	expect(mixed).toContain("[@deep unmapped]");
	expect(mixed).not.toContain("[fallback");
});

const CASES: Case[] = [
	{
		name: "notice (individual)",
		render: (u, w) => renderNotification(notice({ description: u, modelNote: NOTE }), false, theme, true).render(w)[0]!,
	},
	{
		name: "notice (group, fallback member last)",
		render: (u, w) => {
			const members = [
				notice({ id: "a", description: u }),
				notice({ id: "b", description: u }),
				notice({ id: "c", description: "last", modelNote: NOTE }),
			];
			return (
				renderNotification({ ...members[0]!, others: members.slice(1) }, false, theme, true).render(w)[0]! +
				groupSummary.name.slice(0, 0)
			);
		},
	},
	{ name: "agent widget (running)", render: (u, w) => widgetLine(record({ description: u }), w) },
	{
		name: "agent widget (finished)",
		render: (u, w) => widgetLine(record({ description: u, status: "completed", completedAt: NOW }), w),
	},
	{
		name: "agent row summary (error)",
		render: (u, w) => {
			const rec = record({ status: "error", error: u });
			const details = {
				displayName: "x",
				description: "d",
				subagentType: "x",
				toolUses: 0,
				tokens: "",
				durationMs: 0,
				status: "error",
				agentId: "a1",
				error: u,
				modelFallback: FALLBACK,
			} as any;
			return new AgentResultView(
				details,
				"",
				false,
				{ getRecord: () => rec, getActivity: () => undefined, showCost: () => false },
				theme,
			).render(w)[0]!;
		},
	},
	{
		name: "agent row tags line (expanded, long model)",
		render: (u, w) => {
			const details = {
				displayName: "x",
				description: "d",
				subagentType: "x",
				toolUses: 0,
				tokens: "",
				durationMs: 0,
				status: "completed",
				agentId: "a1",
				modelName: u,
				modelFallback: FALLBACK,
			} as any;
			const lines = new AgentResultView(
				details,
				"",
				true,
				{ getRecord: () => undefined, getActivity: () => undefined, showCost: () => false },
				theme,
			).render(w);
			return lines.find((l) => l.includes("↳")) ?? lines.join("\n");
		},
	},
	{
		name: "workflow card agent row",
		render: (u, w) =>
			plainWorkflowCardLines(
				layoutWorkflowCard({ width: w, now: NOW + 1000, task, progress: [agentEntry({ label: u })] }),
			).find((l) => l.includes("[fallback")) ?? "",
	},
	{
		name: "workflow dialog agent list row",
		render: (u, w) =>
			plainWorkflowDialogLines(layoutWorkflowDialog(dialogInput(w, [agentEntry({ label: u })]))).find((l) =>
				l.includes("[fallback"),
			) ?? "",
	},
	{
		name: "workflow dialog agent list row (agent level)",
		compactFlag: { at: 40, marker: "[fb]" },
		render: (u, w) =>
			plainWorkflowDialogLines(layoutWorkflowDialog(dialogInput(w, [agentEntry({ label: u })], "agent"))).find((l) =>
				l.includes("❯"),
			) ?? "",
	},
	{
		name: "conversation viewer invocation row",
		render: (u, w) => {
			const viewer = new ConversationViewer(
				{ terminal: { rows: 30, columns: w }, requestRender: vi.fn() } as any,
				{
					messages: [],
					subscribe: vi.fn(() => vi.fn()),
					dispose: vi.fn(),
					getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheWrite: 0 } }),
				} as any,
				record({ invocation: { modelId: u, modelName: "m" } }),
				undefined,
				theme,
				vi.fn(),
			);
			const lines = viewer.render(w);
			return lines.find((l) => l.includes("↳")) ?? lines.join("\n");
		},
	},
	{
		name: "fleet list row",
		render: (u, w) => fleetLine(record({ description: u, invocation: { modelName: u } }), w),
	},
];

describe("every renderer keeps a leading [fallback] flag that unbounded text cannot hide", () => {
	for (const c of CASES) {
		for (const [kind, ugly] of Object.entries(UGLY)) {
			for (const width of c.widths ?? [40, 80, 120]) {
				it(`${c.name} / ${kind} / ${width} cols`, () => {
					const line = c.render(ugly, width);
					const text = strip(line);
					const flagAt = text.indexOf(c.compactFlag && width <= c.compactFlag.at ? c.compactFlag.marker : "[fallback]");
					expect(flagAt, `flag missing in: ${JSON.stringify(text)}`).toBeGreaterThanOrEqual(0);
					const marker = strip(ugly)[0]!;
					const markerAt = text.indexOf(marker);
					if (markerAt >= 0)
						expect(flagAt, `flag after unbounded text: ${JSON.stringify(text)}`).toBeLessThan(markerAt);
					expect(visibleWidth(line), JSON.stringify(text)).toBeLessThanOrEqual(width);
				});
			}
		}
	}

	it("the workflow dialog detail pane wraps a note that fits", () => {
		const longNote = `Note: configured model "${"Q".repeat(60)}" did not resolve; running on parent model anthropic/x.`;
		const lines = plainWorkflowDialogLines(
			layoutWorkflowDialog(dialogInput(70, [agentEntry({ modelNote: longNote })], "agent")),
		);
		const joined = lines.map((l) => l.replace(/[^A-Za-z]/g, "")).join("");
		expect(joined).toContain("Q".repeat(60));
		for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(70);
	});

	it("keeps the workflow-dialog fallback disclosure intact at narrow render widths", () => {
		// The selected row's pane ends at the divider; the flag degrades whole and the label keeps what remains.
		const expected: [number, string][] = [
			[40, "❯ ✔ [fb] │"],
			[46, "❯ ✔ [fb] Z…"],
			[60, "❯ ✔ [fallback] │"],
			[80, "❯ ✔ [fallback] Z…"],
		];
		for (const [width, row] of expected) {
			const lines = plainWorkflowDialogLines(
				layoutWorkflowDialog(dialogInput(width, [agentEntry({ label: UGLY.ascii })], "agent")),
			);
			const listRow = lines.find((l) => l.includes("❯ ✔"));
			expect(listRow, `${width} columns:\n${lines.join("\n")}`).toContain(row);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("separates a compact-pane flag from its label with exactly one space", () => {
		// Agent level always renders the compact list pane: 46 degrades the flag, 100 keeps it whole.
		for (const [width, row] of [
			[46, "❯ ✔ [fb] ZZ│"],
			[100, "❯ ✔ [fallback] ZZ│"],
		] as const) {
			const lines = plainWorkflowDialogLines(
				layoutWorkflowDialog(dialogInput(width, [agentEntry({ label: "ZZ" })], "agent")),
			);
			expect(
				lines.find((l) => l.includes("❯")),
				`${width} columns:\n${lines.join("\n")}`,
			).toContain(row);
		}
	});

	it("keeps a long note's ending inside the minimum-height detail pane", () => {
		// Status, stats and the four-row note fill exactly MIN_PANE_BODY_ROWS.
		const ending = "ENDING-SENTINEL";
		const entry = agentEntry({
			modelNote: `Note: ${"Q".repeat(2000)} ${ending}`,
			thinking: "low",
			tokens: 1200,
			toolCalls: 3,
			durationMs: 4000,
		});
		for (const width of [40, 80]) {
			const lines = plainWorkflowDialogLines(
				layoutWorkflowDialog({ ...dialogInput(width, [entry], "agent"), bodyRows: MIN_PANE_BODY_ROWS }),
			);
			const body = lines.filter((l) => l.includes("│"));
			expect(body, `${width} columns:\n${lines.join("\n")}`).toHaveLength(MIN_PANE_BODY_ROWS);
			expect(body.at(-1), `${width} columns:\n${lines.join("\n")}`).toContain(ending);
		}
	});

	it("middle-elides a long workflow-dialog note without losing its ending", () => {
		const ending = "ENDING-SENTINEL";
		const longNote = `Note: ${"Q".repeat(2000)} ${ending}`;
		for (const width of [40, 60, 80]) {
			const lines = plainWorkflowDialogLines(
				layoutWorkflowDialog(dialogInput(width, [agentEntry({ modelNote: longNote })], "agent")),
			);
			expect(lines.join("\n"), `${width} columns`).toContain(ending);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});
});
