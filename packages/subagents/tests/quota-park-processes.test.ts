/**
 * Quota-park restart revalidation across real processes (#1534). Each process runs
 * `fixtures/quota-park-child.ts`: a real scheduler on one shared store file, its timers on a
 * `FakeClock` this test advances over stdin. Every step waits on the child's acknowledgement,
 * never a sleep, so a slow host only slows the test down.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isolatedHomeEnv } from "@nredd/pi-test-lib/isolated-home";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it, onTestFinished } from "vitest";
import { PARKED_RESUME_DELAY_MS } from "../src/quota-admission.ts";
import type { ScheduledSubagent } from "../src/types.ts";

const CHILD = fileURLToPath(new URL("./fixtures/quota-park-child.ts", import.meta.url));
const START = Date.parse("2030-01-01T00:00:00.000Z");
const TARGET_MS = 3_600_000;
const JOB = "park";

/** A real pi process with a scheduler on the shared store; see the fixture for its protocol. */
class ParkProcess {
	readonly name: string;
	readonly child: ChildProcessWithoutNullStreams;
	private readonly lines: string[] = [];
	private stderr = "";
	private failure: Error | undefined;
	private closed = false;
	private waiting: (() => void) | undefined;

	constructor(name: string, root: string, storePath: string, verdict: "silent" | "admit", cwd = root) {
		this.name = name;
		const home = join(root, `home-${name}`);
		const temp = join(root, `tmp-${name}`);
		mkdirSync(home);
		mkdirSync(temp);
		const env: NodeJS.ProcessEnv = {
			PATH: process.env.PATH,
			...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
			...isolatedHomeEnv(home),
			TMPDIR: temp,
			TMP: temp,
			TEMP: temp,
			JITI_FS_CACHE: "false",
			PI_OFFLINE: "1",
			PI_NO_LOCAL_LLM: "1",
		};
		this.child = spawn(process.execPath, [CHILD, storePath, String(START), verdict], { cwd, env });
		const fail = (error: Error): void => {
			this.failure ??= error;
			this.waiting?.();
		};
		this.child.on("error", fail);
		this.child.stdin.on("error", fail);
		createInterface({ input: this.child.stdout }).on("line", (line) => {
			this.lines.push(line);
			this.waiting?.();
		});
		this.child.stderr.on("data", (chunk) => {
			this.stderr += chunk;
		});
		this.child.once("close", () => {
			this.closed = true;
			this.waiting?.();
		});
		onTestFinished(() => {
			this.child.kill("SIGKILL");
		});
	}

	/** The next line the child writes; fails with its stderr once it has exited with nothing left to read. */
	async next(): Promise<string> {
		while (this.lines.length === 0) {
			if (this.failure) throw new Error(`${this.name}: ${this.failure.message}: ${this.stderr}`);
			if (this.closed) {
				throw new Error(`${this.name} exited ${this.child.exitCode ?? this.child.signalCode}: ${this.stderr}`);
			}
			await new Promise<void>((resolve) => {
				this.waiting = resolve;
			});
		}
		return this.lines.shift() as string;
	}

	/** Every line up to and including `last`. */
	async until(last: string): Promise<string[]> {
		const seen: string[] = [];
		for (;;) {
			const line = await this.next();
			seen.push(line);
			if (line === last) return seen;
		}
	}

	send(command: string): void {
		this.child.stdin.write(`${command}\n`);
	}

	/** Advance the child's clock and return what it reported while its timers ran. */
	async advance(ms: number): Promise<string[]> {
		this.send(`advance ${ms}`);
		return (await this.until("advanced")).slice(0, -1);
	}

	/** SIGKILL the process and wait until it is reaped, so its pid reads as dead. */
	async kill(): Promise<void> {
		this.child.kill("SIGKILL");
		while (!this.closed) {
			await new Promise<void>((resolve) => {
				this.waiting = resolve;
			});
		}
		expect(this.child.signalCode).toBe("SIGKILL");
	}

	async stop(): Promise<void> {
		this.send("stop");
		await this.until("stopped");
		while (!this.closed) {
			await new Promise<void>((resolve) => {
				this.waiting = resolve;
			});
		}
		expect(this.child.exitCode).toBe(0);
	}
}

/** A store holding one enabled quota park whose saved target is an hour after the shared clock start. */
function savedPark(): { root: string; storePath: string; read: () => ScheduledSubagent } {
	// Canonical so the children and this process name the same lock and store files.
	const root = realpathSync(makeTestTempDir("quota-park-processes-", onTestFinished));
	const storePath = join(root, "s.json");
	const job: ScheduledSubagent = {
		id: JOB,
		name: JOB,
		description: JOB,
		scheduleType: "once",
		schedule: new Date(START + TARGET_MS).toISOString(),
		subagent_type: "general-purpose",
		prompt: "go",
		enabled: true,
		createdAt: new Date(START - 60_000).toISOString(),
		runCount: 0,
		quotaParked: true,
	};
	writeFileSync(storePath, JSON.stringify({ version: 1, jobs: [job] }));
	const read = () => {
		const jobs = (JSON.parse(readFileSync(storePath, "utf8")) as { jobs: ScheduledSubagent[] }).jobs;
		return jobs.find((entry) => entry.id === JOB) as ScheduledSubagent;
	};
	return { root, storePath, read };
}

it("reports a failed child spawn to the protocol reader", async () => {
	const { root, storePath } = savedPark();
	const child = new ParkProcess("missing", root, storePath, "silent", join(root, "missing"));
	await expect(child.next()).rejects.toThrow(/missing.*ENOENT/);
});

it("reports stdin errors to a pending protocol reader", async () => {
	const { root, storePath } = savedPark();
	const child = new ParkProcess("stdin-child", root, storePath, "silent");
	expect(await child.next()).toBe(`ready ${child.child.pid}`);
	const next = child.next();
	child.child.stdin.emit("error", new Error("synthetic stdin error"));
	await expect(next).rejects.toThrow(/stdin-child.*synthetic stdin error/);
});

it("revalidates a park after its process is SIGKILLed inside the refresh window", { timeout: 60_000 }, async () => {
	const { root, storePath, read } = savedPark();
	const crashed = new ParkProcess("crashed", root, storePath, "silent");
	expect(await crashed.next()).toBe(`ready ${crashed.child.pid}`);
	expect(await crashed.advance(PARKED_RESUME_DELAY_MS)).toEqual(["admission refresh=true"]);
	// Killed while the refresh is pending: the claim and its spent slot stay on disk.
	expect(read()).toMatchObject({
		enabled: true,
		lastStatus: "running",
		lastSlot: START + TARGET_MS,
		runOwner: { pid: crashed.child.pid },
	});
	expect(typeof read().runOwner?.claimId).toBe("string");
	await crashed.kill();

	const restarted = new ParkProcess("restarted", root, storePath, "admit");
	expect(await restarted.next()).toBe(`ready ${restarted.child.pid}`);
	expect(await restarted.advance(PARKED_RESUME_DELAY_MS)).toEqual(["admission refresh=true"]);
	// Revalidated, not errored: the admit keeps it waiting for the saved target.
	expect(read()).toMatchObject({ enabled: true, quotaParked: true });
	expect(read().lastStatus).not.toBe("error");
	expect(await restarted.advance(TARGET_MS)).toContain("spawned");
	expect(read()).toMatchObject({ enabled: false, lastStatus: "running", runOwner: { pid: restarted.child.pid } });
	await restarted.stop();
});

it("keeps a park enabled when a second process fires while the first is revalidating it", {
	timeout: 60_000,
}, async () => {
	const { root, storePath, read } = savedPark();
	const first = new ParkProcess("first", root, storePath, "silent");
	const second = new ParkProcess("second", root, storePath, "silent");
	expect(await first.next()).toBe(`ready ${first.child.pid}`);
	expect(await second.next()).toBe(`ready ${second.child.pid}`);
	expect(await first.advance(PARKED_RESUME_DELAY_MS)).toEqual(["admission refresh=true"]);
	expect(read()).toMatchObject({ enabled: true, lastStatus: "running", runOwner: { pid: first.child.pid } });

	// Stop the owner after the rejected claim, before the loser's one-shot update.
	second.send("pause-lost");
	expect(await second.next()).toBe("paused-ready");
	second.send(`advance ${PARKED_RESUME_DELAY_MS}`);
	expect(await second.next()).toBe("claim-lost");
	await first.stop();
	writeFileSync(`${storePath}.continue`, "continue");
	expect(await second.next()).toBe("advanced");

	// Quitting the first cancels its revalidation and frees the slot for the next session.
	const after = read();
	expect(after.enabled).toBe(true);
	expect(after.lastStatus).toBeUndefined();
	expect(after.lastSlot).toBeUndefined();
	await second.stop();
	expect(read().enabled).toBe(true);
});
