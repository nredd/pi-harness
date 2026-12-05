import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { afterEach, expect, it } from "vitest";
import { PROVIDER_DENIED } from "../../src/exhaustion.ts";
import { classify } from "../../src/failure.ts";
import { CachedUsage, Clock, prompt, type RouterScenario, startRouter } from "../fixtures/router.ts";

// The incidental number would match core's retry classifier without a terminal verdict.
const DENIAL =
	'Synthetic API error (403): {"error":{"message":"Service is disabled for this credential. Reference 503."}}';
const TRANSIENT =
	'Synthetic API error (403): {"error":{"message":"Service is disabled for this credential temporarily."}}';

it.each([
	['{"error":{"code":403,"message":"Access to the service has been denied for your credential."}}', "provider-denied"],
	['403: {"error":{"code":429,"message":"Service denied for the credential."}}', "not-quota"],
	["403 Forbidden: Service is disabled for this credential. Try again later.", "not-quota"],
	["403: Service is not disabled for this credential.", "not-quota"],
	["403: Access to this model is denied for this credential.", "not-quota"],
	["401: Service is disabled for this credential.", "not-quota"],
	["403: The service is disabled for this credential.", "provider-denied"],
	["403: Service is disabled for this credential. Access will be re-enabled in 60 seconds.", "not-quota"],
	['403: Request rejected; submitted value: {"message":"Service is disabled for this credential."}', "not-quota"],
	["403: Service has been disabled for this API key.", "provider-denied"],
	["403: Service is disabled for the supplied credential.", "provider-denied"],
	["403: Service is disabled for this credential. Access resumes in 60 seconds.", "not-quota"],
	["403: Service is disabled for this credential. This is a transient outage.", "not-quota"],
	["403: Service is disabled for this credential. Please retry later.", "not-quota"],
	["403: Service is disabled for this credential. Wait 10 minutes.", "not-quota"],
	["403: Service is disabled for this credential. Cooldown applies.", "not-quota"],
	["403: This credential has been denied access to the service. Reference 503.", "provider-denied"],
	['{"error":{"code":403,"status":"UNAVAILABLE","message":"Service is disabled for this credential."}}', "not-quota"],
])("classifies synthetic %s as %s", (text, verdict) => {
	expect(classify(text, 0).class).toBe(verdict);
});

let scenario: RouterScenario | undefined;
afterEach(() => scenario?.cleanup());

it("settles a terminal denial without retry and skips the provider in the next profile", async () => {
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	scenario = await startRouter(usage);
	const { harness, providers, tracker } = scenario;
	const [a, b] = providers;
	a.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: DENIAL })]);
	b.setResponses([fauxAssistantMessage("other provider")]);
	expect(await prompt(scenario)).toMatchObject([
		{ provider: "spike-a", stopReason: "error", errorMessage: PROVIDER_DENIED },
	]);
	expect(providers.map((provider) => provider.state.callCount)).toEqual([1, 0, 0]);
	expect(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
	expect(usage.reads).toEqual([]);
	expect(tracker.active()).toEqual([]);
	clock.advance(25 * 60 * 60_000);
	const other = harness.session.modelRuntime.getModel("router", "other");
	if (!other) throw new Error("Missing alternate router profile");
	await harness.session.setModel(other);
	expect(await prompt(scenario)).toMatchObject([{ provider: "spike-b" }]);
	expect(providers.map((provider) => provider.state.callCount)).toEqual([1, 1, 0]);
});

it("leaves a look-alike temporary 403 unchanged and eligible", async () => {
	scenario = await startRouter(new CachedUsage(new Clock()));
	const [a] = scenario.providers;
	a.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: TRANSIENT }),
		fauxAssistantMessage("next request works"),
	]);
	expect(await prompt(scenario)).toMatchObject([{ provider: "spike-a", stopReason: "error", errorMessage: TRANSIENT }]);
	expect(scenario.tracker.isDenied("spike-a")).toBe(false);
	expect(await prompt(scenario)).toMatchObject([{ provider: "spike-a", stopReason: "stop" }]);
});
