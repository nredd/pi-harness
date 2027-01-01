import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { expect, it, onTestFinished, vi } from "vitest";
import { AgentRoster, AUDIT_LIMIT } from "../src/agent-roster.ts";
import { type ModelSelection, selectModel } from "../src/model-selection.ts";
import { OverridePolicy } from "../src/override-policy.ts";

function root(select: (title: string, options: string[]) => Promise<string> = async () => "Approve once") {
	return {
		hasUI: true,
		mode: "tui",
		sessionManager: { getSessionId: () => "session" },
		ui: { select },
	} as unknown as ExtensionContext;
}
const request = { model: "test/explicit", thinking: "off" };
const model = { provider: "test", id: "explicit", name: "explicit" };
const selected = selectModel({
	agentType: "review-coherence",
	cwd: process.cwd(),
	parentModel: undefined,
	paramModel: request.model,
	registry: { find: () => model, getAll: () => [model] },
});
if (typeof selected === "string") throw new Error(selected);
const call = [
	{ caller: "root", type: "review-coherence", prompt: "private assignment", selection: selected },
	request,
] as const;

it("recognizes survivor selections after reload without transferring an approval", async () => {
	const before = new OverridePolicy(true);
	before.bind(root());
	const old = (await before.approve(...call))!;
	vi.resetModules();
	const { OverridePolicy: Reloaded } = await import("../src/override-policy.ts");
	expect(Reloaded).not.toBe(OverridePolicy);
	const select = vi.fn(async () => "Approve once");
	const roster = new AgentRoster(() => []);
	const policy = new Reloaded(true, undefined, roster);
	policy.bind(root(select));
	expect(() => policy.validate(old, call[0])).toThrow(/missing/);
	const nested = { ...call[0], caller: "survivor", callerRoot: "session" };
	const ordinary = selectModel({
		agentType: nested.type,
		cwd: process.cwd(),
		parentModel: undefined,
		registry: { find: () => model, getAll: () => [model] },
	});
	if (typeof ordinary === "string") throw new Error(ordinary);
	policy.prepareSpawn(undefined, { ...nested, selection: ordinary });
	await expect(policy.approve({ ...nested, callerRoot: "elsewhere" }, request)).rejects.toThrow(/different root/);
	expect(select).not.toHaveBeenCalled();
	const claim = await policy.approve(nested, request);
	const { recheck } = policy.prepareSpawn(claim, { ...nested, parent: nested.caller, thinking: "off" });
	recheck!();
	policy.started(
		{ type: nested.type, parentAgentId: nested.caller, overrideRequest: request, modelSelection: selected },
		selected.model,
		"off",
	);
	expect(
		roster
			.audit("session")
			.slice(-2)
			.map((event) => event.data),
	).toMatchObject([{ outcome: "approved once" }, { outcome: "started", effectiveThinking: "off" }]);
});

it("treats a design critic like any other call, binds the route and never logs assignments", async () => {
	const roster = new AgentRoster(() => []);
	const policy = new OverridePolicy(true, undefined, roster);
	const select = vi.fn(async () => "Approve once");
	const ctx = root(select);
	policy.bind(ctx);
	const claim = (await policy.approve(...call))!;
	expect(select).toHaveBeenCalledWith(
		expect.stringContaining("private assignment"),
		["Deny", "Approve once"],
		expect.anything(),
	);
	expect(JSON.stringify(roster.audit("session"))).not.toContain("private assignment");
	expect(roster.audit("session")[0]?.data).toMatchObject({ outcome: "approved once" });
	policy.started({ type: call[0].type, overrideRequest: request, modelSelection: selected }, undefined, "low");
	expect(roster.audit("session").at(-1)?.data).toMatchObject({
		thinking: "off",
		effectiveThinking: "low",
		outcome: "started",
	});
	const validate = (s: ModelSelection) =>
		policy.validate(claim, { type: call[0].type, prompt: call[0].prompt, selection: s });
	expect(() => policy.validate({ ...claim }, call[0])).toThrow(/missing/);
	expect(() => policy.validate(claim, { type: "worker", prompt: call[0].prompt, selection: selected })).toThrow(
		/stale/,
	);
	expect(() => policy.validate(claim, { type: call[0].type, prompt: "copy", selection: selected })).toThrow(/stale/);
	expect(() => validate({ ...selected })).toThrow(/stale/);
	validate(selected);
	const recheck = policy.consume(claim, { ...call[0], thinking: "off" });
	expect(() => validate(selected)).toThrow(/spent/);
	recheck();
	ctx.sessionManager.getSessionId = () => "fork";
	expect(recheck).toThrow(/stale queued/);
	const second = (await policy.approve(...call))!;
	expect(second).not.toBe(claim);
	ctx.sessionManager.getSessionId = () => "new";
	expect(() => policy.validate(second, call[0])).toThrow(/stale/);
});

it("shares the roster sequence, isolates roots and fingerprints requested and effective references", async () => {
	const roster = new AgentRoster(() => []);
	const policy = new OverridePolicy(true, undefined, roster);
	const ctx = root();
	policy.bind(ctx);
	roster.parent("session");
	await policy.approve(call[0], { thinking: "off" });
	const first = roster.audit("session").at(-1)!;
	expect(first).toMatchObject({
		kind: "override.decision",
		sequence: 2,
		caller: "root",
		run: "root",
		data: {
			source: selected.source,
			thinking: "off",
			effective: expect.stringMatching(/^[a-f0-9]{16}$/),
			outcome: "approved once",
		},
	});
	expect(first.data).not.toHaveProperty("model", expect.any(String));
	await policy.approve(call[0], { model: request.model });
	const second = roster.audit("session").at(-1)!;
	expect(second.data).toMatchObject({ model: expect.any(String), thinking: undefined });
	if (first.kind !== "override.decision") throw new Error("missing decision");
	expect(second.data).toMatchObject({ model: first.data.effective });
	policy.started({ type: call[0].type, overrideRequest: request, modelSelection: undefined }, undefined, "low");
	expect(roster.audit("session").at(-1)?.data).toMatchObject({
		thinking: "off",
		effective: "session default",
		effectiveThinking: "low",
		outcome: "started",
	});
	ctx.sessionManager.getSessionId = () => "fork";
	policy.bind(ctx);
	expect(roster.audit("fork")).toEqual([]);
	expect(roster.audit("session")).toHaveLength(4);
});

it("classifies selection failures without retaining diagnostics and ignores unset requests", () => {
	const roster = new AgentRoster(() => []);
	const policy = new OverridePolicy(true, undefined, roster);
	policy.bind(root());
	const target = { caller: "root", type: "worker", definitionModel: "@secret" };
	policy.selectionFailed({}, target, "private diagnostic");
	expect(roster.audit("session")).toEqual([]);
	for (const [error, reason] of [
		["Model tier @secret is unmapped.", "tier unavailable"],
		["registry unavailable", "registry unavailable"],
		["private diagnostic", "selection error"],
	] as const) {
		policy.selectionFailed({ thinking: "max" }, target, error);
		expect(roster.audit("session").at(-1)?.data).toMatchObject({
			source: "definition",
			thinking: "max",
			effective: "unknown",
			outcome: "selection failed",
			reason,
		});
	}
	expect(JSON.stringify(roster.audit("session"))).not.toContain("private diagnostic");
});

it("keeps cancelled dialogs in their original root and skips unavailable audit roots", async () => {
	const roster = new AgentRoster(() => []);
	const policy = new OverridePolicy(true, undefined, roster);
	const ctx = root();
	policy.bind(ctx);
	const waiting = policy.approve(...call);
	ctx.sessionManager.getSessionId = () => "replacement";
	policy.bind(ctx);
	await expect(waiting).rejects.toThrow(/cancelled/);
	expect(roster.audit("replacement")).toEqual([]);
	expect(roster.audit("session")[0]?.data).toMatchObject({ outcome: "cancelled while waiting" });
	for (let i = 0; i < 31; i++) roster.parent(`occupied-${i}`);
	for (const session of ["replacement", "x".repeat(129), ""]) {
		ctx.sessionManager.getSessionId = () => session;
		expect(await policy.approve(...call)).toBeDefined();
		expect(roster.audit(session)).toEqual([]);
	}
});

it("never stores arbitrary tokens, even valid-looking identifiers or forged fields", () => {
	const secret = "syntheticToken123";
	const roster = new AgentRoster(() => [{ id: secret, runId: secret } as import("../src/types.ts").AgentRecord]);
	const policy = new OverridePolicy(true, undefined, roster);
	policy.bind(root());
	const overrideRequest = { model: secret, thinking: secret };
	const selection = { source: secret, model: { provider: secret, id: secret } } as unknown as ModelSelection;
	for (const caller of [secret, `rpc/${secret}`, "rpc/second"]) {
		policy.refuse(overrideRequest, secret, { caller, type: secret, selection });
	}
	policy.started(
		{ type: secret, parentAgentId: secret, overrideRequest, modelSelection: selection },
		selection.model,
		secret,
	);
	const events = roster.audit("session");
	expect(JSON.stringify(events)).not.toContain(secret);
	expect(events[0]?.data).toMatchObject({ outcome: "[redacted]", thinking: "[redacted]" });
	expect(events[1]?.caller).toMatch(/^rpc\//);
	expect(events[2]?.caller).not.toBe(events[1]?.caller);
	expect(events.at(-1)?.data).toMatchObject({ effectiveThinking: "[redacted]" });
});

it("rejects changed effort, changed caller, cancellation and activation switch", async () => {
	const policy = new OverridePolicy(true);
	policy.bind(root());
	const issue = async () => (await policy.approve(...call))!;
	const first = await issue();
	expect(() => policy.consume(first, call[0])).toThrow(/changed/);
	const other = await issue();
	expect(() => policy.consume(other, { ...call[0], thinking: "off", parent: "child" })).toThrow(/changed/);
	const controller = new AbortController();
	const cancelled = (await policy.approve(...call, controller.signal))!;
	controller.abort();
	expect(() => policy.validate(cancelled, call[0])).toThrow(/stale/);
	await expect(policy.approve(...call, controller.signal)).rejects.toThrow(/cancelled/);
	const queued = policy.consume(await issue(), { ...call[0], thinking: "off" });
	const pending = await issue();
	const waiting = policy.approve(...call);
	policy.bind();
	await expect(waiting).rejects.toThrow(/cancelled while waiting/);
	expect(queued).toThrow(/stale/);
	expect(() => policy.validate(pending, call[0])).toThrow(/stale/);
});

it("times out a stalled UI, cancels waiting requests, and ignores late answers", async () => {
	const clock = new FakeClock();
	const policy = new OverridePolicy(true, clock);
	const first = deferred<string>();
	const next = deferred<string>();
	policy.bind(root(vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(next.promise)));
	const timeout = expect(policy.approve(...call)).rejects.toThrow(/timed out/);
	const waiter = new AbortController();
	const waiting = policy.approve(...call, waiter.signal);
	waiter.abort();
	await expect(waiting).rejects.toThrow(/cancelled while waiting/);
	expect(
		await policy.approve({ caller: "root", type: "worker", prompt: "ok", selection: selected }, { model: " " }),
	).toBeUndefined();
	clock.advance(60_000);
	await timeout;
	const second = policy.approve(...call);
	first.resolve("Approve once");
	next.resolve("Deny");
	await expect(second).rejects.toThrow(/denied/);
	policy.bind(
		root(async () => {
			throw new Error("no UI");
		}),
	);
	await expect(policy.approve(...call)).rejects.toThrow(/denied/);
});

it("serializes owner decisions without blocking default routes", async () => {
	const clock = new FakeClock();
	const policy = new OverridePolicy(true, clock);
	const first = deferred<string>();
	const next = deferred<string>();
	const select = vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(next.promise);
	policy.bind(root(select));
	const one = policy.approve(...call);
	const two = policy.approve({ caller: "root", type: "worker", prompt: "assignment B", selection: selected }, request);
	await policy.approve({ caller: "root", type: "worker", prompt: "ordinary", selection: selected }, { thinking: " " });
	clock.advance(59_000);
	first.resolve("Deny");
	await expect(one).rejects.toThrow(/denied/);
	clock.advance(2_000);
	next.resolve("Approve once");
	const claim = (await two)!;
	expect(select).toHaveBeenCalledTimes(2);
	expect(() => policy.defer(claim, "assignment B", request, "2030-01-01T00:00:00.000Z")).toThrow(/changed/);
	expect(() => policy.defer(claim, "other", request)).toThrow(/changed/);
	expect(() => policy.defer(claim, "assignment B", { model: "different" })).toThrow(/changed/);
	expect(() => policy.defer(claim, "assignment B", { model: request.model })).toThrow(/changed/);
	const held = policy.defer(claim, "assignment B", request);
	policy.consume(held, { type: "worker", prompt: "assignment B", selection: selected, thinking: "off" });
	expect(() => policy.defer(claim, "assignment B", request)).toThrow(/spent/);
});

it("spends the grant before the router runs, including on failure or a rebind", async () => {
	const ctx = root();
	const policy = new OverridePolicy(true);
	policy.bind(ctx);
	const claim = (await policy.approve(...call))!;
	await expect(
		policy.admit(claim, call[0], async () => {
			expect(() => policy.validate(claim, call[0])).toThrow(/spent/);
			throw new Error("router failed");
		}),
	).rejects.toThrow("router failed");
	expect(() => policy.defer(claim, call[0].prompt, request)).toThrow(/spent/);
	const probing = (await policy.approve(...call))!;
	await expect(
		policy.admit(probing, call[0], async (recheck) => {
			recheck();
			policy.bind(ctx);
			recheck();
			throw new Error("unexpected second probe");
		}),
	).rejects.toThrow(/stale/);
	const retry = (await policy.approve(...call))!;
	await expect(policy.admit(retry, call[0], async () => policy.bind(ctx))).rejects.toThrow(/stale/);
	const last = (await policy.approve(...call))!;
	ctx.sessionManager.getSessionId = () => "switched";
	expect(() => policy.defer(last, call[0].prompt, request)).toThrow(/stale/);
});

it.each([
	[80, 24],
	[36, 18],
])("pages the full assignment at %ix%i", async (columns, rows) => {
	const stdout = process.stdout;
	const previous = { columns: stdout.columns, rows: stdout.rows };
	onTestFinished(() => {
		Object.assign(stdout, previous);
	});
	Object.assign(stdout, { columns, rows });
	const policy = new OverridePolicy(true);
	const prompt = "x".repeat(8000);
	const pages: string[] = [];
	let back = true;
	policy.bind(
		root(async (title, options) => {
			expect(options[0]).toBe("Deny");
			expect(title.split("\n").length).toBeLessThanOrEqual(rows - 13);
			for (const line of title.split("\n")) expect(line.length).toBeLessThanOrEqual(columns - 2);
			if (back && options.includes("Previous page")) {
				back = false;
				pages.pop();
				return "Previous page";
			}
			pages.push(title.split("\n").slice(1).join(""));
			return options[1]!;
		}),
	);
	expect(await policy.approve({ ...call[0], prompt }, request)).toBeDefined();
	expect(pages.join("")).toContain(prompt);
	for (const field of ["route", "caller", "target", "model", "thinking"])
		expect(pages.join("")).toContain(`"${field}":`);
});

it("refuses a clipped terminal or a resize during confirmation", async () => {
	const stdout = process.stdout;
	const previous = { columns: stdout.columns, rows: stdout.rows };
	onTestFinished(() => {
		Object.assign(stdout, previous);
	});
	const policy = new OverridePolicy(true);
	const select = vi.fn(async () => {
		stdout.rows = 12;
		return "Approve once";
	});
	policy.bind(root(select));
	Object.assign(stdout, { columns: 80, rows: 24 });
	await expect(policy.approve(...call)).rejects.toThrow(/denied/);
	await expect(policy.approve(...call)).rejects.toThrow(/denied/);
	expect(select).toHaveBeenCalledOnce();
});

it("cannot approve a hidden page or advance after cancellation", async () => {
	const policy = new OverridePolicy(true);
	const long = { ...call[0], prompt: "x".repeat(8000) };
	policy.bind(root());
	await expect(policy.approve(long, request)).rejects.toThrow(/denied/);
	const controller = new AbortController();
	const select = vi.fn(async () => {
		controller.abort();
		return "Next page";
	});
	policy.bind(root(select));
	await expect(policy.approve(long, request, controller.signal)).rejects.toThrow(/denied/);
	expect(select).toHaveBeenCalledOnce();
});

it("asks through a bound SDK UI even when the host keeps the default print mode", async () => {
	const select = vi.fn(async () => "Approve once");
	const policy = new OverridePolicy(true);
	policy.bind({ ...root(select), mode: "print" });
	expect(await policy.approve(...call)).toBeDefined();
	expect(select).toHaveBeenCalledOnce();
});

it("bounds headless decisions and never trusts an old receipt for resume", async () => {
	const roster = new AgentRoster(() => []);
	const policy = new OverridePolicy(true, undefined, roster);
	await expect(policy.approve(...call)).rejects.toThrow(/no trusted/);
	policy.bind({ ...root(), hasUI: false });
	for (let i = 0; i <= AUDIT_LIMIT; i++) await expect(policy.approve(...call)).rejects.toThrow(/no trusted/);
	expect(roster.audit("session")).toHaveLength(AUDIT_LIMIT);
	expect(roster.audit("session")[0]?.sequence).toBe(2);
	const record = { id: "agent-1", type: "worker", overrideRequest: request, modelSelection: selected };
	await expect(
		policy.confirmResume({ ...record, modelSelection: undefined }, { prompt: "resume", caller: "root" }),
	).rejects.toThrow(/unavailable/);
	await policy.confirmResume({ id: "agent-1", type: "worker" }, { prompt: "default", caller: "root" });
	await new OverridePolicy().confirmResume(record, { prompt: "standalone", caller: "root" });
	policy.bind(root());
	await policy.confirmResume(record, { prompt: "resume", caller: "root" });
	await expect(
		policy.confirmResume({ ...record, overrideRequest: {} }, { prompt: "blank", caller: "root" }),
	).rejects.toThrow(/damaged/);
});
