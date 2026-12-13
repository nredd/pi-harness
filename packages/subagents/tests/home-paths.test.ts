import { homedir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeHomePath, requireProcessHome } from "../src/home-paths.ts";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

function setPlatform(value: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { ...realPlatform, value });
}

afterEach(() => Object.defineProperty(process, "platform", realPlatform));

describe("requireProcessHome", () => {
	it("uses the OS home when HOME is unset", () => {
		vi.stubEnv("HOME", "");
		try {
			expect(() => requireProcessHome(homedir())).not.toThrow();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("allows omitted and current process homes, but refuses a distinct home", () => {
		const home = process.env.HOME || homedir();
		expect(() => requireProcessHome()).not.toThrow();
		expect(() => requireProcessHome(home)).not.toThrow();
		expect(() => requireProcessHome(`${home}/different`)).toThrow("distinct from the Pi process home");
	});
});

describe("normalizeHomePath", () => {
	it("expands a bare tilde against the native home when none is injected", () => {
		expect(normalizeHomePath("~")).toBe(homedir());
	});

	describe("on Windows", () => {
		it("maps Git Bash, WSL and Cygwin drive paths to drive letters", () => {
			setPlatform("win32");
			expect(normalizeHomePath("/c/Users/dev")).toBe("C:\\Users\\dev");
			expect(normalizeHomePath("/mnt/d/work/repo")).toBe("D:\\work\\repo");
			expect(normalizeHomePath("/cygdrive/e/x")).toBe("E:\\x");
		});

		it("maps a bare drive root to its drive letter with a trailing backslash", () => {
			setPlatform("win32");
			expect(normalizeHomePath("/c")).toBe("C:\\");
		});

		it("leaves a POSIX-looking path that is not a drive path alone", () => {
			setPlatform("win32");
			expect(normalizeHomePath("/usr/local/bin")).toBe("/usr/local/bin");
		});
	});
});
