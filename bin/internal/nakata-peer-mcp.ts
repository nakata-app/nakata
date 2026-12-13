#!/usr/bin/env bun
import { delimiter, resolve } from "node:path";
import { nakataEnv } from "../../src/compat/nakata-env.ts";
import { PeerRuntime } from "../../src/peer-mcp/runtime.ts";
import { PeerMcpServer, runPeerMcpStdio } from "../../src/peer-mcp/server.ts";
import {
	type PeerIsolationMode,
	peerWorkspaceSummary,
	preparePeerWorkspace,
} from "../../src/peer-mcp/workspace.ts";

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
const server = new PeerMcpServer(runtime);

const stop = async (): Promise<void> => {
	await server.close();
	process.exit(0);
};
process.once("SIGINT", () => {
	void stop();
});
process.once("SIGTERM", () => {
	void stop();
});

runPeerMcpStdio(server).catch(async (error) => {
	await server.close();
	process.stderr.write(
		`nakata-peer-mcp: ${error instanceof Error ? error.message : String(error)}\n`,
	);
	process.exit(1);
});
