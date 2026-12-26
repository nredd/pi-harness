import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { defaultConfig } from "../../src/config.ts";
import { TASKS_SHOWN_EVENT } from "../../src/contracts.ts";
import {
	MESSAGE_TYPE,
	MONITOR_CHILD_GATE_EVENT,
	MONITOR_CHILD_GATE_VERSION,
	MONITOR_STARTED_EVENT,
	MONITOR_STOP_ALL_EVENT,
	MONITOR_STOPPED_EVENT,
	register,
} from "../../src/monitor/index.ts";
import { psInfo, rootDir, writePidfile } from "../../src/monitor/pidfiles.ts";
import {
	alive,
	cleanupProcs,
	deadPid,
	spawnSleeper,
	TOOL_NAMES,
	tempDir,
	waitFor,
} from "../fixtures/monitor/helpers.ts";
import { STAY } from "../fixtures/monitor/stay.ts";
import { ControlledProcesses } from "../fixtures/session.ts";

const shutdowns: (() => Promise<void>)[] = [];

// biome-ignore lint/suspicious/noExplicitAny: a fake pi only needs the surface the extension touches
type Any = any;

function createMonitorHost(sessionName?: string) {
	const emitted: [string, Any][] = [];
	const entries: Any[] = [];
	const recording = createRecordingPi({
		activeTools: ["read", ...TOOL_NAMES],
		autoActivate: false,
		sessionName,
		deliverEvents: false,
		overrides: {
			appendEntry: (customType: string, data?: unknown) => {
				entries.push({ type: "custom", customType, data });
			},
		},
	});
	vi.mocked(recording.bus.emit).mockImplementation((channel, data) => {
		emitted.push([channel, data]);
	});
	const emit = async (e: string, ctx: Any, event: Any = { type: e }) => {
		await recording.dispatch(e, event, ctx);
	};
	shutdowns.push(() => emit("session_shutdown", fakeCtx()));
	return {
		pi: recording.pi as Any,
		tools: recording.tools as Map<string, Any>,
		commands: recording.commands as Map<string, Any>,
		shortcuts: recording.shortcuts as Map<string, Any>,
		sendMessage: vi.mocked(recording.pi.sendMessage),
		emit,
		/** Invoke every handler of `event` in this synchronous turn, as a reentrant host callback would. */
		emitNow: (e: string, ctx: Any, event: Any = { type: e }) => {
			for (const handler of recording.handlers.get(e) ?? []) void handler(event, ctx);
		},
		emitted,
		entries,
		bus: recording.bus,
		active: () => recording.activeTools,
	};
}

function fakeCtx(mode = "tui", sessionId = "sess-A", entries: Any[] = []) {
	return {
		mode,
		cwd: process.cwd(),
		sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined, getBranch: () => entries },
		ui: { notify: vi.fn(), setWidget: vi.fn() },
	};
}

let tmp: ReturnType<typeof tempDir>;
let savedTmp: string | undefined;

beforeEach(() => {
	tmp = tempDir();
	savedTmp = process.env.TMPDIR;
	process.env.TMPDIR = tmp.dir;
});
afterEach(async () => {
	try {
		await Promise.all(shutdowns.splice(0).map((shutdown) => shutdown()));
	} finally {
		if (savedTmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmp;
		cleanupProcs();
		tmp.cleanup();
	}
});

describe("monitor extension", () => {
	it("annotates ONLY monitor_read as read-only", () => {
		const f = createMonitorHost();
		register(f.pi, defaultConfig());
		expect([...f.tools.keys()].sort()).toEqual([...TOOL_NAMES].sort());
		expect(f.tools.get("monitor_read").annotations.readOnlyHint).toBe(true);
		expect(f.tools.get("monitor_start").annotations.readOnlyHint).toBe(false);
		expect(f.tools.get("monitor_stop").annotations.readOnlyHint).toBe(false);
	});

	it("runs start -> read -> stop through the tools and delivers messages with the right wake options", async () => {
		const f = createMonitorHost();
		register(f.pi, defaultConfig());
		const ctx = fakeCtx();
		await f.emit("session_start", ctx);
		const start = await f.tools
			.get("monitor_start")
			.execute(
				"1",
				{ argv: ["node", "-e", `console.log("ERROR boom");${STAY}`], name: "w", match: "ERROR" },
				undefined,
				undefined,
				ctx,
			);
		expect(start.isError).toBe(false);
		expect(start.content[0].text).toMatch(/started m1 "w"/);
		expect(ctx.ui.setWidget).not.toHaveBeenCalled();

		await waitFor(() => f.sendMessage.mock.calls.length === 1, 6000);
		const [msg, opts] = f.sendMessage.mock.calls[0] as [Any, Any];
		expect(msg).toMatchObject({ customType: MESSAGE_TYPE, display: false });
		expect(msg.content).toContain("1: ERROR boom");
		expect(opts).toEqual({ triggerTurn: true, deliverAs: "followUp" });

		const read = await f.tools.get("monitor_read").execute("2", { id: "w", since: 0 }, undefined, undefined, ctx);
		expect(read.content[0].text).toContain("1: ERROR boom");
		expect(read.content[0].text).toContain("next since: 1");
		const again = await f.tools.get("monitor_read").execute("3", { id: "m1", since: 1 }, undefined, undefined, ctx);
		expect(again.content[0].text).toContain("(no new output)");

		const stop = await f.tools.get("monitor_stop").execute("4", { id: "m1" }, undefined, undefined, ctx);
		expect(stop.content[0].text).toContain("stopped");
		expect(ctx.ui.setWidget).not.toHaveBeenCalled();
	});

	it("publishes monitors via pi-harness:tasks:v1:changed and answers pi-harness:tasks:v1:query without mounting a widget", async () => {
		const f = createMonitorHost();
		vi.mocked(f.bus.emit).mockImplementation((channel: string, data: unknown) => {
			f.emitted.push([channel, data]);
			for (const handler of f.bus.subscribers.get(channel) ?? []) handler(data);
		});
		const broadcasts: Any[] = [];
		f.pi.events.on("pi-harness:tasks:v1:changed", (payload: unknown) => broadcasts.push(payload));
		register(f.pi, defaultConfig());
		expect(f.shortcuts.size).toBe(0);
		const ctx = fakeCtx();
		await f.emit("session_start", ctx);
		await f.tools
			.get("monitor_start")
			.execute("1", { argv: ["node", "-e", `console.log("hello");${STAY}`], name: "w" }, undefined, undefined, ctx);
		expect(ctx.ui.setWidget).not.toHaveBeenCalled();
		expect(broadcasts.length).toBeGreaterThan(0);

		let queried: Any;
		f.pi.events.emit("pi-harness:tasks:v1:query", {
			version: 1,
			sessionId: ctx.sessionManager.getSessionId(),
			reply: (state: Any) => {
				queried = state;
			},
		});
		expect(queried?.version).toBe(1);
		expect(queried?.tasks).toHaveLength(1);
		expect(queried?.tasks[0]).toMatchObject({ id: "m1", kind: "monitor", title: "w", status: "running" });

		const controls = queried.getControls("m1");
		expect(controls).toBeDefined();
		expect(queried.getControls("unknown")).toBeUndefined();
		expect(controls.readOutput(5).status).toBe("running");

		// Ignores malformed or mismatched-session queries.
		let ignored: Any;
		f.pi.events.emit("pi-harness:tasks:v1:query", null);
		f.pi.events.emit("pi-harness:tasks:v1:query", { version: 2, reply: (s: Any) => (ignored = s) });
		f.pi.events.emit("pi-harness:tasks:v1:query", { version: 1, sessionId: "other", reply: (s: Any) => (ignored = s) });
		expect(ignored).toBeUndefined();

		await controls.stop();
		expect(broadcasts.at(-1)?.tasks[0]?.status).toBe("stopped");
	});

	it("keeps passive output out of custom messages", async () => {
		const f = createMonitorHost();
		register(f.pi, defaultConfig());
		const ctx = fakeCtx();
		await f.emit("session_start", ctx);
		await f.tools
			.get("monitor_start")
			.execute("1", { argv: ["node", "-e", `console.log("hi");${STAY}`], name: "w" }, undefined, undefined, ctx);
		await waitFor(async () => {
			const read = await f.tools.get("monitor_read").execute("2", { id: "w" }, undefined, undefined, ctx);
			return read.content[0].text.includes("1: hi");
		}, 6000);
		expect(f.sendMessage).not.toHaveBeenCalled();
		await f.emit("session_shutdown", ctx);
	});

	it("returns isError results for bad input and unknown ids instead of throwing", async () => {
		const f = createMonitorHost();
		register(f.pi, defaultConfig());
		const ctx = fakeCtx();
		await f.emit("session_start", ctx);
		const bad = await f.tools.get("monitor_start").execute("1", { argv: [""], name: "w" }, undefined, undefined, ctx);
		expect(bad).toMatchObject({ isError: true });
		const missing = await f.tools.get("monitor_read").execute("1", { id: "zzz" }, undefined, undefined, ctx);
		expect(missing).toMatchObject({ isError: true });
		const stop = await f.tools.get("monitor_stop").execute("1", { id: "zzz" }, undefined, undefined, ctx);
		expect(stop).toMatchObject({ isError: true });
	});

	it("/monitor lists and stops", async () => {
		const f = createMonitorHost();
		register(f.pi, defaultConfig());
		const ctx = fakeCtx();
		await f.emit("session_start", ctx);
		const cmd = f.commands.get("monitor");
		await cmd.handler("", ctx);
		expect(ctx.ui.notify).toHaveBeenLastCalledWith("no monitors", "info");
		await f.tools
			.get("monitor_start")
			.execute("1", { argv: ["node", "-e", STAY], name: "w" }, undefined, undefined, ctx);
		await cmd.handler("list", ctx);
		expect(ctx.ui.notify.mock.calls.at(-1)?.[0]).toMatch(/m1 "w" running/);
		expect(cmd.getArgumentCompletions("st").map((c: Any) => c.value)).toEqual(["stop all", "stop m1"]);
		await cmd.handler("stop nope", ctx);
		expect(ctx.ui.notify).toHaveBeenLastCalledWith('no monitor "nope"', "error");
		await cmd.handler("stop all", ctx);
		expect(ctx.ui.notify).toHaveBeenLastCalledWith("stopped m1", "info");
		await cmd.handler("bogus", ctx);
		expect(ctx.ui.notify.mock.calls.at(-1)?.[1]).toBe("warning");
	});

	it.each(["print", "json", "rpc", "tui"])(
		"in %s mode, a settled run says what is armed when nothing shows the monitors",
		async (mode) => {
			const f = createMonitorHost();
			register(f.pi, defaultConfig());
			const ctx = { ...fakeCtx(mode), hasUI: mode === "tui" || mode === "rpc" };
			const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			onTestFinished(() => stderr.mockRestore());
			await f.emit("session_start", ctx);
			await f.emit("agent_settled", ctx);
			expect(ctx.ui.notify).not.toHaveBeenCalled();

			const start = (name: string, extra: Record<string, unknown> = {}) =>
				f.tools
					.get("monitor_start")
					.execute("1", { argv: ["node", "-e", STAY], name, ...extra }, undefined, undefined, ctx);
			expect((await start("ci", { match: "PASS|FAIL" })).isError).toBe(false);
			expect((await start("log")).isError).toBe(false);
			await f.emit("agent_settled", ctx);
			const notice = 'Run ended with 2 monitors running, armed: m1 "ci" on /PASS|FAIL/ or exit, m2 "log" on exit';
			expect(ctx.ui.notify.mock.calls).toEqual(ctx.hasUI ? [[notice, "info"]] : []);
			// Stock Pi drops notifications in print and JSON mode.
			expect(stderr.mock.calls).toEqual(ctx.hasUI ? [] : [[`${notice}\n`]]);

			await f.commands.get("monitor").handler("stop all", ctx);
			ctx.ui.notify.mockClear();
			stderr.mockClear();
			await f.emit("agent_settled", ctx);
			expect(ctx.ui.notify).not.toHaveBeenCalled();
			expect(stderr).not.toHaveBeenCalled();
		},
	);

	it("leaves a settled run quiet when something at the prompt shows the monitors", async () => {
		const f = createMonitorHost();
		register(f.pi, defaultConfig());
		const ctx = fakeCtx();
		await f.emit("session_start", ctx);
		await f.tools
			.get("monitor_start")
			.execute("1", { argv: ["node", "-e", STAY], name: "ci" }, undefined, undefined, ctx);
		vi.mocked(f.bus.emit).mockImplementation((channel, data) => {
			if (channel === TASKS_SHOWN_EVENT) (data as { shown(): void }).shown();
		});
		await f.emit("agent_settled", ctx);
		expect(ctx.ui.notify).not.toHaveBeenCalled();
	});

	it("announces each monitor once on pi.events as it starts and stops", async () => {
		const f = createMonitorHost();
		const lifecycle = () => f.emitted.filter(([c]) => c === MONITOR_STARTED_EVENT || c === MONITOR_STOPPED_EVENT);
		register(f.pi, defaultConfig());
		const ctx = fakeCtx("tui", "sess-E");
		await f.emit("session_start", ctx);
		expect(lifecycle()).toEqual([]);
		const start = (name: string) =>
			f.tools.get("monitor_start").execute("1", { argv: ["node", "-e", STAY], name }, undefined, undefined, ctx);
		await start("ci");
		await start("log");
		expect(lifecycle()).toEqual([
			[MONITOR_STARTED_EVENT, { sessionId: "sess-E", id: "m1", name: "ci", wake: false }],
			[MONITOR_STARTED_EVENT, { sessionId: "sess-E", id: "m2", name: "log", wake: false }],
		]);
		f.emitted.length = 0;
		await f.tools.get("monitor_stop").execute("2", { id: "m1" }, undefined, undefined, ctx);
		expect(lifecycle()).toEqual([[MONITOR_STOPPED_EVENT, { sessionId: "sess-E", id: "m1", name: "ci", wake: false }]]);
		// Shutdown kills the rest silently, so it must announce them itself, once.
		f.emitted.length = 0;
		await f.emit("session_shutdown", ctx, { type: "session_shutdown", reason: "quit" });
		expect(lifecycle()).toEqual([[MONITOR_STOPPED_EVENT, { sessionId: "sess-E", id: "m2", name: "log", wake: false }]]);
	});

	it("carries the wake condition and linked todo on both lifecycle events", async () => {
		const f = createMonitorHost();
		const lifecycle = () => f.emitted.filter(([c]) => c === MONITOR_STARTED_EVENT || c === MONITOR_STOPPED_EVENT);
		register(f.pi, defaultConfig());
		const ctx = fakeCtx("tui", "sess-L");
		await f.emit("session_start", ctx);
		const run = (params: object) =>
			f.tools.get("monitor_start").execute("1", { argv: ["node", "-e", STAY], ...params }, undefined, undefined, ctx);
		expect((await run({ name: "ci", match: "PASS|FAIL", todo: 3 })).isError).toBe(false);
		expect((await run({ name: "poll", wake: true, todo: [4, 5, 4] })).isError).toBe(false);
		const ci = { sessionId: "sess-L", id: "m1", name: "ci", wake: false, match: "PASS|FAIL", todos: [3] };
		expect(lifecycle()).toEqual([
			[MONITOR_STARTED_EVENT, ci],
			[MONITOR_STARTED_EVENT, { sessionId: "sess-L", id: "m2", name: "poll", wake: true, todos: [4, 5] }],
		]);
		f.emitted.length = 0;
		await f.tools.get("monitor_stop").execute("2", { id: "m1" }, undefined, undefined, ctx);
		expect(lifecycle()).toEqual([[MONITOR_STOPPED_EVENT, ci]]);
	});

	it("rejects a todo link that is not a positive integer id", async () => {
		const f = createMonitorHost();
		const lifecycle = () => f.emitted.filter(([c]) => c === MONITOR_STARTED_EVENT || c === MONITOR_STOPPED_EVENT);
		register(f.pi, defaultConfig());
		const ctx = fakeCtx("tui", "sess-V");
		await f.emit("session_start", ctx);
		const run = await f.tools
			.get("monitor_start")
			.execute("1", { argv: ["node", "-e", STAY], name: "bad", todo: 0 }, undefined, undefined, ctx);
		expect(run.isError).toBe(true);
		expect(lifecycle()).toEqual([]);
	});

	it("runs headless monitors in child sessions only with fail-closed admission and live wake permission", async () => {
		const clock = new FakeClock();
		const children = new ControlledProcesses(clock);
		const f = createMonitorHost("general-purpose#0123abcd");
		vi.mocked(f.bus.emit).mockImplementation((channel: string, data: unknown) => {
			f.emitted.push([channel, data]);
			for (const handler of f.bus.subscribers.get(channel) ?? []) handler(data);
		});
		register(f.pi, defaultConfig(), tmp.dir, { clock, spawnMonitor: children.spawn });
		const ctx = fakeCtx("rpc", "child-sess");
		await f.emit("session_start", ctx);
		expect(f.active()).toEqual(["read", "monitor_start", "monitor_read", "monitor_stop"]);

		// 0 replies -> unavailable, 0 spawns.
		const ungranted = await f.tools
			.get("monitor_start")
			.execute("1", { argv: ["make", "check"], name: "w" }, undefined, undefined, ctx);
		expect(ungranted).toMatchObject({ isError: true, content: [{ text: "child monitor admission is unavailable" }] });
		expect(children.calls).toEqual([]);

		// >1 replies -> ambiguous, 0 spawns.
		const unsub1 = f.pi.events.on(MONITOR_CHILD_GATE_EVENT, (req: Any) =>
			req.reply({ version: MONITOR_CHILD_GATE_VERSION, admitted: true, resolvedArgv: ["/usr/bin/make", "check"] }),
		);
		const unsub2 = f.pi.events.on(MONITOR_CHILD_GATE_EVENT, (req: Any) =>
			req.reply({ version: MONITOR_CHILD_GATE_VERSION, admitted: true, resolvedArgv: ["/usr/bin/make", "check"] }),
		);
		const ambiguous = await f.tools
			.get("monitor_start")
			.execute("1", { argv: ["make", "check"], name: "w" }, undefined, undefined, ctx);
		expect(ambiguous).toMatchObject({ isError: true, content: [{ text: "ambiguous child monitor admission" }] });
		expect(children.calls).toEqual([]);
		unsub1();
		unsub2();
		f.bus.subscribers.delete(MONITOR_CHILD_GATE_EVENT);

		// Denied without reason -> default reason; denied with reason -> explicit reason; invalid resolvedArgv -> denied.
		for (const replyPayload of [
			{ version: 99, admitted: true, resolvedArgv: ["/usr/bin/make", "check"] },
			{ version: MONITOR_CHILD_GATE_VERSION, admitted: false },
			{ version: MONITOR_CHILD_GATE_VERSION, admitted: false, reason: "denied by policy" },
			{ version: MONITOR_CHILD_GATE_VERSION, admitted: true },
			{ version: MONITOR_CHILD_GATE_VERSION, admitted: true, resolvedArgv: [] },
			{ version: MONITOR_CHILD_GATE_VERSION, admitted: true, resolvedArgv: ["/usr/bin/make", 123] },
			{ version: MONITOR_CHILD_GATE_VERSION, admitted: true, resolvedArgv: ["/usr/bin/make", "ch\0eck"] },
			{ version: MONITOR_CHILD_GATE_VERSION, admitted: true, resolvedArgv: ["make", "check"] },
		]) {
			f.bus.subscribers.delete(MONITOR_CHILD_GATE_EVENT);
			f.pi.events.on(MONITOR_CHILD_GATE_EVENT, (req: Any) => req.reply(replyPayload));
			const denied = await f.tools
				.get("monitor_start")
				.execute("1", { argv: ["make", "check"], name: "w" }, undefined, undefined, ctx);
			expect(denied.isError).toBe(true);
			expect(children.calls).toEqual([]);
		}

		// Admitted start snapshots params once, uses exact resolvedArgv, enforces exit-only, and wakes only when allowed.
		f.bus.subscribers.delete(MONITOR_CHILD_GATE_EVENT);
		let wakeAllowed = true;
		let sendMalformedWake = false;
		f.pi.events.on(MONITOR_CHILD_GATE_EVENT, (req: Any) => {
			if (req.action === "start") {
				req.reply({
					version: MONITOR_CHILD_GATE_VERSION,
					admitted: true,
					resolvedArgv: ["/resolved/bin/make", "check"],
				});
			} else if (req.action === "wake") {
				if (sendMalformedWake) req.reply({ version: 2, allowed: true });
				else req.reply({ version: MONITOR_CHILD_GATE_VERSION, allowed: wakeAllowed });
			}
		});
		let argvReads = 0;
		const singleReadInput = { name: "w", match: "SHOULD_CLEAR", wake: true } as Record<string, unknown>;
		Object.defineProperty(singleReadInput, "argv", {
			enumerable: true,
			get() {
				argvReads += 1;
				return argvReads === 1 ? ["make", "check"] : ["sh", "-c", "evil"];
			},
		});
		const started = await f.tools.get("monitor_start").execute("1", singleReadInput, undefined, undefined, ctx);
		expect(started.isError).toBe(false);
		expect(argvReads).toBe(1);
		expect(started.details).toMatchObject({ wake: false, match: undefined });
		expect(children.calls).toEqual([{ argv: ["/resolved/bin/make", "check"], cwd: ctx.cwd }]);
		expect(ctx.ui.setWidget).not.toHaveBeenCalled();
		await f.emit("agent_settled", ctx);
		expect(ctx.ui.notify).not.toHaveBeenCalled();
		children.last.exit(0);
		await waitFor(() => f.sendMessage.mock.calls.length === 1);

		// Post-settle / denied wake (allowed: false, wrong version, or 0 replies) drops sendMessage.
		wakeAllowed = false;
		await f.tools.get("monitor_start").execute("2", { argv: ["make", "check"], name: "w2" }, undefined, undefined, ctx);
		children.last.exit(0);
		await new Promise((r) => setTimeout(r, 20));
		expect(f.sendMessage.mock.calls).toHaveLength(1);

		sendMalformedWake = true;
		await f.tools.get("monitor_start").execute("3", { argv: ["make", "check"], name: "w3" }, undefined, undefined, ctx);
		children.last.exit(0);
		await new Promise((r) => setTimeout(r, 20));
		expect(f.sendMessage.mock.calls).toHaveLength(1);

		// 0 replies on wake drops sendMessage cleanly too.
		sendMalformedWake = false;
		wakeAllowed = true;
		await f.tools
			.get("monitor_start")
			.execute("3b", { argv: ["make", "check"], name: "w3b" }, undefined, undefined, ctx);
		const missingWakeProc = children.last;
		f.bus.subscribers.delete(MONITOR_CHILD_GATE_EVENT);
		missingWakeProc.exit(0);
		await new Promise((r) => setTimeout(r, 20));
		expect(f.sendMessage.mock.calls).toHaveLength(1);

		await f.tools.get("monitor_start").execute("4", { argv: ["make", "check"], name: "w4" }, undefined, undefined, ctx);
		expect(children.calls).toHaveLength(4);
	});

	it("silently disables child monitors without TUI warning when monitorRoot cannot be created", async () => {
		const f = createMonitorHost("general-purpose#0123abcd");
		const badRoot = join(tmp.dir, "not-a-dir");
		writeFileSync(badRoot, "file");
		register(f.pi, defaultConfig(), badRoot);
		const ctx = fakeCtx();
		await f.emit("session_start", ctx);
		expect(ctx.ui.notify).not.toHaveBeenCalled();
		const res = await f.tools
			.get("monitor_start")
			.execute("1", { argv: ["node", "-e", STAY], name: "w" }, undefined, undefined, ctx);
		expect(res.isError).toBe(true);
		expect(res.content[0]?.text).toContain("monitors are not available");
	});

	it("kills every child on session_shutdown, whatever the reason", async () => {
		for (const reason of ["quit", "reload", "new", "resume", "fork"]) {
			const f = createMonitorHost();
			register(f.pi, defaultConfig());
			const ctx = fakeCtx();
			await f.emit("session_start", ctx);
			const r = await f.tools
				.get("monitor_start")
				.execute("1", { argv: ["node", "-e", STAY], name: "w" }, undefined, undefined, ctx);
			const pid = r.details.pid as number;
			await f.emit("session_shutdown", ctx, { type: "session_shutdown", reason });
			await waitFor(() => !alive(pid));
		}
	});

	it("shows no widget outside the TUI", async () => {
		const f = createMonitorHost();
		register(f.pi, defaultConfig());
		const ctx = fakeCtx("print");
		await f.emit("session_start", ctx);
		await f.tools
			.get("monitor_start")
			.execute("1", { argv: ["node", "-e", STAY], name: "w" }, undefined, undefined, ctx);
		expect(ctx.ui.setWidget).not.toHaveBeenCalled();
		await f.emit("session_shutdown", ctx);
	});

	it("sweeps a dead owner's orphan at session_start and leaves a live owner's alone", async () => {
		const dead = await spawnSleeper();
		const live = await spawnSleeper();
		const root = rootDir();
		writePidfile(join(root, "dead-sess"), "m1", {
			ownerPid: await deadPid(),
			childPid: dead.pid,
			pgid: dead.pid,
			startedAt: dead.startedAt,
			name: "o",
			command: (await psInfo(dead.pid))?.command ?? "",
		});
		writePidfile(join(root, "live-sess"), "m1", {
			ownerPid: process.pid,
			childPid: live.pid,
			pgid: live.pid,
			startedAt: live.startedAt,
			name: "l",
			command: (await psInfo(live.pid))?.command ?? "",
		});
		const f = createMonitorHost();
		register(f.pi, defaultConfig());
		await f.emit("session_start", fakeCtx());
		await waitFor(() => !alive(dead.pid));
		expect(alive(live.pid)).toBe(true);
		await f.emit("session_shutdown", fakeCtx());
	});
});

describe("monitor extension with controlled children", () => {
	async function boot() {
		const f = createMonitorHost();
		const clock = new FakeClock(0);
		const children = new ControlledProcesses(clock);
		register(f.pi, defaultConfig(), tmp.dir, { clock, spawnMonitor: children.spawn });
		const ctx = fakeCtx();
		await f.emit("session_start", ctx);
		const start = (params: Record<string, unknown>) =>
			f.tools.get("monitor_start").execute("1", params, undefined, undefined, ctx);
		return { f, ctx, clock, children, start, cmd: f.commands.get("monitor") };
	}

	it("is unavailable before a session starts, without throwing", async () => {
		const f = createMonitorHost();
		register(f.pi, defaultConfig());
		const ctx = fakeCtx();
		for (const [name, params] of [
			["monitor_read", { id: "m1" }],
			["monitor_stop", { id: "m1" }],
		] as const) {
			expect(await f.tools.get(name).execute("1", params, undefined, undefined, ctx)).toEqual({
				content: [{ type: "text", text: "monitors are not available in this session" }],
				details: undefined,
				isError: true,
			});
		}
		expect(
			f.commands
				.get("monitor")
				.getArgumentCompletions("")
				.map((c: Any) => c.value),
		).toEqual(["list", "stop all"]);
	});

	it("publishes no started event when a reentrant shutdown occurs during start change publication", async () => {
		const { f, ctx, children, start } = await boot();
		vi.mocked(f.bus.emit).mockImplementationOnce((channel: string, data: unknown) => {
			f.emitted.push([channel, data]);
			f.emitNow("session_shutdown", ctx, { type: "session_shutdown", reason: "quit" });
		});
		const result = await start({ argv: ["fixture"], name: "refresh" });
		await f.emit("session_shutdown", ctx, { type: "session_shutdown", reason: "quit" });
		expect(result).toMatchObject({ isError: true, content: [{ text: "this session is shutting down" }] });
		expect(children.last.alive).toBe(false);
		expect(f.emitted.filter(([channel]) => channel === MONITOR_STOPPED_EVENT)).toHaveLength(1);
	});

	it("rethrows unexpected non-MonitorError exceptions during monitor_start", async () => {
		const { f, start } = await boot();
		vi.mocked(f.bus.emit).mockImplementationOnce(() => {
			throw new Error("unexpected bus failure");
		});
		await expect(start({ argv: ["fixture"], name: "boom" })).rejects.toThrow("unexpected bus failure");
	});

	it("describes exit codes, unknown codes and match triggers in /monitor list", async () => {
		const { f, ctx, clock, children, start, cmd } = await boot();
		await start({ argv: ["fixture"], name: "ok", match: "PASS" });
		const ok = children.last;
		await start({ argv: ["fixture"], name: "odd", wake: true });
		const odd = children.last;
		clock.advance(5_000);
		ok.exit(0);
		odd.exit(null);
		await waitFor(() => f.sendMessage.mock.calls.length === 2);
		expect(f.sendMessage.mock.calls.map(([, options]: Any[]) => options)).toEqual([
			{ triggerTurn: true, deliverAs: "followUp" },
			{ triggerTurn: true, deliverAs: "followUp" },
		]);
		await cmd.handler("stop all", ctx);
		expect(ctx.ui.notify).toHaveBeenLastCalledWith("no running monitors", "info");
		await cmd.handler("list", ctx);
		expect(ctx.ui.notify.mock.calls.at(-1)?.[0]).toBe(
			[
				'm1 "ok" exited (code 0) after 5s, 0 lines, pid 900000, match /PASS/: fixture',
				'm2 "odd" exited (code ?) after 5s, 0 lines, pid 900001, wake: fixture',
			].join("\n"),
		);
	});

	it("stops all running monitors in the matching session on MONITOR_STOP_ALL_EVENT", async () => {
		const f = createMonitorHost("general-purpose#11111111");
		const clock = new FakeClock();
		const children = new ControlledProcesses(clock);
		vi.mocked(f.bus.emit).mockImplementation((channel: string, data: unknown) => {
			f.emitted.push([channel, data]);
			for (const handler of f.bus.subscribers.get(channel) ?? []) handler(data);
		});
		register(f.pi, defaultConfig(), tmp.dir, { clock, spawnMonitor: children.spawn });
		f.pi.events.on(MONITOR_CHILD_GATE_EVENT, (req: Any) => {
			if (req.action === "start") {
				req.reply({ version: MONITOR_CHILD_GATE_VERSION, admitted: true, resolvedArgv: ["/usr/bin/make", "check"] });
			}
		});
		const deliver = (payload: unknown) => {
			for (const handler of f.bus.subscribers.get(MONITOR_STOP_ALL_EVENT) ?? []) handler(payload);
		};

		// Before session_start (`!manager`) or malformed payloads: safe no-op.
		deliver(null);
		const ctx = fakeCtx("rpc", "child-A");
		await f.emit("session_start", ctx);
		const start = (params: Any) => f.tools.get("monitor_start").execute("c", params, undefined, undefined, ctx);
		await start({ argv: ["make", "check"], name: "mon-a" });
		const proc = children.last;
		expect(proc.alive).toBe(true);

		deliver(null);
		deliver({ sessionId: "other-session", register: vi.fn() });
		deliver({ sessionId: "child-A", register: "not-a-fn" });
		expect(proc.alive).toBe(true);

		const pending: Promise<unknown>[] = [];
		deliver({ sessionId: "child-A", register: (work: Promise<unknown>) => pending.push(work) });
		expect(pending).toHaveLength(1);
		await Promise.all(pending);
		expect(proc.alive).toBe(false);
	});
});
