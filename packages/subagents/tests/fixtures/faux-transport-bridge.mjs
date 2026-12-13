/**
 * Extension loaded through pi's own module graph. That graph carries its own pi-ai api registry, which is
 * the one a child's model runtime streams through, so a faux transport registered by the test is invisible
 * there. This forwards each api the test published to the test's transport.
 */
import { registerApiProvider } from "@earendil-works/pi-ai/compat";

const FAUX_BRIDGE_KEY = Symbol.for("pi-subagents:test-faux-bridge");

/** Register the test transport in the child's Pi module graph. */
export default function fauxTransportBridge() {
	const transports = globalThis[FAUX_BRIDGE_KEY];
	if (!transports) return;
	for (const api of transports.keys()) {
		const forward = (method) => (model, context, options) => transports.get(api)[method](model, context, options);
		registerApiProvider(
			{ api, stream: forward("stream"), streamSimple: forward("streamSimple") },
			"faux-transport-bridge",
		);
	}
}
