import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { running, tempDir, waitFor } from "../fixtures/monitor/helpers.ts";

it("kills the real group when Bun exits before the start promise can resume", async () => {
	const tmp = tempDir();
	try {
		const fixture = fileURLToPath(new URL("../fixtures/monitor/immediate-owner-exit.ts", import.meta.url));
		execFileSync("bun", [fixture], { cwd: tmp.dir, timeout: 5000 });
		const pid = Number(readFileSync(join(tmp.dir, "leader"), "utf8"));
		expect(pid).toBeGreaterThan(1);
		await waitFor(async () => !(await running(pid)), 1000);
	} finally {
		tmp.cleanup();
	}
});
