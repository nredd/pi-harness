import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
	assertHostIdentity,
	isolateResearchPackages,
	isolateStackHome,
	loadExtension,
	loadFactory,
	resolveHost,
	startStack,
} from "./support.ts";

const launchHome = process.env.HOME;
let home: ReturnType<typeof isolateStackHome>;
beforeAll(() => {
	home = isolateStackHome();
});
afterAll(() => {
	home.cleanup();
});

it("keeps spawn-time HOME while isolating each Pi and XDG fixture", () => {
	expect(process.env.HOME).toBe(launchHome);
	expect(homedir()).toBe(launchHome);
	const fixture = isolateStackHome();
	try {
		expect(process.env.HOME).toBe(launchHome);
		expect(process.env.PI_CODING_AGENT_DIR).toBe(join(fixture.root, "agent"));
		expect(process.env.PI_DEFERRED_TOOLS_CONFIG).toBe(join(fixture.root, "agent/deferred-tools.json"));
		expect(process.env.XDG_CONFIG_HOME).toBe(join(fixture.root, ".config"));
		// Subagent task dirs follow XDG_STATE_HOME (os.tmpdir() as fallback), so they land in the fixture and go with it (#678, #900).
		expect(process.env.XDG_STATE_HOME).toBe(join(fixture.root, "state"));
		expect(tmpdir()).toBe(fixture.root);
		expect(existsSync(tmpdir())).toBe(true);
		expect(fixture.root).not.toBe(home.root);
	} finally {
		fixture.cleanup();
	}
	expect(process.env.PI_CODING_AGENT_DIR).toBe(join(home.root, "agent"));
	expect(process.env.PI_DEFERRED_TOOLS_CONFIG).toBe(join(home.root, "agent/deferred-tools.json"));
	expect(process.env.XDG_CONFIG_HOME).toBe(join(home.root, ".config"));
	expect(tmpdir()).toBe(home.root);
});

it("loads source and compiled extension entries from their manifests", async () => {
	for (const name of ["subagents", "todo", "memory"]) {
		expect(typeof (await loadExtension(name))).toBe("function");
	}
});

it("restores an initially unset agent directory and XDG configuration", () => {
	const previous = { agent: process.env.PI_CODING_AGENT_DIR, xdg: process.env.XDG_CONFIG_HOME };
	delete process.env.PI_CODING_AGENT_DIR;
	delete process.env.XDG_CONFIG_HOME;
	try {
		const fixture = isolateStackHome();
		expect(process.env.PI_CODING_AGENT_DIR).toBe(join(fixture.root, "agent"));
		expect(process.env.XDG_CONFIG_HOME).toBe(join(fixture.root, ".config"));
		fixture.cleanup();
		expect("PI_CODING_AGENT_DIR" in process.env).toBe(false);
		expect("XDG_CONFIG_HOME" in process.env).toBe(false);
		expect(existsSync(fixture.root)).toBe(false);
	} finally {
		for (const [key, value] of [
			["PI_CODING_AGENT_DIR", previous.agent],
			["XDG_CONFIG_HOME", previous.xdg],
		] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

for (const path of ["/usr/bin:/bin", undefined]) {
	it(`puts the failing qmd first on ${path === undefined ? "an unset" : "the inherited"} PATH and restores it`, ({
		onTestFinished,
	}) => {
		const root = makeTestTempDir("pi-research-path-", onTestFinished);
		const previous = process.env.PATH;
		try {
			if (path === undefined) delete process.env.PATH;
			else process.env.PATH = path;
			const restore = isolateResearchPackages(root);
			expect(process.env.PATH).toBe(path === undefined ? join(root, "bin") : `${join(root, "bin")}:${path}`);
			restore();
			expect(process.env.PATH).toBe(path);
			expect("PATH" in process.env).toBe(path !== undefined);
		} finally {
			if (previous === undefined) delete process.env.PATH;
			else process.env.PATH = previous;
		}
	});
}

it("refuses a workspace that resolves its own host copy", ({ onTestFinished }) => {
	const root = realpathSync(makeTestTempDir("pi-host-copy-", onTestFinished));
	const workspace = join(root, "packages/todo");
	const copy = join(workspace, "node_modules/@earendil-works/pi-coding-agent");
	mkdirSync(copy, { recursive: true });
	writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "copy", type: "module" }));
	writeFileSync(
		join(copy, "package.json"),
		JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module", exports: { ".": "./index.js" } }),
	);
	writeFileSync(join(copy, "index.js"), "export {};\n");
	let error: unknown;
	try {
		assertHostIdentity("todo", pathToFileURL(`${root}/`));
	} catch (caught) {
		error = caught;
	}
	expect(error).toBeInstanceOf(Error);
	const { message, cause } = error as Error;
	expect(message).toContain("Host identity check failed for todo: ");
	expect(message).toContain(`Delete '${join(workspace, "node_modules")}/' and use root npm ci.`);
	expect(String(cause)).toBe(
		`Error: @earendil-works/pi-coding-agent: workspace resolved '${join(copy, "index.js")}', stack resolved '${resolveHost("@earendil-works/pi-coding-agent", new URL(import.meta.url))}'`,
	);
});

it("resolves a dual-format host identically through both engines' resolvers", () => {
	const parent = new URL("../../../todo/package.json", import.meta.url);
	const bun = resolveHost("typebox", parent, true);
	expect(bun).toContain(join("node_modules", "typebox"));
	expect(resolveHost("typebox", parent, false)).toBe(bun);
});

it("refuses an extension entry without a default factory", async () => {
	const url = new URL("./fixtures/no-default.ts", import.meta.url);
	await expect(loadFactory(url)).rejects.toThrow(`Extension '${url.href}' has no default factory`);
});

it("refuses a memory entry missing a reset seam", async () => {
	const url = new URL("./fixtures/no-memory-reset.ts", import.meta.url);
	expect(typeof (await loadFactory(url))).toBe("function");
	await expect(loadFactory(url, true)).rejects.toThrow(`Memory isolation requires _resetBaseDir in '${url.href}'`);
});

it("disposes a stack whose startup fails", async () => {
	let cwd: string | undefined;
	let existed = false;
	// Stock Pi reports a throwing extension handler instead of failing the bind, so fail the bind itself.
	vi.spyOn(AgentSession.prototype, "bindExtensions").mockImplementationOnce(async function (this: AgentSession) {
		cwd = this.sessionManager.getCwd();
		existed = existsSync(cwd);
		throw new Error("refused on purpose");
	});
	await expect(startStack({ factories: [] })).rejects.toThrow("refused on purpose");
	expect(existed).toBe(true);
	expect(cwd && existsSync(cwd)).toBe(false);
});
