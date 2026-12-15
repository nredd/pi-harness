PACKAGE := resource-sampler
include ../../Makefile

PEERS =
CONSUME = node --input-type=module -e '\
	import assert from "node:assert/strict"; \
	import {createResourceSampler} from "@nredd/pi-resource-sampler"; \
	assert.equal(typeof createResourceSampler().sample, "function");'
