import { testProviderConfiguration } from "./fixtures/provider-configuration.ts";

testProviderConfiguration({
	file: "autom",
	available: "isAutomAvailable",
	search: "searchWithAutom",
	env: "AUTOM_API_KEY",
	response: { field: "organic_results", url: "link" },
});
