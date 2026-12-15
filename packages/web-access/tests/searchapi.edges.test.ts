import { testProviderConfiguration } from "./fixtures/provider-configuration.ts";

testProviderConfiguration({
	file: "searchapi",
	available: "isSearchApiAvailable",
	search: "searchWithSearchApi",
	env: "SEARCHAPI_API_KEY",
	response: { field: "organic_results", url: "link" },
});
