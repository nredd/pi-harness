import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { afterEach, expect, it } from "vitest";
import { PROVIDER_DENIED } from "../../src/exhaustion.ts";
import { isProviderDenied } from "../../src/failure.ts";
import { CachedUsage, Clock, prompt, type RouterScenario, startRouter } from "../fixtures/router.ts";

// The incidental number would match core's retry classifier without a terminal verdict.
const DENIAL =
	'Synthetic API error (403): {"error":{"message":"Service is disabled for this credential. Reference 503."}}';
const TRANSIENT =
	'Synthetic API error (403): {"error":{"message":"Service is disabled for this credential temporarily."}}';

it.each([
	['{"error":{"code":403,"message":"Access to the service has been denied for your credential."}}', true],
	['403: {"error":{"code":429,"message":"Service denied for the credential."}}', false],
	["403 Forbidden: Service is disabled for this credential. Try again later.", false],
	["403: Service is not disabled for this credential.", false],
	["403: Access to this model is denied for this credential.", false],
	["401: Service is disabled for this credential.", false],
	["403: The service is disabled for this credential.", true],
	["403: Service is disabled for this credential. Access will be re-enabled in 60 seconds.", false],
	['403: Request rejected; submitted value: {"message":"Service is disabled for this credential."}', false],
	["403: Service has been disabled for this API key.", true],
	["403: Service is permanently disabled for this credential.", true],
	["403: This credential is indefinitely denied access to the service.", true],
	["403: Service is disabled for this credential until further notice.", true],
	["403: Service is disabled for this credential. Do not retry.", true],
	["403: Service is disabled for this credential. Do not retry before tomorrow.", false],
	["403: Service is disabled for this credential. This restriction lasts 1h30m.", false],
	["403: Service is disabled for this credential. 2h.", false],
	["403: Service is disabled for this credential; do not retry.", true],
	["403: Service is disabled for this credential. Retry in 2h.", false],
	["403: Service is disabled for this credential. This restriction lasts 3 weeks.", false],
	["403: Service is permanently disabled for this credential. Try again later.", false],
	["403: Service is disabled for the supplied credential.", true],
	["403: Service is disabled for this credential. Access resumes in 60 seconds.", false],
	["403: Service is disabled for this credential. This is a transient outage.", false],
	["403: Service is disabled for this credential. Please retry later.", false],
	["403: Service is disabled for this credential. Wait 10 minutes.", false],
	["403: Service is disabled for this credential. Cooldown applies.", false],
	["403: This credential has been denied access to the service. Reference 503.", true],
	['{"error":{"code":403,"status":"UNAVAILABLE","message":"Service is disabled for this credential."}}', false],
	["403: Service is disabled for this credential. Do not retry for 2 hrs.", false],
	["403: Service is disabled for this credential. Do not retry for 1 hr.", false],
	["403: Service is disabled for this credential. Do not retry for 30 mins.", false],
	["403: Service is disabled for this credential. Do not retry for 30 sec.", false],
	["403: Service is disabled for this credential. Do not retry for 90 secs.", false],
	["403: Service is disabled for this credential. Do not retry for 2 d.", false],
	["403: Service is disabled for this credential. Do not retry this model.", false],
	["403: Service is disabled for this credential. Do not retry, the block lifts at noon.", false],
	["403: Service is disabled for this credential. This lasts a fortnight.", false],
	["403: Service is disabled for this credential. Duration: 24h.", false],
	["403: Service is disabled for this credential. Duration: 1 month.", false],
	["403: Service is disabled for this credential. This restriction lasts 3 months.", false],
	["403: Service is disabled for this credential. Do not retry for 2 months.", false],
	["403: Service is disabled for this credential. Don't retry until further notice.", true],
])("classifies synthetic %s as denied=%s", (text, denied) => {
	expect(isProviderDenied(text)).toBe(denied);
});

let scenario: RouterScenario | undefined;
afterEach(() => scenario?.cleanup());

it("settles a terminal denial without retry and skips the provider in the next profile", async () => {
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	scenario = await startRouter(usage);
	const { harness, providers } = scenario;
	const [a, b] = providers;
	a.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: DENIAL })]);
	b.setResponses([fauxAssistantMessage("other provider")]);
	expect(await prompt(scenario)).toMatchObject([
		{ provider: "spike-a", stopReason: "error", errorMessage: PROVIDER_DENIED },
	]);
	expect(providers.map((provider) => provider.state.callCount)).toEqual([1, 0, 0]);
	expect(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
	expect(usage.reads).toEqual([]);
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
