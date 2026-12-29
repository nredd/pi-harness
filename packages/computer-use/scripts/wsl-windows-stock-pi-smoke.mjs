// Opt-in WSL2 -> Windows stock-Pi smoke: installs exact stock Pi and the packed computer-use
// package into a disposable prefix, then drives `windows-bridge.exe` over WSL interop against
// `wsl_windows_synthetic_app.exe` via `PI_COMPUTER_USE_WSL_HOST=1` (no PowerShell transport).
// Exit 0 = every case passed, 1 = a case or step failed, 77 = NOT RUN (prerequisite missing).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectWsl } from "../src/platform/helper-contract.mjs";
import { NOT_RUN, PI_VERSION, runPackagedPiSmoke } from "./stock-pi-smoke.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(here, "..");
const SESSION = path.join(PACKAGE_DIR, "tests", "fixtures", "wsl-windows-stock-pi-smoke-session.mjs");
const PREREQUISITES = ["/usr/bin/x86_64-w64-mingw32-gcc"];

export { NOT_RUN, PI_VERSION };

/**
 * Run the live WSL2 -> Windows stock-Pi smoke; external effects are injectable for unit tests.
 * @param {object} [deps] Replaceable effects; `wslProbes` replaces the `detectWsl` file reads.
 * @returns {Promise<number>} The process exit code.
 * @throws {Error} Never for a failed step: failures are logged and return 1.
 */
export async function runWslWindowsStockPiSmoke(deps = {}) {
	const { wslProbes } = /** @type {{ wslProbes?: Parameters<typeof detectWsl>[1] }} */ (deps);
	return await runPackagedPiSmoke(deps, {
		prefixName: "pi-cu-wsl-win-smoke-",
		prerequisites: PREREQUISITES,
		gtkProbe: false,
		buildHelper: false,
		checkEnv: (/** @type {NodeJS.ProcessEnv} */ env) => {
			if (env.PI_CU_WSL_WINDOWS_LIVE !== "1") {
				return "PI_CU_WSL_WINDOWS_LIVE=1 is required for live WSL2 -> Windows host tests";
			}
			if (env.CI) return "CI cannot run live WSL2 -> Windows host tests";
			if (!detectWsl(env, wslProbes)) return "a WSL2 guest is required for WSL2 -> Windows interop";
			return undefined;
		},
		extraProbe: async (
			/** @type {{ env: NodeJS.ProcessEnv; run: import("./stock-pi-smoke.mjs").SmokeRun }} */ { env, run },
		) => {
			try {
				await run("cargo", ["--version"], {
					label: "Cargo probe",
					timeoutMs: 15_000,
					env,
				});
				return undefined;
			} catch {
				return "cargo toolchain is unavailable for cross-compiling windows-bridge.exe";
			}
		},
		sessionCommand: process.execPath,
		sessionArgs: [SESSION],
		sessionLabel: "WSL Windows stock-Pi smoke session",
		bannerPrefix: "WSL Windows Stock Pi",
		// Many Pi runs, each starting over WSL interop and bounded at five minutes by the session: this bound stays
		// well above one run, so the per-run error, which names the hung case, fires first.
		sessionTimeoutMs: 30 * 60_000,
	});
}
