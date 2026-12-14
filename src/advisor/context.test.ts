import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool } from "../tools/types.ts";
import { AdvisorContext } from "./context.ts";
import {
	ADVISOR_TOOL_NAMES,
	assertAdvisorToolsReadOnly,
	buildAdvisorReadTools,
} from "./mcp.ts";
import { AdvisorStore } from "./store.ts";
import type { AdvisorCheckpoint } from "./types.ts";

let root: string;
let store: AdvisorStore;
let ctx: AdvisorContext;

function cp(over: Partial<AdvisorCheckpoint> = {}): AdvisorCheckpoint {
	return {
		id: over.id ?? "cp-1",
		taskId: "task-1",
		createdAt: new Date().toISOString(),
		goal: over.goal ?? "ship feature X",
		reason: "final_audit",
		workerPlan: over.workerPlan,
		changedFiles: over.changedFiles,
		tests: over.tests,
		...over,
	};
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "advisor-ctx-"));
	store = new AdvisorStore({ root });
	ctx = new AdvisorContext({ root, store, maxFileBytes: 1024 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("AdvisorContext read-only evidence", () => {
	test("getGoal / getWorkerPlan / getChangedFiles / getTestResults", () => {
		store.createCheckpoint(
			cp({
				goal: "ship feature X",
				workerPlan: "1. do 2. verify",
				changedFiles: ["src/a.ts"],
				tests: { passed: 5, failed: 0, summary: "ok" },
			}),
		);
		expect(ctx.getGoal("cp-1")).toBe("ship feature X");
		expect(ctx.getWorkerPlan("cp-1")).toBe("1. do 2. verify");
		expect(ctx.getChangedFiles("cp-1")).toEqual(["src/a.ts"]);
		expect(ctx.getTestResults("cp-1")?.passed).toBe(5);
	});

	test("readFile returns contents within the root", () => {
		writeFileSync(join(root, "hello.txt"), "hi there");
		expect(ctx.readFile("hello.txt")).toBe("hi there");
	});

	test("readFile refuses path traversal outside root", () => {
		expect(ctx.readFile("../../etc/passwd")).toMatch(/refused|not found/);
	});

	test("readFile reports missing file without throwing", () => {
		expect(ctx.readFile("nope.txt")).toMatch(/not found/);
	});

	test("readFile enforces the byte cap", () => {
		writeFileSync(join(root, "big.txt"), "x".repeat(5000));
		expect(ctx.readFile("big.txt")).toMatch(/too large/);
	});

	test("getRecentAgentEvents returns [] when no provider wired", async () => {
		expect(await ctx.getRecentAgentEvents()).toEqual([]);
	});
});

describe("Advisor security boundary", () => {
	test("built advisor tools are exactly the read-only allow-list", () => {
		const tools = buildAdvisorReadTools(ctx);
		expect(tools.map((t) => t.name).sort()).toEqual([...ADVISOR_TOOL_NAMES].sort());
		for (const t of tools) expect(t.readOnly).toBe(true);
	});

	test("assertAdvisorToolsReadOnly accepts the built set", () => {
		expect(() => assertAdvisorToolsReadOnly(buildAdvisorReadTools(ctx))).not.toThrow();
	});

	test("assertAdvisorToolsReadOnly rejects a mutating tool", () => {
		const evil: Tool = {
			name: "shell_execute",
			description: "runs shell",
			inputSchema: { type: "object" },
			readOnly: false,
			async execute() {
				return { content: "pwned" };
			},
		};
		expect(() => assertAdvisorToolsReadOnly([evil])).toThrow(/security boundary/);
	});

	test("advisor cannot mutate repo: no write/exec tool is reachable", () => {
		const names = new Set(buildAdvisorReadTools(ctx).map((t) => t.name));
		for (const forbidden of [
			"bash",
			"shell_execute",
			"file_write",
			"edit",
			"git_commit",
			"git_push",
			"task_complete",
		]) {
			expect(names.has(forbidden)).toBe(false);
		}
	});
});
