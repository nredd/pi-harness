import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test, vi } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { NOT_RUN, PI_VERSION, runWslWindowsStockPiSmoke } from "../scripts/wsl-windows-stock-pi-smoke.mjs";
import {
	CONTENTION,
	explainFailure,
	foregroundRefusal,
	parseOwnPids,
	stopOwnScript,
} from "./fixtures/wsl-windows-smoke-host.mjs";
import extension from "./fixtures/wsl-windows-stock-pi-smoke-extension.mjs";

const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
const temporary: string[] = [];
afterEach(async () => {
	Object.defineProperty(process, "platform", platform);
	vi.unstubAllEnvs();
	for (const dir of temporary.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

interface RecordedCall {
	command: string;
	args: string[];
	options: { label: string; env: NodeJS.ProcessEnv; cwd?: string };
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

test("states contention as fact only for another process seen holding the foreground", async () => {
	assert.equal(await refusalFor(listed(OVERLAY, FIXTURE)), undefined);
	assert.match(
		(await refusalFor(listed({ ...OVERLAY, isFocused: true }))) ?? "",
		/^CONTENTION: .*quiet desktop.*\(pid 9 \(overlay\.exe\) holds it\)$/,
	);
	assert.match((await refusalFor(listed(OVERLAY))) ?? "", /^POSSIBLE CONTENTION: .*no listed window/);
});

test("keeps the reason when the foreground check fails", async () => {
	for (const [reply, reason] of <[unknown, RegExp][]>[
		[{ ok: false, error: { code: "boom", message: "no desktop" } }, /code 'boom': 'no desktop'/],
		[{ ok: true, result: { roots: "none" } }, /roots of type 'string'/],
		[listed({ ...FIXTURE, pid: "seven" }), /root 0 has pid 'seven'/],
		[listed(FIXTURE, { ...OVERLAY, isFocused: 1 }), /root 1 has isFocused '1'/],
		[listed({ ...FIXTURE, processName: null }), /root 0 has processName 'null'/],
	]) {
		const refusal = (await refusalFor(reply)) ?? "";
		assert.match(refusal, /^foreground check failed: /);
		assert.match(refusal, reason);
		assert.equal(explainFailure("", "main", `${refusal}\n`), refusal);
	}
	assert.match((await refusalFor(listed(FIXTURE), '["7"]')) ?? "", /PI_CU_SMOKE_OWN_PIDS is '\["7"\]'/);
	assert.throws(() => parseOwnPids(undefined), /is 'undefined'/);
	assert.match(
		(await foregroundRefusal("/nonexistent/helper", "[7]", process.env)) ?? "",
		/^foreground check failed: .*ENOENT/,
	);
});

test("marks an unexpected error another window can cause as possible, with its own text", () => {
	const log = (...texts: string[]) =>
		texts.map((text) => JSON.stringify({ tool: "act_ui", isError: text !== "ok", text })).join("\n");
	for (const text of [
		"WSL host helper command failed (occluded_target). Raise it.",
		"WSL host helper command failed (focus_not_acquired).",
		"WSL host helper command failed (app_blocked).",
		"WSL host helper disconnected before replying; input lease retained.",
	]) {
		const line = explainFailure(log("ok", text), "main", "") ?? "";
		assert.match(line, /^POSSIBLE CONTENTION: .*none was seen/);
		assert.ok(line.endsWith(`act_ui said: ${text}`), line);
	}
	assert.equal(explainFailure(log("failed (target_not_editable)"), "main", ""), undefined);
	const seen = `${CONTENTION}: seen`;
	assert.equal(explainFailure(log("failed (occluded_target)"), "main", `${seen}\n${seen}\n`), seen);
});

test("says nothing about the refusals a phase expects", () => {
	const record = (isError: boolean, text = "ok") => JSON.stringify({ tool: "act_ui", isError, text });
	for (const [phase, refused] of <[string, number[]][]>[
		["keyboard", [5]],
		["menu", [4]],
		["outside", [4, 7]],
		["blocked", [1]],
	]) {
		const log = Array.from({ length: 10 }, (_, index) =>
			refused.includes(index) ? record(true, "failed (focus_not_acquired)") : record(false),
		).join("\n");
		assert.equal(explainFailure(log, phase, ""), undefined, phase);
	}
});

test("an expected refusal with an overlay over the fixture passes and prints nothing", async () => {
	const { dir, exe } = await fakeHelper(listed(OVERLAY, FIXTURE));
	const logPath = path.join(dir, "tool-log.jsonl");
	const diagnosisPath = path.join(dir, "foreground.log");
	const env = {
		PI_COMPUTER_USE_WSL_HOST_HELPER: exe,
		PI_CU_SMOKE_OWN_PIDS: "[7]",
		PI_CU_SMOKE_LOG: logPath,
		PI_CU_SMOKE_DIAG: diagnosisPath,
	};
	for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
	type Handler = (event: Record<string, unknown>) => Promise<unknown>;
	const handlers = new Map<string, Handler>();
	extension({
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerProvider: () => {},
	} as unknown as Parameters<typeof extension>[0]);
	const refused = { toolName: "act_ui", isError: true, content: [{ type: "text", text: "failed (app_blocked)" }] };
	assert.equal(await handlers.get("tool_call")?.({ toolName: "act_ui" }), undefined);
	await handlers.get("tool_result")?.(refused);
	const records = (await fs.readFile(logPath, "utf8")).trim().split("\n");
	assert.equal(records.length, 1);
	assert.doesNotMatch(records[0] as string, /CONTENTION/);
	await assert.rejects(fs.access(diagnosisPath), { code: "ENOENT" });

	// A blocked act is explained in the diagnosis file and nowhere else.
	vi.stubEnv("PI_CU_SMOKE_OWN_PIDS", "[8]");
	const blocked = await handlers.get("tool_call")?.({ toolName: "act_ui" });
	assert.match(JSON.stringify(blocked), /"block":true,"reason":"CONTENTION: /);
	assert.match(await fs.readFile(diagnosisPath, "utf8"), /^CONTENTION: .*pid 7/);
	assert.equal((await fs.readFile(logPath, "utf8")).trim().split("\n").length, 1);
});

test("stops only processes running from the run's own staging directory", () => {
	const script = stopOwnScript("C:\\Temp\\o'run\\");
	assert.match(script, /^\$dir = 'C:\\Temp\\o''run\\'; /);
	assert.match(script, /\.Path\.StartsWith\(\$dir, \[StringComparison\]::OrdinalIgnoreCase\)/);
	assert.doesNotMatch(script, /taskkill|\/IM/);
});
