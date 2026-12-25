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
import { hasFallback } from "../../src/ui/fallback-flag.ts";
import { FleetList, type FleetUICtx } from "../../src/ui/fleet-list.ts";
import { FLEET_STATE_ENTRY, FLEET_STATE_VERSION } from "../../src/ui/fleet-state.ts";
import { groupSummary, renderNotification } from "../../src/ui/notification-view.ts";
import { perfHost, viewerSession } from "../fixtures/perf-fixtures.ts";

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
		perfHost,
		{ listAgents: () => [rec], abort: () => true, steer: vi.fn(() => true) } as unknown as AgentManager,
		new Map(),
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

it("keeps a routed response without an admission label healthy across every renderer", () => {
	const routedWithoutAdmission: TierDisclosure = {
		...(TIER_FLAGS[0]!.modelTier as Extract<TierDisclosure, { kind: "routed" }>),
		answered: "fixture/fast",
	};
	const switched: TierDisclosure = { ...routedWithoutAdmission, admitted: "fixture/fast", answered: "fixture/safer" };
	expect(hasFallback({ modelTier: routedWithoutAdmission })).toBe(false);
	expect(hasFallback({ modelTier: switched })).toBe(true);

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
		name: "conversation viewer invocation row",
		render: (u, w) => {
			const viewer = new ConversationViewer(
				perfHost,
				{ terminal: { rows: 30, columns: w }, requestRender: vi.fn() } as any,
				viewerSession([]),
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
			for (const width of [40, 80, 120]) {
				it(`${c.name} / ${kind} / ${width} cols`, () => {
					const line = c.render(ugly, width);
					const text = strip(line);
					const flagAt = text.indexOf("[fallback]");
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
});
