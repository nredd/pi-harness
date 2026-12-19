import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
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
		// the indent of collapsed tool activity and no background behind it.
		expect(collapsed).toMatch(/^ {3}▸ plan question · Scope → Narrow\s*$/m);
		expect(collapsed).not.toMatch(/^ Scope → Narrow/m);
		expect(collapsed).toMatch(/^ {3}▸ plan proposed · Tiny plan\s*$/m);
		// One muted foreground up to the separator, then the outcome as the row's only accent.
		const tones = (label: string, outcome: string) => {
			const row = host.viewport().findIndex((line) => line.includes(`${label} · ${outcome}`));
			const cells = host.terminal.getStyledLine(row).filter((cell) => cell.text.trim());
			const tone = (from: number, to: number) => [
				...new Set(
					cells.slice(from, to).map((cell) => `${cell.foregroundMode}:${cell.foreground}:${Boolean(cell.bold)}`),
				),
			];
			const split = [...`▸${label}·`.replaceAll(" ", "")].length;
			return [tone(0, split), tone(split, cells.length)];
		};
		for (const [label, outcome] of [
			["plan question", "Scope → Narrow"],
			["plan proposed", "Tiny plan"],
		] as const) {
			const [muted, accent] = tones(label, outcome);
			expect([muted?.length, accent?.length], label).toEqual([1, 1]);
			expect(muted?.[0], label).toMatch(/:false$/);
			expect(accent, label).not.toEqual(muted);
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
		const [arrow, title] = tones("plan question", "Scope → Narrow");
		expect(arrow?.length).toBeGreaterThan(1);
		expect(
			arrow?.some((tone) => tone.endsWith(":true")),
			String(title),
		).toBe(true);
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
