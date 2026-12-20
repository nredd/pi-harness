import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WITHHELD_TOOLS_CHANNEL } from "../src/index.ts";
import { createHost, type FakeHost } from "./fixtures/fake-host.ts";

const hosts: FakeHost[] = [];
const host = async (...args: Parameters<typeof createHost>): Promise<FakeHost> => {
	const created = await createHost(...args);
	hosts.push(created);
	return created;
};
afterEach(() => {
	vi.unstubAllEnvs();
	for (const created of hosts.splice(0)) created.cleanup();
});

const tool = (name: string, description = name) => ({ name, description, parameters: {} });
const SESSION = { promotionLifetime: "session" };
const PERSIST = { promotionLifetime: "persist" };
const lastNotice = (h: FakeHost) => h.notices.at(-1);

/** Start a session-lifetime host with `weather` promoted and ready for the keep-pinned prompt. */
async function promoted(config: Record<string, unknown> = SESSION) {
	const h = await host(config, [tool("weather", "forecast lookup"), tool("alpha")]);
	await h.run("promote_tools", { names: ["weather"] });
	return h;
}

describe("prompt options resolution", () => {
	it("falls back to the host helper for prompt options, tolerating bad helpers", async () => {
		const skills = [{ name: "s", description: "d", filePath: "/s/SKILL.md" }];
		const h = await host({}, [tool("a")]);
		await h.emit("before_agent_start", { systemPrompt: "base" }, { getSystemPromptOptions: () => ({ skills }) });
		expect((await h.run("list_capabilities", { kind: "skill" })).details.count).toBe(1);
		await h.emit("before_agent_start", { systemPrompt: "base" }, { getSystemPromptOptions: () => "nope" });
		expect((await h.run("list_capabilities", { kind: "skill" })).details.count).toBe(0);
		await h.emit(
			"before_agent_start",
			{ systemPrompt: "base" },
			{
				getSystemPromptOptions: () => {
					throw new Error("no options");
				},
			},
		);
		await h.emit("before_agent_start", { systemPrompt: "base" }, { getSystemPromptOptions: () => undefined });
		await h.emit("before_agent_start", { systemPrompt: "base" }, {});
		await h.emit("before_agent_start", { systemPrompt: "base", systemPromptOptions: "bad" }, { ui: undefined });
	});

	it("keeps visible skills when deferral is off and ignores a missing skill list", async () => {
		const h = await host({ enabled: false }, [tool("a")]);
		const skills = [
			{ name: "shown", description: "d", filePath: "/s/a/SKILL.md" },
			{ name: "hidden", description: "d", filePath: "/s/b/SKILL.md", hide: true },
		];
		expect(
			await h.emit("before_agent_start", { systemPrompt: "base", systemPromptOptions: { sections: {}, skills } }),
		).toEqual({});
		expect((await h.run("list_capabilities", { kind: "skill" })).details.count).toBe(1);
		await h.emit("before_agent_start", { systemPrompt: "base", systemPromptOptions: { sections: {} } });
		expect((await h.run("list_capabilities", { kind: "skill" })).details.count).toBe(0);
	});

	it("omits the deferred blurb when nothing is deferred", async () => {
		const h = await host({ deferByDefault: false, toolPriority: ["a"] }, [tool("a")]);
		const out = (await h.emit("before_agent_start", { systemPrompt: "base" })) as { systemPrompt: string };
		expect(out.systemPrompt).not.toContain("<deferred_tools>");
		expect(out.systemPrompt).toContain("dce_tool_priority");
	});
});

describe("disabled deferral", () => {
	it("leaves requests, settlement and tool calls alone", async () => {
		const h = await host({ enabled: false, blockedTools: ["a"] }, [tool("a")]);
		expect(await h.emit("context_with_system", { messages: [] })).toBeUndefined();
		expect(await h.emit("before_provider_request", { payload: {} })).toBeUndefined();
		expect(await h.emit("tool_call", { toolName: "a" })).toBeUndefined();
		expect(await h.emit("agent_settled")).toBeUndefined();
		expect(await h.emit("agent_end", {})).toBeUndefined();
	});

	it("blocks configured tools and reshapes provider payloads when enabled", async () => {
		const h = await host({ blockedTools: ["bad"], alwaysActive: ["a"], toolPriority: ["a"] }, [tool("bad"), tool("a")]);
		expect(await h.emit("tool_call", { toolName: "bad" })).toMatchObject({ block: true });
		expect(await h.emit("tool_call", { toolName: "a" })).toBeUndefined();
		const payload = { tools: [{ name: "bad" }, { name: "a" }] };
		expect(await h.emit("before_provider_request", { payload })).toEqual({ tools: [{ name: "a" }] });
		expect(await h.emit("before_provider_request", { payload: { other: 1 } })).toBeUndefined();
	});
});

describe("keep-promotion prompt", () => {
	it("pins a promoted tool once the user confirms", async () => {
		const h = await promoted();
		h.ui.confirm = async () => true;
		await h.emit("agent_settled");
		expect(lastNotice(h)?.text).toBe("pinned alwaysActive: weather");
		expect(JSON.parse(fs.readFileSync(h.configFile, "utf8")).alwaysActive).toEqual(["weather"]);
		await h.emit("agent_settled");
		expect(h.notices).toHaveLength(1);
	});

	it("says so when the tool was already pinned on disk", async () => {
		const h = await promoted();
		h.ui.confirm = async () => {
			fs.writeFileSync(h.configFile, JSON.stringify({ ...SESSION, alwaysActive: ["weather"] }));
			return true;
		};
		await h.emit("agent_settled");
		expect(lastNotice(h)?.text).toBe("already pinned: weather");
	});

	it("does nothing when declined, without a UI, or when the pin is already configured", async () => {
		const declined = await promoted();
		declined.ui.confirm = async () => false;
		await declined.emit("agent_settled");
		expect(declined.notices).toHaveLength(0);
		const headless = await promoted();
		headless.ui.confirm = async () => true;
		await headless.emit("agent_settled", {}, { hasUI: false });
		expect(headless.notices).toHaveLength(0);
		const noConfirm = await promoted();
		await noConfirm.emit("agent_settled");
		const pinned = await promoted({ ...SESSION, alwaysActive: ["weather"] });
		pinned.ui.confirm = async () => true;
		await pinned.emit("agent_settled");
		expect(pinned.notices).toHaveLength(0);
	});

	it("reports a failing save and stays quiet when the session changed meanwhile", async () => {
		const failing = await promoted();
		failing.ui.confirm = async () => {
			fs.writeFileSync(failing.configFile, "{ broken");
			return true;
		};
		await failing.emit("agent_settled");
		expect(lastNotice(failing)).toMatchObject({ level: "error" });
		expect(lastNotice(failing)?.text).toContain("deferred keep-promotion failed");

		const stale = await promoted();
		stale.ui.confirm = async () => {
			await stale.emit("session_shutdown");
			throw new Error("dialog closed");
		};
		await stale.emit("agent_settled");
		expect(stale.notices).toHaveLength(0);
	});

	it("abandons the prompt when state changes while it is open", async () => {
		const closed = await promoted();
		closed.ui.confirm = async () => {
			await closed.emit("session_start");
			return true;
		};
		await closed.emit("agent_settled");
		expect(closed.notices.filter((n) => n.text.includes("pinned"))).toHaveLength(0);

		const demoted = await promoted();
		demoted.ui.confirm = async () => {
			await demoted.run("demote_tools", { names: ["weather"] });
			return true;
		};
		await demoted.emit("agent_settled");
		expect(demoted.notices).toHaveLength(0);

		const disabled = await promoted();
		disabled.ui.confirm = async () => {
			fs.writeFileSync(disabled.configFile, JSON.stringify({ ...SESSION, enabled: false }));
			void disabled.command("reload");
			return true;
		};
		await disabled.emit("agent_settled");
		expect(disabled.notices.filter((n) => n.text.includes("pinned"))).toHaveLength(0);
	});

	it("abandons the prompt when the session changes during reconciliation", async () => {
		for (const mode of ["session_start", "disable"] as const) {
			const h = await promoted();
			h.ui.confirm = async () => {
				let fired = false;
				h.onRead = () => {
					if (fired) return;
					fired = true;
					if (mode === "session_start") void h.emit("session_start");
					else {
						fs.writeFileSync(h.configFile, JSON.stringify({ ...SESSION, enabled: false }));
						void h.command("reload");
					}
				};
				return true;
			};
			await h.emit("agent_settled");
			expect(h.notices.filter((n) => n.text.includes("pinned"))).toHaveLength(0);
		}
	});

	it("drops the prompt when the session changes before the dialog opens", async () => {
		for (const mode of ["session_start", "disable"] as const) {
			const h = await promoted();
			h.ui.confirm = async () => true;
			let fired = false;
			h.onRead = () => {
				if (fired) return;
				fired = true;
				if (mode === "session_start") void h.emit("session_start");
				else {
					fs.writeFileSync(h.configFile, JSON.stringify({ ...SESSION, enabled: false }));
					void h.command("reload");
				}
			};
			await h.emit("agent_settled");
			expect(h.notices.filter((n) => n.text.includes("pinned"))).toHaveLength(0);
		}
	});

	it("keeps the revision check after pinning", async () => {
		const h = await promoted();
		h.ui.confirm = async () => true;
		let fired = false;
		h.onRead = () => {
			if (fired || !fs.readFileSync(h.configFile, "utf8").includes("weather")) return;
			fired = true;
			void h.emit("session_start");
		};
		await h.emit("agent_settled");
		expect(h.notices.filter((n) => n.text.includes("pinned"))).toHaveLength(0);
	});
});

describe("auto-persist promotions", () => {
	it("pins promoted tools automatically without calling confirm and mirrors neverDefer", async () => {
		const h = await promoted({ ...PERSIST, alwaysActive: [], neverDefer: [] });
		const confirm = vi.fn(async () => false);
		h.ui.confirm = confirm;
		await h.emit("agent_settled");
		expect(confirm).not.toHaveBeenCalled();
		expect(lastNotice(h)?.text).toBe("pinned alwaysActive: weather");
		const saved = JSON.parse(fs.readFileSync(h.configFile, "utf8"));
		expect(saved.alwaysActive).toEqual(["weather"]);
		expect(saved.neverDefer).toEqual(["weather"]);
		await h.emit("agent_settled");
		expect(h.notices).toHaveLength(1);
	});

	it("persists without a UI or confirm hook and reports already-pinned tools", async () => {
		const headless = await promoted(PERSIST);
		await headless.emit("agent_settled", {}, { hasUI: false });
		expect(JSON.parse(fs.readFileSync(headless.configFile, "utf8")).alwaysActive).toEqual(["weather"]);

		const noUi = await promoted(PERSIST);
		await noUi.emit("agent_settled", {}, { ui: undefined });
		expect(JSON.parse(fs.readFileSync(noUi.configFile, "utf8")).alwaysActive).toEqual(["weather"]);

		const already = await promoted(PERSIST);
		fs.writeFileSync(already.configFile, JSON.stringify({ ...PERSIST, alwaysActive: ["weather"] }));
		await already.emit("agent_settled");
		expect(lastNotice(already)?.text).toBe("already pinned: weather");
	});

	it("preserves blocking safety and excludes neverDefer-only, spine, demoted, or departed tools", async () => {
		const blocked = await host(
			{ ...PERSIST, blockedTools: ["dangerous"], alwaysActive: [], neverDefer: ["goal_update"] },
			[tool("dangerous"), tool("goal_update"), tool("weather")],
		);
		await blocked.command("unblock dangerous");
		await blocked.run("promote_tools", { names: ["search_tools", "goal_update", "weather"] });
		await blocked.emit("agent_settled");
		const saved = JSON.parse(fs.readFileSync(blocked.configFile, "utf8"));
		expect(saved.alwaysActive).toEqual(["weather"]);
		expect(saved.neverDefer).toEqual(["goal_update", "weather"]);

		const demoted = await promoted(PERSIST);
		await demoted.run("demote_tools", { names: ["weather"] });
		await demoted.emit("agent_settled");
		expect(demoted.notices).toHaveLength(0);
		expect(JSON.parse(fs.readFileSync(demoted.configFile, "utf8")).alwaysActive).toBeUndefined();

		const departed = await promoted(PERSIST);
		departed.tools.splice(
			departed.tools.findIndex((entry) => entry.name === "weather"),
			1,
		);
		departed.active = departed.active.filter((name) => name !== "weather");
		await departed.emit("agent_settled");
		expect(departed.notices).toHaveLength(0);
		expect(JSON.parse(fs.readFileSync(departed.configFile, "utf8")).alwaysActive).toBeUndefined();
	});

	it("does not mutate global pins during delegated subagent child activations", async () => {
		const key = Symbol.for("pi-subagents:child-session-context");
		const globals = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<boolean> };
		const previous = globals[key];
		const storage = new AsyncLocalStorage<boolean>();
		globals[key] = storage;
		try {
			const child = await storage.run(true, () => promoted(PERSIST));
			await child.emit("agent_settled", {}, { hasUI: false });
			expect(child.notices).toHaveLength(0);
			expect(JSON.parse(fs.readFileSync(child.configFile, "utf8")).alwaysActive).toBeUndefined();
			expect(child.active).toContain("weather");
		} finally {
			if (previous === undefined) delete globals[key];
			else globals[key] = previous;
		}
	});

	it("reports save failures, preserves the active deny-list, and retries after recovery", async () => {
		const locked = await host({ ...PERSIST, blockedTools: ["dangerous"] }, [tool("weather"), tool("dangerous")]);
		await locked.run("promote_tools", { names: ["weather"] });
		const lockFile = `${locked.configFile}.lock`;
		fs.writeFileSync(lockFile, "{}");
		await locked.emit("agent_settled");
		expect(lastNotice(locked)).toMatchObject({ level: "error" });
		expect(lastNotice(locked)?.text).toContain("deferred keep-promotion failed");
		expect(await locked.emit("tool_call", { toolName: "dangerous" })).toMatchObject({ block: true });

		fs.unlinkSync(lockFile);
		await locked.emit("agent_settled");
		expect(lastNotice(locked)).toMatchObject({ level: "info", text: "pinned alwaysActive: weather" });
		expect(JSON.parse(fs.readFileSync(locked.configFile, "utf8")).alwaysActive).toEqual(["weather"]);

		const silentFail = await promoted(PERSIST);
		fs.writeFileSync(silentFail.configFile, "{ broken");
		await silentFail.emit("agent_settled", {}, { ui: undefined });
		expect(silentFail.notices).toHaveLength(0);
	});

	it("respects live on-disk blocks, guards, and opt-outs without misleading notifications", async () => {
		const cases: Record<string, unknown>[] = [
			{ ...PERSIST, blockedTools: ["weather"], alwaysActive: [], neverDefer: [] },
			{ ...PERSIST, blockedPrefixes: ["weath"], alwaysActive: [], neverDefer: [] },
			{ ...PERSIST, alwaysActive: [], neverDefer: ["weather"] },
			{ ...PERSIST, enabled: false, alwaysActive: [], neverDefer: [] },
			{ promotionLifetime: "session", alwaysActive: [], neverDefer: [] },
			{ promotionLifetime: "run", alwaysActive: [], neverDefer: [] },
		];
		for (const onDisk of cases) {
			const h = await promoted({ ...PERSIST, alwaysActive: [], neverDefer: [] });
			const before = JSON.stringify(onDisk);
			fs.writeFileSync(h.configFile, before);
			await h.emit("agent_settled");
			expect(h.notices).toHaveLength(0);
			expect(fs.readFileSync(h.configFile, "utf8")).toBe(before);
			if (onDisk.promotionLifetime === "run") expect(h.active).not.toContain("weather");
		}

		const partial = await host({ ...PERSIST, alwaysActive: [], neverDefer: [] }, [tool("weather"), tool("dangerous")]);
		await partial.run("promote_tools", { names: ["weather", "dangerous"] });
		fs.writeFileSync(
			partial.configFile,
			JSON.stringify({ ...PERSIST, blockedTools: ["dangerous"], alwaysActive: [], neverDefer: [] }),
		);
		await partial.emit("agent_settled");
		expect(lastNotice(partial)).toMatchObject({ level: "info", text: "pinned alwaysActive: weather" });
		expect(JSON.parse(fs.readFileSync(partial.configFile, "utf8")).alwaysActive).toEqual(["weather"]);
		expect(await partial.emit("tool_call", { toolName: "dangerous" })).toMatchObject({ block: true });

		const confirmedBlocked = await promoted({ ...SESSION, alwaysActive: [], neverDefer: [] });
		confirmedBlocked.ui.confirm = async () => {
			fs.writeFileSync(
				confirmedBlocked.configFile,
				JSON.stringify({ ...SESSION, blockedTools: ["weather"], alwaysActive: [], neverDefer: [] }),
			);
			return true;
		};
		await confirmedBlocked.emit("agent_settled");
		expect(confirmedBlocked.notices).toHaveLength(0);
		expect(JSON.parse(fs.readFileSync(confirmedBlocked.configFile, "utf8")).alwaysActive).toEqual([]);

		const confirmedMirrored = await host({ ...SESSION, blockedTools: ["other"], alwaysActive: [], neverDefer: [] }, [
			tool("weather"),
			tool("other"),
		]);
		await confirmedMirrored.run("promote_tools", { names: ["weather"] });
		confirmedMirrored.ui.confirm = async () => {
			fs.writeFileSync(
				confirmedMirrored.configFile,
				JSON.stringify({
					...SESSION,
					blockedTools: ["other"],
					alwaysActive: ["weather"],
					neverDefer: ["weather"],
				}),
			);
			await confirmedMirrored.command("unblock other --persist");
			return true;
		};
		await confirmedMirrored.emit("agent_settled");
		expect(lastNotice(confirmedMirrored)).toMatchObject({ level: "info", text: "already pinned: weather" });
	});

	it("respects a lifetime reload during reconciliation or confirm decline", async () => {
		for (const nextLifetime of ["run", "session"] as const) {
			const h = await host({ ...PERSIST, blockedTools: ["other"] }, [tool("weather"), tool("other")]);
			await h.run("promote_tools", { names: ["weather"] });
			let fired = false;
			h.onRead = () => {
				if (fired) return;
				fired = true;
				fs.writeFileSync(h.configFile, JSON.stringify({ promotionLifetime: nextLifetime, blockedTools: ["other"] }));
				void h.command("unblock other --persist");
			};
			await h.emit("agent_settled");
			expect(h.notices.filter((n) => n.text.includes("pinned"))).toHaveLength(0);
			expect(JSON.parse(fs.readFileSync(h.configFile, "utf8")).alwaysActive).toBeUndefined();
			if (nextLifetime === "run") expect(h.active).not.toContain("weather");
			else expect(h.active).toContain("weather");
		}

		const headlessSession = await host({ ...PERSIST, blockedTools: ["other"] }, [tool("weather"), tool("other")]);
		await headlessSession.run("promote_tools", { names: ["weather"] });
		let headlessFired = false;
		headlessSession.onRead = () => {
			if (headlessFired) return;
			headlessFired = true;
			fs.writeFileSync(
				headlessSession.configFile,
				JSON.stringify({ promotionLifetime: "session", blockedTools: ["other"] }),
			);
			void headlessSession.command("unblock other --persist");
		};
		await headlessSession.emit("agent_settled", {}, { hasUI: false });
		expect(headlessSession.notices.filter((n) => n.text.includes("pinned"))).toHaveLength(0);
		expect(headlessSession.active).toContain("weather");

		const declinedToRun = await host({ ...SESSION, blockedTools: ["other"] }, [tool("weather"), tool("other")]);
		await declinedToRun.run("promote_tools", { names: ["weather"] });
		declinedToRun.ui.confirm = async () => {
			fs.writeFileSync(declinedToRun.configFile, JSON.stringify({ promotionLifetime: "run", blockedTools: ["other"] }));
			await declinedToRun.command("unblock other --persist");
			return false;
		};
		await declinedToRun.emit("agent_settled");
		expect(declinedToRun.active).not.toContain("weather");
		expect(JSON.parse(fs.readFileSync(declinedToRun.configFile, "utf8")).alwaysActive).toBeUndefined();
	});
});

describe("run-scoped promotions", () => {
	it("resets promotions at settlement and on the final agent_end", async () => {
		const h = await host({}, [tool("weather", "forecast lookup")]);
		await h.run("promote_tools", { names: ["weather"] });
		await h.emit("agent_settled");
		expect(h.active).not.toContain("weather");
		await h.run("promote_tools", { names: ["weather"] });
		await h.emit("agent_end", { willContinue: true });
		expect(h.active).toContain("weather");
		await h.emit("agent_end", { willContinue: false });
		expect(h.active).not.toContain("weather");
		await h.run("promote_tools", { names: ["weather"] });
		await h.emit("agent_end", {}, { isIdle: () => false });
		expect(h.active).toContain("weather");
		await h.emit("agent_end", {}, { isIdle: () => true });
		expect(h.active).not.toContain("weather");
		await h.run("promote_tools", { names: ["weather"] });
		await h.emit("agent_end", undefined, undefined);
	});
});

describe("pins an extension manages itself", () => {
	const REQUEST = ["before_agent_start", "context_with_system", "before_provider_request"];
	const PINNED = { replaceAlwaysActive: true, alwaysActive: ["goal_tool"], neverDefer: ["goal_tool"] };

	/** A host whose `goal_tool` owner answers the withheld question while `state.withheld`. */
	async function owned(config: Record<string, unknown>) {
		const state = { withheld: true, asked: [] as string[] };
		const events = {
			emit: (channel: string, data: unknown) => {
				const query = data as { version: number; names: Set<string> };
				state.asked.push(`${channel}@${query.version}`);
				if (state.withheld) query.names.add("goal_tool");
			},
		};
		const h = await host(config, [tool("goal_tool"), tool("alpha")], { start: false, events });
		// `defaultActive: false`: registered, never activated on registration.
		h.active = h.active.filter((name) => name !== "goal_tool");
		await h.emit("session_start");
		return { h, state };
	}

	async function turn(h: FakeHost): Promise<string[]> {
		for (const name of REQUEST) await h.emit(name, { messages: [], payload: {} });
		return [...h.active];
	}

	it("leaves a withheld pin inactive on every request and follows its owner", async () => {
		const { h, state } = await owned(PINNED);
		expect(new Set(state.asked)).toEqual(new Set(["pi-harness:deferred-tools:v1:withheld@1"]));
		expect(WITHHELD_TOOLS_CHANNEL).toBe("pi-harness:deferred-tools:v1:withheld");
		const idle = await turn(h);
		expect(idle).not.toContain("goal_tool");
		expect(await turn(h)).toEqual(idle);

		// A goal starts: the owner activates its tool and the engine keeps it.
		state.withheld = false;
		h.active = [...h.active, "goal_tool"];
		const running = await turn(h);
		expect(running).toEqual([...idle, "goal_tool"]);
		expect(await turn(h)).toEqual(running);

		// The goal ends: the owner removes its tool and nothing forces it back.
		state.withheld = true;
		h.active = h.active.filter((name) => name !== "goal_tool");
		expect(await turn(h)).toEqual(idle);
		expect(await turn(h)).toEqual(idle);

		// Reload and resume start from the registration default again.
		await h.emit("session_start");
		expect(await turn(h)).toEqual(idle);
	});

	it("forces the pin when nobody withholds it and leaves an unpinned tool to its owner", async () => {
		const { h, state } = await owned(PINNED);
		state.withheld = false;
		expect(await turn(h)).toContain("goal_tool");

		const unpinned = await owned({ neverDefer: ["goal_tool"] });
		const idle = await turn(unpinned.h);
		expect(idle).not.toContain("goal_tool");
		unpinned.state.withheld = false;
		unpinned.h.active = [...unpinned.h.active, "goal_tool"];
		expect(await turn(unpinned.h)).toEqual([...idle, "goal_tool"]);
		unpinned.h.active = unpinned.h.active.filter((name) => name !== "goal_tool");
		expect(await turn(unpinned.h)).toEqual(idle);
	});

	const CAUTION =
		"CAUTION: alwaysActive pins withheld tools=[goal_tool] -- each is activated only by its own extension, " +
		"so the pin does nothing while it is withheld. Remove the pin; neverDefer alone keeps a tool from being deferred";
	const cautions = (h: FakeHost) => h.notices.filter((notice) => notice.text.includes("alwaysActive pins withheld"));

	it("warns about a withheld pin once per session start, on reload and in status", async () => {
		const { h, state } = await owned(PINNED);
		expect(cautions(h)).toEqual([{ text: CAUTION, level: "warning" }]);
		await turn(h);
		await turn(h);
		expect(cautions(h)).toHaveLength(1);

		await h.command("status");
		expect(lastNotice(h)).toMatchObject({ level: "warning" });
		expect(lastNotice(h)?.text).toContain(" | withheldPins=goal_tool");
		await h.command("reload");
		expect(cautions(h)).toHaveLength(2);
		await h.emit("session_start");
		expect(cautions(h)).toHaveLength(3);

		// A goal runs: the pin and its owner agree, so status has nothing to report.
		state.withheld = false;
		await h.command("status");
		expect(lastNotice(h)).toMatchObject({ level: "info" });
		expect(lastNotice(h)?.text).not.toContain("withheldPins");
	});

	it("stays quiet when the pin is not withheld, not configured or deferral is off", async () => {
		const free = await owned(PINNED);
		free.h.notices.length = 0;
		free.state.withheld = false;
		await free.h.emit("session_start");
		await free.h.command("reload");
		expect(cautions(free.h)).toEqual([]);

		const unpinned = await owned({ neverDefer: ["goal_tool"] });
		await unpinned.h.command("status");
		expect(unpinned.h.notices.map((notice) => notice.text).join("\n")).not.toMatch(/withheld/i);

		const off = await owned({ ...PINNED, enabled: false });
		await off.h.command("status");
		expect(off.h.notices.map((notice) => notice.text).join("\n")).not.toMatch(/withheld/i);
		expect(off.state.asked).toEqual([]);
	});
});
