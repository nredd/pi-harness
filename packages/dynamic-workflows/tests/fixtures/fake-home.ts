import { join } from "node:path";

/** The agent directory a fake home resolves to: Pi's own `<home>/.pi/agent` layout. */
export function fakeAgentDir(home: string): string {
	return join(home, ".pi", "agent");
}

/**
 * Point Pi's agent directory (and so the workflow home, `<agentDir>/workflows`) at a fake home.
 *
 * `HOME` itself is never changed: Bun caches `os.homedir()` at process start and the shared test guard
 * rejects a test that moves it, so the fake home is injected through `PI_CODING_AGENT_DIR`, which
 * `getAgentDir()` and the workflow paths honor on every platform.
 */
export function withFakeHome<T>(home: string, fn: () => T): T {
	const restore = installFakeHome(home);
	try {
		return fn();
	} finally {
		restore();
	}
}

/** Async variant of withFakeHome(). */
export async function withFakeHomeAsync<T>(home: string, fn: () => Promise<T>): Promise<T> {
	const restore = installFakeHome(home);
	try {
		return await fn();
	} finally {
		restore();
	}
}

function installFakeHome(home: string): () => void {
	const original = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = fakeAgentDir(home);
	return () => {
		if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = original;
	};
}
