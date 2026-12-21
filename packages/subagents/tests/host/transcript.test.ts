/** Stock renderers driven through the headless-terminal fixture. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fauxAssistantMessage, fauxToolCall, type Harness } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, expect, it, vi } from "vitest";
import registerCompactTools from "../../../compact-tools/src/index.ts";
import planMode from "../../../plan-mode/src/plan-mode.ts";
import { deferred, GoalStack, outcomes, tool } from "../../../session-kit/tests/host/goal-support.ts";
import { loadExtension } from "./support.ts";

const FINAL = "ALL ROWS DONE";

function rowOf(target: InteractiveHarness, pattern: RegExp): number {
	const rows = target.viewport();
	const row = rows.findIndex((text) => pattern.test(text));
	if (row < 0) throw new Error(`Missing row ${pattern}:\n${rows.join("\n")}`);
	return row;
}

async function reload(target: InteractiveHarness): Promise<void> {
	target.input("/reload");
	target.input("\r");
	await target.settle();
	expect(target.viewport().join("\n")).toContain("Reloaded keybindings");
}

let stack: GoalStack;
let host: InteractiveHarness;
const releases: (() => void)[] = [];
afterEach(async () => {
	for (const release of releases.splice(0)) release();
	try {
		await host?.dispose();
	} finally {
		await stack?.cleanup();
	}
});

/** All fixtures and extension clocks belong to this test; no installed package/config discovery. */
async function start(
	columns: number,
	rows: number,
	factories: ExtensionFactory[] = [],
	extraTools: string[] = [],
	sessionManager?: SessionManager,
): Promise<Harness> {
	const cwd = join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(cwd, "notes.txt"), "alpha\nbeta\n");
	host = await createInteractiveHarness({
		cwd,
		columns,
		rows,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: ["bash", "read", "edit", "write", "grep", "find", "ls"],
		allowedToolNames: [
			"bash",
			"read",
			"edit",
			"write",
			"grep",
			"find",
			"ls",
			"update_steps",
			"Agent",
			"get_subagent_result",
			...extraTools,
		],
		extensionFactories: factories,
		...(sessionManager ? { sessionManager } : {}),
	});
	return host.harness;
}

/** Exceed the assumed (unverified) five-line stock bash preview so disclosure should change real output. */
function builtins() {
	return [
		tool("bash", { command: "printf 'row-%s\\n' 1 2 3 4 5 6 7 8" }),
		tool("read", { path: "notes.txt" }),
		tool("edit", { path: "notes.txt", edits: [{ oldText: "beta", newText: "gamma" }] }),
		tool("write", { path: "new.txt", content: "one\ntwo\n" }),
	] as const;
}

it.each([
	[120, 40],
	[80, 24],
])("bash disclosure and built-in output at %ix%i", async (columns, rows) => {
	stack = await GoalStack.create();
	const h = await start(columns, rows);
	h.setResponses([builtins()[0], fauxAssistantMessage(FINAL)]);
	await host.submit("go");
	const preview = () => {
		const screen = host.viewport().join("\n");
		expect(screen).toContain("$ printf");
		expect(screen).toContain("earlier lines");
		expect(screen).not.toContain("row-1");
		expect(screen).toContain("row-8");
		expect(host.wrappedRows()).toEqual([]);
	};
	preview();
	await host.click(6, rowOf(host, /row-8/));
	expect(host.viewport().join("\n")).toContain("row-1");
	await host.click(6, rowOf(host, /row-8/));
	preview();
	for (const [index, name] of ["read", "edit", "write"].entries()) {
		const step = builtins()[index + 1];
		if (!step) throw new Error("Missing built-in");
		h.setResponses([step, fauxAssistantMessage(FINAL)]);
		await host.submit("go");
		expect(outcomes(h, name).map((r) => r.isError)).toEqual([false]);
		const screen = host.viewport();
		expect(screen.join("\n")).toContain(`${name} ${name === "write" ? "new.txt" : "notes.txt"}`);
		// Rows between a built-in's header and the next entry, mirroring the base's logical-row checks without
		// fork one-line formatting. Expectations come from stock renderer source and are unverified at runtime.
		const body = () => {
			const rows = host.viewport();
			const out: string[] = [];
			let closed = false;
			for (const raw of rows.slice(
				rowOf(host, new RegExp(`^\\s*${name} ${name === "write" ? "new" : "notes"}\\.txt`)) + 1,
			)) {
				const line = raw.trim();
				if (line === FINAL) {
					closed = true;
					break;
				}
				if (line) out.push(line);
			}
			// The same snapshot must reach the turn's final message, so an empty body is never vacuous.
			expect(closed, rows.join("\n")).toBe(true);
			return out;
		};
		if (name === "read") {
			// Stock's read renderer paints nothing for a collapsed success: no spilled file rows.
			const spilled = () => host.viewport().some((row) => /^\s*(alpha|beta)\s*$/.test(row));
			expect(body()).toEqual([]);
			expect(spilled()).toBe(false);
			host.input("\x0f");
			await host.settle();
			expect(body()).toEqual(["alpha", "beta"]);
			host.input("\x0f");
			await host.settle();
			expect(body()).toEqual([]);
			expect(spilled()).toBe(false);
		}
		// Edit: exactly one deletion and one addition, in stock's "-N text" / "+N text" diff rows.
		if (name === "edit") {
			const diff = body();
			// Unverified stock diff format ("-N text", "+N text", context "N text", per stock's diff component docs).
			// Only the removed, added and single context line of the two-line fixture are allowed, so stray rows fail.
			const allowed = [/^-\s*\d+\s+beta$/, /^\+\s*\d+\s+gamma$/, /^1\s+alpha$/];
			expect(
				diff.filter((line) => !allowed.some((pattern) => pattern.test(line))),
				diff.join("\n"),
			).toEqual([]);
			expect(diff.flatMap((line) => line.match(/^-\s*\d+\s+(.*)$/)?.slice(1) ?? [])).toEqual(["beta"]);
			expect(diff.flatMap((line) => line.match(/^\+\s*\d+\s+(.*)$/)?.slice(1) ?? [])).toEqual(["gamma"]);
		}
		// Write: the two distinct content lines, once each, in order.
		if (name === "write") expect(body()).toEqual(["one", "two"]);
		expect(host.wrappedRows()).toEqual([]);
		for (const row of screen) expect(visibleWidth(row)).toBeLessThanOrEqual(columns);
	}
	// Positive control through stock's public widget factory: an overlong line written to the same terminal
	// must set the xterm wrap flag that the `wrappedRows()` assertions above rely on.
	let ui: { terminal: { write(data: string): void } } | undefined;
	const ctx = h.session.extensionRunner.getUIContext();
	ctx.setWidget("wrap-control", (screen) => {
		ui = screen;
		return { render: () => [], invalidate() {} };
	});
	ctx.setWidget("wrap-control", undefined);
	if (!ui) throw new Error("Widget factory did not receive the TUI");
	ui.terminal.write(`\x1b[?7h\x1b[H${"x".repeat(columns + 5)}`);
	await host.drain();
	expect(host.wrappedRows().length).toBeGreaterThan(0);
});
it("stock transcript composes real built-ins, errors, todo and held children", async () => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("Missing child provider");
	const fetched = deferred<void>();
	const notified = deferred<void>();
	const completed = deferred<void>();
	releases.push(
		() => fetched.resolve(),
		() => notified.resolve(),
	);
	const observe: ExtensionFactory = (pi) => {
		pi.on("tool_call", (event) => {
			if (event.toolName === "get_subagent_result") fetched.resolve();
		});
		pi.events.on("subagents:completed", (event) => {
			if ((event as { description?: string }).description === "notified child") completed.resolve();
		});
	};
	const h = await start(140, 90, [
		await stack.subagents(),
		stack.router([{ provider: "kid", id: "child" }]),
		await loadExtension("todo"),
		observe,
	]);
	child.setResponses([
		fauxAssistantMessage("FOREGROUND CHILD DONE"),
		async () => {
			await fetched.promise;
			return fauxAssistantMessage("FETCHED CHILD DONE");
		},
		async () => {
			await notified.promise;
			return fauxAssistantMessage("NOTIFIED CHILD DONE");
		},
	]);
	const agent = (description: string, background: boolean) =>
		tool("Agent", {
			subagent_type: "general-purpose",
			description,
			prompt: background ? "work" : "foreground prompt proof",
			model: "kid/child",
			run_in_background: background,
		});
	h.setResponses([
		...builtins().slice(0, 1),
		tool("bash", { command: "echo boom >&2; exit 3" }),
		...builtins().slice(1),
		tool("grep", { pattern: "alpha", path: "." }),
		tool("find", { pattern: "*.txt" }),
		tool("ls", { path: "." }),
		tool("update_steps", { steps: [{ title: "Check every row", status: "pending" }] }),
		tool("no_such_tool", { anything: 1 }),
		agent("foreground child", false),
		agent("fetched child", true),
		() => {
			const result = h
				.eventsOfType("tool_execution_end")
				.filter((event) => event.toolName === "Agent")
				.at(-1)?.result as { details?: { agentId?: string } } | undefined;
			if (!result?.details?.agentId) throw new Error("Missing background ID");
			return tool("get_subagent_result", { agent_id: result.details.agentId, wait: true });
		},
		agent("notified child", true),
		async () => {
			notified.resolve();
			await completed.promise;
			return fauxAssistantMessage(FINAL);
		},
		fauxAssistantMessage("DONE"),
	]);
	await host.submit("go");
	// Assumes stock retains multiline previews (unverified). Inspect the full transcript, not only its last viewport.
	host.resize(140, 200);
	await host.settle();
	const screen = host.viewport().join("\n");
	for (const expected of ["$ printf", "read notes.txt", "edit notes.txt", "write new.txt", "no_such_tool"])
		expect(screen).toContain(expected);
	expect(screen.match(/notified child/g)?.length, screen).toBeGreaterThanOrEqual(2);
	for (const name of ["read", "edit", "write", "grep", "find", "ls", "update_steps", "Agent", "get_subagent_result"]) {
		const results = outcomes(h, name);
		expect(results.length, name).toBeGreaterThan(0);
		expect(
			results.every((result) => !result.isError),
			results.map((result) => result.text).join("\n"),
		).toBe(true);
	}
	expect(outcomes(h, "bash").map((result) => result.isError)).toEqual([false, true]);

	expect(screen).toMatch(/Check every row/);
	// More than ten distinct entries must really paint (headers are unverified stock expectations, no fork glyphs).
	const headers = [
		/^\s*\$ printf/m,
		/^\s*\$ echo boom/m,
		/^\s*read notes\.txt/m,
		/^\s*edit notes\.txt/m,
		/^\s*write new\.txt/m,
		/^\s*grep\b/m,
		/^\s*find\b/m,
		/^\s*ls\b/m,
		/Check every row/,
		/^\s*no_such_tool\b/m,
		/foreground child/,
		/fetched child/,
		/notified child/,
		/Interacted with/,
	];
	const missing = headers.filter((pattern) => !pattern.test(screen));
	expect(missing, screen).toEqual([]);
	// The run itself must have executed more than ten tools, so the painted list above cannot be a constant.
	expect(h.eventsOfType("tool_execution_end").length).toBeGreaterThan(10);
	expect(screen).toContain("boom");
	expect(screen).toContain(FINAL);
	expect(child.state.callCount).toBe(3);
	const disclosure = (bash: boolean, agent: boolean) => {
		const view = host.viewport().join("\n");
		expect(view).toContain("row-8");
		expect(view).toContain("foreground child");
		expect(view.includes("row-1")).toBe(bash);
		expect(view.includes("foreground prompt proof")).toBe(agent);
	};
	disclosure(false, false);
	await host.click(6, rowOf(host, /row-8/));
	disclosure(true, false);
	await host.click(6, rowOf(host, /foreground child/));
	disclosure(true, true);
	await host.click(6, rowOf(host, /row-8/));
	disclosure(false, true);
	await host.click(6, rowOf(host, /foreground child/));
	disclosure(false, false);
	// No collapsed line soft-wrapped onto a continuation row anywhere in the viewport.
	expect(host.wrappedRows()).toEqual([]);
	for (const row of host.viewport()) expect(visibleWidth(row)).toBeLessThanOrEqual(140);
	// Global toggle must reach both entry kinds, and collapse must hide both again.
	host.input("\x0f");
	await host.settle();
	disclosure(true, true);
	host.input("\x0f");
	await host.settle();
	disclosure(false, false);
	expect(host.viewport().join("\n")).toContain("earlier lines");
});
it("replays a saved background launch by original id and keeps the verdict beside the handle", async () => {
	stack = await GoalStack.create();
	const h = await start(140, 32, [await stack.subagents()]);
	const description = "Review the checklist and status in a detailed transcript ".repeat(3);
	const args = {
		subagent_type: "general-purpose",
		name: "reader",
		description,
		prompt: "inspect layout",
		run_in_background: true,
	};
	const call = fauxToolCall("Agent", args);
	h.sessionManager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	h.sessionManager.appendMessage({
		role: "toolResult",
		toolName: "Agent",
		toolCallId: call.id,
		timestamp: Date.now(),
		isError: false,
		content: [{ type: "text", text: "Agent started in background." }],
		details: {
			agentId: "original",
			agentHandle: "reader",
			displayName: "Agent",
			subagentType: "general-purpose",
			description,
			toolUses: 0,
			durationMs: 0,
			tokens: "",
			status: "background",
		},
	});
	const saved = {
		id: "original",
		handle: "reader",
		alias: "reader",
		type: "general-purpose",
		description,
		status: "completed",
	};
	h.sessionManager.appendCustomEntry("subagents:record", saved);
	h.sessionManager.appendCustomEntry("subagents:record", {
		...saved,
		id: "another",
		status: "error",
		error: "other outcome",
	});
	const notice = {
		id: saved.id,
		description,
		status: saved.status,
		toolUses: 3,
		turnCount: 2,
		totalTokens: 10,
		durationMs: 3000,
		resultPreview: "Headings checked",
	};
	h.sessionManager.appendCustomMessageEntry("subagent-notification", "Child finished", true, notice);
	h.sessionManager.appendCustomEntry("subagents:record", {
		...saved,
		id: "brief",
		description: "Lint",
		alias: "code-checker",
	});
	h.sessionManager.appendCustomMessageEntry("subagent-notification", "Lint complete", true, {
		...notice,
		id: "brief",
		description: "Lint",
	});
	// A name is used only for the run it was assigned to, and only when it is a valid handle.
	h.sessionManager.appendCustomEntry("subagents:record", {
		...saved,
		id: "retitled",
		description: "Other task",
		alias: "fmt",
	});
	h.sessionManager.appendCustomMessageEntry("subagent-notification", "Format complete", true, {
		...notice,
		id: "retitled",
		description: "Format the tables",
	});
	h.sessionManager.appendCustomEntry("subagents:record", {
		...saved,
		id: "unnamed",
		description: "Sort the imports across every package",
		alias: "not a handle",
	});
	h.sessionManager.appendCustomMessageEntry("subagent-notification", "Sort complete", true, {
		...notice,
		id: "unnamed",
		description: "Sort the imports across every package",
	});
	await reload(host);
	expect(host.viewport().join("\n")).toContain("✓ Format the tables · 3 tools");
	expect(host.viewport().join("\n")).toContain("✓ Sort the imports across every package · 3 tools");
	for (const width of [140, 80, 54, 40]) {
		host.resize(width, 32);
		await host.settle();
		const row = host.viewport()[rowOf(host, /@reader/)]!;
		// The settled bullet leads the quiet row, so the status is named once without an icon.
		expect(row).toMatch(/^ *● Agent @reader .* · done/);
		expect(row).not.toMatch(/0s|other outcome|running|✓/);
		expect(visibleWidth(row)).toBeLessThanOrEqual(width);
		expect(host.viewport().join("\n")).toContain("✓ @reader · 3 tools");
		expect(host.viewport().join("\n")).toContain("✓ Lint · 3 tools");
	}
	host.resize(140, 40);
	host.input("\x0f");
	await host.settle();
	expect(host.viewport().join("\n")).toContain("✓ Review the checklist");
	expect(host.viewport().join("\n")).toContain("Headings checked");
});

// Stock v1.10.0 source has no timestamp-display setting (message instants only reach markdown transformers), so displayed labels are unported, not asserted.
it.each([
	[80, 24],
	[120, 40],
])("todo and Agent rows survive reload, disclosure and resize at %ix%i", async (columns, rows) => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("Missing child provider");
	let loads = 0;
	const rendered = new Set<number>();
	const observe: ExtensionFactory = (pi) => {
		const generation = ++loads;
		pi.registerToolRenderer((name, next) => {
			const renderers = next();
			if (name !== "Agent" || !renderers?.renderCall) return renderers;
			const render = renderers.renderCall;
			return {
				...renderers,
				renderCall(args, theme, context) {
					const component = render(args, theme, context);
					if (
						component &&
						args &&
						typeof args === "object" &&
						"description" in args &&
						"prompt" in args &&
						args.description === "history child" &&
						args.prompt === "historical child prompt"
					)
						rendered.add(generation);
					return component;
				},
			};
		});
	};
	const h = await start(columns, rows, [
		await stack.subagents(),
		stack.router([{ provider: "kid", id: "child" }]),
		await loadExtension("todo"),
		observe,
	]);
	child.setResponses([fauxAssistantMessage("CHILD HISTORY PROOF")]);

	h.setResponses([
		fauxAssistantMessage([fauxToolCall("update_steps", { steps: [{ title: "History task", status: "pending" }] })], {
			timestamp: Date.parse("2000-06-01T12:00:00Z"),
			stopReason: "toolUse",
		}),
		fauxAssistantMessage(
			[
				fauxToolCall("Agent", {
					subagent_type: "general-purpose",
					description: "history child",
					prompt: "historical child prompt",
					model: "kid/child",
					run_in_background: false,
				}),
			],
			{ timestamp: Date.parse("2001-06-01T12:00:00Z"), stopReason: "toolUse" },
		),
		fauxAssistantMessage(FINAL, { timestamp: Date.parse("2002-06-01T12:00:00Z") }),
	]);

	await host.submit("go");
	expect(outcomes(h, "update_steps").map((r) => r.isError)).toEqual([false]);
	expect(outcomes(h, "Agent").map((r) => r.isError)).toEqual([false]);
	expect(host.viewport().join("\n")).toContain(FINAL);
	host.resize(columns, 90);
	await host.settle();
	const assertRows = (narrow = false) => {
		const task = rowOf(host, /History task/);
		const agent = rowOf(
			host,
			narrow ? /Agent\s+@general-purpose · (✓ )?done/ : /Agent\s+@general-purpose\s+history child · (✓ )?done/,
		);
		expect(task).toBeLessThan(agent);
		expect(agent).toBeLessThan(rowOf(host, new RegExp(FINAL)));
	};
	assertRows();
	// Collapsed, the Agent row is a quiet line: the padding column, then the two-column indent
	// and settled bullet of collapsed tool activity, live and after reload.
	const quietRow = () =>
		expect(host.viewport()[rowOf(host, /history child/)]).toMatch(
			/^ {3}● Agent @general-purpose {2}history child · done/,
		);
	quietRow();
	expect(rendered.has(loads)).toBe(true);
	const before = loads;
	await reload(host);
	expect(loads).toBeGreaterThan(before);
	expect(rendered.has(loads)).toBe(true);
	assertRows();
	quietRow();
	expect(host.viewport().join("\n")).not.toContain("historical child prompt");
	host.input("\x0f");
	await host.settle();
	expect(host.viewport().join("\n")).toContain("historical child prompt");
	// Expanded, the row is a card again: its header sits at the padding column with the status icon.
	expect(host.viewport()[rowOf(host, /✓ done/)]).toMatch(/^ ▾ (Interacted with )?Agent/);
	for (const width of [40, columns]) {
		host.resize(width, 90);
		await host.settle();
		assertRows(width === 40);
		expect(host.viewport().join("\n")).toContain("historical child prompt");
	}
	host.input("\x0f");
	await host.settle();
	assertRows();
	expect(host.viewport().join("\n")).not.toContain("historical child prompt");
	host.resize(columns, rows);
	await host.settle();
	assertRows();
	expect(h.session.getLastAssistantText()).toBe(FINAL);
	host.resize(40, rows);
	await host.settle();
	assertRows(true);
	expect(host.wrappedRows()).toEqual([]);
	expect(child.state.callCount).toBe(1);
	expect(
		h.sessionManager.getBranch().flatMap((entry) => {
			if (entry.type !== "message" || entry.message.role !== "assistant") return [];
			const block = entry.message.content[0];
			return [
				[
					block?.type === "toolCall" ? block.name : block?.type === "text" ? block.text : undefined,
					entry.message.timestamp,
				],
			];
		}),
	).toEqual([
		["update_steps", Date.parse("2000-06-01T12:00:00Z")],
		["Agent", Date.parse("2001-06-01T12:00:00Z")],
		[FINAL, Date.parse("2002-06-01T12:00:00Z")],
	]);
});

it("collapsed tool activity, an Agent row and a Plan row lead with the same bullet in the same column", async () => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("Missing child provider");
	const h = await start(
		120,
		40,
		[await stack.subagents(), stack.router([{ provider: "kid", id: "child" }]), registerCompactTools, planMode],
		["plan_mode_question", "plan_mode_complete"],
	);
	child.setResponses([fauxAssistantMessage("CHILD DONE")]);
	h.setResponses([
		fauxAssistantMessage([fauxToolCall("read", { path: "notes.txt" })], { stopReason: "toolUse" }),
		fauxAssistantMessage(
			[
				fauxToolCall("Agent", {
					subagent_type: "general-purpose",
					description: "count files",
					prompt: "count the files",
					model: "kid/child",
					run_in_background: false,
				}),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(FINAL),
	]);
	await host.submit("go");
	expect(outcomes(h, "Agent").map((r) => r.isError)).toEqual([false]);
	await h.session.prompt("/plan start");
	h.setResponses([
		fauxAssistantMessage([fauxToolCall("plan_mode_complete", { plan: "# Tiny plan\n\n- Do it.\n" })], {
			stopReason: "toolUse",
		}),
	]);
	// The turn stays open after the proposal in this fixture; disposal aborts it, and a prompt
	// that failed earlier shows up as a missing row below.
	void h.session.prompt("plan it").catch(() => {});
	// Wait on painted frames: this stack freezes timers, so a polling timeout would never fire.
	for (let frame = 0; frame < 200 && !host.viewport().some((row) => row.includes("plan proposed")); frame++) {
		await host.settle();
	}
	// Each row leads with the same settled bullet in the same column.
	const leads = [/notes\.txt/, /count files · done/, /plan proposed · Tiny plan/].map(
		(row) => host.viewport()[rowOf(host, row)]?.match(/^ *\S/)?.[0],
	);
	expect(leads).toEqual(["   ●", "   ●", "   ●"]);
});

it("a background agent still running after /reload keeps its live row", async () => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("Missing child provider");
	const entered = deferred<void>();
	const release = deferred<void>();
	releases.push(() => release.resolve());
	// A saved session: only a session with a file hands its running agents to the next activation.
	const sessions = SessionManager.create(join(stack.home.root, "repo"), join(stack.home.root, "sessions"));
	const h = await start(
		120,
		40,
		[await stack.subagents(), stack.router([{ provider: "kid", id: "child" }])],
		[],
		sessions,
	);
	child.setResponses([
		async () => {
			entered.resolve();
			await release.promise;
			return fauxAssistantMessage("SURVIVOR DONE");
		},
	]);
	h.setResponses([
		tool("Agent", {
			subagent_type: "general-purpose",
			description: "survivor child",
			prompt: "work",
			model: "kid/child",
			run_in_background: true,
		}),
		fauxAssistantMessage(FINAL),
	]);
	await host.submit("go");
	await entered.promise;
	await host.settle();
	const row = () => host.viewport()[rowOf(host, /survivor child/)]!;
	const LIVE = /^ {3}○ Agent @general-purpose {2}survivor child · thinking… · 0s/;
	expect(row()).toMatch(LIVE);
	await reload(host);
	expect(row()).toMatch(LIVE);
	expect(row()).not.toContain("launched in background");
});

it("a persisted workflow entry folds to its header after /reload and follows ctrl+o", async () => {
	stack = await GoalStack.create();
	const h = await start(120, 40, [await stack.subagents()]);
	h.sessionManager.appendCustomEntry("subagents:workflow", {
		name: "from-file",
		status: "completed",
		startTime: 0,
		endTime: 1000,
		agentCount: 1,
		totalTokens: 0,
		progress: [
			{ type: "workflow_agent", index: 0, label: "survey step", state: "done", agentType: "Explore" },
			{ type: "workflow_log", message: "scanned the tree" },
		],
	});
	await reload(host);
	const shown = (open: boolean) => {
		const view = host.viewport().join("\n");
		expect(host.viewport()[rowOf(host, /SubagentWorkflow/)]).toMatch(
			open ? /▾ SubagentWorkflow +from-file/ : /▸ SubagentWorkflow +from-file +1\/1 agent .*done/,
		);
		expect([view.includes("✔ survey step"), view.includes("scanned the tree")]).toEqual([open, open]);
	};
	shown(false);
	host.input("\x0f");
	await host.settle();
	shown(true);
	host.input("\x0f");
	await host.settle();
	shown(false);
	// The entry survives another replay folded, as it was saved.
	await reload(host);
	shown(false);
});

it("a replayed background row discloses the route its run ended on, not the one it launched with", async () => {
	stack = await GoalStack.create();
	const h = await start(120, 40, [await stack.subagents()]);
	const launched = {
		kind: "routed",
		tier: "cheap",
		profile: "router/cheap",
		model: { provider: "router", id: "cheap", name: "Cheap", api: "pi-virtual" },
		admitted: "fixture/fast",
		answered: "fixture/fast",
	};
	const description = "Audit the parser for unreachable branches";
	for (const [id, ended] of [
		["switched", { ...launched, answered: "fixture/safer" }],
		["steady", launched],
	] as const) {
		const args = { subagent_type: "general-purpose", name: id, description, prompt: "work", run_in_background: true };
		const call = fauxToolCall("Agent", args);
		h.sessionManager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
		h.sessionManager.appendMessage({
			role: "toolResult",
			toolName: "Agent",
			toolCallId: call.id,
			timestamp: Date.now(),
			isError: false,
			content: [{ type: "text", text: "Agent started in background." }],
			details: {
				agentId: id,
				agentHandle: id,
				displayName: "Agent",
				subagentType: "general-purpose",
				description,
				toolUses: 0,
				durationMs: 0,
				tokens: "",
				status: "background",
				modelTier: launched,
			},
		});
		h.sessionManager.appendCustomEntry("subagents:record", {
			id,
			handle: id,
			alias: id,
			type: "general-purpose",
			description,
			status: "completed",
			modelTier: ended,
		});
	}
	await reload(host);
	const row = (pattern: RegExp) => host.viewport()[rowOf(host, pattern)]!;
	expect(row(/@switched/)).toMatch(/ · \[@cheap\] done *$/);
	expect(row(/@steady/)).toMatch(/ · \[@cheap\] done *$/);
	// Too narrow for everything: a warning stays whole, a healthy tier's flag yields to the state.
	host.resize(30, 40);
	await host.settle();
	expect(row(/Agent @sw/)).toMatch(/ · \[@cheap\] done *$/);
	expect(row(/@steady/)).toMatch(/^ *● Agent @steady .*· done *$/);
	expect(row(/@steady/)).not.toContain("[");
});

it("replayed Agent rows keep the error block for a failed child and the turn-limit mark, without a host error", async () => {
	stack = await GoalStack.create();
	const h = await start(120, 40, [await stack.subagents()]);
	for (const [description, status, extra] of [
		["failing child", "error", { error: "provider unavailable" }],
		["limited child", "steered", {}],
	] as const) {
		const call = fauxToolCall("Agent", { subagent_type: "general-purpose", description, prompt: "work" });
		h.sessionManager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
		h.sessionManager.appendMessage({
			role: "toolResult",
			toolName: "Agent",
			toolCallId: call.id,
			timestamp: Date.now(),
			isError: false,
			content: [{ type: "text", text: "partial report" }],
			details: {
				displayName: "Agent",
				subagentType: "general-purpose",
				description,
				toolUses: 2,
				durationMs: 4000,
				tokens: "1.2k tokens",
				status,
				...extra,
			},
		});
	}
	await reload(host);
	const row = (pattern: RegExp) => host.viewport()[rowOf(host, pattern)]!;
	// A failure keeps its card at the padding column, with the icon and wording of the failure.
	expect(row(/failing child/)).toMatch(
		/^ ▸ Interacted with Agent {2}failing child · ✗ error: provider unavailable · 4s/,
	);
	// A wrap-up at the limit is a quiet row led by that state's one mark.
	expect(row(/limited child/)).toMatch(/^ {3}◐ Agent {2}limited child · wrapped up \(turn limit\) · 4s/);
	expect(row(/limited child/)).not.toMatch(/●|✓/);
});

it("names who stopped an agent (user vs parent via stop_subagent) in the completion notice live and on replay", async () => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("Missing child provider");
	const failedIds: string[] = [];
	const observe: ExtensionFactory = (pi) => {
		pi.events.on("subagents:failed", (raw: unknown) => {
			const data = raw as { id?: string; status?: string };
			if (data.id && data.status === "stopped") failedIds.push(data.id);
		});
	};
	const h = await start(
		120,
		40,
		[await stack.subagents(), stack.router([{ provider: "kid", id: "child" }]), observe],
		["stop_subagent"],
	);
	const startedA = deferred<void>();
	const holdA = deferred<void>();
	const startedB = deferred<void>();
	const holdB = deferred<void>();
	releases.push(holdA.resolve, holdB.resolve);
	let childTurn = 0;
	child.setResponses([
		async () => {
			childTurn += 1;
			if (childTurn === 1) {
				startedA.resolve();
				await holdA.promise;
			} else {
				startedB.resolve();
				await holdB.promise;
			}
			return fauxAssistantMessage("NEVER");
		},
		async () => {
			startedB.resolve();
			await holdB.promise;
			return fauxAssistantMessage("NEVER");
		},
	]);

	// Spawn first background child in turn 1 and stop it via stop_subagent (parent stop).
	let firstId = "";
	let secondId = "";
	h.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("Agent", {
					subagent_type: "general-purpose",
					description: "parent halted",
					prompt: "wait a",
					model: "kid/child",
					run_in_background: true,
				}),
			],
			{ stopReason: "toolUse" },
		),
		async () => {
			await startedA.promise;
			firstId =
				(
					h
						.eventsOfType("tool_execution_end")
						.filter((event) => event.toolName === "Agent")
						.at(-1)?.result as { details?: { agentId?: string } } | undefined
				)?.details?.agentId ?? "";
			return fauxAssistantMessage([fauxToolCall("stop_subagent", { agent_id: firstId })], {
				stopReason: "toolUse",
			});
		},
		async () => {
			holdA.resolve();
			await vi.waitFor(() => expect(failedIds).toContain(firstId), { timeout: 5_000 });
			return fauxAssistantMessage("PARENT STOPPED FIRST");
		},
		fauxAssistantMessage("AFTER PARENT NOTICE"),
		fauxAssistantMessage(
			[
				fauxToolCall("Agent", {
					subagent_type: "general-purpose",
					description: "user halted",
					prompt: "wait b",
					model: "kid/child",
					run_in_background: true,
				}),
			],
			{ stopReason: "toolUse" },
		),
		async () => {
			await startedB.promise;
			secondId =
				(
					h
						.eventsOfType("tool_execution_end")
						.filter((event) => event.toolName === "Agent")
						.at(-1)?.result as { details?: { agentId?: string } } | undefined
				)?.details?.agentId ?? "";
			return fauxAssistantMessage("WAITING FOR USER STOP");
		},
		fauxAssistantMessage("AFTER USER NOTICE"),
	]);
	await host.submit("stop by parent");
	expect(firstId).not.toBe("");
	await vi.waitFor(
		async () => {
			await host.settle();
			const view = host.viewport().join("\n");
			expect(view).toContain("■ parent halted · stopped by parent (stop_subagent)");
			expect(view).toContain("AFTER PARENT NOTICE");
		},
		{ timeout: 10_000 },
	);

	// Spawn second background child in a separate turn and stop it as the user via the viewer (`↓` to it, Enter, `x`).
	await host.submit("stop by user");
	expect(secondId).not.toBe("");
	host.input("\x1b[B");
	await host.settle();
	host.input("\x1b[B");
	await host.settle();
	host.input("\x1b[B");
	await host.settle();
	host.input("\r");
	await host.settle();
	host.input("x");
	await host.settle();
	host.input("x");
	await host.settle();
	host.input("\x1b");
	await host.settle();
	host.input("\x1b");
	await host.settle();
	holdB.resolve();
	await vi.waitFor(
		async () => {
			await host.settle();
			expect(failedIds).toEqual(expect.arrayContaining([firstId, secondId]));
		},
		{ timeout: 10_000 },
	);
	await host.submit("after user stop");
	await vi.waitFor(
		async () => {
			await host.settle();
			const view = host.viewport().join("\n");
			expect(view).toContain("■ parent halted · stopped by parent (stop_subagent)");
			expect(view).toContain("■ user halted · stopped by user");
		},
		{ timeout: 5_000 },
	);

	// Reload (replay): both distinct visible wordings persist.
	await reload(host);
	const replayed = host.viewport().join("\n");
	expect(replayed).toContain("■ parent halted · stopped by parent (stop_subagent)");
	expect(replayed).toContain("■ user halted · stopped by user");

	// Narrow width: stopper drops whole before the name is cut.
	host.resize(24, 40);
	await host.settle();
	expect(host.viewport()[rowOf(host, /■ parent halted/)]!.trim()).toBe("■ parent halted");
	expect(host.viewport()[rowOf(host, /■ user halted/)]!.trim()).toBe("■ user halted");
}, 20_000);
