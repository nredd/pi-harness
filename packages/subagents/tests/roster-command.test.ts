/** The parent command uses its bound root and never adds a model-facing tool. */
import { initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSubagentsExtension } from "../src/index.ts";
import { bootPi, ctx, type Hermetic, hermeticDir } from "./fixtures/boot-extension.ts";

let env: Hermetic;
let boot: ReturnType<typeof bootPi>;
beforeEach(() => {
	initTheme("dark");
	env = hermeticDir({
		settings: { schedulingEnabled: false, workflowsEnabled: false, fleetView: false, widgetMode: "off" },
	});
	boot = bootPi();
	createSubagentsExtension()(boot.pi);
});
afterEach(async () => {
	await boot.recording.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx());
	env.restore();
});

it("reads and audits the parent roster without sending a message or registering a parent tool", async () => {
	const context = ctx({ hasUI: true });
	const handler = boot.commands.get("agents").handler;
	await handler("roster", context);
	expect(context.ui.notify).not.toHaveBeenCalled();
	const rows = JSON.parse(context.ui.editor.mock.calls.at(-1)[1]);
	expect(rows).toEqual({
		agents: [
			{ id: "root:s1", run: "root:s1", handle: "parent", type: "orchestrator", status: "running", assignment: "" },
		],
		truncated: false,
	});
	await handler("audit", context);
	const audit = JSON.parse(context.ui.editor.mock.calls.at(-1)[1]);
	expect(audit.truncated).toBe(false);
	expect(audit.events).toMatchObject([
		{ caller: "root:s1", run: "root:s1", kind: "roster.read", sequence: 1, data: { count: 1 } },
	]);
	expect(boot.tools.has("list_agents")).toBe(false);
	expect(boot.pi.sendMessage).not.toHaveBeenCalled();
	expect(boot.pi.sendUserMessage).not.toHaveBeenCalled();
});

it("offers roster, audit, and error reports to a claiming inspector", async () => {
	const claimed = bootPi({}, { deliverEvents: true });
	createSubagentsExtension()(claimed.pi);
	const reports: Array<{ title: string; body: string; copyText: string }> = [];
	claimed.pi.events.on("pi-harness:inspector:v1:open", (raw: unknown) => {
		const request = raw as { title: string; body: string; copyText: string; claim: (handle: unknown) => void };
		reports.push(request);
		request.claim({ update() {}, close() {}, closed: Promise.resolve() });
	});
	const handler = claimed.commands.get("agents").handler;
	const context = ctx({ hasUI: true });
	await handler("roster", context);
	await handler("audit", context);
	await handler("audit", ctx({ hasUI: true, sessionManager: {} }));
	expect(reports).toHaveLength(3);
	expect(reports.every((report) => report.copyText === report.body)).toBe(true);
	expect(reports[2]!.body).toContain("Agent roster unavailable");
	expect(context.ui.notify).not.toHaveBeenCalled();
	await claimed.recording.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, context);
});

it("leaves inspector unclaimed in RPC mode (hasUI true + mode 'rpc') and falls back to notify", async () => {
	const claimed = bootPi({}, { deliverEvents: true });
	createSubagentsExtension()(claimed.pi);
	const opened: unknown[] = [];
	claimed.pi.events.on("pi-harness:inspector:v1:open", (raw: unknown) => {
		opened.push(raw);
		(raw as { claim: (handle: unknown) => void }).claim({
			update() {},
			close() {},
			closed: Promise.resolve(),
		});
	});
	const handler = claimed.commands.get("agents").handler;
	const context = ctx({ hasUI: true, mode: "rpc" });
	await handler("roster", context);
	expect(opened).toHaveLength(0);
	expect(context.ui.notify).toHaveBeenCalledWith(expect.stringContaining('"root:s1"'), "info");
	await claimed.recording.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, context);
});

it("writes explicit headless inspection output without a session message or inference", async () => {
	const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const run = (context: ReturnType<typeof ctx>) => boot.commands.get("agents").handler("roster", context);
	const broken = () => ctx({ sessionManager: {} });
	await run(ctx({ mode: "print" }));
	expect(err).toHaveBeenLastCalledWith(expect.stringContaining('"root:s1"'));
	await run(Object.assign(broken(), { mode: "print" }));
	expect(err).toHaveBeenLastCalledWith(expect.stringContaining("Agent roster unavailable"));
	await run(ctx({ mode: "json" }));
	expect(String(err.mock.lastCall?.[0])).toContain('"root:s1"');
	await run(Object.assign(broken(), { mode: "json" }));
	expect(String(err.mock.lastCall?.[0])).toContain("Agent roster unavailable");
	expect(out).not.toHaveBeenCalled();
	expect(boot.pi.sendMessage).not.toHaveBeenCalled();
	expect(boot.pi.sendUserMessage).not.toHaveBeenCalled();
	vi.restoreAllMocks();
});

it("keeps a multiline roster failure out of the TUI transcript", async () => {
	const context = ctx({
		hasUI: true,
		sessionManager: {
			getSessionId: () => {
				throw new Error("fixture error\nadditional detail");
			},
		},
	});
	await boot.commands.get("agents").handler("roster", context);
	expect(context.ui.notify).not.toHaveBeenCalled();
	expect(context.ui.editor).toHaveBeenCalledExactlyOnceWith(
		"Agent roster (inspector unavailable)",
		"Error: fixture error\nadditional detail",
	);
});

it("reports missing SDK root identity for audit as an error, not an empty log", async () => {
	for (const sessionManager of [undefined, {}, { getSessionId: () => "" }]) {
		const context = ctx({ sessionManager, hasUI: true });
		await boot.commands.get("agents").handler("audit", context);
		expect(context.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("Agent roster unavailable"), "error");
	}
});

it("reports missing SDK root identity without falling back to another session", async () => {
	for (const sessionManager of [undefined, {}, { getSessionId: () => "" }]) {
		const context = ctx({ sessionManager, hasUI: true });
		await boot.commands.get("agents").handler("roster", context);
		expect(context.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("Agent roster unavailable"), "error");
	}
});
