/** Real multi-extension sessions, with one stock SDK shared by every workspace. */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { createHarness, type Harness, type HarnessOptions } from "@nredd/pi-test-lib/harness";
import { sandboxTmpdir } from "@nredd/pi-test-lib/sandbox";

const ROOT = new URL("../../../../", import.meta.url);
const HOSTS = [
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"@earendil-works/pi-ai",
	"typebox",
] as const;

function setEnvironment(values: Record<string, string>): () => void {
	const previous = Object.keys(values).map((key) => [key, process.env[key]] as const);
	Object.assign(process.env, values);
	return () => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

/** Each fixture owns Pi, XDG and temporary state. Bun caches HOME at process startup. */
export function isolateStackHome() {
	const { sandbox: root, restore } = sandboxTmpdir();
	const reset = setEnvironment({
		PI_CODING_AGENT_DIR: join(root, "agent"),
		PI_DEFERRED_TOOLS_CONFIG: join(root, "agent/deferred-tools.json"),
		XDG_CONFIG_HOME: join(root, ".config"),
	});
	return {
		root,
		cleanup() {
			reset();
			restore();
		},
	};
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
	writeFileSync(
		join(bin, "qmd"),
		`#!/usr/bin/env node
require("node:fs").appendFileSync(process.env.PI_MEMORY_DIR + "/qmd-calls", process.argv.slice(2).join(" ") + "\\n");
process.exitCode = 1;
`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(root, "agent/web-search.json"),
		JSON.stringify({ toolActivation, allowBrowserCookies: false, autoOpenBrowser: false }),
	);
	return setEnvironment({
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
	});
}

/** Refuse package-local host copies before importing any extension code; tests inject a copy `root`. */
export function assertHostIdentity(workspace: string, root: URL = ROOT): void {
	const directory = new URL(`packages/${workspace}/`, root);
	const parent = new URL("package.json", directory);
	for (const name of HOSTS) {
		const remove = fileURLToPath(new URL("node_modules/", directory));
		try {
			const expected = resolveHost(name, new URL("package.json", ROOT));
			const actual = resolveHost(name, parent);
			if (actual !== expected) {
				throw new Error(`${name}: workspace resolved '${actual}', stack resolved '${expected}'`);
			}
		} catch (error) {
			throw new Error(
				`Host identity check failed for ${workspace}: ${String(error)}. Delete '${remove}' and use root npm ci.`,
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

/** Use the entry the package ships, including compiled extensions. */
export async function loadExtension(workspace: string): Promise<ExtensionFactory> {
	assertHostIdentity(workspace);
	const manifest = new URL(`packages/${workspace}/package.json`, ROOT);
	const { pi } = JSON.parse(readFileSync(manifest, "utf8"));
	return loadFactory(new URL(pi.extensions[0], manifest), workspace === "memory");
}

export function packageDir(workspace: string): string {
	return fileURLToPath(new URL(`packages/${workspace}/`, ROOT));
}

export interface StackOptions {
	cwd?: string;
	fauxProvider?: HarnessOptions["fauxProvider"];
	factories: ExtensionFactory[];
	settings?: HarnessOptions["settings"];
	useModelRuntimeStream?: boolean;
	withConfiguredAuth?: boolean;
	sessionManager?: HarnessOptions["sessionManager"];
	modelsJson?: HarnessOptions["modelsJson"];
	/** Replaces the harness loader: its own extension factories load and `factories` is ignored. */
	resourceLoader?: HarnessOptions["resourceLoader"];
	mode?: "print" | "json" | "rpc" | "tui";
	ui?: ExtensionUIContext;
}

/** Create and bind one real session; clean up even when startup fails. */
export async function startStack({ factories, mode = "print", ui, ...options }: StackOptions): Promise<Harness> {
	const harness = await createHarness({ ...options, extensionFactories: factories });
	try {
		await harness.session.bindExtensions({ mode, uiContext: ui });
		return harness;
	} catch (error) {
		harness.cleanup();
		throw error;
	}
}
