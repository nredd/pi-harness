/** Direct renderer contracts complement the real-host lifecycle/width scenarios. */
import { homedir } from "node:os";
import { join } from "node:path";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { expect, it, vi } from "vitest";
import { createExpandedFooter, formatCwd } from "../src/index.ts";

type Factory = NonNullable<Parameters<ExtensionUIContext["setFooter"]>[0]>;

/**
 * Only fields read by the renderer are supplied; casts mark this isolated host boundary.
 * Settings start at `piHarness.footer: "full"`: the tests that predate the one-row default pin
 * every row, and the one-row tests clear it.
 */
async function mount(useDefaultClock = false, homeDir?: string, pinned?: { start: number; timeZone: string }) {
	const clock = new FakeClock(pinned?.start);
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	let factory: Factory | undefined;
	let focused: unknown;
	let idle = true;
	const off = vi.fn();
	const render = vi.fn();
	const emit = vi.fn();
	let quotaReply: ((data: unknown) => void) | undefined;
	let branchChanged = () => {};
	const usage = { input: 100, output: 20, cacheRead: 300, cacheWrite: 40, cost: { total: 0.125 } };
	const entries: unknown[] = [];
	const branch: unknown[] = [];
	const settings: { compaction?: { enabled: boolean }; piHarness?: unknown } = { piHarness: { footer: "full" } };
	const statuses = new Map([
		["z", "last\n\t status"],
		["a", " first  status "],
	]);
	const model = { id: "example", provider: "example-provider", reasoning: true, contextWindow: 128000 };
	const ctx = {
		mode: "tui",
		cwd: join(process.env.HOME || process.env.USERPROFILE || homedir(), "project"),
		model,
		thinkingLevel: "high",
		modelRegistry: {
			isUsingOAuth: () => false,
			find: (_provider: string, _id: string): object | undefined => undefined,
		},
		getContextUsage: () => undefined as { percent: number | null; contextWindow: number } | undefined,
		isIdle: () => idle,
		sessionManager: { getEntries: () => entries, getBranch: () => branch, getSessionName: () => "session" },
		ui: {
			getEditorComponent: () => undefined,
			setFooter: (value: Factory) => {
				factory = value;
			},
		},
	};
	const fire = (name: string) => handlers.get(name)?.({}, ctx as unknown as ExtensionContext);
	const pi = {
		getSettings: vi.fn(() => settings),
		appendEntry: (customType: string) => branch.push({ type: "custom", customType }),
		on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(name, handler),
		events: {
			on: (_channel: string, handler: (data: unknown) => void) => {
				quotaReply = handler;
				return off;
			},
			emit,
		},
	};
	await createExpandedFooter(useDefaultClock ? { homeDir } : { clock, homeDir, timeZone: pinned?.timeZone })(
		pi as unknown as ExtensionAPI,
	);
	await fire("session_start");
	if (!factory) throw new Error("Footer not mounted");
	const paint = vi.fn((_color: string, text: string) => text);
	const component = factory(
		{ requestRender: render, getFocusedComponent: () => focused } as unknown as Parameters<Factory>[0],
		{ fg: paint } as unknown as Parameters<Factory>[1],
		{
			onBranchChange: (callback: () => void) => {
				branchChanged = callback;
				return off;
			},
			getGitBranch: () => "feature",
			getAvailableProviderCount: () => 2,
			getExtensionStatuses: () => statuses,
		},
	);
	return {
		settings,
		statuses,
		fire,
		/** The empty stock prompt holds the focus, or a draft, a dialog or a running turn takes the hints away. */
		prompt(empty: boolean, running = false) {
			focused = empty ? Object.assign(Object.create(CustomEditor.prototype), { getText: () => "" }) : undefined;
			idle = !running;
		},
		getSettings: pi.getSettings,
		ctx,
		entries,
		branch,
		usage,
		component,
		paint,
		clock,
		off,
		render,
		emit,
		branchChanged,
		reply: () => quotaReply,
	};
}

it("default clock polls on cadence and disposal cancels native timers", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(Date.parse("2026-10-19T12:00:00Z"));
	let component: Awaited<ReturnType<typeof mount>>["component"] | undefined;
	try {
		const f = await mount(true);
		component = f.component;
		f.component.render(240);
		expect(vi.getTimerCount()).toBe(1); // Deferred poller start.
		expect(f.emit).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(f.emit).toHaveBeenCalledOnce();
		expect(f.emit).toHaveBeenLastCalledWith("router:rpc:usage", {
			requestId: expect.any(String),
			refresh: true,
			version: 2,
		});
		expect(vi.getTimerCount()).toBe(2); // Reply deadline and cadence.
		f.reply()?.({
			success: true,
			data: {
				snapshots: [
					{
						provider: "anthropic",
						status: "available",
						expiresAt: Date.now() + 5_000,
						windows: [{ name: "five_hour", scope: "provider", usedPercent: 24 }],
					},
				],
			},
		});
		expect(f.component.render(240)[2]).toContain("Anthropic 5h 76%");
		vi.advanceTimersByTime(5_000);
		expect(f.component.render(240)[2]).toContain("Anthropic (stale) 5h 76%");
		expect(vi.getTimerCount()).toBe(2); // Cadence and the end of the stale grace.
		vi.advanceTimersByTime(55_000);
		expect(vi.getTimerCount()).toBe(3); // A second unanswered request.
		expect(f.emit).toHaveBeenCalledTimes(2);
		f.component.dispose?.();
		expect(f.off).toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
		const renders = f.render.mock.calls.length;
		vi.advanceTimersByTime(120_000);
		expect(f.emit).toHaveBeenCalledTimes(2);
		expect(f.render).toHaveBeenCalledTimes(renders);
	} finally {
		component?.dispose?.();
		vi.useRealTimers();
	}
});

it("a narrow final viewport keeps a quota mark's scope and evidence together", async () => {
	const f = await mount();
	try {
		f.component.render(240);
		f.clock.advance(1);
		const until = f.clock.now() + 3_600_000;
		const marked = (provider: string, families?: string[]) => ({
			provider,
			display: { full: provider, compact: provider },
			marks: [{ until, evidence: "inferred", families }],
		});
		f.reply()?.({ success: true, data: { version: 2, snapshots: [], blocks: [], views: [marked("X")] } });
		for (const width of [27, 24, 19]) {
			const lines = f.component.render(width);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			expect(lines[2]).toBe("Left: X blocked inf");
		}
		// Below that, the row asserts nothing rather than a clipped half-claim.
		expect(f.component.render(18)[2]).toBe("Left: X");
		// A long label yields first; a model-scoped mark never shortens to a provider-wide claim.
		const label = "a-very-long-provider-label-that-fills-the-row";
		f.clock.advance(60_000);
		f.reply()?.({
			success: true,
			data: {
				version: 2,
				snapshots: [],
				blocks: [],
				views: [{ ...marked(label), display: { full: label, compact: label } }, marked("Y", ["gemini-4-carbon"])],
			},
		});
		expect(f.component.render(40).slice(2, 4)).toEqual([
			"Left: a-very-lon... provider blocked inf",
			"Y carbon blocked inf",
		]);
		expect(f.component.render(24).slice(2, 4)).toEqual(["Left: a-v... blocked inf", "Y carbon blocked inf"]);
		expect(f.component.render(19).slice(2, 4)).toEqual(["Left: a blocked inf", "Y model blocked inf"]);
	} finally {
		f.component.dispose?.();
	}
});

it("the final viewport keeps the hidden blocked count however narrow", async () => {
	const f = await mount();
	try {
		f.component.render(240);
		f.clock.advance(1);
		const until = f.clock.now() + 3_600_000;
		const views = ["A", "B", "C", "D", "E", "F"].map((provider) => ({
			provider,
			marks: [{ until, evidence: "observed" }],
		}));
		f.reply()?.({ success: true, data: { version: 2, snapshots: [], blocks: [], views } });
		for (const [width, pointer] of [
			[19, "+2 more (2 blocked)"],
			[18, "+2!"],
			[2, "!"],
		] as const) {
			const lines = f.component.render(width);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			expect(lines[6]).toBe(pointer);
		}
	} finally {
		f.component.dispose?.();
	}
});

it("the final viewport never clips a legacy-selection mark from its evidence", async () => {
	const f = await mount();
	try {
		f.component.render(240);
		f.clock.advance(1);
		const now = f.clock.now();
		const anthropic = {
			provider: "anthropic",
			display: {
				full: "Anthropic",
				compact: "Anth",
				footer: { show: [{ name: "five_hour" }, { name: "seven_day" }], placeholder: true },
			},
			snapshot: {
				provider: "anthropic",
				status: "available",
				expiresAt: now + 3_600_000,
				windows: [{ name: "seven_day", scope: "provider", usedPercent: 60 }],
			},
			marks: [{ until: now + 3_600_000, evidence: "inferred", families: ["claude-opus"] }],
		};
		f.reply()?.({ success: true, data: { version: 2, snapshots: [], blocks: [], views: [anthropic] } });
		for (let width = 1; width <= 60; width++) {
			const row = f.component.render(width)[2] ?? "";
			expect(visibleWidth(row)).toBeLessThanOrEqual(width);
			if (row.includes("blocked")) expect(row).toMatch(/blocked(->\S+)? inf/);
		}
		expect(f.component.render(36)[2]).toBe("Left: Anth claude-opus blocked inf");
	} finally {
		f.component.dispose?.();
	}
});

it("totals include every live usage entry type, not custom messages", async () => {
	const f = await mount();
	try {
		f.entries.push(
			{ type: "usage", usage: f.usage },
			{ type: "message", message: { role: "assistant", usage: f.usage } },
			{ type: "message", message: { role: "toolResult", usage: f.usage } },
			{ type: "compaction", usage: f.usage },
			{ type: "branch_summary", usage: f.usage },
			{ type: "custom_message", message: { role: "assistant", usage: f.usage } },
			{ type: "message", message: { role: "toolResult" } },
		);
		expect(f.component.render(240)[1]).toContain("in 500 out 100 read 1.5k write 200 cost $0.625 ctx ?/128k (auto)");
	} finally {
		f.component.dispose?.();
	}
});

it.each([
	[999, "999"],
	[1000, "1.0k"],
	[9999, "10.0k"],
	[10000, "10k"],
	[999999, "1000k"],
	[1000000, "1.0M"],
	[9999999, "10.0M"],
	[10000000, "10M"],
] as const)("token formatting boundary %s", async (input, formatted) => {
	const f = await mount();
	try {
		f.entries.push({ type: "usage", usage: { ...f.usage, input } });
		expect(f.component.render(240)[1]).toContain(`in ${formatted} out`);
	} finally {
		f.component.dispose?.();
	}
});

it.each([
	[{ total: 0, unpriced: true }, false, "unknown"],
	[{ total: 0, unpriced: true }, true, "$0.000 + 1 unpriced"],
	[{ total: 1.25, unpriced: true }, false, "$1.250 + 1 unpriced"],
	[{ total: 0, unpriced: true, unpricedCalls: 3, pricedCalls: 1 }, false, "$0.000 + 3 unpriced"],
	[{ total: 0, unpriced: true, unpricedCalls: 2, pricedCalls: 0 }, false, "unknown"],
] as const)("renders unpriced subtotal %j with free=%s", async (cost, free, label) => {
	const f = await mount();
	try {
		f.entries.push({ type: "usage", usage: { ...f.usage, cost } });
		// A pre-stream failure contributes neither priced nor unpriced requests.
		f.entries.push({ type: "usage", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } });
		if (free)
			f.entries.push({ type: "message", message: { role: "toolResult", usage: { ...f.usage, cost: { total: 0 } } } });
		expect(f.component.render(300)[1]).toContain(`cost ${label}`);
		f.ctx.modelRegistry.isUsingOAuth = () => true;
		expect(f.component.render(300)[1]).toContain(`cost ${label} (sub)`);
	} finally {
		f.component.dispose?.();
	}
});

it("uses the injected home when formatting the cwd", async () => {
	const f = await mount(false, "/isolated/home");
	try {
		f.ctx.cwd = "/isolated/home/project";
		expect(f.component.render(240)[0]).toMatch(/^~\/project \(feature\) • session {2,}first status last status$/);
	} finally {
		f.component.dispose?.();
	}
});

it("uses USERPROFILE then the OS home when HOME is empty", () => {
	expect(formatCwd("/private/fixture/project", undefined, { HOME: "", USERPROFILE: "/private/fixture" })).toBe(
		"~/project",
	);
	expect(formatCwd(join(homedir(), "project"), undefined, { HOME: "", USERPROFILE: "" })).toBe("~/project");
	// An explicit empty home disables `~` even when the cwd sits under the environment home.
	expect(formatCwd("/private/fixture/project", "", { HOME: "/private/fixture" })).toBe("/private/fixture/project");
});

it("abbreviates the home directory itself to a bare tilde", () => {
	expect(formatCwd("/private/fixture", "/private/fixture")).toBe("~");
	expect(formatCwd("/private/fixture/", "/private/fixture")).toBe("~");
});

it("keeps a cwd outside the home, including a sibling that shares its prefix, unabbreviated", () => {
	// Pinned explicitly: scenario cwds under `os.tmpdir()` may or may not sit inside the real home.
	expect(formatCwd("/private/elsewhere/project", "/private/fixture")).toBe("/private/elsewhere/project");
	expect(formatCwd("/private/fixture-sibling/project", "/private/fixture")).toBe("/private/fixture-sibling/project");
});

it("aligns short statuses with the project and gives them a separate row when crowded", async () => {
	const f = await mount();
	try {
		const rows = f.component.render(240);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatch(/^~.project \(feature\) • session {2,}first status last status$/);
		expect(visibleWidth(rows[0]!)).toBe(240);
		const narrow = f.component.render(36);
		expect(narrow[0]).toBe("~/project (feature) • session");
		expect(narrow[2]).toBe("first status last status");
		f.ctx.cwd = join("long-directory", "example");
		expect(f.component.render(54)[0]).toMatch(/^example \(feature\) • session {2,}first status last status$/);
		expect(f.component.render(54)).toHaveLength(2);
		f.ctx.cwd = "/";
		const root = f.component.render(10)[0]!;
		expect(visibleWidth(root)).toBe(10);
		expect(stripTerminalSequences(root)).toBe("/ • sessi…");
		f.branchChanged();
		expect(f.render).toHaveBeenCalledOnce();
	} finally {
		f.component.dispose?.();
	}
	expect(f.off).toHaveBeenCalled();
	expect(f.clock.pending).toBe(0);
});

it("uses the current auto-compaction setting on each repaint", async () => {
	const f = await mount();
	try {
		expect(f.component.render(140)[1]).toContain("(auto)");
		f.settings.compaction = { enabled: false };
		expect(f.component.render(140)[1]).not.toContain("(auto)");
		f.settings.compaction.enabled = true;
		expect(f.component.render(140)[1]).toContain("(auto)");
	} finally {
		f.component.dispose?.();
	}
});

it("retires a replaced footer without hiding other settings failures", async () => {
	const f = await mount();
	try {
		f.getSettings.mockImplementationOnce(() => {
			throw new Error("This extension ctx is stale after session replacement or reload.");
		});
		expect(f.component.render(140)).toEqual([]);
		f.getSettings.mockImplementationOnce(() => {
			throw new Error("settings unavailable");
		});
		expect(() => f.component.render(140)).toThrow("settings unavailable");
	} finally {
		f.component.dispose?.();
	}
});

it("keeps context and the route outcome together before optional counters across resizes", async () => {
	const f = await mount();
	try {
		f.ctx.cwd = join(f.ctx.cwd, "workspace-".repeat(10), "example");
		f.ctx.getContextUsage = () => ({ percent: 95.5, contextWindow: 128000 });
		Object.assign(f.ctx.model, { api: "pi-virtual", provider: "router", id: "deep" });
		f.entries.push({ type: "usage", usage: f.usage });
		f.branch.push(
			{ type: "custom", customType: "preset:footer-request" },
			{
				type: "message",
				message: {
					role: "assistant",
					api: "fixture",
					provider: "example-provider",
					model: "example-model",
					thinkingLevel: "low",
					stopReason: "aborted",
					usage: f.usage,
				},
			},
		);
		for (let width = 1; width <= 180; width++) {
			const rows = f.component.render(width);
			for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
			const line = rows[1]!;
			if (width >= 54) {
				expect(rows[0]).toContain("example (feature) • session");
				expect(line).toContain("95.5%/128k");
				expect(line).toMatch(/deep .*example-model.*\(aborted\)$/);
			}
			if (width >= 26) expect(line).toContain("(aborted)");
			expect(line).not.toMatch(/\([^)]*$|[•→]$|->$|\d+\.$/);
		}
		expect(f.component.render(180)[1]).toContain("deep • high -> (example-provider) example-model • low (aborted)");
		expect(f.component.render(54)[1]).toContain("deep -> example-model (aborted)");
		// Optional counters go first, one at a time. The route is shortened only after that.
		const plain = (width: number) => stripTerminalSequences(f.component.render(width)[1]!).replace(/ {2,}/, " | ");
		expect([116, 100, 92, 88, 80, 54].map(plain)).toEqual([
			"↑100 ↓20 R300 W40 CH68.2% $0.125 95.5%/128k (auto) | deep • high -> (example-provider) example-model • low (aborted)",
			"CH68.2% $0.125 95.5%/128k (auto) | deep • high -> (example-provider) example-model • low (aborted)",
			"$0.125 95.5%/128k (auto) | deep • high -> (example-provider) example-model • low (aborted)",
			"95.5%/128k (auto) | deep • high -> (example-provider) example-model • low (aborted)",
			"95.5%/128k (auto) | deep -> example-model (aborted)",
			"95.5%/128k (auto) | deep -> example-model (aborted)",
		]);
		// Context and the outcome stay together down to their exact fit, with no model left.
		expect([29, 28, 27].map(plain)).toEqual([
			"95.5%/128k (auto) | (aborted)",
			"95.5%/128k (auto) | (aborted)",
			"(aborted)",
		]);
		// A long dispatched model keeps a prefix before it is dropped.
		const last = f.branch.at(-1) as { message: { model: string } };
		last.message.model = "example-model-with-a-very-long-identifier";
		expect([54, 40, 32].map(plain)).toEqual([
			"95.5%/128k (auto) | deep -> example-model-wi… (aborted)",
			"95.5%/128k (auto) | deep -> ex… (aborted)",
			"95.5%/128k (auto) | de… (aborted)",
		]);
		last.message.model = "example-model";
		// A long project name leaves room for the session.
		const cwd = f.ctx.cwd;
		f.ctx.cwd = join(cwd, "p".repeat(56));
		expect([54, 20].map((width) => stripTerminalSequences(f.component.render(width)[0]!))).toEqual([
			`${"p".repeat(43)}… • session`,
			`${"p".repeat(9)}… • session`,
		]);
		f.ctx.cwd = cwd;
		// Like Pi's Theme.fg, a nested warning resets the foreground to the terminal default.
		const dim = "\x1b[38;5;8m";
		const reset = "\x1b[39m";
		f.paint.mockImplementation((color, text) => `${color === "dim" ? dim : "\x1b[31m"}${text}${reset}`);
		for (const percent of [71, 95.5]) {
			f.ctx.getContextUsage = () => ({ percent, contextWindow: 128000 });
			for (const width of [180, 80, 54, 32, 26]) {
				const line = f.component.render(width)[1]!;
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				const outcome = line.indexOf("(aborted)");
				expect(outcome).toBeGreaterThan(0);
				const prefix = line.slice(0, outcome);
				expect(prefix.lastIndexOf(dim)).toBeGreaterThan(prefix.lastIndexOf(reset));
				expect(prefix.lastIndexOf(dim)).toBeGreaterThan(prefix.lastIndexOf("\x1b[0m"));
			}
		}
		// A clipped branch or project keeps the session name inside the dim paint.
		for (const width of [26, 10]) {
			const location = f.component.render(width)[0]!;
			expect(location).toContain("…");
			expect(location).not.toContain("\x1b[0m");
			expect(location.indexOf(reset)).toBe(location.length - reset.length);
		}
	} finally {
		f.component.dispose?.();
	}
});

it.each([
	[70, undefined],
	[70.1, "warning"],
	[90, "warning"],
	[90.1, "error"],
] as const)("context threshold %s has expected styling", async (percent, color) => {
	const f = await mount();
	try {
		f.ctx.getContextUsage = () => ({ percent, contextWindow: 1000000 });
		expect(f.component.render(240)[1]).toContain(`ctx ${percent.toFixed(1)}%/1.0M (auto)`);
		const warnings = f.paint.mock.calls.filter(([key]) => key === "warning" || key === "error");
		expect(warnings.map(([key]) => key)).toEqual(color ? [color, color] : []);
	} finally {
		f.component.dispose?.();
	}
});

it.each(["kimi-coding", "oauth", "api-key"])("subscription cost detection: %s", async (provider) => {
	const f = await mount();
	try {
		f.ctx.model.provider = provider;
		f.ctx.modelRegistry.isUsingOAuth = () => provider === "oauth";
		const stats = f.component.render(240)[1];
		if (provider === "api-key") expect(stats).not.toContain("cost ");
		else expect(stats).toContain("cost $0.000 (sub)");
	} finally {
		f.component.dispose?.();
	}
});

it("model thinking and provider labels adapt without overflow", async () => {
	const f = await mount();
	try {
		expect(f.component.render(240)[1]).toContain("(example-provider) example • high");
		f.ctx.thinkingLevel = "off";
		expect(f.component.render(240)[1]).toContain("example • thinking off");
		f.ctx.model.reasoning = false;
		expect(f.component.render(240)[1]).not.toContain("thinking");
		for (const width of [1, 10, 25, 60, 120, 240]) {
			for (const line of f.component.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	} finally {
		f.component.dispose?.();
	}
});

it("renders a session with no model as no-model, zero window, no subscription cost", async () => {
	const f = await mount();
	try {
		(f.ctx as { model?: unknown }).model = undefined;
		const stats = f.component.render(240)[1];
		expect(stats).toContain("ctx ?/0 (auto)");
		expect(stats).toContain("no-model");
		expect(stats).not.toContain("(sub)");
		expect(stats).not.toContain("thinking");
	} finally {
		f.component.dispose?.();
	}
});

it("renders a virtual selection with no branch history as unresolved, never an invented model", async () => {
	const f = await mount();
	try {
		Object.assign(f.ctx.model, { api: "pi-virtual", provider: "router", id: "deep" });
		expect(f.component.render(240)[1]).toContain("deep • high (unresolved)");
		expect(f.component.render(240)[1]).not.toContain("->");
	} finally {
		f.component.dispose?.();
	}
});

it("does not guess selection ownership for unmarked historical assistant responses", async () => {
	const f = await mount();
	try {
		Object.assign(f.ctx.model, { api: "pi-virtual", provider: "router", id: "deep" });
		f.branch.push({
			type: "message",
			message: {
				role: "assistant",
				api: "fixture",
				provider: "faux",
				model: "alpha",
				thinkingLevel: "low",
				usage: f.usage,
				stopReason: "stop",
			},
		});
		expect(f.component.render(240)[1]).toContain("deep • high (unresolved)");
		expect(f.component.render(240)[1]).not.toContain("alpha");
	} finally {
		f.component.dispose?.();
	}
});

it("reads an unset thinking level on a reasoning model as thinking off", async () => {
	const f = await mount();
	try {
		(f.ctx as { thinkingLevel?: string }).thinkingLevel = undefined;
		expect(f.component.render(240)[1]).toContain("example • thinking off");
	} finally {
		f.component.dispose?.();
	}
});

const PINNED = { start: Date.parse("2026-12-19T12:00:00Z"), timeZone: "UTC" };
const DAY_MS = 86_400_000;

/** A routed session in `~/project` with usage history, no statuses and a draft in the prompt. */
async function session() {
	const f = await mount(false, "/isolated/home", PINNED);
	f.ctx.cwd = "/isolated/home/project";
	f.ctx.sessionManager.getSessionName = () => "Session name";
	f.ctx.thinkingLevel = "medium";
	f.ctx.getContextUsage = () => ({ percent: 7.1, contextWindow: 1_000_000 });
	Object.assign(f.ctx.model, { api: "pi-virtual", provider: "router", id: "default" });
	f.statuses.clear();
	f.settings.piHarness = undefined;
	f.entries.push({ type: "usage", usage: f.usage });
	f.branch.push(
		{ type: "custom", customType: "preset:footer-request" },
		{
			type: "message",
			message: {
				role: "assistant",
				api: "fixture",
				provider: "provider-a",
				model: "model-a",
				thinkingLevel: "medium",
				stopReason: "stop",
				usage: f.usage,
			},
		},
	);
	return f;
}

/**
 * Every row at 140, 100, 80, 54 and 30 columns, by default and under `piHarness.footer: "full"`,
 * one `setting width |row|` line each. Each width in between stays bounded and ends no row on a
 * dangling fragment.
 */
function frames(f: Awaited<ReturnType<typeof mount>>) {
	const at = (label: string, piHarness: unknown) => {
		f.settings.piHarness = piHarness;
		for (let width = 1; width <= 180; width++) {
			for (const row of f.component.render(width)) {
				expect(visibleWidth(row)).toBeLessThanOrEqual(width);
				expect(stripTerminalSequences(row)).not.toMatch(/\([^)]*$|[•→·]$|->$|\d+\.$/);
			}
		}
		return [140, 100, 80, 54, 30].flatMap((width) =>
			f.component.render(width).map((row) => `${label} ${width} |${stripTerminalSequences(row)}|`),
		);
	};
	// The default is read last, so the fixture stays on it.
	const full = at("full", { footer: "full" });
	return `\n${[...at("unset", undefined), ...full].join("\n")}\n`;
}

/** A v2 router view of one synthetic provider with a weekly window; `used` absent means no reading. */
function view(provider: "A" | "B", now: number, used?: number, status = "available") {
	return {
		provider: `provider-${provider.toLowerCase()}`,
		display: { full: `Provider${provider}`, compact: provider },
		snapshot: {
			status,
			expiresAt: now + 3_600_000,
			windows:
				used === undefined
					? []
					: [
							{
								name: "weekly",
								scope: "provider",
								usedPercent: used,
								durationMs: 7 * DAY_MS,
								spanSource: "reported",
								resetAt: now + (provider === "A" ? 6 : 2) * DAY_MS,
							},
						],
		},
	};
}

it("keeps one row at the empty prompt and while drafting, and stacks only when crowded", async () => {
	const f = await session();
	try {
		f.prompt(true);
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                 / commands · @ files  7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
unset 100 |~/project (feature) • Session name        / commands · @ files  7.1%/1.0M (auto)  default -> model-a|
unset 80 |~/project (feature) • Session name          7.1%/1.0M (auto)  default -> model-a|
unset 54 |~/project (feature) • Session name          / commands|
unset 54 |7.1%/1.0M (auto)                    default -> model-a|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)       default|
full 140 |~/project (feature) • Session name                                                                                      / commands · @ files|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)                 default • medium -> (provider-a) model-a • medium|
full 100 |~/project (feature) • Session name                                              / commands · @ files|
full 100 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
full 80 |~/project (feature) • Session name                          / commands · @ files|
full 80 |$0.125 7.1%/1.0M (auto)        default • medium -> (provider-a) model-a • medium|
full 54 |~/project (feature) • Session name          / commands|
full 54 |7.1%/1.0M (auto)                    default -> model-a|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)       default|
`);
		// A draft takes the hints and moves nothing else.
		f.prompt(false);
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                                       7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
unset 100 |~/project (feature) • Session name                              7.1%/1.0M (auto)  default -> model-a|
unset 80 |~/project (feature) • Session name          7.1%/1.0M (auto)  default -> model-a|
unset 54 |~/project (feature) • Session name|
unset 54 |7.1%/1.0M (auto)                    default -> model-a|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)       default|
full 140 |~/project (feature) • Session name|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)                 default • medium -> (provider-a) model-a • medium|
full 100 |~/project (feature) • Session name|
full 100 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
full 80 |~/project (feature) • Session name|
full 80 |$0.125 7.1%/1.0M (auto)        default • medium -> (provider-a) model-a • medium|
full 54 |~/project (feature) • Session name|
full 54 |7.1%/1.0M (auto)                    default -> model-a|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)       default|
`);
	} finally {
		f.component.dispose?.();
	}
});

it("shows a running turn, plan and checklist statuses beside context and the route", async () => {
	const f = await session();
	try {
		await f.fire("turn_start");
		f.prompt(true, true);
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                                                              7.1%/1.0M (auto)  default • medium (routing)|
unset 100 |~/project (feature) • Session name                      7.1%/1.0M (auto)  default • medium (routing)|
unset 80 |~/project (feature) • Session name  7.1%/1.0M (auto)  default • medium (routing)|
unset 54 |~/project (feature) • Session name|
unset 54 |7.1%/1.0M (auto)            default • medium (routing)|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)  d… (routing)|
full 140 |~/project (feature) • Session name|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)                                        default • medium (routing)|
full 100 |~/project (feature) • Session name|
full 100 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)                         default • medium (routing)|
full 80 |~/project (feature) • Session name|
full 80 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)     default • medium (routing)|
full 54 |~/project (feature) • Session name|
full 54 |$0.125 7.1%/1.0M (auto)     default • medium (routing)|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)  d… (routing)|
`);
		f.branch.push(f.branch[1]);
		await f.fire("agent_end");
		f.prompt(true);
		f.statuses.set("plan", "plan active");
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name    / commands · @ files  plan active  7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
unset 100 |~/project (feature) • Session name     / commands  plan active  7.1%/1.0M (auto)  default -> model-a|
unset 80 |~/project (feature) • Session name             / commands · @ files  plan active|
unset 80 |7.1%/1.0M (auto)               default • medium -> (provider-a) model-a • medium|
unset 54 |~/project (feature) • Session name         plan active|
unset 54 |7.1%/1.0M (auto)                    default -> model-a|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)       default|
unset 30 |plan active|
full 140 |~/project (feature) • Session name                                                                         / commands · @ files  plan active|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)                 default • medium -> (provider-a) model-a • medium|
full 100 |~/project (feature) • Session name                                 / commands · @ files  plan active|
full 100 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
full 80 |~/project (feature) • Session name             / commands · @ files  plan active|
full 80 |$0.125 7.1%/1.0M (auto)        default • medium -> (provider-a) model-a • medium|
full 54 |~/project (feature) • Session name         plan active|
full 54 |7.1%/1.0M (auto)                    default -> model-a|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)       default|
full 30 |plan active|
`);
		f.statuses.clear();
		f.statuses.set("checklist", "✓ 3/3 ctrl+shift+a");
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name       / commands  ✓ 3/3 ctrl+shift+a  7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
unset 100 |~/project (feature) • Session name          ✓ 3/3 ctrl+shift+a  7.1%/1.0M (auto)  default -> model-a|
unset 80 |~/project (feature) • Session name      / commands · @ files  ✓ 3/3 ctrl+shift+a|
unset 80 |7.1%/1.0M (auto)               default • medium -> (provider-a) model-a • medium|
unset 54 |~/project (feature) • Session name  ✓ 3/3 ctrl+shift+a|
unset 54 |7.1%/1.0M (auto)                    default -> model-a|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)       default|
unset 30 |✓ 3/3 ctrl+shift+a|
full 140 |~/project (feature) • Session name                                                                  / commands · @ files  ✓ 3/3 ctrl+shift+a|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)                 default • medium -> (provider-a) model-a • medium|
full 100 |~/project (feature) • Session name                          / commands · @ files  ✓ 3/3 ctrl+shift+a|
full 100 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
full 80 |~/project (feature) • Session name      / commands · @ files  ✓ 3/3 ctrl+shift+a|
full 80 |$0.125 7.1%/1.0M (auto)        default • medium -> (provider-a) model-a • medium|
full 54 |~/project (feature) • Session name  ✓ 3/3 ctrl+shift+a|
full 54 |7.1%/1.0M (auto)                    default -> model-a|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)       default|
full 30 |✓ 3/3 ctrl+shift+a|
`);
	} finally {
		f.component.dispose?.();
	}
});

it("names an unrouted model with its provider and keeps a failed route's outcome", async () => {
	const f = await session();
	try {
		Object.assign(f.ctx.model, { api: "fixture", provider: "provider-a", id: "model-a" });
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                                                           7.1%/1.0M (auto)  (provider-a) model-a • medium|
unset 100 |~/project (feature) • Session name                   7.1%/1.0M (auto)  (provider-a) model-a • medium|
unset 80 |~/project (feature) • Session name            7.1%/1.0M (auto)  model-a • medium|
unset 54 |~/project (feature) • Session name|
unset 54 |7.1%/1.0M (auto)         (provider-a) model-a • medium|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)       model-a|
full 140 |~/project (feature) • Session name|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)                                     (provider-a) model-a • medium|
full 100 |~/project (feature) • Session name|
full 100 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)          model-a • medium|
full 80 |~/project (feature) • Session name|
full 80 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)  (provider-a) model-a • medium|
full 54 |~/project (feature) • Session name|
full 54 |W40 CH68.2% $0.125 7.1%/1.0M (auto)   model-a • medium|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)       model-a|
`);
		Object.assign(f.ctx.model, { api: "pi-virtual", provider: "router", id: "default" });
		(f.branch.at(-1) as { message: { stopReason: string } }).message.stopReason = "error";
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                               7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium (error)|
unset 100 |~/project (feature) • Session name                      7.1%/1.0M (auto)  default -> model-a (error)|
unset 80 |~/project (feature) • Session name  7.1%/1.0M (auto)  default -> model-a (error)|
unset 54 |~/project (feature) • Session name|
unset 54 |7.1%/1.0M (auto)            default -> model-a (error)|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)  def… (error)|
full 140 |~/project (feature) • Session name|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)         default • medium -> (provider-a) model-a • medium (error)|
full 100 |~/project (feature) • Session name|
full 100 |R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)   default • medium -> (provider-a) model-a • medium (error)|
full 80 |~/project (feature) • Session name|
full 80 |7.1%/1.0M (auto)       default • medium -> (provider-a) model-a • medium (error)|
full 54 |~/project (feature) • Session name|
full 54 |7.1%/1.0M (auto)            default -> model-a (error)|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)  def… (error)|
`);
		f.branch.length = 0;
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                                                           7.1%/1.0M (auto)  default • medium (unresolved)|
unset 100 |~/project (feature) • Session name                   7.1%/1.0M (auto)  default • medium (unresolved)|
unset 80 |~/project (feature) • Session name        7.1%/1.0M (auto)  default (unresolved)|
unset 54 |~/project (feature) • Session name|
unset 54 |7.1%/1.0M (auto)         default • medium (unresolved)|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)  (unresolved)|
full 140 |~/project (feature) • Session name|
full 140 |in 100 out 20 read 300 write 40 cost $0.125 ctx 7.1%/1.0M (auto)                                               default • medium (unresolved)|
full 100 |~/project (feature) • Session name|
full 100 |in 100 out 20 read 300 write 40 cost $0.125 ctx 7.1%/1.0M (auto)       default • medium (unresolved)|
full 80 |~/project (feature) • Session name|
full 80 |↑100 ↓20 R300 W40 $0.125 7.1%/1.0M (auto)          default • medium (unresolved)|
full 54 |~/project (feature) • Session name|
full 54 |$0.125 7.1%/1.0M (auto)  default • medium (unresolved)|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)  (unresolved)|
`);
	} finally {
		f.component.dispose?.();
	}
});

it("brings the quota row back only while a quota needs attention", async () => {
	const f = await session();
	try {
		f.component.render(140);
		f.clock.advance(1);
		const answer = (...views: unknown[]) =>
			f.reply()?.({ success: true, data: { version: 2, snapshots: [], blocks: [], views } });
		const next = () => {
			f.clock.advance(60_000);
			return f.clock.now();
		};
		let now = f.clock.now();
		// A failed snapshot with nothing cached.
		answer(view("A", now, 12), view("B", now, undefined, "error"));
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                                       7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
unset 140 |Quota left: ProviderA weekly 88% (resets Dec 25 12:00) | ProviderB quota error|
unset 100 |~/project (feature) • Session name                              7.1%/1.0M (auto)  default -> model-a|
unset 100 |Quota left: ProviderA weekly 88% (resets Dec 25 12:00) | ProviderB quota error|
unset 80 |~/project (feature) • Session name          7.1%/1.0M (auto)  default -> model-a|
unset 80 |Quota left: ProviderA weekly 88% (resets Dec 25 12:00) | ProviderB quota error|
unset 54 |~/project (feature) • Session name|
unset 54 |7.1%/1.0M (auto)                    default -> model-a|
unset 54 |Left: A 7d 88% @Dec 25 12:00 | B quota error|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)       default|
unset 30 |Left: A 7d 88% @Dec 25 12:00|
unset 30 |B quota error|
full 140 |~/project (feature) • Session name|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)                 default • medium -> (provider-a) model-a • medium|
full 140 |Quota left: ProviderA weekly 88% (resets Dec 25 12:00) | ProviderB quota error|
full 100 |~/project (feature) • Session name|
full 100 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
full 100 |Quota left: ProviderA weekly 88% (resets Dec 25 12:00) | ProviderB quota error|
full 80 |~/project (feature) • Session name|
full 80 |$0.125 7.1%/1.0M (auto)        default • medium -> (provider-a) model-a • medium|
full 80 |Quota left: ProviderA weekly 88% (resets Dec 25 12:00) | ProviderB quota error|
full 54 |~/project (feature) • Session name|
full 54 |7.1%/1.0M (auto)                    default -> model-a|
full 54 |Left: A 7d 88% @Dec 25 12:00 | B quota error|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)       default|
full 30 |Left: A 7d 88% @Dec 25 12:00|
full 30 |B quota error|
`);
		// Healthy: 21% left is above the warning threshold.
		now = next();
		answer(view("A", now, 12), view("B", now, 79));
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                                       7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
unset 100 |~/project (feature) • Session name                              7.1%/1.0M (auto)  default -> model-a|
unset 80 |~/project (feature) • Session name          7.1%/1.0M (auto)  default -> model-a|
unset 54 |~/project (feature) • Session name|
unset 54 |7.1%/1.0M (auto)                    default -> model-a|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)       default|
full 140 |~/project (feature) • Session name|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)                 default • medium -> (provider-a) model-a • medium|
full 140 |Quota left: ProviderA weekly 88% (resets Dec 25 12:01) | ProviderB weekly 21% (resets Dec 21 12:01)|
full 100 |~/project (feature) • Session name|
full 100 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
full 100 |Quota left: ProviderA weekly 88% (resets Dec 25 12:01) | ProviderB weekly 21% (resets Dec 21 12:01)|
full 80 |~/project (feature) • Session name|
full 80 |$0.125 7.1%/1.0M (auto)        default • medium -> (provider-a) model-a • medium|
full 80 |Left: A 7d 88% @Dec 25 12:01 | B 7d 21% @Dec 21 12:01|
full 54 |~/project (feature) • Session name|
full 54 |7.1%/1.0M (auto)                    default -> model-a|
full 54 |Left: A 7d 88% @Dec 25 12:01 | B 7d 21% @Dec 21 12:01|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)       default|
full 30 |Left: A 7d 88% @Dec 25 12:01|
full 30 |B 7d 21% @Dec 21 12:01|
`);
		// Low: exactly the warning threshold.
		now = next();
		answer(view("A", now, 12), view("B", now, 80));
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                                       7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
unset 140 |Quota left: ProviderA weekly 88% (resets Dec 25 12:02) | ProviderB weekly 20% (resets Dec 21 12:02)|
unset 100 |~/project (feature) • Session name                              7.1%/1.0M (auto)  default -> model-a|
unset 100 |Quota left: ProviderA weekly 88% (resets Dec 25 12:02) | ProviderB weekly 20% (resets Dec 21 12:02)|
unset 80 |~/project (feature) • Session name          7.1%/1.0M (auto)  default -> model-a|
unset 80 |Left: A 7d 88% @Dec 25 12:02 | B 7d 20% @Dec 21 12:02|
unset 54 |~/project (feature) • Session name|
unset 54 |7.1%/1.0M (auto)                    default -> model-a|
unset 54 |Left: A 7d 88% @Dec 25 12:02 | B 7d 20% @Dec 21 12:02|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)       default|
unset 30 |Left: A 7d 88% @Dec 25 12:02|
unset 30 |B 7d 20% @Dec 21 12:02|
full 140 |~/project (feature) • Session name|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)                 default • medium -> (provider-a) model-a • medium|
full 140 |Quota left: ProviderA weekly 88% (resets Dec 25 12:02) | ProviderB weekly 20% (resets Dec 21 12:02)|
full 100 |~/project (feature) • Session name|
full 100 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
full 100 |Quota left: ProviderA weekly 88% (resets Dec 25 12:02) | ProviderB weekly 20% (resets Dec 21 12:02)|
full 80 |~/project (feature) • Session name|
full 80 |$0.125 7.1%/1.0M (auto)        default • medium -> (provider-a) model-a • medium|
full 80 |Left: A 7d 88% @Dec 25 12:02 | B 7d 20% @Dec 21 12:02|
full 54 |~/project (feature) • Session name|
full 54 |7.1%/1.0M (auto)                    default -> model-a|
full 54 |Left: A 7d 88% @Dec 25 12:02 | B 7d 20% @Dec 21 12:02|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)       default|
full 30 |Left: A 7d 88% @Dec 25 12:02|
full 30 |B 7d 20% @Dec 21 12:02|
`);
		// Exhausted.
		now = next();
		answer(view("A", now, 12), view("B", now, 100));
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                                       7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
unset 140 |Quota left: ProviderA weekly 88% (resets Dec 25 12:03) | ProviderB weekly 0% (resets Dec 21 12:03)|
unset 100 |~/project (feature) • Session name                              7.1%/1.0M (auto)  default -> model-a|
unset 100 |Quota left: ProviderA weekly 88% (resets Dec 25 12:03) | ProviderB weekly 0% (resets Dec 21 12:03)|
unset 80 |~/project (feature) • Session name          7.1%/1.0M (auto)  default -> model-a|
unset 80 |Left: A 7d 88% @Dec 25 12:03 | B 7d 0% @Dec 21 12:03|
unset 54 |~/project (feature) • Session name|
unset 54 |7.1%/1.0M (auto)                    default -> model-a|
unset 54 |Left: A 7d 88% @Dec 25 12:03 | B 7d 0% @Dec 21 12:03|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)       default|
unset 30 |Left: A 7d 88% @Dec 25 12:03|
unset 30 |B 7d 0% @Dec 21 12:03|
full 140 |~/project (feature) • Session name|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)                 default • medium -> (provider-a) model-a • medium|
full 140 |Quota left: ProviderA weekly 88% (resets Dec 25 12:03) | ProviderB weekly 0% (resets Dec 21 12:03)|
full 100 |~/project (feature) • Session name|
full 100 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
full 100 |Quota left: ProviderA weekly 88% (resets Dec 25 12:03) | ProviderB weekly 0% (resets Dec 21 12:03)|
full 80 |~/project (feature) • Session name|
full 80 |$0.125 7.1%/1.0M (auto)        default • medium -> (provider-a) model-a • medium|
full 80 |Left: A 7d 88% @Dec 25 12:03 | B 7d 0% @Dec 21 12:03|
full 54 |~/project (feature) • Session name|
full 54 |7.1%/1.0M (auto)                    default -> model-a|
full 54 |Left: A 7d 88% @Dec 25 12:03 | B 7d 0% @Dec 21 12:03|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)       default|
full 30 |Left: A 7d 88% @Dec 25 12:03|
full 30 |B 7d 0% @Dec 21 12:03|
`);
		// An active block beside healthy quota.
		now = next();
		answer(view("A", now, 12), { ...view("B", now, 30), marks: [{ until: now + DAY_MS, evidence: "read" }] });
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                                       7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
unset 140 |Left: A 7d 88% @Dec 25 12:04 | B 7d 70% @Dec 21 12:04 | provider blocked->Dec 20 12:04 read|
unset 100 |~/project (feature) • Session name                              7.1%/1.0M (auto)  default -> model-a|
unset 100 |Left: A 7d 88% @Dec 25 12:04 | B 7d 70% @Dec 21 12:04 | provider blocked->Dec 20 12:04 read|
unset 80 |~/project (feature) • Session name          7.1%/1.0M (auto)  default -> model-a|
unset 80 |Left: A 7d 88% @Dec 25 12:04|
unset 80 |B 7d 70% @Dec 21 12:04 | provider blocked->Dec 20 12:04 read|
unset 54 |~/project (feature) • Session name|
unset 54 |7.1%/1.0M (auto)                    default -> model-a|
unset 54 |Left: A 7d 88%|
unset 54 |B 7d 70% | provider blocked read|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)       default|
unset 30 |Left: A 7d 88%|
unset 30 |B provider blocked read 7d 70%|
full 140 |~/project (feature) • Session name|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)                 default • medium -> (provider-a) model-a • medium|
full 140 |Left: A 7d 88% @Dec 25 12:04 | B 7d 70% @Dec 21 12:04 | provider blocked->Dec 20 12:04 read|
full 100 |~/project (feature) • Session name|
full 100 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
full 100 |Left: A 7d 88% @Dec 25 12:04 | B 7d 70% @Dec 21 12:04 | provider blocked->Dec 20 12:04 read|
full 80 |~/project (feature) • Session name|
full 80 |$0.125 7.1%/1.0M (auto)        default • medium -> (provider-a) model-a • medium|
full 80 |Left: A 7d 88% @Dec 25 12:04|
full 80 |B 7d 70% @Dec 21 12:04 | provider blocked->Dec 20 12:04 read|
full 54 |~/project (feature) • Session name|
full 54 |7.1%/1.0M (auto)                    default -> model-a|
full 54 |Left: A 7d 88%|
full 54 |B 7d 70% | provider blocked read|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)       default|
full 30 |Left: A 7d 88%|
full 30 |B provider blocked read 7d 70%|
`);
		// Recovery hides the row again, and one unanswered poll leaves it hidden.
		now = next();
		answer(view("A", now, 12), view("B", now, 30));
		expect(f.component.render(140)).toHaveLength(1);
		f.clock.advance(72_000);
		expect(f.component.render(140)).toHaveLength(1);
		// Readings still stale a poll and a reply window after that poll timed out bring it back.
		f.clock.advance(71_998);
		expect(f.component.render(140)).toHaveLength(1);
		f.clock.advance(1);
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                                       7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
unset 140 |Quota left: ProviderA (stale) weekly 88% (resets Dec 25 12:05) | ProviderB (stale) weekly 70% (resets Dec 21 12:05)|
unset 100 |~/project (feature) • Session name                              7.1%/1.0M (auto)  default -> model-a|
unset 100 |Left: A (stale) 7d 88% @Dec 25 12:05 | B (stale) 7d 70% @Dec 21 12:05|
unset 80 |~/project (feature) • Session name          7.1%/1.0M (auto)  default -> model-a|
unset 80 |Left: A (stale) 7d 88% @Dec 25 12:05 | B (stale) 7d 70% @Dec 21 12:05|
unset 54 |~/project (feature) • Session name|
unset 54 |7.1%/1.0M (auto)                    default -> model-a|
unset 54 |Left: A (stale) 7d 88% @Dec 25 12:05|
unset 54 |B (stale) 7d 70% @Dec 21 12:05|
unset 30 |project (feat…) • Session name|
unset 30 |7.1%/1.0M (auto)       default|
unset 30 |Left: A (stale) 7d 88%|
unset 30 |B (stale) 7d 70%|
full 140 |~/project (feature) • Session name|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 7.1%/1.0M (auto)                 default • medium -> (provider-a) model-a • medium|
full 140 |Quota left: ProviderA (stale) weekly 88% (resets Dec 25 12:05) | ProviderB (stale) weekly 70% (resets Dec 21 12:05)|
full 100 |~/project (feature) • Session name|
full 100 |↑100 ↓20 R300 W40 CH68.2% $0.125 7.1%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
full 100 |Left: A (stale) 7d 88% @Dec 25 12:05 | B (stale) 7d 70% @Dec 21 12:05|
full 80 |~/project (feature) • Session name|
full 80 |$0.125 7.1%/1.0M (auto)        default • medium -> (provider-a) model-a • medium|
full 80 |Left: A (stale) 7d 88% @Dec 25 12:05 | B (stale) 7d 70% @Dec 21 12:05|
full 54 |~/project (feature) • Session name|
full 54 |7.1%/1.0M (auto)                    default -> model-a|
full 54 |Left: A (stale) 7d 88% @Dec 25 12:05|
full 54 |B (stale) 7d 70% @Dec 21 12:05|
full 30 |project (feat…) • Session name|
full 30 |7.1%/1.0M (auto)       default|
full 30 |Left: A (stale) 7d 88%|
full 30 |B (stale) 7d 70%|
`);
	} finally {
		f.component.dispose?.();
	}
});

it("brings the usage row back only above the context limit", async () => {
	const f = await session();
	try {
		f.statuses.set("plan", "plan active");
		f.ctx.getContextUsage = () => ({ percent: 90, contextWindow: 1_000_000 });
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                         plan active  90.0%/1.0M (auto)  default • medium -> (provider-a) model-a • medium|
unset 100 |~/project (feature) • Session name                plan active  90.0%/1.0M (auto)  default -> model-a|
unset 80 |~/project (feature) • Session name                                   plan active|
unset 80 |90.0%/1.0M (auto)              default • medium -> (provider-a) model-a • medium|
unset 54 |~/project (feature) • Session name         plan active|
unset 54 |90.0%/1.0M (auto)                   default -> model-a|
unset 30 |project (feat…) • Session name|
unset 30 |90.0%/1.0M (auto)      default|
unset 30 |plan active|
full 140 |~/project (feature) • Session name                                                                                               plan active|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 90.0%/1.0M (auto)                default • medium -> (provider-a) model-a • medium|
full 100 |~/project (feature) • Session name                                                       plan active|
full 100 |↓20 R300 W40 CH68.2% $0.125 90.0%/1.0M (auto)      default • medium -> (provider-a) model-a • medium|
full 80 |~/project (feature) • Session name                                   plan active|
full 80 |$0.125 90.0%/1.0M (auto)       default • medium -> (provider-a) model-a • medium|
full 54 |~/project (feature) • Session name         plan active|
full 54 |90.0%/1.0M (auto)                   default -> model-a|
full 30 |project (feat…) • Session name|
full 30 |90.0%/1.0M (auto)      default|
full 30 |plan active|
`);
		// Above it the default is the full footer, row for row.
		f.ctx.getContextUsage = () => ({ percent: 90.1, contextWindow: 1_000_000 });
		expect(frames(f)).toBe(`
unset 140 |~/project (feature) • Session name                                                                                               plan active|
unset 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 90.1%/1.0M (auto)                default • medium -> (provider-a) model-a • medium|
unset 100 |~/project (feature) • Session name                                                       plan active|
unset 100 |↓20 R300 W40 CH68.2% $0.125 90.1%/1.0M (auto)      default • medium -> (provider-a) model-a • medium|
unset 80 |~/project (feature) • Session name                                   plan active|
unset 80 |$0.125 90.1%/1.0M (auto)       default • medium -> (provider-a) model-a • medium|
unset 54 |~/project (feature) • Session name         plan active|
unset 54 |90.1%/1.0M (auto)                   default -> model-a|
unset 30 |project (feat…) • Session name|
unset 30 |90.1%/1.0M (auto)      default|
unset 30 |plan active|
full 140 |~/project (feature) • Session name                                                                                               plan active|
full 140 |in 100 out 20 read 300 write 40 hit 68.2% cost $0.125 ctx 90.1%/1.0M (auto)                default • medium -> (provider-a) model-a • medium|
full 100 |~/project (feature) • Session name                                                       plan active|
full 100 |↓20 R300 W40 CH68.2% $0.125 90.1%/1.0M (auto)      default • medium -> (provider-a) model-a • medium|
full 80 |~/project (feature) • Session name                                   plan active|
full 80 |$0.125 90.1%/1.0M (auto)       default • medium -> (provider-a) model-a • medium|
full 54 |~/project (feature) • Session name         plan active|
full 54 |90.1%/1.0M (auto)                   default -> model-a|
full 30 |project (feat…) • Session name|
full 30 |90.1%/1.0M (auto)      default|
full 30 |plan active|
`);
	} finally {
		f.component.dispose?.();
	}
});

it("stacks a crowded row as context and route, without the counters", async () => {
	const f = await session();
	try {
		const note = "status ".repeat(12).trim();
		f.statuses.set("note", note);
		expect(f.component.render(140).map(stripTerminalSequences)).toEqual([
			`~/project (feature) • Session name${" ".repeat(23)}${note}`,
			`7.1%/1.0M (auto)${" ".repeat(75)}default • medium -> (provider-a) model-a • medium`,
		]);
	} finally {
		f.component.dispose?.();
	}
});

it("reads piHarness.footer on every repaint and treats any other value as the default", async () => {
	const f = await session();
	try {
		for (const piHarness of [undefined, false, "full", {}, { footer: true }, { footer: "auto" }]) {
			f.settings.piHarness = piHarness;
			expect(f.component.render(140)).toHaveLength(1);
		}
		f.settings.piHarness = { footer: "full" };
		expect(f.component.render(140)).toHaveLength(2);
	} finally {
		f.component.dispose?.();
	}
});

// The lifetime is each turn's own: the model that wrote the cache, not the one selected now.
const LONG = { promptCache: { short: 300, long: 3600 } };
it.each([
	{
		name: "an old turn is still warm",
		retention: "long",
		turns: [
			["long", 80, 900],
			["long", 40, 0],
		],
		shown: "warm idle",
	},
	{
		name: "two close turns",
		retention: "long",
		turns: [
			["long", 41, 900],
			["long", 40, 0],
		],
		shown: "warm prefix-changed",
	},
	{
		name: "the setting off",
		retention: "",
		turns: [
			["long", 41, 900],
			["long", 40, 0],
		],
		shown: "cold prefix-changed",
	},
	// A route that moved: the hour-long cache was still alive, so the switch is the cause.
	{
		name: "a route that moved",
		retention: "long",
		turns: [
			["long", 40, 900],
			["plain", 0, 0],
		],
		shown: "warm model-switch",
	},
	{
		name: "a model without a long tier",
		retention: "long",
		turns: [
			["plain", 41, 900],
			["plain", 40, 0],
		],
		shown: "cold prefix-changed",
	},
	{
		name: "a model that opts out of long retention",
		retention: "long",
		turns: [
			["optout", 41, 900],
			["optout", 40, 0],
		],
		shown: "cold prefix-changed",
	},
	{
		name: "a response that names no model",
		retention: "long",
		turns: [
			["", 41, 900],
			["", 40, 0],
		],
		shown: "cold prefix-changed",
	},
] as const)("judges each turn by its own model's cache lifetime: $name", async ({ retention, turns, shown }) => {
	vi.stubEnv("PI_CACHE_RETENTION", retention);
	const start = Date.UTC(2026, 0, 1, 12);
	const f = await mount(false, undefined, { start, timeZone: "UTC" });
	try {
		Object.assign(f.ctx.model, { api: "pi-virtual", provider: "router", id: "deep", ...LONG });
		const optout = { ...LONG, compat: { supportsLongCacheRetention: false } };
		f.ctx.modelRegistry.find = (_provider, id) => ({ long: LONG, optout })[id] ?? {};
		f.entries.push({ type: "usage", usage: f.usage });
		for (const [model, minutesAgo, cacheRead] of turns)
			f.branch.push({
				type: "message",
				message: {
					role: "assistant",
					provider: "faux",
					model,
					timestamp: start - minutesAgo * 60_000,
					usage: { ...f.usage, input: 100, cacheRead, cacheWrite: 0 },
				},
			});
		const frame = f.component.render(240).join("\n");
		expect(frame).toContain(`hit 0.0% ${shown === "warm idle" ? "warm" : shown}`);
		if (shown === "warm idle") expect(frame).not.toContain("idle");
	} finally {
		f.component.dispose?.();
		vi.unstubAllEnvs();
	}
});
