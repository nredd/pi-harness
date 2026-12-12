import { expect, it } from "vitest";

/**
 * Reports the runtime this Vitest process really runs on, as part of its own title, so the Darwin subset
 * receipt for every workspace and engine records the executing engine and not only the launcher's argument
 * (`scripts/darwin_subset.py`).
 */
const label = process.versions.bun ? `bun ${process.versions.bun}` : `node v${process.versions.node}`;

it(`darwin subset engine ${label}`, () => {
	expect(label.length).toBeGreaterThan(0);
});
