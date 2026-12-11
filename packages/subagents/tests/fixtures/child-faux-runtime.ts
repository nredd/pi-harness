/** Install a synthetic provider independently into each child-owned test runtime. */
import { getApiProvider, type registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

/** Return a restoration function; callers must keep the spy until children settle. */
export function installChildFauxRuntime(faux: ReturnType<typeof registerFauxProvider>) {
	const transport = getApiProvider(faux.api);
	if (!transport) throw new Error("Missing synthetic transport");
	const create = ModelRuntime.create.bind(ModelRuntime);
	const spy = vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		const runtime = await create(options);
		const model = faux.getModel();
		runtime.registerProvider(model.provider, {
			api: faux.api,
			apiKey: "faux",
			baseUrl: model.baseUrl,
			models: faux.models,
			streamSimple: transport.streamSimple,
		});
		return runtime;
	});
	return () => spy.mockRestore();
}
