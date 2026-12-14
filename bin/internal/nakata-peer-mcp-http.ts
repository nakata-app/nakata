#!/usr/bin/env bun
import { delimiter, resolve } from "node:path";
import { nakataEnv } from "../../src/compat/nakata-env.ts";
import { createPeerMcpHttpHandler } from "../../src/peer-mcp/http.ts";
import { PeerRuntime } from "../../src/peer-mcp/runtime.ts";
import { PeerMcpServer } from "../../src/peer-mcp/server.ts";
import {
	type PeerIsolationMode,
	peerWorkspaceSummary,
	preparePeerWorkspace,
} from "../../src/peer-mcp/workspace.ts";

function integerEnv(suffix: string, fallback: number, min: number, max: number): number {
	const raw = nakataEnv(suffix)?.trim();
	if (!raw) return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new Error(`NAKATA_${suffix} must be an integer in [${min}, ${max}]`);
	}
	return value;
}

function loopback(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

const host = nakataEnv("PEER_HTTP_HOST")?.trim() || "127.0.0.1";
const port = integerEnv("PEER_HTTP_PORT", 7331, 1, 65535);
const path = nakataEnv("PEER_HTTP_PATH")?.trim() || "/mcp";
const token = nakataEnv("PEER_MCP_TOKEN")?.trim() || undefined;
if (!loopback(host) && !token) {
	throw new Error(
		"non-loopback Nakata peer MCP requires NAKATA_PEER_MCP_TOKEN; prefer loopback + Secure MCP Tunnel",
	);
}

const requestedRoot = resolve(nakataEnv("PEER_ROOT") ?? process.cwd());
const requestedIsolation = nakataEnv("PEER_ISOLATION")?.trim().toLowerCase();
if (
	requestedIsolation &&
	!["auto", "worktree", "shared"].includes(requestedIsolation)
) {
	throw new Error("NAKATA_PEER_ISOLATION must be auto, worktree, or shared");
}

const workspace = preparePeerWorkspace({
	root: requestedRoot,
	peerId: nakataEnv("PEER_ID"),
	peerName: nakataEnv("PEER_NAME"),
	worktreeHome: nakataEnv("PEER_WORKTREE_HOME"),
	isolation:
		(requestedIsolation as "auto" | PeerIsolationMode | undefined) ?? "auto",
});
process.stderr.write(`[peer] ${peerWorkspaceSummary(workspace)}\n`);

const configuredRoots = (nakataEnv("PEER_ALLOWED_ROOTS") ?? requestedRoot)
	.split(delimiter)
	.map((part) => part.trim())
	.filter(Boolean)
	.map((part) => resolve(part));
const allowedRoots =
	workspace.isolation === "worktree" ? [workspace.cwd] : configuredRoots;

const runtime = await PeerRuntime.create({
	cwd: workspace.cwd,
	allowedRoots,
	activityRoot: workspace.baseRoot,
	activityHome: nakataEnv("PEER_ACTIVITY_HOME"),
	channelHome: nakataEnv("PEER_CHANNEL_HOME"),
	actor: workspace.actor,
	peerId: workspace.peerId,
	workspaceIsolation: workspace.isolation,
	workspaceBranch: workspace.branch,
	workspaceBaseSha: workspace.baseSha,
	autoApproveSafe: nakataEnv("PEER_AUTO") !== "0",
	onDiagnostic: (line) => process.stderr.write(`${line}\n`),
});
const mcp = new PeerMcpServer(runtime);

const handler = createPeerMcpHttpHandler(mcp, {
	path,
	...(token ? { bearerToken: token } : {}),
});
const http = Bun.serve({
	hostname: host,
	port,
	fetch: handler,
});

process.stderr.write(
	`[peer-http] listening on http://${host}:${http.port}${path} · ` +
		`${token ? "bearer auth enabled" : "loopback-only, no bearer token"}\n`,
);

let stopping = false;
const stop = async (): Promise<void> => {
	if (stopping) return;
	stopping = true;
	http.stop(true);
	await mcp.close();
	process.exit(0);
};
process.once("SIGINT", () => { void stop(); });
process.once("SIGTERM", () => { void stop(); });
