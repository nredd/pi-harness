import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { expect, it, vi } from "vitest";
import { type ModelSelection, selectModel } from "../src/model-selection.ts";
import { OverridePolicy } from "../src/override-policy.ts";

function root(select: (title: string) => Promise<string> = async () => "Approve once") {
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

it("treats a design critic like any other call, binds the route and never logs assignments", async () => {
	const policy = new OverridePolicy(true);
	const select = vi.fn(async () => "Approve once");
	const ctx = root(select);
	policy.bind(ctx);
	const claim = (await policy.approve(...call))!;
	expect(select).toHaveBeenCalledWith(
		expect.stringContaining("private assignment"),
		["Deny", "Approve once"],
		expect.anything(),
	);
	expect(policy.decisions().join()).not.toContain("private assignment");
	expect(policy.decisions().join()).toContain("approved once");
	policy.started({ type: call[0].type, overrideRequest: request, modelSelection: selected }, undefined, "low");
	expect(JSON.parse(policy.decisions().at(-1)!)).toMatchObject({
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

it("logs only requested and known override fields", async () => {
	const policy = new OverridePolicy(true);
	policy.bind(root());
	await policy.approve(call[0], { thinking: "off" });
	expect(JSON.parse(policy.decisions().at(-1)!)).toEqual({
		caller: "root",
		target: "review-coherence",
		source: selected.source,
		thinking: "off",
		effective: "test/explicit",
		outcome: "approved once",
	});
	await policy.approve(call[0], { model: request.model });
	expect(JSON.parse(policy.decisions().at(-1)!)).toEqual({
		caller: "root",
		target: "review-coherence",
		source: selected.source,
		model: "test/explicit",
		effective: "test/explicit",
		outcome: "approved once",
	});
	policy.started({ type: call[0].type, overrideRequest: request, modelSelection: undefined }, undefined, "low");
	expect(JSON.parse(policy.decisions().at(-1)!)).toMatchObject({
		model: "test/explicit",
		thinking: "off",
		effective: "session default",
		effectiveThinking: "low",
		outcome: "started",
	});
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
	const retry = (await policy.approve(...call))!;
	await expect(policy.admit(retry, call[0], async () => policy.bind(ctx))).rejects.toThrow(/stale/);
	const last = (await policy.approve(...call))!;
	ctx.sessionManager.getSessionId = () => "switched";
	expect(() => policy.defer(last, call[0].prompt, request)).toThrow(/stale/);
});

it("keeps the route and requested fields next to the choices after a long assignment", async () => {
	const select = vi.fn(async (_title: string) => "Approve once");
	const policy = new OverridePolicy(true);
	policy.bind(root(select));
	const prompt = "x".repeat(8000);
	await policy.approve({ ...call[0], prompt }, request);
	const title = select.mock.calls[0]![0];
	expect(title).toContain(prompt);
	const end = title.slice(title.indexOf(prompt) + prompt.length);
	for (const field of ["route", "caller", "target", "model", "thinking"]) expect(end).toContain(`"${field}":`);
});

it("asks through a bound SDK UI even when the host keeps the default print mode", async () => {
	const select = vi.fn(async () => "Approve once");
	const policy = new OverridePolicy(true);
	policy.bind({ ...root(select), mode: "print" });
	expect(await policy.approve(...call)).toBeDefined();
	expect(select).toHaveBeenCalledOnce();
});

it("bounds headless decisions and never trusts an old receipt for resume", async () => {
	const policy = new OverridePolicy(true);
	for (let i = 0; i < 65; i++) await expect(policy.approve(...call)).rejects.toThrow(/no trusted/);
	expect(policy.decisions()).toHaveLength(64);
	const record = { type: "worker", overrideRequest: request, modelSelection: selected };
	await expect(
		policy.confirmResume({ ...record, modelSelection: undefined }, { prompt: "resume", caller: "root" }),
	).rejects.toThrow(/unavailable/);
	await policy.confirmResume({ type: "worker" }, { prompt: "default", caller: "root" });
	await new OverridePolicy().confirmResume(record, { prompt: "standalone", caller: "root" });
	policy.bind(root());
	await policy.confirmResume(record, { prompt: "resume", caller: "root" });
	await expect(
		policy.confirmResume({ ...record, overrideRequest: {} }, { prompt: "blank", caller: "root" }),
	).rejects.toThrow(/damaged/);
});
