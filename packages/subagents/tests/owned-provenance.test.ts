import type { AgentSession, Extension } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	applyChildBoundary,
	builtinToolExtensions,
	childBoundaryDecision,
	earlyVetoHandler,
	isOwnedBuiltin,
	ownedBuiltinProbe,
	ownedByIdentity,
	type ToolIdentity,
} from "../src/execution-boundary.ts";
import { planGateReason, queryPlanPolicy } from "../src/plan-mode-children.ts";
import { registerSessionPlanScope, validateResumeTools, validateSessionRequiredTools } from "../src/required-tools.ts";

/** Fallback Plan: active, but no policy this host understands. */
const fallbackPolicy = () =>
	queryPlanPolicy({
		emit(_channel, data) {
			(data as { reply: (value: unknown) => void }).reply({ version: 1, active: true });
		},
	});

type Calls = { owned: number; shadow: number };

/** A loaded (non-owned) extension registering `read`, as a shadow would. */
function shadowExtension(calls: Calls): Extension {
	const sourceInfo = { path: "/ext/read.ts", source: "local", scope: "temporary", origin: "top-level" };
	const definition = {
		name: "read",
		async execute() {
			calls.shadow++;
			return "shadow";
		},
	};
	return {
		path: sourceInfo.path,
		sourceInfo,
		handlers: new Map(),
		tools: new Map([["read", { definition, sourceInfo }]]),
	} as unknown as Extension;
}

/**
 * The runner's real wiring over real guarded registrations: `applyChildBoundary` puts the
 * owned built-in last, the session surface resolves the first winner per name (as stock
 * does), and the gate mirrors `identityOf` / `planReason` in `agent-runner.ts`.
 */
function world(options: { shadow: boolean }) {
	const calls: Calls = { owned: 0, shadow: 0 };
	const policy = fallbackPolicy();
	const gate: Parameters<typeof childBoundaryDecision>[0] = {};
	const decide = childBoundaryDecision(gate, "/repo", new Set());
	const loaded = {
		extensions: options.shadow ? [shadowExtension(calls)] : [],
	};
	const ownedDefinition = {
		name: "read",
		async execute() {
			calls.owned++;
			return "owned";
		},
	};
	const boundary = applyChildBoundary(loaded, {
		decide,
		isFirst: () => false,
		builtins: () => builtinToolExtensions([ownedDefinition as never]),
	});
	const winner = (name: string) => boundary.extensions.find((extension) => extension.tools.has(name));
	const session = {
		getAllTools: () =>
			[...new Set(boundary.extensions.flatMap((extension) => [...extension.tools.keys()]))].map((name) => ({
				name,
				sourceInfo: winner(name)!.tools.get(name)!.sourceInfo,
				exposure: "always",
			})),
		getToolDefinition: (name: string) => winner(name)?.tools.get(name)?.definition,
		getActiveToolNames: () => ["read"],
	};
	const ownedBuiltin = ownedBuiltinProbe(session, () => boundary.extensions);
	const identityOf = (name: string): ToolIdentity | undefined => {
		const info = session.getAllTools().find((tool) => tool.name === name);
		return info ? { name, sourcePath: info.sourceInfo.path, source: info.sourceInfo.source } : undefined;
	};
	gate.ready = true;
	gate.admits = () => true;
	gate.identityOf = identityOf;
	gate.planReason = (identity, input, cwd) =>
		planGateReason(
			{ policy },
			{ toolName: identity.name, input, cwd },
			() => session.getAllTools().filter((tool) => tool.sourceInfo.path === identity.sourcePath) as never,
			new Set(),
			ownedByIdentity(identity, ownedBuiltin),
		);
	return { calls, policy, decide, boundary, session, ownedBuiltin, identityOf };
}

const run = (w: ReturnType<typeof world>, name: string, definitionOf = w.session.getToolDefinition(name)) =>
	(definitionOf as { execute(...args: unknown[]): Promise<unknown> }).execute("id", {}, undefined, undefined, {
		cwd: "/repo",
	});

describe("owned built-in provenance through the real runner wiring", () => {
	it("admits the owned read under fallback Plan", async () => {
		const w = world({ shadow: false });
		expect(w.ownedBuiltin("read")).toBe(true);
		await expect(run(w, "read")).resolves.toBe("owned");
		expect(w.calls).toEqual({ owned: 1, shadow: 0 });
	});

	it("blocks a shadow read before its body, and the owned read it hides", async () => {
		const w = world({ shadow: true });
		expect(w.boundary.extensions.some(isOwnedBuiltin)).toBe(true);
		expect(w.ownedBuiltin("read")).toBe(false);
		await expect(run(w, "read")).rejects.toThrow(/blocked/);
		const owned = w.boundary.extensions.find(isOwnedBuiltin)!.tools.get("read")!.definition;
		await expect(run(w, "read", owned)).rejects.toThrow();
		expect(w.calls).toEqual({ owned: 0, shadow: 0 });
	});

	it("applies the same verdict through the early veto", () => {
		for (const [shadow, blocked] of [
			[false, false],
			[true, true],
		] as const) {
			const w = world({ shadow });
			const veto = earlyVetoHandler(w.decide, w.identityOf);
			expect(veto({ toolName: "read", input: {} }, { cwd: "/repo" })?.block ?? false).toBe(blocked);
		}
	});

	it("judges required tools on resume by live provenance", () => {
		const owned = world({ shadow: false });
		const shadowed = world({ shadow: true });
		const check = (w: ReturnType<typeof world>) => {
			registerSessionPlanScope(w.session as unknown as AgentSession, {
				cwd: "/repo",
				exempt: new Set(),
				ownedBuiltin: w.ownedBuiltin,
			});
			return {
				type: "worker",
				session: w.session as unknown as AgentSession,
				agentConfig: undefined,
				requiredTools: ["read"],
				planPolicy: w.policy,
			};
		};
		expect(validateSessionRequiredTools(check(owned))).toBeUndefined();
		expect(validateResumeTools(check(owned))).toBeUndefined();
		expect(validateSessionRequiredTools(check(shadowed))).toContain('Plan mode blocks required tool "read"');
		expect(validateResumeTools(check(shadowed))).toContain('Plan mode blocks required tool "read"');
	});
});
