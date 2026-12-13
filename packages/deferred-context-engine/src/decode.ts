/**
 * Boundary decoders for the deferred context engine (anti-slop).
 */
import type { Dict } from "./types.ts";

const toStr = Object.prototype.toString;

export const isString = (v: unknown): v is string => toStr.call(v) === "[object String]";

export const isObject = (v: unknown): v is Dict => toStr.call(v) === "[object Object]";

// biome-ignore lint/complexity/noBannedTypes: a runtime guard for arbitrary callables.
export const isFunction = (v: unknown): v is Function => toStr.call(v) === "[object Function]" || v instanceof Function;

export function uniqueNames(names: unknown[]): string[] {
	return [...new Set(names.filter((name): name is string => isString(name) && name.length > 0))];
}

/** Preserve synchronous hosts; only thenable transitions become asynchronous. */
export function settleTransition<T, R>(value: T | PromiseLike<T>, finish: (settled: T) => R): R | PromiseLike<R> {
	return value != null && isFunction((value as PromiseLike<T>).then)
		? (value as PromiseLike<T>).then(finish)
		: finish(value as T);
}

/** The message of a thrown value, whether or not it is an `Error`. */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
