/** Drive /agents' registered command and real SettingsList callbacks against private files. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAgentConfig, getAllTypes } from "../src/agent-types.ts";
import { createSubagentsExtension } from "../src/index.ts";
import { setModelTiers } from "../src/model-tiers.ts";
import { invalidatePackageCache } from "../src/package-resources.ts";
import { type BootedPi, bootPi, ctx, type Hermetic, hermeticDir, startSession } from "./fixtures/boot-extension.ts";

type Dialog = { render(width: number): string[]; invalidate(): void; handleInput(data: string): void };
type Factory = (tui: unknown, theme: unknown, keys: unknown, done: (value: string | undefined) => void) => Dialog;
let env: Hermetic;
let boot: BootedPi;
let context: ReturnType<typeof ctx>;
let selections: (string | undefined)[];
let inputs: (string | undefined)[];
let edits: (string | undefined)[];
let confirmations: boolean[];
let agentSelections: (string | undefined)[];
let menuRows: string[][];
let beforePick: (() => void) | undefined;
let beforeAction: (() => void) | undefined;
const notify = vi.fn();
const setWidget = vi.fn();
/** The config warnings on screen: the last thing the extension put in their widget. */
const configWarnings = () =>
	String(setWidget.mock.calls.filter(([key]) => key === "subagents-config-warnings").at(-1)?.[1] ?? "");
const original = "---\nname: auditor\ndescription: Original audit\ntools: read\n---\nAudit privately.\n";

function path(name = "auditor") {
	return join(env.dir, ".pi", "agents", `${name}.md`);
}
async function command() {
	await boot.commands.get("agents").handler("", context);
}
async function detail(name: string, action?: string, ...following: (string | undefined)[]) {
	agentSelections.push(name, undefined);
	selections.push("Agent types", action, ...following, undefined);
	await command();
}

beforeEach(async () => {
	initTheme("dark");
	env = hermeticDir({
		agentFiles: { auditor: original },
		settings: {
			disableDefaultAgents: false,
			schedulingEnabled: false,
			fleetView: false,
			workflowsEnabled: false,
		},
	});
	selections = [];
	inputs = [];
	edits = [];
	confirmations = [];
	agentSelections = [];
	menuRows = [];
	notify.mockReset();
	setWidget.mockReset();
	beforePick = undefined;
	beforeAction = undefined;
	const packageRoot = join(env.dir, "fixture-package");
	mkdirSync(join(packageRoot, "agents"), { recursive: true });
	writeFileSync(
		join(packageRoot, "package.json"),
		JSON.stringify({ name: "index-fixture", version: "1.0.0", pi: { subagents: { agents: ["./agents"] } } }),
	);
	writeFileSync(join(packageRoot, "agents", "packaged.md"), original.replace("name: auditor", "name: packaged"));
	writeFileSync(
		join(packageRoot, "agents", "off-package.md"),
		"---\nname: off-package\ndescription: Disabled by author\nenabled: false\n---\nPrivate package body.\n",
	);
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR!, "settings.json"), JSON.stringify({ packages: [packageRoot] }));
	boot = bootPi();
	createSubagentsExtension({ clock: new FakeClock() })(boot.pi);
	const ui = {
		...ctx().ui,
		notify,
		setWidget,
		select: vi.fn(async (_title: string, choices: string[]) => {
			menuRows.push(choices);
			if (_title === "auditor") {
				beforeAction?.();
				beforeAction = undefined;
			}
			const next = selections.shift();
			return next === "Agent types" ? choices.find((c) => c.startsWith("Agent types (")) : next;
		}),
		input: vi.fn(async () => inputs.shift()),
		editor: vi.fn(async () => edits.shift()),
		confirm: vi.fn(async () => confirmations.shift() ?? false),
		custom: vi.fn(async (factory: Factory) => {
			let result: string | undefined;
			const component = factory({}, {}, {}, (value) => {
				result = value;
			});
			// Render/invalidate the actual registered component, then send actual keyboard input.
			expect(component.render(120).join("\n")).toContain("Agent types");
			component.invalidate();
			const selected = agentSelections.shift();
			if (selected) {
				const index = getAllTypes().indexOf(selected);
				expect(index).toBeGreaterThanOrEqual(0);
				for (let n = 0; n < index; n++) component.handleInput("\u001b[B");
				beforePick?.();
				beforePick = undefined;
				component.handleInput("\r");
			} else component.handleInput("\u001b");
			return result;
		}),
	};
	context = ctx({ ui, cwd: env.dir, isProjectTrusted: () => true });
	await startSession(boot.lifecycle, true, context);
});
afterEach(async () => {
	await boot.lifecycle.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, context);
	env.restore();
	vi.restoreAllMocks();
});

describe("agent file operations from /agents", () => {
	it("keeps an author-disabled package read-only and names its provider", async () => {
		await detail("off-package", "Back");
		expect(menuRows[1]).toEqual(["Eject (export as .md)", "Explain model", "Back"]);
		expect(context.ui.select).toHaveBeenCalledWith("off-package — index-fixture", menuRows[1]);
		expect(readFileSync(join(env.dir, "fixture-package", "agents", "off-package.md"), "utf8")).toContain(
			"enabled: false",
		);
	});
	it("disables a package with a local stub without touching installed bytes", async () => {
		const installed = join(env.dir, "fixture-package", "agents", "packaged.md");
		const before = readFileSync(installed, "utf8");
		await detail("packaged", "Disable", "Project");
		expect(readFileSync(path("packaged"), "utf8")).toBe("---\nenabled: false\n---\n");
		expect(readFileSync(installed, "utf8")).toBe(before);
		expect(getAgentConfig("packaged")?.enabled).toBe(false);
	});
	it.each([false, true])("confirms before overwriting an ejected package copy: %s", async (confirmed) => {
		const target = path("packaged");
		beforePick = () => writeFileSync(target, "External private edit.\n");
		confirmations.push(confirmed);
		await detail("packaged", "Eject (export as .md)", "Project");
		expect(context.ui.confirm).toHaveBeenCalledWith("Overwrite", `${target} already exists. Overwrite?`);
		expect(readFileSync(target, "utf8")).toBe(
			confirmed
				? '---\ndescription: "Original audit"\ntools: read\nprompt_mode: replace\n---\n\nAudit privately.\n'
				: "External private edit.\n",
		);
		if (!confirmed) expect(notify).not.toHaveBeenCalled();
	});
	it.each([undefined, "Back"])("cancels detail with %s without changing its file", async (action) => {
		await detail("auditor", action);
		expect(readFileSync(path(), "utf8")).toBe(original);
		expect(menuRows[1]).toEqual(["Edit", "Disable", "Delete", "Explain model", "Back"]);
		expect(notify).not.toHaveBeenCalled();
	});
	it.each([undefined, original])("does not rewrite a cancelled or unchanged editor", async (edited) => {
		edits.push(edited);
		await detail("auditor", "Edit");
		expect(readFileSync(path(), "utf8")).toBe(original);
		expect(notify).not.toHaveBeenCalled();
	});
	it("edits the loaded file and reloads its definition", async () => {
		const edited = original.replace("Original audit", "Revised audit");
		edits.push(edited);
		await detail("auditor", "Edit");
		expect(readFileSync(path(), "utf8")).toBe(edited);
		expect(getAgentConfig("auditor")?.description).toBe("Revised audit");
		expect(notify).toHaveBeenCalledWith(`Updated ${path()}`, "info");
	});
	it.each([false, true])("deletes only after confirmation %s", async (confirmed) => {
		confirmations.push(confirmed);
		await detail("auditor", "Delete");
		expect(existsSync(path())).toBe(!confirmed);
		expect(getAgentConfig("auditor") !== undefined).toBe(!confirmed);
		expect(context.ui.confirm).toHaveBeenCalledWith("Delete agent", expect.stringContaining(path()));
		if (confirmed) expect(notify).toHaveBeenCalledWith(`Deleted ${path()}`, "info");
		else expect(notify).not.toHaveBeenCalled();
	});
	it("shows the confirmed deletion result in the inspector", async () => {
		context.hasUI = true;
		confirmations.push(true);
		const reports: Array<{ title: string; body: string }> = [];
		vi.mocked(boot.pi.events.emit).mockImplementation((event: string, raw: unknown) => {
			if (event !== "pi-harness:inspector:v1:open") return;
			const request = raw as { title: string; body: string; claim: (handle: unknown) => void };
			reports.push(request);
			request.claim({ update() {}, close() {}, closed: Promise.resolve() });
		});
		await detail("auditor", "Delete");
		expect(context.ui.confirm).toHaveBeenCalled();
		expect(existsSync(path())).toBe(false);
		expect(reports).toEqual([expect.objectContaining({ title: "Agent deleted", body: `Deleted ${path()}` })]);
		expect(notify).not.toHaveBeenCalled();
	});

	it("disables and enables an existing definition without losing its body", async () => {
		await detail("auditor", "Disable");
		expect(readFileSync(path(), "utf8")).toBe(original.replace("---\n", "---\nenabled: false\n"));
		expect(getAgentConfig("auditor")?.enabled).toBe(false);
		await detail("auditor", "Enable");
		expect(menuRows).toContainEqual(["Enable", "Edit", "Delete", "Explain model", "Back"]);
		expect(readFileSync(path(), "utf8")).toBe(original);
		expect(getAgentConfig("auditor")?.enabled).not.toBe(false);
		expect(notify).toHaveBeenLastCalledWith(`Enabled auditor (${path()})`, "info");
	});
	it("reports a definition without frontmatter rather than claiming a disable", async () => {
		writeFileSync(path(), "Private body only.\n");
		await detail("auditor", "Disable");
		expect(readFileSync(path(), "utf8")).toBe("Private body only.\n");
		expect(notify).toHaveBeenCalledWith(`Cannot disable auditor: ${path()} has no frontmatter block.`, "error");
	});
	it("reports a file disabled by an external editor while its detail picker was open", async () => {
		const disabled = original.replace("---\n", "---\nenabled: false\n");
		beforeAction = () => writeFileSync(path(), disabled);
		await detail("auditor", "Disable");
		expect(readFileSync(path(), "utf8")).toBe(disabled);
		expect(notify).toHaveBeenCalledWith("auditor is already disabled.", "info");
	});
	it("does not claim to enable a noncanonical disabled flag it cannot remove", async () => {
		const content = original.replace("---\n", "---\nenabled: FALSE\n");
		writeFileSync(path(), content);
		await detail("auditor", "Enable");
		expect(readFileSync(path(), "utf8")).toBe(content);
		expect(notify).toHaveBeenCalledWith(`auditor is not disabled in ${path()}.`, "info");
	});
	it.each(["Project", "Personal"])("shadows a built-in in %s and removes only its stub on enable", async (scope) => {
		const target = scope === "Project" ? path("Plan") : join(process.env.PI_CODING_AGENT_DIR!, "agents", "Plan.md");
		await detail("Plan", "Disable", scope);
		expect(readFileSync(target, "utf8")).toBe("---\nenabled: false\n---\n");
		expect(getAgentConfig("Plan")?.enabled).toBe(false);
		await detail("Plan", "Enable");
		expect(existsSync(target)).toBe(false);
		expect(getAgentConfig("Plan")?.isDefault).toBe(true);
		expect(getAgentConfig("Plan")?.enabled).not.toBe(false);
		expect(notify).toHaveBeenLastCalledWith(`Enabled Plan (removed ${target})`, "info");
	});
	it("cancels a built-in disable before creating its stub", async () => {
		await detail("Plan", "Disable", undefined);
		expect(existsSync(path("Plan"))).toBe(false);
		expect(getAgentConfig("Plan")?.enabled).not.toBe(false);
		expect(notify).not.toHaveBeenCalled();
	});
	it.each(["Project", "Personal"])("ejects the built-in into %s and reloads an editable override", async (scope) => {
		const before = getAgentConfig("Plan")!;
		const target = scope === "Project" ? path("Plan") : join(process.env.PI_CODING_AGENT_DIR!, "agents", "Plan.md");
		await detail("Plan", "Eject (export as .md)", scope);
		expect(readFileSync(target, "utf8")).toContain(before.systemPrompt);
		expect(getAgentConfig("Plan")?.sourcePath).toBe(target);
		expect(getAgentConfig("Plan")?.description).toBe(before.description);
		expect(notify).toHaveBeenLastCalledWith(`Ejected Plan to ${target}`, "info");
	});
	it("cancels ejection before choosing a destination", async () => {
		await detail("Plan", "Eject (export as .md)", undefined);
		expect(existsSync(path("Plan"))).toBe(false);
		expect(notify).not.toHaveBeenCalled();
	});
	it.each([false, true])("resets an ejected built-in only after confirmation %s", async (confirmed) => {
		// An external editor may create the override while the type picker is open.
		// The selected registry entry is still the built-in until the command reloads.
		const ejected = original.replace("name: auditor", "name: Plan");
		beforePick = () => writeFileSync(path("Plan"), ejected);
		confirmations.push(confirmed);
		notify.mockClear();
		await detail("Plan", "Reset to default");
		expect(menuRows).toContainEqual(["Edit", "Disable", "Reset to default", "Delete", "Explain model", "Back"]);
		expect(existsSync(path("Plan"))).toBe(!confirmed);
		if (confirmed) {
			expect(getAgentConfig("Plan")?.sourcePath).toBeUndefined();
			expect(notify).toHaveBeenCalledWith("Restored default Plan", "info");
		} else {
			expect(readFileSync(path("Plan"), "utf8")).toBe(ejected);
			expect(notify).not.toHaveBeenCalled();
		}
	});
});

describe("menu edges", () => {
	it("warns when a child with extensions disabled would inherit a virtual model", async () => {
		writeFileSync(path(), original.replace("tools: read", "tools: read\nisolated: true"));
		const model = { provider: "router", id: "work", api: "pi-virtual" };
		notify.mockClear();
		await startSession(boot.lifecycle, true, { ...context, model });
		const warnings = configWarnings().split("\n");
		expect(notify).not.toHaveBeenCalledWith(expect.anything(), "warning");
		for (const name of ["Plan", "Explore", "auditor"])
			expect(warnings).toContainEqual(expect.stringContaining(`Model configuration for ${name}: virtual model`));
		expect(warnings.join("\n")).not.toContain("general-purpose");
	});

	it("checks structural policy only after canonical project trust, and never fails startup", async () => {
		writeFileSync(path(), original.replace("tools: read", "tools: read\nmodel: '@absent'"));
		setModelTiers({}, { onUnmapped: "error", onUnavailable: "error" });
		await startSession(boot.lifecycle, false, { ...context, isProjectTrusted: () => false });
		expect(configWarnings()).not.toContain("Model configuration for auditor");
		notify.mockClear();
		await startSession(boot.lifecycle, true, context);
		expect(configWarnings()).toContain("Model configuration for auditor: definition: @absent (error; no dispatch)");
		expect(getAgentConfig("auditor")?.model).toBe("@absent");
		await detail("auditor", "Explain model");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("error; no dispatch"), "info");
		expect(notify).not.toHaveBeenCalledWith(expect.stringContaining("fallback: inherit"), "info");
	});
	it("keeps the menu waiting until an inspector report closes", async () => {
		context.hasUI = true;
		let close!: () => void;
		const closed = new Promise<void>((resolve) => {
			close = resolve;
		});
		vi.mocked(boot.pi.events.emit).mockImplementation((event: string, raw: unknown) => {
			if (event !== "pi-harness:inspector:v1:open") return;
			const request = raw as { title: string; body: string; claim: (handle: unknown) => void };
			expect(request.title).toBe("Model explanation");
			expect(request.body).toContain("parent:");
			request.claim({ update() {}, close, closed });
		});
		let finished = false;
		const result = detail("auditor", "Explain model").then(() => {
			finished = true;
		});
		await vi.waitFor(() =>
			expect(boot.pi.events.emit).toHaveBeenCalledWith("pi-harness:inspector:v1:open", expect.anything()),
		);
		expect(finished).toBe(false);
		expect(notify).not.toHaveBeenCalled();
		close();
		await result;
		expect(finished).toBe(true);
	});

	it("explains the effective model from the existing detail menu without editing or spawning", async () => {
		await detail("auditor", "Explain model");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("parent: session default (inherited)"), "info");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Answering model: unknown"), "info");
		expect(readFileSync(path(), "utf8")).toBe(original);
		expect(context.ui.editor).not.toHaveBeenCalled();
		expect(boot.pi.events.emit).not.toHaveBeenCalledWith("router:rpc:admit", expect.anything());
	});
	it("ignores a choice the menu did not offer", async () => {
		selections.push("Not an option");
		await command();
		expect(notify).not.toHaveBeenCalled();
		expect(context.ui.select).toHaveBeenCalledTimes(1);
	});
	it("shows no source legend when every agent is a plain built-in", async () => {
		rmSync(path());
		writeFileSync(join(process.env.PI_CODING_AGENT_DIR!, "settings.json"), JSON.stringify({}));
		invalidatePackageCache();
		const titles: string[] = [];
		const custom = context.ui.custom;
		context.ui.custom = vi.fn(async (factory: Factory, ...rest: unknown[]) => {
			const component = factory({}, {}, {}, () => {});
			titles.push(component.render(120).join("\n"));
			return custom(factory, ...rest);
		});
		await detail("Plan", "Back");
		// Title, then the spacer: no empty legend line between them.
		expect(titles[0]!.split("\n")[1]).toBe("");
		expect(titles[0]).toContain("Agent types");
		expect(titles[0]).not.toMatch(/= project|= global|= package|= disabled/);
	});
	it.each(["Delete", "Edit"])(
		"does nothing on %s when the definition vanished while the type list was open",
		async (action) => {
			beforePick = () => rmSync(path());
			await detail("auditor", action);
			expect(context.ui.confirm).not.toHaveBeenCalled();
			expect(context.ui.editor).not.toHaveBeenCalled();
			expect(notify).not.toHaveBeenCalled();
		},
	);
	it("does nothing on Enable when the definition vanished before the enable ran", async () => {
		await detail("auditor", "Disable");
		notify.mockClear();
		beforeAction = () => rmSync(path());
		await detail("auditor", "Enable");
		expect(notify).not.toHaveBeenCalled();
	});
});

describe("manual creation through /agents", () => {
	it("leaves the model to inherit when a custom model is left blank", async () => {
		selections.push("Create new agent", "Project", "Manual configuration", "none", "custom...", "off");
		inputs.push("blankmodel", "No model named", "");
		edits.push("Body.");
		await command();
		expect(getAgentConfig("blankmodel")?.model).toBeUndefined();
		expect(readFileSync(path("blankmodel"), "utf8")).not.toContain("model:");
		expect(notify).toHaveBeenLastCalledWith(`Created ${path("blankmodel")}`, "info");
	});
	it.each([
		["all", "inherit (parent model)", "inherit", undefined, undefined],
		["none", "haiku", "high", [], "anthropic/claude-haiku-4-5"],
		[
			"read-only (read, bash, grep, find, ls)",
			"sonnet",
			"low",
			["read", "bash", "grep", "find", "ls"],
			"anthropic/claude-sonnet-4-6",
		],
		["custom...", "opus", "medium", ["read", "grep"], "anthropic/claude-opus-4-6"],
		["none", "custom...", "off", [], "fixture/model"],
	] as const)(
		"creates %s tools with %s model and %s thinking",
		async (tools, model, thinking, builtins, expectedModel) => {
			selections.push("Create new agent", "Project", "Manual configuration", tools, model, thinking);
			inputs.push("created", "Review: secrets #carefully");
			if (tools === "custom...") inputs.push("read, grep");
			if (model === "custom...") inputs.push("fixture/model");
			edits.push("Keep the private audit local.");
			await command();
			expect(readFileSync(path("created"), "utf8")).toContain("Keep the private audit local.");
			const config = getAgentConfig("created");
			expect(config?.description).toBe("Review: secrets #carefully");
			expect(config?.model).toBe(expectedModel);
			expect(config?.thinking).toBe(thinking === "inherit" ? undefined : thinking);
			if (tools === "all") expect(config?.builtinToolNames).toEqual(expect.arrayContaining(["read", "write", "bash"]));
			else expect(config?.builtinToolNames).toEqual(builtins);
			expect(notify).toHaveBeenLastCalledWith(`Created ${path("created")}`, "info");
		},
	);
	it.each([false, true])("overwrites a personal definition only on confirmation %s", async (confirmed) => {
		const target = join(process.env.PI_CODING_AGENT_DIR!, "agents", "created.md");
		mkdirSync(join(target, ".."), { recursive: true });
		writeFileSync(target, original);
		selections.push(
			"Create new agent",
			"Personal",
			"Manual configuration",
			"none",
			"inherit (parent model)",
			"inherit",
		);
		inputs.push("created", "New personal agent");
		edits.push("New body.");
		confirmations.push(confirmed);
		await command();
		expect(readFileSync(target, "utf8")).toBe(
			confirmed
				? '---\ndescription: "New personal agent"\ntools: none\nprompt_mode: replace\n---\n\nNew body.\n'
				: original,
		);
		if (!confirmed) expect(notify).not.toHaveBeenCalled();
	});
	it.each(["location", "method", "name", "description", "tools", "custom tools", "model", "thinking", "editor"])(
		"cancels at %s without writing an agent",
		async (stage) => {
			selections.push("Create new agent");
			if (stage !== "location") selections.push("Project");
			if (!["location", "method"].includes(stage)) selections.push("Manual configuration");
			if (!["location", "method", "name"].includes(stage)) inputs.push("created");
			if (!["location", "method", "name", "description"].includes(stage)) inputs.push("Description");
			if (["custom tools", "model", "thinking", "editor"].includes(stage))
				selections.push(stage === "custom tools" ? "custom..." : "none");
			if (["thinking", "editor"].includes(stage)) selections.push("inherit (parent model)");
			if (stage === "editor") selections.push("inherit");
			await command();
			expect(existsSync(path("created"))).toBe(false);
			expect(getAgentConfig("created")).toBeUndefined();
			expect(notify).not.toHaveBeenCalled();
			const stages = [
				"location",
				"method",
				"name",
				"description",
				"tools",
				"custom tools",
				"model",
				"thinking",
				"editor",
			];
			const reached = stages.indexOf(stage);
			expect(context.ui.input.mock.calls.map(([title]: [string]) => title)).toEqual([
				...(reached >= 2 ? ["Agent name (filename, no spaces)"] : []),
				...(reached >= 3 ? ["Description (one line)"] : []),
				...(stage === "custom tools" ? ["Tools (comma-separated)"] : []),
			]);
			for (const [title, threshold] of [
				["Creation method", 1],
				["Tools", 4],
				["Model", 6],
				["Thinking level", 7],
			] as const) {
				expect(context.ui.select.mock.calls.filter(([label]: [string]) => label === title)).toHaveLength(
					reached >= threshold ? 1 : 0,
				);
			}
			expect(context.ui.editor).toHaveBeenCalledTimes(stage === "editor" ? 1 : 0);
		},
	);
});
