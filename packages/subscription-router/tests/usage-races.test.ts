/** Controlled completion order proves shared cache state follows read initiation, not network latency. */
import { describe, expect, it, vi } from "vitest";
import { type FailureContext, readEvidence, type UsageRead } from "../src/evidence.ts";
import { type FailureBoundary, UsageService } from "../src/usage.ts";

const T0 = 1_700_000_000_000;
const ctx = {} as never;
const body = (used: number) => new Response(JSON.stringify({ five_hour: { utilization: used } }));
const reader = (service: UsageService): UsageRead => ({
	get: (provider, options) => service.get(ctx, provider, options),
	followsBoundary: (snapshot, boundary) => service.followsBoundary(snapshot, boundary),
	decisionFor: (model, snapshot) => service.decisionFor(model, snapshot),
});
const failureAt = (failedAt: number, boundary: FailureBoundary): FailureContext => ({
	model: { provider: "anthropic", id: "claude-sonnet-4-5" },
	failedAt,
	boundary,
});

async function overlappingRollback<T>(
	confirm: (service: UsageService, failedAt: number) => Promise<T>,
	assertFirst: (result: T) => void,
	assertRest: (results: T[]) => void,
): Promise<void> {
	vi.useFakeTimers();
	let wall = T0;
	let elapsed = 0;
	const pending: ((response: Response) => void)[] = [];
	try {
		const service = new UsageService({
			now: () => wall,
			monotonicNow: () => elapsed,
			getAccessToken: async () => "synthetic",
			fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
		});
		const first = confirm(service, T0 - 120_000);
		await vi.advanceTimersByTimeAsync(0);
		wall = T0 - 60_000;
		elapsed = 1_000;
		const second = confirm(service, wall);
		await vi.advanceTimersByTimeAsync(0);
		wall += 2_000;
		elapsed += 2_000;
		const third = confirm(service, wall);
		await vi.advanceTimersByTimeAsync(0);
		expect(pending).toHaveLength(3);
		pending[0]?.(body(100));
		await vi.advanceTimersByTimeAsync(1_000);
		wall += 1_000;
		elapsed += 1_000;
		pending[1]?.(body(10));
		await vi.advanceTimersByTimeAsync(19_000);
		wall += 19_000;
		elapsed += 19_000;
		assertFirst(await first);
		pending[2]?.(body(20));
		assertRest(await Promise.all([second, third]));
	} finally {
		vi.useRealTimers();
	}
}

describe("usage read ownership", () => {
	it("reentrant monotonic clock preserves read ownership", async () => {
		const pending: ((response: Response) => void)[] = [];
		let nested: Promise<unknown> | undefined;
		let fired = false;
		const service = new UsageService({
			now: () => T0,
			monotonicNow: () => {
				if (!fired) {
					fired = true;
					nested = service.get(ctx, "anthropic", { boundary: service.failureBoundary() });
				}
				return 0;
			},
			getAccessToken: async () => "synthetic",
			fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
		});
		const first = service.get(ctx, "anthropic");
		await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
		pending[0]?.(body(10));
		pending[1]?.(body(100));
		await Promise.all([first, nested]);
		expect(service.peek("anthropic")?.windows[0]?.usedPercent).toBe(10);
	});

	it.each([
		{ point: "now", occurrence: 1 },
		{ point: "monotonicNow", occurrence: 1 },
		{ point: "monotonicNow", occurrence: 2 },
		{ point: "getAccessToken", occurrence: 1 },
		{ point: "fetch", occurrence: 1 },
	] as const)("preserves ownership when injected $point call $occurrence reenters", async ({ point, occurrence }) => {
		let fired = false;
		let observed = 0;
		let nested: Promise<unknown> | undefined;
		let calls = 0;
		const reenter = (name: string) => {
			if (point === name && !fired && ++observed === occurrence) {
				fired = true;
				nested = service.get(ctx, "anthropic", { boundary: service.failureBoundary() });
			}
		};
		const service = new UsageService({
			now: () => {
				reenter("now");
				return T0;
			},
			monotonicNow: () => {
				reenter("monotonicNow");
				return 0;
			},
			getAccessToken: async () => {
				reenter("getAccessToken");
				return "synthetic";
			},
			fetch: async () => {
				const used = ++calls === 1 ? 10 : 100;
				reenter("fetch");
				return body(used);
			},
		});
		await service.get(ctx, "anthropic");
		await nested;
		expect(fired).toBe(true);
		expect(service.peek("anthropic")?.windows[0]?.usedPercent).toBe(point === "fetch" ? 100 : 10);
	});
	it("returns its own unsuperseded fresh read below a timestamp floor", async () => {
		const service = new UsageService({
			now: () => T0,
			getAccessToken: async () => "synthetic",
			fetch: async () => body(10),
		});
		expect((await service.get(ctx, "anthropic", { fresh: true, notBefore: T0 + 1000 })).windows[0]?.usedPercent).toBe(
			10,
		);
	});
	it("returns an error when both superseded and successor reads fail", async () => {
		const pending: ((response: Response) => void)[] = [];
		const service = new UsageService({
			now: () => T0,
			getAccessToken: async () => "synthetic",
			fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
		});
		const first = service.get(ctx, "anthropic");
		await vi.waitFor(() => expect(pending).toHaveLength(1));
		const second = service.get(ctx, "anthropic", { boundary: service.failureBoundary() });
		await vi.waitFor(() => expect(pending).toHaveLength(2));
		pending[1]?.(new Response(null, { status: 500 }));
		await second;
		pending[0]?.(new Response(null, { status: 500 }));
		expect((await first).status).toBe("error");
	});
	it("a bounded joiner keeps its own eligible read when a successor fails", async () => {
		const wall = T0;
		const pending: ((response: Response) => void)[] = [];
		const service = new UsageService({
			now: () => wall,
			monotonicNow: () => 0,
			getAccessToken: async () => "synthetic",
			fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
		});
		const boundary = service.failureBoundary();
		const first = service.get(ctx, "anthropic", { fresh: true, notBefore: T0 + 1000 });
		const joined = service.get(ctx, "anthropic", { fresh: true, boundary });
		await vi.waitFor(() => expect(pending).toHaveLength(1));
		const successor = service.get(ctx, "anthropic", { fresh: true, boundary: service.failureBoundary() });
		await vi.waitFor(() => expect(pending).toHaveLength(2));
		pending[0]?.(body(100));
		pending[1]?.(new Response(null, { status: 500 }));
		expect((await joined).windows[0]?.usedPercent).toBe(100);
		await Promise.all([first, successor]);
	});

	it("a timestamp-only timeout rejects a successor below its explicit floor", async () => {
		vi.useFakeTimers();
		try {
			let wall = T0;
			const pending: ((response: Response) => void)[] = [];
			const service = new UsageService({
				now: () => wall,
				monotonicNow: () => 0,
				getAccessToken: async () => "synthetic",
				fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
			});
			const first = service.get(ctx, "anthropic", { fresh: true, notBefore: T0 });
			await vi.advanceTimersByTimeAsync(0);
			wall -= 60_000;
			const successor = service.get(ctx, "anthropic", { fresh: true, boundary: service.failureBoundary() });
			await vi.advanceTimersByTimeAsync(0);
			pending[1]?.(body(100));
			await vi.advanceTimersByTimeAsync(20_000);
			expect((await first).status).not.toBe("available");
			await successor;
		} finally {
			vi.useRealTimers();
		}
	});
	it("a cache read before a post-rollback failure boundary is not reused", async () => {
		let wall = T0;
		let calls = 0;
		const service = new UsageService({
			now: () => wall,
			monotonicNow: () => 0,
			getAccessToken: async () => "synthetic",
			fetch: async () => body(++calls === 1 ? 100 : 10),
		});
		await service.get(ctx, "anthropic");
		wall -= 60_000;
		const boundary = service.failureBoundary();
		const result = await service.get(ctx, "anthropic", { fresh: true, notBefore: wall, boundary });
		expect(calls).toBe(2);
		expect(result.windows[0]?.usedPercent).toBe(10);
		expect(await readEvidence(reader(service)).decide(failureAt(wall, boundary))).toEqual({ kind: "clear" });
	});

	it("opposing wall steps do not let an earlier cache read follow a failure boundary", async () => {
		let wall = T0;
		let elapsed = 0;
		let calls = 0;
		const service = new UsageService({
			now: () => wall,
			monotonicNow: () => elapsed,
			getAccessToken: async () => "synthetic",
			fetch: async () => body(++calls === 1 ? 100 : 10),
		});
		await service.get(ctx, "anthropic");
		wall = T0 - 59_000;
		elapsed = 1_000;
		const failedAt = wall;
		const boundary = service.failureBoundary();
		wall = T0 + 2_000;
		elapsed = 2_000;
		expect(await readEvidence(reader(service)).decide(failureAt(failedAt, boundary))).toEqual({ kind: "clear" });
		expect(calls).toBe(2);
		// The post-boundary read is reused by a later confirmation of the same failure.
		expect(await readEvidence(reader(service)).decide(failureAt(failedAt, boundary))).toEqual({ kind: "clear" });
		expect(calls).toBe(2);
	});

	it.each(["timeout", "failed successor"] as const)(
		"a read initiated after a post-rollback boundary confirms despite wall order: %s",
		async (ending) => {
			vi.useFakeTimers();
			let wall = T0;
			const pending: ((response: Response) => void)[] = [];
			try {
				const service = new UsageService({
					now: () => wall,
					monotonicNow: () => 0,
					getAccessToken: async () => "synthetic",
					fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
				});
				// The failure is stamped at T0, then the wall steps back before it is confirmed.
				wall = T0 - 60_000;
				const confirm = readEvidence(reader(service)).decide(failureAt(T0, service.failureBoundary()));
				await vi.advanceTimersByTimeAsync(0);
				wall += 1_000;
				const successor = service.get(ctx, "anthropic", { fresh: true, notBefore: T0 - 1 });
				await vi.advanceTimersByTimeAsync(0);
				expect(pending).toHaveLength(2);
				if (ending === "timeout") {
					pending[1]?.(body(100));
					await vi.advanceTimersByTimeAsync(20_000);
				} else {
					pending[0]?.(body(100));
					await vi.advanceTimersByTimeAsync(0);
					pending[1]?.(new Response("unavailable", { status: 503 }));
				}
				expect(await confirm).toMatchObject({ kind: "block" });
				await successor;
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("only reads initiated after a known local boundary follow it", async () => {
		const service = new UsageService({
			now: () => T0,
			getAccessToken: async () => "synthetic",
			fetch: async () => body(100),
		});
		const boundary = service.failureBoundary();
		const snapshot = await service.get(ctx, "anthropic", { fresh: true, notBefore: T0, boundary });
		expect(service.followsBoundary(snapshot, boundary)).toBe(true);
		expect(service.followsBoundary(snapshot, service.failureBoundary())).toBe(false);
		expect(service.followsBoundary({ ...snapshot }, boundary)).toBe(false);
		const foreign = new UsageService({
			now: () => T0,
			getAccessToken: async () => "synthetic",
			fetch: async () => body(1),
		});
		const unknown = foreign.failureBoundary();
		expect(service.followsBoundary(snapshot, unknown)).toBe(false);
		expect(await service.get(ctx, "anthropic", { fresh: true, notBefore: T0, boundary: unknown })).toMatchObject({
			status: "error",
			message: "Unknown usage failure boundary.",
		});
	});

	it("opposing wall steps do not let an earlier in-flight read follow a failure boundary", async () => {
		let wall = T0;
		let elapsed = 0;
		const pending: ((response: Response) => void)[] = [];
		const service = new UsageService({
			now: () => wall,
			monotonicNow: () => elapsed,
			getAccessToken: async () => "synthetic",
			fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
		});
		const warm = service.get(ctx, "anthropic");
		await vi.waitFor(() => expect(pending).toHaveLength(1));
		// Back 60 s, failure, forward 60 s: net wall advance equals elapsed time.
		wall = T0 - 59_000;
		elapsed = 1_000;
		const failedAt = wall;
		const boundary = service.failureBoundary();
		wall = T0 + 2_000;
		elapsed = 2_000;
		const confirm = readEvidence(reader(service)).decide(failureAt(failedAt, boundary));
		await vi.waitFor(() => expect(pending).toHaveLength(2));
		// A second confirmation of the same failure shares the post-boundary read.
		const shared = service.get(ctx, "anthropic", { fresh: true, notBefore: failedAt, boundary });
		await Promise.resolve();
		expect(pending).toHaveLength(2);
		pending[0]?.(body(100));
		pending[1]?.(body(10));
		// The superseded warm-up takes its newer owner's result, never the reverse.
		expect((await warm).windows[0]?.usedPercent).toBe(10);
		expect(await confirm).toEqual({ kind: "clear" });
		expect((await shared).windows[0]?.usedPercent).toBe(10);
	});

	it("post-invalidation substitution uses initiation order, not wall order", async () => {
		let wall = T0;
		let calls = 0;
		const pending: ((response: Response) => void)[] = [];
		const service = new UsageService({
			now: () => wall,
			monotonicNow: () => 0,
			getAccessToken: async () => "synthetic",
			fetch: () =>
				++calls === 1 ? new Promise<Response>((resolve) => pending.push(resolve)) : Promise.resolve(body(100)),
		});
		const boundary = service.failureBoundary();
		const confirm = readEvidence(reader(service)).decide(failureAt(T0, boundary));
		await vi.waitFor(() => expect(pending).toHaveLength(1));
		service.invalidate("anthropic");
		wall = T0 - 60_000;
		const replacement = await service.get(ctx, "anthropic");
		expect(replacement.retrievedAt).toBeLessThan(T0);
		pending[0]?.(body(10));
		const evidence = await confirm;
		expect(evidence).toMatchObject({ kind: "block", decision: { block: true, window: "five_hour" } });
	});

	it("final evidence acceptance uses the boundary, not wall order", async () => {
		let wall = T0;
		const service = new UsageService({
			now: () => wall,
			getAccessToken: async () => "synthetic",
			fetch: async () => body(100),
		});
		const boundary = service.failureBoundary();
		wall = T0 - 60_000;
		expect(await readEvidence(reader(service)).decide(failureAt(T0, boundary))).toMatchObject({ kind: "block" });
		const { followsBoundary: _ignored, ...unordered } = reader(service);
		expect(await readEvidence(unordered).decide(failureAt(T0, service.failureBoundary()))).toEqual({
			kind: "clear",
		});
	});

	it("rollback between overlapping confirmations with failure boundaries", async () => {
		await overlappingRollback(
			(service, failedAt) => readEvidence(reader(service)).decide(failureAt(failedAt, service.failureBoundary())),
			(result) => expect(result).toEqual({ kind: "clear" }),
			(results) => expect(results).toEqual([{ kind: "clear" }, { kind: "clear" }]),
		);
	});

	it("rollback between overlapping confirmations", async () => {
		await overlappingRollback(
			(service, notBefore) => service.get(ctx, "anthropic", { fresh: true, notBefore }),
			(result) => expect(result.windows[0]?.usedPercent).toBe(10),
			() => {},
		);
	});
	it("pre-failure cache is not timeout evidence", async () => {
		vi.useFakeTimers();
		let wall = T0;
		let elapsed = 0;
		let calls = 0;
		try {
			const service = new UsageService({
				now: () => wall,
				monotonicNow: () => elapsed,
				getAccessToken: async () => "synthetic",
				fetch: () => (++calls === 1 ? Promise.resolve(body(100)) : new Promise(() => {})),
			});
			await service.get(ctx, "anthropic");
			elapsed = 60_000;
			wall = T0 - 60_000;
			const result = service.get(ctx, "anthropic", { fresh: true, notBefore: wall });
			await vi.advanceTimersByTimeAsync(20_000);
			expect((await result).status).not.toBe("available");
		} finally {
			vi.useRealTimers();
		}
	});
	it("a cache older than a failure is not timeout evidence on the 30-second reuse path", async () => {
		vi.useFakeTimers();
		let wall = T0;
		let elapsed = 0;
		let calls = 0;
		try {
			const service = new UsageService({
				now: () => wall,
				monotonicNow: () => elapsed,
				getAccessToken: async () => "synthetic",
				fetch: () => (++calls === 1 ? Promise.resolve(body(100)) : new Promise(() => {})),
			});
			await service.get(ctx, "anthropic");
			elapsed = 30_000;
			wall = T0 - 30_000;
			const result = service.get(ctx, "anthropic", { fresh: true, notBefore: wall });
			await vi.advanceTimersByTimeAsync(20_000);
			expect(calls).toBe(2);
			expect((await result).status).not.toBe("available");
		} finally {
			vi.useRealTimers();
		}
	});
	it.each(["deadline", "timely", "abort", "stopped-abort", "too-old"] as const)(
		"handles overlapping lookup/fetch at the outer deadline: %s",
		async (ending) => {
			vi.useFakeTimers();
			vi.setSystemTime(T0);
			try {
				let lookups = 0;
				const pending: ((response: Response) => void)[] = [];
				const service = new UsageService({
					now: () => Date.now(),
					getAccessToken: async () => {
						if (++lookups === 2) await new Promise((resolve) => setTimeout(resolve, 9_000));
						return "synthetic";
					},
					fetch: (_url, options) =>
						new Promise<Response>((resolve, reject) => {
							pending.push(resolve);
							options.signal?.addEventListener("abort", () => reject(new DOMException("timeout", "AbortError")));
						}),
				});
				const controller = new AbortController();
				// A foreign listener that stops the event hides the abort from `waitForCaller`.
				if (ending === "stopped-abort")
					controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
				const addListener = vi.spyOn(controller.signal, "addEventListener");
				const removeListener = vi.spyOn(controller.signal, "removeEventListener");
				const early = service.get(ctx, "anthropic", {
					fresh: true,
					notBefore: ending === "too-old" ? T0 + 1 : T0,
					signal: controller.signal,
				});
				await vi.advanceTimersByTimeAsync(5_000);
				const late = service.get(ctx, "anthropic", { fresh: true, notBefore: Date.now() });
				await vi.advanceTimersByTimeAsync(1_000);
				expect(pending).toHaveLength(1);
				pending[0]?.(body(100)); // R2 already owns the read when R1 completes at t=6s.
				await vi.advanceTimersByTimeAsync(13_000);
				if (ending === "timely") pending[1]?.(body(25));
				if (ending === "abort" || ending === "stopped-abort") controller.abort();
				await vi.advanceTimersByTimeAsync(1_000);
				expect(Date.now() - T0).toBe(20_000);
				expect(pending).toHaveLength(2); // R2 fetch starts at t=14s and aborts at t=24s.
				if (ending === "abort" || ending === "stopped-abort" || ending === "too-old") {
					expect((await early).message).toBe(
						ending === "too-old" ? "Usage request timed out." : "Usage request was cancelled.",
					);
				} else {
					expect(await early).toMatchObject({
						status: "available",
						retrievedAt: ending === "timely" ? T0 + 5_000 : T0,
						windows: [{ usedPercent: ending === "timely" ? 25 : 100 }],
					});
				}
				expect(addListener).toHaveBeenCalledTimes(1);
				expect(removeListener).toHaveBeenCalledTimes(1);
				await vi.advanceTimersByTimeAsync(4_000);
				if (ending === "timely") {
					expect((await late).status).toBe("available");
					expect(service.peek("anthropic")?.windows[0]?.usedPercent).toBe(25);
				} else {
					expect((await late).message).toBe("Usage request timed out.");
					expect(service.peek("anthropic")).toBeUndefined();
					expect((await service.get(ctx, "anthropic", { force: true })).message).toContain("Backing off");
				}
				expect(removeListener).toHaveBeenCalledTimes(1);
				expect(vi.getTimerCount()).toBe(0);
			} finally {
				vi.useRealTimers();
			}
		},
	);
	it.each([60_000, 300_000])(
		"selects the fresh completed read over an older cache after rollback at the outer deadline (elapsed=%i)",
		async (cacheAge) => {
			vi.useFakeTimers();
			let wall = T0;
			let elapsed = 0;
			const pending: ((response: Response) => void)[] = [];
			try {
				const service = new UsageService({
					now: () => wall,
					monotonicNow: () => elapsed,
					getAccessToken: async () => "synthetic",
					fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
				});
				const prime = service.get(ctx, "anthropic");
				await vi.advanceTimersByTimeAsync(0);
				pending[0]?.(body(10));
				await prime;
				elapsed = cacheAge;
				wall = T0 - 60_000;
				const early = service.get(ctx, "anthropic", { fresh: true, notBefore: wall });
				await vi.advanceTimersByTimeAsync(5_000);
				elapsed += 5_000;
				wall += 5_000;
				const late = service.get(ctx, "anthropic", { fresh: true, notBefore: wall });
				await vi.advanceTimersByTimeAsync(1_000);
				elapsed += 1_000;
				wall += 1_000;
				expect(pending).toHaveLength(3);
				pending[1]?.(body(100));
				await vi.advanceTimersByTimeAsync(14_000);
				elapsed += 14_000;
				wall += 14_000;
				const result = await early;
				expect(result.windows[0]?.usedPercent).toBe(100);
				expect(service.decisionFor({ provider: "anthropic", id: "sonnet" }, result).block).toBe(true);
				pending[2]?.(body(20));
				await late;
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("answers a signal aborted during the credential lookup as cancelled at once", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(T0);
		try {
			const controller = new AbortController();
			const service = new UsageService({
				now: () => Date.now(),
				getAccessToken: () => {
					controller.abort();
					return new Promise<string>(() => {});
				},
				fetch: () => Promise.reject(new Error("no fetch expected")),
			});
			const result = service.get(ctx, "anthropic", { signal: controller.signal });
			await vi.advanceTimersByTimeAsync(0);
			const settled = await Promise.race([result, Promise.resolve("pending")]);
			expect(settled).toMatchObject({ status: "error", message: "Usage request was cancelled." });
			await vi.runAllTimersAsync();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps each caller's deadline across a chain and uses its newest completed evidence", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(T0);
		try {
			let lookups = 0;
			const pending: ((response: Response) => void)[] = [];
			const service = new UsageService({
				now: () => Date.now(),
				getAccessToken: async () => {
					if (++lookups > 1) await new Promise((resolve) => setTimeout(resolve, 9_000));
					return "synthetic";
				},
				fetch: (_url, options) =>
					new Promise<Response>((resolve, reject) => {
						pending.push(resolve);
						options.signal?.addEventListener("abort", () => reject(new DOMException("timeout", "AbortError")));
					}),
			});
			const early = service.get(ctx, "anthropic", { fresh: true, notBefore: T0 });
			await vi.advanceTimersByTimeAsync(1_000);
			const joined = service.get(ctx, "anthropic", { fresh: true, notBefore: T0 });
			await vi.advanceTimersByTimeAsync(4_000);
			const middle = service.get(ctx, "anthropic", { fresh: true, notBefore: Date.now() });
			await vi.advanceTimersByTimeAsync(1_000);
			pending[0]?.(body(100));
			await vi.advanceTimersByTimeAsync(9_000);
			const latest = service.get(ctx, "anthropic", { fresh: true, notBefore: Date.now() });
			pending[1]?.(body(50)); // R2 completes at 15s, already superseded by R3.
			await vi.advanceTimersByTimeAsync(5_000);
			expect(Date.now() - T0).toBe(20_000);
			expect(await early).toMatchObject({
				status: "available",
				retrievedAt: T0 + 5_000,
				windows: [{ usedPercent: 50 }],
			});
			await vi.advanceTimersByTimeAsync(1_000);
			expect(await joined).toEqual(await early);
			await vi.advanceTimersByTimeAsync(4_000);
			expect(await middle).toEqual(await early);
			await vi.advanceTimersByTimeAsync(9_000);
			expect((await latest).message).toBe("Usage request timed out.");
			expect(pending).toHaveLength(3);
			expect(service.peek("anthropic")).toBeUndefined();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([false, true])("does not let a superseded read overwrite a newer success (old failure=%s)", async (fail) => {
		let now = T0;
		const pending: ((response: Response) => void)[] = [];
		const service = new UsageService({
			now: () => now,
			getAccessToken: async () => "synthetic",
			fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
		});
		const early = service.get(ctx, "anthropic");
		await vi.waitFor(() => expect(pending).toHaveLength(1));
		now++;
		const late = service.get(ctx, "anthropic", { fresh: true, notBefore: now });
		await vi.waitFor(() => expect(pending).toHaveLength(2));
		pending[1]?.(body(100));
		await late;
		pending[0]?.(fail ? new Response("private-response", { status: 429 }) : body(1));
		await early;
		expect(service.peek("anthropic")).toMatchObject({
			status: "available",
			retrievedAt: now,
			windows: [{ usedPercent: 100 }],
		});
		now++;
		const next = service.get(ctx, "anthropic", { fresh: true, notBefore: now });
		await vi.waitFor(() => expect(pending).toHaveLength(3));
		pending[2]?.(body(25));
		expect((await next).status).toBe("available");
	});

	it("does not downgrade a newer success with a superseded failed refresh's stale cache", async () => {
		let now = T0;
		const pending: ((response: Response) => void)[] = [];
		const service = new UsageService({
			now: () => now,
			monotonicNow: () => now - T0,
			getAccessToken: async () => "synthetic",
			fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
		});
		const warm = service.get(ctx, "anthropic");
		await vi.waitFor(() => expect(pending).toHaveLength(1));
		pending[0]?.(body(10));
		await warm;
		now += 300_000;
		const early = service.get(ctx, "anthropic");
		await vi.waitFor(() => expect(pending).toHaveLength(2));
		now++;
		const late = service.get(ctx, "anthropic", { fresh: true, notBefore: now });
		await vi.waitFor(() => expect(pending).toHaveLength(3));
		pending[2]?.(body(100));
		await late;
		pending[1]?.(new Response("private-response", { status: 500 }));
		await early;
		expect(service.peek("anthropic")).toMatchObject({
			status: "available",
			retrievedAt: now,
			windows: [{ usedPercent: 100 }],
		});
	});

	it.each([
		[false, 500],
		[true, 500],
		[false, 429],
		[true, 429],
	] as const)(
		"retains its own confirmation when the newer read fails (older first=%s, status=%s)",
		async (olderFirst, status) => {
			let now = T0;
			const pending: ((response: Response) => void)[] = [];
			const service = new UsageService({
				now: () => now,
				getAccessToken: async () => "synthetic",
				fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
			});
			const early = service.get(ctx, "anthropic", { fresh: true, notBefore: now });
			await vi.waitFor(() => expect(pending).toHaveLength(1));
			now++;
			const late = service.get(ctx, "anthropic", { fresh: true, notBefore: now });
			await vi.waitFor(() => expect(pending).toHaveLength(2));
			if (olderFirst) {
				pending[0]?.(body(100));
				await new Promise((resolve) => setTimeout(resolve, 0));
			}
			pending[1]?.(new Response("private-response", { status }));
			await late;
			if (!olderFirst) pending[0]?.(body(100));
			expect(await early).toMatchObject({ status: "available", retrievedAt: T0, windows: [{ usedPercent: 100 }] });
			expect(service.peek("anthropic")).toBeUndefined();
			expect((await service.get(ctx, "anthropic", { force: true })).message).toContain("Backing off");
			expect(pending).toHaveLength(2);
		},
	);

	it.each([false, true])("follows the newer confirming read (older finishes first=%s)", async (olderFirst) => {
		let now = T0;
		const pending: ((response: Response) => void)[] = [];
		const service = new UsageService({
			now: () => now,
			getAccessToken: async () => "synthetic",
			fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
		});
		const early = service.get(ctx, "anthropic", { fresh: true, notBefore: now });
		await vi.waitFor(() => expect(pending).toHaveLength(1));
		now++;
		const late = service.get(ctx, "anthropic", { fresh: true, notBefore: now });
		await vi.waitFor(() => expect(pending).toHaveLength(2));
		if (olderFirst) {
			pending[0]?.(body(100));
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(service.peek("anthropic")).toBeUndefined();
		}
		pending[1]?.(body(25));
		const newest = await late;
		if (!olderFirst) pending[0]?.(body(100));
		expect(await early).toBe(newest);
		expect(service.peek("anthropic")).toBe(newest);
		expect(pending).toHaveLength(2);
	});

	it.each(["abort", "timeout"] as const)(
		"bounds a superseded caller on %s without cancelling the newer read",
		async (ending) => {
			vi.useFakeTimers();
			try {
				let now = T0;
				const pending: ((response: Response) => void)[] = [];
				const service = new UsageService({
					now: () => now,
					getAccessToken: async () => "synthetic",
					fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
				});
				const controller = new AbortController();
				const early = service.get(ctx, "anthropic", { force: true, signal: controller.signal });
				await vi.advanceTimersByTimeAsync(0);
				now++;
				const late = service.get(ctx, "anthropic", { fresh: true, notBefore: now });
				await vi.advanceTimersByTimeAsync(0);
				pending[0]?.(body(100));
				await vi.advanceTimersByTimeAsync(0);
				if (ending === "abort") controller.abort();
				else await vi.advanceTimersByTimeAsync(20_000);
				if (ending === "abort") expect((await early).message).toContain("cancelled");
				else expect(await early).toMatchObject({ status: "available", windows: [{ usedPercent: 100 }] });
				pending[1]?.(body(25));
				await late;
				await vi.advanceTimersByTimeAsync(0);
				expect(service.peek("anthropic")?.windows[0]?.usedPercent).toBe(25);
				expect((await service.get(ctx, "anthropic", { force: true })).message).toContain("once per minute");
				expect(pending).toHaveLength(2);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each([false, true])("retains its confirmation after a newer timeout (older first=%s)", async (olderFirst) => {
		vi.useFakeTimers();
		try {
			let now = T0;
			const pending: ((response: Response) => void)[] = [];
			const service = new UsageService({
				now: () => now,
				getAccessToken: async () => "synthetic",
				fetch: (_url, options) =>
					new Promise<Response>((resolve, reject) => {
						pending.push(resolve);
						if (pending.length === 2) {
							options?.signal?.addEventListener("abort", () => reject(new DOMException("timeout", "AbortError")));
						}
					}),
			});
			const early = service.get(ctx, "anthropic", { fresh: true, notBefore: now });
			await vi.advanceTimersByTimeAsync(0);
			now++;
			const late = service.get(ctx, "anthropic", { fresh: true, notBefore: now });
			await vi.advanceTimersByTimeAsync(0);
			if (olderFirst) pending[0]?.(body(100));
			await vi.advanceTimersByTimeAsync(10_000);
			expect(await late).toMatchObject({ status: "error", message: "Usage request timed out." });
			if (!olderFirst) pending[0]?.(body(100));
			expect(await early).toMatchObject({ status: "available", retrievedAt: T0 });
			expect(service.peek("anthropic")).toBeUndefined();
			expect((await service.get(ctx, "anthropic", { force: true })).message).toContain("Backing off");
			expect(pending).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not use its own response when it predates the requested freshness boundary", async () => {
		let now = T0;
		const pending: ((response: Response) => void)[] = [];
		const service = new UsageService({
			now: () => now,
			getAccessToken: async () => "synthetic",
			fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
		});
		const early = service.get(ctx, "anthropic", { fresh: true, notBefore: T0 + 1 });
		await vi.waitFor(() => expect(pending).toHaveLength(1));
		now++;
		const late = service.get(ctx, "anthropic", { fresh: true, notBefore: now });
		await vi.waitFor(() => expect(pending).toHaveLength(2));
		pending[1]?.(new Response(null, { status: 500 }));
		await late;
		pending[0]?.(body(100));
		expect((await early).status).toBe("error");
	});

	it("evaluates the exact returned snapshot even when a later cache read disagrees", async () => {
		let now = T0;
		let used = 0;
		const service = new UsageService({
			now: () => now,
			getAccessToken: async () => "synthetic",
			fetch: async () => body(used),
		});
		const first = await service.get(ctx, "anthropic");
		now++;
		used = 100;
		await service.get(ctx, "anthropic", { fresh: true, notBefore: now });
		const model = { provider: "anthropic", id: "sonnet" };
		expect(service.decisionFor(model).block).toBe(true);
		expect(service.decisionFor(model, first).block).toBe(false);
	});

	it("a pre-cancelled manual refresh neither reads credentials nor consumes the manual allowance", async () => {
		let calls = 0;
		const service = new UsageService({
			now: () => T0,
			getAccessToken: async () => {
				calls++;
				return "synthetic";
			},
			fetch: async () => body(1),
		});
		const signal = AbortSignal.abort();
		expect((await service.get(ctx, "anthropic", { force: true, signal })).message).toContain("cancelled");
		expect(calls).toBe(0);
		expect((await service.get(ctx, "anthropic", { force: true })).status).toBe("available");
		expect(calls).toBe(1);
		expect((await service.get(ctx, "anthropic", { signal })).message).toContain("cancelled");
	});
});
