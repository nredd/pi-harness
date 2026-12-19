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

test("real host renders Plan tools and the proposed plan, and Ctrl+O expands them", async () => {
	const fixture = new SessionFixture();
	const questionMounted = deferred<void>();
	const readyMounted = deferred<void>();
	let mounts = 0;
	const observe: ExtensionFactory = (pi) => {
		pi.on("session_start", (_event, ctx) => {
			const custom = ctx.ui.custom.bind(ctx.ui);
			ctx.ui.custom = (factory, options) =>
				custom((...args) => {
					const component = factory(...args);
					(mounts++ === 0 ? questionMounted : readyMounted).resolve();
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
		host.input("\x1b");
		await run;
		await host.settle();
		expect(state(host.harness).enabled).toBe(true);
		expect(state(host.harness).latestPlan).toContain("# Tiny plan");
		expect(state(host.harness).awaitingAction).toBe(true);
		await host.harness.session.prompt("/plan show");
		await host.settle();
		const collapsed = transcript(host.viewport()).join("\n");
		// renderShell: "self" collapses each Plan tool to 1 shaded line with zero duplicated result row.
		expect(collapsed).toMatch(/^ ▸ plan question · Scope → Narrow\s*$/m);
		expect(collapsed).not.toMatch(/^ Scope → Narrow/m);
		expect(collapsed).toMatch(/^ ▸ plan proposed · Tiny plan\s*$/m);
		expect(collapsed).not.toMatch(/^ Tiny plan\s*$/m);
		expect(collapsed).toMatch(/^Proposed Plan · Tiny plan/m);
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
		const completionIndex = expanded.indexOf("▾ plan proposed");
		const proposalIndex = expanded.indexOf("Proposed Plan");
		expect(completionIndex, expanded).toBeGreaterThan(0);
		expect(proposalIndex, expanded).toBeGreaterThan(completionIndex);
		expect(expanded.slice(completionIndex, proposalIndex).match(/^\s*Tiny plan\s*$/gm), expanded).toHaveLength(1);
		expect(expanded.slice(completionIndex, proposalIndex)).toContain("- Do the Tiny plan thing.");
		expect(expanded.slice(proposalIndex)).toContain("- Do the Tiny plan thing.");
	} finally {
		await host.dispose();
		fixture.cleanup();
	}
});
