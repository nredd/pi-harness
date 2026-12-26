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

const tool = (name: string) => ({ name, description: name, parameters: {} });
const last = (h: FakeHost) => h.notices.at(-1);

describe("/deferred", () => {
	it("routes reports to a claimed inspector and retains RPC and headless fallback", async () => {
		const reports: { title: string; body: string }[] = [];
		const h = await host({}, [tool("a")], {
			events: {
				emit: (channel, value) => {
					if (channel !== "pi-harness:inspector:v1:open") return;
					const payload = value as { title: string; body: string; claim: (handle: unknown) => void };
					reports.push(payload);
					payload.claim({ update() {}, close() {}, closed: Promise.resolve() });
				},
			},
		});
		for (const name of ["blocked", "audit", "status", "config"]) await h.command(name, { hasUI: true, mode: "tui" });
		expect(reports.map((report) => report.title)).toEqual([
			"Deferred blocked tools",
			"Deferred audit",
			"Deferred status",
			"Deferred config",
		]);
		expect(reports[0]?.body).toContain("no blocked tools");
		expect(h.notices).toEqual([]);
		await h.command("blocked", { hasUI: true, mode: "rpc" });
		await h.command("blocked", { hasUI: false });
		expect(h.notices).toHaveLength(2);
		expect(reports).toHaveLength(4);
		const hostWithoutEvents = await host({}, [tool("a")]);
		await hostWithoutEvents.command("blocked", { hasUI: true, mode: "tui" });
		expect(hostWithoutEvents.notices[0]?.text).toContain("no blocked tools");
	});
	it("answers on stderr in print and JSON mode, unless a UI is bound", async ({ onTestFinished }) => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		onTestFinished(() => stderr.mockRestore());
		const h = await host({}, [tool("a")]);
		for (const mode of ["print", "json"]) await h.command("blocked", { hasUI: false, mode });
		expect(stderr.mock.calls).toEqual([
			[expect.stringMatching(/no blocked tools.*\n$/s)],
			[expect.stringMatching(/no blocked tools.*\n$/s)],
		]);
		expect(h.notices).toEqual([]);
		await h.command("blocked", { hasUI: true, mode: "print" });
		expect(h.notices).toHaveLength(1);
		expect(stderr).toHaveBeenCalledTimes(2);
	});
	it("reports status, warning when pins are missing or tools are blocked", async () => {
		const plain = await host({}, [tool("a")]);
		await plain.command("status");
		expect(last(plain)).toMatchObject({ level: "info" });
		expect(last(plain)?.text).toMatch(/^deferred on \| all=/);
		await plain.command(undefined);
		expect(last(plain)?.text).toMatch(/^deferred on/);

		const blocked = await host({ blockedTools: ["bad"], alwaysActive: ["ghost"] }, [tool("bad"), tool("ok")]);
		await blocked.command("status");
		expect(last(blocked)?.level).toBe("warning");
		expect(last(blocked)?.text).toContain("blockedNames=bad");
		expect(last(blocked)?.text).toContain("MISSING PINS: ghost");
		await blocked.command("unblock bad");
		await blocked.command("status");
		expect(last(blocked)?.text).toContain("sessionUnblocked=bad");

		const off = await host({ enabled: false }, [tool("a")]);
		await off.command("status");
		expect(last(off)?.text).toMatch(/^deferred off/);
	});

	it("lists blocked tools and session exemptions", async () => {
		const none = await host({}, [tool("a")]);
		await none.command("blocked");
		expect(last(none)?.text).toContain("no blocked tools");
		const some = await host({ blockedTools: ["bad"] }, [tool("bad")]);
		await some.command("blocked");
		expect(last(some)?.text).toContain("# blocked");
		await some.command("unblock bad");
		await some.command("blocked");
		expect(last(some)?.text).toContain("# session-unblocked");
		const onlySession = await host({ blockedTools: ["bad"] }, [tool("bad")]);
		await onlySession.command("unblock bad");
		await onlySession.command("unblock bad --persist");
		await onlySession.command("blocked");
		expect(last(onlySession)?.text).toBe("# session-unblocked (new session or reload clears): bad");
	});

	it("shows unblock usage with and without blocked names", async () => {
		const none = await host({}, [tool("a")]);
		await none.command("unblock");
		expect(last(none)).toMatchObject({ level: "warning" });
		expect(last(none)?.text).toContain("no blocked tools right now");
		const some = await host({ blockedTools: ["bad"] }, [tool("bad")]);
		await some.command("unblock");
		expect(last(some)?.text).toContain("# blocked names");
	});

	it("unblocks for the session and persists removals", async () => {
		const h = await host({ blockedTools: ["bad", "worse"] }, [tool("bad"), tool("worse")]);
		await h.command("unblock bad");
		expect(last(h)?.text).toContain("session unblock");
		expect(h.active).toContain("bad");
		await h.command("unblock worse --persist");
		expect(last(h)?.text).toContain("persist removed from blockedTools: worse");
		expect(JSON.parse(fs.readFileSync(h.configFile, "utf8")).blockedTools).toEqual(["bad"]);
		await h.command("unblock ghost --persist");
		expect(last(h)?.text).toContain("not in blockedTools: ghost");
		h.active = h.active.filter((name) => name !== "bad");
		h.setActiveTools = () => undefined;
		await h.command("unblock bad --persist");
		expect(last(h)?.level).toBe("error");
	});

	it("applies, reloads and reports the config path", async () => {
		const h = await host({ blockedTools: ["bad"] }, [tool("bad"), tool("a")]);
		await h.command("apply");
		expect(last(h)?.text).toMatch(/^deferred applied\. active=/);
		fs.writeFileSync(
			h.configFile,
			JSON.stringify({ replaceAlwaysActive: true, replaceNeverDefer: true, blockedTools: ["a"] }),
		);
		h.notices.length = 0;
		await h.command("reload");
		expect(h.notices.map((n) => n.level)).toEqual(["warning", "warning", "warning", "info"]);
		await h.command("config");
		expect(last(h)?.text).toBe(`config: ${h.configFile}`);
		fs.writeFileSync(h.configFile, "{ broken");
		await h.command("reload");
		expect(last(h)).toMatchObject({ level: "error" });
		expect(last(h)?.text).toContain("deferred error:");
		await h.command("bogus");
		expect(last(h)).toMatchObject({ level: "warning" });
		expect(last(h)?.text).toContain("usage: /deferred");
	});

	it("audits native and legacy prompts, with and without host helpers", async () => {
		const h = await host({}, [tool("a")]);
		const files = [
			{ path: "/a", content: "x" },
			{ path: "/b", content: "x" },
		];
		await h.command("audit", {
			getSystemPromptOptions: () => ({ sections: {}, contextFiles: files, skills: [] }),
			getSystemPrompt: () => "prompt",
		});
		expect(last(h)?.text).toContain("context-files=2→1");
		await h.command("audit", { getSystemPromptOptions: () => ({ skills: [] }), getSystemPrompt: () => "prompt" });
		expect(last(h)?.text).toContain("duplicate-context=");
		await h.command("audit", { getSystemPromptOptions: () => undefined });
		expect(last(h)?.text).toContain("prompt=0→0");
		await h.command("audit", { getSystemPromptOptions: () => ({ sections: {} }), getSystemPrompt: () => "p" });
		expect(last(h)?.text).toContain("context-files=0→0");
		await h.command("audit");
		expect(last(h)?.text).toContain("schemas=");
	});
});
