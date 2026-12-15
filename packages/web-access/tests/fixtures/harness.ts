/** Shared in-process helpers: a disposable agent directory, fresh module loads and a scripted `fetch`. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, onTestFinished, vi } from "vitest";

/**
 * A scratch directory removed when the current test ends (or, at module level, when the file's tests end).
 *
 * @param prefix Name prefix inside the OS temp directory.
 */
export function tempDir(prefix: string): string {
	return makeTestTempDir(prefix, (cleanup) => {
		try {
			onTestFinished(cleanup);
		} catch {
			afterAll(cleanup);
		}
	});
}

/**
 * A scratch directory shared by every test in the file, removed after the last one.
 *
 * @param prefix Name prefix inside the OS temp directory.
 */
export function sharedTempDir(prefix: string): string {
	return makeTestTempDir(prefix, afterAll);
}

/** Environment variables a provider reads credentials or routing from; every harness run starts without them. */
let baseline: NodeJS.ProcessEnv | undefined;
const AMBIENT_KEYS = /(_API_KEY|_TOKEN|_ENDPOINT|_URL|_ZONE)$/;

/**
 * Point `PI_CODING_AGENT_DIR` at a fresh directory holding `web-search.json`, and restore everything afterwards.
 *
 * @param config The config object (or raw text, for malformed-file cases); `undefined` writes no file.
 * @param env Extra environment variables; `undefined` values delete the variable.
 * @returns The agent directory.
 */
export function withConfig(config?: unknown, env: Record<string, string | undefined> = {}): string {
	const dir = tempDir("pi-web-access-test-");
	// A test may call this more than once; every call starts from the environment the test began with.
	const saved = baseline ?? { ...process.env };
	if (baseline) {
		for (const key of Object.keys(process.env)) delete process.env[key];
		Object.assign(process.env, baseline);
	} else {
		baseline = saved;
		onTestFinished(() => {
			baseline = undefined;
		});
	}
	for (const key of Object.keys(process.env))
		if (AMBIENT_KEYS.test(key) || key === "SERPDIVE_MODEL") delete process.env[key];
	process.env.PI_CODING_AGENT_DIR = dir;
	delete process.env.XDG_CONFIG_HOME;
	if (config !== undefined) {
		writeFileSync(join(dir, "web-search.json"), typeof config === "string" ? config : JSON.stringify(config));
	}
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	onTestFinished(() => {
		for (const key of Object.keys(process.env)) delete process.env[key];
		Object.assign(process.env, saved);
	});
	return dir;
}

/** Load a source module with no cached state, so module-level config caches start empty. */
export async function freshImport<T = Record<string, any>>(path: string): Promise<T> {
	vi.resetModules();
	return (await import(/* @vite-ignore */ new URL(`../../src/${path}`, import.meta.url).pathname)) as T;
}

/** One scripted reply: a `Response`, a thrown error, or a function deciding from the request. */
export type FetchReply = Response | Error | ((url: string, init?: RequestInit) => Response | Promise<Response>);

/**
 * Replace `fetch` with a recorder that answers from `replies` in order (the last reply repeats).
 *
 * @returns The recorded `{ url, init }` calls.
 */
export function stubFetch(...replies: FetchReply[]): { url: string; init?: RequestInit }[] {
	const calls: { url: string; init?: RequestInit }[] = [];
	vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		calls.push({ url, init });
		const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
		if (reply instanceof Error) throw reply;
		return typeof reply === "function" ? reply(url, init) : reply.clone();
	});
	return calls;
}

/** A JSON `Response`. */
export const json = (body: unknown, status = 200): Response => Response.json(body, { status });
