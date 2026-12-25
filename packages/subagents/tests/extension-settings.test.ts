/** Persist settings by keyboard-driving the real registered settings component. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSubagentsExtension } from "../src/index.ts";
import { type BootedPi, bootPi, ctx, type Hermetic, hermeticDir, startSession } from "./fixtures/boot-extension.ts";

type Component = { render(width: number): string[]; invalidate(): void; handleInput(data: string): void };
type Factory = (tui: unknown, theme: unknown, keys: unknown, done: (value: string | undefined) => void) => Component;
const rows = [
	"maxConcurrent",
	"maxConcurrentForeground",
	"defaultMaxTurns",
	"graceTurns",
	"maxSubagentDepth",
	"notificationResultChars",
	"defaultJoinMode",
	"backgroundByDefault",
	"schedulingEnabled",
	"packageAgents",
	"scopeModels",
	"disableDefaultAgents",
	"fallbackSubagent",
	"outputTranscript",
	"worktreeIsolation",
	"reportUsage",
	"showCost",
	"showModel",
	"fleetView",
	"agentMentions",
	"rememberAgents",
	"widgetMode",
	"toolDescriptionMode",
];
let env: Hermetic;
let boot: BootedPi;
let context: ReturnType<typeof ctx>;
let scripts: (string | { selectedDescription: string })[][];
let inputs: (string | undefined)[];
const notify = vi.fn();

function settingsPath() {
	return join(env.dir, ".pi", "subagents.json");
}
function saved(): Record<string, unknown> {
	return JSON.parse(readFileSync(settingsPath(), "utf8"));
}
function selectRow(key: string, presses = 1) {
	const index = rows.indexOf(key);
	if (index < 0) throw new Error(`Unknown row: ${key}`);
	scripts.push([...Array<string>(index).fill("\u001b[B"), ...Array<string>(presses).fill("\r"), "\u001b"]);
}
async function command() {
	await boot.commands.get("agents").handler("", context);
}

beforeEach(async () => {
	initTheme("dark");
	env = hermeticDir({
		settings: {
			maxConcurrent: 10,
			maxConcurrentForeground: 0,
			defaultMaxTurns: 0,
			graceTurns: 3,
			maxSubagentDepth: 2,
			defaultJoinMode: "smart",
			backgroundByDefault: true,
			schedulingEnabled: true,
			scopeModels: false,
			disableDefaultAgents: false,
			outputTranscript: true,
			worktreeIsolation: true,
			reportUsage: false,
			showCost: false,
			showModel: false,
			fleetView: false,
			agentMentions: "model",
			rememberAgents: true,
			widgetMode: "background",
			fallbackSubagent: "general-purpose",
			toolDescriptionMode: "full",
			packageAgents: ["only-package"],
		},
	});
	scripts = [];
	inputs = [];
	notify.mockReset();
	boot = bootPi();
	createSubagentsExtension({ clock: new FakeClock() })(boot.pi);
	let firstMenu = true;
	context = ctx({
		cwd: env.dir,
		isProjectTrusted: () => true,
		ui: {
			...ctx().ui,
			notify,
			select: vi.fn(async () => {
				if (firstMenu) {
					firstMenu = false;
					return "Settings";
				}
				return undefined;
			}),
			input: vi.fn(async () => inputs.shift()),
			custom: vi.fn(async (factory: Factory) => {
				let value: string | undefined;
				let settled = false;
				const component = factory({}, {}, {}, (result) => {
					value = result;
					settled = true;
				});
				expect(component.render(140).join("\n")).toContain("Subagent Settings");
				component.invalidate();
				for (const key of scripts.shift() ?? ["\u001b"]) {
					if (typeof key !== "string") {
						// SettingsList renders only the selected row's description.
						expect(component.render(140).join("\n")).toContain(key.selectedDescription);
						continue;
					}
					component.handleInput(key);
					if (settled) break;
				}
				return value;
			}),
		},
	});
	await startSession(boot.lifecycle, true, context);
});
afterEach(async () => {
	await boot.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, context);
	env.restore();
});

describe("settings callbacks", () => {
	it.each(["schedulingEnabled"])("preserves state when overlapping dialogs both disable %s", async (key) => {
		const ready = deferred();
		const dialogs: { component: Component; close(): void }[] = [];
		let menus = 0;
		context.ui.select = vi.fn(async () => (menus++ < 2 ? "Settings" : undefined));
		context.ui.custom = vi.fn(
			(factory: Factory) =>
				new Promise<string | undefined>((resolve) => {
					const component = factory({}, {}, {}, resolve);
					dialogs.push({ component, close: () => component.handleInput("\u001b") });
					if (dialogs.length === 2) ready.resolve();
				}),
		);
		const first = command();
		const second = command();
		await ready.promise;
		for (const dialog of dialogs) {
			for (let i = 0; i < rows.indexOf(key); i++) dialog.component.handleInput("\u001b[B");
			dialog.component.handleInput("\r");
		}
		expect(notify).toHaveBeenLastCalledWith("Scheduling already disabled.", "info");
		expect(saved()[key]).toBe(false);
		expect(
			boot.pi.events.emit.mock.calls.filter(([event]: [string]) => event === "subagents:settings_changed"),
		).toHaveLength(1);
		for (const dialog of dialogs) dialog.close();
		await Promise.all([first, second]);
	});
	it.each([
		["defaultJoinMode", "group"],
		["backgroundByDefault", false],
		["schedulingEnabled", false],
		["packageAgents", false],
		["scopeModels", true],
		["disableDefaultAgents", true],
		["fallbackSubagent", "Explore"],
		["outputTranscript", false],
		["worktreeIsolation", false],
		["reportUsage", true],
		["showCost", true],
		["showModel", true],
		["fleetView", true],
		["agentMentions", "direct"],
		["rememberAgents", false],
		["widgetMode", "off"],
		["toolDescriptionMode", "compact"],
	])("persists %s and broadcasts its real snapshot", async (key, expected) => {
		selectRow(String(key));
		await command();
		expect(saved()[String(key)]).toEqual(expected);
		expect(saved().maxConcurrent).toBe(10);
		expect(boot.pi.events.emit).toHaveBeenCalledWith("subagents:settings_changed", {
			settings: expect.objectContaining({ [String(key)]: expected }),
			persisted: true,
		});
		expect(notify).toHaveBeenLastCalledWith(expect.any(String), "info");
		if (key === "packageAgents")
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Replaced the allowlist (only-package)"), "info");
	});
	it("says that an empty package allowlist loads nothing, and turns package agents on", async () => {
		await boot.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, context);
		writeFileSync(settingsPath(), JSON.stringify({ ...saved(), packageAgents: [] }));
		boot = bootPi();
		createSubagentsExtension({ clock: new FakeClock() })(boot.pi);
		await startSession(boot.lifecycle, true, context);
		scripts.push([
			...Array<string>(rows.indexOf("packageAgents")).fill("\u001b[B"),
			{ selectedDescription: "an empty list, so nothing loads." },
			"\r",
			"\u001b",
		]);
		await command();
		expect(saved().packageAgents).toBe(true);
		expect(notify).toHaveBeenLastCalledWith(
			"Package agents enabled. Tool spec change takes effect on next pi session.",
			"info",
		);
	});
	it.each([
		["maxConcurrent", "7", 7],
		["maxConcurrentForeground", "4", 4],
		["maxConcurrentForeground", "0", 0],
		["defaultMaxTurns", "12", 12],
		["defaultMaxTurns", "0", 0],
		["graceTurns", "6", 6],
		["maxSubagentDepth", "0", 0],
		["maxSubagentDepth", "3", 3],
		["notificationResultChars", "4000", 4000],
		["notificationResultChars", "0", 0],
	] as const)("types %s=%s and reopens settings", async (key, input, expected) => {
		selectRow(key);
		inputs.push(input);
		await command();
		expect(saved()[key]).toBe(expected);
		expect(context.ui.custom).toHaveBeenCalledTimes(2);
		expect(notify).toHaveBeenLastCalledWith(expect.any(String), "info");
	});
	it.each([
		["maxConcurrent", "0"],
		["maxConcurrentForeground", "-1"],
		["defaultMaxTurns", "-1"],
		["graceTurns", "0"],
		["maxSubagentDepth", "-1"],
	] as const)("ignores out-of-range %s=%s, keeps the saved value and reopens settings", async (key, input) => {
		const before = saved()[key];
		selectRow(key);
		inputs.push(input);
		await command();
		expect(saved()[key]).toBe(before);
		expect(context.ui.custom).toHaveBeenCalledTimes(2);
		expect(boot.pi.events.emit).not.toHaveBeenCalledWith("subagents:settings_changed", expect.anything());
		expect(notify).not.toHaveBeenCalled();
	});
	it("ignores notice result chars above the ceiling and keeps the default", async () => {
		selectRow("notificationResultChars");
		inputs.push("1000001");
		await command();
		expect(context.ui.input).toHaveBeenCalledExactlyOnceWith("Notice result chars (0 = preview, max 1000000)", "16000");
		expect(saved().notificationResultChars).toBeUndefined();
		expect(notify).not.toHaveBeenCalled();
	});
	it("re-prompts invalid numbers with their trimmed text, then persists a valid integer", async () => {
		selectRow("maxConcurrent");
		inputs.push("  nope  ", "", "1.5", "  8  ");
		await command();
		expect(context.ui.input).toHaveBeenNthCalledWith(2, "Max concurrency (1+)", "nope");
		expect(context.ui.input).toHaveBeenNthCalledWith(3, "Max concurrency (1+)", "");
		expect(context.ui.input).toHaveBeenNthCalledWith(4, "Max concurrency (1+)", "1.5");
		expect(saved().maxConcurrent).toBe(8);
	});
	it("cancels typed input without changing the snapshot or broadcasting", async () => {
		const before = readFileSync(settingsPath(), "utf8");
		selectRow("graceTurns");
		inputs.push(undefined);
		await command();
		expect(readFileSync(settingsPath(), "utf8")).toBe(before);
		expect(boot.pi.events.emit).not.toHaveBeenCalledWith("subagents:settings_changed", expect.anything());
		expect(notify).not.toHaveBeenCalled();
	});
	it.each([
		"schedulingEnabled",
		"backgroundByDefault",
		"outputTranscript",
		"worktreeIsolation",
		"reportUsage",
		"showCost",
		"showModel",
		"fleetView",
		"scopeModels",
		"disableDefaultAgents",
		"rememberAgents",
	])("round-trips %s through both toggle branches", async (key) => {
		const initial = saved()[key];
		selectRow(key, 2);
		await command();
		expect(saved()[key]).toBe(initial);
		expect(
			boot.pi.events.emit.mock.calls.filter(([event]: [string]) => event === "subagents:settings_changed"),
		).toHaveLength(2);
	});
	it("cycles mentions through disabled/model and fallback through strict refusal", async () => {
		selectRow("agentMentions", 3);
		// All rows share one real settings component; navigate back to fallback.
		const keys = scripts[0]!;
		const distance = rows.indexOf("agentMentions") - rows.indexOf("fallbackSubagent");
		keys.splice(
			keys.length - 1,
			0,
			...Array<string>(distance).fill("\u001b[A"),
			{ selectedDescription: "Agent used when subagent_type is unknown" },
			"\r",
			"\r",
			"\r",
		);
		await command();
		expect(saved().agentMentions).toBe("model");
		expect(saved().fallbackSubagent).toBe("none");
		expect(notify).toHaveBeenCalledWith("Agent mentions disabled", "info");
		expect(notify).toHaveBeenCalledWith("Unknown or disabled agent types will now be rejected", "info");
	});
	it("reports a real persistence failure while retaining and broadcasting the in-memory value", async () => {
		rmSync(settingsPath());
		mkdirSync(settingsPath());
		selectRow("showModel");
		await command();
		expect(notify).toHaveBeenLastCalledWith("Model display enabled (session only; failed to persist)", "warning");
		expect(boot.pi.events.emit).toHaveBeenCalledWith("subagents:settings_changed", {
			settings: expect.objectContaining({ showModel: true }),
			persisted: false,
		});
	});
});
