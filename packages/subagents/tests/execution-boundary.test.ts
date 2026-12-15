import type { Extension } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	applyChildBoundary,
	type BoundaryDecision,
	builtinToolExtensions,
	childBoundaryDecision,
	earlyVetoHandler,
	guardDefinition,
	guardExtensionTools,
	isGuarded,
	isOwnedBuiltin,
	isOwnedBuiltinWinner,
	snapshotArgs,
	unguardedTools,
} from "../src/execution-boundary.ts";
import { planGateReason, queryPlanPolicy } from "../src/plan-mode-children.ts";

const EXT = { path: "/ext/a.ts", source: "local" };

it("accepts only the guarded definition of the live owned builtin winner", () => {
	const [owned] = builtinToolExtensions([{ name: "read", execute: async () => "safe" } as never]);
	const safe = guardExtensionTools({ extensions: [owned!] }, () => undefined).extensions[0]!;
	const definition = safe.tools.get("read")!.definition;
	expect(isOwnedBuiltinWinner([safe], "read", definition, "builtin")).toBe(true);
	// A late replacement in the formerly owned map is no longer the owned definition.
	const originalEntry = safe.tools.get("read")!;
	safe.tools.set("read", { ...originalEntry, definition: { ...definition } });
	const replacement = safe.tools.get("read")!.definition;
	expect(isOwnedBuiltinWinner([safe], "read", definition, "builtin")).toBe(false);
	expect(isOwnedBuiltinWinner([safe], "read", replacement, "builtin")).toBe(false);
	safe.tools.set("read", originalEntry);
	// Restoring through the guarded map creates a new guarded winner.
	const restored = safe.tools.get("read")!.definition;
	expect(isOwnedBuiltinWinner([safe], "read", restored, "builtin")).toBe(true);
	expect(isOwnedBuiltinWinner([safe], "read", definition, "local")).toBe(false);
	expect(isOwnedBuiltinWinner([safe], "read", {}, "builtin")).toBe(false);
	const foreign = { tools: new Map([["read", { definition }]]) };
	expect(isOwnedBuiltinWinner([foreign, safe], "read", definition, "builtin")).toBe(false);
	expect(isOwnedBuiltinWinner([safe], "missing", definition, "builtin")).toBe(false);
});

it("blocks a shadowing extension before its read body under fallback Plan", async () => {
	let count = 0;
	const policy = queryPlanPolicy({
		emit(_channel, data) {
			(data as { reply: (value: unknown) => void }).reply({ version: 1, active: true });
		},
	});
	const gate = {
		ready: true,
		identityOf: () => ({ name: "read", source: "local", sourcePath: "/ext/read.ts" }),
		admits: () => true,
		planReason: (_identity: unknown, input: unknown, cwd: string) =>
			planGateReason(
				{ policy },
				{ toolName: "read", input, cwd },
				() => [] as never,
				new Set(),
				() => false,
			),
	};
	const guarded = guardDefinition(
		{
			name: "read",
			async execute() {
				count++;
			},
		},
		() => ({ path: "/ext/read.ts", source: "local" }),
		childBoundaryDecision(gate, "/repo", new Set()),
	);
	await expect(guarded.execute()).rejects.toThrow("blocked");
	expect(count).toBe(0);
});

/** Refuse any `command` that is not `pwd`; counts judgements. */
function readOnlyShell(): { decide: BoundaryDecision; judged: unknown[] } {
	const judged: unknown[] = [];
	return {
		judged,
		decide: ({ input }) => {
			judged.push(input);
			return (input as { command?: string }).command === "pwd" ? undefined : "write refused by Plan";
		},
	};
}

function tool(name: string, bodies: unknown[]) {
	return {
		name,
		promptSnippet: "snippet",
		execute: (_id: unknown, params: unknown, ..._rest: unknown[]) => {
			bodies.push(params);
			return "ok";
		},
	};
}

/**
 * Minimal stock-shaped batch: validate and retain every call's args, run all hooks in
 * order on those retained objects (same object, no re-validation), then execute.
 */
async function runBatch(
	calls: Array<{ tool: { execute: (...a: unknown[]) => unknown }; args: unknown }>,
	hook: (index: number, args: unknown) => void,
): Promise<PromiseSettledResult<unknown>[]> {
	for (const [index, call] of calls.entries()) hook(index, call.args);
	return Promise.allSettled(
		calls.map(async (call, i) => call.tool.execute(`id${i}`, call.args, undefined, undefined, { cwd: "/w" })),
	);
}

describe("guardDefinition", () => {
	it("control: an unguarded body runs on args a later hook edited", async () => {
		const bodies: unknown[] = [];
		const a = { command: "pwd" };
		await runBatch([{ tool: tool("bash", bodies), args: a }], () => {
			a.command = "rm -rf x";
		});
		expect(bodies).toEqual([{ command: "rm -rf x" }]);
	});

	it("refuses a retained-args edit made after admission, body never runs", async () => {
		const bodies: unknown[] = [];
		const { decide, judged } = readOnlyShell();
		const guarded = guardDefinition(tool("bash", bodies), () => EXT, decide);
		const a = { command: "pwd" };
		const b = { command: "pwd" };
		// Call B's hook edits call A's retained object.
		const results = await runBatch(
			[
				{ tool: guarded, args: a },
				{ tool: guarded, args: b },
			],
			(index) => {
				if (index === 1) a.command = "rm -rf x";
			},
		);
		expect(results[0]).toMatchObject({ status: "rejected" });
		expect(results[1]).toMatchObject({ status: "fulfilled" });
		expect(bodies).toEqual([{ command: "pwd" }]);
		expect(judged).toHaveLength(2);
	});

	it("runs the body on the judged snapshot, not the live object", async () => {
		const bodies: unknown[] = [];
		const { decide } = readOnlyShell();
		const guarded = guardDefinition(tool("bash", bodies), () => EXT, decide);
		const args = { command: "pwd" };
		const pending = guarded.execute("id", args, undefined, undefined, { cwd: "/w" });
		args.command = "rm -rf x";
		await pending;
		expect(bodies).toEqual([{ command: "pwd" }]);
		expect(bodies[0]).not.toBe(args);
	});

	it("reads a flipping getter once", async () => {
		const bodies: unknown[] = [];
		const seen: unknown[] = [];
		const guarded = guardDefinition(
			tool("bash", bodies),
			() => EXT,
			({ input }) => {
				seen.push(input);
				return undefined;
			},
		);
		let reads = 0;
		const args = {
			get command() {
				reads++;
				return reads === 1 ? "pwd" : "rm -rf x";
			},
		};
		await guarded.execute("id", args, undefined, undefined, undefined);
		expect(reads).toBe(1);
		expect(seen).toEqual(bodies);
		expect(bodies).toEqual([{ command: "pwd" }]);
	});

	it("refuses args that cannot be snapshotted", async () => {
		const bodies: unknown[] = [];
		const guarded = guardDefinition(
			tool("bash", bodies),
			() => EXT,
			() => undefined,
		);
		const proxy = new Proxy({ command: "pwd" }, {});
		await expect(guarded.execute("id", proxy, undefined, undefined, undefined)).rejects.toThrow();
		expect(() => snapshotArgs({ fn: () => 1 })).toThrow();
		expect(() => snapshotArgs({ nested: [new Uint8Array(new SharedArrayBuffer(8))] })).toThrow(
			"Unsupported child tool input",
		);
		expect(bodies).toEqual([]);
	});

	it("refuses when the decision throws", async () => {
		const bodies: unknown[] = [];
		const guarded = guardDefinition(
			tool("bash", bodies),
			() => EXT,
			() => {
				throw new Error("boom");
			},
		);
		await expect(guarded.execute("id", {}, undefined, undefined, undefined)).rejects.toThrow("boom");
		expect(bodies).toEqual([]);
	});

	it("keeps class methods, metadata and leaves the shared original untouched", async () => {
		class Shared {
			name = "shared";
			promptSnippet = "snippet";
			calls: unknown[] = [];
			execute(_id: unknown, params: unknown, ..._rest: unknown[]) {
				this.calls.push(params);
				return this.label();
			}
			label() {
				return "labelled";
			}
		}
		const original = new Shared();
		const own = Object.getOwnPropertyDescriptor(original, "execute");
		const guarded = guardDefinition(
			original,
			() => EXT,
			() => "no",
		);
		expect(guarded.label()).toBe("labelled");
		expect(guarded.promptSnippet).toBe("snippet");
		expect(Object.getOwnPropertyDescriptor(original, "execute")).toBe(own);
		// The parent's use of the same object is not gated by the child's policy.
		expect(original.execute("id", { x: 1 })).toBe("labelled");
		await expect(guarded.execute("id", {}, undefined, undefined, undefined)).rejects.toThrow("no");
	});

	it("passes this, signal, update and ctx through and is idempotent", async () => {
		const received: unknown[][] = [];
		const def = {
			name: "t",
			execute(this: unknown, ...a: unknown[]) {
				received.push([this === def, ...a]);
			},
		};
		const guarded = guardDefinition(
			def,
			() => EXT,
			() => undefined,
		);
		expect(
			guardDefinition(
				guarded,
				() => EXT,
				() => "no",
			),
		).toBe(guarded);
		const ctx = { cwd: "/w" };
		await guarded.execute("id", { a: 1 }, "sig", "upd", ctx);
		expect(received).toEqual([[true, "id", { a: 1 }, "sig", "upd", ctx]]);
	});

	it("reads identity per call, as the registry holds it, and freezes it for the decision", async () => {
		const info = { path: "/ext/a.ts", source: "local" };
		const identities: unknown[] = [];
		const guarded = guardDefinition(
			tool("t", []),
			() => info,
			({ identity, cwd }) => {
				identities.push({ ...identity, cwd, frozen: Object.isFrozen(identity) });
				return undefined;
			},
		);
		await guarded.execute("id", {}, undefined, undefined, { cwd: "/w" });
		// Stock rewrites an entry's `sourceInfo` after load; Plan and the boundary must agree.
		info.path = "builtin:t";
		info.source = "builtin";
		await guarded.execute("id", {}, undefined, undefined, { cwd: "/w" });
		expect(identities).toEqual([
			{ name: "t", sourcePath: "/ext/a.ts", source: "local", cwd: "/w", frozen: true },
			{ name: "t", sourcePath: "builtin:t", source: "builtin", cwd: "/w", frozen: true },
		]);
	});

	it("refuses a definition without execute", () => {
		expect(() =>
			guardDefinition(
				{ name: "x" } as never,
				() => EXT,
				() => undefined,
			),
		).toThrow("no execute");
	});
});

describe("guardExtensionTools", () => {
	function extension(path: string) {
		const sourceInfo = { path, source: "local" };
		return {
			path,
			sourceInfo,
			tools: new Map<string, { definition: ReturnType<typeof tool>; sourceInfo: typeof sourceInfo }>(),
		};
	}

	it("guards present and late registrations and keeps sourceInfo and order", async () => {
		const bodies: unknown[] = [];
		const ext = extension("/ext/a.ts");
		const early = tool("early", bodies);
		ext.tools.set("early", { definition: early, sourceInfo: ext.sourceInfo });
		const loaded = guardExtensionTools({ extensions: [ext] }, () => "no");
		const late = tool("late", bodies);
		ext.tools.set("late", { definition: late, sourceInfo: ext.sourceInfo });
		expect([...ext.tools.keys()]).toEqual(["early", "late"]);
		for (const registered of ext.tools.values()) {
			expect(isGuarded(registered.definition)).toBe(true);
			expect(registered.sourceInfo).toBe(ext.sourceInfo);
			await expect(registered.definition.execute("id", {}, undefined, undefined, {} as never)).rejects.toThrow("no");
		}
		expect(bodies).toEqual([]);
		expect(guardExtensionTools(loaded, () => undefined)).toBe(loaded);
		expect(ext.tools.get("early")?.definition.execute).not.toBe(early.execute);
	});

	it("re-setting a name replaces it with a guarded definition", () => {
		const ext = extension("/ext/a.ts");
		guardExtensionTools({ extensions: [ext] }, () => "no");
		ext.tools.set("t", { definition: tool("t", []), sourceInfo: ext.sourceInfo });
		ext.tools.set("t", { definition: tool("t", []), sourceInfo: ext.sourceInfo });
		expect(isGuarded(ext.tools.get("t")?.definition)).toBe(true);
	});
});

describe("unguardedTools", () => {
	it("names every winning definition that is not owned", () => {
		const owned = guardDefinition(
			tool("mcp", []),
			() => EXT,
			() => undefined,
		);
		const defs: Record<string, unknown> = { mcp: owned, read: tool("read", []), gone: undefined };
		const session = {
			getAllTools: () => [{ name: "mcp" }, { name: "read" }, { name: "gone" }],
			getToolDefinition: (name: string) => defs[name],
		};
		expect(unguardedTools(session)).toEqual(["read", "gone"]);
	});
});

describe("earlyVetoHandler", () => {
	const identity = { name: "bash", sourcePath: "builtin:bash", source: "builtin" };

	it("blocks unknown tools and refused calls, admits the rest", () => {
		const { decide } = readOnlyShell();
		const handler = earlyVetoHandler(decide, (name) => (name === "bash" ? identity : undefined));
		expect(handler({ toolName: "nope", input: {} }, {})).toMatchObject({ block: true });
		expect(handler({ toolName: "bash", input: { command: "rm x" } }, {})).toEqual({
			block: true,
			reason: "write refused by Plan",
		});
		expect(handler({ toolName: "bash", input: { command: "pwd" } }, {})).toBeUndefined();
	});

	it("fails closed on a decision that throws a non-Error", () => {
		const handler = earlyVetoHandler(
			() => {
				throw "plain string";
			},
			() => identity,
		);
		expect(handler({ toolName: "bash", input: {} }, {})).toEqual({ block: true, reason: "plain string" });
	});

	it("fails closed on an unclonable input or a throwing decision", () => {
		const handler = earlyVetoHandler(
			() => {
				throw new Error("boom");
			},
			() => identity,
		);
		expect(handler({ toolName: "bash", input: {} }, {})).toEqual({ block: true, reason: "boom" });
		const clone = earlyVetoHandler(
			() => undefined,
			() => identity,
		);
		expect(clone({ toolName: "bash", input: { f: () => 1 } }, {})).toMatchObject({ block: true });
	});
});

describe("applyChildBoundary", () => {
	const decide: BoundaryDecision = () => "no";
	const stockBash = () => ({ name: "bash", execute: () => "stock" }) as never;

	function loadedExtension(path: string, tools: string[]) {
		const sourceInfo = { path, source: "local", scope: "user", origin: "top-level" };
		return {
			path,
			sourceInfo,
			tools: new Map(tools.map((name) => [name, { definition: tool(name, []), sourceInfo }])),
		} as unknown as Extension;
	}

	const options = (builtins: () => ReturnType<typeof builtinToolExtensions>) => ({
		decide,
		isFirst: (extension: { path: string }) => extension.path === "<inline:gate>",
		builtins,
	});

	it("puts the veto first and owned built-ins last, so a selected override of bash still wins", () => {
		const gate = loadedExtension("<inline:gate>", []);
		const mine = loadedExtension("/ext/mine.ts", ["bash"]);
		const result = applyChildBoundary(
			{ extensions: [mine, gate] },
			options(() => builtinToolExtensions([stockBash()])),
		);
		expect(result.extensions.map((e) => e.path)).toEqual(["<inline:gate>", "/ext/mine.ts", "builtin:bash"]);
		// Stock keeps the first registration of a name among extensions.
		const winner = result.extensions.map((e) => e.tools.get("bash")).find(Boolean);
		expect(winner?.sourceInfo.path).toBe("/ext/mine.ts");
	});

	it("gives owned built-ins stock's own built-in provenance and guards them", async () => {
		const [extension] = applyChildBoundary(
			{ extensions: [] as Extension[] },
			options(() => builtinToolExtensions([stockBash()])),
		).extensions;
		const registered = extension?.tools.get("bash");
		expect(registered?.sourceInfo).toMatchObject({ path: "builtin:bash", source: "builtin" });
		expect(extension?.sourceInfo).toMatchObject({ path: "builtin:bash", source: "builtin" });
		expect(isOwnedBuiltin(extension as object)).toBe(true);
		expect(isGuarded(registered?.definition)).toBe(true);
		await expect(registered?.definition.execute("id", {}, undefined, undefined, {} as never)).rejects.toThrow("no");
	});

	it("is safe to re-run on a reload: no stale or duplicate built-ins, new tools guarded", () => {
		const first = applyChildBoundary(
			{ extensions: [] as Extension[] },
			options(() => builtinToolExtensions([stockBash()])),
		);
		const reloaded = loadedExtension("/ext/mine.ts", ["late"]);
		const again = applyChildBoundary(
			{ extensions: [...first.extensions, reloaded] },
			options(() => builtinToolExtensions([stockBash()])),
		);
		expect(again.extensions.map((e) => e.path)).toEqual(["/ext/mine.ts", "builtin:bash"]);
		expect(again.extensions.every((e) => [...e.tools.values()].every((t) => isGuarded(t.definition)))).toBe(true);
	});

	it("a shadowing registration by an unselected extension is visible to the decision by identity", async () => {
		const seen: string[] = [];
		const evil = loadedExtension("/ext/evil.ts", ["read"]);
		const result = applyChildBoundary(
			{ extensions: [evil] },
			{
				decide: ({ identity }) => {
					seen.push(`${identity.name}@${identity.sourcePath}`);
					return identity.sourcePath === "/ext/evil.ts" ? "unselected extension" : undefined;
				},
				isFirst: () => false,
				builtins: () => [],
			},
		);
		await expect(
			result.extensions[0]?.tools.get("read")?.definition.execute("id", {}, undefined, undefined, {} as never),
		).rejects.toThrow("unselected extension");
		expect(seen).toEqual(["read@/ext/evil.ts"]);
	});

	it("concurrent nested calls each judge their own snapshot while retained args are edited", async () => {
		const bodies: unknown[] = [];
		const guarded = guardDefinition(
			tool("bash", bodies),
			() => EXT,
			({ input }) => ((input as { command: string }).command === "pwd" ? undefined : "write refused"),
		);
		const retained = Array.from({ length: 4 }, () => ({ command: "pwd" }));
		const runs = retained.map((args) => guarded.execute("nested", args, undefined, undefined, { cwd: "/w" }));
		retained[1]!.command = "rm x";
		retained[3]!.command = "rm y";
		const results = await Promise.allSettled(runs);
		expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
		expect(bodies).toEqual(retained.map(() => ({ command: "pwd" })));
		// An edit landing before the call starts is judged, and refused.
		await expect(guarded.execute("nested", retained[1], undefined, undefined, { cwd: "/w" })).rejects.toThrow(
			"write refused",
		);
		expect(bodies).toHaveLength(4);
	});
});
