/** Bundle workspace probes with esbuild and execute commands inside a real PTY via the root Python project. */
import { execFileSync } from "node:child_process";
import { existsSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";

const PTY_RELAY_PY = `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
try:
    while True:
        data = os.read(fd, 65536)
        if not data:
            break
        sys.stdout.buffer.write(data)
except OSError:
    pass
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;

/** Options for bundling a TypeScript probe that imports workspace package sources. */
export interface WorkspaceProbeOptions {
	source: string;
	outFile: string;
	repoRoot: string;
	resolveDir?: string;
}

/**
 * Bundle an ESM Node probe from `source` to `outFile`, linking `node_modules` alongside `outFile`
 * and resolving workspace `@nredd/pi-resource-sampler` from source so unbuilt checkouts run cleanly.
 */
export async function bundleWorkspaceProbe(options: WorkspaceProbeOptions): Promise<string> {
	const { source, outFile, repoRoot, resolveDir = repoRoot } = options;
	const linkPath = join(dirname(outFile), "node_modules");
	if (!existsSync(linkPath)) {
		symlinkSync(join(repoRoot, "node_modules"), linkPath, "dir");
	}
	await build({
		stdin: { contents: source, resolveDir, loader: "ts" },
		outfile: outFile,
		bundle: true,
		platform: "node",
		format: "esm",
		packages: "external",
		plugins: [
			{
				name: "workspace-src",
				setup(b) {
					b.onResolve({ filter: /^@nredd\/pi-resource-sampler$/ }, () => ({
						path: resolve(repoRoot, "packages/resource-sampler/src/index.ts"),
					}));
				},
			},
		],
		logLevel: "silent",
	});
	return outFile;
}

/** Options for executing a command inside a real PTY. */
export interface RunInPtyOptions {
	repoRoot: string;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
}

/**
 * Run `command` with `args` attached to a real PTY and return the combined terminal output.
 * Uses the root Python project (`uv run --project <repoRoot> --no-sync python`) because no native
 * Node PTY binding is installed in the workspace and `script(1)` flags differ across BSD and GNU.
 */
export function runInPty(command: string, args: readonly string[], options: RunInPtyOptions): string {
	const { repoRoot, cwd = repoRoot, env = process.env, timeoutMs = 20_000 } = options;
	return execFileSync(
		"uv",
		["run", "--project", repoRoot, "--no-sync", "python", "-c", PTY_RELAY_PY, command, ...args],
		{
			cwd,
			env,
			encoding: "utf8",
			timeout: timeoutMs,
		},
	);
}
