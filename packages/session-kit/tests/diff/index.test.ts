import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { defaultConfig } from "../../src/config.ts";
import { register } from "../../src/diff/index.ts";

// biome-ignore lint/suspicious/noExplicitAny: fake pi/ctx surface
type Any = any;

let dir: string;
const git = (...a: string[]) =>
	execFileSync("git", a, {
		cwd: dir,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@e",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@e",
		},
	});

beforeEach(({ onTestFinished }) => {
	dir = makeTestTempDir("psk-diffcmd-", onTestFinished);
	git("init", "-q", "-b", "main");
	writeFileSync(join(dir, "a.txt"), "1\n");
	git("add", "-A");
	git("commit", "-q", "-m", "c");
});

function setup(mode: string) {
	let handler: Any;
	const sendMessage = vi.fn();
	register({ registerCommand: (_n: string, c: Any) => (handler = c.handler), sendMessage } as Any, defaultConfig());
	const custom = vi.fn(async (factory: Any) => {
		const view = factory(
			{ terminal: { rows: 20 }, requestRender() {} },
			{ fg: (_c: string, s: string) => s, bg: (_c: string, s: string) => s, bold: (s: string) => s },
			{},
			() => {},
		);
		return view.render(80);
	});
	const ctx = { mode, cwd: dir, ui: { notify: vi.fn(), setStatus: vi.fn(), custom } };
	return { run: (args: string) => handler(args, ctx), ctx, custom, sendMessage };
}

describe("/diff command", () => {
	it("notifies instead of opening an overlay when nothing changed", async () => {
		const { run, ctx, custom } = setup("tui");
		await run("");
		expect(custom).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith("/diff: no changes vs HEAD", "info");
	});

	it("opens a full-width overlay when there are changes, and clears the loading status", async () => {
		writeFileSync(join(dir, "a.txt"), "2\n");
		const { run, ctx, custom } = setup("tui");
		await run("");
		expect(custom).toHaveBeenCalledTimes(1);
		expect((custom.mock.calls[0] as unknown[] | undefined)?.[1]).toMatchObject({
			overlay: true,
			overlayOptions: { width: "100%" },
		});
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("session-kit:diff", undefined);
	});

	it("turns a bad ref into a notify, not a crash", async () => {
		const { run, ctx, custom } = setup("tui");
		await run("nope");
		expect(custom).not.toHaveBeenCalled();
		expect(ctx.ui.notify.mock.calls[0]?.[0]).toMatch(/^\/diff: bad ref "nope"/);
		expect(ctx.ui.notify.mock.calls[0]?.[1]).toBe("error");
	});

	it("rejects extra arguments", async () => {
		const { run, ctx } = setup("tui");
		await run("a b");
		expect(ctx.ui.notify).toHaveBeenCalledWith("usage: /diff [ref]", "warning");
	});

	it("reports a non-repo", async () => {
		const plain = makeTestTempDir("psk-nogit-", onTestFinished);
		const { ctx, custom } = setup("tui");
		ctx.cwd = plain;
		let handler: Any;
		const sendMessage = vi.fn();
		register({ registerCommand: (_n: string, c: Any) => (handler = c.handler), sendMessage } as Any, defaultConfig());
		await handler("", ctx);
		expect(custom).not.toHaveBeenCalled();
		expect(ctx.ui.notify.mock.calls[0]?.[0]).toMatch(/not a git repository/);
	});

	it("says there are no changes outside the TUI on a clean tree", async () => {
		const { run, ctx } = setup("rpc");
		await run("");
		expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith("/diff: no changes", "info");
	});

	describe("outside the TUI", () => {
		beforeEach(() => {
			writeFileSync(join(dir, "a.txt"), "2\n");
			writeFileSync(join(dir, "new.txt"), "n\n");
		});
		afterEach(() => vi.restoreAllMocks());

		it("print mode writes the --stat to stdout (notify is a no-op there)", async () => {
			const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
			const { run, ctx, custom } = setup("print");
			await run("");
			expect(custom).not.toHaveBeenCalled();
			expect(ctx.ui.notify).not.toHaveBeenCalled();
			const text = String(out.mock.calls[0]?.[0]);
			expect(text).toContain("a.txt");
			expect(text).toContain("?? new.txt");
		});

		it("print mode writes errors to stderr", async () => {
			const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
			const { run } = setup("print");
			await run("no-such-ref");
			expect(String(err.mock.calls[0]?.[0])).toMatch(/^\/diff: /);
		});

		it("json mode writes one stderr record, without a session message or stdout", async () => {
			const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
			const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
			const { run, sendMessage } = setup("json");
			await run("");
			expect(out).not.toHaveBeenCalled();
			expect(sendMessage).not.toHaveBeenCalled();
			expect(err).toHaveBeenCalledTimes(1);
			const line = String(err.mock.calls[0]?.[0]);
			expect(line.indexOf("\n")).toBe(line.length - 1);
			expect(JSON.parse(line)).toEqual({
				type: "extension_report",
				customType: "session-kit:diff",
				level: "info",
				content: expect.stringContaining("?? new.txt"),
			});
		});

		it("rpc mode notifies", async () => {
			const { run, ctx } = setup("rpc");
			await run("");
			const [text, level] = ctx.ui.notify.mock.calls[0] as [string, string];
			expect(level).toBe("info");
			expect(text).toContain("a.txt");
		});
	});
});
