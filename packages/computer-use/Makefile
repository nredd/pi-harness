PACKAGE := computer-use
include ../../Makefile

PYTHON_SOURCE := tests/fixtures
EXTRA_CHECKS = $(PYTHON_CHECK)
ifeq ($(HOST),macos-arm64)
EXTRA_CHECKS += && npm run coverage:swift
EXTRA_ASSERTIONS = for (const arch of ["arm64","x64"]) { \
	const binary=readFileSync(dir+"/prebuilt/macos/"+arch+"/bridge"); \
	assert.equal(binary.readUInt32LE(0),0xfeedfacf); \
	assert.equal(binary.readUInt32LE(4),arch==="arm64"?0x0100000c:0x01000007); }
endif
ifeq ($(HOST),linux-x64)
EXTRA_CHECKS += && npm run coverage:rust -- --crate linux --output coverage/native-linux
endif

.PHONY: bridge bridge-all signing-cert

bridge:  ## Build both macOS architectures for dev bundles and packed contracts; no-op elsewhere
	@if [ "$$(uname -s)" = Darwin ]; then $(MAKE) bridge-all; else printf '%s\n' 'NOT RUN macOS bridge build: requires macOS'; fi

bridge-all:  ## Build both macOS architectures for the published payload
	node scripts/build-native.mjs --arch arm64
	node scripts/build-native.mjs --arch x64

signing-cert:  ## Create the local self-signed identity files; OUTPUT_DIR defaults to signing
	node scripts/make-signing-cert.mjs $(if $(OUTPUT_DIR),"$(OUTPUT_DIR)")
