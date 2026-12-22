// Opt-in WSLg stock-Pi smoke: installs exact stock Pi and the packed computer-use package into a
// disposable prefix, builds the Linux helper there, then exercises the packed extension on live WSLg
// (`DISPLAY=:0`) against `wslg-synthetic-app.py` (distinct from isolated Xvfb and native Windows).
// Exit 0 = every case passed, 1 = a case or step failed, 77 = NOT RUN (approval/WSLg prerequisite missing).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { NOT_RUN, PI_VERSION, runPackagedPiSmoke } from "./stock-pi-smoke.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(here, "..");
const SESSION = path.join(PACKAGE_DIR, "tests", "fixtures", "wslg-stock-pi-smoke-session.mjs");
const PREREQUISITES = ["/usr/bin/xprop", "/usr/bin/python3"];

export { NOT_RUN, PI_VERSION };

/**
 * Run the live WSLg stock-Pi smoke; every external effect is injectable so failure paths are unit-tested.
 * @param {object} [deps] Replaceable effects.
 * @returns {Promise<number>} The process exit code.
 * @throws {Error} Never for a failed step: failures are logged and return 1.
 */
export async function runWslgStockPiSmoke(deps = {}) {
	return await runPackagedPiSmoke(deps, {
		prefixName: "pi-cu-wslg-smoke-",
		prerequisites: PREREQUISITES,
		checkEnv: (/** @type {NodeJS.ProcessEnv} */ env) => {
			if (env.PI_CU_WSLG_LIVE !== "1") return "PI_CU_WSLG_LIVE=1 is required for live WSLg input";
			if (env.DISPLAY !== ":0") return `DISPLAY=':0' is required for WSLg (got '${env.DISPLAY ?? ""}')`;
			if (!env.DBUS_SESSION_BUS_ADDRESS) return "DBUS_SESSION_BUS_ADDRESS is required for WSLg AT-SPI";
			return undefined;
		},
		extraProbe: async (
			/** @type {{ env: NodeJS.ProcessEnv; run: import("./stock-pi-smoke.mjs").SmokeRun }} */ { env, run },
		) => {
			try {
				await run("/usr/bin/xprop", ["-root", "_NET_SUPPORTING_WM_CHECK"], {
					label: "WSLg X11 probe",
					timeoutMs: 5_000,
					env,
				});
				return undefined;
			} catch {
				return "WSLg X11 display ':0' is unreachable";
			}
		},
		sessionCommand: process.execPath,
		sessionArgs: [SESSION],
		sessionLabel: "WSLg stock-Pi smoke session",
		bannerPrefix: "WSLg Stock Pi",
	});
}
