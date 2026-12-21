import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInPty } from "@nredd/pi-test-lib/pty-probe";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../../../..");

test("subagents S19: malformed subagents.json is shown in the TUI and no longer bleeds raw to the real PTY", ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("sa-more-s19-pty-", onTestFinished);
	mkdirSync(join(root, ".pi"), { recursive: true });
	writeFileSync(join(root, ".pi", "subagents.json"), "{synthetic-invalid-json");
	const extension = resolve(import.meta.dirname, "../../src/index.ts");
	const interactive = fileURLToPath(import.meta.resolve("@nredd/pi-test-lib/interactive"));
	const program = `
import subagents from ${JSON.stringify(extension)};
import { createInteractiveHarness } from ${JSON.stringify(interactive)};
const root = ${JSON.stringify(root)};
const host = await createInteractiveHarness({
  cwd: root,
  extensionFactories: [(pi) => subagents(pi, { homeDir: root })],
});
try {
  const screen = host.viewport().join("\\n");
  console.log("SYNTHETIC_SCREEN_HAS_WARN=" + screen.includes("subagents.json"));
} finally {
  await host.dispose();
}
`;
	const terminal = runInPty("bun", ["--eval", program], { repoRoot, cwd: root });
	// Diagnostics now route through the mode-aware helper: the warning is rendered in the TUI
	// (notify) and no longer bleeds raw onto the real terminal outside the viewport.
	expect(terminal).not.toContain("[pi-subagents]");
	expect(terminal).toContain("SYNTHETIC_SCREEN_HAS_WARN=true");
}, 25_000);
