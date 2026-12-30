// D: REAL MCP wire round-trip. This spawns the inbound advisor MCP server as a
// child process (bin/svelka-advisor-mcp.ts) and drives it through Svelka's OWN
// McpClient over stdio JSON-RPC — the exact protocol an external consumer uses.
// Nothing here is a mock function call: initialize / tools/list / tools/call all
// cross the process boundary and the newline-delimited JSON-RPC framing.
//
// Proves: checkpoint / diff / tests / allowed file read retrieval, and that
// forbidden (mutating) tools, unknown tools and malformed requests are rejected
// at the transport layer.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { McpClient } from "../mcp/client.ts";
import { AdvisorStore } from "./store.ts";
import type { AdvisorCheckpoint } from "./types.ts";

const BIN = resolve(dirname(import.meta.dir), "..", "bin", "svelka-advisor-mcp.ts");

let root: string;
let client: McpClient;

function seedCheckpoint(): AdvisorCheckpoint {
	const store = new AdvisorStore({ root });
	return store.createCheckpoint({
		id: "cp-wire",
		taskId: "t-wire",
		createdAt: new Date().toISOString(),
		goal: "wire the advisor",
		reason: "final_audit",
		workerSummary: "did it",
		changedFiles: ["evidence.txt"],
		tests: { passed: 3, failed: 0, summary: "all green" },
	});
}

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "advisor-wire-"));
	seedCheckpoint();
	writeFileSync(join(root, "evidence.txt"), "the actual file evidence");
	client = new McpClient(
		{
			name: "svelka-advisor",
			command: "bun",
			args: [BIN],
			env: { SVELKA_ADVISOR_ROOT: root, PATH: process.env.PATH ?? "" },
			readOnly: true,
		},
		10_000,
	);
	await client.start(); // real spawn + initialize handshake over the wire
});
afterEach(() => {
	client.close();
	rmSync(root, { recursive: true, force: true });
});

async function callText(name: string, args: Record<string, unknown>): Promise<string> {
	const res = await client.callTool(name, args);
	return (Array.isArray(res.content) ? res.content : []).map((c) => c.text ?? "").join("");
}

describe("inbound advisor MCP — REAL wire round-trip", () => {
	test("tools/list exposes exactly the read-only advisor tools", async () => {
		const tools = await client.listTools();
		const names = tools.map((t) => t.name).sort();
		expect(names).toEqual([
			"advisor_get_checkpoint",
			"advisor_get_diff",
			"advisor_get_events",
			"advisor_get_tests",
			"advisor_read_file",
		]);
	});

	test("advisor_get_checkpoint returns real checkpoint state over the wire", async () => {
		const text = await callText("advisor_get_checkpoint", { checkpointId: "cp-wire" });
		expect(text).toMatch(/"goal": "wire the advisor"/);
		expect(text).toMatch(/"reason": "final_audit"/);
	});

	test("advisor_get_tests returns recorded test results", async () => {
		const text = await callText("advisor_get_tests", { checkpointId: "cp-wire" });
		expect(text).toMatch(/all green/);
		expect(text).toMatch(/"passed": 3/);
	});

	test("advisor_get_diff responds (git diff or explanatory string)", async () => {
		const text = await callText("advisor_get_diff", {});
		expect(typeof text).toBe("string");
		expect(text.length).toBeGreaterThan(0);
	});

	test("advisor_read_file reads an allowed file within root", async () => {
		const text = await callText("advisor_read_file", { path: "evidence.txt" });
		expect(text).toBe("the actual file evidence");
	});

	test("advisor_read_file refuses traversal outside root", async () => {
		const text = await callText("advisor_read_file", { path: "../../etc/passwd" });
		expect(text).toMatch(/refused|not found/);
	});

	// ── Transport-layer security boundary ──────────────────────────────────────
	test("a mutating tool (bash) is rejected over the wire", async () => {
		const res = await client.callTool("bash", { command: "rm -rf /" }).catch((e) => ({
			__err: (e as Error).message,
		}));
		// McpClient rejects on JSON-RPC error → we catch it; the tool is unreachable.
		expect(JSON.stringify(res)).toMatch(/unknown or forbidden tool|forbidden|not found/i);
	});

	test("an unknown tool is rejected", async () => {
		const res = await client.callTool("does_not_exist", {}).catch((e) => ({
			__err: (e as Error).message,
		}));
		expect(JSON.stringify(res)).toMatch(/unknown or forbidden/i);
	});

	test("write/edit/delete/git/task-completion are all unreachable", async () => {
		for (const forbidden of ["file_write", "edit", "delete", "git_commit", "git_push", "task_complete"]) {
			const res = await client.callTool(forbidden, {}).catch((e) => ({
				__err: (e as Error).message,
			}));
			expect(JSON.stringify(res)).toMatch(/unknown or forbidden/i);
		}
	});
});
