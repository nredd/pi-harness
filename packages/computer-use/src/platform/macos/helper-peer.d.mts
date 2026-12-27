import type { spawn } from "node:child_process";
import type { Socket } from "node:net";

export const PEER_TIMEOUT_MS: number;

export class HelperPeerError extends Error {
	readonly reason: "missing" | "mismatched" | "unverifiable";
	constructor(reason: "missing" | "mismatched" | "unverifiable", detail: string);
}

export interface PeerDeps {
	spawn?: typeof spawn;
	connect?: (path: string) => Socket;
	timeoutMs?: number;
}

export function authenticateHelperPeer(socket: Socket, appPath: string, deps?: PeerDeps): Promise<{ pid: number }>;

export function shutdownAuthenticatedHelper(socketPath: string, appPath: string, deps?: PeerDeps): Promise<void>;
