import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test, vi } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { NOT_RUN, PI_VERSION, runWslWindowsStockPiSmoke } from "../scripts/wsl-windows-stock-pi-smoke.mjs";
import { foregroundRefusal, parseOwnPids, stopOwnScript } from "./fixtures/wsl-windows-smoke-host.mjs";
import extension from "./fixtures/wsl-windows-stock-pi-smoke-extension.mjs";

const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
const temporary: string[] = [];
afterEach(async () => {
	Object.defineProperty(process, "platform", platform);
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const dir of temporary.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

interface RecordedCall {
	command: string;
	args: string[];
	options: { label: string; env: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number };
}

/** Build injectable effects for `runWslWindowsStockPiSmoke`. */
function fakes({
	failing,
	env = { PI_CU_WSL_WINDOWS_LIVE: "1", WSL_DISTRO_NAME: "Ubuntu" },
	error,
	binfmt = false,
}: {
	binfmt?: boolean;
	failing?: string;
	env?: NodeJS.ProcessEnv;
	error?: Error;
} = {}) {
	const calls: RecordedCall[] = [];
	const logs: string[] = [];
	const removed: string[] = [];
	return {
		calls,
		logs,
		removed,
		deps: {
			platform: "linux",
			env,
			wslProbes: {
				existsSync: () => binfmt,
				readFileSync: () => "Linux version 6.1 (gcc)",
			},
			access: async (file: string) => {
				if (file === failing) throw new Error("missing");
			},
			makePrefix: () => ({
				dir: "/tmp/pi-cu-wsl-win-smoke-test",
				remove: () => {
					removed.push("removed");
				},
			}),
			readFile: async (file: string) =>
				JSON.stringify(file.includes("pi-computer-use") ? manifest : { version: PI_VERSION }),
			log: (message: string) => {
				logs.push(message);
			},
			run: async (command: string, args: string[], options: RecordedCall["options"]) => {
				calls.push({ command, args, options });
				if (options.label === failing) throw error ?? new Error(`${options.label} failed`);
				return {
					stderr: "",
					stdout: options.label === "pack computer-use" ? "pi-cu-1.0.0.tgz\n" : "wsl windows output",
				};
			},
		},
	};
}

test("runs WSL Windows smoke steps and removes the temporary prefix", async () => {
	const { calls, logs, removed, deps } = fakes();
	assert.equal(await runWslWindowsStockPiSmoke(deps), 0);
	assert.deepEqual(
		calls.map((call) => call.options.label),
		[
			"Cargo probe",
			"install stock Pi",
			"pack computer-use",
			"install the packed package",
			"WSL Windows stock-Pi smoke session",
		],
	);
	assert.equal(calls[0].command, "cargo");
	assert.equal(calls[4].command, process.execPath);
	// The live session runs many Pi phases: its hang bound is above the five-minute default.
	assert.equal(calls[4].options.timeoutMs, 10 * 60_000);
	assert.match(calls[4].args[0], /wsl-windows-stock-pi-smoke-session\.mjs$/);
	assert.match(logs[0], new RegExp(`WSL Windows Stock Pi ${PI_VERSION} with ${manifest.name}@${manifest.version}`));
	assert.equal(logs.at(-1), "wsl windows output");
	assert.equal(removed.length, 1);
});

test("returns NOT RUN when approval, CI, WSL env, or Cargo probe fails", async () => {
	for (const [env, expected] of <[NodeJS.ProcessEnv, RegExp][]>[
		[{ WSL_DISTRO_NAME: "Ubuntu" }, /PI_CU_WSL_WINDOWS_LIVE=1 is required/],
		[{ PI_CU_WSL_WINDOWS_LIVE: "1", WSL_DISTRO_NAME: "Ubuntu", CI: "1" }, /CI cannot run/],
		[{ PI_CU_WSL_WINDOWS_LIVE: "1" }, /a WSL2 guest is required/],
	]) {
		const { calls, logs, deps } = fakes({ env });
		assert.equal(await runWslWindowsStockPiSmoke(deps), NOT_RUN);
		assert.match(logs[0], expected);
		assert.equal(calls.length, 0);
	}
	const interopOnly = fakes({ env: { PI_CU_WSL_WINDOWS_LIVE: "1", WSL_INTEROP: "/run/WSL/1_interop" } });
	assert.equal(await runWslWindowsStockPiSmoke(interopOnly.deps), 0);

	// The binfmt entry alone marks a WSL guest, as `detectWsl` reads it.
	const binfmtOnly = fakes({ env: { PI_CU_WSL_WINDOWS_LIVE: "1" }, binfmt: true });
	assert.equal(await runWslWindowsStockPiSmoke(binfmtOnly.deps), 0);

	const probeFail = fakes({ failing: "Cargo probe" });
	assert.equal(await runWslWindowsStockPiSmoke(probeFail.deps), NOT_RUN);
	assert.match(probeFail.logs[0], /cargo toolchain is unavailable/);
	assert.equal(
		probeFail.calls.some((call) => call.options.label === "install stock Pi"),
		false,
	);
});

test("reports NOT RUN on non-Linux or missing mingw prerequisite and uses default prefix cleanup", async () => {
	Object.defineProperty(process, "platform", { value: "win32" });
	assert.equal(await runWslWindowsStockPiSmoke(), NOT_RUN);
	const missing = fakes({ failing: "/usr/bin/x86_64-w64-mingw32-gcc" });
	assert.equal(await runWslWindowsStockPiSmoke(missing.deps), NOT_RUN);
	assert.match(missing.logs[0], /'\/usr\/bin\/x86_64-w64-mingw32-gcc' is missing/);

	const realPrefix = fakes();
	const { makePrefix: _injected, ...real } = realPrefix.deps;
	assert.equal(await runWslWindowsStockPiSmoke(real), 0);
	const prefix = realPrefix.calls[1].args[realPrefix.calls[1].args.indexOf("--prefix") + 1];
	assert.match(path.basename(prefix), /^pi-cu-wsl-win-smoke-/);
	await assert.rejects(fs.access(prefix), { code: "ENOENT" });
});

const FIXTURE = { pid: 7, isFocused: true, processName: "fixture.exe", zOrder: 3 };
const OVERLAY = { pid: 9, isFocused: false, processName: "overlay.exe", zOrder: 0 };

/** A stand-in helper executable that answers one request with `reply`, in a temporary directory. */
async function fakeHelper(reply: unknown): Promise<{ dir: string; exe: string }> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-cu-smoke-host-"));
	temporary.push(dir);
	const exe = path.join(dir, "helper");
	const script = `process.stdin.once("data", () => console.log(${JSON.stringify(JSON.stringify(reply))}));`;
	await fs.writeFile(exe, `#!${process.execPath}\n${script}\n`, { mode: 0o700 });
	return { dir, exe };
}

const listed = (...roots: unknown[]) => ({ ok: true, result: { roots } });
const refusalFor = async (reply: unknown, ownPids = "[7]") =>
	await foregroundRefusal((await fakeHelper(reply)).exe, ownPids, process.env);

test("reports contention only for another process seen holding the foreground", async () => {
	assert.equal(await refusalFor(listed(OVERLAY, FIXTURE)), undefined);
	assert.equal(await refusalFor(listed(OVERLAY)), undefined);
	assert.match(
		(await refusalFor(listed({ ...OVERLAY, isFocused: true }))) ?? "",
		/^CONTENTION: .*quiet desktop.*\(pid 9 \(overlay\.exe\) holds it\)$/,
	);
});

test("keeps the reason when the foreground check fails", async () => {
	for (const [reply, reason] of <[unknown, RegExp][]>[
		[{ ok: false, error: { code: "boom", message: "no desktop" } }, /code 'boom': 'no desktop'/],
		[{ ok: true, result: { roots: "none" } }, /roots '"none"', not an array/],
		[{ ok: true, result: { roots: { count: 0 } } }, /roots '\{"count":0\}', not an array/],
		[{ ok: true, result: {} }, /roots 'undefined', not an array/],
		[listed({ ...FIXTURE, pid: "seven" }), /root 0 has pid 'seven'/],
		[listed(FIXTURE, { ...OVERLAY, isFocused: 1 }), /root 1 has isFocused '1'/],
		[listed({ ...FIXTURE, processName: null }), /root 0 has processName 'null'/],
	]) {
		const refusal = (await refusalFor(reply)) ?? "";
		assert.match(refusal, /^foreground check failed: /);
		assert.match(refusal, reason);
	}
	assert.match((await refusalFor(listed(FIXTURE), '["7"]')) ?? "", /PI_CU_SMOKE_OWN_PIDS is '\["7"\]'/);
	assert.throws(() => parseOwnPids(undefined), /PI_CU_SMOKE_OWN_PIDS is 'undefined'/);
	assert.throws(
		() => parseOwnPids("[7"),
		(error: Error) => /PI_CU_SMOKE_OWN_PIDS is '\[7'/.test(error.message) && error.cause instanceof SyntaxError,
	);
	assert.match(
		(await foregroundRefusal("/nonexistent/helper", "[7]", process.env)) ?? "",
		/^foreground check failed: .*ENOENT/,
	);
});

test("an expected refusal with an overlay over the fixture passes and prints nothing", async () => {
	const { dir, exe } = await fakeHelper(listed(OVERLAY, FIXTURE));
	const logPath = path.join(dir, "tool-log.jsonl");
	const env = {
		PI_COMPUTER_USE_WSL_HOST_HELPER: exe,
		PI_CU_SMOKE_OWN_PIDS: "[7]",
		PI_CU_SMOKE_LOG: logPath,
	};
	for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
	type Handler = (event: Record<string, unknown>) => Promise<unknown>;
	const handlers = new Map<string, Handler>();
	extension({
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerProvider: () => {},
	} as unknown as Parameters<typeof extension>[0]);
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const refused = { toolName: "act_ui", isError: true, content: [{ type: "text", text: "failed (app_blocked)" }] };
	assert.equal(await handlers.get("tool_call")?.({ toolName: "act_ui" }), undefined);
	await handlers.get("tool_result")?.(refused);
	const records = (await fs.readFile(logPath, "utf8")).trim().split("\n");
	assert.equal(records.length, 1);
	assert.doesNotMatch(records[0] as string, /CONTENTION/);
	assert.equal(stderr.mock.calls.length, 0);

	// A blocked act is explained on stderr, never in the tool log.
	vi.stubEnv("PI_CU_SMOKE_OWN_PIDS", "[8]");
	const blocked = await handlers.get("tool_call")?.({ toolName: "act_ui" });
	assert.match(JSON.stringify(blocked), /"block":true,"reason":"CONTENTION: /);
	assert.match(String(stderr.mock.calls[0]?.[0]), /^CONTENTION: .*pid 7 .*\n$/);
	assert.equal((await fs.readFile(logPath, "utf8")).trim().split("\n").length, 1);
});

test("stops only processes running from the run's own staging directory", () => {
	const script = stopOwnScript("C:\\Temp\\o'run\\");
	assert.match(script, /^\$dir = 'C:\\Temp\\o''run\\'; /);
	assert.match(script, /\.Path\.StartsWith\(\$dir, \[StringComparison\]::OrdinalIgnoreCase\)/);
	assert.doesNotMatch(script, /taskkill|\/IM/);
});
