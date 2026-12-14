import { testProviderConfiguration } from "./fixtures/provider-configuration.ts";

testProviderConfiguration({
	file: "specstream",
	available: "isSpecStreamAvailable",
	search: "searchWithSpecStream",
	env: "SPECSTREAM_API_KEY",
});
