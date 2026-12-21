/** Forward each faux provider api registered by integration tests into a child Pi module graph. */
import { registerApiProvider } from "@earendil-works/pi-ai/compat";

const FAUX_BRIDGE_KEY = Symbol.for("pi-subagents:test-faux-bridge");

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
