/** Seed two child catalogs without copying a parent runtime or mutating an unrelated runtime. */
import { join } from "node:path";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { ModelRuntime, type VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { seedChildModelRuntime } from "../src/child-model-fixture.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

it("seeds physical targets and separate routes only in freshly created child runtimes", async () => {
	const dir = makeTestTempDir("child-model-fixture-", onTestFinished);
	const modelsPath = join(dir, "models.json");
	const faux = registerFauxProvider({ provider: "fixture-child", models: [{ id: "physical" }] });
	const target = faux.getModel();
	const defineRoute = vi.fn(
		(): VirtualModelDefinition => ({
			provider: "fixture-router",
			id: "route",
			name: "fixture route",
			route: async (request) => ({ model: target, thinkingLevel: request.thinkingLevel }),
		}),
	);
	const restore = seedChildModelRuntime(modelsPath, [faux], [defineRoute], "child-key");
	try {
		const opts = { authPath: join(dir, "auth.json"), refreshOnCreate: false };
		const unrelated = await ModelRuntime.create({ ...opts, modelsPath: null });
		const [first, second] = await Promise.all([
			ModelRuntime.create({ ...opts, modelsPath }),
			ModelRuntime.create({ ...opts, modelsPath }),
		]);
		expect(unrelated.getModel(target.provider, target.id)).toBeUndefined();
		expect(unrelated.getModel("fixture-router", "route")).toBeUndefined();
		expect(defineRoute).toHaveBeenCalledTimes(2);
		for (const child of [first, second]) {
			expect(child.getPhysicalModel(target.provider, target.id)).toMatchObject({ id: target.id });
			expect(child.hasConfiguredAuth(target.provider)).toBe(true);
			expect(child.getModel("fixture-router", "route")).toBeDefined();
		}
		first.unregisterVirtualModel("fixture-router", "route");
		expect(first.getModel("fixture-router", "route")).toBeUndefined();
		expect(second.getModel("fixture-router", "route")).toBeDefined();
	} finally {
		restore();
		faux.unregister();
	}
	expect(
		(await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath, refreshOnCreate: false })).getModel(
			target.provider,
			target.id,
		),
	).toBeUndefined();
});
