/** Real-session fixtures shared by the Vitest and Bun scenario suites. No fake Pi or live config. */
import { join } from "node:path";
import { type ExtensionFactory, type ExtensionUIContext, SessionManager } from "@earendil-works/pi-coding-agent";
import type { FakeClock } from "@nredd/pi-test-lib/clock";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { nextEvent, toolCall } from "@nredd/pi-test-lib/faux";
import {
	createHarness,
	createTestUiContext,
	type FauxResponseFactory,
	fauxAssistantMessage,
	getMessageText,
	type Harness,
	type HarnessOptions,
} from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import type { Clock } from "../../src/clock.ts";
import { defaultConfig, type Feature, type KitConfig } from "../../src/config.ts";
import { GOAL_ENTRY, GOAL_NUDGE_TYPE, type GoalSnapshot } from "../../src/goal/state.ts";
import { createSessionKit, type SessionKitOptions } from "../../src/index.ts";
import type { ExitInfo, MonitorProcess, SpawnOptions } from "../../src/monitor/process.ts";

export const EVIDENCE = "uv run pytest tests: 12 passed";

/** Give a faux model native mid-chat tool changes, which `goal` asks the model about. */
export const nativeToolChanges = (model: { compat?: object }): void => {
	model.compat = { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true };
};

/** Enable only the features under test, without reading the user's agent directory. */
export function configFor(...features: Feature[]): KitConfig {
	const config = defaultConfig();
	for (const feature of Object.keys(config.features) as Feature[])
		config.features[feature] = features.includes(feature);
	return config;
}

/** Scratch workspace with file-backed sessions and explicitly configured real kit factories. */
export class ScenarioFixture {
	private cleanupRoot?: () => void;
	readonly root = makeTestTempDir("pi-kit-scenario-", (cleanup) => {
		this.cleanupRoot = cleanup;
	});
	readonly sessions = join(this.root, "sessions");
	readonly agentDir = join(this.root, "agent");
	private harnesses: Harness[] = [];

	/** Build and bind a fresh real session, or reopen a caller-supplied manager. */
	async start(
		config: KitConfig,
		options: HarnessOptions & {
			kit?: SessionKitOptions;
			ui?: Partial<ExtensionUIContext>;
			extra?: ExtensionFactory[];
			/** Leave the model without native mid-chat tool changes, which most scenarios' models have. */
			plainTools?: boolean;
		} = {},
	): Promise<Harness> {
		const { kit, ui, extra = [], plainTools = false, ...host } = options;
		const harness = await createHarness({
			cwd: this.root,
			sessionManager: SessionManager.create(this.root, this.sessions),
			settings: { retry: { enabled: false } },
			extensionFactories: [
				...extra,
				createSessionKit({ config, agentDir: this.agentDir, monitorRoot: join(this.root, "monitors"), ...kit }),
			],
			...host,
		});
		this.harnesses.push(harness);
		if (!plainTools) for (const model of harness.models) nativeToolChanges(model);
		await harness.session.bindExtensions({ mode: "print", uiContext: createTestUiContext(ui) });
		return harness;
	}

	/** Deliver the host shutdown lifecycle before disposal; core's synchronous dispose does not emit it. */
	async shutdown(): Promise<void> {
		for (const harness of this.harnesses)
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	}

	/** Dispose sessions before deleting caller-owned files. Safe after an earlier harness cleanup. */
	cleanup(): void {
		for (const harness of this.harnesses.reverse()) harness.cleanup();
		this.harnesses = [];
		this.cleanupRoot?.();
	}
}

/** Completion with evidence, shared by the goal continuation scenarios. */
export function complete(evidence = EVIDENCE) {
	return toolCall("goal_update", { status: "complete", evidence });
}

/** Persisted goal snapshots in branch order, including explicit clears. */
export function goalStates(harness: Pick<Harness, "sessionManager">) {
	return harness.sessionManager
		.getBranch()
		.flatMap((entry) =>
			entry.type === "custom" && entry.customType === GOAL_ENTRY ? [(entry.data as GoalSnapshot).goal] : [],
		);
}

/** Hidden goal messages as committed by the host settle path, not synthetic extension events. */
export function nudges(harness: Pick<Harness, "sessionManager">) {
	return harness.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom_message" && entry.customType === GOAL_NUDGE_TYPE);
}

/** Newly emitted assistant prose, excluding restored history and tool-call-only responses. */
export function spoken(harness: Pick<Harness, "eventsOfType">): string[] {
	return harness
		.eventsOfType("message_end")
		.filter((event) => event.message.role === "assistant")
		.map((event) => getMessageText(event.message))
		.filter(Boolean);
}

/** Require a session file rather than silently testing an in-memory restore. */
export function sessionFile(harness: Pick<Harness, "sessionManager">): string {
	const file = harness.sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a file-backed session");
	return file;
}

/** Hold a real provider request until explicitly released, without any elapsed time. */
export function heldResponse(text: string) {
	const entered = deferred<void>();
	const released = deferred<void>();
	const response: FauxResponseFactory = async () => {
		entered.resolve();
		await released.promise;
		return fauxAssistantMessage(text);
	};
	return { response, entered: entered.promise, release: () => released.resolve() };
}

/** Advance a timer expected to start a turn, then wait for the real host to settle that turn. */
export async function tick(harness: Pick<Harness, "session">, clock: FakeClock, ms = 30_000): Promise<void> {
	const settled = nextEvent(harness, "agent_settled");
	clock.advance(ms);
	await settled;
	await harness.session.waitForIdle();
}

/** Advance a timer that must not wake the host, including asynchronously scheduled turns. */
export async function advanceQuietly(harness: Pick<Harness, "session">, clock: FakeClock, ms: number): Promise<void> {
	let started = false;
	const off = harness.session.subscribe((event) => {
		if (event.type === "agent_start") started = true;
	});
	try {
		clock.advance(ms);
		for (let turn = 0; turn < 3; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
		await harness.session.waitForIdle();
	} finally {
		off();
	}
	if (started) throw new Error("quiet timer started an agent turn");
}

/** Controlled child only: the real manager still owns splitting, matching, batching and lifecycle. */
export class ControlledProcess implements MonitorProcess {
	readonly exited: Promise<ExitInfo>;
	readonly terminations: number[] = [];
	kills = 0;
	alive = true;
	private readonly exitGate = deferred<ExitInfo>();

	constructor(
		readonly pid: number,
		readonly startedAt: number,
		private readonly options: SpawnOptions,
	) {
		this.exited = this.exitGate.promise;
	}

	/** Feed complete or partial stdout bytes and await real matching/ingestion, not a test matcher. */
	async stdout(text: string): Promise<void> {
		await this.options.onStdout(Buffer.from(text));
	}

	/** Complete the controlled child's output stream with an exact OS-shaped exit value. */
	exit(exitCode: number | null, signal: NodeJS.Signals | null = null): void {
		this.alive = false;
		this.exitGate.resolve({ exitCode, signal });
	}

	terminate(graceMs = 2_000): void {
		this.terminations.push(graceMs);
		this.exit(null, "SIGTERM");
	}

	killNow(): void {
		this.kills++;
		this.exit(null, "SIGKILL");
	}
}

/** Records spawn inputs and lifetime requests. Missing binaries reject like the native spawn seam. */
export class ControlledProcesses {
	readonly children: ControlledProcess[] = [];
	readonly calls: { argv: readonly string[]; cwd: string }[] = [];

	constructor(private readonly clock: Clock) {}

	readonly spawn = async (argv: readonly string[], options: SpawnOptions): Promise<MonitorProcess> => {
		this.calls.push({ argv, cwd: options.cwd });
		if (argv[0] === "/nonexistent/binary") throw new Error("spawn /nonexistent/binary ENOENT");
		const child = new ControlledProcess(900_000 + this.children.length, this.clock.now(), options);
		this.children.push(child);
		// Like the native seam: ownership is reported in the spawn's own synchronous turn.
		options.onSpawn?.(child);
		return child;
	};

	/** Require the last successful spawn rather than silently skipping assertions on a missing child. */
	get last(): ControlledProcess {
		const child = this.children.at(-1);
		if (!child) throw new Error("Expected a spawned monitor");
		return child;
	}
}
