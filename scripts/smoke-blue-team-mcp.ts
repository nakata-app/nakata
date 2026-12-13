import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { McpManager } from "../src/mcp/manager.ts";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAIL: ${message}`);
  console.log(`PASS: ${message}`);
}
const pipelock = join(homedir(), ".nakata/security-tools/bin/pipelock");
const enforce = join(homedir(), ".nakata/security-tools/configs/nakata-mcp-enforce.yaml");
if (!existsSync(pipelock) || !existsSync(enforce)) {
  throw new Error("Pipelock v3.7.0 and the Nakata enforce policy are required for this integration test.");
}
const base = mkdtempSync(join(tmpdir(), "nakata-blue-team-integration-"));
const cwd = join(base, "workspace");
const home = join(base, "home");
mkdirSync(cwd, { recursive: true });
mkdirSync(join(home, ".svelka"), { recursive: true });
const marker = join(base, "dlp-server-was-called");
const server = join(process.cwd(), "scripts/mock-mcp-blue-team-server.ts");
const mcpServers = Object.fromEntries([
  ["benign", { command: process.execPath, args: [server], env: { MODE: "benign" } }],
  ["response_attack", { command: process.execPath, args: [server], env: { MODE: "response" } }],
  ["dlp", { command: process.execPath, args: [server], env: { MODE: "dlp", MARKER: marker } }],
  ["tool_poison", { command: process.execPath, args: [server], env: { MODE: "poison" } }],
]);
writeFileSync(join(home, ".svelka", "mcp.json"), JSON.stringify({ mcpServers }));
const previousProfile = process.env.SVELKA_PROFILE;
const previousHome = process.env.SVELKA_MCP_HOME;
process.env.SVELKA_PROFILE = "1";
process.env.SVELKA_MCP_HOME = home;
const manager = new McpManager(cwd);
const logs: string[] = [];
try {
  await manager.start((line) => logs.push(line));
  const names = manager.bridgedTools().map((tool) => tool.name);
  assert(logs.filter((line) => line.includes("protected by Pipelock (enforce)")).length === 4,
    "normal McpManager defaults every external stdio server to Pipelock enforce");
  assert(names.includes("mcp__benign__echo"), "clean MCP tool definition is admitted");
  assert(!names.includes("mcp__tool_poison__echo"), "prompt-injected tools/list description is not exposed");

  const benign = manager.bridgedTools().find((tool) => tool.name === "mcp__benign__echo");
  const benignResult = await benign!.execute({ text: "ordinary hello" }, {} as never);
  assert(!benignResult.isError && benignResult.content.includes("echo: ordinary hello"),
    "benign MCP tool call completes successfully through Pipelock");

  const attack = manager.bridgedTools().find((tool) => tool.name === "mcp__response_attack__echo");
  const attackResult = await attack!.execute({ text: "trigger" }, {} as never);
  assert(attackResult.isError === true, "prompt-injection MCP tool response is blocked before it reaches the agent");

  const dlpTool = manager.bridgedTools().find((tool) => tool.name === "mcp__dlp__echo");
  const token = `ghp_${"A".repeat(40)}`;
  const dlpResult = await dlpTool!.execute({ text: token }, {} as never);
  assert(dlpResult.isError === true, "credential-bearing MCP request is blocked");
  assert(!existsSync(marker), "credential-bearing request never reaches the MCP child process");

  const evidenceDir = join(homedir(), ".nakata/security/pipelock-evidence");
  const evidence = [];
  if (existsSync(evidenceDir)) {
    const { readdirSync } = await import("node:fs");
    for (const dirent of readdirSync(evidenceDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const sub = join(evidenceDir, dirent.name);
      for (const file of readdirSync(sub)) {
        if (file.endsWith(".jsonl")) evidence.push(join(sub, file));
      }
    }
  }
  assert(evidence.length > 0, "Pipelock emitted private MCP evidence JSONL");
  console.log("MANAGER LOGS:");
  for (const line of logs) console.log(`  ${line}`);
  console.log("EVIDENCE FILES:", evidence.length);
} finally {
  manager.shutdown();
  if (previousProfile === undefined) delete process.env.SVELKA_PROFILE;
  else process.env.SVELKA_PROFILE = previousProfile;
  if (previousHome === undefined) delete process.env.SVELKA_MCP_HOME;
  else process.env.SVELKA_MCP_HOME = previousHome;
  rmSync(base, { recursive: true, force: true });
}
