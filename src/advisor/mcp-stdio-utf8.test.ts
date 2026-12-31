import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { AdvisorContext } from "./context.ts";
import { buildAdvisorReadTools } from "./mcp.ts";
import { AdvisorMcpServer, runAdvisorMcpStdio } from "./mcp-server.ts";
import { AdvisorStore } from "./store.ts";

describe("advisor MCP stdio framing", () => {
	test("a multi-byte UTF-8 character split across chunks does not corrupt the JSON-RPC frame", async () => {
		const root = mkdtempSync(join(tmpdir(), "advisor-stdio-"));
		const store = new AdvisorStore({ root });
		const context = new AdvisorContext({ root, store });
		const server = new AdvisorMcpServer({
			tools: buildAdvisorReadTools(context),
			ctx: { cwd: root, env: {}, readFileState: new Map() } as never,
		});
		writeFileSync(join(root, "ğ.txt"), "içerik ğ");
		const input = new PassThrough();
		const output = new PassThrough();
		let out = "";
		output.on("data", (chunk: Buffer) => {
			out += chunk.toString("utf8");
		});
		const done = runAdvisorMcpStdio(server, input as never, output as never);
		const request = `${JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "advisor_read_file", arguments: { path: "ğ.txt" } },
		})}\n`;
		const bytes = Buffer.from(request, "utf8");
		for (let i = 0; i < bytes.length; i++) {
			input.write(bytes.subarray(i, i + 1));
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		input.end();
		await done;
		expect(out.includes("\uFFFD")).toBe(false);
		expect(out).toContain("içerik ğ");
		rmSync(root, { recursive: true, force: true });
	});
});
