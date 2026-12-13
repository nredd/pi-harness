/**
 * Compatibility layer that lets the upstream `node:test` suites run unchanged under Vitest.
 *
 * Upstream tests call `test(name, fn)` with a `node:test` context (`t.after`, `t.test`, `t.mock.method`,
 * `t.diagnostic`) and re-import the extension with a cache-busting query. This module provides the same
 * surface on top of Vitest, so the upstream assertions stay verbatim.
 */
import { afterEach, vi, test as vitestTest } from "vitest";

type Cleanup = () => void | Promise<void>;

/** The subset of the `node:test` `TestContext` the upstream suites use. */
export interface NodeTestContext {
	after(fn: Cleanup): void;
	diagnostic(message: string): void;
	test(name: string, fn: (child: NodeTestContext) => unknown): Promise<void>;
	mock: {
		method(target: object, key: string, implementation: (...args: any[]) => unknown): { mock: { restore(): void } };
	};
}

/** Create a context whose registered cleanups and mocks run through `finish`. */
function createContext(): { context: NodeTestContext; finish: () => Promise<void> } {
	const cleanups: Cleanup[] = [];
	const context: NodeTestContext = {
		after: (fn) => {
			cleanups.push(fn);
		},
		diagnostic: () => {},
		test: async (_name, fn) => {
			const child = createContext();
			try {
				await fn(child.context);
			} finally {
				await child.finish();
			}
		},
		mock: {
			method: (target, key, implementation) => {
				const spy = vi
					.spyOn(target as Record<string, (...args: any[]) => unknown>, key)
					.mockImplementation(implementation);
				cleanups.push(() => spy.mockRestore());
				return { mock: { restore: () => spy.mockRestore() } };
			},
		},
	};
	const finish = async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	};
	return { context, finish };
}

export interface NodeTestOptions {
	skip?: boolean;
}

/** `node:test` style `test`: the callback may take a context argument. */
export function test(
	name: string,
	optionsOrFn: NodeTestOptions | ((t: NodeTestContext) => unknown),
	maybeFn?: (t: NodeTestContext) => unknown,
): void {
	const options = typeof optionsOrFn === "function" ? {} : optionsOrFn;
	const fn = (typeof optionsOrFn === "function" ? optionsOrFn : maybeFn) as (t: NodeTestContext) => unknown;
	(options.skip ? vitestTest.skip : vitestTest)(name, async () => {
		const { context, finish } = createContext();
		try {
			await fn(context);
		} finally {
			await finish();
		}
	});
}

/** Load a fresh copy of the extension entry (module state included), replacing the `?cache-bust` imports. */
export async function freshIndex(): Promise<typeof import("../../src/index.ts")> {
	vi.resetModules();
	return import("../../src/index.ts");
}

/** Load a fresh copy of the config module. */
export async function freshConfig(): Promise<typeof import("../../src/config.ts")> {
	vi.resetModules();
	return import("../../src/config.ts");
}

afterEach(() => {
	vi.restoreAllMocks();
});
