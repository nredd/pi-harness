PACKAGE := test-lib
include ../../Makefile

PEERS += vitest@$(shell node -p 'require("./package.json").devDependencies.vitest') \
	@types/node@$(shell node -p 'require("../../package.json").devDependencies["@types/node"]')
CONSUME = node --input-type=module -e '\
	import {readFileSync} from "node:fs"; \
	const manifest=JSON.parse(readFileSync("node_modules/@nredd/pi-test-lib/package.json","utf8")); \
	for (const subpath of Object.keys(manifest.exports)) await import(manifest.name+subpath.slice(1));' && \
	printf '%s\n' 'import {FakeClock} from "@nredd/pi-test-lib/clock";' \
	'const instant: number = new FakeClock().now();' > consumer.ts && \
	"$(ROOT)/node_modules/.bin/tsc" --ignoreConfig --strict --noEmit --module nodenext consumer.ts
