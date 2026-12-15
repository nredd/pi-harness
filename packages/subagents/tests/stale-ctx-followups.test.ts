/**
 * #145: once a stale-ctx failure occurs the runtime is dead, so follow-up
 * prompts (structured-output retry, forced final report) must not be sent: each
 * would fail the same way and mask the real outcome.
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { compileJsonSchema } from "../src/workflow/json-schema.ts";
import { runAgent } from "./fixtures/run-selected-agent.ts";
import { answer, ScenarioSession } from "./fixtures/scenario-session.ts";

const STALE =
	"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.reload().";

let fixture: ScenarioSession;
afterEach(async () => fixture?.dispose());

/** A `vroute/default` model whose route always dies stale, counting every attempt. */
async function deadRoute() {
	fixture = new ScenarioSession();
	const physical = fixture.physical("fauxphys", "physical", [answer("never reached")]);
	let routes = 0;
	const virtual = {
		provider: "vroute",
		id: "default",
		name: "vroute default",
		route: async (): Promise<never> => {
			routes++;
			void physical;
			throw new Error(STALE);
		},
	};
	fixture.childVirtualModel(virtual);
	const h = await fixture.start({ factories: [(pi) => pi.registerVirtualModel(virtual)] });
	const model = h.session.modelRuntime.getModel("vroute", "default");
	if (!model || !fixture.pi) throw new Error("virtual model or pi missing");
	const ctx = h.session.extensionRunner.createContext();
	return { ctx, pi: fixture.pi, model, routes: () => routes };
}

/** Record every prompt text a run sends, via the session the runner reports. */
function recordPrompts() {
	const sent: string[] = [];
	const onSessionCreated = (session: AgentSession) => {
		const prompt = session.prompt.bind(session);
		session.prompt = (text, ...rest) => {
			sent.push(text);
			return prompt(text, ...rest);
		};
	};
	return { sent, onSessionCreated };
}

/** Only the task prompt: no recovery or other doomed follow-up. */
function expectOnlyTask(sent: string[]) {
	expect(sent).toHaveLength(1);
}

it("a structured child with a dead runtime reports the interruption, not a masked schema failure", {
	timeout: 30_000,
}, async () => {
	const { ctx, pi, model } = await deadRoute();
	const compiled = compileJsonSchema({ type: "object", properties: { a: { type: "string" } }, required: ["a"] });
	if (!compiled.ok) throw new Error(compiled.message);
	const { sent, onSessionCreated } = recordPrompts();
	const result = await runAgent(ctx, "general-purpose", "work", {
		pi,
		model,
		structuredOutput: compiled.compiled,
		onSessionCreated,
	});
	expectOnlyTask(sent);
	expect(result.structuredRetried).toBeUndefined();
	expect(result.failure).toContain("extension context became stale");
});

it("a capped child with a dead runtime does not force a final report", { timeout: 30_000 }, async () => {
	const { ctx, pi, model } = await deadRoute();
	const { sent, onSessionCreated } = recordPrompts();
	const result = await runAgent(ctx, "general-purpose", "work", { pi, model, maxTurns: 1, onSessionCreated });
	expectOnlyTask(sent);
	expect(result.failure).toContain("extension context became stale");
});
