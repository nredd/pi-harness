/** Recorded pins: made by `persist` without a prompt, held while used, listed and dropped by `/deferred`. */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WITHHELD_TOOLS_CHANNEL } from "../src/index.ts";
import { asChild, createHost, type FakeHost } from "./fixtures/fake-host.ts";

const hosts: FakeHost[] = [];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	setDay("2026-03-31");
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const created of hosts.splice(0)) created.cleanup();
});

const TODAY = "2026-03-31";
const DAYS_AGO_30 = "2026-03-01";
const DAYS_AGO_31 = "2026-02-28";
const PERSIST = { promotionLifetime: "persist" };
const tool = (name: string) => ({ name, description: `${name} tool`, parameters: {} });
const TOOLS = [tool("weather"), tool("alpha")];

const setDay = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00Z`));
const record = (h: FakeHost) => path.join(h.directory, "config.pins.json");
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const days = (h: FakeHost) => readJson(record(h)).pins;
const config = (h: FakeHost) => readJson(h.configFile);
const notices = (h: FakeHost) => h.notices.map((notice) => notice.text);
const lastNotice = (h: FakeHost) => h.notices.at(-1)?.text ?? "";

/** A new session on a fresh extension instance; `file` shares another host's config and record. */
async function session(
	options: { settings?: Record<string, unknown>; pins?: unknown; file?: string } = {},
): Promise<FakeHost> {
	const h = await createHost(options.settings ?? PERSIST, TOOLS, { start: false });
	hosts.push(h);
	if (options.file) {
		h.configFile = options.file;
		h.directory = path.dirname(options.file);
		vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", options.file);
	}
	if (options.pins !== undefined) fs.writeFileSync(record(h), JSON.stringify(options.pins));
	await restart(h);
	h.notices.length = 0;
	return h;
}

/** `session_start` (new, resumed, forked or reloaded alike) with every tool active, then one request. */
async function restart(h: FakeHost) {
	h.active = h.tools.map((entry) => entry.name);
	await h.emit("session_start");
	await request(h);
}

const request = (h: FakeHost) => h.emit("context_with_system", { messages: [] });
const call = (h: FakeHost, toolName: string) => h.emit("tool_call", { toolName });
const promote = (h: FakeHost, name = "weather") => h.run("promote_tools", { names: [name] });
const settle = (h: FakeHost) => h.emit("agent_settled");

describe("recorded pins", () => {
	it("records a promotion without a prompt or a config write, and the next session holds it", async () => {
		const h = await session({ settings: { ...PERSIST, alwaysActive: [], neverDefer: ["alpha"] } });
		const before = fs.readFileSync(h.configFile, "utf8");
		const confirm = vi.fn(async () => true);
		h.ui.confirm = confirm;
		await restart(h);
		expect(h.active).not.toContain("weather");
		await promote(h);
		await settle(h);
		await settle(h);
		expect(notices(h)).toEqual(["pinned: weather"]);
		expect(confirm).not.toHaveBeenCalled();
		expect(days(h)).toEqual({ weather: TODAY });
		expect(fs.readFileSync(h.configFile, "utf8")).toBe(before);

		await restart(h);
		expect(h.active).toContain("weather");
		expect((await h.run("demote_tools", { names: ["weather"] })).details.protected).toEqual(["weather"]);
	});

	it.each([
		["used 30 days ago", DAYS_AGO_30, true],
		["used 31 days ago", DAYS_AGO_31, false],
		["dated in the future", "2027-01-01", true],
		["with no readable day", "yesterday", false],
		["with a number for a day", 3, false],
		["with a list for a day", [TODAY], false],
	])("holds a pin %s: %s -> %s", async (_label, day, held) => {
		const h = await session({ pins: { pins: { weather: day } } });
		expect(h.active.includes("weather")).toBe(held);
	});

	it("renews a lapsed pin on a promotion", async () => {
		const h = await session({ pins: { pins: { weather: DAYS_AGO_31 } } });
		await promote(h);
		await settle(h);
		expect(notices(h)).toEqual(["pinned: weather"]);
		expect(days(h)).toEqual({ weather: TODAY });
		await restart(h);
		expect(h.active).toContain("weather");
	});

	it("renews a pin on a call, writing once a day and only recorded tools", async () => {
		const h = await session({ pins: { pins: { weather: DAYS_AGO_31 } } });
		const writes = vi.spyOn(fs, "renameSync");
		const reads = vi.spyOn(fs, "readFileSync");
		await call(h, "weather");
		await call(h, "alpha");
		expect(writes).toHaveBeenCalledTimes(1);
		reads.mockClear();
		await call(h, "weather");
		await call(h, "alpha");
		expect(reads).not.toHaveBeenCalled();
		expect(days(h)).toEqual({ weather: TODAY });

		setDay("2026-04-01");
		await call(h, "weather");
		expect(days(h)).toEqual({ weather: "2026-04-01" });
		expect(writes).toHaveBeenCalledTimes(2);
	});

	it("counts a subagent child's call, and a child records no promotion", async () => {
		const child = await asChild(() => session({ pins: { pins: { weather: DAYS_AGO_30 } } }));
		expect(child.active).toContain("weather");
		await call(child, "weather");
		await promote(child, "alpha");
		await settle(child);
		expect(days(child)).toEqual({ weather: TODAY });
	});

	it("keeps a running session's list when the record changes or a pin lapses", async () => {
		const h = await session({ pins: { pins: { weather: DAYS_AGO_30 } } });
		fs.writeFileSync(record(h), JSON.stringify({ pins: { alpha: TODAY } }));
		setDay("2026-06-01");
		h.active = h.active.filter((name) => name !== "alpha");
		await settle(h);
		await request(h);
		expect(h.active).toContain("weather");
		expect(h.active).not.toContain("alpha");

		await restart(h);
		expect(h.active).not.toContain("weather");
		expect(h.active).not.toContain("alpha");
	});

	it("never lapses alwaysActive, and follows the config on reload as before", async () => {
		const h = await session({
			settings: { ...PERSIST, alwaysActive: ["alpha"] },
			pins: { pins: { alpha: DAYS_AGO_31 } },
		});
		expect(h.active).toContain("alpha");
		setDay("2027-01-01");
		await restart(h);
		expect(h.active).toContain("alpha");

		fs.writeFileSync(h.configFile, JSON.stringify({ ...PERSIST, alwaysActive: [] }));
		await h.command("reload");
		expect(h.active).not.toContain("alpha");
	});

	it.each(["reload", "apply"])("keeps a tool it just recorded through /deferred %s", async (command) => {
		const h = await session();
		await promote(h);
		await settle(h);
		await h.command(command);
		await request(h);
		expect(h.active).toContain("weather");
	});

	it("follows the config for a name that settlement found in alwaysActive on disk", async () => {
		const h = await session();
		await promote(h);
		fs.writeFileSync(h.configFile, JSON.stringify({ ...PERSIST, alwaysActive: ["weather"] }));
		await settle(h);
		await h.command("apply");
		await request(h);
		expect(h.active).toContain("weather");

		fs.writeFileSync(h.configFile, JSON.stringify({ ...PERSIST, alwaysActive: [] }));
		await h.command("reload");
		await request(h);
		expect(h.active).not.toContain("weather");
	});

	it.each(["session", "run"])("records nothing under %s", async (promotionLifetime) => {
		const h = await session({ settings: { promotionLifetime } });
		await promote(h);
		h.ui.confirm = async () => true;
		await h.emit("agent_settled", {}, { hasUI: true });
		await call(h, "weather");
		expect(fs.existsSync(record(h))).toBe(false);
		expect(config(h).alwaysActive).toEqual(promotionLifetime === "session" ? ["weather"] : undefined);
	});

	it("leaves the record alone while deferral is off", async () => {
		const h = await session({ settings: { ...PERSIST, enabled: false }, pins: { pins: { weather: DAYS_AGO_30 } } });
		await call(h, "weather");
		expect(days(h)).toEqual({ weather: DAYS_AGO_30 });
	});

	it("gives no alwaysActive caution for a recorded pin its owner withholds", async () => {
		const events = {
			emit: (channel: string, data: unknown) => {
				if (channel === WITHHELD_TOOLS_CHANNEL) (data as { names: Set<string> }).names.add("weather");
			},
		};
		const h = await createHost(PERSIST, TOOLS, { start: false, events });
		hosts.push(h);
		fs.writeFileSync(record(h), JSON.stringify({ pins: { weather: TODAY } }));
		await restart(h);
		expect(notices(h).filter((text) => text.includes("withheld"))).toEqual([]);
	});

	it("holds a tool that is registered after the session started", async () => {
		const h = await session({ pins: { pins: { mcp_late: TODAY } } });
		h.tools.push(tool("mcp_late"));
		await request(h);
		expect(h.active).toContain("mcp_late");
	});

	it("skips a busy record and writes on the next call", async () => {
		const h = await session({ pins: { pins: { weather: DAYS_AGO_30 } } });
		const lock = `${h.configFile}.lock`;
		fs.writeFileSync(lock, "{}");
		await call(h, "weather");
		expect(notices(h)).toEqual([]);
		expect(days(h)).toEqual({ weather: DAYS_AGO_30 });
		fs.unlinkSync(lock);
		await call(h, "weather");
		expect(days(h)).toEqual({ weather: TODAY });
	});

	it("warns about a lock that a crash left behind", async () => {
		const h = await session({ pins: { pins: { weather: DAYS_AGO_30 } } });
		const lock = `${h.configFile}.lock`;
		fs.writeFileSync(lock, "{}");
		fs.utimesSync(lock, new Date(), new Date(Date.now() - 61_000));
		await call(h, "weather");
		expect(notices(h)).toEqual([expect.stringContaining(path.basename(lock))]);
	});

	it("takes a lock that is gone when it looks for its age as a busy one", async () => {
		const h = await session({ pins: { pins: { weather: DAYS_AGO_30 } } });
		const lock = `${h.configFile}.lock`;
		fs.writeFileSync(lock, "{}");
		vi.spyOn(fs, "statSync").mockImplementationOnce(() => undefined as never);
		await call(h, "weather");
		expect(notices(h)).toEqual([]);
	});

	it("warns once and gives up for the day when a renewal cannot be written", async () => {
		const h = await session({ pins: { pins: { weather: DAYS_AGO_30 } } });
		fs.writeFileSync(record(h), "{ broken");
		const reads = vi.spyOn(fs, "openSync");
		await call(h, "weather");
		reads.mockClear();
		await call(h, "weather");
		expect(reads).not.toHaveBeenCalled();
		expect(h.notices).toHaveLength(1);
	});

	it("counts a call under a config key this version does not know", async () => {
		const h = await session({ settings: { ...PERSIST, future: 1 }, pins: { pins: { weather: DAYS_AGO_30 } } });
		await call(h, "weather");
		expect(days(h)).toEqual({ weather: TODAY });
	});

	it("does not bring back a pin another session dropped while this one was about to renew it", async () => {
		const h = await session({ pins: { pins: { weather: DAYS_AGO_30 } } });
		const real = fs.openSync;
		vi.spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
			if (String(target).endsWith(".lock")) fs.writeFileSync(record(h), '{"pins":{}}');
			return real(target, flags, mode);
		}) as typeof fs.openSync);
		await call(h, "weather");
		expect(days(h)).toEqual({});
	});

	it("shares one record between two sessions", async () => {
		const first = await session();
		const second = await session({ file: first.configFile });
		await promote(first);
		await promote(second, "alpha");
		await settle(first);
		await settle(second);
		expect(days(first)).toEqual({ weather: TODAY, alpha: TODAY });
	});

	it.each([
		["not JSON", "{ broken"],
		["a list", "[]"],
		["another shape", '{"pins": []}'],
	])("warns once about a record that is %s, keeps going and does not overwrite it", async (_label, content) => {
		const h = await session();
		fs.writeFileSync(record(h), content);
		await h.emit("session_start");
		expect(h.notices).toHaveLength(1);
		expect(lastNotice(h)).toContain("deferred pin record: Invalid pin record");
		expect(h.notices[0]?.level).toBe("warning");
		await call(h, "weather");
		await call(h, "alpha");
		expect(h.notices).toHaveLength(1);
		await promote(h);
		await settle(h);
		expect(lastNotice(h)).toContain("deferred keep-promotion failed");
		expect(fs.readFileSync(record(h), "utf8")).toBe(content);
	});
});

describe("/deferred pins and unpin", () => {
	const SETTINGS = {
		...PERSIST,
		alwaysActive: ["read", "mine"],
		neverDefer: ["read", "mine", "weather", "goal_update"],
	};
	const RECORD = { pins: { weather: DAYS_AGO_30, alpha: DAYS_AGO_31 } };
	const pinned = () => session({ settings: SETTINGS, pins: RECORD });

	it("lists the held recorded pins with their day, and the alwaysActive entries", async () => {
		const h = await pinned();
		await h.command("pins");
		expect(lastNotice(h)).toBe(
			"# drop with /deferred unpin <name>…; a pin the preset ships comes back with the next configure\n" +
				"read (alwaysActive)\n" +
				"mine (alwaysActive)\n" +
				`weather (recorded, last used ${DAYS_AGO_30})`,
		);
	});

	it("says when there are none", async () => {
		const h = await session();
		await h.command("pins");
		expect(lastNotice(h)).toBe("no pins");
	});

	it("drops names from the record and alwaysActive, from the next session on", async () => {
		const h = await pinned();
		const before = [...h.active];
		await h.command("unpin mine weather alpha ghost goal_update");
		expect(lastNotice(h)).toBe(
			"unpinned: mine, weather, alpha (from the next session; " +
				"a pin the preset ships comes back with the next configure) | not pinned: ghost, goal_update",
		);
		expect(config(h).alwaysActive).toEqual(["read"]);
		// `weather` was never in alwaysActive, so its hand-written guard stays.
		expect(config(h).neverDefer).toEqual(["read", "weather", "goal_update"]);
		expect(days(h)).toEqual({});
		await settle(h);
		await request(h);
		expect([...h.active].sort()).toEqual([...before].sort());
	});

	it("unpins a recorded pin without rewriting a config that has no lists", async () => {
		const h = await session({ pins: { pins: { weather: TODAY } } });
		const before = fs.readFileSync(h.configFile, "utf8");
		await h.command("unpin weather");
		expect(fs.readFileSync(h.configFile, "utf8")).toBe(before);
		await h.command("unpin weather");
		expect(h.notices.at(-1)).toEqual({ text: "not pinned: weather", level: "warning" });
		await restart(h);
		expect(h.active).not.toContain("weather");

		fs.writeFileSync(h.configFile, JSON.stringify({ ...PERSIST, alwaysActive: ["alpha"] }));
		await h.command("unpin alpha");
		expect(config(h)).toEqual({ ...PERSIST, alwaysActive: [] });
	});

	it.each([
		["held", "weather"],
		["lapsed", "alpha"],
	])("does not let the run's settlement undo an unpin of a %s pin", async (_label, name) => {
		const h = await session({ pins: RECORD });
		await promote(h, name);
		await h.command(`unpin ${name}`);
		await settle(h);
		expect(days(h)[name]).toBeUndefined();
		await restart(h);
		expect(h.active).not.toContain(name);
		await promote(h, name);
		await settle(h);
		expect(days(h)[name]).toBe(TODAY);
	});

	it("does not let a settlement record a tool that was unpinned from alwaysActive", async () => {
		const h = await session({ settings: { ...PERSIST, alwaysActive: ["alpha"], blockedTools: ["weather"] } });
		await promote(h, "alpha");
		await h.command("unpin alpha");
		// Loads the config without the pin, keeps the promotion and promotes `weather`.
		await h.command("unblock weather --persist");
		await settle(h);
		expect(days(h)).toEqual({ weather: TODAY });
	});

	it("does not hold what it unpins", async () => {
		const run = await session({ settings: { promotionLifetime: "run" }, pins: RECORD });
		await promote(run, "alpha");
		await run.command("unpin alpha");
		await settle(run);
		expect(run.active).not.toContain("alpha");

		const h = await session();
		await promote(h, "alpha");
		fs.writeFileSync(h.configFile, JSON.stringify({ ...PERSIST, alwaysActive: ["alpha"] }));
		await h.command("unpin alpha");
		await h.command("reload");
		await request(h);
		expect(h.active).not.toContain("alpha");
	});

	it("does not record a promotion again after its pin was dropped", async () => {
		const h = await session();
		await promote(h);
		await settle(h);
		await h.command("unpin weather");
		await settle(h);
		expect(days(h)).toEqual({});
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
