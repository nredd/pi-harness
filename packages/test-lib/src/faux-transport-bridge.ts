/**
 * Extension loaded through Pi's own module graph. That graph carries its own pi-ai API registry,
 * which is the one a child's model runtime streams through, so a faux transport registered by the
 * test is invisible there. This forwards each API published under `FAUX_BRIDGE_KEY`.
 */
import { type ApiProvider, registerApiProvider } from "@earendil-works/pi-ai/compat";

/** Shared global key carrying faux transports into a child Pi module graph. */
export const FAUX_BRIDGE_KEY = Symbol.for("pi-subagents:test-faux-bridge");

/** Register each published test transport in the child's Pi module graph. */
export default function fauxTransportBridge(): void {
	const transports = Reflect.get(globalThis, FAUX_BRIDGE_KEY) as Map<string, ApiProvider> | undefined;
	if (!transports) return;
	for (const [api, transport] of transports) {
		registerApiProvider(
			{
				api,
				stream: (model, context, options) => transport.stream(model, context, options),
				streamSimple: (model, context, options) => transport.streamSimple(model, context, options),
			},
			"faux-transport-bridge",
		);
	}
}
