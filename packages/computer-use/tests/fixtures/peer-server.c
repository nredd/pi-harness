// A real helper stand-in for peer authentication: one unix socket, NDJSON, one reply per line.
// Usage: serve <socket> <log> <diagnostics-result-json> [--mute]
// Appends each request line to <log>; `shutdown` is acknowledged and then ends the process. `--mute` never replies.
// Built with a different VARIANT, the same source is a different program with a different code hash.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#ifndef VARIANT
#define VARIANT 1
#endif

int main(int argc, char **argv) {
	if (argc < 5 || strcmp(argv[1], "serve") != 0) return VARIANT + 1;
	int mute = argc > 5 && strcmp(argv[5], "--mute") == 0;
	struct sockaddr_un address = {.sun_family = AF_UNIX};
	strncpy(address.sun_path, argv[2], sizeof(address.sun_path) - 1);
	int server = socket(AF_UNIX, SOCK_STREAM, 0);
	if (bind(server, (struct sockaddr *)&address, sizeof(address)) != 0 || listen(server, 8) != 0) return 10;
	puts("ready");
	fflush(stdout);
	for (;;) {
		int client = accept(server, NULL, NULL);
		if (client < 0) return 11;
		FILE *input = fdopen(client, "r");
		char line[8192];
		while (fgets(line, sizeof(line), input)) {
			FILE *log = fopen(argv[3], "a");
			fputs(line, log);
			fclose(log);
			if (mute) continue;
			char id[64] = "";
			const char *found = strstr(line, "\"id\":\"");
			if (found) sscanf(found + 6, "%63[^\"]", id);
			dprintf(client, "{\"id\":\"%s\",\"ok\":true,\"result\":%s}\n", id, argv[4]);
			if (strstr(line, "\"cmd\":\"shutdown\"")) return 0;
		}
		fclose(input);
	}
}
