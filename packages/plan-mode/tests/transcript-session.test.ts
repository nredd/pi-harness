import { stripVTControlCharacters } from "node:util";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { expect, test } from "vitest";
import { complete, planFactory, QUESTION, SessionFixture, state } from "./fixtures/session-support.ts";

/** Transcript after the real user prompt, ending before the next user turn/editor rule. */
function transcript(rows: string[]): string[] {
	const start = rows.findIndex((row) => /^\s*go\s*$/.test(row));
	expect(start, rows.join("\n")).toBeGreaterThanOrEqual(0);
	const end = rows.findIndex((row, index) => index > start && /^─{20,}$/.test(row.trim()));
	expect(end, rows.join("\n")).toBeGreaterThan(start);
	return rows.slice(start + 1, end);
}

test("Show reads a proposal without posting it or expanding the rest of the transcript", async () => {
	const fixture = new SessionFixture();
	const questionMounted = deferred<void>();
	const readyMounted = deferred<void>();
	const fromChooser = deferred<void>();
	const fromCommand = deferred<void>();
	const savedMenu = deferred<void>();
	const fromSavedMenu = deferred<void>();
	const mounts = [questionMounted, readyMounted, fromChooser, fromCommand, savedMenu, fromSavedMenu];
	const observe: ExtensionFactory = (pi) => {
		pi.on("session_start", (_event, ctx) => {
			const custom = ctx.ui.custom.bind(ctx.ui);
			ctx.ui.custom = (factory, options) =>
				custom((...args) => {
					const component = factory(...args);
					mounts.shift()?.resolve();
					return component;
				}, options);
		});
	};
	const host = await createInteractiveHarness({
		cwd: fixture.root,
		columns: 140,
		rows: 90,
		// The stock host registers no tools unless named; the scenario drives both Plan tools.
		allowedToolNames: ["plan_mode_question", "plan_mode_complete"],
		settings: { retry: { enabled: false } },
		extensionFactories: [planFactory, observe],
	});
	try {
		await host.harness.session.prompt("/plan start");
		host.harness.setResponses([toolCall("plan_mode_question", { questions: [QUESTION] }), complete("Tiny plan")]);
		const run = host.harness.session.prompt("go");
		await questionMounted.promise;
		await host.settle();
		expect(host.viewport().join("\n")).toContain("Narrow");
		host.input("\r");
		await host.settle();
		// The current questionnaire reviews its single answer before submission.
		host.input("\r");
		await readyMounted.promise;
		await host.settle();
		expect(host.viewport().join("\n").toLowerCase()).toContain("tiny plan");
		// Choosing Show should open the document immediately, with tools still collapsed.
		host.input("\r");
		await Promise.race([run, fromChooser.promise]);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("Do the Tiny plan thing.");
		host.input("\x1b");
		await run;
		await host.settle();
		expect(state(host.harness).enabled).toBe(true);
		expect(state(host.harness).latestPlan).toContain("# Tiny plan");
		expect(state(host.harness).awaitingAction).toBe(true);
		const entries = host.harness.sessionManager.getBranch();
		expect(
			entries.filter((entry) => entry.type === "custom_message" && entry.customType === "proposed-plan"),
		).toHaveLength(0);
		const show = host.harness.session.prompt("/plan show");
		await Promise.race([show, fromCommand.promise]);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("Do the Tiny plan thing.");
		host.input("\x03");
		await show;
		await host.settle();
		expect(host.harness.sessionManager.getBranch()).toEqual(entries);
		const collapsed = transcript(host.viewport()).join("\n");
		// renderShell: "self" collapses each Plan tool to 1 quiet line with zero duplicated result row:
		// the indent and status bullet of collapsed tool activity.
		expect(collapsed).toMatch(/^ {3}● plan question · Scope → Narrow\s*$/m);
		expect(collapsed).not.toMatch(/^ Scope → Narrow/m);
		expect(collapsed).toMatch(/^ {3}● plan proposed · Tiny plan\s*$/m);
		// A colored bullet, one muted foreground up to the separator, then the outcome as the accent.
		const tones = (label: string, outcome: string) => {
			const row = host.viewport().findIndex((line) => line.includes(`${label} · ${outcome}`));
			const cells = host.terminal.getStyledLine(row).filter((cell) => cell.text.trim());
			const tone = (from: number, to: number) => [
				...new Set(
					cells.slice(from, to).map((cell) => `${cell.foregroundMode}:${cell.foreground}:${Boolean(cell.bold)}`),
				),
			];
			const split = [...`▸${label}·`.replaceAll(" ", "")].length;
			return [tone(0, 1), tone(1, split), tone(split, cells.length)];
		};
		for (const [label, outcome] of [
			["plan question", "Scope → Narrow"],
			["plan proposed", "Tiny plan"],
		] as const) {
			const [bullet, muted, accent] = tones(label, outcome);
			expect([bullet?.length, muted?.length, accent?.length], label).toEqual([1, 1, 1]);
			expect(muted?.[0], label).toMatch(/:false$/);
			expect(accent, label).not.toEqual(muted);
			expect([muted, accent], label).not.toContainEqual(bullet);
		}
		expect(collapsed).not.toMatch(/^ Tiny plan\s*$/m);
		expect(collapsed).not.toContain("Proposed Plan · Tiny plan");
		expect(collapsed).not.toContain("Do the Tiny plan thing");
		// Ctrl+O is stock's expansion toggle: ▾ headers plus full questionnaire and full plan.
		host.input("\x0f");
		await host.settle();
		const expanded = transcript(host.viewport()).join("\n");
		expect(expanded).toMatch(/^ ▾ plan question · Scope → Narrow\s*$/m);
		expect(expanded).toContain("Scope: How wide?");
		expect(expanded).toMatch(/● Narrow -- Smallest diff\./);
		expect(expanded).toMatch(/○ Wide -- Everything\./);
		expect(expanded).toMatch(/^ ▾ plan proposed\s*$/m);
		// Expanded rows stay cards: the header sits at the padding column with its bold title.
		const [, title] = tones("plan question", "Scope → Narrow");
		expect(title?.some((tone) => tone.endsWith(":true"))).toBe(true);
		expect(expanded).not.toContain("Proposed Plan");
		expect(expanded.match(/^\s*Tiny plan\s*$/gm), expanded).toHaveLength(1);
		expect(expanded.match(/- Do the Tiny plan thing\./g)).toHaveLength(1);
		// Show from a menu opens the viewer in its place, and no menu returns afterwards.
		await host.harness.session.prompt("/plan save");
		const menu = host.harness.session.prompt("/plan");
		await Promise.race([menu, savedMenu.promise]);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("Show saved plan");
		host.input("\r");
		await Promise.race([menu, fromSavedMenu.promise]);
		await host.settle();
		const viewer = host.viewport().join("\n");
		expect(viewer).toContain("Saved Plan");
		expect(viewer).not.toContain("Show saved plan");
		host.input("\x1b");
		await menu;
		await host.settle();
		expect(host.viewport().join("\n")).not.toContain("Show saved plan");
		expect(
			host.harness.sessionManager
				.getBranch()
				.some((entry) => entry.type === "custom_message" && entry.customType === "proposed-plan"),
		).toBe(false);
	} finally {
		await host.dispose();
		fixture.cleanup();
	}
});

test("The ready chooser lists its actions down the screen and takes the reminder's place", async () => {
	const fixture = new SessionFixture();
	const opened = deferred<void>();
	const observe: ExtensionFactory = (pi) => {
		pi.on("session_start", (_event, ctx) => {
			const custom = ctx.ui.custom.bind(ctx.ui);
			ctx.ui.custom = (factory, options) =>
				custom((...args) => {
					const component = factory(...args);
					opened.resolve();
					return component;
				}, options);
		});
	};
	const host = await createInteractiveHarness({
		cwd: fixture.root,
		columns: 80,
		rows: 40,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete"],
		settings: { retry: { enabled: false } },
		extensionFactories: [planFactory, observe],
	});
	const REMINDER = "Plan ready — /plan to implement, save, revise, or exit";
	/** The chooser's painted rows, from its heading down. */
	const chooser = (count: number) => {
		const rows = host.viewport().map((row) => row.trimEnd());
		const start = rows.findIndex((row) => /^Plan ready(?: \d\/8)? {2,}↑↓ move/u.test(row));
		expect(start, rows.join("\n")).toBeGreaterThanOrEqual(0);
		return rows.slice(start, start + count);
	};
	try {
		await host.harness.session.prompt("/plan start");
		host.harness.setResponses([complete("Tiny plan")]);
		const run = host.harness.session.prompt("go");
		await opened.promise;
		await host.settle();
		expect(chooser(14)).toEqual([
			"Plan ready            ↑↓ move · 1-8 pick · enter select · esc stay · ctrl+g edit",
			"› 1  Show latest proposed plan   Read the plan in a viewer",
			"",
			"  2  Implement here              Build in this session, keeping the conversation",
			"  3  Start fresh and implement   Build in a new session with only the plan",
			"",
			"  4  Export plan…                Write the plan to a Markdown file",
			"  5  Edit plan…                  Revise the plan in your editor",
			"  6  Save for later              Keep the plan and leave Plan mode",
			"",
			"  7  Stay in Plan mode           Keep the plan and continue planning",
			"",
			"  8  Discard plan and exit       Drop the plan and leave Plan mode",
			// Stock's footer elides a working directory wider than the terminal, as macOS temp paths are.
			stripVTControlCharacters(truncateToWidth(fixture.root, 80, "...")),
		]);
		// The chooser is the one readiness cue while it is open.
		expect(host.viewport().join("\n")).not.toContain(REMINDER);
		// Eleven rows leave six inside the chooser's allowance: the list scrolls beneath its heading, and
		// the host clips nothing off the bottom.
		host.resize(80, 11);
		await host.settle();
		const below = (rows: string[]) => rows.map((row) => row.slice(0, 30).trimEnd());
		expect(below(chooser(7))).toEqual([
			"Plan ready 1/8        ↑↓ move",
			"› 1  Show latest proposed plan",
			"  2  Implement here",
			"  3  Start fresh and implement",
			"  4  Export plan…",
			"  5  Edit plan…",
			fixture.root.slice(0, 30),
		]);
		for (let press = 0; press < 3; press++) host.input("\x1b[B");
		await host.settle();
		expect(below(chooser(6)).slice(1)).toEqual([
			"  1  Show latest proposed plan",
			"  2  Implement here",
			"  3  Start fresh and implement",
			"› 4  Export plan…",
			"  5  Edit plan…",
		]);
		// A digit runs its row, except the one that discards the plan: that row is only selected.
		host.input("8");
		await host.settle();
		expect(state(host.harness).latestPlan).toContain("# Tiny plan");
		expect(below(chooser(7))).toEqual([
			"Plan ready 8/8        ↑↓ move",
			"  4  Export plan…",
			"  5  Edit plan…",
			"  6  Save for later",
			"  7  Stay in Plan mode",
			"› 8  Discard plan and exit",
			fixture.root.slice(0, 30),
		]);
		expect(host.wrappedRows()).toEqual([]);
		// A click past the end of a row's text still picks that row.
		const stay = host.viewport().findIndex((row) => row.startsWith("  7  Stay in Plan mode"));
		await host.click(78, stay);
		await run;
		await host.settle();
		expect(state(host.harness).latestPlan).toContain("# Tiny plan");
		expect(state(host.harness).enabled).toBe(true);
		expect(state(host.harness).awaitingAction).toBe(true);
		// Dismissed, the chooser hands the cue back to the reminder.
		expect(host.viewport().join("\n")).toContain(REMINDER);
		expect(host.viewport().join("\n")).not.toContain("Discard plan and exit");
	} finally {
		await host.dispose();
		fixture.cleanup();
	}
});

test("The ready chooser keeps its heading and selection above a footer taller than stock's", async () => {
	const fixture = new SessionFixture();
	const opened = deferred<void>();
	// Two rows, a quota row and a status row: one more than stock draws.
	const FOOTER = ["project", "usage", "quota", "statuses"];
	const observe: ExtensionFactory = (pi) => {
		pi.on("session_start", (_event, ctx) => {
			ctx.ui.setFooter(() => ({ render: () => FOOTER, invalidate() {} }));
			const custom = ctx.ui.custom.bind(ctx.ui);
			ctx.ui.custom = (factory, options) =>
				custom((...args) => {
					const component = factory(...args);
					opened.resolve();
					return component;
				}, options);
		});
	};
	const host = await createInteractiveHarness({
		cwd: fixture.root,
		columns: 80,
		rows: 10,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete"],
		settings: { retry: { enabled: false } },
		extensionFactories: [planFactory, observe],
	});
	/** Every painted row under the one transcript row, cut to the chooser's label column. */
	const dock = () =>
		host
			.viewport()
			.slice(1)
			.map((row) => row.slice(0, 30).trimEnd());
	try {
		await host.harness.session.prompt("/plan start");
		host.harness.setResponses([complete("Tiny plan")]);
		const run = host.harness.session.prompt("go");
		await opened.promise;
		await host.settle();
		expect(dock()).toEqual([
			"Plan ready 1/8        ↑↓ move",
			"› 1  Show latest proposed plan",
			"  2  Implement here",
			"  3  Start fresh and implement",
			"  4  Export plan…",
			...FOOTER,
		]);
		// The last row is the one the host would clip first.
		host.input("8");
		await host.settle();
		expect(dock()).toEqual([
			"Plan ready 8/8        ↑↓ move",
			"  5  Edit plan…",
			"  6  Save for later",
			"  7  Stay in Plan mode",
			"› 8  Discard plan and exit",
			...FOOTER,
		]);
		host.input("\x1b");
		await run;
		expect(state(host.harness).latestPlan).toContain("# Tiny plan");
	} finally {
		await host.dispose();
		fixture.cleanup();
	}
});

test("/plan reopens the ready chooser a proposal opened", async () => {
	const fixture = new SessionFixture();
	const mounts = [deferred<void>(), deferred<void>(), deferred<void>()];
	const [proposed, reopened, selector] = mounts;
	let mounted = 0;
	const observe: ExtensionFactory = (pi) => {
		pi.on("session_start", (_event, ctx) => {
			const custom = ctx.ui.custom.bind(ctx.ui);
			ctx.ui.custom = (factory, options) =>
				custom((...args) => {
					const component = factory(...args);
					mounts[mounted++]?.resolve();
					return component;
				}, options);
		});
	};
	const host = await createInteractiveHarness({
		cwd: fixture.root,
		columns: 140,
		rows: 40,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete"],
		settings: { retry: { enabled: false } },
		extensionFactories: [planFactory, observe],
	});
	const REMINDER = "Plan ready — /plan to implement, save, revise, or exit";
	/** The chooser's painted rows, from its heading to the row above the footer. */
	const chooser = () => {
		const rows = host.viewport().map((row) => row.trimEnd());
		const start = rows.findIndex((row) => /^Plan ready {2,}↑↓ move/u.test(row));
		expect(start, rows.join("\n")).toBeGreaterThanOrEqual(0);
		const end = rows.findIndex((row, index) => index > start && row.includes("Discard plan and exit"));
		return rows.slice(start, end + 1);
	};
	try {
		await host.harness.session.prompt("/plan start");
		host.harness.setResponses([complete("Tiny plan")]);
		const run = host.harness.session.prompt("go");
		await proposed?.promise;
		await host.settle();
		const atProposal = chooser();
		expect(atProposal).toEqual([
			`Plan ready${" ".repeat(72)}↑↓ move · 1-8 pick · enter select · esc stay · ctrl+g edit`,
			"› 1  Show latest proposed plan   Read the plan in a viewer",
			"",
			"  2  Implement here              Build in this session, keeping the conversation",
			"  3  Start fresh and implement   Build in a new session with only the plan",
			"",
			"  4  Export plan…                Write the plan to a Markdown file",
			"  5  Edit plan…                  Revise the plan in your editor",
			"  6  Save for later              Keep the plan and leave Plan mode",
			"",
			"  7  Stay in Plan mode           Keep the plan and continue planning",
			"",
			"  8  Discard plan and exit       Drop the plan and leave Plan mode",
		]);
		host.input("\x1b");
		await run;
		await host.settle();
		expect(host.viewport().join("\n")).not.toContain("Discard plan and exit");
		expect(host.viewport().join("\n")).toContain(REMINDER);

		const menu = host.harness.session.prompt("/plan");
		await Promise.race([menu, reopened?.promise]);
		await host.settle();
		expect(mounted).toBe(2);
		// The same rows, with no status block and no stock selector above or below them.
		expect(chooser()).toEqual(atProposal);
		const screen = host.viewport().join("\n");
		expect(screen).not.toContain("Plan policy allows");
		expect(screen).not.toContain("Plan mode is active");
		expect(screen).not.toContain("navigate");
		expect(screen).not.toContain(REMINDER);
		// A narrow terminal follows the chooser's sizing: the descriptions and two hints go.
		host.resize(54, 40);
		await host.settle();
		expect(chooser()).toEqual([
			"Plan ready           ↑↓ move · enter select · esc stay",
			"› 1  Show latest proposed plan",
			"",
			"  2  Implement here",
			"  3  Start fresh and implement",
			"",
			"  4  Export plan…",
			"  5  Edit plan…",
			"  6  Save for later",
			"",
			"  7  Stay in Plan mode",
			"",
			"  8  Discard plan and exit",
		]);
		expect(host.wrappedRows()).toEqual([]);
		// The discard digit still only selects its row.
		host.input("8");
		await host.settle();
		expect(chooser().at(-1)).toBe("› 8  Discard plan and exit");
		expect(state(host.harness).latestPlan).toContain("# Tiny plan");
		// Escape stays, as it does at the proposal.
		host.input("\x1b");
		await menu;
		await host.settle();
		expect(state(host.harness).enabled).toBe(true);
		expect(state(host.harness).latestPlan).toContain("# Tiny plan");
		expect(host.viewport().join("\n")).toContain(REMINDER);
		expect(host.viewport().join("\n")).not.toContain("Discard plan and exit");

		// The frozen policy is listed in Plan settings while the workflow is active.
		const settings = host.harness.session.prompt("/plan settings");
		await Promise.race([settings, selector?.promise]);
		await host.settle();
		expect(host.viewport().join("\n")).toMatch(/Active Plan policy allows: [a-z_, ]+\./u);
		host.input("\x1b");
		await settings;
	} finally {
		await host.dispose();
		fixture.cleanup();
	}
});
