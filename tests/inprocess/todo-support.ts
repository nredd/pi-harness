/** Isolated todo scenarios on the workspace SDK. */
import { join } from "node:path";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import type { Harness } from "@nredd/pi-test-lib/harness";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { expect } from "vitest";
import { type InteractiveHost, startInteractive } from "./interactive.ts";
import { isolateStackHome, loadFork } from "./support.ts";

/** Model-supplied arguments validated by the real tool. */
export type TodoArgs = Parameters<typeof fauxToolCall>[1];
/** One scripted model response. */
export type TodoStep = Parameters<Harness["setResponses"]>[0][number];
/** Terminal assistant response marking the end of a scripted turn. */
export const FINAL = "ALL ROWS DONE";

/** Script one real tool call; the host still validates and executes it. */
export function todo(args: TodoArgs): TodoStep {
	return fauxAssistantMessage([fauxToolCall("todo", args)], { stopReason: "toolUse" });
}

/** Own the isolated home and file-backed session. The interactive host manages xterm. */
export class TodoFixture {
	private host: InteractiveHost | undefined;
	private constructor(private readonly home: Awaited<ReturnType<typeof isolateStackHome>>) {}

	/** Hold the stack's process-scoped wake assertions before loading the todo extension. */
	static async create(): Promise<TodoFixture> {
		return new TodoFixture(await isolateStackHome());
	}

	/** Load only rpiv-todo; an optional pass-through renderer observer is reapplied on real reload. */
	async start(columns = 140, rows = 60, observe?: (pi: ExtensionAPI) => void): Promise<InteractiveHost> {
		const factory = await loadFork("rpiv-todo");
		const cwd = join(this.home.root, "work");
		this.host = await startInteractive({
			cwd,
			columns,
			rows,
			sessionManager: SessionManager.create(cwd, join(this.home.root, "sessions")),
			extensionFactories: [
				async (pi) => {
					await factory(pi);
					observe?.(pi);
				},
			],
		});
		return this.host;
	}

	/** Abort/drain the real runtime before disposing the isolated home. */
	async dispose(): Promise<void> {
		try {
			await this.host?.dispose();
		} finally {
			await this.home.cleanup();
		}
	}
}

/** Await the real turn and scheduler, never a timeout or a guessed number of event-loop ticks. */
export async function turn(host: InteractiveHost, steps: TodoStep[]): Promise<void> {
	host.harness.setResponses([...steps, fauxAssistantMessage(FINAL)]);
	await host.submit("go");
	expect(host.harness.getPendingResponseCount()).toBe(0);
	expect(host.harness.eventsOfType("tool_execution_end").map((event) => event.isError)).not.toContain(true);
	expect(host.viewport().join("\n")).toContain(FINAL);
}

/** Locate an actual painted row, rejecting absent targets instead of clicking arbitrary coordinates. */
export function rowOf(host: InteractiveHost, pattern: RegExp): number {
	const rows = host.viewport();
	const row = rows.findIndex((text) => pattern.test(text));
	if (row < 0) throw new Error(`Missing row ${pattern}:\n${rows.join("\n")}`);
	return row;
}

/** Raw SGR press/release at zero-based coordinates, through the real mouse dispatch path. */
export async function click(host: InteractiveHost, column: number, row: number): Promise<void> {
	host.input(`\x1b[<0;${column + 1};${row + 1}M`);
	host.input(`\x1b[<0;${column + 1};${row + 1}m`);
	await host.settle();
}

/** Raw SGR wheel at zero-based coordinates, one rendered frame per gesture. */
export async function wheel(host: InteractiveHost, column: number, row: number, down: boolean): Promise<void> {
	host.input(`\x1b[<${down ? 65 : 64};${column + 1};${row + 1}M`);
	await host.settle();
}
