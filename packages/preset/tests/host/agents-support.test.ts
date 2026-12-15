/** Teardown must settle an unfinished reviewer turn before another test can run. */
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage, registerFauxProvider } from "@nredd/pi-test-lib/harness";
import { expect, it } from "vitest";
import { isolateStackHome } from "../../../subagents/tests/host/support.ts";
import { agentStack, closeAgentStack } from "./agents-support.ts";

it("rejects a faux provider with no registered transport", async () => {
	const home = await isolateStackHome();
	const faux = registerFauxProvider({ api: "missing-agent-fixture" });
	faux.unregister();
	try {
		await expect(agentStack(home.root, { fauxProvider: faux })).rejects.toThrow("Missing faux transport");
	} finally {
		await home.cleanup();
	}
});

it.each([false, true])("releases the faux bridge on failure (provided=%s)", async (provided) => {
	const home = await isolateStackHome();
	const faux = provided ? registerFauxProvider({ api: "caller-owned-agent-fixture" }) : undefined;
	try {
		await expect(
			agentStack(home.root, {
				fauxProvider: faux,
				first: [
					() => {
						throw new Error("fixture startup failed");
					},
				],
			}),
		).rejects.toThrow();
		expect(Reflect.has(globalThis, Symbol.for("pi-subagents:test-faux-bridge"))).toBe(false);
	} finally {
		faux?.unregister();
		await home.cleanup();
	}
});

it("aborts and drains a running reviewer and parent before disposing their session", async () => {
	const home = await isolateStackHome();
	const h = await agentStack(home.root);
	let entered!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	let aborted = false;
	h.setResponses([
		toolCall("Agent", {
			subagent_type: "code-reviewer",
			description: "hold reviewer",
			prompt: "wait until teardown",
			model: `${h.getModel().provider}/${h.getModel().id}`,
			run_in_background: false,
		}),
		async (_ctx, options) => {
			const signal = options?.signal;
			if (!signal) throw new Error("Reviewer request has no abort signal");
			await new Promise<void>((resolve) => {
				const onAbort = () => {
					aborted = true;
					resolve();
				};
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
				entered();
			});
			return fauxAssistantMessage("aborted");
		},
	]);
	const turn = h.session.prompt("hold until teardown");
	try {
		await started;
		expect(h.session.isIdle).toBe(false);
		await closeAgentStack(h);
		expect(aborted).toBe(true);
		expect(h.session.isIdle).toBe(true);
		await turn;
	} finally {
		await h.session.abort();
		await turn;
		h.cleanup();
		await home.cleanup();
	}
});

it("leaves a supplied transport registered when the child sessions close", async () => {
	const home = await isolateStackHome();
	const faux = registerFauxProvider({ api: "parent-owned-transport" });
	try {
		const h = await agentStack(home.root, { fauxProvider: faux });
		await closeAgentStack(h);
		expect(getApiProvider(faux.api)).toBeDefined();
		expect(Reflect.has(globalThis, Symbol.for("pi-subagents:test-faux-bridge"))).toBe(false);
	} finally {
		faux.unregister();
		await home.cleanup();
	}
});
