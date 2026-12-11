import { execFileSync } from "node:child_process";

/** Run one stock contract step without inheriting the caller's environment. */
export function runStockStep(binary, args, { cwd, env, input, timeout }) {
	return execFileSync(binary, args, {
		cwd,
		env,
		input,
		encoding: "utf8",
		timeout,
		killSignal: "SIGKILL",
		maxBuffer: 8 * 1024 * 1024,
	});
}
