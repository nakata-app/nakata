#!/usr/bin/env bun
// Nakata Advisor inbound MCP server entrypoint (read-only).
//
// Spawnable as a stdio MCP server so an external consumer (e.g. the existing
// McpClient, and ChatGPT in M2) can read advisor evidence over the wire. Exposes
// ONLY the advisor read-only tools. Never the full Nakata ToolRegistry.
//
// Usage (as an MCP server): configure a client to spawn:
//   command: "bun", args: ["bin/nakata-advisor-mcp.ts"], env: { NAKATA_ADVISOR_ROOT: <repo> }
// The advisor store/context are rooted at NAKATA_ADVISOR_ROOT (legacy SVELKA_ADVISOR_ROOT also works) (default: cwd).

import { AdvisorContext } from "../../src/advisor/context.ts";
import { buildAdvisorReadTools } from "../../src/advisor/mcp.ts";
import { AdvisorMcpServer, runAdvisorMcpStdio } from "../../src/advisor/mcp-server.ts";
import { AdvisorStore } from "../../src/advisor/store.ts";
import { nakataEnv } from "../../src/compat/nakata-env.ts";
import type { ToolContext } from "../../src/tools/types.ts";

const root = nakataEnv("ADVISOR_ROOT") ?? process.cwd();

const store = new AdvisorStore({ root });
const context = new AdvisorContext({ root, store });
const tools = buildAdvisorReadTools(context);

const ctx: ToolContext = {
	cwd: root,
	env: { PATH: process.env.PATH ?? "" },
	readFileState: new Map(),
};

const server = new AdvisorMcpServer({ tools, ctx });

runAdvisorMcpStdio(server).catch((e) => {
	process.stderr.write(`nakata-advisor-mcp: ${(e as Error).message}\n`);
	process.exit(1);
});
