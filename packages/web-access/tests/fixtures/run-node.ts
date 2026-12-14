/**
 * In-process stand-in for `spawnSync(process.execPath, ["--input-type=module"], { input })`.
 *
 * Upstream tests ran each scenario in a fresh Node child so module state, globals and the environment were
 * pristine. A child cannot contribute to Vitest coverage, so the scenario runs here instead, in the worker,
 * against freshly reset modules. Everything the script touches (globals, `process`, the environment, the
 * working directory) is restored afterwards, and runs are serialized because they share those globals.
 */
import { fileURLToPath } from "node:url";
import { parse } from "acorn";
import { vi } from "vitest";
import { tempDir } from "./harness.ts";

/** The spawn-like result the converted tests read. */
export interface RunResult {
	status: number | null;
	stdout: string;
	stderr: string;
	signal: null;
	error?: Error;
}

/** The `spawnSync` options the converted tests pass. */
export interface RunOptions {
	input?: string;
	env?: NodeJS.ProcessEnv;
	cwd?: string;
	encoding?: string;
	maxBuffer?: number;
	timeout?: number;
}

/** Thrown by the patched `process.exit` to unwind the script. */
class ExitSignal extends Error {
	constructor(readonly code: number) {
		super(`process.exit(${code})`);
	}
}

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
	...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

let queue: Promise<unknown> = Promise.resolve();
let pristine: PropertyDescriptorMap = {};

/**
 * Remember the globals as the worker started, before any test file touched them. A script then begins from
 * these, as a fresh child would, even when an earlier in-process call replaced `fetch` or a timer.
 */
export function capturePristine(): void {
	pristine = Object.getOwnPropertyDescriptors(globalThis);
}

function applyPristine(): void {
	for (const [key, descriptor] of Object.entries(pristine)) {
		const current = Object.getOwnPropertyDescriptor(globalThis, key);
		if (current?.value !== descriptor.value || current?.get !== descriptor.get) {
			Object.defineProperty(globalThis, key, descriptor);
		}
	}
}

/** Import one specifier the way the child's native ESM loader did, but through Vitest's module graph. */
async function importSpecifier(specifier: string): Promise<unknown> {
	if (specifier.startsWith("file://")) {
		const url = new URL(specifier);
		return import(/* @vite-ignore */ fileURLToPath(url) + url.search);
	}
	return import(/* @vite-ignore */ specifier);
}

interface Node {
	type: string;
	start: number;
	end: number;
	[key: string]: unknown;
}

/** Turn ES module source into an async function body: hoist static imports, rewrite dynamic ones. */
export function toFunctionBody(source: string): string {
	const ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowAwaitOutsideFunction: true });
	const edits: { start: number; end: number; text: string }[] = [];
	const hoisted: string[] = [];
	const visit = (node: unknown): void => {
		if (node === null || typeof node !== "object") return;
		if (Array.isArray(node)) {
			for (const item of node) visit(item);
			return;
		}
		const current = node as Node;
		if (current.type === "ImportDeclaration") {
			const specifier = JSON.stringify((current.source as { value: string }).value);
			const parts = (
				current.specifiers as { type: string; local: { name: string }; imported?: { name: string } }[]
			).map((entry) => {
				if (entry.type === "ImportDefaultSpecifier") return `default: ${entry.local.name}`;
				if (entry.type === "ImportNamespaceSpecifier") return `*${entry.local.name}`;
				return entry.imported?.name === entry.local.name
					? entry.local.name
					: `${entry.imported?.name}: ${entry.local.name}`;
			});
			const namespace = parts.find((part) => part.startsWith("*"));
			if (namespace) hoisted.push(`const ${namespace.slice(1)} = await __import(${specifier});`);
			else if (parts.length > 0) hoisted.push(`const { ${parts.join(", ")} } = await __import(${specifier});`);
			else hoisted.push(`await __import(${specifier});`);
			edits.push({ start: current.start, end: current.end, text: "" });
			return;
		}
		if (current.type === "MetaProperty") {
			edits.push({ start: current.start, end: current.end, text: "__meta" });
			return;
		}
		if (current.type === "ImportExpression") {
			edits.push({ start: current.start, end: (current.source as Node).start, text: "__import(" });
		}
		for (const [key, value] of Object.entries(current)) if (key !== "type") visit(value);
	};
	visit(ast.body);
	let body = source;
	for (const edit of edits.sort((a, b) => b.start - a.start)) {
		body = body.slice(0, edit.start) + edit.text + body.slice(edit.end);
	}
	return `${hoisted.join("\n")}\n${body}`;
}

/** Globals owned by the test runner and the coverage instrumenter; a script run must never remove them. */
const RUNNER_OWNED = /^__(coverage__|VITEST|vitest|vite)/;

/** Snapshot the property descriptors of an object so they can be put back exactly. */
function snapshot(target: object): () => void {
	const before = Object.getOwnPropertyDescriptors(target);
	return () => {
		for (const key of Reflect.ownKeys(target)) {
			if (!(key in before) && !(typeof key === "string" && RUNNER_OWNED.test(key))) Reflect.deleteProperty(target, key);
		}
		for (const [key, descriptor] of Object.entries(before)) {
			const current = Object.getOwnPropertyDescriptor(target, key);
			if (current?.value !== descriptor.value || current?.get !== descriptor.get || current?.set !== descriptor.set) {
				Object.defineProperty(target, key, descriptor);
			}
		}
	};
}

async function execute(args: string[], options: RunOptions): Promise<RunResult> {
	const flagged = args.indexOf("-e");
	const source = flagged >= 0 ? (args[flagged + 1] ?? "") : (options.input ?? "");
	const stdout: string[] = [];
	const stderr: string[] = [];
	const restoreGlobals = snapshot(globalThis);
	const restoreProcess = snapshot(process);
	const restoreStdout = snapshot(process.stdout);
	const restoreStderr = snapshot(process.stderr);
	const restoreConsole = snapshot(console);
	const restoreAbortSignal = snapshot(AbortSignal);
	const previousEnv = { ...process.env };
	const previousCwd = process.cwd();
	const sink = (lines: string[]) => (chunk: unknown) => {
		lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
		return true;
	};
	const logger =
		(lines: string[]) =>
		(...parts: unknown[]) => {
			lines.push(`${parts.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ")}\n`);
		};
	const mocked: string[] = [];
	let status: number | null = 0;
	let failure: Error | undefined;
	try {
		if (options.env) {
			for (const key of Object.keys(process.env)) delete process.env[key];
			Object.assign(process.env, options.env);
		}
		if (options.cwd) process.chdir(options.cwd);
		process.stdout.write = sink(stdout) as typeof process.stdout.write;
		process.stderr.write = sink(stderr) as typeof process.stderr.write;
		for (const name of ["log", "info", "debug"] as const) console[name] = logger(stdout);
		for (const name of ["warn", "error"] as const) console[name] = logger(stderr);
		process.exit = ((code?: number) => {
			throw new ExitSignal(code ?? 0);
		}) as typeof process.exit;
		vi.resetModules();
		applyPristine();
		const scriptVi = new Proxy(vi, {
			get(target, key, receiver) {
				if (key !== "doMock") return Reflect.get(target, key, receiver);
				return (specifier: string, factory?: () => unknown) => {
					mocked.push(specifier);
					return target.doMock(specifier, factory as never);
				};
			},
		});
		const run = new AsyncFunction("__import", "__meta", "vi", "tempDir", toFunctionBody(source));
		await run(importSpecifier, { url: import.meta.url }, scriptVi, tempDir);
	} catch (error) {
		if (error instanceof ExitSignal) status = error.code;
		else {
			status = 1;
			failure = error instanceof Error ? error : new Error(String(error));
			stderr.push(`${failure.stack ?? failure.message}\n`);
		}
	} finally {
		for (const specifier of mocked) vi.doUnmock(specifier);
		vi.resetModules();
		restoreConsole();
		restoreStdout();
		restoreStderr();
		restoreProcess();
		restoreAbortSignal();
		restoreGlobals();
		process.chdir(previousCwd);
		for (const key of Object.keys(process.env)) delete process.env[key];
		Object.assign(process.env, previousEnv);
	}
	return {
		status,
		stdout: stdout.join(""),
		stderr: stderr.join(""),
		signal: null,
		...(failure ? { error: failure } : {}),
	};
}

/**
 * Run a script the way `spawnSync(process.execPath, args, options)` would, without spawning.
 *
 * @param args Node arguments; only `-e <script>` matters, the rest are accepted for call-site compatibility.
 * @param options The script on `input`, plus the environment and working directory it runs under.
 * @returns The exit status and what the script wrote to stdout and stderr.
 */
export function runNode(args: string[], options: RunOptions = {}): Promise<RunResult> {
	const result = queue.then(() => execute(args, options));
	queue = result.catch(() => undefined);
	return result;
}
