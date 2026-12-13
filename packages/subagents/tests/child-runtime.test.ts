import { expect, it, vi } from "vitest";
import { bindChildResourceLoader, inChildSessionContext } from "../src/child-context.ts";
import { childModelFor } from "../src/child-model.ts";
import { type ChildCallGate, childBoundaryDecision, guardExtensionTools } from "../src/execution-boundary.ts";
import { planGateReason } from "../src/plan-mode-children.ts";

it("keeps repeated loader reloads child-local", async () => {
	const marks: boolean[] = [];
	const loader = bindChildResourceLoader({
		async reload() {
			await Promise.resolve();
			marks.push(inChildSessionContext());
		},
	});
	await Promise.all([loader.reload(), loader.reload()]);
	expect(marks).toEqual([true, true]);
	expect(inChildSessionContext()).toBe(false);
});

it("checks the exact runtime override before accepting a stored child credential", async () => {
	const model = { provider: "fixture", id: "selected", api: "example" };
	const parent = {
		hasConfiguredAuth: () => true,
		getProviderAuthStatus: () => ({ source: "runtime" }),
		getApiKeyForProvider: vi.fn(async () => "synthetic"),
	};
	const child = {
		getModel: () => model,
		hasConfiguredAuth: () => true,
		getProviderAuthStatus: vi.fn(() => ({ source: "stored" })),
		setRuntimeApiKey: vi.fn(),
	};
	const resolve = () => childModelFor(parent as never, child as never, model as never);
	await expect(resolve()).rejects.toThrow("unavailable");
	child.getProviderAuthStatus.mockReturnValue({ source: "runtime" });
	await expect(resolve()).resolves.toBe(model);
	expect(child.setRuntimeApiKey).toHaveBeenCalledWith("fixture", "synthetic");
	child.getModel = () => ({ ...model, id: "other" });
	await expect(resolve()).rejects.toThrow("unavailable");
});

it.each(["direct", "nested", "deferred", "hidden", "late"])(
	"runner gate: %s rejects before body, admits control",
	async (mode) => {
		const sourceInfo = { path: "/selected.ts", source: "local" };
		const name = "Agent";
		let count = 0;
		const definition = {
			name,
			exposure: mode,
			async execute(_id: string, _args: unknown) {
				count++;
				return "ok";
			},
		};
		const entry = { definition, sourceInfo };
		const extension = { path: sourceInfo.path, sourceInfo, tools: new Map<string, typeof entry>() };
		if (mode !== "late") extension.tools.set(name, entry);
		let selected = true;
		const gate: ChildCallGate = {
			ready: true,
			identityOf: () => ({ name, sourcePath: sourceInfo.path, source: sourceInfo.source }),
			admits: () => selected,
			planReason: (identity, input, cwd) =>
				planGateReason(
					{ policy: () => ((input as { allow: boolean }).allow ? undefined : "Plan denied") },
					{ toolName: identity.name, input, cwd },
					() => [{ name, sourceInfo }] as never,
					new Set([name]),
				),
		};
		guardExtensionTools({ extensions: [extension] }, childBoundaryDecision(gate, "/work", new Set()));
		if (mode === "late") extension.tools.set(name, entry);
		const executeTool = (args: unknown) => extension.tools.get(name)!.definition.execute("call", args);
		const ctx = { executeTool };
		const call = (allow: boolean) => (mode === "direct" ? executeTool({ allow }) : ctx.executeTool({ allow }));
		await expect(call(false)).rejects.toThrow("Plan denied");
		selected = false;
		await expect(call(true)).rejects.toThrow("not available");
		expect(count).toBe(0);
		selected = true;
		await expect(call(true)).resolves.toBe("ok");
		expect(count).toBe(1);
	},
);
