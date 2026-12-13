/** Assumed (unverified) stock behavior: it paints a separate result below the call. Neither click nor Ctrl+O should add batch detail. */
import { expect, it } from "vitest";
import { rowOf } from "./interactive.ts";
import { FINAL, TodoFixture, todo, turn } from "./todo-support.ts";

it("batch result with no extra detail stays flat on stock", async () => {
	const fixture = await TodoFixture.create();
	const expansions = new Set<boolean>();
	try {
		const host = await fixture.start(140, 90, (pi) => {
			pi.registerToolRenderer((name, next) => {
				const renderers = next();
				if (name !== "todo" || !renderers?.renderResult) return renderers;
				const renderResult = renderers.renderResult;
				return {
					...renderers,
					renderResult(result, options, theme, context) {
						if (!options.isPartial) expansions.add(options.expanded);
						return renderResult(result, options, theme, context);
					},
				};
			});
		});
		await turn(host, [
			todo({ ops: Array.from({ length: 4 }, (_, i) => ({ action: "create", subject: `Task ${i}` })) }),
		]);
		const assertFlat = () => {
			const start = rowOf(host, /todo.*4 ops/);
			const end = rowOf(host, new RegExp(FINAL));
			expect(
				host
					.viewport()
					.slice(start, end)
					.map((line) => line.trim())
					.filter(Boolean),
			).toEqual([expect.stringMatching(/^todo .*4 ops$/), "✓"]);
		};
		assertFlat();
		expect([...expansions]).toEqual([false]);
		await host.click(2, rowOf(host, /^\s*✓\s*$/));
		assertFlat();
		expect(expansions.has(true)).toBe(true);
		expansions.clear();
		await host.click(2, rowOf(host, /^\s*✓\s*$/));
		assertFlat();
		expect(expansions.has(false)).toBe(true);

		expansions.clear();
		host.input("\x0f");
		await host.settle();
		assertFlat();
		expect(expansions.has(true)).toBe(true);
		expansions.clear();
		host.input("\x0f");
		await host.settle();
		assertFlat();
		expect(expansions.has(false)).toBe(true);
	} finally {
		await fixture.dispose();
	}
});
