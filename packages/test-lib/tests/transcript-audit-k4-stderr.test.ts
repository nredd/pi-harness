import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { makeTestTempDir } from "../src/temp-dir.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

test("malformed config reaches a real terminal stderr outside the virtual TUI", ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k4-stderr-", onTestFinished);
	writeFileSync(join(root, "pi-session-kit.json"), "{synthetic-invalid");
	const extension = resolve(repoRoot, "packages/session-kit/src/index.ts");
	const interactive = resolve(repoRoot, "packages/test-lib/src/interactive.ts");
	const program = `
import { createSessionKit } from ${JSON.stringify(extension)};
import { createInteractiveHarness } from ${JSON.stringify(interactive)};
const root = ${JSON.stringify(root)};
const host = await createInteractiveHarness({ cwd: root, extensionFactories: [createSessionKit({ agentDir: root })] });
try {
  const screen = host.viewport().join("\\n");
  console.log("SYNTHETIC_SCREEN_HAS_DIAGNOSTIC=" + screen.includes("is not valid JSON"));
} finally { await host.dispose(); }
`;
	const ptyRunner = `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp("bun", ["bun", "--eval", sys.argv[1]])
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
	const terminal = execFileSync("python3", ["-c", ptyRunner, program], {
		encoding: "utf8",
		timeout: 20_000,
	});
	expect(terminal).toContain("is not valid JSON");
	expect(terminal).toContain("SYNTHETIC_SCREEN_HAS_DIAGNOSTIC=false");
});
