/**
 * One pi process for the separate-process quota-park tests in `quota-park-processes.test.ts`
 * (#1534): a real `SubagentScheduler` on a real `ScheduleStore` file, driven by a `FakeClock`
 * the parent advances over stdin, with a fake router on an in-process event bus. No timing
 * depends on wall-clock sleeps: every step is a request/response handshake on stdin/stdout.
 *
 * argv: store path, clock start (ms since epoch), router verdict (`silent` never answers,
 * `admit` admits).
 *
 * stdout lines (written synchronously so a SIGKILL cannot drop an already reported line):
 * - `ready <pid>` once the scheduler started on the store
 * - `admission refresh=<bool>` when the scheduler asks the router
 * - `spawned` when the scheduler starts the agent
 * - `advanced` / `stopped` acknowledging `advance <ms>` / `stop` once their effects settled
 */
import { EventEmitter } from "node:events";
import { existsSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { ADMIT_CHANNEL } from "../../src/quota-admission.ts";
import { SubagentScheduler } from "../../src/schedule.ts";
import { ScheduleStore } from "../../src/schedule-store.ts";

const [storePath = "", start = "", verdict = ""] = process.argv.slice(2);

function report(line: string): void {
	writeSync(1, `${line}\n`);
}

/** Let promise chains and reply emits queued by a timer run before acknowledging a step. */
async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const clock = new FakeClock(Number(start));
const emitter = new EventEmitter();
const events = {
	emit: (channel: string, data: unknown) => emitter.emit(channel, data),
	on: (channel: string, handler: (data: unknown) => void) => {
		emitter.on(channel, handler);
		return () => emitter.off(channel, handler);
	},
};
emitter.on(ADMIT_CHANNEL, (raw: { requestId: string; refresh?: boolean }) => {
	report(`admission refresh=${raw.refresh === true}`);
	if (verdict !== "admit") return;
	queueMicrotask(() => emitter.emit(`${ADMIT_CHANNEL}:reply:${raw.requestId}`, { success: true, data: { ok: true } }));
});

const manager = {
	overrides: { enabled: false },
	spawn: () => {
		report("spawned");
		return "agent-1";
	},
	awaitStartup: async () => {},
	getRecord: () => ({ promise: new Promise(() => {}) }),
};
const ctx = {
	cwd: process.cwd(),
	model: { provider: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet" },
	modelRegistry: { find: () => undefined, getAll: () => [], getAvailable: () => [] },
	sessionManager: { getSessionId: () => "sess-1" },
	ui: { notify: () => {} },
};
const scheduler = new SubagentScheduler({ clock, homeDir: process.cwd() });
const store = new ScheduleStore(storePath);
let pauseLost = false;
const claim = store.claim.bind(store);
store.claim = (...args) => {
	const result = claim(...args);
	if (!result && pauseLost) {
		report("claim-lost");
		const until = Date.now() + 20_000;
		while (!existsSync(`${storePath}.continue`) && Date.now() < until) {
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
		if (!existsSync(`${storePath}.continue`)) throw new Error("claim continuation timed out");
	}
	return result;
};
scheduler.start({ events } as never, ctx as never, manager as never, store);
report(`ready ${process.pid}`);

createInterface({ input: process.stdin }).on("line", async (line) => {
	const [command, arg] = line.split(" ");
	if (command === "pause-lost") {
		pauseLost = true;
		report("paused-ready");
	} else if (command === "advance") {
		clock.advance(Number(arg));
		await settle();
		report("advanced");
	} else if (command === "stop") {
		scheduler.stop();
		report("stopped");
		process.exit(0);
	}
});
