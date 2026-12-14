import { testProviderConfiguration } from "./fixtures/provider-configuration.ts";

testProviderConfiguration({
	file: "cloro",
	available: "isCloroAvailable",
	search: "searchWithCloro",
	env: "CLORO_API_KEY",
});
