#!/usr/bin/env bun
// Smoke test: AskUserQuestion (rich input validation + headless/interactive paths)
// and the MCP-resource tools (ListMcpResources / ReadMcpResource delegation).
// Their own tool logic was untested (the underlying subsystems are covered
// elsewhere). Deterministic: ctx capabilities are local mocks.

import { askUserQuestionTool } from "../src/tools/ask-user-question.ts";
import { listMcpResourcesTool } from "../src/tools/list-mcp-resources.ts";
import { readMcpResourceTool } from "../src/tools/read-mcp-resource.ts";
import type { ToolContext } from "../src/tools/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

function baseCtx(): ToolContext {
	return { cwd: "/tmp", env: {}, readFileState: new Map() };
}
// Attach an optional, entrypoint-wired capability at runtime (matches how the
// tools read them; avoids coupling the test to the exact ToolContext signature).
function withCap(cap: string, fn: unknown): ToolContext {
	const ctx = baseCtx();
	(ctx as unknown as Record<string, unknown>)[cap] = fn;
	return ctx;
}

const Q = (question: string, labels: string[]) => ({ question, options: labels.map((l) => ({ label: l })) });

async function main(): Promise<void> {
	// ── AskUserQuestion validation ─────────────────────────────────────────────
	check("AskUser: non-array questions errors", Boolean((await askUserQuestionTool.execute({ questions: "x" }, baseCtx())).isError));
	check("AskUser: empty questions errors (1-4 required)", Boolean((await askUserQuestionTool.execute({ questions: [] }, baseCtx())).isError));
	check("AskUser: >4 questions errors", Boolean((await askUserQuestionTool.execute({ questions: [Q("a", ["1", "2"]), Q("b", ["1", "2"]), Q("c", ["1", "2"]), Q("d", ["1", "2"]), Q("e", ["1", "2"])] }, baseCtx())).isError));
	check("AskUser: a question with <2 options errors", Boolean((await askUserQuestionTool.execute({ questions: [Q("a", ["only"])] }, baseCtx())).isError));
	check("AskUser: an option without a label errors", Boolean((await askUserQuestionTool.execute({ questions: [{ question: "a", options: [{ label: "ok" }, { description: "no label" }] }] }, baseCtx())).isError));

	// ── AskUserQuestion headless fallback (no askUser) ─────────────────────────
	{
		const r = await askUserQuestionTool.execute({ questions: [Q("Pick a color", ["Red", "Green"])] }, baseCtx());
		check("AskUser headless: auto-selects the first option", !r.isError && r.content.includes("Red") && r.content.toLowerCase().includes("first option"));
	}
	// ── AskUserQuestion interactive ────────────────────────────────────────────
	{
		const ctx = withCap("askUser", async () => ["Green"]);
		const r = await askUserQuestionTool.execute({ questions: [Q("Pick a color", ["Red", "Green"])] }, ctx);
		check("AskUser interactive: returns the chosen option", !r.isError && r.content.includes("Green"));
	}
	{
		// Free-text answers are valid; choices are suggestions.
		const ctx = withCap("askUser", async () => ["Purple"]);
		const r = await askUserQuestionTool.execute({ questions: [Q("Pick a color", ["Red", "Green"])] }, ctx);
		check("AskUser interactive: preserves a custom answer", !r.isError && r.content.includes("A: Purple"));
	}
	{
		// UI throws -> fallback to first option
		const ctx = withCap("askUser", async () => {
			throw new Error("dismissed");
		});
		const r = await askUserQuestionTool.execute({ questions: [Q("Pick a color", ["Red", "Green"])] }, ctx);
		check("AskUser interactive: a thrown UI error falls back to the first option", !r.isError && r.content.includes("Red"));
	}

	// ── ListMcpResources ───────────────────────────────────────────────────────
	check("ListMcpResources: errors when not wired", Boolean((await listMcpResourcesTool.execute({}, baseCtx())).isError));
	{
		const ctx = withCap("listMcpResources", async (server?: string) => ({ content: `LIST:${server ?? "all"}` }));
		const r = await listMcpResourcesTool.execute({ server: "mock" }, ctx);
		check("ListMcpResources: delegates with the server filter", !r.isError && r.content === "LIST:mock");
	}

	// ── ReadMcpResource ────────────────────────────────────────────────────────
	check("ReadMcpResource: errors when not wired", Boolean((await readMcpResourceTool.execute({ server: "s", uri: "u" }, baseCtx())).isError));
	{
		const ctx = withCap("readMcpResource", async (server: string, uri: string) => ({ content: `READ:${server}:${uri}` }));
		check("ReadMcpResource: missing server/uri errors", Boolean((await readMcpResourceTool.execute({ server: "", uri: "" }, ctx)).isError));
		const r = await readMcpResourceTool.execute({ server: "mock", uri: "mock://x" }, ctx);
		check("ReadMcpResource: delegates with server + uri", !r.isError && r.content === "READ:mock:mock://x");
	}

	console.error(`\nsmoke-misc-tools: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
