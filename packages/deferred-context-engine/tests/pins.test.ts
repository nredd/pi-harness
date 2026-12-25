/** Pins the engine makes itself: kept while used, dropped when idle, listed and dropped by `/deferred`. */
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHost, type FakeHost } from "./fixtures/fake-host.ts";

const hosts: FakeHost[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const created of hosts.splice(0)) created.cleanup();
});

const PERSIST = { promotionLifetime: "persist" };
const IDLE_LIMIT = 30;
const tool = (name: string) => ({ name, description: `${name} tool`, parameters: {} });
const TOOLS = [tool("weather"), tool("alpha")];

const record = (h: FakeHost) => path.join(h.directory, "config.pins.json");
const shipped = (h: FakeHost) => path.join(h.directory, "config.preset.json");
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const idle = (h: FakeHost) => readJson(record(h)).pins;
const config = (h: FakeHost) => readJson(h.configFile);
const notices = (h: FakeHost) => h.notices.map((notice) => notice.text);
const lastNotice = (h: FakeHost) => h.notices.at(-1)?.text ?? "";

/**
 * A new session on a fresh extension instance. `pins` seeds the record before it starts, and `file`
 * reuses another host's config so both sessions share one directory.
 */
async function session(
	options: { settings?: Record<string, unknown>; pins?: unknown; file?: string; entries?: string[] } = {},
): Promise<FakeHost> {
	const h = await createHost(options.settings ?? PERSIST, TOOLS, { start: false });
	hosts.push(h);
	if (options.file) {
		h.configFile = options.file;
		h.directory = path.dirname(options.file);
		vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", options.file);
	}
	if (options.pins !== undefined) fs.writeFileSync(record(h), JSON.stringify(options.pins));
	await restart(h, options.entries);
	return h;
}

/** Start another session on the same host: all tools active again, as after a registry load. */
async function restart(h: FakeHost, entries: string[] = []) {
	const sessionManager = { getEntries: () => entries.map((type) => ({ type })) };
	await h.emit("session_start", {}, { sessionManager });
	h.notices.length = 0;
}

const prompt = (h: FakeHost) => h.emit("before_agent_start", { systemPrompt: "base" });
/** Reload or resume the conversation in `h`: same entries, plus a message so it counts as started. */
async function resume(h: FakeHost, entries: unknown[] = h.entries) {
	const sessionManager = { getEntries: () => [...entries, { type: "message" }] };
	await h.emit("session_start", {}, { sessionManager });
	await h.emit("context_with_system", { messages: [] });
}
const call = (h: FakeHost, toolName: string) => h.emit("tool_call", { toolName });
const promote = (h: FakeHost, name = "weather") => h.run("promote_tools", { names: [name] });

/** Run `fn` as a delegated subagent child, whose engine instance is loaded inside the marker. */
async function asChild<T>(fn: () => Promise<T>): Promise<T> {
	const key = Symbol.for("pi-subagents:child-session-context");
	const globals = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<boolean> };
	const previous = globals[key];
	const storage = new AsyncLocalStorage<boolean>();
	globals[key] = storage;
	try {
		return await storage.run(true, fn);
	} finally {
		if (previous === undefined) delete globals[key];
		else globals[key] = previous;
	}
}

describe("pins made at settlement", () => {
	it("records the pin apart from the user's lists and keeps it for the next session", async () => {
		const h = await session({ settings: { ...PERSIST, alwaysActive: [], neverDefer: ["alpha"] } });
		const before = fs.readFileSync(h.configFile, "utf8");
		await promote(h);
		await h.emit("agent_settled");
		expect(notices(h)).toEqual(["pinned: weather"]);
		expect(idle(h)).toEqual({ weather: 0 });
		expect(fs.readFileSync(h.configFile, "utf8")).toBe(before);
		await h.emit("agent_settled");
		expect(notices(h)).toHaveLength(1);
		expect((await h.run("demote_tools", { names: ["weather"] })).details.protected).toEqual(["weather"]);

		await restart(h);
		await h.emit("context_with_system", { messages: [] });
		expect(h.active).toContain("weather");
	});

	it("says so when another session recorded the pin first", async () => {
		const h = await session();
		await promote(h);
		fs.writeFileSync(record(h), JSON.stringify({ pins: { weather: 7 } }));
		await h.emit("agent_settled");
		expect(notices(h)).toEqual(["already pinned: weather"]);
		expect(idle(h)).toEqual({ weather: 0 });
	});

	it("keeps the user's confirmed pin in alwaysActive and does not offer a recorded one again", async () => {
		const h = await session({ settings: { promotionLifetime: "session" }, pins: { pins: { weather: 0 } } });
		const confirm = vi.fn(async () => true);
		h.ui.confirm = confirm;
		await promote(h);
		await h.emit("agent_settled");
		expect(confirm).not.toHaveBeenCalled();
		expect(h.active).toContain("weather");
	});
});

describe("expiry of the engine's own pins", () => {
	it(`leaves a pin out of the next session after ${IDLE_LIMIT} prompted sessions without a call`, async () => {
		const h = await session({ pins: { pins: { weather: IDLE_LIMIT - 1 } } });
		expect(h.active).toContain("weather");
		await prompt(h);
		await prompt(h);
		expect(idle(h)).toEqual({ weather: IDLE_LIMIT });
		await h.emit("context_with_system", { messages: [] });
		expect(h.active).toContain("weather");

		await restart(h);
		await h.emit("context_with_system", { messages: [] });
		expect(h.active).not.toContain("weather");
		await prompt(h);
		expect(idle(h)).toEqual({ weather: IDLE_LIMIT });
		await h.command("pins");
		expect(lastNotice(h)).toBe("no pins besides the preset's");
	});

	it("brings an expired pin back when the tool is promoted and used again", async () => {
		const h = await session({ pins: { pins: { weather: IDLE_LIMIT, alpha: IDLE_LIMIT } } });
		await h.emit("context_with_system", { messages: [] });
		await promote(h);
		await call(h, "weather");
		await promote(h, "alpha");
		await h.emit("agent_settled");
		expect(lastNotice(h)).toBe("pinned: alpha");
		expect(idle(h)).toEqual({ weather: 0, alpha: 0 });
		await restart(h);
		await h.emit("context_with_system", { messages: [] });
		expect(h.active).toContain("weather");
	});

	it("keeps a pin that another session expired while this one still uses it", async () => {
		const first = await session({ pins: { pins: { weather: IDLE_LIMIT - 1 } } });
		await prompt(first);
		const second = await session({ file: first.configFile });
		expect(second.active).not.toContain("weather");
		vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", first.configFile);
		await call(first, "weather");
		expect(idle(first)).toEqual({ weather: 0 });
	});

	it("counts a call made while the record was busy once it is free", async () => {
		const h = await session({ pins: { pins: { weather: 5 } } });
		const lock = `${h.configFile}.lock`;
		await prompt(h);
		for (const flush of [() => prompt(h), () => h.emit("agent_settled"), () => call(h, "alpha")]) {
			fs.writeFileSync(record(h), '{"pins":{"weather":5}}');
			fs.writeFileSync(lock, "{}");
			await call(h, "weather");
			fs.unlinkSync(lock);
			await flush();
			expect(idle(h)).toEqual({ weather: 0 });
		}
	});

	it("starts again from zero on a call and ignores sessions that never prompt", async () => {
		const h = await session({ pins: { pins: { weather: 4 } } });
		await restart(h);
		await restart(h, ["model_change"]);
		expect(idle(h)).toEqual({ weather: 4 });
		await prompt(h);
		await call(h, "weather");
		await call(h, "weather");
		await call(h, "alpha");
		expect(idle(h)).toEqual({ weather: 0 });
	});

	it("counts a subagent child's call but never ages or drops in the child", async () => {
		const pins = { pins: { weather: IDLE_LIMIT - 1 } };
		const child = await asChild(() => session({ pins }));
		await prompt(child);
		expect(idle(child)).toEqual({ weather: IDLE_LIMIT - 1 });
		expect(child.active).toContain("weather");
		await call(child, "weather");
		expect(idle(child)).toEqual({ weather: 0 });
	});

	it("never drops what the user or the preset put in alwaysActive", async () => {
		const settings = { ...PERSIST, alwaysActive: ["alpha"] };
		const h = await session({ settings, pins: { pins: { alpha: IDLE_LIMIT, weather: IDLE_LIMIT } } });
		expect(config(h).alwaysActive).toEqual(["alpha"]);
		await h.emit("context_with_system", { messages: [] });
		expect(h.active).toContain("alpha");
		expect(h.active).not.toContain("weather");
	});

	it("neither counts nor drops in a session that already has a conversation", async () => {
		// A resumed, continued, forked or reloaded session.
		const h = await session({ pins: { pins: { weather: IDLE_LIMIT - 1 } }, entries: ["model_change", "message"] });
		await prompt(h);
		expect(idle(h)).toEqual({ weather: IDLE_LIMIT - 1 });
		expect(h.active).toContain("weather");
	});

	it("keeps the pins a conversation started with across a reload or resume", async () => {
		const h = await session({ pins: { pins: { weather: 0 } } });
		await h.command("unpin weather");
		await resume(h);
		expect(h.active).toContain("weather");

		// Pins another session made since the conversation started don't join it.
		fs.writeFileSync(record(h), '{"pins":{"alpha":0}}');
		h.active = h.active.filter((name) => name !== "alpha");
		await resume(h);
		expect(h.active).toContain("weather");
		expect(h.active).not.toContain("alpha");

		// A conversation from before the entry existed takes what the record holds.
		await resume(h, [{ type: "custom", customType: "dce-session-pins", data: null }]);
		expect(h.active).toContain("alpha");
	});

	it("saves what it holds without persist too, and nothing over an unreadable record", async () => {
		const held = await session({ settings: { promotionLifetime: "session" }, pins: { pins: { weather: 0 } } });
		expect(held.entries.at(-1)).toMatchObject({ customType: "dce-session-pins", data: { names: ["weather"] } });

		for (const promotionLifetime of ["session", "persist"]) {
			const broken = await session({ settings: { promotionLifetime }, pins: "not a record" });
			expect(broken.entries).toEqual([]);
		}
	});

	it("keeps a user pin in the conversation that unpinned it", async () => {
		const h = await session({ settings: { ...PERSIST, alwaysActive: ["alpha"] } });
		await h.command("unpin alpha");
		// A reload builds a new extension instance, which reads the config without the pin.
		const reloaded = await session({ file: h.configFile });
		await resume(reloaded, h.entries);
		expect(reloaded.active).toContain("alpha");
	});

	it("keeps a user pin in every conversation that already held it, whoever unpinned it", async () => {
		const settings = { ...PERSIST, alwaysActive: ["alpha"] };
		const first = await session({ settings });
		const second = await session({ file: first.configFile });
		await second.command("unpin alpha");
		const reloaded = await session({ file: first.configFile });
		await resume(reloaded, first.entries);
		expect(reloaded.active).toContain("alpha");
	});

	it("keeps another session's unpinned tool when its own settlement reloads the config", async () => {
		const settings = { promotionLifetime: "session", alwaysActive: ["alpha"] };
		const first = await session({ settings });
		const second = await session({ file: first.configFile });
		await second.command("unpin alpha");
		vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", first.configFile);
		await first.emit("context_with_system", { messages: [] });
		first.ui.confirm = async () => true;
		await promote(first);
		await first.emit("agent_settled", {}, { ui: first.ui, hasUI: true });
		await first.emit("context_with_system", { messages: [] });
		expect(first.active).toContain("alpha");
		expect(first.entries.at(-1)).toMatchObject({ data: { names: ["alpha", "weather"] } });
	});

	it("saves a subagent child's pins too, so resuming the child restores them", async () => {
		const child = await asChild(() => session({ pins: { pins: { weather: 0 } } }));
		fs.writeFileSync(record(child), JSON.stringify({ pins: { weather: IDLE_LIMIT } }));
		await resume(child);
		expect(child.active).toContain("weather");
	});

	it("saves the pins again on the branch that /tree moved to", async () => {
		const h = await session({ pins: { pins: { weather: 0 } } });
		h.entries.length = 0;
		await h.emit("session_tree");
		expect(h.entries).toMatchObject([{ customType: "dce-session-pins", data: { names: ["weather"] } }]);
		const off = await session({ settings: { ...PERSIST, enabled: false } });
		await off.emit("session_tree");
		expect(off.entries).toEqual([]);
	});

	it("counts under a config this version cannot fully read, and warns once about a bad record", async () => {
		const h = await session({ settings: { ...PERSIST, future: 1 }, pins: { pins: { weather: 5, alpha: 5 } } });
		await prompt(h);
		expect(idle(h)).toEqual({ weather: 6, alpha: 6 });
		await call(h, "weather");
		expect(idle(h)).toEqual({ weather: 0, alpha: 6 });
		expect(notices(h)).toEqual([]);

		const broken = await session();
		fs.writeFileSync(record(broken), "{ broken");
		fs.writeFileSync(`${broken.configFile}.lock`, "{}");
		await prompt(broken);
		fs.unlinkSync(`${broken.configFile}.lock`);
		await prompt(broken);
		await prompt(broken);
		await call(broken, "weather");
		expect(notices(broken)).toHaveLength(1);
		expect(notices(broken)[0]).toContain("config.pins.json");
	});

	it("leaves the record alone while deferral is off", async () => {
		const h = await session({ settings: { ...PERSIST, enabled: false }, pins: { pins: { weather: 1 } } });
		await prompt(h);
		await call(h, "weather");
		expect(idle(h)).toEqual({ weather: 1 });
	});

	it("keeps a pin whose tool is not registered yet and pins it once it is", async () => {
		const h = await session({ pins: { pins: { mcp_late: 3 } } });
		h.tools.push(tool("mcp_late"));
		await h.emit("context_with_system", { messages: [] });
		expect(h.active).toContain("mcp_late");
		expect(idle(h)).toEqual({ mcp_late: 3 });
	});

	it("skips a busy write and does it on the next event", async () => {
		const h = await session({ pins: { pins: { weather: 2 } } });
		const lock = `${h.configFile}.lock`;
		fs.writeFileSync(lock, "{}");
		await restart(h);
		await prompt(h);
		expect(notices(h)).toEqual([]);
		expect(idle(h)).toEqual({ weather: 2 });
		fs.unlinkSync(lock);
		await prompt(h);
		expect(idle(h)).toEqual({ weather: 3 });
	});

	it.each([
		["not JSON", "{ broken"],
		["a list", "[]"],
		["another shape", '{"pins": []}'],
	])("warns about a record that is %s and does not overwrite it", async (_label, content) => {
		const h = await session();
		fs.writeFileSync(record(h), content);
		await h.emit("session_start", {});
		expect(lastNotice(h)).toContain("deferred pin record:");
		expect(h.notices.at(-1)?.level).toBe("warning");
		h.notices.length = 0;
		await call(h, "weather");
		expect(notices(h)).toEqual([]);
		await promote(h);
		await h.emit("agent_settled");
		expect(lastNotice(h)).toContain("deferred keep-promotion failed");
		expect(fs.readFileSync(record(h), "utf8")).toBe(content);
	});

	it("ignores entries that are not session counts", async () => {
		const h = await session({ pins: { pins: { weather: "yesterday", alpha: -1 } } });
		await h.emit("context_with_system", { messages: [] });
		expect(h.active).not.toContain("weather");
		expect(h.active).not.toContain("alpha");
	});

	it("does not bring back a pin another session dropped while this one was about to count a call", async () => {
		const h = await session({ pins: { pins: { weather: 3 } } });
		const real = fs.openSync;
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
			if (String(target).endsWith(".lock")) fs.writeFileSync(record(h), '{"pins":{}}');
			return real(target, flags, mode);
		}) as typeof fs.openSync);
		await call(h, "weather");
		vi.restoreAllMocks();
		expect(idle(h)).toEqual({});
	});

	it("shares one record between two sessions", async () => {
		const first = await session();
		const second = await session({ file: first.configFile });
		await promote(first);
		await promote(second, "alpha");
		await first.emit("agent_settled");
		await second.emit("agent_settled");
		expect(idle(first)).toEqual({ weather: 0, alpha: 0 });
	});
});

describe("/deferred pins and unpin", () => {
	const SETTINGS = {
		...PERSIST,
		alwaysActive: ["read", "mine", "search_tools"],
		neverDefer: ["read", "mine", "goal_update"],
	};

	/** A session with a preset pin, a hand-written pin and one the engine made. */
	async function pinned() {
		const h = await session({ settings: SETTINGS, pins: { pins: { weather: 2 } } });
		fs.writeFileSync(shipped(h), JSON.stringify({ alwaysActive: ["read"] }));
		return h;
	}

	it("lists the pins the preset did not ship, with where each came from", async () => {
		const h = await pinned();
		await h.command("pins");
		expect(lastNotice(h)).toBe(
			"# pins the preset did not ship (drop with /deferred unpin <name>…)\n" +
				"mine (alwaysActive)\n" +
				`weather (kept after promotion, unused for 2 of ${IDLE_LIMIT} sessions)\n` +
				"# example: /deferred unpin mine weather",
		);
	});

	it("says when there is nothing to list, and lists every pin without a preset list", async () => {
		const h = await session();
		await h.command("pins");
		expect(lastNotice(h)).toBe("no pins besides the preset's");
		fs.writeFileSync(h.configFile, JSON.stringify(SETTINGS));
		await h.command("pins");
		expect(lastNotice(h)).toContain("# all pins, no preset list found");
		expect(lastNotice(h)).toContain("read (alwaysActive)");
		// Without the preset's list, no ready-made command that would take its pins out too.
		expect(lastNotice(h)).not.toContain("# example:");
		fs.writeFileSync(shipped(h), "[]");
		await h.command("pins");
		expect(lastNotice(h)).toContain("read (alwaysActive)");
	});

	it("drops them from both lists and the record, from the next session on", async () => {
		const h = await pinned();
		await h.emit("context_with_system", { messages: [] });
		const before = [...h.active];
		await h.command("unpin mine weather read ghost goal_update");
		expect(lastNotice(h)).toBe(
			"unpinned: mine, weather (from the next conversation) | kept (shipped by the preset or built in): read | " +
				"not pinned: ghost, goal_update",
		);
		expect(config(h).alwaysActive).toEqual(["read", "search_tools"]);
		expect(config(h).neverDefer).toEqual(["read", "goal_update"]);
		expect(idle(h)).toEqual({});

		// The running session keeps its tool list, even across a config reload at settlement.
		await h.command("apply");
		await h.emit("context_with_system", { messages: [] });
		await h.emit("agent_settled");
		expect([...h.active].sort()).toEqual([...before].sort());
		expect(idle(h)).toEqual({});
	});

	it("keeps a neverDefer guard the preset shipped when its tool is unpinned", async () => {
		const h = await pinned();
		fs.writeFileSync(shipped(h), JSON.stringify({ alwaysActive: ["read"], neverDefer: ["mine"] }));
		await h.command("unpin mine");
		expect(config(h).alwaysActive).toEqual(["read", "search_tools"]);
		expect(config(h).neverDefer).toEqual(["read", "mine", "goal_update"]);
	});

	it("unpins an engine pin when the config has no lists, without rewriting it", async () => {
		const h = await session({ pins: { pins: { weather: 0 } } });
		const before = fs.readFileSync(h.configFile, "utf8");
		await h.command("unpin weather");
		expect(lastNotice(h)).toBe("unpinned: weather (from the next conversation)");
		expect(fs.readFileSync(h.configFile, "utf8")).toBe(before);
		await h.command("unpin weather");
		expect(h.notices.at(-1)).toEqual({ text: "not pinned: weather", level: "warning" });

		fs.writeFileSync(h.configFile, JSON.stringify({ ...PERSIST, alwaysActive: ["alpha"] }));
		await h.command("unpin alpha");
		expect(config(h).alwaysActive).toEqual([]);
		expect(config(h)).not.toHaveProperty("neverDefer");
		await restart(h);
		await h.emit("context_with_system", { messages: [] });
		expect(h.active).not.toContain("weather");
	});

	it("leaves the running tool list alone for a pin another session made", async () => {
		const h = await pinned();
		h.active = h.active.filter((name) => name !== "alpha");
		fs.writeFileSync(record(h), JSON.stringify({ pins: { alpha: 0 } }));
		await h.command("unpin alpha");
		await h.emit("context_with_system", { messages: [] });
		expect(h.active).not.toContain("alpha");
	});

	it("shows usage without names and reports a failed save", async () => {
		const h = await pinned();
		await h.command("unpin");
		expect(lastNotice(h)).toContain("usage: /deferred unpin <tool>…");
		await h.command("unpin --all");
		expect(lastNotice(h)).toContain("usage: /deferred");
		fs.writeFileSync(`${h.configFile}.lock`, "{}");
		await h.command("unpin mine");
		expect(lastNotice(h)).toContain("deferred error: Config busy");
		expect(config(h).alwaysActive).toContain("mine");
	});
});
