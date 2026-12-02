import net from "node:net";

const socket = process.argv[process.argv.indexOf("--socket") + 1];
net.createServer((connection) => connection.end()).listen(socket);
