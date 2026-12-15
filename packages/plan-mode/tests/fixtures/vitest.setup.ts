import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { afterAll, afterEach, vi } from "vitest";

const testRoot = process.env.PI_CODING_AGENT_DIR;
if (!testRoot) throw new Error("Vitest global setup did not provide PI_CODING_AGENT_DIR");
const agentDir = sandboxAgentDir(testRoot);

afterAll(agentDir.restore);

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});
