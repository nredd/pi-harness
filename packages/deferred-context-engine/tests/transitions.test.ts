import { describe, expect, it } from "vitest";
import { createToolTransitions } from "../src/transitions.ts";
import type { HostTools } from "../src/types.ts";

function host(setActiveTools: (names: string[]) => unknown): HostTools & { active: string[] } {
	const pi = {
		active: ["a"],
		getAllTools: () => [],
		getActiveTools: () => [...pi.active],
		setActiveTools: (names: string[]) => {
			const outcome = setActiveTools(names);
			return outcome;
		},
	};
	return pi;
}

const identity = (names: unknown[]) => names as string[];

describe("createToolTransitions", () => {
	it("records a non-Error rejection from an asynchronous host", async () => {
		const transitions = createToolTransitions(
			host(() => Promise.reject("nope")),
			identity,
		);
		await transitions.write(["b"]);
		expect(transitions.error).toBe("nope");
	});

	it("records a non-Error throw from a synchronous host", () => {
		const transitions = createToolTransitions(
			host(() => {
				throw "boom";
			}),
			identity,
		);
		transitions.write(["b"]);
		expect(transitions.error).toBe("boom");
	});

	it("lets the owner set and clear the recorded error", () => {
		const transitions = createToolTransitions(
			host(() => undefined),
			identity,
		);
		transitions.error = "manual";
		expect(transitions.error).toBe("manual");
		transitions.error = null;
		expect(transitions.error).toBeNull();
	});
});
