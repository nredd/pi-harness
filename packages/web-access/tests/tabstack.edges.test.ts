import { testProviderConfiguration } from "./fixtures/provider-configuration.ts";

testProviderConfiguration({
	file: "tabstack",
	available: "isTabstackAvailable",
	search: "searchWithTabstack",
	env: "TABSTACK_API_KEY",
});
