/** Install synthetic transport into independently owned child runtimes. */
import { getApiProvider, type registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

/** Restore only after the fixture's children settle. */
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
