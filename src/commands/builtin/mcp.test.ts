import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpCommand } from "./mcp.ts";

let home = "";
let cwd = "";
const originalHome = process.env.SVELKA_MCP_HOME;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "svelka-mcp-home-"));
	cwd = mkdtempSync(join(tmpdir(), "svelka-mcp-cwd-"));
	process.env.SVELKA_MCP_HOME = home;
	mkdirSync(join(home, ".svelka"));
	writeFileSync(
		join(home, ".svelka", "mcp.json"),
		JSON.stringify({
			mcpServers: {
				memory: {
					command: "node",
					args: ["server.js", "--token", "secret"],
					env: { API_TOKEN: "secret" },
					lazy: true,
					readOnly: true,
					tools: ["search", "get"],
				},
			},
		}),
	);
});

afterEach(() => {
	if (originalHome === undefined) delete process.env.SVELKA_MCP_HOME;
	else process.env.SVELKA_MCP_HOME = originalHome;
	rmSync(home, { recursive: true, force: true });
	rmSync(cwd, { recursive: true, force: true });
});

function execute(args: string[]) {
	return mcpCommand.execute(
		{ args, raw: `/mcp ${args.join(" ")}`.trimEnd() },
		{ cwd, sessionId: "session", sessionPath: "", model: "", settings: {}, toolNames: [], commands: [] },
	);
}

describe("/mcp --json", () => {
	test("returns only safe configured-server metadata", async () => {
		const result = await execute(["--json"]);
		expect(result.isError).toBeUndefined();
		expect(JSON.parse(result.content)).toEqual([
			{
				name: "memory",
				lazy: true,
				readOnly: true,
				toolAllowlistCount: 2,
			},
		]);
		expect(result.content).not.toContain("secret");
		expect(result.content).not.toContain("server.js");
	});

	test("refuses diagnostic modes in JSON form", async () => {
		const result = await execute(["status", "--json"]);
		expect(result.isError).toBe(true);
		expect(result.content).toContain("Usage");
	});
});
