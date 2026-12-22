import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bundleWorkspaceProbe, runInPty } from "@nredd/pi-test-lib/pty-probe";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../../../../..");

test("malformed config reaches the real TUI without bleeding to terminal stderr", async ({ onTestFinished }) => {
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
  const screen = host.viewport().join(" ").replace(/\\s+/g, " ");
  console.log("SYNTHETIC_SCREEN_HAS_DIAGNOSTIC=" + screen.includes("is not valid JSON"));
  console.log("SYNTHETIC_SCREEN_HAS_RECOVERY=" + screen.includes("Fix or remove"));
  host.input("\\u001b\\u0004");
  await host.settle();
  console.log("SYNTHETIC_INSPECTOR_HAS_DIAGNOSTIC=" + host.viewport().join(" ").replace(/\\s+/g, " ").includes("is not valid JSON"));
} finally { await host.dispose(); }
`;
	const probe = await bundleWorkspaceProbe({
		source: program,
		outFile: join(root, "stderr-probe.mjs"),
		repoRoot,
		aliases: { "@nredd/pi-resource-sampler": resolve(repoRoot, "packages/resource-sampler/src/index.ts") },
	});
	const terminal = runInPty(process.execPath, [probe], { repoRoot });
	expect(terminal).not.toContain("pi-session-kit: ");
	expect(terminal).toContain("SYNTHETIC_SCREEN_HAS_DIAGNOSTIC=true");
	expect(terminal).toContain("SYNTHETIC_SCREEN_HAS_RECOVERY=true");
	expect(terminal).toContain("SYNTHETIC_INSPECTOR_HAS_DIAGNOSTIC=true");
});
