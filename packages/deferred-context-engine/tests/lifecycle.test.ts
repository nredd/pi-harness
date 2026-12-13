import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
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
