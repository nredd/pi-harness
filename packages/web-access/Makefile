PACKAGE := web-access
include ../../Makefile

# Pi hosts typebox. The MCP command belongs to this package.
EXTRA_ASSERTIONS = assert.equal(manifest.peerDependencies.typebox, "*"); \
	assert.equal(manifest.dependencies?.typebox, undefined); \
	assert.equal(manifest.bin["pi-web-access-mcp"], "dist/mcp-cli.js"); \
	assert(!existsSync(dir+"/skills"));
