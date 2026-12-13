/** Clear ambient `PI_MEMORY_*` settings so a developer's shell cannot change what the suite observes. */
for (const name of Object.keys(process.env)) {
	if (name.startsWith("PI_MEMORY_")) delete process.env[name];
}
