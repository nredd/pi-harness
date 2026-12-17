import { expect, test } from "vitest";
import {
	WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY,
	type WindowsSessionDiagnostics,
} from "../src/platform/windows/helper.ts";

type Expected = {
	pid: number;
	session_id: number;
	window_station: string;
	input_desktop: string;
	integrity_level: number;
	capabilities: string[];
};
type Exact =
	(<T>() => T extends WindowsSessionDiagnostics ? 1 : 2) extends <T>() => T extends Expected ? 1 : 2 ? true : false;

const exact: Exact = true;

test("session diagnostics exposes the agreed wire fields", () => {
	const value: WindowsSessionDiagnostics = {
		pid: 1,
		session_id: 2,
		window_station: "WinSta0",
		input_desktop: "Default",
		integrity_level: 8192,
		capabilities: [WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY],
	};
	expect(exact).toBe(true);
	expect(value.capabilities).toContain(WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY);
});
