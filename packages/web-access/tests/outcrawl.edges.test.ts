import { testProviderConfiguration } from "./fixtures/provider-configuration.ts";

testProviderConfiguration({
	file: "outcrawl",
	available: "isOutcrawlAvailable",
	search: "searchWithOutcrawl",
	env: "OUTCRAWL_API_KEY",
	response: { field: "hits", url: "url" },
});
