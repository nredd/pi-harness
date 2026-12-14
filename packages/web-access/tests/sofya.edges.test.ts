import { testProviderConfiguration } from "./fixtures/provider-configuration.ts";

testProviderConfiguration({
	file: "sofya",
	available: "isSofyaAvailable",
	search: "searchWithSofya",
	env: "SOFYA_API_KEY",
	response: { field: "results", url: "url" },
});
