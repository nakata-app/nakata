#!/usr/bin/env bun
import { delimiter, resolve } from "node:path";
import { AgentMcpServer, runAgentMcpStdio } from "../../src/agent-mcp/server.ts";
import { AgentTaskManager } from "../../src/agent-mcp/task-manager.ts";
import { nakataEnv } from "../../src/compat/nakata-env.ts";

const root = resolve(nakataEnv("AGENT_ROOT") ?? process.cwd());
const allowedRoots = (nakataEnv("AGENT_ALLOWED_ROOTS") ?? root)
	.split(delimiter)
	.map((part) => part.trim())
	.filter(Boolean);

const agentBin = nakataEnv("AGENT_BIN");
const runner = agentBin
	? { command: agentBin, prefixArgs: [] as string[] }
	: { command: process.execPath, prefixArgs: [resolve(import.meta.dir, "../nakata.ts")] };

const maxConcurrentRaw = Number(nakataEnv("AGENT_MAX_CONCURRENT") ?? "4");
const maxConcurrent = Number.isFinite(maxConcurrentRaw) ? Math.trunc(maxConcurrentRaw) : 4;

const manager = new AgentTaskManager({
	allowedRoots,
	runner,
	maxConcurrent,
});
const server = new AgentMcpServer(manager);

const stop = async (): Promise<void> => {
	await server.close();
	process.exit(0);
};
process.once("SIGINT", () => { void stop(); });
process.once("SIGTERM", () => { void stop(); });

runAgentMcpStdio(server).catch((error) => {
	process.stderr.write(`nakata-agent-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
});
