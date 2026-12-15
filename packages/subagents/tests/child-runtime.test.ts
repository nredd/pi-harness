import { expect, it, vi } from "vitest";
import { bindChildResourceLoader, inChildSessionContext } from "../src/child-context.ts";
import { childModelFor, childSelection } from "../src/child-model.ts";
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
		getRegisteredProviderConfig: () => undefined,
		getRegisteredNativeProvider: () => undefined,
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

it("names the missing registrant when a virtual route is not in the child runtime", async () => {
	const route = { provider: "router", id: "default", api: "pi-virtual", baseUrl: "" };
	const parent = {
		getRegisteredProviderConfig: () => undefined,
		getRegisteredNativeProvider: () => undefined,
		hasConfiguredAuth: () => true,
		getProviderAuthStatus: () => ({ source: "stored" }),
	};
	const resolve = (found: unknown) =>
		childModelFor(parent as never, { getModel: () => found, hasConfiguredAuth: () => true } as never, route as never);
	await expect(resolve(undefined)).rejects.toThrow("`extensions:`");
	await expect(resolve({ ...route, baseUrl: "other" })).rejects.toThrow("virtual route");
	await expect(resolve(route)).resolves.toBe(route);
	// A physical selection keeps the plain message.
	await expect(
		childModelFor(parent as never, { getModel: () => undefined } as never, { ...route, api: "x" } as never),
	).rejects.not.toThrow("virtual route");
});

it.each(["selection", "catalog", "registration", "reload", "duplicate", "native", "configured"])(
	"latches %s conflicts per child",
	(kind) => {
		const model = { provider: "fixture", id: "selected", api: "test", baseUrl: "fixture" };
		const guard = childSelection(model as never);
		const peer = childSelection(model as never);
		// A failing abort must not surface: invalidation latches regardless.
		const abort = vi.fn(async () => {
			if (kind === "selection") throw new Error("abort failed");
		});
		const runtime = {
			getModel: () => model,
			hasConfiguredAuth: () => true,
			getRegisteredNativeProvider: () => undefined,
			getRegisteredProviderConfig: vi.fn<() => unknown>(),
		};
		const pending = {
			pendingVirtualModelRegistrations: [{ definition: model }],
			pendingNativeProviderRegistrations: [] as unknown[],
			pendingProviderRegistrations: [] as unknown[],
		};
		guard.registrations(pending as never);
		if (kind === "duplicate") {
			pending.pendingVirtualModelRegistrations.push({ definition: model });
			expect(() => guard.registrations(pending as never)).toThrow("changed");
			return;
		}
		guard.bind({ model, modelRuntime: runtime, abort } as never);
		guard.observe(model as never);
		guard.check();
		if (kind === "selection") {
			guard.observe({ ...model, id: "other" } as never);
			guard.observe(model as never);
		}
		if (kind === "catalog") runtime.getModel = () => ({ ...model, baseUrl: "other" });
		if (kind === "registration") runtime.getRegisteredProviderConfig.mockReturnValue({});
		if (kind === "native" || kind === "configured") pending.pendingVirtualModelRegistrations.length = 0;
		if (kind === "native") pending.pendingNativeProviderRegistrations.push({ provider: { id: model.provider } });
		if (kind === "configured") pending.pendingProviderRegistrations.push({ name: model.provider });
		if (["reload", "native", "configured"].includes(kind))
			expect(() => guard.registrations(pending as never)).toThrow("changed");
		expect(guard.check).toThrow("changed");
		expect(abort).toHaveBeenCalledTimes(1);
		peer.check();
	},
);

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

it.each([
	["a provider config", { getRegisteredProviderConfig: () => ({}) }],
	["a native provider", { getRegisteredNativeProvider: () => ({}) }],
])(
	"refuses a model whose provider the parent registered at runtime as %s, naming the provider",
	async (_name, extra) => {
		const model = { provider: "runtime-registered", id: "selected", api: "example" };
		const parent = {
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
			hasConfiguredAuth: () => true,
			getProviderAuthStatus: () => ({ source: "stored" }),
			...extra,
		};
		// The child even has a model of that id: equal metadata is not proof of the same provider.
		const child = { getModel: () => model, hasConfiguredAuth: () => true };
		await expect(childModelFor(parent as never, child as never, model as never)).rejects.toThrow(
			"provider 'runtime-registered' was registered at runtime in the parent",
		);
	},
);

it("refuses an unconfigured parent model and a runtime credential the child cannot take", async () => {
	const model = { provider: "fixture", id: "selected", api: "example" };
	const parent = {
		getRegisteredProviderConfig: () => undefined,
		getRegisteredNativeProvider: () => undefined,
		hasConfiguredAuth: vi.fn(() => true),
		getProviderAuthStatus: vi.fn(() => ({ source: "runtime" })),
		getApiKeyForProvider: vi.fn<() => Promise<string | undefined>>(async () => "synthetic"),
	};
	const child = {
		getModel: () => model,
		hasConfiguredAuth: vi.fn(() => true),
		getProviderAuthStatus: vi.fn(() => ({ source: "runtime" })),
		setRuntimeApiKey: vi.fn(async () => {}),
	};
	const resolve = () => childModelFor(parent as never, child as never, model as never);
	await expect(resolve()).resolves.toBe(model);

	parent.hasConfiguredAuth.mockReturnValueOnce(false);
	await expect(resolve()).rejects.toThrow("unavailable");
	parent.getApiKeyForProvider.mockResolvedValueOnce(undefined);
	await expect(resolve()).rejects.toThrow("unavailable");
	// The runtime override vanished between the status check and the key read.
	parent.getProviderAuthStatus.mockReturnValueOnce({ source: "runtime" }).mockReturnValueOnce({ source: "stored" });
	await expect(resolve()).rejects.toThrow("unavailable");
	const cause = new Error("synthetic failure");
	child.setRuntimeApiKey.mockRejectedValueOnce(cause);
	await expect(resolve()).rejects.toMatchObject({
		message: expect.stringContaining("set child runtime API key"),
		cause,
	});
	child.hasConfiguredAuth.mockReturnValueOnce(false);
	await expect(resolve()).rejects.toThrow("unavailable");
});
