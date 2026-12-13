import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	bunEntrypoint,
	detectAgentConfigKind,
	inferKindFromInstallPath,
	readConfigText,
	standardConfigPaths,
	userConfigPath,
} from "../src/config-paths.ts";
import { readOnlyFlags } from "../src/fs-flags.ts";

const ENV = [
	"PI_DEFERRED_TOOLS_CONFIG",
	"OMP_DEFERRED_TOOLS_CONFIG",
	"PI_CONFIG_DIR",
	"OMP_CONFIG_DIR",
	"PI_CODING_AGENT_DIR",
];
let home: string;

beforeEach(() => {
	home = makeTestTempDir("dce-paths-", onTestFinished);
	for (const key of ENV) vi.stubEnv(key, undefined);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	vi.spyOn(process, "argv", "get").mockReturnValue(["/usr/bin/node", "/work/script.js"]);
});

afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(home, { recursive: true, force: true });
});

describe("standardConfigPaths / inferKindFromInstallPath", () => {
	it("uses the real home by default and infers the host from the install path", () => {
		expect(standardConfigPaths().pi).toBe(path.join(home, ".pi", "agent", "deferred-tools.json"));
		expect(standardConfigPaths("/h").omp).toBe("/h/.omp/agent/deferred-tools.json");
		expect(inferKindFromInstallPath("/h/.omp/x")).toBe("omp");
		expect(inferKindFromInstallPath("C:\\Users\\a\\.pi\\x")).toBe("pi");
		expect(inferKindFromInstallPath("/elsewhere")).toBe("unknown");
		expect(inferKindFromInstallPath("")).toBe("unknown");
		expect(inferKindFromInstallPath()).toBe("unknown");
	});
});

describe("detectAgentConfigKind", () => {
	it("reads only the executable and entrypoint", () => {
		expect(detectAgentConfigKind()).toBe("unknown");
		expect(detectAgentConfigKind(["node", "/bin/omp.js"], "/usr/bin/node")).toBe("omp");
		expect(detectAgentConfigKind(["node", "/bin/zmp"], "/usr/bin/node")).toBe("omp");
		expect(detectAgentConfigKind(["x", "/bin/pi.ts"], "/usr/bin/node")).toBe("pi");
		expect(detectAgentConfigKind("not-an-array", "/usr/bin/pi.exe")).toBe("pi");
		expect(detectAgentConfigKind([5, ""], "")).toBe("unknown");
		expect(detectAgentConfigKind(["node", "script", "omp"], "/usr/bin/node")).toBe("unknown");
	});

	it("honours the Bun entrypoint and tolerates a hostile Bun global", () => {
		expect(bunEntrypoint({ Bun: { main: "/opt/omp" } })).toEqual(["omp"]);
		expect(bunEntrypoint({ Bun: {} })).toEqual([]);
		expect(bunEntrypoint({})).toEqual([]);
		const hostile = {
			get Bun(): never {
				throw new Error("hostile");
			},
		};
		expect(bunEntrypoint(hostile)).toEqual([]);
		expect(Array.isArray(bunEntrypoint())).toBe(true);
	});
});

describe("readConfigText", () => {
	it("reads regular files and refuses a FIFO without blocking", () => {
		const file = path.join(home, "c.json");
		fs.writeFileSync(file, "{}");
		expect(readConfigText(file)).toBe("{}");
		const fifo = path.join(home, "c.fifo");
		execFileSync("mkfifo", [fifo]);
		expect(() => readConfigText(fifo)).toThrow(/not a regular file/);
	});

	it("builds read-only flags with or without O_NONBLOCK", () => {
		expect(readOnlyFlags({ O_RDONLY: 0, O_NONBLOCK: 4 })).toBe(4);
		expect(readOnlyFlags({ O_RDONLY: 0 })).toBe(0);
		expect(readOnlyFlags()).toBe(fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
	});
});

describe("userConfigPath", () => {
	const piPath = () => path.join(home, ".pi", "agent", "deferred-tools.json");
	const ompPath = () => path.join(home, ".omp", "agent", "deferred-tools.json");

	it("prefers the explicit override variables", () => {
		vi.stubEnv("OMP_DEFERRED_TOOLS_CONFIG", "/o.json");
		expect(userConfigPath()).toBe("/o.json");
		vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", "/p.json");
		expect(userConfigPath()).toBe("/p.json");
	});

	it("resolves config directories, nested first, flat when only it exists", () => {
		const root = path.join(home, "cfg");
		fs.mkdirSync(root, { recursive: true });
		vi.stubEnv("PI_CONFIG_DIR", root);
		expect(userConfigPath()).toBe(path.join(root, "agent", "deferred-tools.json"));
		fs.writeFileSync(path.join(root, "deferred-tools.json"), "{}");
		expect(userConfigPath()).toBe(path.join(root, "deferred-tools.json"));
		fs.mkdirSync(path.join(root, "agent"));
		fs.writeFileSync(path.join(root, "agent", "deferred-tools.json"), "{}");
		expect(userConfigPath()).toBe(path.join(root, "agent", "deferred-tools.json"));
		vi.stubEnv("PI_CONFIG_DIR", undefined);
		vi.stubEnv("OMP_CONFIG_DIR", root);
		expect(userConfigPath()).toBe(path.join(root, "agent", "deferred-tools.json"));
		vi.stubEnv("PI_CONFIG_DIR", "");
		expect(userConfigPath()).toBe(path.join(root, "agent", "deferred-tools.json"));
	});

	it("resolves the agent directory override in each spelling", () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", "/agent");
		expect(userConfigPath()).toBe("/agent/deferred-tools.json");
		vi.stubEnv("PI_CODING_AGENT_DIR", "~");
		expect(userConfigPath()).toBe(path.join(home, "deferred-tools.json"));
		vi.stubEnv("PI_CODING_AGENT_DIR", "~/profile");
		expect(userConfigPath()).toBe(path.join(home, "profile", "deferred-tools.json"));
		vi.stubEnv("PI_CODING_AGENT_DIR", pathToFileURL(path.join(home, "u")).href);
		expect(userConfigPath()).toBe(path.join(home, "u", "deferred-tools.json"));
		const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
		Object.defineProperty(process, "platform", { value: "win32" });
		try {
			vi.stubEnv("PI_CODING_AGENT_DIR", "~\\profile");
			expect(userConfigPath()).toBe(path.join(home, "profile", "deferred-tools.json"));
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("falls back to the install path, the binary name, settings, existing files, then Pi", () => {
		expect(userConfigPath("/x/.omp/pkg")).toBe(ompPath());
		expect(userConfigPath("/x/.pi/pkg")).toBe(piPath());
		vi.spyOn(process, "argv", "get").mockReturnValue(["/bin/omp", "x"]);
		expect(userConfigPath()).toBe(ompPath());
		vi.spyOn(process, "argv", "get").mockReturnValue(["/bin/node", "x"]);
		expect(userConfigPath()).toBe(piPath());

		const settings = (dir: string, text: string) => {
			fs.mkdirSync(path.join(home, dir, "agent"), { recursive: true });
			fs.writeFileSync(path.join(home, dir, "agent", "settings.json"), text);
		};
		settings(".omp", '{"packages":["npm:pi-deferred-context-engine"]}');
		expect(userConfigPath()).toBe(ompPath());
		settings(".pi", '{"packages":["npm:pi-deferred-context-engine"]}');
		expect(userConfigPath()).toBe(piPath());
		settings(".omp", "{}");
		expect(userConfigPath()).toBe(piPath());
		settings(".pi", "{}");
		fs.writeFileSync(ompPath(), "{}");
		expect(userConfigPath()).toBe(ompPath());
		fs.writeFileSync(piPath(), "{}");
		expect(userConfigPath()).toBe(piPath());
	});
});
