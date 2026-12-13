/** Real multi-extension sessions, with one host identity shared by every fork. */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
	createHarness,
	type FauxProviderRegistration,
	type Harness,
	type HarnessOptions,
} from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";

const ROOT = new URL("../../", import.meta.url);
/** Imported fork -> `packages/<dir>` workspace and its declared `pi.extensions` entry. */
const FORK_ENTRIES = {
	"pi-plan-mode": { dir: "plan-mode", entry: "dist/index.ts" },
	"rpiv-todo": { dir: "todo", entry: "src/index.ts" },
	"pi-subagents": { dir: "subagents", entry: "src/index.ts" },
} as const;
const OWNED_ENTRIES = {
	"@nredd/pi-dev-tools": "dev-tools",
	"@nredd/pi-session-kit": "session-kit",
	"@nredd/pi-subscription-router": "subscription-router",
} as const;
const HOSTS = [
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"@earendil-works/pi-ai",
	"typebox",
] as const;

export type ForkName = keyof typeof FORK_ENTRIES;
export type OwnedName = keyof typeof OWNED_ENTRIES;

/** Same bound as harness/power.py `STOP_TIMEOUT_S`. */
const WAKE_STOP_TIMEOUT_MS = 5_000;
/** Captured at import so a test that patches global timers cannot unbound teardown. */
const nativeSetTimeout = globalThis.setTimeout;

/** The `caffeinate` surface teardown uses; tests drive it with a fake emitter. */
export type WakeHelper = Pick<ChildProcess, "exitCode" | "signalCode" | "pid" | "kill"> & NodeJS.EventEmitter;

/**
 * Arm `expire` after `ms` and return its disarm. Tests inject one that fires at once or never.
 *
 * Parameters:
 *   expire (() => void): called when the bound elapses.
 *   ms (number): bound in milliseconds.
 *
 * Returns:
 *   () => void: cancels the pending expiry.
 */
export type Deadline = (expire: () => void, ms: number) => () => void;

/** Real bound on the timer captured at import. */
const nativeDeadline: Deadline = (expire, ms) => {
	const timer = nativeSetTimeout(expire, ms);
	return () => clearTimeout(timer);
};

/**
 * Wait for `child` to exit, at most `ms`.
 *
 * Parameters:
 *   child (WakeHelper): process already signalled.
 *   ms (number): bound in milliseconds.
 *   deadline (Deadline): arms the bound.
 *
 * Returns:
 *   Promise<boolean>: true when it exited within the bound.
 */
async function exitedWithin(child: WakeHelper, ms: number, deadline: Deadline): Promise<boolean> {
	let disarm: (() => void) | undefined;
	const timeout = new Promise<false>((resolve) => {
		disarm = deadline(() => resolve(false), ms);
	});
	try {
		return await Promise.race([once(child, "exit").then(() => true as const), timeout]);
	} finally {
		disarm?.();
	}
}

/**
 * Release the wake helper like harness/power.py: SIGTERM, bounded wait, then SIGKILL and one
 * more bounded wait.
 *
 * Parameters:
 *   wake (WakeHelper): the `caffeinate` helper.
 *   deadline (Deadline): arms each bounded wait; real timers by default.
 *
 * Raises:
 *   Error: the helper survived SIGKILL past the bound.
 */
export async function stopWake(wake: WakeHelper, deadline: Deadline = nativeDeadline): Promise<void> {
	if (wake.exitCode !== null || wake.signalCode !== null) return;
	wake.kill("SIGTERM");
	if (await exitedWithin(wake, WAKE_STOP_TIMEOUT_MS, deadline)) return;
	wake.kill("SIGKILL");
	if (!(await exitedWithin(wake, WAKE_STOP_TIMEOUT_MS, deadline)))
		throw new Error(`caffeinate ${wake.pid} survived SIGKILL for ${WAKE_STOP_TIMEOUT_MS} ms`);
}

/**
 * macOS holds the same process-scoped wake assertions as harness/power.py; other OSes hold none.
 *
 * Parameters:
 *   platform (NodeJS.Platform): host to hold for; tests pass the other OS.
 */
export function holdWake(platform: NodeJS.Platform = process.platform): WakeHelper | undefined {
	return platform === "darwin"
		? spawn("/usr/bin/caffeinate", ["-disu", "-w", String(process.pid)], { stdio: "ignore" })
		: undefined;
}

// Only fixture-owned agent directories may receive synthetic catalogs.
const stackAgentDirs = new Set<string>();

/**
 * Isolate Pi and peers before imports. HOME stays in the launcher's sandbox because
 * Bun caches homedir(); per-fixture Pi and XDG directories remain independent.
 * Idle-only `caffeinate -i` cannot prevent maintenance sleep, so the helper holds `-disu`;
 * `-w` releases assertions if the runner is killed before cleanup.
 *
 * Parameters:
 *   spawnWake (() => WakeHelper | undefined): starts the wake helper; tests inject a fake.
 */
export async function isolateStackHome(
	spawnWake: () => WakeHelper | undefined = holdWake,
): Promise<{ root: string; cleanup(): Promise<void> }> {
	let removeScratch!: () => void;
	const root = makeTestTempDir("pi-stack-", (cleanup) => {
		removeScratch = cleanup;
	});
	let wake: WakeHelper | undefined;
	const previous = new Map<string, string | undefined>();
	const agentDir = join(root, "agent");
	async function cleanup() {
		stackAgentDirs.delete(agentDir);
		try {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			removeScratch();
		} finally {
			if (wake) await stopWake(wake);
		}
	}
	try {
		try {
			const child = spawnWake();
			if (child) await once(child, "spawn");
			wake = child;
		} catch (error) {
			throw new Error("Cannot hold macOS wake assertions for stack tests", { cause: error });
		}
		// Subagent task dirs live under XDG_STATE_HOME (os.tmpdir() as fallback); keep both inside this root so cleanup removes them (#678, #900).
		mkdirSync(join(root, "tmp"));
		for (const [key, value] of Object.entries({
			PI_CODING_AGENT_DIR: agentDir,
			XDG_CONFIG_HOME: join(root, ".config"),
			TMPDIR: join(root, "tmp"),
			XDG_STATE_HOME: join(root, "state"),
		})) {
			previous.set(key, process.env[key]);
			process.env[key] = value;
		}
		stackAgentDirs.add(agentDir);
		return { root, cleanup };
	} catch (error) {
		try {
			await cleanup();
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "Could not set up or roll back the stack fixture");
		}
		throw error;
	}
}

/**
 * Keep the real web/memory entries inert before either parent imports or child discovery.
 * Web 0.43.0 registers locally; session_start only resets/restores local caches. Eager
 * activation preserves every registered schema, cookies/browser UI are disabled, and
 * tests never execute its network tools (a fetch spy in specialists.test.ts enforces this).
 * PI_CODING_AGENT_DIR comes from isolateStackHome; the cache override also stays temporary.
 * Memory 0.4.2 reads PI_MEMORY_DIR at import. Updates/search/exit summaries are disabled,
 * but session_start STILL probes qmd. A first-on-PATH failing executable replaces that
 * external dependency for both parent and child loaders, with a log proving it was used.
 */
export function isolateResearchPackages(root: string, toolActivation: "eager" | "auto" = "eager"): () => void {
	const bin = join(root, "bin");
	const memory = join(root, "memory");
	mkdirSync(bin, { recursive: true });
	mkdirSync(memory, { recursive: true });
	mkdirSync(join(root, "agent"), { recursive: true });
	writeFileSync(join(bin, "qmd"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PI_MEMORY_DIR/qmd-calls"\nexit 1\n', {
		mode: 0o700,
	});
	writeFileSync(
		join(root, "agent/web-search.json"),
		JSON.stringify({ toolActivation, allowBrowserCookies: false, autoOpenBrowser: false }),
	);
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries({
		// An empty entry would put the working directory on PATH.
		PATH: process.env.PATH ? `${bin}:${process.env.PATH}` : bin,
		PI_MEMORY_DIR: memory,
		PI_MEMORY_QMD_UPDATE: "off",
		PI_MEMORY_NO_SEARCH: "1",
		PI_MEMORY_SNAPSHOT: "stable",
		PI_MEMORY_EXIT_SUMMARY: "0",
		PI_ALLOW_BROWSER_COOKIES: "0",
		FEYNMAN_ALLOW_BROWSER_COOKIES: "0",
		PI_WEB_ACCESS_CACHE_ROOT: join(root, "web-cache"),
	})) {
		previous.set(key, process.env[key]);
		process.env[key] = value;
	}
	return () => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

/** Refuse package-local host copies before importing any extension code; tests inject a copy `root`. */
export function assertHostIdentity(fork: ForkName, root: URL = ROOT): void {
	const directory = new URL(`packages/${FORK_ENTRIES[fork].dir}/`, root);
	const parent = new URL("package.json", directory);
	for (const name of HOSTS) {
		const remove = fileURLToPath(new URL("node_modules/", directory));
		try {
			const expected = resolveHost(name, new URL(import.meta.url));
			const actual = resolveHost(name, parent);
			if (actual !== expected) {
				throw new Error(`${name}: fork resolved '${actual}', stack resolved '${expected}'`);
			}
		} catch (error) {
			throw new Error(
				`Host identity check failed for ${fork}: ${String(error)}. Delete '${remove}' and use root npm ci.`,
				{ cause: error },
			);
		}
	}
}

/**
 * Both runtimes must use ESM import conditions and the actual importing directory.
 *
 * Parameters:
 *   name (string): host package specifier.
 *   parent (URL): importing file whose directory anchors resolution.
 *   bun (boolean): use Bun's resolver; the current runtime's by default.
 *
 * Returns:
 *   string: real path of the resolved entry.
 */
export function resolveHost(name: string, parent: URL, bun = process.versions.bun !== undefined): string {
	// Bun supports an explicit import.meta.resolve parent. Node requires an experimental
	// flag for that parent, but its require resolver accepts import conditions instead.
	if (bun) return realpathSync(fileURLToPath(import.meta.resolve(name, parent.href)));
	const resolution = { paths: undefined, conditions: new Set(["node", "import"]) };
	return realpathSync(createRequire(parent).resolve(name, resolution));
}

/** Import the declared real entry, not a copy or a test implementation. */
export async function loadFactory(url: URL, resetMemory = false): Promise<ExtensionFactory> {
	const loaded: unknown = await import(/* @vite-ignore */ url.href);
	if (!loaded || typeof loaded !== "object" || !("default" in loaded) || typeof loaded.default !== "function") {
		throw new Error(`Extension '${url.href}' has no default factory`);
	}
	if (resetMemory) {
		// Bun caches npm modules across test files, including import-time paths and qmd
		// probes. Use the package's own reset seams before binding a new private home.
		for (const key of [
			"_resetBaseDir",
			"_clearQmdStatusCaches",
			"_resetQmdJsResolutionForTest",
			"_resetMemorySnapshot",
		]) {
			if (!(key in loaded) || typeof Reflect.get(loaded, key) !== "function") {
				throw new Error(`Memory isolation requires ${key} in '${url.href}'`);
			}
			Reflect.apply(Reflect.get(loaded, key), undefined, []);
		}
	}
	return loaded.default as ExtensionFactory;
}

/** Load an imported fork package from `packages/` without installing anything in it. */
export async function loadFork(fork: ForkName): Promise<ExtensionFactory> {
	assertHostIdentity(fork);
	return loadFactory(new URL(`packages/${FORK_ENTRIES[fork].dir}/${FORK_ENTRIES[fork].entry}`, ROOT));
}

/** Load an owned workspace's real source entry; callers may also pass its createXxx factory directly. */
export async function loadOwned(name: OwnedName): Promise<ExtensionFactory> {
	return loadFactory(new URL(`packages/${OWNED_ENTRIES[name]}/src/index.ts`, ROOT));
}

/** Load pinned third-party manifest entries from this workspace, never the live install. */
export async function loadThirdParty(name: "workflow" | "deferred" | "web" | "memory"): Promise<ExtensionFactory> {
	const entries = {
		workflow: () => new URL("../extensions/workflow.ts", import.meta.resolve("@quintinshaw/pi-dynamic-workflows")),
		deferred: () => new URL(import.meta.resolve("pi-deferred-context-engine")),
		web: () => new URL("dist/index.js", import.meta.resolve("pi-web-access/package.json")),
		memory: () => new URL(import.meta.resolve("pi-memory")),
	};
	return loadFactory(entries[name](), name === "memory");
}

/** Write synthetic child models only into a fixture-owned agent directory. */
export function seedStackChildProviders(agentDir: string, providers: readonly FauxProviderRegistration[]): void {
	if (!stackAgentDirs.has(agentDir)) throw new Error("Cannot seed a non-fixture agent directory");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: Object.fromEntries(
				providers.map((provider) => {
					const model = provider.getModel();
					return [
						model.provider,
						{ api: provider.api, apiKey: "faux-key", baseUrl: model.baseUrl, models: provider.models },
					];
				}),
			),
		}),
	);
}

export interface StackOptions {
	cwd?: string;
	fauxProvider?: HarnessOptions["fauxProvider"];
	/** Additional synthetic providers to configure in child-owned runtimes. */
	childProviders?: readonly FauxProviderRegistration[];
	factories: ExtensionFactory[];
	settings?: HarnessOptions["settings"];
	useModelRuntimeStream?: boolean;
	withConfiguredAuth?: boolean;
	sessionManager?: HarnessOptions["sessionManager"];
	mode?: "print" | "json" | "rpc" | "tui";
	ui?: ExtensionUIContext;
}

/** Create and bind one real session; clean up even when startup fails. */
export async function startStack({
	factories,
	mode = "print",
	ui,
	childProviders = [],
	...options
}: StackOptions): Promise<Harness> {
	const harness = await createHarness({ ...options, extensionFactories: factories });
	try {
		const agentDir = process.env.PI_CODING_AGENT_DIR;
		if (agentDir && stackAgentDirs.has(agentDir)) {
			const providers = [...(options.withConfiguredAuth === false ? [] : [harness.faux]), ...childProviders];
			seedStackChildProviders(agentDir, providers);
		}
		await harness.session.bindExtensions({ mode, uiContext: ui });
		return harness;
	} catch (error) {
		harness.cleanup();
		throw error;
	}
}
